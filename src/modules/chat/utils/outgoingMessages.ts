import { api, ApiRequestError, readApiJson } from '@/shared/api';
import { appendQueuedMessage } from '@/shared/chatDrafts';
import { getHubStorageKey, registerHubResourceBackend } from '@/shared/utils';
import type { ChatAttachment, OutgoingMessage, ServerEvent } from '@/shared/types';
import { persistOutgoingMessage, readOutgoingMessages, removeOutgoingMessage } from '@/modules/chat/utils/outgoingMessageStorage';

type Transport = {
  account: string;
  send: (frame: unknown) => boolean | void;
  subscribe?: (listener: (event: ServerEvent) => void) => () => void;
};
type Callbacks = {
  upload(files: File[], backendId?: string): Promise<unknown[]>;
  created?(job: OutgoingMessage, name: string): void;
  accepted?(job: OutgoingMessage, messageId: string): void;
};
// Unconfirmed payloads live outside React so navigation cannot interrupt delivery.
const jobs = new Map<string, OutgoingMessage>();
// Only durably retained payloads may touch the network, including when storage writes complete out of order.
const persisted = new Set<string>();
// Prevent retry clicks from racing an explicitly confirmed blocked-message cleanup.
const discarding = new Set<string>();
// A disk read started before cleanup must not restore a discarded row later.
const discarded = new Set<string>();
// Retain each submission's original destination callbacks after its composer unmounts.
const callbacks = new Map<string, Callbacks>();
// One worker per conversation preserves ordering through retries and session creation.
const working = new Map<string, number>();
// Notify transcript projections only when delivery state changes.
const listeners = new Set<() => void>();
// Track backoff waits so teardown does not leave sleeping workers behind.
const waiters = new Set<() => void>();
// Dispose pending WebSocket subscriptions on window teardown.
const receiptCancels = new Set<() => void>();
// One delayed indicator timer per message avoids render polling.
const timers = new Map<string, ReturnType<typeof setTimeout>>();
// Reuse and release attachment object URLs across renders.
const previews = new Map<string, string[]>();
// Restore IndexedDB once per authenticated account.
const hydrated = new Set<string>();
// Map an unallocated draft chain to its eventual server conversation.
const sessionAliases = new Map<string, string>();
// Keep queued follow-ups in the same chain after the new session receives an ID.
const sessionGroups = new Map<string, string>();
const groupKey = (job: OutgoingMessage) => (job.sessionId && sessionGroups.get(`${job.account}:${job.sessionId}`)) || `${job.account}:${job.scope}`;
// Awaiters settle on acceptance or an explicit blocked state, independent of React.
const completions = new Map<string, { promise: Promise<void>; resolve(): void }>();
// The active account binds a reconnect-aware WebSocket transport.
let transport: Transport | undefined;
// Restored jobs have no mounted origin composer; use destination-aware callbacks.
let fallbackCallbacks: Callbacks | undefined;
// Stable snapshot identity is required by useSyncExternalStore.
let snapshot: OutgoingMessage[] = [];
// A new epoch invalidates in-flight workers after teardown.
let generation = 0;
const emit = () => { snapshot = [...jobs.values()].sort((a, b) => a.createdAt - b.createdAt); listeners.forEach(listener => listener()); };
const update = (job: OutgoingMessage, change: Partial<OutgoingMessage>) => { Object.assign(job, change); emit(); };
const delay = (ms: number) => new Promise<void>(resolve => {
  const finish = () => { clearTimeout(timer); waiters.delete(finish); resolve(); };
  const timer = setTimeout(finish, ms); waiters.add(finish);
});
const terminal = (error: unknown) => error instanceof ApiRequestError && [400, 403, 404, 409, 413, 415, 422].includes(error.status);
function active(job: OutgoingMessage, epoch: number) {
  return generation === epoch && jobs.get(job.id) === job;
}
async function retry<T>(job: OutgoingMessage, epoch: number, operation: () => Promise<T>): Promise<T> {
  let attempts = 0;
  while (active(job, epoch)) {
    try {
      if (!transport || transport.account !== job.account || job.account !== outgoingAccount()) throw new Error('Waiting for the original account connection');
      // Never activate automatic retries against an older backend lacking
      // durable Steer/queue receipts and idempotent session creation.
      const capabilities = await readApiJson<{ data?: { deliveryProtocolVersion?: number } }>(await api.providers.capabilities(job.backendId, { signal: AbortSignal.timeout(15000) }));
      if ((capabilities.data?.deliveryProtocolVersion ?? 0) < 1) throw new Error('等待后端更新并手动重启，以启用可靠发送');
      const result = await operation();
      if (!active(job, epoch)) throw new Error('Outbox stopped');
      if (transport?.account !== job.account || job.account !== outgoingAccount()) throw new Error('Waiting for the original account connection');
      return result;
    } catch (error) {
      if (!active(job, epoch) || terminal(error)) throw error;
      update(job, { delivery: { ...job.delivery, status: 'retrying', error: error instanceof Error ? error.message : 'Waiting for connection' } });
      await delay(Math.min(30_000, 1000 * 2 ** Math.min(attempts++, 5)));
    }
  }
  throw new Error('Outbox stopped');
}
async function receipt(job: OutgoingMessage): Promise<ServerEvent> {
  if (!transport?.subscribe) throw new Error('Waiting for the receipt connection');
  const current = transport;
  return new Promise((resolve, reject) => {
    let settled = false;
    let unsubscribe = () => {};
    const finish = (event?: ServerEvent) => { if (settled) return; settled = true; clearTimeout(timer); unsubscribe(); receiptCancels.delete(cancel); if (event) resolve(event); else reject(new Error('Waiting for server acknowledgement')); };
    const cancel = () => finish();
    receiptCancels.add(cancel);
    const timer = setTimeout(cancel, 10_000);
    unsubscribe = current.subscribe!(event => {
      const expectedId = job.delivery.mode === 'steer' ? `local_steer_${job.id}` : `local_${job.id}`;
      if (event.sessionId === job.sessionId && event.kind === 'text' && event.role === 'user' && event.id === expectedId) { finish({ kind: job.delivery.mode === 'steer' ? 'chat_steer_accepted' : 'chat_send_accepted', sessionId: job.sessionId!, clientMessageId: job.id, userMessageId: expectedId } as ServerEvent); return; }
      if (event.sessionId === job.sessionId && event.clientMessageId === job.id && typeof event.kind === 'string' && ['chat_send_accepted', 'chat_steer_accepted', 'protocol_error'].includes(event.kind)) finish(event);
    });
    if (settled) { unsubscribe(); return; }
    try {
      const sent = current.send({ type: job.delivery.mode === 'steer' ? 'chat.steer' : job.anchorId ? 'chat.edit-send' : 'chat.send', sessionId: job.sessionId, clientMessageId: job.id, content: job.content,
        ...(job.anchorId ? { anchorId: job.anchorId } : {}), ...(job.queuedMessageId ? { queuedMessageId: job.queuedMessageId } : {}), options: { ...job.options, attachments: job.uploadedAttachments ?? [] } });
      if (sent === false) finish();
    } catch { finish(); }
  });
}
async function execute(job: OutgoingMessage, epoch: number) {
  const handlers = callbacks.get(job.id) ?? fallbackCallbacks;
  if (!handlers) return;
  try {
    if (!job.uploadedAttachments && job.attachments.length) {
      const uploaded = await retry(job, epoch, () => handlers.upload(job.attachments, job.backendId));
      if (!active(job, epoch)) return;
      update(job, { uploadedAttachments: uploaded as ChatAttachment[] });
      await persistOutgoingMessage(job);
    }
    if (!job.sessionId) {
      const alias = sessionAliases.get(`${job.account}:${job.scope}`);
      if (alias) job.sessionId = alias;
      else {
        const result = await retry(job, epoch, async () => readApiJson<{ data: { sessionId: string; sessionName?: string } }>(await api.providers.createSession({ provider: job.provider, projectPath: job.project.fullPath || job.project.path || '', initialMessage: job.content, model: typeof job.options.model === 'string' ? job.options.model : undefined,
          permissionMode: typeof job.options.permissionMode === 'string' ? job.options.permissionMode : undefined, clientSessionId: job.clientSessionId }, job.backendId, { signal: AbortSignal.timeout(30_000) })));
        job.sessionId = result.data.sessionId;
        sessionAliases.set(`${job.account}:${job.scope}`, job.sessionId);
        sessionGroups.set(`${job.account}:${job.sessionId}`, `${job.account}:${job.scope}`);
        handlers.created?.(job, result.data.sessionName || job.content.slice(0, 60));
      }
      if (job.backendId) registerHubResourceBackend('session', job.sessionId, job.backendId);
      emit(); await persistOutgoingMessage(job);
    }
    let messageId = `local_${job.id}`;
    await retry(job, epoch, async () => {
      if (job.delivery.mode === 'queue') {
        await appendQueuedMessage(job.sessionId!, { id: job.queuedMessageId ?? job.id, content: job.content, options: job.options, attachments: job.uploadedAttachments ?? [] });
        return;
      }
      const result = await receipt(job);
      if (result.kind === 'protocol_error') {
        const code = String(result.code || '');
        if (!job.anchorId && (code === 'RUN_IN_PROGRESS' || code === 'QUEUED_MESSAGES_PENDING' || (job.delivery.mode === 'steer' && ['NO_ACTIVE_CODEX_TURN', 'STEER_UNAVAILABLE'].includes(code)))) {
          update(job, { delivery: { ...job.delivery, mode: 'queue' } });
          await persistOutgoingMessage(job);
          await appendQueuedMessage(job.sessionId!, { id: job.queuedMessageId ?? job.id, content: job.content, options: job.options, attachments: job.uploadedAttachments ?? [] });
          return;
        }
        const error = String(result.error || 'Send rejected');
        if (['AUTH_REQUIRED', 'BACKEND_OFFLINE', 'SESSION_NOT_READY'].includes(code)) throw new Error(error);
        throw new ApiRequestError(error, { status: 409, code });
      }
      messageId = typeof result.userMessageId === 'string' ? result.userMessageId : job.delivery.mode === 'steer' ? `local_steer_${job.id}` : `local_${job.id}`;
    });
    if (!active(job, epoch)) return;
    handlers.accepted?.(job, messageId);
    // Keep a durable accepted marker if deleting IndexedDB temporarily fails:
    // a reload can safely retry the same ID against the server receipt.
    await removeOutgoingMessage(job.id).catch(() => {});
    jobs.delete(job.id); persisted.delete(job.id); callbacks.delete(job.id);
    clearTimeout(timers.get(job.id)); timers.delete(job.id);
    for (const url of previews.get(job.id) ?? []) if (url && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
    previews.delete(job.id); emit();
    completions.get(job.id)?.resolve(); completions.delete(job.id);
  } catch (error) {
    if (!active(job, epoch)) return;
    update(job, { delivery: { ...job.delivery, status: 'blocked', error: error instanceof Error ? error.message : 'Cannot send message' } });
    await persistOutgoingMessage(job).catch(() => {});
    completions.get(job.id)?.resolve(); completions.delete(job.id);
  }
}
async function drain(key: string) {
  const epoch = generation;
  if (working.get(key) === epoch) return;
  working.set(key, epoch);
  try {
    while (generation === epoch) {
      const job = [...jobs.values()].find(item => groupKey(item) === key && item.delivery.status !== 'blocked');
      if (!job || !persisted.has(job.id)) break;
      await execute(job, epoch);
    }
  } finally { if (working.get(key) === epoch) working.delete(key); }
}
function start(job: OutgoingMessage) {
  const key = groupKey(job);
  void drain(key);
}

/** Account identity comes from the Hub token scope, never from a mutable backend selection. */
export function outgoingAccount(): string { return getHubStorageKey('outgoing'); }

/** Chat composers bind the shared reconnect-aware socket; jobs continue across component/session changes. */
export function bindOutgoingTransport(next: Transport, handlers: Callbacks): void {
  transport = next; fallbackCallbacks = handlers;
  if (!hydrated.has(next.account)) {
    hydrated.add(next.account);
    const epoch = generation;
    void readOutgoingMessages(next.account).then(saved => {
      if (generation !== epoch || transport?.account !== next.account) { hydrated.delete(next.account); return; }
      for (const item of saved.sort((a, b) => a.createdAt - b.createdAt)) if (!jobs.has(item.id) && !discarded.has(item.id)) { item.delivery = { ...item.delivery, slow: true }; jobs.set(item.id, item); persisted.add(item.id); if (item.sessionId && !sessionGroups.has(`${item.account}:${item.sessionId}`)) sessionGroups.set(`${item.account}:${item.sessionId}`, `${item.account}:${item.scope}`); }
      emit(); for (const job of jobs.values()) if (job.account === next.account && job.delivery.status !== 'blocked') start(job);
    }).catch(() => { hydrated.delete(next.account); });
  }
}

/** Publishes the optimistic snapshot synchronously, then persists it before touching the network. */
export function enqueueOutgoingMessage(job: OutgoingMessage, handlers: Callbacks): Promise<void> {
  jobs.set(job.id, job); callbacks.set(job.id, handlers); emit();
  const promise = new Promise<void>(resolve => { completions.set(job.id, { promise: Promise.resolve(), resolve }); });
  completions.get(job.id)!.promise = promise;
  timers.set(job.id, setTimeout(() => { if (jobs.has(job.id)) update(job, { delivery: { ...job.delivery, slow: true } }); }, Math.max(0, job.createdAt + 1000 - Date.now())));
  // Leave the input event's task before storage/serialization can begin. The
  // optimistic store is already published; durable persistence still precedes I/O.
  const epoch = generation;
  setTimeout(() => {
    if (generation !== epoch || jobs.get(job.id) !== job) return;
    void persistOutgoingMessage(job).then(() => { if (jobs.get(job.id) !== job) return; persisted.add(job.id); start(job); }).catch(error => { if (jobs.get(job.id) !== job) return; update(job, { delivery: { ...job.delivery, status: 'blocked', slow: true, error: String(error) } }); completions.get(job.id)?.resolve(); });
  }, 0);
  return promise;
}

/** Stable external-store snapshots make pending UI update only on delivery transitions, not each render. */
export const outgoingMessages = {
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  snapshot: () => snapshot,
  previews(job: OutgoingMessage) {
    let urls = previews.get(job.id);
    if (!urls) { urls = job.attachments.map(file => (file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|avif|heic)$/i.test(file.name)) && typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : ''); previews.set(job.id, urls); }
    return urls;
  },
  retry(id: string) { if (discarding.has(id)) return; const job = jobs.get(id); if (!job) return; update(job, { delivery: { ...job.delivery, status: 'pending', error: undefined } }); void persistOutgoingMessage(job).then(() => { if (jobs.get(id) === job) { persisted.add(id); start(job); } }).catch(error => update(job, {delivery: {...job.delivery, status:'blocked', error:String(error)}})); },
  /** Window teardown stops local workers; durable pending jobs remain available to the same account. */
  dispose() { generation++; for (const cancel of [...receiptCancels]) cancel(); for (const finish of [...waiters]) finish(); for (const timer of timers.values()) clearTimeout(timer); for (const urls of previews.values()) for (const url of urls) if (url && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url); jobs.clear(); persisted.clear(); callbacks.clear(); previews.clear(); timers.clear(); working.clear(); hydrated.clear(); sessionAliases.clear(); sessionGroups.clear(); completions.forEach(item => item.resolve()); completions.clear(); transport = undefined; emit(); },
};

