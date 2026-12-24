import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { useDesktopNotifications } from '@/modules/desktop-notifications';
import type { DesktopNotificationState, DesktopNotificationTarget } from '@/shared/types';

const fake = vi.hoisted(() => ({
  auth: { user: { id: 'user-a', username: 'a' }, token: 'fixture-token' },
  register: vi.fn(async (_endpoint: string, _enabled: boolean, _backend?: string) => ({ ok: true })),
  backends: vi.fn(async () => ({ ok: true, json: async () => ({ backends: [{ id: 'mac' }, { id: 'vm' }] }) })),
  ownership: vi.fn(),
  notificationState:vi.fn(async()=>({ok:true,json:async()=>({sessions:[]})})),
}));
vi.mock('@/modules/auth', () => ({ useAuth: () => fake.auth }));
vi.mock('@/shared/api', () => ({ api: { hub: { backends: fake.backends, notificationState:fake.notificationState }, desktopNotifications: {
  register: fake.register, socketUrl: (_token: string, backend: string) => `wss://fixture.invalid/${backend}`,
} } }));
vi.mock('@/shared/utils', () => ({ isHubRuntime: () => true, getHubResourceBackend: () => 'mac', registerHubResourceBackend: fake.ownership }));
class Socket {
  static OPEN = 1; static sockets: Socket[] = [];
  readyState = 1; sent: string[] = []; closed = false;
  onopen?: () => Promise<void>; onmessage?: (event: { data: string }) => Promise<void>; onclose?: () => void;
  constructor(readonly url: string) { Socket.sockets.push(this); }
  send(value: string) { this.sent.push(value); }
  close() { this.closed = true; this.onclose?.(); }
}
function bridge() {
  let state: DesktopNotificationState = { desktopNotifications: { enabled: true, supported: true, unreadCount: 0 } };
  const listeners=new Set<(value: DesktopNotificationState)=>void>();
  let navigate: (value: DesktopNotificationTarget) => void = () => {};
  const native = { getState:vi.fn(async()=>state), update:vi.fn(async()=>state), scope: vi.fn(async (_account: string) => state), receive: vi.fn(async () => true), active: vi.fn(async () => {}),
    onStateUpdated: (next: (value:DesktopNotificationState)=>void) => { listeners.add(next);return ()=>{listeners.delete(next);}; },
    onNavigate: (next: typeof navigate) => { navigate = next; return vi.fn(); },
  };
  Object.defineProperty(window, 'cloudcliDesktopNotifications', { configurable: true, value: native });
  return { native, disable: () => { state = { desktopNotifications: { enabled: false, supported: true, unreadCount: 0 } }; listeners.forEach(listener=>listener(state)); }, navigate: (value: DesktopNotificationTarget) => navigate(value) };
}
beforeEach(()=>{vi.spyOn(document,'hasFocus').mockReturnValue(true);});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); Reflect.deleteProperty(window, 'cloudcliDesktopNotifications'); Socket.sockets = []; vi.clearAllMocks(); });

