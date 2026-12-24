import 'fake-indexeddb/auto';
import { afterEach, expect, test, vi } from 'vitest';

import { deleteSessionOutline, readOutlineHubCheckpoint, readSessionOutline, writeSessionOutline } from '@/modules/chat/utils/sessionOutlineCache';
import type { NormalizedMessage } from '@/shared/types';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const prose: NormalizedMessage = { id: 'answer', sessionId: 'session', kind: 'text', role: 'assistant',
  provider: 'codex', timestamp: '2026-11-22T00:00:00Z', content: 'cached answer' };
const snapshot = (messages = [prose]) => ({ serverMessages: messages, realtimeMessages: [], fetchedAt: 100,
  historyRevision: 'revision', total: messages.length, hasMore: false, offset: messages.length });

test('IndexedDB roundtrip retains text, thinking, attribution and lazy summaries without tool bodies or inline image bytes', async () => {
  const group: NormalizedMessage = { ...prose, id: 'group', kind: 'tool_use', toolName: 'HistoryToolGroup',
    historyToolGroup: { sessionId: 'session', revision: 'r', groupId: 'g', count: 2, counts: { '运行脚本': 2 }, endTimestamp: prose.timestamp },
    toolInput: { command: 'private command' }, toolResult: { content: 'private output', isError: false } };
  await writeSessionOutline('roundtrip', snapshot([
    { ...prose, role: 'user', sender: { userId: 'owner', username: 'Alice' }, images: [{ data: 'raw-image-bytes', path: '/asset.png' }] },
    { ...prose, id: 'thought', kind: 'thinking' }, group,
    { ...prose, id: 'tool', kind: 'tool_use', toolInput: { command: 'another command' } },
    { ...prose, id: 'result', kind: 'tool_result', toolResult: { content: 'large output', isError: false } },
  ]));
  const saved = await readSessionOutline('roundtrip');
  expect(saved?.serverMessages).toHaveLength(3);
  expect(saved?.serverMessages[0].sender?.username).toBe('Alice');
  expect(saved?.serverMessages[2].historyToolGroup?.count).toBe(2);
  expect(JSON.stringify(saved)).not.toMatch(/private command|private output|another command|large output|raw-image-bytes/);
});

test('account/backend/session keys are disjoint and deleting one never removes another', async () => {
  await writeSessionOutline('account-a/backend-a/same-id', snapshot());
  await writeSessionOutline('account-b/backend-a/same-id', snapshot([{ ...prose, content: 'other account' }]));
  expect(await readSessionOutline('account-a/backend-b/same-id')).toBeNull();
  await deleteSessionOutline('account-a/backend-a/same-id');
  expect(await readSessionOutline('account-a/backend-a/same-id')).toBeNull();
  expect((await readSessionOutline('account-b/backend-a/same-id'))?.serverMessages[0].content).toBe('other account');
});

test('an older pending write cannot resurrect a deleted snapshot', async () => {
  const write = writeSessionOutline('deleted', snapshot());
  const remove = deleteSessionOutline('deleted');
  await Promise.all([write, remove]);
  expect(await readSessionOutline('deleted')).toBeNull();
});

test('incompatible or corrupted records are ignored instead of breaking transcript rendering', async () => {
  await writeSessionOutline('broken', snapshot());
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('cloudcli-session-outlines', 1);
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  for (const value of [{ ...snapshot(), version: 99 }, { ...snapshot(), version: 1, total: 'bad' }]) {
    const tx = db.transaction('outlines', 'readwrite');
    const done = new Promise<void>(resolve => { tx.oncomplete = () => resolve(); });
    tx.objectStore('outlines').put({ ...value, key: 'broken' });
    await done;
    expect(await readSessionOutline('broken')).toBeNull();
  }
  db.close();
});

test('missing IndexedDB and quota failures degrade to cache misses', async () => {
  vi.stubGlobal('indexedDB', undefined);
  await expect(writeSessionOutline('unavailable', snapshot())).resolves.toBeUndefined();
  expect(await readSessionOutline('unavailable')).toBeNull();
  vi.unstubAllGlobals();
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
  await expect(writeSessionOutline('quota', snapshot())).resolves.toBeUndefined();
  expect(await readSessionOutline('quota')).toBeNull();
});

test('bounded storage evicts old records instead of growing without limit', async () => {
  for (let index = 0; index < 129; index++) await writeSessionOutline(`lru-${index}`, snapshot());
  expect(await readSessionOutline('lru-0')).toBeNull();
  expect(await readSessionOutline('lru-128')).not.toBeNull();
});


test('Hub checkpoint and transcript share eviction/deletion and are saved atomically', async()=>{
  const checkpoint={cursor:123,updatedAt:456,snapshotRevision:'hub-revision'};
  await writeSessionOutline('checkpoint',{...snapshot(),hubSync:checkpoint});
  expect(await readOutlineHubCheckpoint('checkpoint')).toEqual(checkpoint);
  expect((await readSessionOutline('checkpoint'))?.hubSync).toEqual(checkpoint);
  await deleteSessionOutline('checkpoint');
  expect(await readOutlineHubCheckpoint('checkpoint')).toBeUndefined();
});
