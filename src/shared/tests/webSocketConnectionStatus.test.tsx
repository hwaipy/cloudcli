import assert from 'node:assert/strict';

import { act, render } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

/**
 * Issue #582: when the chat socket dropped, nothing in the UI changed, so a
 * message typed during the outage was lost without the user noticing. The
 * provider now reports `connectionStatus`, which tells a lost connection
 * (`disconnected`) apart from the first handshake (`connecting`, which must not
 * flash a warning on every page load) and from the socket it swaps on purpose
 * when the auth token is refreshed (which must not read as lost either).
 */

type FakeAuth = { user: { id: number } | null; token: string | null; isLoading: boolean };

// Mutable so a test can hand the provider a refreshed token or sign the user
// out. `user` keeps one identity throughout; a fresh object would rebuild
// `connect` on every render.
const AUTH = vi.hoisted(() => {
  const user = { id: 1 };
  return { user, current: { user, token: 'token-1', isLoading: false } as FakeAuth };
});

vi.mock('@/modules/auth', () => ({
  useAuth: () => AUTH.current,
}));

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send = vi.fn((_payload: string) => undefined);

  // A real socket closed by the page still fires `close`; firing it here means
  // a swap that forgot to detach its handler would be caught.
  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }

  serverOpens() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  /** The network or the server ends the socket (or refuses the handshake). */
  serverDrops() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
}

const { WebSocketProvider, useWebSocket } = await import('@/shared/context/WebSocketContext');

/** Every status the provider rendered, in order, so a one-render flash is caught too. */
let seen: string[] = [];
let isConnected: boolean | null = null;
let sendMessage: ((message: unknown) => boolean) | null = null;
let receivedKinds: string[] = [];

function RecordStatus() {
  const value = useWebSocket();
  const { subscribe } = value;
  seen.push(String(value.connectionStatus));
  useEffect(() => {
    isConnected = value.isConnected;
    sendMessage = value.sendMessage;
  });
  useEffect(() => subscribe((event) => {
    if (typeof event.kind === 'string') receivedKinds.push(event.kind);
  }), [subscribe]);
  return null;
}

const renderProvider = () => render(<WebSocketProvider><RecordStatus /></WebSocketProvider>);
const socket = (index: number) => FakeWebSocket.instances[index] as FakeWebSocket;
const lastStatus = () => seen[seen.length - 1];

