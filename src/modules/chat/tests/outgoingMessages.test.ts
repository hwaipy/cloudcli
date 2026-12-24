import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import type * as ApiModule from '@/shared/api';
import type { OutgoingMessage, ServerEvent } from '@/shared/types';
import { ApiRequestError } from '@/shared/api';
import { discardFailedOutgoing, failedOutgoingIds, bindOutgoingTransport, enqueueOutgoingMessage, outgoingAccount, outgoingMessages } from '@/modules/chat/utils/outgoingMessages';

const harness = vi.hoisted(() => ({ capabilities: vi.fn(), create: vi.fn(), queue: vi.fn(), save: vi.fn(), read: vi.fn(), remove: vi.fn() }));
vi.mock('@/shared/api', async importOriginal => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { providers: { capabilities: harness.capabilities, createSession: harness.create } } };
});
vi.mock('@/shared/chatDrafts', () => ({ appendQueuedMessage: harness.queue }));
vi.mock('@/modules/chat/utils/outgoingMessageStorage', () => ({ persistOutgoingMessage: harness.save, readOutgoingMessages: harness.read, removeOutgoingMessage: harness.remove }));
let listeners: Set<(event: ServerEvent) => void>;
let frames: Record<string, unknown>[];
let sends: ReturnType<typeof vi.fn>;
let upload: ReturnType<typeof vi.fn>;
let accepted: ReturnType<typeof vi.fn>;
let sequence = 0;
const response = (data: unknown) => new Response(JSON.stringify({ data }));
const emit = (frame: Record<string, unknown>) => { for (const listener of [...listeners]) listener(frame as ServerEvent); };
function job(extra: Partial<OutgoingMessage> = {}): OutgoingMessage {
  const id = `test-${++sequence}`;
  return { id, account: outgoingAccount(), scope: 'session', sessionId: 'session', clientSessionId: crypto.randomUUID(), project: { projectId: 'project', displayName: 'Fixture', fullPath: '/fixture' }, provider: 'codex', content: 'hello', attachments: [], options: {}, createdAt: Date.now(), delivery: { id, mode: 'send', status: 'pending', slow: false }, ...extra };
}
function bind() {
  bindOutgoingTransport({ account: outgoingAccount(), send: sends, subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; } }, { upload, accepted });
}
beforeEach(() => {
  vi.useFakeTimers(); outgoingMessages.dispose(); localStorage.clear(); listeners = new Set(); frames = [];
  vi.clearAllMocks(); harness.capabilities.mockImplementation(async () => response({ deliveryProtocolVersion: 1 }));
  harness.save.mockResolvedValue(undefined); harness.read.mockResolvedValue([]); harness.remove.mockResolvedValue(undefined);
  harness.queue.mockResolvedValue({}); harness.create.mockImplementation(async (payload: { clientSessionId: string }) => response({ sessionId: payload.clientSessionId }));
  sends = vi.fn(frame => { frames.push(frame); return true; }); upload = vi.fn(async () => []); accepted = vi.fn(); bind();
});
afterEach(() => { outgoingMessages.dispose(); vi.useRealTimers(); });
const flush = () => vi.advanceTimersByTimeAsync(0);
const ack = (target: OutgoingMessage) => emit({ kind: target.delivery.mode === 'steer' ? 'chat_steer_accepted' : 'chat_send_accepted', sessionId: target.sessionId, clientMessageId: target.id });

test('publishes immediately, waits one second to show slow feedback and removes only after ACK', async () => {
  const target = job(); const done = enqueueOutgoingMessage(target, { upload, accepted });
  expect(outgoingMessages.snapshot()[0]).toBe(target);
  expect(harness.save).not.toHaveBeenCalled();
  expect(frames).toHaveLength(0);
  expect(target.delivery.slow).toBe(false); await flush(); expect(frames).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(999); expect(target.delivery.slow).toBe(false);
  await vi.advanceTimersByTimeAsync(1); expect(target.delivery.slow).toBe(true);
  ack(target); await done; expect(outgoingMessages.snapshot()).toHaveLength(0); expect(listeners.size).toBe(0);
});

test('lost receipt and a closed local socket retry with exactly the same ID', async () => {
  sends.mockImplementationOnce(() => false);
  const target = job(); const done = enqueueOutgoingMessage(target, { upload, accepted });
  await flush(); expect(target.delivery.status).toBe('retrying');
  await vi.advanceTimersByTimeAsync(1000); expect(frames).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(12000); expect(frames).toHaveLength(2);
  expect(new Set(frames.map(frame => frame.clientMessageId))).toEqual(new Set([target.id]));
  ack(target); await done; expect(accepted).toHaveBeenCalledOnce();
});

test('server user broadcast confirms delivery even if the dedicated ACK is lost', async () => {
  const target = job(); const done = enqueueOutgoingMessage(target, { upload, accepted }); await flush();
  emit({ kind: 'text', role: 'user', id: `local_${target.id}`, sessionId: target.sessionId });
  await done; expect(accepted).toHaveBeenCalledOnce(); expect(outgoingMessages.snapshot()).toHaveLength(0);
});

