import 'fake-indexeddb/auto';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, afterEach, expect, test, vi } from 'vitest';

import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import * as disk from '@/modules/chat/utils/sessionOutlineCache';
import { registerHubResourceBackend } from '@/shared/utils';
import type { NormalizedMessage } from '@/shared/types';

const harness = vi.hoisted(() => ({ account: 'cache-owner', request: vi.fn() }));
vi.mock('@/modules/auth', () => ({ useOptionalAuth: () => ({ user: { id: harness.account } }) }));
vi.mock('@/shared/api', () => ({ api: { providers: { sessionMessages: harness.request } } }));
let sequence = 0;
let sessionId: string;
const row = (content: string, id = 'answer'): NormalizedMessage => ({ id, sessionId, kind: 'text', role: 'assistant', provider: 'codex', timestamp: '2026-11-22T00:00:00Z', content });
const key = () => JSON.stringify([harness.account, `cache-backend:${sessionId}`]);
const response = (messages: NormalizedMessage[]) => new Response(JSON.stringify({ data: { messages, total: messages.length, hasMore: false, historyRevision: 'server-r' } }));
async function seed(messages = [row('cached')]) {
  await disk.writeSessionOutline(key(), { serverMessages: messages, realtimeMessages: [], fetchedAt: 1,
    total: messages.length, hasMore: false, offset: messages.length, historyRevision: 'disk-r' });
}
function setup() {
  const view = renderHook(() => useSessionStore());
  act(() => view.result.current.setActiveSession(sessionId));
  return view;
}
beforeEach(() => {
  sessionId = `persistent-${++sequence}`; harness.account = 'cache-owner'; harness.request.mockReset();
  registerHubResourceBackend('session', sessionId, 'cache-backend');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

test('shows IndexedDB content while the server request is still pending, then applies changed authoritative content', async () => {
  await seed();
  let release!: (response: Response) => void;
  harness.request.mockReturnValue(new Promise(resolve => { release = resolve; }));
  const view = setup();
  let loading!: Promise<unknown>;
  act(() => { loading = view.result.current.fetchFromServer(sessionId); });
  await waitFor(() => expect(view.result.current.getMessages(sessionId)[0]?.content).toBe('cached'));
  expect(harness.request).toHaveBeenCalledOnce();
  expect(view.result.current.getSessionSlot(sessionId)?.status).toBe('idle');
  await act(async () => { release(response([row('server updated')])); await loading; });
  expect(view.result.current.getMessages(sessionId)[0].content).toBe('server updated');
});

test('equal first-level content preserves the rendered array rather than rebuilding the transcript', async () => {
  await seed();
  let release!: (response: Response) => void;
  harness.request.mockReturnValue(new Promise(resolve => { release = resolve; }));
  const view = setup(); let loading!: Promise<unknown>;
  act(() => { loading = view.result.current.fetchFromServer(sessionId); });
  await waitFor(() => expect(view.result.current.getMessages(sessionId)).toHaveLength(1));
  const original = view.result.current.getMessages(sessionId);
  await act(async () => { release(response([row('cached')])); await loading; });
  expect(view.result.current.getMessages(sessionId)).toBe(original);
});

test('a slow local read cannot overwrite a server response that already completed', async () => {
  let release!: (value: Awaited<ReturnType<typeof disk.readSessionOutline>>) => void;
  vi.spyOn(disk, 'readSessionOutline').mockReturnValue(new Promise(resolve => { release = resolve; }));
  harness.request.mockResolvedValue(response([row('latest')]));
  const view = setup();
  await act(async () => { await view.result.current.fetchFromServer(sessionId); });
  await act(async () => { release({ serverMessages: [row('obsolete')], realtimeMessages: [], fetchedAt: 1, total: 1, offset: 1, hasMore: false }); await Promise.resolve(); });
  expect(view.result.current.getMessages(sessionId)[0].content).toBe('latest');
});

test('offline refresh retains cached text but a deleted server session clears both memory and IndexedDB', async () => {
  await seed();
  harness.request.mockRejectedValue(new Error('offline'));
  const view = setup();
  await act(async () => { await view.result.current.fetchFromServer(sessionId); });
  await waitFor(() => expect(view.result.current.getMessages(sessionId)[0]?.content).toBe('cached'));
  harness.request.mockResolvedValue(new Response('{}', { status: 404 }));
  await act(async () => { await view.result.current.fetchFromServer(sessionId); });
  expect(view.result.current.getMessages(sessionId)).toHaveLength(0);
  await waitFor(async () => expect(await disk.readSessionOutline(key())).toBeNull());
});

test('history edits invalidate an in-flight cache read rather than resurrecting the truncated round', async () => {
  let releaseDisk!: (value: Awaited<ReturnType<typeof disk.readSessionOutline>>) => void;
  let releaseServer!: (value: Response) => void;
  vi.spyOn(disk, 'readSessionOutline').mockReturnValue(new Promise(resolve => { releaseDisk = resolve; }));
  harness.request.mockReturnValue(new Promise(resolve => { releaseServer = resolve; }));
  const view = setup(); let loading!: Promise<unknown>;
  act(() => { loading = view.result.current.fetchFromServer(sessionId); });
  await waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
  act(() => view.result.current.truncateAt(sessionId, 'anchor'));
  await act(async () => {
    releaseDisk({ serverMessages: [row('old round')], realtimeMessages: [], fetchedAt: 1, total: 1, offset: 1, hasMore: false });
    releaseServer(response([row('also old')])); await loading;
  });
  expect(view.result.current.getMessages(sessionId)).toHaveLength(0);
});

test('another account or backend cannot hydrate the same session ID from the wrong local scope', async () => {
  await seed(); harness.account = 'another-account';
  harness.request.mockResolvedValue(response([]));
  const view = setup();
  await act(async () => { await view.result.current.fetchFromServer(sessionId); });
  expect(view.result.current.getMessages(sessionId)).toHaveLength(0);
  harness.account = 'cache-owner'; registerHubResourceBackend('session', sessionId, 'other-backend'); view.rerender();
  await act(async () => { await view.result.current.fetchFromServer(sessionId); });
  expect(view.result.current.getMessages(sessionId)).toHaveLength(0);
});

test('a changed server revision discards stale disk-only live rows while retaining freshly replayed input', async () => {
  await disk.writeSessionOutline(key(), { serverMessages: [row('cached')],
    realtimeMessages: [row('old live', 'obsolete'), row('pending', 'replayed')],
    fetchedAt: 1, total: 1, hasMore: false, offset: 1, historyRevision: 'old' });
  let release!: (value: Response) => void;
  harness.request.mockReturnValue(new Promise(resolve => { release = resolve; }));
  const view = setup(); let loading!: Promise<unknown>;
  act(() => { loading = view.result.current.fetchFromServer(sessionId); });
  await waitFor(() => expect(view.result.current.getMessages(sessionId)).toHaveLength(3));
  act(() => view.result.current.appendRealtime(sessionId, row('freshly replayed', 'replayed')));
  await act(async () => { release(response([row('rewritten history')])); await loading; });
  expect(view.result.current.getMessages(sessionId).map(message => message.content)).toEqual(['rewritten history', 'freshly replayed']);
});

test('successful server history is persisted and can be restored after the store is remounted', async () => {
  harness.request.mockResolvedValue(response([row('persisted')]));
  const first = setup();
  await act(async () => { await first.result.current.fetchFromServer(sessionId); });
  await waitFor(async () => expect((await disk.readSessionOutline(key()))?.serverMessages[0].content).toBe('persisted'), { timeout: 3000 });
  first.unmount();
  let release!: (value: Response) => void;
  harness.request.mockReturnValue(new Promise(resolve => { release = resolve; }));
  const second = setup(); let loading!: Promise<unknown>;
  act(() => { loading = second.result.current.fetchFromServer(sessionId); });
  await waitFor(() => expect(second.result.current.getMessages(sessionId)[0]?.content).toBe('persisted'));
  await act(async () => { release(response([row('persisted')])); await loading; });
});


test('history revert clears persisted and realtime copies before loading the retained prefix', async () => {
  await seed();
  harness.request.mockResolvedValue(response([row('old history')]));
  const view = setup();
  await act(async () => { await view.result.current.fetchFromServer(sessionId); });
  act(() => { view.result.current.resetHistory(sessionId); });
  expect(view.result.current.getMessages(sessionId)).toEqual([]);
  harness.request.mockResolvedValue(response([row('retained prefix')]));
  await act(async () => { await view.result.current.fetchFromServer(sessionId); });
  expect(view.result.current.getMessages(sessionId).map(row => row.content)).toEqual(['retained prefix']);
});

test('live replay becomes readable during a cold history request and survives an older server outline', async () => {
  let release!: (response: Response) => void;
  harness.request.mockReturnValue(new Promise(resolve => { release = resolve; }));
  const view = setup();
  let loading!: Promise<unknown>;
  act(() => { loading = view.result.current.fetchFromServer(sessionId); });
  expect(view.result.current.getSessionSlot(sessionId)?.status).toBe('loading');
  act(() => { view.result.current.appendRealtime(sessionId, row('live reply', 'live-item')); });
  expect(view.result.current.getSessionSlot(sessionId)?.status).toBe('streaming');
  expect(view.result.current.getMessages(sessionId).map(row => row.content)).toContain('live reply');
  act(() => { view.result.current.appendRealtime(sessionId, row('live reply continued', 'live-item')); });
  expect(view.result.current.getMessages(sessionId).filter(row => row.id === 'live-item')).toHaveLength(1);
  await act(async () => { release(response([row('older completed turn', 'old-item')])); await loading; });
  expect(view.result.current.getMessages(sessionId).map(row => row.content)).toEqual(['older completed turn', 'live reply continued']);
});

test('stream deltas appear while the first history request is still pending', async () => {
  let release!: (response: Response) => void;
  harness.request.mockReturnValue(new Promise(resolve => { release = resolve; }));
  const view = setup(); let loading!: Promise<unknown>;
  act(() => { loading = view.result.current.fetchFromServer(sessionId); });
  act(() => { view.result.current.updateStreaming(sessionId, 'partial text', 'codex'); });
  expect(view.result.current.getSessionSlot(sessionId)?.status).toBe('streaming');
  expect(view.result.current.getMessages(sessionId).some(row => row.content === 'partial text')).toBe(true);
  await act(async () => { release(response([])); await loading; });
});


test('cached latest refresh exposes pending synchronization even when the model run has ended', async () => {
  harness.request.mockResolvedValueOnce(response([row('question')]));
  const view = setup();
  await act(async () => { await view.result.current.fetchFromServer(sessionId); });
  let release!: (response: Response) => void;
  harness.request.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  let refresh!: Promise<unknown>;
  act(() => { refresh = view.result.current.refreshLatestFromServer(sessionId); });
  await waitFor(() => expect(view.result.current.getSessionSlot(sessionId)?.historyProgress?.stage).toBe('reading'));
  expect(view.result.current.getSessionSlot(sessionId)?.status).toBe('idle');
  expect(view.result.current.getMessages(sessionId)[0].content).toBe('question');
  await act(async () => { release(response([row('answer')])); await refresh; });
  expect(view.result.current.getSessionSlot(sessionId)?.historyProgress?.stage).toBe('ready');
  expect(view.result.current.getMessages(sessionId)[0].content).toBe('answer');
});

test('background session updates do not rerender the active history owner', () => {
  let renders = 0;
  const view = renderHook(() => { renders++; return useSessionStore(); });
  act(() => view.result.current.setActiveSession(sessionId));
  const before = renders;
  act(() => view.result.current.appendRealtime(`${sessionId}-other`, { ...row('background'), sessionId: `${sessionId}-other` }));
  expect(renders).toBe(before);
  expect(view.result.current.getMessages(`${sessionId}-other`)).toHaveLength(1);
  act(() => view.result.current.appendRealtime(sessionId, row('foreground')));
  expect(renders).toBeGreaterThan(before);
});

test('background validation sends the disk revision and accepts a bodyless unchanged response', async () => {
  await seed();
  harness.request.mockResolvedValue(new Response(null, { status: 304 }));
  const view = setup();
  await act(async () => { await view.result.current.fetchFromServer(sessionId, { background: true }); });
  expect(harness.request.mock.calls[0][1]).toMatchObject({ view: 'outline', revision: 'disk-r' });
  expect(view.result.current.getMessages(sessionId)[0]?.content).toBe('cached');
  expect(view.result.current.getSessionSlot(sessionId)?.status).toBe('idle');
  expect(view.result.current.getSessionSlot(sessionId)?.historyRevision).toBe('disk-r');
  view.unmount();
});

test('conditional validation also reuses an in-memory snapshot on subsequent refreshes', async () => {
  harness.request.mockResolvedValueOnce(response([row('server cached')])).mockResolvedValueOnce(new Response(null, { status: 304 }));
  const view = setup();
  await act(async () => { await view.result.current.fetchFromServer(sessionId); });
  const original = view.result.current.getMessages(sessionId);
  await act(async () => { await view.result.current.fetchFromServer(sessionId); });
  expect(harness.request.mock.calls[1][1]).toMatchObject({ revision: 'server-r' });
  expect(view.result.current.getMessages(sessionId)).toBe(original);
  expect(view.result.current.getSessionSlot(sessionId)?.status).toBe('idle');
  view.unmount();
});

test('older Hub cursor events cannot overwrite a newer direct live tool version',()=>{
  const view=setup();
  const base={...row(''),kind:'tool_use' as const,toolName:'Bash',toolInput:{},historyToolDetail:{sessionId,revision:'live_run',id:'tool',version:3},runId:'run',seq:10};
  act(()=>view.result.current.appendRealtime(sessionId,base));
  act(()=>view.result.current.appendRealtime(sessionId,{...base,seq:5,historyToolDetail:{...base.historyToolDetail,version:2}}));
  expect(view.result.current.getMessages(sessionId)[0].historyToolDetail?.version).toBe(3);
  view.unmount();
});

test('replay batch notifies once, preserves ordered replacements, and ignores older snapshots', () => {
  const view = setup();
  const notified = vi.fn();
  const unsubscribe = view.result.current.subscribeSession(sessionId, notified);
  const first = { ...row('first', 'batch-item'), runId: 'run', seq: 3, sender: { userId: 'user', username: 'owner' } };
  const second = { ...row('second', 'batch-item'), runId: 'run', seq: 4 };
  act(() => view.result.current.appendRealtimeBatch(sessionId, [first, second, { ...first, seq: 2 }]));
  expect(notified).toHaveBeenCalledTimes(1);
  expect(view.result.current.getMessages(sessionId)).toEqual([expect.objectContaining({ content: 'second', seq: 4, sender: first.sender })]);
  unsubscribe(); view.unmount();
});

test('durable Hub replay retains every first-level message beyond the live safety limit',()=>{
 const view=setup();
 const messages=Array.from({length:650},(_,index)=>({...row(`reply ${index}`,`durable-${index}`),timestamp:new Date(1700000000000+index*1000).toISOString()}));
 act(()=>view.result.current.appendRealtimeBatch(sessionId,messages,{durable:true}));
 expect(view.result.current.getMessages(sessionId)).toHaveLength(650);
 expect(view.result.current.getMessages(sessionId)[0].content).toBe('reply 0');
 expect(view.result.current.getMessages(sessionId).at(-1)?.content).toBe('reply 649');
 view.unmount();
});