beforeEach(() => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  seen = [];
  isConnected = null;
  sendMessage = null;
  receivedKinds = [];
  AUTH.current = { user: AUTH.user, token: 'token-1', isLoading: false };
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('the first handshake reads as connecting, never as a lost connection', () => {
  renderProvider();
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(lastStatus(), 'connecting');
  assert.equal(isConnected, false);

  act(() => socket(0).serverOpens());
  assert.equal(lastStatus(), 'connected');
  assert.equal(isConnected, true);
  assert.ok(!seen.includes('disconnected'), `statuses seen: ${seen.join(', ')}`);
});

test('sending reports whether the socket accepted a frame', () => {
  renderProvider();
  assert.equal(sendMessage?.({ type: 'chat.send' }), false);

  act(() => socket(0).serverOpens());
  const send = vi.spyOn(socket(0), 'send');
  assert.equal(sendMessage?.({ type: 'chat.send' }), true);
  assert.equal(send.mock.calls.length, 1);

  act(() => socket(0).serverDrops());
  assert.equal(sendMessage?.({ type: 'chat.send' }), false);
  assert.equal(send.mock.calls.length, 1);
});

test('a dropped socket reads as disconnected through every failed retry, until one opens', () => {
  renderProvider();
  act(() => socket(0).serverOpens());

  act(() => socket(0).serverDrops());
  assert.equal(lastStatus(), 'disconnected');
  assert.equal(isConnected, false);

  // The retry is still handshaking: the connection is not back yet.
  act(() => { vi.advanceTimersByTime(3000); });
  assert.equal(FakeWebSocket.instances.length, 2);
  assert.equal(lastStatus(), 'disconnected');

  // The server is still unreachable.
  act(() => socket(1).serverDrops());
  assert.equal(lastStatus(), 'disconnected');

  act(() => { vi.advanceTimersByTime(3000); });
  assert.equal(FakeWebSocket.instances.length, 3);
  act(() => socket(2).serverOpens());
  assert.equal(lastStatus(), 'connected');
  assert.equal(isConnected, true);
});

test('a first attempt that fails reads as disconnected', () => {
  renderProvider();
  act(() => socket(0).serverDrops());
  assert.equal(lastStatus(), 'disconnected');

  act(() => { vi.advanceTimersByTime(3000); });
  act(() => socket(1).serverOpens());
  assert.equal(lastStatus(), 'connected');
});

test('a token refresh swaps the socket without ever reading as a lost connection', () => {
  const view = renderProvider();
  act(() => socket(0).serverOpens());

  AUTH.current = { ...AUTH.current, token: 'token-2' };
  view.rerender(<WebSocketProvider><RecordStatus /></WebSocketProvider>);

  assert.equal(FakeWebSocket.instances.length, 2, 'the refreshed token opened a new socket');
  assert.equal(socket(0).readyState, FakeWebSocket.CLOSED, 'the old-token socket was closed');
  assert.match(socket(1).url, /token=token-2/);
  // The new socket is still handshaking: not live yet, but not lost either.
  assert.equal(lastStatus(), 'connecting');
  assert.equal(isConnected, false);

  // No reconnect was scheduled for the socket closed on purpose.
  act(() => { vi.advanceTimersByTime(3000); });
  assert.equal(FakeWebSocket.instances.length, 2);

  act(() => socket(1).serverOpens());
  assert.equal(lastStatus(), 'connected');
  assert.ok(!seen.includes('disconnected'), `statuses seen: ${seen.join(', ')}`);
});

test('signing out while the socket is down does not carry the drop into the next sign-in', () => {
  const view = renderProvider();
  act(() => socket(0).serverOpens());
  act(() => socket(0).serverDrops());
  assert.equal(lastStatus(), 'disconnected');

  // The session expires (or the user signs out) during the outage.
  AUTH.current = { user: null, token: null, isLoading: false };
  view.rerender(<WebSocketProvider><RecordStatus /></WebSocketProvider>);
  assert.equal(lastStatus(), 'connecting', 'no connection is lost while nobody is signed in');
  act(() => { vi.advanceTimersByTime(3000); });
  assert.equal(FakeWebSocket.instances.length, 1, 'no reconnect while signed out');

  // Signing in again starts a fresh handshake, which must not read as lost.
  seen = [];
  AUTH.current = { user: AUTH.user, token: 'token-2', isLoading: false };
  view.rerender(<WebSocketProvider><RecordStatus /></WebSocketProvider>);
  assert.equal(FakeWebSocket.instances.length, 2);
  assert.ok(!seen.includes('disconnected'), `statuses seen after sign-in: ${seen.join(', ')}`);
  assert.equal(lastStatus(), 'connecting');

  act(() => socket(1).serverOpens());
  assert.equal(lastStatus(), 'connected');
});

test('signing out while connected stops reporting a live connection', () => {
  const view = renderProvider();
  act(() => socket(0).serverOpens());
  assert.equal(isConnected, true);

  AUTH.current = { user: null, token: null, isLoading: false };
  view.rerender(<WebSocketProvider><RecordStatus /></WebSocketProvider>);
  assert.equal(socket(0).readyState, FakeWebSocket.CLOSED, 'the socket was closed on sign-out');
  assert.equal(lastStatus(), 'connecting');
  assert.equal(isConnected, false, 'isConnected no longer reports the closed socket as live');
});

test('native foreground recovery replaces a stale OPEN socket and announces catch-up after reopening', () => {
  renderProvider();
  act(() => socket(0).serverOpens());

  act(() => {
    window.dispatchEvent(new Event('cloudcli:resume'));
    window.dispatchEvent(new Event('online'));
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(0);
  });
  assert.equal(FakeWebSocket.instances.length, 2, 'foreground events share one transport replacement');
  assert.equal(socket(0).readyState, FakeWebSocket.CLOSED);
  assert.equal(lastStatus(), 'connecting');
  assert.deepEqual(receivedKinds, [], 'catch-up waits until the new socket is ready');

  act(() => socket(1).serverOpens());
  assert.equal(isConnected, true);
  assert.deepEqual(receivedKinds, ['websocket_reconnected']);
  act(() => { vi.advanceTimersByTime(3000); });
  assert.equal(FakeWebSocket.instances.length, 2, 'intentional closure did not schedule a retry');
});

test('ordinary focus keeps a live socket while returning from a hidden page rebuilds it', () => {
  renderProvider();
  act(() => socket(0).serverOpens());
  act(() => {
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(0);
  });
  assert.equal(FakeWebSocket.instances.length, 1);

  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(0);
  });
  assert.equal(FakeWebSocket.instances.length, 1, 'background network events do not open sockets');

  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(0);
  });
  assert.equal(FakeWebSocket.instances.length, 2);
  assert.equal(socket(0).readyState, FakeWebSocket.CLOSED);
});