/** Settings inspects only the current account's failed submissions, including disk-only records. */
export async function failedOutgoingIds(): Promise<string[]> {
  const account = outgoingAccount();
  const all = new Map((await readOutgoingMessages(account)).map(job => [job.id, job]));
  for (const job of jobs.values()) if (job.account === account) all.set(job.id, job);
  return [...all.values()].filter(job => job.delivery.status === 'blocked').map(job => job.id);
}
/** Removes only the explicitly confirmed failed IDs; normal pending messages remain untouched. */
export async function discardFailedOutgoing(ids: string[]): Promise<number> {
  const allowed = new Set(await failedOutgoingIds());
  let count = 0;
  for (const id of ids) {
    if (!allowed.has(id)) continue;
    const job = jobs.get(id);
    if (job && job.delivery.status !== 'blocked') continue;
    discarding.add(id);
    try {
      await removeOutgoingMessage(id);
      discarded.add(id);
      jobs.delete(id); persisted.delete(id); callbacks.delete(id);
      clearTimeout(timers.get(id)); timers.delete(id);
      for (const url of previews.get(id) ?? []) if (url) URL.revokeObjectURL(url);
      previews.delete(id); completions.get(id)?.resolve(); completions.delete(id);
      count++;
    } finally { discarding.delete(id); emit(); }
  }
  return count;
}
