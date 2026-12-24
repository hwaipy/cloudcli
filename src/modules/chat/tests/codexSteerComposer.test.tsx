import assert from 'node:assert/strict';

import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { outgoingMessages } from '@/modules/chat/utils/outgoingMessages';
import { api } from '@/shared/api';
import { readDraftText, resetChatDrafts } from '@/shared/chatDrafts';
import type { PermissionMode, Project, ProjectSession, ServerEvent } from '@/shared/types';

const project: Project = { projectId: 'project-1', displayName: 'Project', fullPath: '/tmp/project' };
const session: ProjectSession = { id: 'codex-session-1' };
let queuedMessages: Array<{ id: string; content: string; attachments: unknown[] }> = [];

beforeEach(() => {
  outgoingMessages.dispose();
  queuedMessages = [];
  resetChatDrafts();
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    if (path.endsWith('/api/providers/capabilities')) return new Response(JSON.stringify({data:{deliveryProtocolVersion:1}}));
    if (path.endsWith('/api/user/drafts/queued-message') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      const queuedMessage = { ...body.queuedMessage, id: body.queuedMessage.id || `queued-${queuedMessages.length + 1}` };
      if (!queuedMessages.some(item => item.id === queuedMessage.id)) queuedMessages.push(queuedMessage);
      return new Response(JSON.stringify({ success: true, queuedMessage, queuedMessages }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (path.endsWith('/api/user/drafts/queued-message') && init?.method === 'DELETE') {
      const body = JSON.parse(String(init.body));
      queuedMessages = queuedMessages.filter((message) => message.id !== body.messageId);
      return new Response(JSON.stringify({ success: true }), { headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify(path.includes('/files') ? [] : { success: true, drafts: [] }), {
      headers: { 'content-type': 'application/json' },
    });
  }));
});

afterEach(() => {
  outgoingMessages.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetChatDrafts();
  localStorage.clear();
});

function setup({ isLoading = true, sendByCtrlEnter = false, codexEnterQueues = false, sendResult, replayOnSubscribe = false, isNew = false, canStartNewSession = true, canSendMessages = true }: { canSendMessages?: boolean; isNew?: boolean; canStartNewSession?: boolean; isLoading?: boolean; sendByCtrlEnter?: boolean; codexEnterQueues?: boolean; sendResult?: boolean; replayOnSubscribe?: boolean } = {}) {
  const sent: Array<Record<string, unknown>> = [];
  const messages: Array<{ type: string; content: string }> = [];
  let listener: ((event: ServerEvent) => void) | null = null;
  let unsubscribeCount = 0;
  const view = renderHook(({ canSendMessages }) => useChatComposerState({
    selectedProject: project,
    selectedSession: isNew ? null : session,
    currentSessionId: isNew ? null : session.id,
    canStartNewSession,
    canSendMessages,
    provider: 'codex',
    permissionMode: 'default',
    resolvePermissionModeForProvider: () => 'default' as PermissionMode,
    currentProviderModel: 'gpt-5.4',
    currentProviderEffort: 'medium',
    isLoading,
    canSteer: true,
    sendByCtrlEnter,
    codexEnterQueues,
    canAbortSession: true,
    tokenBudget: null,
    sendMessage: (message) => { sent.push(message as Record<string, unknown>); return sendResult; },
    subscribe: (callback) => {
      listener = callback;
      if (replayOnSubscribe && sent.length) callback({ kind: 'chat_send_accepted', sessionId: session.id, clientMessageId: sent.at(-1)!.clientMessageId } as ServerEvent);
      return () => { unsubscribeCount++; listener = null; };
    },
    scrollToBottom: () => {},
    addMessage: (message) => { messages.push(message as { type: string; content: string }); },
    setIsUserScrolledUp: () => {},
    setPendingPermissionRequests: () => {},
  }), { initialProps: { canSendMessages } });
  return { view, sent, messages, getUnsubscribeCount: () => unsubscribeCount, emit: (event: ServerEvent) => listener?.(event) };
}

function enter(view: ReturnType<typeof setup>['view'], modifiers: { metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean; isComposing?: boolean } = {}) {
  const preventDefault = vi.fn();
  act(() => view.result.current.handleKeyDown({
    key: 'Enter', metaKey: false, ctrlKey: false, shiftKey: false,
    nativeEvent: { isComposing: modifiers.isComposing ?? false }, preventDefault,
    ...modifiers,
  } as never));
  return preventDefault;
}

test('the real file picker reports a rejected large file even when it accepts no attachments', async () => {
  const { view } = setup({ isLoading: false });
  const input = render(<input aria-label="attachment picker" {...view.result.current.getInputProps()} />);
  const file = new File(['pdf'], 'large.pdf', { type: 'application/pdf' });
  Object.defineProperty(file, 'size', { value: 11 * 1024 * 1024 });
  fireEvent.change(input.getByLabelText('attachment picker'), { target: { files: [file] } });
  await waitFor(() => assert.match(view.result.current.fileErrors.get('large.pdf') ?? '', /11\.0 MiB.*10 MiB/));
  assert.equal(view.result.current.attachedFiles.length, 0);
  act(() => view.result.current.clearAttachmentErrors());
  assert.equal(view.result.current.fileErrors.size, 0);
});

test('a slow upload leaves the composer usable and retains a rejected attachment in the outbox', async () => {
  let release!: (response: Response) => void;
  vi.spyOn(api.assets, 'uploadFiles').mockReturnValue(new Promise(resolve => { release = resolve; }));
  const { view, sent } = setup({ isLoading: false });
  const file = new File(['pdf'], 'paper.pdf', { type: 'application/pdf' });
  act(() => { view.result.current.setInput('analyze this'); view.result.current.setAttachedFiles([file]); });
  let submission!: Promise<unknown>;
  act(() => { submission = view.result.current.handleSubmit({ preventDefault() {} } as never); });
  await waitFor(() => assert.equal(vi.mocked(api.assets.uploadFiles).mock.calls.length, 1));
  assert.equal(view.result.current.isUploadingAttachments, false);
  assert.equal(view.result.current.input, '');
  assert.equal(view.result.current.attachedFiles.length, 0);
  assert.equal(sent.length, 0);
  await act(async () => { release(new Response('proxy limit', { status: 413 })); await submission; });
  assert.equal(view.result.current.isUploadingAttachments, false);
  assert.equal(view.result.current.input, '');
  assert.equal(view.result.current.attachedFiles.length, 0);
  assert.equal(view.result.current.pendingOutgoingMessages[0]?.files?.[0]?.name, file.name);
  assert.match(view.result.current.pendingOutgoingMessages[0]?.delivery?.error ?? '', /413/);
});

test('upload timeout retains the attachment in the optimistic outbox for automatic retry', async () => {
  vi.spyOn(api.assets, 'uploadFiles').mockRejectedValue(new DOMException('deadline', 'TimeoutError'));
  const { view, sent } = setup({ isLoading: false });
  const file = new File(['data'], 'retry.pdf');
  act(() => view.result.current.setAttachedFiles([file]));
  act(() => { void view.result.current.handleSubmit({ preventDefault() {} } as never); });
  await waitFor(() => assert.equal(view.result.current.pendingOutgoingMessages[0]?.delivery?.status, 'retrying'));
  assert.equal(view.result.current.input, '');
  assert.equal(view.result.current.pendingOutgoingMessages[0]?.files?.[0]?.name, file.name);
  assert.equal(sent.length, 0);
});

test('pasting several images at the attachment-count limit reports the excess rather than silently dropping it', () => {
  const { view } = setup({ isLoading: false });
  act(() => view.result.current.setAttachedFiles(Array.from({ length: 9 }, (_, index) => new File(['x'], `${index}.png`, { type: 'image/png' }))));
  const files = [new File(['a'], 'allowed.png', { type: 'image/png' }), new File(['b'], 'excess.png', { type: 'image/png' })];
  act(() => view.result.current.handlePaste({ clipboardData: { items: files.map(file => ({ type: file.type, getAsFile: () => file })), files } } as never));
  assert.equal(view.result.current.attachedFiles.length, 10);
  assert.match(view.result.current.fileErrors.get('excess.png') ?? '', /总数已达上限/);
});

for (const isLoading of [false, true]) {
  for (const codexEnterQueues of [false, true]) {
    test(`touch keyboard Enter inserts a newline without sending, steering or queueing (busy=${isLoading}, queue=${codexEnterQueues})`, async () => {
      const matchMedia = window.matchMedia.bind(window);
      vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
        ...matchMedia(query), matches: query === '(any-pointer: coarse)',
      }));
      const { view, sent } = setup({ isLoading, codexEnterQueues });
      act(() => view.result.current.setInput('first line'));
      const preventDefault = enter(view);
      await act(async () => { await Promise.resolve(); });
      assert.equal(preventDefault.mock.calls.length, 0, 'allow the textarea native newline');
      assert.equal(sent.length, 0);
      assert.equal(queuedMessages.length, 0);
      assert.equal(view.result.current.input, 'first line');
      act(() => view.result.current.setInput('first line\nsecond line'));
      assert.equal(view.result.current.input, 'first line\nsecond line');
    });
  }
}