test('network recovery cancels the delayed retry and unmount removes queued recovery', () => {
  const view = renderProvider();
  act(() => socket(0).serverDrops());
  act(() => {
    window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(0);
  });
  assert.equal(FakeWebSocket.instances.length, 2);
  act(() => { vi.advanceTimersByTime(3000); });
  assert.equal(FakeWebSocket.instances.length, 2, 'the previous socket retry was cancelled');

  act(() => { window.dispatchEvent(new Event('cloudcli:resume')); });
  view.unmount();
  act(() => {
    window.dispatchEvent(new Event('cloudcli:resume'));
    window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(3000);
  });
  assert.equal(FakeWebSocket.instances.length, 2, 'queued work and listeners were removed');
});

test('foreground recovery cannot create a socket while signed out', () => {
  AUTH.current = { user: null, token: null, isLoading: false };
  renderProvider();
  act(() => {
    window.dispatchEvent(new Event('cloudcli:resume'));
    vi.advanceTimersByTime(0);
  });
  assert.equal(FakeWebSocket.instances.length, 0);
});


test('Hub sends project and session frames on independent backend connections', async () => {
  const { registerHubResourceBackend } = await import('@/shared/utils');
  (window as Window & { __CLOUDCLI_BACKEND_ID__?: string }).__CLOUDCLI_BACKEND_ID__ = 'office';
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true, json: async () => ({ selectedBackendId: 'office', backends: [{ id: 'office' }, { id: 'lab' }] }),
  }));
  try {
    const view = renderProvider();
    await act(async () => { await Promise.resolve(); });
    assert.equal(FakeWebSocket.instances.length, 2);
    const office = socket(0), lab = socket(1);
    assert.ok(lab.url.includes('hub_backend=lab'));
    act(() => { office.serverOpens(); lab.serverOpens(); });
    registerHubResourceBackend('session', 'hub-lab-session', 'lab');
    registerHubResourceBackend('session', 'hub-office-session', 'office');
    assert.equal(sendMessage!({ type: 'chat.send', sessionId: 'hub-lab-session' }), true);
    assert.equal(lab.send.mock.calls.length, 1);
    assert.equal(office.send.mock.calls.length, 0);
    assert.equal(sendMessage!({ type: 'chat.send', sessionId: 'hub-office-session' }), true);
    assert.equal(office.send.mock.calls.length, 1);
    assert.equal(sendMessage!({ type: 'chat.subscribe', sessions: [{ sessionId: 'hub-lab-session' }, { sessionId: 'hub-office-session' }] }), true);
    assert.deepEqual(JSON.parse(lab.send.mock.calls.at(-1)![0]).sessions, [{ sessionId: 'hub-lab-session' }]);
    assert.deepEqual(JSON.parse(office.send.mock.calls.at(-1)![0]).sessions, [{ sessionId: 'hub-office-session' }]);
    act(() => { for (const ws of [office,lab]) ws.onmessage?.({data:JSON.stringify({kind:'chat_subscribed',supportsUnsubscribe:true})}); });
    assert.equal(sendMessage!({ type: 'chat.unsubscribe', sessions: [{ sessionId: 'hub-lab-session' }, { sessionId: 'hub-office-session' }] }), true);
    assert.equal(JSON.parse(lab.send.mock.calls.at(-1)![0]).type,'chat.unsubscribe');
    assert.deepEqual(JSON.parse(lab.send.mock.calls.at(-1)![0]).sessions,[{sessionId:'hub-lab-session'}]);
    act(() => lab.serverDrops());
    assert.equal(sendMessage!({ type: 'chat.send', sessionId: 'hub-lab-session' }), false);
    assert.equal(office.send.mock.calls.length, 3); // Never fall back to the wrong backend.
    view.unmount();
  } finally {
    delete (window as Window & { __CLOUDCLI_BACKEND_ID__?: string }).__CLOUDCLI_BACKEND_ID__;
  }
});