test('connects each backend independently; notification delivery is independent of selected session', async () => {
  vi.stubGlobal('WebSocket', Socket); const { native } = bridge();
  const { unmount } = renderHook(() => useDesktopNotifications('selected', vi.fn()));
  await waitFor(() => expect(Socket.sockets.length).toBe(2));
  for (const socket of Socket.sockets) await act(async () => { await socket.onopen?.(); });
  expect(fake.register.mock.calls.map(call => call[2]).sort()).toEqual(['mac', 'vm']);
  await act(async () => { await Socket.sockets[1].onmessage?.({ data: JSON.stringify({ type: 'notification', id: 'event', payload: { title: 'VM done', data: { sessionId: 'another' } } }) }); });
  expect(native.receive).toHaveBeenCalledWith(expect.objectContaining({ backendId: 'vm', id: 'event' }));
  expect(fake.ownership).toHaveBeenCalledWith('session', 'another', 'vm');
  const sockets = [...Socket.sockets]; unmount(); expect(sockets.every(socket => socket.closed)).toBe(true);
});
test('device disable closes all connections and updates this device only; clicks retain backend identity', async () => {
  vi.stubGlobal('WebSocket', Socket); const control = bridge(); const navigate = vi.fn();
  renderHook(() => useDesktopNotifications('selected', navigate));
  await waitFor(() => expect(Socket.sockets.length).toBe(2));
  act(() => control.navigate({ sessionId: 'q', backendId: 'vm' }));
  expect(navigate).toHaveBeenCalledWith({ sessionId: 'q', backendId: 'vm' });
  act(() => control.disable());
  expect(Socket.sockets.every(socket => socket.closed)).toBe(true);
  expect(fake.register).toHaveBeenCalledWith(expect.any(String), false, 'vm');
});
test('ordinary browser creates no Electron notification connections', async () => {
  vi.stubGlobal('WebSocket', Socket); renderHook(() => useDesktopNotifications(null, vi.fn()));
  await act(async () => {}); expect(Socket.sockets.length).toBe(0); expect(fake.register).not.toHaveBeenCalled();
});
test('switching the viewed session updates native read state without recreating backend connections', async () => {
  vi.stubGlobal('WebSocket', Socket); const { native } = bridge(); const navigate = vi.fn();
  const hook = renderHook(({ selected }: { selected: string | null }) => useDesktopNotifications(selected, navigate), { initialProps: { selected: 'first' as string | null } });
  await waitFor(() => expect(Socket.sockets.length).toBe(2));
  hook.rerender({ selected: 'second' });
  expect(native.active).toHaveBeenLastCalledWith({ sessionId: null, backendId: 'mac' });
  act(()=>window.dispatchEvent(new CustomEvent('cloudcli:transcript-visible',{detail:{sessionId:'second',backendId:'mac',cursor:42}})));
  await waitFor(()=>expect(native.active).toHaveBeenLastCalledWith({sessionId:'second',backendId:'mac'}));
  expect(fake.notificationState).toHaveBeenCalledWith([{sessionId:'second',backendId:'mac',cursor:42}],true);
  hook.rerender({ selected: null });
  expect(native.active).toHaveBeenLastCalledWith({ sessionId: null, backendId: '' });
  expect(Socket.sockets.length).toBe(2);
});
test('refreshing the same account token preserves native unread state; unmount clears account scope', async () => {
  vi.stubGlobal('WebSocket', Socket); const { native } = bridge(); const navigate = vi.fn();
  const hook = renderHook(({ token }: { token: string }) => {
    fake.auth.token = token; useDesktopNotifications('selected', navigate);
  }, { initialProps: { token: 'fixture-token' } });
  await waitFor(() => expect(Socket.sockets.length).toBe(2));
  hook.rerender({ token: 'fixture-refreshed' });
  await waitFor(() => expect(Socket.sockets.length).toBe(4));
  expect(native.scope.mock.calls.some(call => call[0] === '')).toBe(false);
  hook.unmount(); expect(native.scope).toHaveBeenLastCalledWith('');
  fake.auth.token = 'fixture-token';
});

test('reconciliation clears archived and cross-device-read targets but preserves newer and unknown notifications',async()=>{
 vi.stubGlobal('WebSocket',Socket);const {native}=bridge();
 renderHook(()=>useDesktopNotifications('selected',vi.fn()));
 await waitFor(()=>expect(Socket.sockets.length).toBe(2));
 native.getState.mockResolvedValue({desktopNotifications:{enabled:true,supported:true,unreadCount:4,unreadSessions:[
  {backendId:'mac',sessionId:'archived',receivedAt:10},{backendId:'mac',sessionId:'read',receivedAt:10},
  {backendId:'mac',sessionId:'new',receivedAt:30},{backendId:'mac',sessionId:'unknown',receivedAt:10},
 ]}});
 fake.notificationState.mockResolvedValueOnce({ok:true,json:async()=>({sessions:[
  {backendId:'mac',sessionId:'archived',known:true,retired:true},
  {backendId:'mac',sessionId:'read',known:true,cursor:5,readCursor:5,readAt:20},
  {backendId:'mac',sessionId:'new',known:true,cursor:5,readCursor:5,readAt:20},
  {backendId:'mac',sessionId:'unknown',known:false},
 ]})} as never);
 act(()=>window.dispatchEvent(new Event('focus')));
 await waitFor(()=>expect(native.update).toHaveBeenCalled());
 const update=native.update.mock.calls.at(-1) as unknown as [{readSessions:Array<{sessionId:string}>}];
 expect(update[0].readSessions.map(row=>row.sessionId)).toEqual(['archived','read']);
});

test('archived and hidden side-chat notifications are filtered before reaching native delivery',async()=>{
 vi.stubGlobal('WebSocket',Socket);const {native}=bridge();
 renderHook(()=>useDesktopNotifications('selected',vi.fn()));
 await waitFor(()=>expect(Socket.sockets.length).toBe(2));
 fake.notificationState.mockResolvedValueOnce({ok:true,json:async()=>({sessions:[{known:true,retired:true}]})} as never);
 await act(async()=>{await Socket.sockets[0].onmessage?.({data:JSON.stringify({type:'notification',id:'hidden',payload:{title:'Side chat done',data:{sessionId:'hidden-side'}}})});});
 expect(native.receive).not.toHaveBeenCalled();
});