test('phone viewport Enter stays a newline even without touch capability detection', () => {
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(390);
  const { view, sent } = setup({ isLoading: false });
  act(() => view.result.current.setInput('phone draft'));
  assert.equal(enter(view).mock.calls.length, 0);
  assert.equal(sent.length, 0);
});

test('touch devices can still submit a multiline draft through the send button', async () => {
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
    ...matchMedia(query), matches: query === '(any-pointer: coarse)',
  }));
  const { view, sent, emit } = setup({ isLoading: false });
  act(() => view.result.current.setInput('first line\nsecond line'));
  let submission!: Promise<unknown>;
  act(() => { submission = view.result.current.handleSubmit({ preventDefault() {} } as never); });
  await waitFor(() => assert.equal(sent.length, 1));
  assert.equal(sent[0].content, 'first line\nsecond line');
  await waitFor(() => assert.ok(sent.length > 0));
  act(() => emit({ kind: 'chat_send_accepted', sessionId: session.id, clientMessageId: sent[0].clientMessageId } as ServerEvent));
  await act(async () => { await submission; });
  assert.equal(view.result.current.input, '');
});

test('an external keyboard keeps the explicit Ctrl+Enter shortcut on touch devices', async () => {
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
    ...matchMedia(query), matches: query === '(any-pointer: coarse)',
  }));
  const { view, sent, emit } = setup({ isLoading: false });
  act(() => view.result.current.setInput('external keyboard send'));
  assert.equal(enter(view, { ctrlKey: true }).mock.calls.length > 0, true);
  await waitFor(() => assert.equal(sent.length, 1));
  await act(async () => {
    emit({ kind: 'chat_send_accepted', sessionId: session.id, clientMessageId: sent[0].clientMessageId } as ServerEvent);
    await Promise.resolve();
  });
  assert.equal(view.result.current.input, '');
});