test('Hub foreground recovery rediscovers every backend and clears old sockets and retry timers', async () => {
  (window as Window & { __CLOUDCLI_BACKEND_ID__?: string }).__CLOUDCLI_BACKEND_ID__ = 'office';
  const discover = vi.fn()
    .mockResolvedValueOnce({
      ok: true, json: async () => ({ defaultBackendId: 'office', backends: [{ id: 'office' }, { id: 'lab' }] }),
    })
    .mockResolvedValue({
      ok: true, json: async () => ({ defaultBackendId: 'office', backends: [{ id: 'office' }, { id: 'lab' }, { id: 'home' }] }),
    });
  vi.stubGlobal('fetch', discover);
  try {
    const view = renderProvider();
    await act(async () => { await Promise.resolve(); });
    act(() => { socket(0).serverOpens(); socket(1).serverOpens(); });
    act(() => socket(1).serverDrops());
    receivedKinds = [];

    await act(async () => {
      window.dispatchEvent(new Event('cloudcli:resume'));
      window.dispatchEvent(new Event('online'));
      vi.advanceTimersByTime(0);
      await Promise.resolve();
    });
    assert.equal(discover.mock.calls.length, 2);
    assert.equal(socket(0).readyState, FakeWebSocket.CLOSED, 'even the OPEN socket was replaced');
    assert.equal(FakeWebSocket.instances.length, 5, 'the new backend was discovered with both existing ones');
    assert.ok(socket(4).url.includes('hub_backend=home'));
    act(() => { socket(2).serverOpens(); socket(3).serverOpens(); socket(4).serverOpens(); });
    assert.deepEqual(receivedKinds, ['websocket_reconnected', 'websocket_reconnected', 'websocket_reconnected']);
    act(() => { vi.advanceTimersByTime(3000); });
    assert.equal(FakeWebSocket.instances.length, 5, 'the dropped old backend no longer retries');

    view.unmount();
    act(() => {
      window.dispatchEvent(new Event('cloudcli:resume'));
      vi.advanceTimersByTime(30000);
    });
    assert.equal(FakeWebSocket.instances.length, 5);
    assert.equal(discover.mock.calls.length, 2, 'neither discovery nor lifecycle events outlive the provider');
  } finally {
    delete (window as Window & { __CLOUDCLI_BACKEND_ID__?: string }).__CLOUDCLI_BACKEND_ID__;
  }
});
