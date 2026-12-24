/**
 * Session-keyed message store.
 *
 * Holds per-session state in a Map keyed by sessionId.
 * Session switch = change activeSessionId pointer. No clearing. Old data stays.
 * WebSocket handler = store.appendRealtime(msg.sessionId, msg). One line.
 * IndexedDB is an optional first-level cache. Backend history remains authoritative.
 */

import { useCallback, useMemo, useRef, useState } from 'react';

import { deleteSessionOutline, readOutlineHubCheckpoint, equalOutlineRows, readSessionOutline, writeSessionOutline } from '@/modules/chat/utils/sessionOutlineCache';
import { reconcileSessionInputStatus } from '@/shared/context/SessionInputStatus';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import { api } from '@/shared/api';
import type { LLMProvider, NormalizedMessage, MessageSender, SessionHistoryProgress, HubHistoryCheckpoint } from '@/shared/types';
import { removeOptimisticUserEchoes } from '@/modules/chat/utils/sessionMessageReconciliation';
import { useOptionalAuth } from '@/modules/auth';
import { getHubResourceBackend, isStorableChatMessage } from '@/shared/utils';
import { hasReachedCachedTailTimeBoundary, mergeLatestServerPage, mergeOlderServerPage, planLatestPageBridge, resolveLatestPagePagination, SESSION_MESSAGES_PAGE_SIZE } from '@/modules/chat/utils/sessionMessagePagination';
import type { SessionMessagesRequestOptions } from '@/modules/chat/utils/sessionMessagePagination';

// ─── NormalizedMessage (mirrors server/adapters/types.js) ────────────────────


// ─── Per-session slot ────────────────────────────────────────────────────────

export type SessionStatus = 'idle' | 'loading' | 'streaming' | 'error';

export type SessionSlot = {
  /** Advance only after corresponding Hub data has been applied to this slot. */
  hubSync?: HubHistoryCheckpoint;
  serverMessages: NormalizedMessage[];
  realtimeMessages: NormalizedMessage[];
  merged: NormalizedMessage[];
  /** @internal Cache-invalidation refs for computeMerged */
  _lastServerRef: NormalizedMessage[];
  _lastRealtimeRef: NormalizedMessage[];
  /**
   * @internal Serializes history reads for this session so an older-page
   * request calculates its offset after any latest-page refresh completes.
   */
  _historyMutationQueue: Promise<void>;
  status: SessionStatus;
  fetchedAt: number;
  total: number;
  hasMore: boolean;
  offset: number;
  tokenUsage: unknown;
  /** Last history API error code; does not replace or clear cached messages. */
  historyErrorCode?: string;
  /** Outline snapshots contain every round; render windows need no history paging. */
  historyRevision?: string;
  /** Phase-specific, measured loading progress for the active history request. */
  historyProgress?: SessionHistoryProgress;
  /** Invalidates pending disk reads and old HTTP responses when history is edited or removed. */
  _cacheEpoch: number;
  /** Disk-restored live rows may belong to an edited-away turn; fresh socket events remove their IDs here. */
  _restoredRealtimeIds?: Set<string>;
};

const EMPTY: NormalizedMessage[] = [];
const SESSION_HISTORY_REQUEST_TIMEOUT_MS = 120_000;

function createEmptySlot(): SessionSlot {
  return {
    serverMessages: EMPTY,
    realtimeMessages: EMPTY,
    merged: EMPTY,
    _lastServerRef: EMPTY,
    _lastRealtimeRef: EMPTY,
    status: 'idle',
    fetchedAt: 0,
    total: 0,
    hasMore: false,
    offset: 0,
    // `undefined` means "no page has reported usage for this session yet", and
    // every consumer distinguishes that from a reported `null`. Initialising it
    // to `null` made the two indistinguishable, so a provider whose history
    // payload carries no usage looked like one reporting zero — and every
    // history refresh overwrote the value fetched from the token-usage
    // endpoint with it.
    tokenUsage: undefined,
    _historyMutationQueue: Promise.resolve(),
    _cacheEpoch: 0,
  };
}

type SessionHistoryPage = {
  historyRevision?: string;
  messages: NormalizedMessage[];
  total: number;
  hasMore: boolean;
  tokenUsage?: unknown;
};