test('steer clears the draft immediately and projects a pending message', async () => {
  const { view, sent, emit } = setup();
  act(() => view.result.current.setInput('change direction'));
  act(() => view.result.current.handleSteer());
  assert.equal(view.result.current.input, '');
  assert.equal(view.result.current.pendingOutgoingMessages[0]?.delivery?.mode, 'steer');
  await waitFor(() => assert.ok(sent.length > 0));
  assert.equal(sent[0]?.type, 'chat.steer');
  await waitFor(() => assert.ok(sent.length > 0));
  act(() => emit({ kind: 'chat_steer_accepted', sessionId: session.id, clientMessageId: sent[0]?.clientMessageId }));
  await waitFor(() => assert.equal(view.result.current.input, ''));
});

test('a steer with surrounding whitespace clears the unchanged draft after acceptance', async () => {
  const { view, sent, emit } = setup();
  act(() => view.result.current.setInput('  change direction  '));
  act(() => view.result.current.handleSteer());
  await waitFor(() => assert.ok(sent.length > 0));
  assert.equal(sent[0]?.content, '  change direction  ');
  await waitFor(() => assert.ok(sent.length > 0));
  act(() => emit({ kind: 'chat_steer_accepted', sessionId: session.id, clientMessageId: sent[0]?.clientMessageId }));
  await waitFor(() => assert.equal(view.result.current.input, ''));
});

test('a refused steer becomes a durable follow-up when the turn ended', async () => {
  const { view, sent, emit } = setup();
  act(() => view.result.current.setInput('change direction'));
  act(() => view.result.current.handleSteer());
  await waitFor(() => assert.ok(sent.length > 0));
  act(() => emit({ kind: 'protocol_error', code: 'NO_ACTIVE_CODEX_TURN', sessionId: session.id, clientMessageId: sent[0]?.clientMessageId }));
  await waitFor(() => assert.deepEqual(queuedMessages.map((message) => message.content), ['change direction']));
  assert.equal(view.result.current.input, '');
});

test('a steer unavailable before Codex starts also becomes a follow-up', async () => {
  const { view, sent, emit } = setup();
  act(() => view.result.current.setInput('do this next'));
  act(() => view.result.current.handleSteer());
  await waitFor(() => assert.ok(sent.length > 0));
  act(() => emit({ kind: 'protocol_error', code: 'STEER_UNAVAILABLE', sessionId: session.id, clientMessageId: sent[0]?.clientMessageId }));
  await waitFor(() => assert.deepEqual(queuedMessages.map((message) => message.content), ['do this next']));
});

for (const mode of ['steer', 'send'] as const) test(`a disconnected ${mode} retains an optimistic message and retries in the background`, async () => {
  const { view, messages } = setup({ isLoading: mode === 'steer', sendResult: false });
  act(() => view.result.current.setInput('retry me'));
  act(() => { if (mode === 'steer') view.result.current.handleSteer(); else void view.result.current.handleSubmit({ preventDefault() {} } as never); });
  assert.equal(view.result.current.input, '');
  await waitFor(() => assert.equal(view.result.current.pendingOutgoingMessages[0]?.delivery?.status, 'retrying'));
  assert.equal(queuedMessages.length, 0);
  assert.equal(messages.length, 0);
});

test('a late send receipt does not clear text typed for the next message', async () => {
  const { view, sent, emit } = setup({ isLoading: false });
  act(() => view.result.current.setInput('first message'));

  let submission!: Promise<void>;
  act(() => {
    submission = view.result.current.handleSubmit({ preventDefault() {} } as never);
  });
  await waitFor(() => assert.ok(sent.length > 0));
  assert.equal(sent[0]?.content, 'first message');

  act(() => view.result.current.setInput('follow-up typed while waiting'));
  await act(async () => {
    emit({ kind: 'chat_send_accepted', sessionId: session.id, clientMessageId: sent[0]?.clientMessageId });
    await submission;
  });

  assert.equal(view.result.current.input, 'follow-up typed while waiting');
  assert.equal(readDraftText(session.id), 'follow-up typed while waiting');
});

