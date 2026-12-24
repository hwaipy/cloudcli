import { afterEach, beforeEach, expect, test, vi } from 'vitest';

beforeEach(() => {
  vi.resetModules();
  Object.assign(window, { __CLOUDCLI_HUB__: true });
  localStorage.setItem('auth-token:hub', 'x.' + btoa(JSON.stringify({ hubUserId: 'owner-a' })) + '.x');
});
afterEach(() => { Reflect.deleteProperty(window, '__CLOUDCLI_HUB__'); localStorage.removeItem('auth-token:hub'); vi.unstubAllGlobals(); });
const listing = (online: boolean) => new Response(JSON.stringify({ backends: [{ id: 'mac', name: 'Mac', online: true }, { id: 'vm', name: 'Ubuntu', online }] }));
const sessions = (id: string) => new Response(JSON.stringify({ data: { sessions: [{ sessionId: id }], total: 1 } }));
test('one offline backend never hides the healthy backend archive or stash', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/hub/backends' ? listing(false) : sessions('mac-session')));
  const { api } = await import('@/shared/api');
  for (const read of [api.getArchivedSessions, api.getStashedSessions]) {
    const response = await read();expect(response.status).toBe(200);
    const { data } = await response.json();expect(data.sessions.map((row: { sessionId: string }) => row.sessionId)).toEqual(['mac-session']);
    expect(data.partial).toBe(true);expect(data.unavailableBackends[0]).toMatchObject({ id: 'vm', cached: false });
  }
});
test('already loaded offline rows remain visible, recover without duplicates, and cannot leak into another account', async () => {
  let online = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/hub/backends' ? listing(online) : sessions(new URL(url, location.origin).searchParams.get('hub_backend') === 'vm' ? 'vm-session' : 'mac-session')));
  const { api } = await import('@/shared/api');
  expect((await (await api.getArchivedSessions()).json()).data.sessions).toHaveLength(2);
  online = false;
  let body = await (await api.getArchivedSessions()).json();expect(body.data.sessions).toHaveLength(2);expect(body.data.unavailableBackends[0].cached).toBe(true);
  online = true;body = await (await api.getArchivedSessions()).json();expect(body.data.sessions).toHaveLength(2);expect(body.data.partial).toBe(false);
  online = false;localStorage.setItem('auth-token:hub', 'x.' + btoa(JSON.stringify({ hubUserId: 'owner-b' })) + '.x');
  body = await (await api.getArchivedSessions()).json();expect(body.data.sessions).toHaveLength(1);expect(body.data.unavailableBackends[0].cached).toBe(false);
});
test('all backends unavailable without a cache is an explicit failure, not a successful empty list', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ backends: [{ id: 'vm', name: 'Ubuntu', online: false }] }))));
  const { api } = await import('@/shared/api');expect((await api.getStashedSessions()).status).toBe(503);
});
