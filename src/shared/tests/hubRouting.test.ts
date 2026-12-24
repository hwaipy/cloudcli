import { expect, test, vi } from 'vitest';

import { getHubRequestBackend, getHubStorageKey, registerHubResourceBackend, withHubBackendUrl } from '@/shared/utils';

test('folder browsing and project creation send the root Hub login to the selected backend', async () => {
  const { api } = await import('@/shared/api');
  const hubWindow = window as Window & { __CLOUDCLI_HUB__?: boolean };
  hubWindow.__CLOUDCLI_HUB__ = true;
  localStorage.setItem('auth-token:hub', 'header.claims.signature');
  const fetchMock = vi.fn(async (_url: string, _options: RequestInit) => new Response('{}'));
  vi.stubGlobal('fetch', fetchMock);
  try {
    await api.browseFilesystem('~', 'trial-2');
    await api.createFolder('/workspace/test', 'trial-2');
    await api.createProject({ path: '/workspace/test' }, 'trial-2');
    expect(fetchMock.mock.calls).toHaveLength(3);
    for (const [url, options] of fetchMock.mock.calls) {
      expect(url).toContain('hub_backend=trial-2');
      expect(options.headers).toMatchObject({
        Authorization: 'Bearer header.claims.signature',
        'X-CloudCLI-Backend': 'trial-2',
      });
    }
  } finally {
    localStorage.removeItem('auth-token:hub');
    delete hubWindow.__CLOUDCLI_HUB__;
    vi.unstubAllGlobals();
  }
});

test('Hub caches belong to one account and page selectors cannot select a workspace backend', () => {
  const hubWindow = window as Window & { __CLOUDCLI_BACKEND_ID__?: string };
  hubWindow.__CLOUDCLI_BACKEND_ID__ = 'office';
  try {
    localStorage.setItem('auth-token:hub', 'x.' + btoa(JSON.stringify({ hubUserId: 'original' })) + '.x');
    const cache = getHubStorageKey('chat-drafts');
    expect(cache).toBe('chat-drafts:hub:original');
    window.history.replaceState({}, '', '/cloudcli/?hub_backend=lab');
    expect(getHubStorageKey('chat-drafts', 'lab')).toBe(cache);
    expect(withHubBackendUrl('/api/stream?token=abc')).toBe('/api/stream?token=abc');
    expect(withHubBackendUrl('/api/stream?token=abc', 'lab')).toBe('/api/stream?token=abc&hub_backend=lab');
    localStorage.setItem('auth-token:hub', 'x.' + btoa(JSON.stringify({ hubUserId: 'another' })) + '.x');
    expect(getHubStorageKey('chat-drafts')).not.toBe(cache);
  } finally {
    localStorage.removeItem('auth-token:hub');
    delete hubWindow.__CLOUDCLI_BACKEND_ID__;
    window.history.replaceState({}, '', '/');
  }
});

test('Hub project and session requests route to their owning backend', () => {
  const hubWindow = window as Window & { __CLOUDCLI_BACKEND_ID__?: string };
  hubWindow.__CLOUDCLI_BACKEND_ID__ = 'office';
  registerHubResourceBackend('project', 'project-lab-1', 'lab');
  registerHubResourceBackend('session', 'session-lab-1', 'lab');
  try {
    expect(getHubRequestBackend('/api/projects/project-lab-1/rename')).toBe('lab');
    expect(getHubRequestBackend('/api/git/status?project=project-lab-1')).toBe('lab');
    expect(getHubRequestBackend('/api/providers/sessions/session-lab-1/messages')).toBe('lab');
    expect(getHubRequestBackend('/api/tasks/start', JSON.stringify({ project: 'project-lab-1' }))).toBe('lab');
    expect(getHubRequestBackend('/api/user/drafts', JSON.stringify({ scope: 'project:project-lab-1' }))).toBe('lab');
    expect(getHubRequestBackend('/api/user/drafts/queued-message', JSON.stringify({ scope: 'session-lab-1' }))).toBe('lab');
    expect(withHubBackendUrl('/api/projects/project-lab-1', getHubRequestBackend('/api/projects/project-lab-1')!)).toBe('/api/projects/project-lab-1?hub_backend=lab');
    expect(getHubStorageKey('chat-drafts', 'lab')).toContain('chat-drafts:hub:');
  } finally {
    delete hubWindow.__CLOUDCLI_BACKEND_ID__;
  }
});


test('new sessions use the project backend and register it before the first chat frame', async () => {
  const { api } = await import('@/shared/api');
  const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ data: { sessionId: 'new-lab-session' } }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  try {
    const response = await api.providers.createSession({ provider: 'codex', projectPath: '/same/path' }, 'lab');
    expect(response.ok).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toContain('hub_backend=lab');
    expect(getHubRequestBackend('/ws', JSON.stringify({ sessionId: 'new-lab-session' }))).toBe('lab');
  } finally {
    vi.unstubAllGlobals();
  }
});

test('provider auth and subscription usage explicitly route to each requested backend', async () => {
  const { api } = await import('@/shared/api');
  const hubWindow = window as Window & { __CLOUDCLI_BACKEND_ID__?: string };
  hubWindow.__CLOUDCLI_BACKEND_ID__ = 'office';
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true, data: {} })));
  vi.stubGlobal('fetch', fetchMock);
  try {
    await api.providers.authStatus('claude','ubuntu');
    await api.providers.claudePlanUsage('ubuntu');
    await api.providers.codexPlanUsage('office');
    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
    for (const [index, backend] of ['ubuntu','ubuntu','office'].entries()) {
      expect(calls[index][0]).toContain(`hub_backend=${backend}`);
      expect((calls[index][1].headers as Record<string,string>)['X-CloudCLI-Backend']).toBe(backend);
    }
  } finally { delete hubWindow.__CLOUDCLI_BACKEND_ID__; vi.unstubAllGlobals(); }
});

test('immutable backend clients keep interleaved provider reads and writes on their selected hosts', async () => {
  const { createBackendApi } = await import('@/shared/api');
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true, data: {} })));
  vi.stubGlobal('fetch', fetchMock);
  try {
    const office = createBackendApi('office'); const ubuntu = createBackendApi('ubuntu');
    await Promise.all([office.providers.cliStatus('claude'), ubuntu.providers.mcpServers('codex', { scope: 'user' }), office.providers.saveSkills('claude', {}), ubuntu.providers.saveMcpServer('codex', {})]);
    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls.map(([,options]) => (options.headers as Record<string,string>)['X-CloudCLI-Backend'])).toEqual(['office','ubuntu','office','ubuntu']);
    expect(calls[2][1].method).toBe('POST'); expect(calls[3][1].method).toBe('POST');
  } finally { vi.unstubAllGlobals(); }
});

test('Context and slash commands resolve the nested session owner before the nested project owner', () => {
  registerHubResourceBackend('session', 'command-session-ubuntu', 'ubuntu-vm');
  registerHubResourceBackend('project', 'command-project-office', 'office');
  expect(getHubRequestBackend('/api/commands/execute', JSON.stringify({commandName:'/cost',context:{sessionId:'command-session-ubuntu',projectId:'command-project-office'}}))).toBe('ubuntu-vm');
  expect(getHubRequestBackend('/api/commands/execute', JSON.stringify({commandName:'/cost',context:{projectId:'command-project-office'}}))).toBe('office');
});