test('a disconnected queued-row steer keeps its payload and original queue identity while retrying', async () => {
  const { view, sent, messages } = setup({ sendResult: false });
  act(() => view.result.current.setInput('queued text'));
  await act(async () => view.result.current.handleSubmit({ preventDefault() {} } as never));
  const id = view.result.current.queuedDrafts[0]?.id;
  act(() => view.result.current.steerQueuedDraft(id!));
  assert.equal(view.result.current.queuedDrafts.length, 0);
  await waitFor(() => assert.equal(view.result.current.pendingOutgoingMessages[0]?.delivery?.status, 'retrying'));
  assert.equal(sent[0].queuedMessageId, id);
  assert.equal(messages.length, 0);
});

test('steering a queued card projects a pending bubble, then restores its queue representation on refusal', async () => {
  const { view, sent, emit } = setup();
  act(() => view.result.current.setInput('queued text'));
  await act(async () => view.result.current.handleSubmit({ preventDefault() {} } as never));
  const id = view.result.current.queuedDrafts[0].id!;
  act(() => view.result.current.steerQueuedDraft(id));
  assert.equal(view.result.current.queuedDrafts.length, 0);
  assert.equal(view.result.current.pendingOutgoingMessages[0]?.content, 'queued text');
  await waitFor(() => assert.equal(sent.length, 1));
  assert.equal(sent[0].queuedMessageId, id);
  act(() => emit({ kind:'protocol_error', code:'STEER_UNAVAILABLE', sessionId:session.id, clientMessageId:sent[0].clientMessageId }));
  await waitFor(() => assert.equal(view.result.current.pendingOutgoingMessages.length, 0));
  assert.equal(view.result.current.queuedDrafts.length, 1);
});

test('a normal send immediately clears and projects a bubble before backend receipt', async () => {
  const { view, sent, emit, messages } = setup({ isLoading: false });
  act(() => view.result.current.setInput('deliver this request'));

  let submission!: Promise<void>;
  act(() => {
    submission = view.result.current.handleSubmit({ preventDefault() {} } as never);
  });

  await waitFor(() => assert.ok(sent.length > 0));
  const request = sent.at(-1)!;
  assert.equal(request.type, 'chat.send');
  assert.equal(typeof request.clientMessageId, 'string');
  assert.equal(view.result.current.input, '');
  assert.equal(view.result.current.pendingOutgoingMessages[0]?.content, 'deliver this request');
  assert.equal(messages.length, 0, 'do not show a local echo before the server admits the request');

  await waitFor(() => assert.ok(sent.length > 0));
  act(() => emit({
    kind: 'chat_send_accepted',
    sessionId: session.id,
    clientMessageId: request.clientMessageId as string,
  }));
  await act(async () => submission);

  assert.equal(view.result.current.input, '');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'user');
});

test('a server refusal retains the blocked optimistic message without overwriting new input', async () => {
  const { view, sent, emit, messages } = setup({ isLoading: false });
  act(() => view.result.current.setInput('keep this if rejected'));
  let submission!: Promise<void>;
  act(() => {
    submission = view.result.current.handleSubmit({ preventDefault() {} } as never);
  });
  await waitFor(() => assert.ok(sent.length > 0));
  const request = sent.at(-1)!;
  await waitFor(() => assert.ok(sent.length > 0));
  act(() => emit({
    kind: 'protocol_error',
    sessionId: session.id,
    clientMessageId: request.clientMessageId as string,
    error: 'The session is busy.',
  }));
  await act(async () => submission);

  assert.equal(view.result.current.input, '');
  assert.equal(view.result.current.pendingOutgoingMessages[0]?.content, 'keep this if rejected');
  assert.equal(view.result.current.pendingOutgoingMessages[0]?.delivery?.status, 'blocked');
  assert.equal(messages.filter((message) => message.type === 'user').length, 0);
  assert.equal(messages.some((message) => message.type === 'error'), false);
});

test('macOS Enter steers, Command+Enter queues, and Shift+Enter stays a newline', async () => {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
  vi.spyOn(performance, 'now').mockReturnValue(1000);
  const { view, sent, emit } = setup({ sendByCtrlEnter: true });
  act(() => view.result.current.setInput('steer text'));
  assert.equal(enter(view).mock.calls.length, 1);
  await waitFor(() => assert.ok(sent.length > 0));
  assert.equal(sent.at(-1)?.type, 'chat.steer');
  await waitFor(() => assert.ok(sent.length > 0));
  act(() => emit({ kind: 'chat_steer_accepted', sessionId: session.id, clientMessageId: sent.at(-1)?.clientMessageId }));
  await waitFor(() => assert.equal(view.result.current.input, ''));

  act(() => view.result.current.setInput('queued text'));
  assert.ok(enter(view, { metaKey: true }).mock.calls.length >= 1);
  await waitFor(() => assert.deepEqual(queuedMessages.map((message) => message.content), ['queued text']));
  assert.equal(sent.filter((message) => message.type === 'chat.steer').length, 1);

  act(() => view.result.current.setInput('new line'));
  assert.equal(enter(view, { shiftKey: true }).mock.calls.length, 0);
  assert.equal(view.result.current.input, 'new line');
});

