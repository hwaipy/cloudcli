import type { HubHistoryCheckpoint, NormalizedMessage } from '@/shared/types';
import { isStorableChatMessage } from '@/shared/utils';

type Snapshot = {
  hubSync?: HubHistoryCheckpoint;
  serverMessages: NormalizedMessage[];
  realtimeMessages: NormalizedMessage[];
  fetchedAt: number;
  total: number;
  hasMore: boolean;
  offset: number;
  historyRevision?: string;
  tokenUsage?: unknown;
};
type CachedRecord = Snapshot & { version: 1; key: string };
const DATABASE = 'cloudcli-session-outlines';
const MAX_BYTES = 128 * 1024 * 1024;
const MAX_RECORD_BYTES = 32 * 1024 * 1024;
const MAX_SESSIONS = 128;
let opening: Promise<IDBDatabase | null> | undefined;
let mutations: Promise<unknown> = Promise.resolve();

function database(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (opening) return opening;
  opening = new Promise(resolve => {
    let settled = false;
    const finish = (db: IDBDatabase | null) => {
      if (settled) { db?.close(); return; }
      settled = true; clearTimeout(timer); resolve(db);
      if (!db) opening = undefined;
    };
    const timer = setTimeout(() => finish(null), 1500);
    try {
      const request = indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('outlines', { keyPath: 'key' });
        request.result.createObjectStore('metadata', { keyPath: 'key' });
      };
      request.onerror = () => finish(null);
      request.onblocked = () => finish(null);
      request.onsuccess = () => {
        request.result.onversionchange = () => { request.result.close(); opening = undefined; };
        finish(request.result);
      };
    } catch { finish(null); }
  });
  return opening;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise(resolve => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => resolve();
    transaction.onabort = () => resolve();
  });
}

// Whitelist prose and tier-one tool refs. Never serialize tool bodies, approvals or inline images.
function projectMessage(row: NormalizedMessage): NormalizedMessage | null {
  if (!isStorableChatMessage(row) || row.replacesAnchorId) return null;
  if (!['text', 'thinking'].includes(row.kind) && !row.historyToolGroup && !row.historyToolDetail) return null;
  const keys = ['id', 'sessionId', 'timestamp', 'provider', 'kind', 'role', 'content', 'text', 'sender',
    'transcriptAnchorId', 'codexPhase', 'codexQuestions', 'model', 'displayText', 'commandName',
    'commandMessage', 'commandArgs', 'isLocalCommand', 'isLocalCommandStdout', 'isCompactSummary',
    'compact', 'isFinal', 'memoryCitations', 'seq', 'runId', 'runStartedAt'] as const;
  const result: Record<string, unknown> = {};
  for (const key of keys) if (row[key] !== undefined) result[key] = row[key];
  if (row.images) result.images = row.images.map(({ path, name }) => ({ path, name }));
  if (row.files) result.files = row.files.map(({ path, name, mimeType, size }) => ({ path, name, mimeType, size }));
  if (row.historyToolDetail) {
    delete result.content; delete result.text;
    const ref = row.historyToolDetail;
    result.historyToolDetail = { sessionId: ref.sessionId, revision: ref.revision, id: ref.id, version: ref.version };
    result.toolId = row.toolId; result.toolName = row.toolName; result.toolInput = {}; result.status = row.status;
    if (row.toolResult) result.toolResult = { content: '', isError: row.status === 'failed' };
  }
  if (row.historyToolGroup) {
    delete result.content; delete result.text;
    const group = row.historyToolGroup;
    result.toolId = row.toolId;
    result.toolName = 'HistoryToolGroup';
    result.historyToolGroup = { sessionId: group.sessionId, revision: group.revision, groupId: group.groupId,
      count: group.count, counts: group.counts, toolIds: group.toolIds,
      startTimestamp: group.startTimestamp, endTimestamp: group.endTimestamp };
  }
  return result as NormalizedMessage;
}

/** useSessionStore compares first-level rows without rebuilding equal cached transcripts. */
export async function equalOutlineRows(left: NormalizedMessage[], right: NormalizedMessage[]): Promise<boolean> {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    // Cached inline images have no bytes; let the network restore those images in memory.
    if (left[index].images?.length !== right[index].images?.length
      || left[index].images?.some((image, offset) => image.data !== right[index].images?.[offset]?.data)) return false;
    if (JSON.stringify(projectMessage(left[index]) ?? left[index]) !== JSON.stringify(projectMessage(right[index]) ?? right[index])) return false;
    if (index > 0 && index % 200 === 0) await new Promise(resolve => setTimeout(resolve, 0));
  }
  return true;
}