function enqueueHistoryMutation<T>(
  slot: SessionSlot,
  operation: () => Promise<T>,
): Promise<T> {
  const result = slot._historyMutationQueue.then(operation);
  slot._historyMutationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function requestSessionHistoryPage(
  sessionId: string,
  options: SessionMessagesRequestOptions,
  view: 'outline' | 'full' = 'outline',
  onProgress?: (progress: SessionHistoryProgress) => void,
  cached?: SessionHistoryPage,
): Promise<SessionHistoryPage> {
  if (onProgress && view === 'outline') onProgress({ stage: 'reading' });
  {
    let response:Response;
    try {
      response=await api.providers.sessionMessages(sessionId, view==='outline'?{...options,view:'outline',...(cached?.historyRevision ? {revision:cached.historyRevision} : {})}:options, {signal:AbortSignal.timeout(SESSION_HISTORY_REQUEST_TIMEOUT_MS)});
    } catch(error){throw new SessionHistoryError('request',error);}
    if (response.status === 304 && cached?.historyRevision) return cached;
    if(!response.ok){
      let code:string|undefined;
      try{
        const body=await response.json() as {error?:{code?:unknown};code?:unknown};
        const candidate=body?.error&&typeof body.error==='object'?body.error.code:body?.code;
        if(typeof candidate==='string')code=candidate;
      }catch{ /* A proxy may return a non-JSON failure. */ }
      throw new SessionHistoryError('request',`HTTP ${response.status}`,code,response.status);
    }
    let body:unknown;
    try{
      if(onProgress&&response.body?.getReader){
        const reader=response.body.getReader(),decoder=new TextDecoder();
        const expected=Number(response.headers?.get('X-History-Bytes')??(response.headers?.get('Content-Encoding')?NaN:response.headers?.get('Content-Length')));
        const total=Number.isFinite(expected)&&expected>0?expected:undefined;
        let completed=0,lastUpdate=0;const chunks:string[]=[];
        onProgress({stage:'downloading',completed,total});
        try{
          while(true){
            const {done,value}=await reader.read();if(done)break;
            completed+=value.byteLength;chunks.push(decoder.decode(value,{stream:true}));
            if(Date.now()-lastUpdate>=500){onProgress({stage:'downloading',completed,total});lastUpdate=Date.now();}
          }
          chunks.push(decoder.decode());
        }finally{reader.releaseLock();}
        onProgress({stage:'rendering',completed,total});
        await new Promise<void>(resolve=>setTimeout(resolve,0));
        body=JSON.parse(chunks.join(''));
      }else body=await response.json();
    }catch(error){throw new SessionHistoryError('response',error);}
    const data=body&&typeof body==='object'&&'data' in body?body.data:body;
    if(!data||typeof data!=='object'||!('messages' in data)||!Array.isArray(data.messages)||!data.messages.every(isStorableChatMessage))throw new SessionHistoryError('response','Invalid messages array');
    const payload=data as Record<string,unknown>&{messages:NormalizedMessage[]};
    return {messages:payload.messages,historyRevision:typeof payload.historyRevision==='string'?payload.historyRevision:undefined,total:typeof payload.total==='number'?payload.total:payload.messages.length,hasMore:Boolean(payload.hasMore),...('tokenUsage' in payload?{tokenUsage:payload.tokenUsage}:{})};
  }
}

class SessionHistoryError extends Error {
  readonly detail: unknown;
  constructor(readonly stage: 'request' | 'response', cause: unknown, readonly code?: string, readonly httpStatus?: number) {
    super(`Session history ${stage} failed`);
    this.detail = cause;
  }
}

function logHistoryFailure(sessionId: string, operation: string, error: unknown): void {
  const stage = error instanceof SessionHistoryError ? error.stage : 'merge';
  console.error(`[SessionStore] ${operation} ${stage} failed for ${sessionId}:`, error);
}

/**
 * Compute merged messages: server + realtime, deduped by id and adjacent
 * assistant echo (same trimmed text), so finalized stream rows do not stack
 * on top of the persisted copy before realtime is cleared.
 */
// Immutable history rows participate in many merges; parse each timestamp once.
// Check the source stamp too so legacy in-place corrections cannot retain an old key.
const messageTimes=new WeakMap<NormalizedMessage,{stamp:NormalizedMessage['timestamp'];time:number|null}>();
function readMessageTime(m: NormalizedMessage): number | null {
  const cached=messageTimes.get(m);if(cached&&cached.stamp===m.timestamp)return cached.time;
  const value=Date.parse(m.timestamp),time=Number.isFinite(value)?value:null;
  messageTimes.set(m,{stamp:m.timestamp,time});return time;
}

function compareMessagesChronologically(a: NormalizedMessage, b: NormalizedMessage): number {
  const timeA = readMessageTime(a) ?? 0;
  const timeB = readMessageTime(b) ?? 0;
  if (timeA !== timeB) {
    return timeA - timeB;
  }
  return 0;
}

/**
 * The time a row sorts by, which is its own except for one case.
 *
 * The optimistic echo of an edited message is the row whose clock cannot be
 * trusted against the rows around it. Providers that rewind by branching —
 * Codex has no way to resume a transcript partway, so an edit copies the kept
 * history into a new one — write the copy with the timestamps of the copy. So
 * every turn that survived the cut comes back from the next refresh stamped a
 * moment *after* the replacement was typed, and the message the user just sent
 * jumps to the top of the conversation.
 *
 * A replacement is by definition the newest thing in the conversation, so it
 * is sorted as such instead of by what the clock said when it was typed.
 */
function readSortTime(message: NormalizedMessage, replacementFloor: number): number {
  const time = readMessageTime(message) ?? 0;
  return message.replacesAnchorId ? Math.max(time, replacementFloor) : time;
}

/**
 * Count how many user turns precede `message` in a chronologically merged view
 * of server + realtime rows. Used to match a realtime row to the correct turn
 * on disk when several turns share identical assistant text.
 */
// Reconciliation asks this for every live assistant row. Sorting the entire
// transcript separately per row made large-session snapshot refreshes quadratic.
const turnOrdinals=new WeakMap<NormalizedMessage[],WeakMap<NormalizedMessage[],Map<string,number>>>();
function getUserTurnOrdinalBefore(message:NormalizedMessage,serverMessages:NormalizedMessage[],realtimeMessages:NormalizedMessage[]):number {
  let sources=turnOrdinals.get(serverMessages);
  if(!sources){sources=new WeakMap();turnOrdinals.set(serverMessages,sources);}
  let index=sources.get(realtimeMessages);
  if(!index){
    index=new Map();let users=0;
    for(const row of [...serverMessages,...realtimeMessages].sort(compareMessagesChronologically)){
      if(!index.has(row.id))index.set(row.id,Math.max(0,users-1));
      if(row.kind==='text'&&row.role==='user')users++;
    }
    sources.set(realtimeMessages,index);
  }
  return index.get(message.id)??0;
}

function findServerTurnRangeByOrdinal(
  serverMessages: NormalizedMessage[],
  turnOrdinal: number,
): { start: number; end: number } | null {
  let userCount = -1;
  let start = -1;

  for (let index = 0; index < serverMessages.length; index++) {
    const message = serverMessages[index];
    if (message.kind === 'text' && message.role === 'user') {
      userCount++;
      if (userCount === turnOrdinal) {
        start = index;
        break;
      }
    }
  }

  if (start < 0) {
    return null;
  }

  let end = serverMessages.length;
  for (let index = start + 1; index < serverMessages.length; index++) {
    if (serverMessages[index].kind === 'text' && serverMessages[index].role === 'user') {
      end = index;
      break;
    }
  }

  return { start, end };
}

function isAssistantTextEchoedInSameTurnOnServer(
  message: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): boolean {
  const assistantText = (message.content || '').trim();
  if (!assistantText) {
    return false;
  }

  const turnOrdinal = getUserTurnOrdinalBefore(message, serverMessages, realtimeMessages);
  const turnRange = findServerTurnRangeByOrdinal(serverMessages, turnOrdinal);
  if (!turnRange) {
    return false;
  }

  return serverMessages
    .slice(turnRange.start + 1, turnRange.end)
    .some((serverMessage) =>
      serverMessage.kind === 'text'
      && serverMessage.role === 'assistant'
      && (serverMessage.content || '').trim() === assistantText,
    );
}

/**
 * After `finalizeStreaming`, the client holds a synthetic assistant `text` row
 * while the sessions API soon returns the same reply with a different id.
 * Those sit back-to-back in merged order and look like duplicate bubbles until
 * A persisted-tail refresh reconciles realtime. Collapse same-text assistant rows and
 * stream_placeholder → text when content matches.
 */
function dedupeAdjacentAssistantEchoes(merged: NormalizedMessage[]): NormalizedMessage[] {
  const out: NormalizedMessage[] = [];
  for (const m of merged) {
    const prev = out[out.length - 1];
    if (prev) {
      if (prev.kind === 'stream_delta' && m.kind === 'text' && m.role === 'assistant') {
        const ps = (prev.content || '').trim();
        const ms = (m.content || '').trim();
        if (ps.length > 0 && ps === ms) {
          out[out.length - 1] = m;
          continue;
        }
      }
      if (
        prev.kind === 'text'
        && m.kind === 'text'
        && prev.role === 'assistant'
        && m.role === 'assistant'
      ) {
        const ms = (m.content || '').trim();
        if (ms.length > 0 && ms === (prev.content || '').trim()) {
          continue;
        }
      }
    }
    out.push(m);
  }
  return out;
}

/**
 * After a server refresh, drop only the realtime rows the persisted transcript
 * already owns. Anything not yet on disk (common right after `complete`, while
 * JSONL indexing lags) stays in `realtimeMessages` so the chat pane never
 * flashes the empty "Continue your conversation" state.
 */
// Weak keys release the coverage index with the immutable server snapshot.
const toolCoverage = new WeakMap<NormalizedMessage[], { ids: Set<string>; ranges: Array<{ start: number; end: number }> }>();
function historyOwnsTool(server: NormalizedMessage[], message: NormalizedMessage): boolean {
  if (message.kind !== 'tool_use' && message.kind !== 'tool_result' && !message.parentToolUseId) return false;
  let coverage=toolCoverage.get(server);
  if(!coverage){
    coverage={ids:new Set(server.flatMap(row=>row.historyToolGroup?.toolIds??[])),ranges:server.flatMap(row=>row.historyToolGroup&&!row.historyToolGroup.toolIds?[{start:Date.parse(row.timestamp),end:Date.parse(row.historyToolGroup.endTimestamp)}]:[])};
    toolCoverage.set(server,coverage);
  }
  if((message.toolId&&coverage.ids.has(message.toolId))||(message.parentToolUseId&&coverage.ids.has(message.parentToolUseId)))return true;
  // Legacy ranges are indexed once; modern outlines need no full-history scan.
  if(!coverage.ranges.length)return false;
  const time=Date.parse(message.timestamp);
  return coverage.ranges.some(range=>time>=range.start&&time<=range.end);
}

function pruneRealtimeSupersededByServer(
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): NormalizedMessage[] {
  if (realtimeMessages.length === 0) {
    return realtimeMessages;
  }

  const serverIds = new Set(serverMessages.map((message) => message.id));

  const reconciledRealtimeMessages = removeOptimisticUserEchoes(serverMessages, realtimeMessages);
  // If only one of two identical Steer inputs has reached history, keep both
  // echoes in the cache. The merge can then claim that history row once and
  // still display the other echo. Once both persist, both echoes are pruned.
  const pendingSteerTexts = new Set(
    reconciledRealtimeMessages
      .filter((message) => message.id.startsWith('steer_') && message.provider === 'codex' && message.kind === 'text' && message.role === 'user')
      .map((message) => message.content?.trim()),
  );
  const reconciledIds = new Set(reconciledRealtimeMessages.map((message) => message.id));

  return realtimeMessages.filter((message) => {
    if (!isStorableChatMessage(message)) return false;
    if (!reconciledIds.has(message.id) && !(
      message.id.startsWith('steer_')
      && message.provider === 'codex'
      && message.kind === 'text'
      && message.role === 'user'
      && pendingSteerTexts.has(message.content?.trim())
    )) {
      return false;
    }
    if (serverIds.has(message.id)) return false;
    if (historyOwnsTool(serverMessages,message)) return false;

    if (message.kind === 'stream_delta' || message.id === `__streaming_${message.sessionId}`) {
      if (isAssistantTextEchoedInSameTurnOnServer(message, serverMessages, realtimeMessages)) {
        return false;
      }
      return true;
    }

    if (message.kind === 'text' && message.role === 'assistant') {
      if (isAssistantTextEchoedInSameTurnOnServer(message, serverMessages, realtimeMessages)) {
        return false;
      }
      return true;
    }

    if (message.kind === 'text' && message.role === 'user') {
      return true;
    }

    if (message.kind === 'tool_use' && message.toolId) {
      if (serverMessages.some((serverMessage) => serverMessage.kind === 'tool_use' && serverMessage.toolId === message.toolId)) {
        return false;
      }
    }

    return true;
  });
}

function computeMerged(server: NormalizedMessage[], realtime: NormalizedMessage[]): NormalizedMessage[] {
  if (realtime.length === 0) {
    return dedupeAdjacentAssistantEchoes(server);
  }
  if (server.length === 0) {
    return dedupeAdjacentAssistantEchoes(realtime);
  }

  const serverIds = new Set(server.map((message) => message.id));
  const reconciledRealtime = removeOptimisticUserEchoes(server, realtime);
  const extra = reconciledRealtime.filter((message) => {
    if (historyOwnsTool(server,message)) return false;
    if (serverIds.has(message.id)) {
      return false;
    }
    return true;
  });

  if (extra.length === 0) {
    return dedupeAdjacentAssistantEchoes(server);
  }

  // Interleave by timestamp so live rows stay with their turn instead of
  // piling up at the bottom after every refresh. Sorting is stable and the
  // live rows come second, so a replacement that ties with the newest server
  // row still lands after it.
  const newestServerTime = server.reduce(
    (newest, message) => Math.max(newest, readMessageTime(message) ?? 0),
    0,
  );
  return dedupeAdjacentAssistantEchoes(
    [...server, ...extra].sort(
      (a, b) => readSortTime(a, newestServerTime) - readSortTime(b, newestServerTime),
    ),
  );
}

/**
 * Recompute slot.merged only when the input arrays have actually changed
 * (by reference). Returns true if merged was recomputed.
 */
function recomputeMergedIfNeeded(slot: SessionSlot): boolean {
  // Older clients could cache a control frame before validation existed. Heal
  // that slot before comparing memoized references or merging new history.
  const validServerMessages = slot.serverMessages.filter(isStorableChatMessage);
  const validRealtimeMessages = slot.realtimeMessages.filter(isStorableChatMessage);
  if (validServerMessages.length !== slot.serverMessages.length) {
    slot.serverMessages = validServerMessages;
  }
  if (validRealtimeMessages.length !== slot.realtimeMessages.length) {
    slot.realtimeMessages = validRealtimeMessages;
  }
  if (slot.serverMessages === slot._lastServerRef && slot.realtimeMessages === slot._lastRealtimeRef) {
    return false;
  }
  const merged = computeMerged(slot.serverMessages, slot.realtimeMessages);
  slot._lastServerRef = slot.serverMessages;
  slot._lastRealtimeRef = slot.realtimeMessages;
  slot.merged = merged;
  return true;
}

type LatestHistoryRefreshResult = {
  applied: boolean;
  changed: boolean;
  deferred: boolean;
};

type CanRequestHistory = () => boolean;

// Token usage is JSON response data, so compare its serialized value instead
// of treating each freshly parsed response object as a state change.
function hasEquivalentTokenUsage(left: unknown, right: unknown): boolean {
  return Object.is(left, right) || JSON.stringify(left) === JSON.stringify(right);
}

function olderPagePrecedesCachedHistory(
  olderMessages: NormalizedMessage[],
  cachedMessages: NormalizedMessage[],
): boolean {
  const olderNewest = olderMessages[olderMessages.length - 1];
  const cachedOldest = cachedMessages[0];
  if (!olderNewest || !cachedOldest) return true;

  const olderTime = readMessageTime(olderNewest);
  const cachedTime = readMessageTime(cachedOldest);
  return olderTime === null || cachedTime === null || olderTime <= cachedTime;
}

/**
 * Fetches and atomically applies a bounded persisted-tail reconciliation.
 * Every request is finite. Claude/Codex bridge discovery may use more than one
 * bounded chunk because their response `total` omits paginated tool results.
 */
async function refreshLatestSlotFromServer(
  sessionId: string,
  slot: SessionSlot,
  limit: number,
  canRequest: CanRequestHistory = () => true,
): Promise<LatestHistoryRefreshResult> {
  if (!canRequest()) {
    return { applied: false, changed: false, deferred: true };
  }

  const previousServerMessages = slot.serverMessages;
  const previousTotal = slot.total;
  const previousHasMore = slot.hasMore;
  const latestPage = await requestSessionHistoryPage(sessionId, {
    limit,
    offset: 0,
  });

  let nextServerMessages: NormalizedMessage[] | null = null;
  let nextHasMore = previousHasMore;

  // A page with no older rows is the complete authoritative transcript. This
  // also removes cached rows after a provider-side truncation.
  if (!latestPage.hasMore) {
    nextServerMessages = latestPage.messages;
    nextHasMore = false;
  } else if (previousServerMessages.length === 0) {
    nextServerMessages = latestPage.messages;
    nextHasMore = true;
  } else {
    let fetchedWindow = latestPage.messages;
    let oldestFetchedPage = latestPage;
    let bridgeRowsFetched = 0;
    let reachedStartOfHistory = false;
    let mergedPage = mergeLatestServerPage(previousServerMessages, fetchedWindow);

    while (
      mergedPage.overlapLength === 0
      && !hasReachedCachedTailTimeBoundary(previousServerMessages, fetchedWindow)
    ) {
      const bridgeRequest = planLatestPageBridge(
        previousServerMessages,
        latestPage.messages,
        previousTotal,
        latestPage.total,
        bridgeRowsFetched,
      );
      if (!bridgeRequest) break;
      if (!canRequest()) {
        return { applied: false, changed: false, deferred: true };
      }

      const bridgePage = await requestSessionHistoryPage(sessionId, bridgeRequest);
      if (bridgePage.total !== latestPage.total) {
        console.warn(`[SessionStore] History changed while bridging ${sessionId}; retaining cached suffix.`);
        return { applied: false, changed: false, deferred: false };
      }
      if (bridgePage.messages.length === 0) break;

      const bridgeMerge = mergeOlderServerPage(fetchedWindow, bridgePage.messages);
      if (
        bridgeMerge.overlapLength > 0
        || !olderPagePrecedesCachedHistory(bridgePage.messages, fetchedWindow)
      ) {
        console.warn(`[SessionStore] History shifted while bridging ${sessionId}; retaining cached suffix.`);
        return { applied: false, changed: false, deferred: false };
      }

      fetchedWindow = bridgeMerge.messages;
      oldestFetchedPage = bridgePage;
      bridgeRowsFetched += bridgePage.messages.length;
      mergedPage = mergeLatestServerPage(previousServerMessages, fetchedWindow);

      if (!bridgePage.hasMore) {
        reachedStartOfHistory = true;
        break;
      }
    }

    if (reachedStartOfHistory) {
      nextServerMessages = fetchedWindow;
      nextHasMore = false;
    } else if (mergedPage.overlapLength > 0) {
      nextServerMessages = mergedPage.messages;
      nextHasMore = resolveLatestPagePagination(
        previousServerMessages.length,
        nextServerMessages.length,
        previousHasMore,
        oldestFetchedPage.hasMore,
      ).hasMore;
    }
  }

  let changed = false;
  if (
    latestPage.tokenUsage !== undefined
    && !hasEquivalentTokenUsage(latestPage.tokenUsage, slot.tokenUsage)
  ) {
    slot.tokenUsage = latestPage.tokenUsage;
    changed = true;
  }

  if (!nextServerMessages) {
    console.warn(`[SessionStore] Could not bridge latest history for ${sessionId}; retaining cached suffix.`);
    return { applied: false, changed, deferred: false };
  }

  if (!canRequest()) return { applied: false, changed: false, deferred: true };
  const equivalent = await equalOutlineRows(slot.serverMessages, nextServerMessages);
  if (!canRequest()) return { applied: false, changed: false, deferred: true };
  discardObsoleteRestoredLiveRows(slot, latestPage.historyRevision);
  slot.historyRevision = latestPage.historyRevision;
  slot.serverMessages = equivalent ? slot.serverMessages : nextServerMessages;
  slot.total = latestPage.total;
  slot.offset = nextServerMessages.length;
  slot.hasMore = nextHasMore;
  slot.fetchedAt = Date.now();
  slot.realtimeMessages = pruneRealtimeSupersededByServer(
    slot.serverMessages,
    slot.realtimeMessages,
  );
  recomputeMergedIfNeeded(slot);

  return { applied: true, changed: true, deferred: false };
}

// ─── Stale threshold ─────────────────────────────────────────────────────────

const STALE_THRESHOLD_MS = 30_000;

const MAX_REALTIME_MESSAGES = 500;

function discardObsoleteRestoredLiveRows(slot: SessionSlot, revision?: string): void {
  if (!revision || revision === slot.historyRevision || !slot._restoredRealtimeIds?.size) return;
  slot.realtimeMessages = slot.realtimeMessages.filter(row => !slot._restoredRealtimeIds!.has(row.id));
  slot._restoredRealtimeIds.clear();
}

// ─── Hook ────────────────────────────────────────────────────────────────────

function sessionCacheKey(sessionId: string): string {
  return `${getHubResourceBackend('session',sessionId) ?? 'local'}:${sessionId}`;
}

export function useSessionStore() {
  const account = useOptionalAuth()?.user?.id ?? null;
  // Each account owns a separate cache. In-flight reads from a previous account
  // retain only their abandoned map and cannot populate the newly visible store.
  const cache = useMemo(() => ({ account, slots: new Map<string, SessionSlot>(), writes: new Map<string, ReturnType<typeof setTimeout>>(), listeners: new Map<string, Set<() => void>>(), revisions: new Map<string, number>() }), [account]);
  const store = cache.slots;
  const subscribeSession = useCallback((id: string, listener: () => void) => {
    const key = sessionCacheKey(id);
    const listeners = cache.listeners.get(key) ?? new Set<() => void>();
    listeners.add(listener); cache.listeners.set(key, listeners);
    return () => { listeners.delete(listener); if (!listeners.size) cache.listeners.delete(key); };
  }, [cache]);
  const getSessionRevision = useCallback((id: string) => cache.revisions.get(sessionCacheKey(id)) ?? 0, [cache]);

  const persistentKey = useCallback((sessionId: string) => account === null ? null : JSON.stringify([String(account), sessionCacheKey(sessionId)]), [account]);
  const forgetPersistent = useCallback((sessionId: string, slot: SessionSlot) => {
    slot._cacheEpoch++;
    const key = sessionCacheKey(sessionId);
    clearTimeout(cache.writes.get(key)); cache.writes.delete(key);
    void deleteSessionOutline(persistentKey(sessionId));
  }, [cache, persistentKey]);
  const activeSessionIdRef = useRef<string | null>(null);
  // A stable reader lets the workspace invalidate its memoized chat child
  // when the shared cache changes, without replacing the store API object.
  const revisionRef = useRef(0);
  const getRevision = useCallback(() => revisionRef.current, []);
  // Bump to force re-render — only when the active session's data changes.
  // Session ids are stable for the whole conversation lifetime (the backend
  // allocates them before the first send), so slots are keyed directly with
  // no alias/redirect indirection.
  const [, setTick] = useState(0);
  // Progress-only notifications reuse the same immutable transcript and need no question rescan.
  const inputStatusSources=useRef(new WeakSet<NormalizedMessage[]>());
  const notify = useCallback((sessionId: string) => {
    revisionRef.current += 1;
    const slot = store.get(sessionCacheKey(sessionId));
    // Throttle snapshots, not token events. IndexedDB writes never block message acknowledgement.
    const key = sessionCacheKey(sessionId);
    const diskKey = persistentKey(sessionId);
    cache.revisions.set(key, (cache.revisions.get(key) ?? 0) + 1);
    for (const listener of cache.listeners.get(key) ?? []) listener();

    if (slot && (slot.fetchedAt || slot.realtimeMessages.length) && diskKey && !cache.writes.has(key)) {
      cache.writes.set(key, setTimeout(() => {
        cache.writes.delete(key);
        if (store.get(key) !== slot || (!slot.fetchedAt && !slot.realtimeMessages.length)) return;
        void writeSessionOutline(diskKey, {
          serverMessages: slot.serverMessages, realtimeMessages: slot.realtimeMessages,
          fetchedAt: slot.fetchedAt, total: slot.total, hasMore: slot.hasMore, offset: slot.offset,
          historyRevision: slot.historyRevision, tokenUsage: slot.tokenUsage, hubSync: slot.hubSync,
        });
      }, 1000));
    }
    if (slot && slot.merged.length && !inputStatusSources.current.has(slot.merged)) {
      inputStatusSources.current.add(slot.merged);
      const questions = normalizedToChatMessages(slot.merged).flatMap(message => Array.isArray(message.codexQuestions)
        ? message.codexQuestions.map(question => ({ ...question, askedAt: new Date(message.timestamp).getTime() })) : []);
      const anchoredInputs = slot.merged.filter(message => message.role === 'user' && message.transcriptAnchorId);
      const latestRound = anchoredInputs.reduce((latest, message) => Math.max(latest, Date.parse(message.timestamp) || 0), 0);
      reconcileSessionInputStatus(sessionId, questions, latestRound || undefined);
    }
    if (sessionId === activeSessionIdRef.current) {
      setTick(n => n + 1);
    }
  }, [store, cache, persistentKey]);

  const setActiveSession = useCallback((sessionId: string | null, releasingSessionId?:string) => {
    if(!sessionId && releasingSessionId && activeSessionIdRef.current!==releasingSessionId)return;
    activeSessionIdRef.current = sessionId;
  }, []);

  const getSlot = useCallback((sessionId: string): SessionSlot => {
    const key=sessionCacheKey(sessionId);
    if (!store.has(key)) {
      store.set(key, createEmptySlot());
      // Outlines are cheap, but an unbounded tab lifetime still needs an LRU
      // ceiling. Never evict an active stream or a slot with pending live data.
      if(store.size>64){for(const [oldKey,slot] of store){
        if(store.size<=64)break;
        if(oldKey!==key&&!cache.listeners.get(oldKey)?.size&&!cache.writes.has(oldKey)&&oldKey!==sessionCacheKey(activeSessionIdRef.current??'')&&slot.status==='idle'&&!slot.realtimeMessages.length)store.delete(oldKey);
      }}
    }
    return store.get(key)!;
  }, [store, cache]);

  /**
   * Fetch messages from the provider sessions endpoint and populate serverMessages.
   *
   * Provider and project metadata are resolved server-side from `sessionId`.
   * The endpoint returns the standard `{ success, data }` envelope.
   */
  const fetchFromServer = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number | null;
      offset?: number;
      canRequest?: CanRequestHistory;
      /** Retry without replacing cached content/error feedback with a loading state. */
      background?: boolean;
    } = {},
  ) => {
    const slot = getSlot(sessionId);
    if (!opts.background) slot.status = slot.fetchedAt ? 'idle' : slot.merged.length ? 'streaming' : 'loading';
    slot.historyProgress={stage:'reading'};
    notify(sessionId);

    return enqueueHistoryMutation(slot, async () => {
      const { canRequest = () => true, background: _background, ...requestOptions } = opts;
      if (!canRequest()) {
        slot.status = 'idle';
        slot.historyProgress = undefined;
        notify(sessionId);
        return null;
      }

      try {
        const epoch = slot._cacheEpoch;
        let validated = false;
        const diskRead = !slot.fetchedAt ? readSessionOutline(persistentKey(sessionId)).then(saved => {
          if (!saved || validated || slot.fetchedAt || epoch !== slot._cacheEpoch
            || store.get(sessionCacheKey(sessionId)) !== slot || !canRequest()) return;
          slot.serverMessages = saved.serverMessages;
          const liveIds = new Set(slot.realtimeMessages.map(row => row.id));
          const restored = saved.realtimeMessages.filter(row => !liveIds.has(row.id));
          slot._restoredRealtimeIds = new Set(restored.map(row => row.id));
          slot.realtimeMessages = [...restored, ...slot.realtimeMessages];
          slot.total = saved.total; slot.offset = saved.offset; slot.hasMore = saved.hasMore;
          slot.fetchedAt = saved.fetchedAt || 1; slot.historyRevision = saved.historyRevision; slot.hubSync = saved.hubSync;
          if (saved.tokenUsage !== undefined) slot.tokenUsage = saved.tokenUsage;
          if (slot.status !== 'error') slot.status = 'idle';
          recomputeMergedIfNeeded(slot); notify(sessionId);
        }) : Promise.resolve();
        // Background startup uses a fast local snapshot for conditional validation.
        // A stalled IndexedDB must never prevent a network request or foreground view.
        if (opts.background) await Promise.race([diskRead, new Promise<void>(resolve => setTimeout(resolve, 100))]);
        if (!canRequest() || epoch !== slot._cacheEpoch) return null;
        const cached = slot.historyRevision && !slot.hasMore ? {
          messages: slot.serverMessages, historyRevision: slot.historyRevision,
          total: slot.total, hasMore: slot.hasMore, tokenUsage: slot.tokenUsage,
        } : undefined;
        const data = await requestSessionHistoryPage(sessionId, requestOptions, 'outline', progress => {
          if (store.get(sessionCacheKey(sessionId)) === slot && canRequest()) {
            slot.historyProgress = progress;
            if (slot.status === 'loading') notify(sessionId);
          }
        }, cached);
        validated = true;
        if(store.get(sessionCacheKey(sessionId)) !== slot || !canRequest() || epoch !== slot._cacheEpoch) {
          if(store.get(sessionCacheKey(sessionId))===slot){slot.status='idle';slot.historyProgress=undefined;notify(sessionId);}
          return null;
        }
        const equivalent = await equalOutlineRows(slot.serverMessages, data.messages);
        if (epoch !== slot._cacheEpoch || !canRequest()) { slot.status = 'idle'; notify(sessionId); return null; }
        discardObsoleteRestoredLiveRows(slot, data.historyRevision);
        slot.historyRevision = data.historyRevision;
        slot.serverMessages = equivalent ? slot.serverMessages : data.messages;
        slot.total = data.total;
        slot.hasMore = data.hasMore;
        slot.offset = (requestOptions.offset ?? 0) + data.messages.length;
        slot.fetchedAt = Date.now();
        slot.status = 'idle';
        slot.historyProgress={stage:'ready'};
        slot.historyErrorCode = undefined;
        slot.realtimeMessages = pruneRealtimeSupersededByServer(
          slot.serverMessages,
          slot.realtimeMessages,
        );
        recomputeMergedIfNeeded(slot);
        if (data.tokenUsage !== undefined) {
          slot.tokenUsage = data.tokenUsage;
        }

        notify(sessionId);
        return slot;
      } catch (error) {
        logHistoryFailure(sessionId, 'fetch', error);
        if (error instanceof SessionHistoryError && [401, 403, 404, 410].includes(error.httpStatus ?? 0)) {
          forgetPersistent(sessionId, slot);
          slot.serverMessages = EMPTY; slot.realtimeMessages = EMPTY; slot.fetchedAt = 0;
          recomputeMergedIfNeeded(slot);
        }
        slot.status = 'error';
        slot.historyProgress=undefined;
        slot.historyErrorCode = error instanceof SessionHistoryError ? error.code : undefined;
        notify(sessionId);
        return slot;
      }
    });
  }, [getSlot, notify, store, persistentKey, forgetPersistent]);

  /**
   * Load older (paginated) messages and prepend to serverMessages.
   */
  const fetchMore = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number;
      canRequest?: CanRequestHistory;
    } = {},
  ) => {
    const slot = getSlot(sessionId);
    return enqueueHistoryMutation(slot, async () => {
      let prependedCount = 0;
      let changed = false;
      const canRequest = opts.canRequest ?? (() => true);
      if (!slot.hasMore || !canRequest()) return { slot, prependedCount };

      try {
        // A tail-relative offset can shift while JSONL is still growing. One
        // bounded latest-page reconciliation realigns the cache, after which
        // the older-page request is retried once with the new raw-row offset.
        for (let attempt = 0; attempt < 2 && slot.hasMore; attempt++) {
          if (!canRequest()) break;

          const cachedMessages = slot.serverMessages;
          const expectedTotal = slot.total;
          const data = await requestSessionHistoryPage(sessionId, {
            limit: opts.limit ?? SESSION_MESSAGES_PAGE_SIZE,
            offset: slot.offset,
          });
          const olderMerge = mergeOlderServerPage(cachedMessages, data.messages);
          const shiftedWhileFetching = (
            data.total !== expectedTotal
            || olderMerge.overlapLength > 0
            || !olderPagePrecedesCachedHistory(data.messages, cachedMessages)
          );

          if (shiftedWhileFetching) {
            if (attempt > 0 || !canRequest()) break;
            const latestResult = await refreshLatestSlotFromServer(
              sessionId,
              slot,
              SESSION_MESSAGES_PAGE_SIZE,
              canRequest,
            );
            changed = changed || latestResult.changed;
            if (!latestResult.applied) break;
            continue;
          }

          slot.serverMessages = olderMerge.messages;
          slot.hasMore = data.hasMore;
          slot.total = data.total;
          slot.offset = slot.serverMessages.length;
          prependedCount = olderMerge.prependedCount;
          if (data.tokenUsage !== undefined) {
            slot.tokenUsage = data.tokenUsage;
          }
          recomputeMergedIfNeeded(slot);
          changed = true;
          break;
        }

        if (changed) notify(sessionId);
        return { slot, prependedCount };
      } catch (error) {
        logHistoryFailure(sessionId, 'fetchMore', error);
        if (changed) notify(sessionId);
        return { slot, prependedCount };
      }
    });
  }, [getSlot, notify]);

  /**
   * Append a realtime (WebSocket) message to the correct session slot.
   * This works regardless of which session is actively viewed.
   */
  /**
   * Drops the message carrying `anchorId` and everything after it.
   *
   * Sent when an already-sent message is edited: the replacement streams in
   * from the provider, so the rows it supersedes have to go first or the
   * transcript shows the question twice. Runs on every subscribed client, not
   * just the one that made the edit.
   */
  // Reverted history must not be resurrected by realtime rows or persistent cache hydration.
  const resetHistory = useCallback((sessionId: string) => {
    const slot = getSlot(sessionId);
    forgetPersistent(sessionId, slot);
    slot.serverMessages = EMPTY; slot.realtimeMessages = EMPTY;
    slot.total = 0; slot.offset = 0; slot.hasMore = false;
    slot.fetchedAt = 0; slot.historyRevision = undefined; slot.hubSync = undefined;
    recomputeMergedIfNeeded(slot); notify(sessionId);
  }, [getSlot, forgetPersistent, notify]);

  const truncateAt = useCallback((sessionId: string, anchorId: string) => {
    const slot = store.get(sessionCacheKey(sessionId));
    if (!slot) return;
    forgetPersistent(sessionId, slot);

    const cutIndex = slot.serverMessages.findIndex(
      (message) => message.transcriptAnchorId === anchorId,
    );
    if (cutIndex < 0) return;

    slot.serverMessages = slot.serverMessages.slice(0, cutIndex);
    // Anything already streamed belonged to the turn being replaced — except
    // the replacement itself. The client that made the edit appends its
    // optimistic echo before the server acknowledges, so clearing live rows
    // outright took the message the user had just sent with it, and it only
    // came back when the run finished and the transcript was re-read.
    // Only the last one: a send that was refused leaves its echo behind, so a
    // second attempt at the same message would otherwise survive the cut
    // alongside the abandoned first and show the user both.
    const replacements = slot.realtimeMessages.filter(
      (message) => message.replacesAnchorId === anchorId,
    );
    slot.realtimeMessages = replacements.length > 0
      // Stamped here because this is the only place that knows how much of the
      // conversation survived, which is what tells the echo apart from the
      // turns it now sits after.
      ? [{ ...replacements[replacements.length - 1], replacesAfterRowCount: cutIndex }]
      : EMPTY;
    // `total` counts what the server would serve; it is about to be re-fetched
    // anyway, but leaving it high makes the pager offer pages that do not exist.
    slot.total = slot.serverMessages.length;
    slot.offset = slot.serverMessages.length;
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [notify, store, forgetPersistent]);

  // Replay pages commit once so background catch-up cannot re-sort a large transcript per event.
  const appendRealtimeBatch = useCallback((sessionId: string, messages: NormalizedMessage[], options: { durable?: boolean } = {}) => {
    const slot = getSlot(sessionId);
    const validServer=slot.serverMessages.filter(isStorableChatMessage);
    const serverMessages=validServer.length===slot.serverMessages.length?slot.serverMessages:validServer;
    const updated = slot.realtimeMessages.filter(isStorableChatMessage);
    let changed = false;
    for (const msg of messages) {
      if (!isStorableChatMessage(msg)) {
        const row = msg && typeof msg === 'object' ? msg as unknown as Record<string, unknown> : {};
        console.warn('[SessionStore] Ignored invalid realtime message', {
          kind: row.kind,
          sessionId,
          missingId: typeof row.id !== 'string' || row.id.length === 0,
        });
        continue;
      }
      slot._restoredRealtimeIds?.delete(msg.id);
      const normalizedMessage =
        msg.sessionId === sessionId
          ? msg
          : { ...msg, sessionId };
      const realtimeMessages = updated;
      // Providers send successive snapshots of a live item with the same id.
      // Replace its row in place so text and tool progress grow without duplicates.
      const existingIndex = realtimeMessages.findIndex((message) => message.id === normalizedMessage.id);
      const previous = existingIndex >= 0 ? realtimeMessages[existingIndex] : undefined;
      // Hub cursor replay may arrive after a newer direct WebSocket snapshot.
      // Older event sequences/tool versions must not roll a live item backwards.
      if (previous && ((previous.runId === normalizedMessage.runId && typeof previous.seq === 'number' && typeof normalizedMessage.seq === 'number' && previous.seq > normalizedMessage.seq)
        || (previous.historyToolDetail?.revision === normalizedMessage.historyToolDetail?.revision && (previous.historyToolDetail?.version ?? 0) > (normalizedMessage.historyToolDetail?.version ?? 0)))) continue;
      changed = true;
      if (existingIndex >= 0) {
        updated[existingIndex] = {
          ...normalizedMessage,
          // A native-anchor update/replay may omit attribution. Keep the exact
          // accepted row's author unless the server supplies a newer identity.
          sender: normalizedMessage.sender ?? updated[existingIndex].sender,
          timestamp: updated[existingIndex].timestamp,
        };
      } else {
        updated.push(normalizedMessage);
      }
      if (!options.durable && updated.length > MAX_REALTIME_MESSAGES) {
        // Keep accepted input visible while a long turn outpaces its REST snapshot.
        const progressIndex = updated.findIndex(message => !(message.kind === 'text' && message.role === 'user'));
        updated.splice(progressIndex >= 0 ? progressIndex : 0, 1);
      }
    }
    if (!changed) return;
    // Compute before committing either array: one malformed row cannot leave
    // a partially updated cache that makes every later refresh fail.
    const merged = computeMerged(serverMessages, updated);
    slot.serverMessages = serverMessages;
    slot.realtimeMessages = updated;
    slot.merged = merged;
    slot._lastServerRef = serverMessages;
    slot._lastRealtimeRef = updated;
    // Replay/live input is usable before the cold HTTP outline finishes.
    if (slot.status === 'loading') slot.status = 'streaming';
    notify(sessionId);
  }, [getSlot, notify]);
  const appendRealtime = useCallback((sessionId: string, message: NormalizedMessage) => {
    appendRealtimeBatch(sessionId, [message]);
  }, [appendRealtimeBatch]);

  /**
   * Refreshes only the persisted tail and stitches it onto the contiguous
   * cached suffix. Large turns request a small offset bridge rather than the
   * whole transcript, and the final state is applied atomically.
   */
  const refreshLatestFromServer = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number;
      canRequest?: CanRequestHistory;
    } = {},
  ) => {
    const slot = getSlot(sessionId);

    return enqueueHistoryMutation(slot, async () => {
      // Cached content remains visible while HTTP, parsing and reconciliation run.
      slot.historyProgress = { stage: 'reading' };
      notify(sessionId);
      try {
        const epoch = slot._cacheEpoch;
        const result = await refreshLatestSlotFromServer(
          sessionId,
          slot,
          opts.limit ?? SESSION_MESSAGES_PAGE_SIZE,
          () => epoch === slot._cacheEpoch && (opts.canRequest?.() ?? true),
        );
        slot.historyErrorCode = undefined;
        if (slot.status === 'error') slot.status = 'idle';
        slot.historyProgress = { stage: 'ready' };
        notify(sessionId);
        return { slot, ...result };
      } catch (error) {
        logHistoryFailure(sessionId, 'latest refresh', error);
        if (error instanceof SessionHistoryError && [401, 403, 404, 410].includes(error.httpStatus ?? 0)) {
          forgetPersistent(sessionId, slot);
          slot.serverMessages = EMPTY; slot.realtimeMessages = EMPTY; slot.fetchedAt = 0;
          recomputeMergedIfNeeded(slot);
        }
        slot.status = 'error';
        slot.historyProgress=undefined;
        slot.historyErrorCode = error instanceof SessionHistoryError ? error.code : undefined;
        notify(sessionId);
        return { slot, applied: false, changed: false, deferred: false };
      }
    });
  }, [getSlot, notify, forgetPersistent]);

  /**
   * Check if a session's data is stale (>30s old).
   */
  const isStale = useCallback((sessionId: string) => {
    const slot = store.get(sessionCacheKey(sessionId));
    if (!slot) return true;
    return Date.now() - slot.fetchedAt > STALE_THRESHOLD_MS;
  }, [store]);

  /**
   * Update or create a streaming message (accumulated text so far).
   * Uses a well-known ID so subsequent calls replace the same message.
   */
  const updateStreaming = useCallback((sessionId: string, accumulatedText: string, msgProvider: LLMProvider) => {
    const slot = getSlot(sessionId);
    const streamId = `__streaming_${sessionId}`;
    const msg: NormalizedMessage = {
      id: streamId,
      sessionId,
      timestamp: new Date().toISOString(),
      provider: msgProvider,
      kind: 'stream_delta',
      content: accumulatedText,
    };
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    if (idx >= 0) {
      slot.realtimeMessages = [...slot.realtimeMessages];
      slot.realtimeMessages[idx] = msg;
    } else {
      slot.realtimeMessages = [...slot.realtimeMessages, msg];
    }
    recomputeMergedIfNeeded(slot);
    if (slot.status === 'loading') slot.status = 'streaming';
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Finalize streaming: convert the streaming message to a regular text message.
   * The well-known streaming ID is replaced with a unique text message ID.
   */
  const finalizeStreaming = useCallback((sessionId: string) => {
    const slot = store.get(sessionCacheKey(sessionId));
    if (!slot) return;
    const streamId = `__streaming_${sessionId}`;
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    if (idx >= 0) {
      const stream = slot.realtimeMessages[idx];
      slot.realtimeMessages = [...slot.realtimeMessages];
      slot.realtimeMessages[idx] = {
        ...stream,
        id: `text_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        kind: 'text',
        role: 'assistant',
      };
      recomputeMergedIfNeeded(slot);
      notify(sessionId);
    }
  }, [notify, store]);

  // Only a receipt for this client's own send may fill missing attribution.
  // Never replace a server-authenticated author or guess from transcript text.
  const confirmUserSender=useCallback((sessionId:string,messageId:string,sender:MessageSender)=>{
    const slot=getSlot(sessionId);let changed=false;
    const enrich=(rows:NormalizedMessage[])=>rows.map(row=>{
      if(row.id!==messageId||row.sender||row.kind!=='text'||row.role!=='user')return row;
      changed=true;return {...row,sender};
    });
    slot.serverMessages=enrich(slot.serverMessages);slot.realtimeMessages=enrich(slot.realtimeMessages);
    if(changed){recomputeMergedIfNeeded(slot);notify(sessionId);}
  },[getSlot,notify]);

  // Export explicitly opts into full tool payloads without replacing the lightweight screen cache.
  const fetchFullTranscript = useCallback(async (sessionId: string): Promise<NormalizedMessage[]> => {
    const data = await requestSessionHistoryPage(sessionId, {limit:null,offset:0}, 'full');
    const messages=computeMerged(data.messages,getSlot(sessionId).realtimeMessages);
    // Export is explicit full-content access; hydrate only the live rows that
    // have not reached the provider snapshot, without changing the screen cache.
    for(let offset=0;offset<messages.length;offset+=4){
      await Promise.all(messages.slice(offset,offset+4).map(async(message,index)=>{
        if(!message.historyToolDetail)return;
        const response=await api.providers.historyDetail(message.historyToolDetail,message.historyToolDetail.id);
        if(!response.ok)throw new Error('Could not load a live tool for export.');
        const body=await response.json() as {data:NormalizedMessage};
        const {historyToolDetail:_ref,...detail}=body.data;messages[offset+index]=detail;
      }));
    }
    return messages;
  }, [getSlot]);

  /**
   * Get merged messages for a session (for rendering).
   */
  const getMessages = useCallback((sessionId: string): NormalizedMessage[] => {
    return store.get(sessionCacheKey(sessionId))?.merged ?? EMPTY;
  }, [store]);

  /**
   * Get session slot (for status, pagination info, etc.).
   */
  const getSessionSlot = useCallback((sessionId: string): SessionSlot | undefined => {
    return store.get(sessionCacheKey(sessionId));
  }, [store]);

  const readHubCheckpoint = useCallback(async (id: string) => {
    return getSessionSlot(id)?.hubSync ?? readOutlineHubCheckpoint(persistentKey(id));
  }, [getSessionSlot, persistentKey]);
  const hydrateHubCache = useCallback(async (id: string) => {
    const slot = getSlot(id), epoch = slot._cacheEpoch;
    if (slot.fetchedAt) return;
    const saved = await readSessionOutline(persistentKey(id));
    if (!saved || slot.fetchedAt || slot._cacheEpoch !== epoch) return;
    slot.serverMessages = saved.serverMessages;
    const live = new Set(slot.realtimeMessages.map(row => row.id));
    slot.realtimeMessages = [...saved.realtimeMessages.filter(row => !live.has(row.id)), ...slot.realtimeMessages];
    slot.fetchedAt = saved.fetchedAt || 1; slot.total = saved.total; slot.hasMore = saved.hasMore;
    slot.offset = saved.offset; slot.historyRevision = saved.historyRevision; slot.hubSync = saved.hubSync;
    slot.tokenUsage = saved.tokenUsage; recomputeMergedIfNeeded(slot); notify(id);
  }, [getSlot, persistentKey, notify]);
  const commitHubCheckpoint = useCallback(async (id: string, checkpoint: HubHistoryCheckpoint) => {
    const slot = getSlot(id); slot.hubSync = checkpoint;
    await writeSessionOutline(persistentKey(id), {
      serverMessages:slot.serverMessages,realtimeMessages:slot.realtimeMessages,
      fetchedAt:slot.fetchedAt,total:slot.total,hasMore:slot.hasMore,offset:slot.offset,
      historyRevision:slot.historyRevision,tokenUsage:slot.tokenUsage,hubSync:checkpoint,
    });
    notify(id);
  }, [getSlot, persistentKey, notify]);

  return useMemo(() => ({
    readHubCheckpoint, hydrateHubCache, commitHubCheckpoint,
    isObserved: (id: string) => Boolean(cache.listeners.get(sessionCacheKey(id))?.size),
    getRevision, subscribeSession, getSessionRevision,
    fetchFullTranscript,
    confirmUserSender,
    fetchFromServer,
    fetchMore,
    appendRealtime, appendRealtimeBatch,
    resetHistory,
    truncateAt,
    refreshLatestFromServer,
    setActiveSession,
    isStale,
    updateStreaming,
    finalizeStreaming,
    getMessages,
    getSessionSlot,
  }), [readHubCheckpoint, hydrateHubCache, commitHubCheckpoint, cache, subscribeSession, getSessionRevision, resetHistory, getRevision, fetchFullTranscript, confirmUserSender, fetchFromServer, fetchMore, appendRealtime, appendRealtimeBatch, truncateAt, refreshLatestFromServer, setActiveSession, isStale, updateStreaming, finalizeStreaming, getMessages, getSessionSlot]);
}

/** Full store API returned by useSessionStore; chat hooks take it as a parameter. */
export type SessionStore = ReturnType<typeof useSessionStore>;