test('Windows Ctrl+Enter queues while Enter steers; Windows-key+Enter does not queue', async () => {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
  vi.spyOn(performance, 'now').mockReturnValue(1000);
  const { view, sent, emit } = setup();
  act(() => view.result.current.setInput('plain steer'));
  enter(view);
  await waitFor(() => assert.ok(sent.length > 0));
  assert.equal(sent.at(-1)?.type, 'chat.steer');
  await act(async () => { emit({ kind: 'chat_steer_accepted', sessionId: session.id, clientMessageId: sent[0].clientMessageId }); });

  act(() => view.result.current.setInput('queued text'));
  enter(view, { ctrlKey: true });
  await waitFor(() => assert.deepEqual(queuedMessages.map((message) => message.content), ['queued text']));

  act(() => view.result.current.setInput('not queued'));
  enter(view, { metaKey: true });
  assert.deepEqual(queuedMessages.map((message) => message.content), ['queued text']);
});

test('queue preference makes Mac Enter queue and Command+Enter steer', async () => {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
  vi.spyOn(performance, 'now').mockReturnValue(1000);
  const { view, sent } = setup({ codexEnterQueues: true, sendByCtrlEnter: true });

  act(() => view.result.current.setInput('next turn'));
  enter(view);
  await waitFor(() => assert.deepEqual(queuedMessages.map((message) => message.content), ['next turn']));
  assert.equal(view.result.current.input, '');

  act(() => view.result.current.setInput('change direction'));
  enter(view, { metaKey: true });
  await waitFor(() => assert.ok(sent.length > 0));
  assert.equal(sent.at(-1)?.type, 'chat.steer');
  assert.equal(sent.at(-1)?.content, 'change direction');
});

test('queue preference makes Windows Enter queue and Ctrl+Enter steer', async () => {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
  vi.spyOn(performance, 'now').mockReturnValue(1000);
  const { view, sent } = setup({ codexEnterQueues: true });

  act(() => view.result.current.setInput('next turn'));
  enter(view);
  await waitFor(() => assert.deepEqual(queuedMessages.map((message) => message.content), ['next turn']));

  act(() => view.result.current.setInput('change direction'));
  enter(view, { ctrlKey: true });
  await waitFor(() => assert.ok(sent.length > 0));
  assert.equal(sent.at(-1)?.type, 'chat.steer');
  assert.equal(sent.at(-1)?.content, 'change direction');
});

test('idle Enter still sends a normal turn and IME confirmation never submits', async () => {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
  vi.spyOn(performance, 'now').mockReturnValue(1000);
  const { view, sent } = setup({ isLoading: false });
  act(() => view.result.current.setInput('hello'));
  assert.equal(enter(view, { isComposing: true }).mock.calls.length, 0);
  assert.equal(sent.length, 0);
  assert.ok(enter(view).mock.calls.length >= 1);
  await waitFor(() => assert.ok(sent.length > 0));
  await waitFor(() => assert.equal(sent.at(-1)?.type, 'chat.send'));
});

test('queue preference does not change idle Enter behavior', async () => {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
  vi.spyOn(performance, 'now').mockReturnValue(1000);
  const { view, sent } = setup({ isLoading: false, codexEnterQueues: true });
  act(() => view.result.current.setInput('hello'));
  enter(view);
  await waitFor(() => assert.ok(sent.length > 0));
  await waitFor(() => assert.equal(sent.at(-1)?.type, 'chat.send'));
});

test('question choice steers immediately without changing an unrelated composer draft', async () => {
  const { view, sent, emit } = setup();
  act(() => view.result.current.setInput('Unfinished draft'));
  let submission!: Promise<void>;
  act(() => { submission = view.result.current.answerQuestion('回答「Pick?」：Yes'); });
  await waitFor(() => assert.ok(sent.length > 0));
  const request = sent.at(-1)!;
  assert.equal(request.type, 'chat.steer');
  assert.equal(request.content, '回答「Pick?」：Yes');
  await act(async () => {
    emit({ kind: 'chat_steer_accepted', sessionId: session.id, clientMessageId: request.clientMessageId });
    await submission;
  });
  assert.equal(view.result.current.input, 'Unfinished draft');
});

test('idle question answer uses acknowledged send while preserving the composer', async () => {
  const { view, sent, emit } = setup({ isLoading: false });
  act(() => view.result.current.setInput('Unfinished draft'));
  let submission!: Promise<void>;
  act(() => { submission = view.result.current.answerQuestion('回答「Pick?」：Custom answer'); });
  await waitFor(() => assert.ok(sent.length > 0));
  const request = sent.at(-1)!;
  assert.equal(request.type, 'chat.send');
  assert.equal(request.content, '回答「Pick?」：Custom answer');
  await act(async () => {
    emit({ kind: 'chat_send_accepted', sessionId: session.id, clientMessageId: request.clientMessageId });
    await submission;
  });
  assert.equal(view.result.current.input, 'Unfinished draft');
});