/** useSessionStore restores only versioned, correctly scoped first-level history; failures are cache misses. */
export async function readSessionOutline(key: string | null): Promise<Snapshot | null> {
  if (!key) return null;
  try {
    const db = await database(); if (!db) return null;
    const row = await requestResult(db.transaction('outlines').objectStore('outlines').get(key)) as CachedRecord | undefined;
    if (!row || row.version !== 1 || row.key !== key || !Number.isFinite(row.fetchedAt)
      || !Array.isArray(row.serverMessages) || !Array.isArray(row.realtimeMessages)
      || !Number.isFinite(row.total) || !Number.isFinite(row.offset) || typeof row.hasMore !== 'boolean') return null;
    if (![...row.serverMessages, ...row.realtimeMessages].every(message => isStorableChatMessage(message)
      && typeof message.sessionId === 'string'
      && (message.content === undefined || typeof message.content === 'string')
      && (message.text === undefined || typeof message.text === 'string'))) return null;
    return { ...row, serverMessages: row.serverMessages.map(projectMessage).filter((value): value is NormalizedMessage => value !== null),
      realtimeMessages: row.realtimeMessages.map(projectMessage).filter((value): value is NormalizedMessage => value !== null) };
  } catch { return null; }
}

/** useSessionStore serializes mutations so a delete/truncation cannot be undone by an older pending write. */
export function deleteSessionOutline(key: string | null): Promise<void> {
  if (!key) return Promise.resolve();
  const operation = mutations.then(async () => {
    const db = await database(); if (!db) return;
    const tx = db.transaction(['outlines', 'metadata'], 'readwrite');
    const done = transactionDone(tx);
    tx.objectStore('outlines').delete(key); tx.objectStore('metadata').delete(key);
    await done;
  }).catch(() => {});
  mutations = operation; return operation;
}

/** useSessionStore persists sanitized snapshots off the send path; quota/availability never fail chat. */
export function writeSessionOutline(key: string | null, snapshot: Snapshot): Promise<void> {
  if (!key) return Promise.resolve();
  if (clearingCache) return Promise.resolve();
  const operation = mutations.then(async () => {
    const db = await database(); if (!db) return;
    let bytes = 0;
    const project = async (rows: NormalizedMessage[]) => {
      const result: NormalizedMessage[] = [];
      for (let index = 0; index < rows.length; index++) {
        const row = projectMessage(rows[index]);
        if (row) { bytes += JSON.stringify(row).length * 2; result.push(row); }
        if (bytes > MAX_RECORD_BYTES) return null;
        if (index > 0 && index % 200 === 0) await new Promise(resolve => setTimeout(resolve, 0));
      }
      return result;
    };
    const serverMessages = await project(snapshot.serverMessages);
    const realtimeMessages = await project(snapshot.realtimeMessages);
    if (!serverMessages || !realtimeMessages) return;
    const record: CachedRecord = { ...snapshot, key, version: 1, serverMessages, realtimeMessages };
    const tx = db.transaction(['outlines', 'metadata'], 'readwrite');
    const done = transactionDone(tx);
    const metadata = tx.objectStore('metadata');
    tx.objectStore('outlines').put(record);
    metadata.put({ key, bytes, touchedAt: Date.now(), hubSync: snapshot.hubSync });
    // Stay inside an IDB callback while evicting: WebKit can auto-commit a
    // transaction when control leaves the request event for an async task.
    const scan = metadata.getAll();
    scan.onsuccess = () => {
      const entries = scan.result as Array<{ key: string; bytes: number; touchedAt: number }>;
      let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
      let count = entries.length;
      for (const entry of entries.sort((a, b) => a.touchedAt - b.touchedAt)) {
        if (total <= MAX_BYTES && count <= MAX_SESSIONS) break;
        tx.objectStore('outlines').delete(entry.key); metadata.delete(entry.key);
        total -= entry.bytes; count--;
      }
    };
    await done;
  }).catch(() => {});
  mutations = operation; return operation;
}

// A deliberate cache reset must not be undone by pending throttled snapshots before reload.
let clearingCache = false;
/** Settings counts disposable outline snapshots, excluding drafts and outgoing payloads. */
export async function countSessionOutlines(): Promise<number> {
  const db = await database();
  return db ? requestResult(db.transaction('outlines').objectStore('outlines').count()) : 0;
}
/** Settings clears only the history database, then reloads to drop retained views. */
export async function clearSessionOutlines(): Promise<void> {
  clearingCache = true;
  await mutations;
  const db = await database();
  if (!db) { clearingCache = false; throw new Error('本地聊天缓存数据库不可用'); }
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['outlines', 'metadata'], 'readwrite');
    tx.objectStore('outlines').clear(); tx.objectStore('metadata').clear();
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('清理聊天缓存失败'));
  }).catch(error => { clearingCache = false; throw error; });
}

/** Hub polling reads tiny metadata without loading every transcript into JS memory. */
export async function readOutlineHubCheckpoint(key: string | null): Promise<HubHistoryCheckpoint | undefined> {
  if (!key) return;
  try {
    const db = await database(); if (!db) return;
    const row = await requestResult(db.transaction('metadata').objectStore('metadata').get(key));
    const value = row?.hubSync;
    if (value && Number.isSafeInteger(value.cursor) && value.cursor >= 0 && Number.isFinite(value.updatedAt)
      && (value.snapshotRevision === null || typeof value.snapshotRevision === 'string')) return value;
  } catch { /* Eviction or unavailable storage means a safe resync. */ }
}
