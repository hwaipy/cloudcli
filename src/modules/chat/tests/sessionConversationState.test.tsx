import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import { useSessionConversationState } from '@/modules/chat/hooks/useSessionConversationState';
import { api } from '@/shared/api';
import type { ServerEvent } from '@/shared/types';

afterEach(() => vi.restoreAllMocks());

function details(sessionId: string, isArchived: boolean, projectArchived = false) {
  return new Response(JSON.stringify({ data: { sessionId, isArchived, project: { isArchived: projectArchived } } }));
}

function setup(id = 'one') {
  let listener: (event: ServerEvent) => void = () => {};
  const subscribe = (callback: typeof listener) => { listener = callback; return () => {}; };
  const view = renderHook(({ sessionId }) => useSessionConversationState(sessionId, 'folder', subscribe), { initialProps: { sessionId: id } });
  return { ...view, emit: (event: unknown) => act(() => listener(event as ServerEvent)) };
}

for (const projectArchived of [false, true]) {
  test(`archived conversation is read-only, including inherited project state (${projectArchived})`, async () => {
    vi.spyOn(api, 'sessionDetails').mockResolvedValue(details('one', !projectArchived, projectArchived));
    const view = setup();
    assert.equal(view.result.current.readOnly, true);
    await waitFor(() => assert.equal(view.result.current.state, 'archived'));
  });
}

test('live filing moves disable and re-enable controls without reopening the conversation', async () => {
  vi.spyOn(api, 'sessionDetails').mockResolvedValue(details('one', false));
  const view = setup();
  await waitFor(() => assert.equal(view.result.current.readOnly, false));
  view.emit({ kind: 'session_list_state_changed', sessionId: 'other', state: 'archived' });
  assert.equal(view.result.current.readOnly, false);
  view.emit({ kind: 'session_list_state_changed', sessionId: 'one', state: 'archived' });
  assert.equal(view.result.current.readOnly, true);
  view.emit({ kind: 'session_list_state_changed', sessionId: 'one', state: 'stashed' });
  assert.equal(view.result.current.readOnly, false);
  view.emit({ kind: 'project_list_state_changed', projectId: 'folder', state: 'archived' });
  assert.equal(view.result.current.readOnly, true);
});

test('a stale metadata response cannot undo a live archive', async () => {
  let release!: (response: Response) => void;
  vi.spyOn(api, 'sessionDetails').mockReturnValue(new Promise(resolve => { release = resolve; }));
  const view = setup();
  view.emit({ kind: 'session_list_state_changed', sessionId: 'one', state: 'archived' });
  await act(async () => { release(details('one', false)); await Promise.resolve(); });
  assert.equal(view.result.current.state, 'archived');
});

test('session switches cannot reuse writable metadata from the preceding conversation', async () => {
  vi.spyOn(api, 'sessionDetails').mockImplementation(async id => details(id, id === 'two'));
  const view = setup();
  await waitFor(() => assert.equal(view.result.current.readOnly, false));
  view.rerender({ sessionId: 'two' });
  assert.equal(view.result.current.readOnly, true);
  await waitFor(() => assert.equal(view.result.current.state, 'archived'));
});

test('reconnect rechecks filing changes missed while offline', async () => {
  const request = vi.spyOn(api, 'sessionDetails').mockResolvedValue(details('one', false));
  const view = setup();
  await waitFor(() => assert.equal(view.result.current.readOnly, false));
  request.mockResolvedValue(details('one', true));
  view.emit({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.equal(view.result.current.state, 'archived'));
});

test('failed metadata is read-only until reconnect succeeds; new conversations remain writable', async () => {
  const request = vi.spyOn(api, 'sessionDetails').mockRejectedValue(new Error('offline'));
  const view = setup();
  await waitFor(() => assert.equal(view.result.current.state, 'error'));
  assert.equal(view.result.current.readOnly, true);
  request.mockResolvedValue(details('one', false));
  view.emit({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.equal(view.result.current.readOnly, false));
  const fresh = renderHook(() => useSessionConversationState(null, null, () => () => {}));
  assert.equal(fresh.result.current.readOnly, false);
});