test('disconnected question answer reports failure without queueing or losing a draft', async () => {
  const { view } = setup({ sendResult: false });
  act(() => view.result.current.setInput('Unfinished draft'));
  await act(async () => { await assert.rejects(view.result.current.answerQuestion('回答「Pick?」：Yes')); });
  assert.equal(view.result.current.input, 'Unfinished draft');
  assert.equal(queuedMessages.length, 0);
});

test('question answer racing turn completion starts an acknowledged turn instead of queueing', async () => {
  const { view, sent, emit } = setup();
  act(() => view.result.current.setInput('Keep this draft'));
  let submission!: Promise<void>;
  act(() => { submission = view.result.current.answerQuestion('回答「Pick?」：Yes'); });
  const steer = sent.at(-1)!;
  await waitFor(() => assert.ok(sent.length > 0));
  act(() => emit({ kind: 'protocol_error', code: 'NO_ACTIVE_CODEX_TURN', sessionId: session.id, clientMessageId: steer.clientMessageId }));
  await waitFor(() => assert.ok(sent.length > 0));
  await waitFor(() => assert.equal(sent.at(-1)?.type, 'chat.send'));
  await act(async () => {
    emit({ kind: 'chat_send_accepted', sessionId: session.id, clientMessageId: sent.at(-1)!.clientMessageId });
    await submission;
  });
  assert.equal(queuedMessages.length, 0);
  assert.equal(view.result.current.input, 'Keep this draft');
});

test('an admission race queues the same request id after refusal without reporting a failed message', async () => {
  const { view, sent, emit, messages } = setup({ isLoading: false });
  act(() => view.result.current.setInput('keep this turn in order'));
  let submission!: Promise<void>;
  act(() => { submission = view.result.current.handleSubmit({ preventDefault() {} } as never); });
  await waitFor(() => assert.ok(sent.length > 0));
  const request = sent.at(-1)!;
  await act(async () => {
    emit({ kind: 'protocol_error', code: 'RUN_IN_PROGRESS', sessionId: session.id, clientMessageId: request.clientMessageId, error: 'busy' });
    await submission;
  });
  assert.equal(queuedMessages.length, 1);
  assert.equal(queuedMessages[0].content, 'keep this turn in order');
  assert.equal(messages.filter((message) => message.type === 'error').length, 0);
  assert.equal(view.result.current.input, '');
});

test('failed queue fallback retains its optimistic card and retries without restoring old text', async () => {
  const originalFetch = globalThis.fetch;
  const { view, sent, emit, messages } = setup({ isLoading: false });
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url).endsWith('/api/user/drafts/queued-message') && init?.method === 'POST') return new Response(JSON.stringify({ error: 'queue unavailable' }), { status: 503 });
    return originalFetch(url, init);
  }));
  act(() => view.result.current.setInput('do not lose this'));
  act(() => { void view.result.current.handleSubmit({ preventDefault() {} } as never); });
  await waitFor(() => assert.equal(sent.length, 1));
  act(() => emit({ kind: 'protocol_error', code: 'RUN_IN_PROGRESS', sessionId: session.id, clientMessageId: sent[0].clientMessageId }));
  await waitFor(() => assert.equal(view.result.current.pendingOutgoingQueuedDrafts[0]?.delivery?.status, 'retrying'));
  assert.equal(view.result.current.pendingOutgoingQueuedDrafts[0]?.content, 'do not lose this');
  assert.equal(view.result.current.input, '');
  assert.equal(messages.length, 0);
});

test('an authoritative accepted user event does not create a second local bubble', async () => {
  const { view, sent, messages, emit } = setup({ isLoading: false });
  act(() => view.result.current.setInput('one accepted input'));
  let submission: Promise<unknown>;
  act(() => { submission = view.result.current.handleSubmit({ preventDefault() {} } as never); });
  await waitFor(() => assert.equal(sent.length, 1));
  await waitFor(() => assert.ok(sent.length > 0));
  act(() => emit({ kind: 'chat_send_accepted', sessionId: session.id, clientMessageId: sent[0].clientMessageId, userMessageId: `local_${sent[0].clientMessageId}` } as ServerEvent));
  await act(async () => { await submission; });
  assert.equal(messages.filter(message => message.type === 'user').length, 1);
  assert.equal((messages[0] as {realtimeMessageId?: string}).realtimeMessageId, `local_${sent[0].clientMessageId}`);
  assert.equal(view.result.current.input, '');
});

test('mobile duplicate submit events keep one request and legacy ACK fallback retains its gateway identity', async () => {
  const { view, sent, emit, messages } = setup({ isLoading: false });
  act(() => view.result.current.setInput('one phone send'));
  let first!: Promise<unknown>; let second!: Promise<unknown>;
  act(() => {
    first = view.result.current.handleSubmit({ preventDefault() {} } as never);
    second = view.result.current.handleSubmit({ preventDefault() {} } as never);
  });
  await waitFor(() => assert.equal(sent.length, 1));
  await waitFor(() => assert.ok(sent.length > 0));
  act(() => emit({ kind: 'chat_send_accepted', sessionId: session.id, clientMessageId: sent[0].clientMessageId } as ServerEvent));
  await act(async () => { await Promise.all([first, second]); });
  const users = messages.filter(message => message.type === 'user');
  assert.equal(users.length, 1);
  assert.equal((users[0] as { realtimeMessageId?: string }).realtimeMessageId, `local_${sent[0].clientMessageId}`);
});


