import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import type { TFunction } from 'i18next';
import type { ReactNode } from 'react';
import { test, vi } from 'vitest';

import { useSidebarController } from '@/modules/sidebar/hooks/useSidebarController';
import { api } from '@/shared/api';
import { WebSocketContext } from '@/shared/context/WebSocketContext';
import type { ServerEvent } from '@/shared/types';

test('automatic activation removes a Stashed row on the filing event without waiting for polling', async () => {
  const emptyProjects = () => Promise.resolve(new Response(JSON.stringify({ data: { projects: [] } })));
  const emptySessions = () => Promise.resolve(new Response(JSON.stringify({ data: { sessions: [] } })));
  vi.spyOn(api, 'archivedProjects').mockImplementation(emptyProjects);
  vi.spyOn(api, 'stashedProjects').mockImplementation(emptyProjects);
  vi.spyOn(api, 'getArchivedSessions').mockImplementation(emptySessions);
  let stashed = [{ sessionId: 'one', provider: 'codex', projectId: 'folder', projectDisplayName: 'repo' }];
  const request = vi.spyOn(api, 'getStashedSessions').mockImplementation(async () => new Response(JSON.stringify({ data: { sessions: stashed } })));
  let listener: (event: ServerEvent) => void = () => {};
  const subscribe = (callback: typeof listener) => { listener = callback; return () => {}; };
  const view = renderHook(() => useSidebarController({
    projects: [], selectedProject: null, selectedSession: null, activeSessions: new Set(), backgroundSessionIds: new Set(),
    isLoading: false, isMobile: false, t: ((key: string) => key) as TFunction,
    onRefresh: vi.fn(), onProjectSelect: vi.fn(), onSessionSelect: vi.fn(), setCurrentProject: vi.fn(),
    setSidebarVisible: vi.fn(), sidebarVisible: true,
  }), { wrapper: ({ children }: { children: ReactNode }) => <WebSocketContext.Provider value={{ subscribe } as never}>{children}</WebSocketContext.Provider> });
  act(() => view.result.current.setSearchMode('stashed'));
  await waitFor(() => assert.equal(view.result.current.stashedSessions.length, 1));
  const before = request.mock.calls.length;
  stashed = [];
  act(() => listener({ kind: 'session_list_state_changed', sessionId: 'one', state: 'project' } as ServerEvent));
  await waitFor(() => assert.equal(view.result.current.stashedSessions.length, 0));
  assert.ok(request.mock.calls.length > before);
});

test('an archive endpoint failure cannot block healthy Stashed content and exposes an error', async () => {
  vi.spyOn(api, 'archivedProjects').mockResolvedValue(new Response(JSON.stringify({ data: { projects: [] } })));
  vi.spyOn(api, 'getArchivedSessions').mockImplementation(async () => new Response('{}', { status: 503 }));
  vi.spyOn(api, 'stashedProjects').mockResolvedValue(new Response(JSON.stringify({ data: { projects: [] } })));
  vi.spyOn(api, 'getStashedSessions').mockImplementation(async () => new Response(JSON.stringify({ data: { sessions: [{ sessionId: 'survives', provider: 'codex' }], unavailableBackends: [{ name: 'Ubuntu', cached: false }] } })));
  const view = renderHook(() => useSidebarController({
    projects: [], selectedProject: null, selectedSession: null, activeSessions: new Set(), backgroundSessionIds: new Set(),
    isLoading: false, isMobile: false, t: ((key: string) => key) as TFunction,
    onRefresh: vi.fn(), onProjectSelect: vi.fn(), onSessionSelect: vi.fn(), setCurrentProject: vi.fn(),
    setSidebarVisible: vi.fn(), sidebarVisible: true,
  }));
  act(() => view.result.current.setSearchMode('stashed'));
  await waitFor(() => assert.equal(view.result.current.stashedSessions[0]?.sessionId, 'survives'));
  await waitFor(() => assert.match(view.result.current.collectionWarning, /Ubuntu/));
  assert.match(view.result.current.collectionWarning, /归档会话加载失败/);
  view.unmount();
});
