import 'fake-indexeddb/auto';
import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { readSessionOutline } from '@/modules/chat/utils/sessionOutlineCache';
import { registerHubResourceBackend } from '@/shared/utils';

vi.mock('@/modules/auth', () => ({ useOptionalAuth: () => ({ user: { id: 9 } }) }));
vi.mock('@/shared/api', () => ({ api: { providers: { sessionMessages: vi.fn() } } }));
test('accepted first-level replies persist even before any server history snapshot exists', async () => {
  const id = 'live-only-session'; registerHubResourceBackend('session', id, 'cache-backend');
  const view = renderHook(() => useSessionStore());
  act(() => view.result.current.appendRealtime(id, { id: 'wire-reply', sessionId: id, kind: 'text', role: 'assistant', content: 'Reply before container snapshot', provider: 'codex', timestamp: '2026-12-12T00:00:00Z' }));
  expect(view.result.current.getSessionSlot(id)?.fetchedAt).toBe(0);
  const key = JSON.stringify(['9', `cache-backend:${id}`]);
  await waitFor(async () => expect((await readSessionOutline(key))?.realtimeMessages[0]?.content).toBe('Reply before container snapshot'), { timeout: 5000 });
  expect((await readSessionOutline(key))?.fetchedAt).toBe(0);
  view.unmount();
});