test('a retry acknowledged synchronously during subscription releases its listeners', async () => {
  vi.useFakeTimers();
  try {
    const { view, sent, getUnsubscribeCount } = setup({ isLoading: false, replayOnSubscribe: true });
    act(() => view.result.current.setInput('retry receipt'));
    let first!: Promise<unknown>;
    act(() => { first = view.result.current.handleSubmit({ preventDefault() {} } as never); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    assert.equal(sent.length, 1);
    await act(async () => { await vi.advanceTimersByTimeAsync(11001); await first; });
    assert.equal(sent.length, 1, 'replayed ACK prevents a duplicate transport send');
    assert.equal(getUnsubscribeCount(), 2, 'both the timed-out and synchronously confirmed subscriptions are disposed');
  } finally { vi.useRealTimers(); }
});

test('new conversation send waits for a model confirmed by its backend and retains the draft', async () => {
  const { view, sent } = setup({ isNew: true, isLoading: false, canStartNewSession: false });
  act(() => view.result.current.setInput('keep this until models are ready'));
  const preventDefault = vi.fn();
  await act(async () => { await view.result.current.handleSubmit({ preventDefault } as never); });
  assert.equal(preventDefault.mock.calls.length, 1);
  assert.equal(sent.length, 0);
  assert.equal(view.result.current.input, 'keep this until models are ready');
});

for (const mode of ['submit', 'steer'] as const) {
  test(`native /goal pause uses control RPC while busy via ${mode}, never queue or steer`, async () => {
    const control = vi.spyOn(api.continuousTask, 'action').mockResolvedValue(new Response(JSON.stringify({ success: true, data: { supported: true, goal: { status: 'paused' } } }), { headers: { 'content-type': 'application/json' } }));
    const { view, sent, messages } = setup();
    act(() => view.result.current.setInput('/goal pause'));
    await act(async () => {
      if (mode === 'submit') await view.result.current.handleSubmit({ preventDefault() {} } as never);
      else { view.result.current.handleSteer(); await new Promise(resolve => setTimeout(resolve, 0)); }
    });
    await waitFor(() => assert.equal(control.mock.calls.length, 1));
    assert.deepEqual(control.mock.calls[0], ['codex-session-1', 'pause']);
    assert.equal(sent.length, 0); assert.equal(queuedMessages.length, 0);
    assert.ok(messages.some(message => message.content.includes('原生 Goal 已暂停')));
  });
}

test('a Goal objective can create its first session without an ordinary chat.send', async () => {
  const create = vi.spyOn(api.providers, 'createSession').mockResolvedValue(new Response(JSON.stringify({ data: { sessionId: 'new-goal-session', sessionName: 'Goal fixture' } }), { headers: { 'content-type': 'application/json' } }));
  const start = vi.spyOn(api.continuousTask, 'start').mockResolvedValue(new Response(JSON.stringify({ data: { accepted: true } }), { headers: { 'content-type': 'application/json' } }));
  const { view, sent } = setup({ isNew: true, isLoading: false });
  act(() => view.result.current.setInput('/goal Verify the fixture'));
  await act(async () => { await view.result.current.handleSubmit({ preventDefault() {} } as never); });
  assert.equal(create.mock.calls.length, 1);
  assert.deepEqual(start.mock.calls[0], ['new-goal-session', { objective: 'Verify the fixture' }]);
  assert.equal(sent.length, 0);
});


test('selected chat text becomes a quote attachment and is uploaded with the next question, not sent immediately', async () => {
  const attachment = { name: 'quote.md', path: '/uploaded/quote.md', type: 'text/markdown' };
  const upload = vi.spyOn(api.assets, 'uploadFiles').mockResolvedValue(new Response(JSON.stringify({ attachments: [attachment] })));
  const { view, sent, emit } = setup({ isLoading: false, sendResult: true });
  act(() => { view.result.current.setInput('Explain this'); view.result.current.addQuotedText('selected text\n第二行'); });
  assert.equal(view.result.current.input, 'Explain this');
  assert.equal(sent.length, 0);
  const quote = view.result.current.attachedFiles[0];
  assert.match(quote.name, /^cloudcli-quote-.*\.md$/);
  const contents = await new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = reject; reader.readAsText(quote); });
  assert.match(contents, /> selected text\n> 第二行/);
  let submission!: Promise<unknown>;
  act(() => { submission = view.result.current.handleSubmit({ preventDefault() {} } as never); });
  await waitFor(() => assert.equal(sent.length, 1));
  assert.equal(upload.mock.calls[0][0].get('files'), quote);
  assert.deepEqual((sent[0].options as Record<string, unknown>).attachments, [attachment]);
  await act(async () => { emit({ kind: 'chat_send_accepted', sessionId: session.id, clientMessageId: sent[0].clientMessageId } as ServerEvent); await submission; });
  assert.equal(view.result.current.attachedFiles.length, 0);
});