test('same-session submissions preserve order; busy rejection converts only the later item to Queue', async () => {
  const first = job(); const second = job({ content: 'second' });
  const a = enqueueOutgoingMessage(first, { upload, accepted }); const b = enqueueOutgoingMessage(second, { upload, accepted });
  await flush(); expect(frames.map(frame => frame.clientMessageId)).toEqual([first.id]);
  ack(first); await a; await flush(); expect(frames.map(frame => frame.clientMessageId)).toEqual([first.id, second.id]);
  emit({ kind: 'protocol_error', sessionId: second.sessionId, clientMessageId: second.id, code: 'RUN_IN_PROGRESS' });
  await b; expect(harness.queue).toHaveBeenCalledWith('session', expect.objectContaining({ id: second.id, content: 'second' }));
});

test('original attachment blobs survive a failed upload and are not uploaded again after receipt loss', async () => {
  upload.mockRejectedValueOnce(new TypeError('offline')).mockResolvedValue([{ name: 'a.txt', path: '/assets/a.txt' }]);
  const file = new File(['abc'], 'a.txt'); const target = job({ attachments: [file] });
  const done = enqueueOutgoingMessage(target, { upload, accepted }); await flush();
  expect(target.attachments[0]).toBe(file); await vi.advanceTimersByTimeAsync(1000);
  expect(frames[0].options).toMatchObject({ attachments: [{ path: '/assets/a.txt' }] });
  await vi.advanceTimersByTimeAsync(12000); expect(upload).toHaveBeenCalledTimes(2);
  ack(target); await done;
});

test('old backends wait for the reliable protocol instead of receiving unsafe retries', async () => {
  harness.capabilities.mockImplementation(async () => response({})); const target = job();
  const done = enqueueOutgoingMessage(target, { upload, accepted }); await flush(); expect(frames).toHaveLength(0);
  harness.capabilities.mockImplementation(async () => response({ deliveryProtocolVersion: 1 }));
  await vi.advanceTimersByTimeAsync(1000); expect(frames).toHaveLength(1); ack(target); await done;
});

test('permanent rejection retains the pending payload and does not hammer the backend', async () => {
  const target = job(); const done = enqueueOutgoingMessage(target, { upload, accepted }); await flush();
  emit({ kind: 'protocol_error', sessionId: target.sessionId, clientMessageId: target.id, code: 'SESSION_ARCHIVED', error: 'archived' });
  await done; await vi.advanceTimersByTimeAsync(60000);
  expect(frames).toHaveLength(1); expect(target.delivery.status).toBe('blocked'); expect(outgoingMessages.snapshot()[0].content).toBe('hello');
});

test('new-session HTTP retries reuse one client session ID', async () => {
  harness.create.mockRejectedValueOnce(new TypeError('lost HTTP response')).mockImplementation(async payload => response({ sessionId: payload.clientSessionId }));
  const target = job({ sessionId: null, scope: 'new-draft' }); const done = enqueueOutgoingMessage(target, { upload, accepted });
  await flush(); await vi.advanceTimersByTimeAsync(1000);
  expect(harness.create).toHaveBeenCalledTimes(2);
  expect(harness.create.mock.calls[0][0].clientSessionId).toBe(harness.create.mock.calls[1][0].clientSessionId);
  ack(target); await done;
});

test('restores an unfinished account-scoped message and resumes its original ID', async () => {
  outgoingMessages.dispose(); const target = job(); harness.read.mockResolvedValue([target]); bind(); await flush();
  expect(frames[0].clientMessageId).toBe(target.id); ack(target); await flush(); expect(outgoingMessages.snapshot()).toHaveLength(0);
});

test('unsupported attachment errors retain the file as blocked rather than dropping it', async () => {
  upload.mockRejectedValue(new ApiRequestError('too large', { status: 413 }));
  const target = job({ attachments: [new File(['abc'], 'large.pdf')] });
  const done = enqueueOutgoingMessage(target, { upload, accepted });
  await flush(); await done;
  expect(target.delivery.status).toBe('blocked'); expect(target.attachments).toHaveLength(1); expect(frames).toHaveLength(0);
});

test('out-of-order local storage writes cannot bypass persistence or reorder network submissions', async () => {
  let saveFirst!: () => void;
  harness.save.mockImplementationOnce(() => new Promise<void>(resolve => { saveFirst = resolve; }));
  const first = job(); const second = job();
  const a = enqueueOutgoingMessage(first, { upload, accepted }); const b = enqueueOutgoingMessage(second, { upload, accepted });
  await flush(); expect(frames).toHaveLength(0);
  saveFirst(); await flush(); expect(frames.map(frame => frame.clientMessageId)).toEqual([first.id]);
  ack(first); await a; await flush(); expect(frames.map(frame => frame.clientMessageId)).toEqual([first.id, second.id]);
  ack(second); await b;
});


test('cleanup removes only confirmed failed submissions and preserves pending sends', async () => {
  upload.mockRejectedValueOnce(new ApiRequestError('too large', { status: 413 }));
  const failed = job({ attachments: [new File(['x'], 'large.pdf')] });
  const done = enqueueOutgoingMessage(failed, { upload, accepted });
  await flush(); await done;
  const pending = job({ content: 'keep pending' });
  void enqueueOutgoingMessage(pending, { upload, accepted });
  expect(await failedOutgoingIds()).toEqual([failed.id]);
  expect(await discardFailedOutgoing([failed.id, pending.id])).toBe(1);
  expect(outgoingMessages.snapshot().map(row => row.id)).toEqual([pending.id]);
  expect(harness.remove).toHaveBeenCalledWith(failed.id);
  expect(harness.remove).not.toHaveBeenCalledWith(pending.id);
});