test('slow Goal RPC exposes pending state, rejects double-submit and preserves newer input', async () => {
  let resolve!: (response: Response) => void;
  const control = vi.spyOn(api.continuousTask, 'action').mockImplementation(() => new Promise<Response>(done => { resolve = done; }));
  const { view, sent } = setup({ isLoading: false });
  act(() => view.result.current.setInput('/goal pause'));
  let submission!: Promise<unknown>;
  act(() => { submission = view.result.current.handleSubmit({ preventDefault() {} } as never); });
  await waitFor(() => assert.equal(view.result.current.isSubmittingGoal, true));
  await act(async () => { await view.result.current.handleSubmit({ preventDefault() {} } as never); });
  assert.equal(control.mock.calls.length, 1);
  assert.equal(sent.length, 0);
  act(() => view.result.current.setInput('new text while Goal is submitting'));
  await act(async () => { resolve(new Response(JSON.stringify({ data: {} }))); await submission; });
  assert.equal(view.result.current.isSubmittingGoal, false);
  assert.equal(view.result.current.input, 'new text while Goal is submitting');
});

test('failed Goal RPC clears pending feedback and keeps the command available for retry', async () => {
  vi.spyOn(api.continuousTask, 'action').mockRejectedValue(new Error('network unavailable'));
  const { view, messages } = setup({ isLoading: false });
  act(() => view.result.current.setInput('/goal pause'));
  await act(async () => { await view.result.current.handleSubmit({ preventDefault() {} } as never); });
  assert.equal(view.result.current.isSubmittingGoal, false);
  assert.equal(view.result.current.input, '/goal pause');
  assert.ok(messages.some(message => message.type === 'error' && message.content.includes('network unavailable')));
});


test('metadata confirmation keeps the draft editable but blocks Enter, ordinary send and Goal until writable', async () => {
  const goal = vi.spyOn(api.continuousTask, 'start');
  const { view, sent, emit } = setup({ isLoading: false, canSendMessages: false, sendResult: true });
  act(() => view.result.current.setInput('draft while metadata loads'));
  enter(view);
  await act(async () => { await view.result.current.handleSubmit({ preventDefault() {} } as never); });
  assert.equal(sent.length, 0);
  assert.equal(view.result.current.input, 'draft while metadata loads');
  act(() => view.result.current.setInput('/goal finish the fixture'));
  await act(async () => { await view.result.current.handleSubmit({ preventDefault() {} } as never); });
  assert.equal(goal.mock.calls.length, 0);
  act(() => view.result.current.setInput('draft while metadata loads'));
  view.rerender({ canSendMessages: true });
  let submission!: Promise<unknown>;
  act(() => { submission = view.result.current.handleSubmit({ preventDefault() {} } as never); });
  await waitFor(() => assert.equal(sent.length, 1));
  await act(async () => { emit({ kind: 'chat_send_accepted', sessionId: session.id, clientMessageId: sent[0].clientMessageId } as ServerEvent); await submission; });
});

test('unconfirmed metadata cannot queue a follow-up or steer an active run', async () => {
  const { view, sent } = setup({ isLoading: true, canSendMessages: false });
  act(() => view.result.current.setInput('pending draft'));
  await act(async () => { await view.result.current.handleSubmit({ preventDefault() {} } as never); });
  act(() => view.result.current.handleSteer());
  assert.equal(sent.length, 0);
  assert.equal(queuedMessages.length, 0);
  assert.equal(view.result.current.input, 'pending draft');
});

test('Context opens usage details without sending a chat turn or clearing the draft', async () => {
  const execute=vi.spyOn(api.commands,'execute').mockResolvedValue(new Response(JSON.stringify({type:'builtin',action:'cost',data:{tokenUsage:{used:42,total:100},provider:'codex',model:'fixture'}})));
  const {view,sent}=setup({isLoading:false});
  act(()=>view.result.current.setInput('keep my draft'));
  act(()=>view.result.current.showCostModal());
  await waitFor(()=>assert.equal(view.result.current.commandModalPayload?.kind,'cost'));
  assert.equal((execute.mock.calls[0][0] as {commandName:string}).commandName,'/cost');
  assert.equal(view.result.current.input,'keep my draft');assert.equal(sent.length,0);
});

test('Context shows the server error message instead of coercing a structured error to object Object', async () => {
  vi.spyOn(api.commands,'execute').mockResolvedValue(new Response(JSON.stringify({success:false,error:{code:'SESSION_NOT_FOUND',message:'Session not found on this backend'}}),{status:404}));
  const {view,messages}=setup({isLoading:false});
  act(()=>view.result.current.showCostModal());
  await waitFor(()=>assert.ok(messages.some(row=>row.content.includes('Session not found on this backend'))));
  assert.ok(messages.every(row=>!row.content.includes('[object Object]')));
});
