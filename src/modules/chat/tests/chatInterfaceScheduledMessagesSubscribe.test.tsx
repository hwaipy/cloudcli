import assert from 'node:assert/strict';

import { fireEvent, render, waitFor } from '@testing-library/react';
import { test, vi } from 'vitest';

import '@/modules/i18n';
import type { Project, ProjectSession, ServerEvent } from '@/shared/types';
import { api } from '@/shared/api';

/**
 * The scheduled-message banner follows the server's `scheduled_messages_changed`
 * frames only because ChatInterface hands the websocket context's `subscribe`
 * to useScheduledMessages (#1546). The hook takes it as an optional second
 * argument, so a call that drops it still type-checks and the hook's own tests
 * still pass, while the banner silently goes back to stale-until-reload. This
 * renders ChatInterface with everything else stubbed to catch exactly that.
 */

const harness = vi.hoisted(() => ({
  sessionId: 'session-a',
  addQuotedText: vi.fn(),
  // The websocket context's own function; ChatInterface must pass this one on, not a stand-in.
  subscribe: (_listener: (event: ServerEvent) => void) => () => {},
  useScheduledMessages: vi.fn((_sessionId: string | null, _subscribe?: unknown) => ({
    scheduledMessages: [],
    schedule: async () => null,
    cancel: async () => false,
  })),
}));

vi.mock('@/modules/chat/composer/useScheduledMessages', () => ({
  useScheduledMessages: harness.useScheduledMessages,
}));
vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribe: harness.subscribe }),
}));
vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useProcessingSessions: () => new Map(),
  useSessionProtectionActions: () => ({
    markSessionProcessing: () => {},
    markSessionIdle: () => {},
    markSessionBackground: () => {},
    getSessionActivity: () => null,
  }),
}));
vi.mock('@/modules/task-master', () => ({
  useTasksSettings: () => ({ tasksEnabled: false, isTaskMasterInstalled: false }),
}));
vi.mock('@/modules/command-palette', () => ({ usePaletteOpsRegister: () => {} }));
vi.mock('@/modules/chat/hooks/useChatProviderState', () => ({
  useChatProviderState: () => ({ provider: 'claude', pendingPermissionRequests: [], currentProviderModelOptions: [] }),
}));
vi.mock('@/modules/chat/hooks/useChatSessionState', () => ({
  useChatSessionState: () => ({
    chatMessages: [],
    visibleMessages: [],
    currentSessionId: harness.sessionId,
    setCurrentSessionId: () => {},
    requestLatestMessages: async () => {},
  }),
}));
vi.mock('@/modules/chat/hooks/useChatRealtimeHandlers', () => ({ useChatRealtimeHandlers: () => {} }));
vi.mock('@/modules/chat/hooks/useChatComposerState', () => ({
  useChatComposerState: () => ({ input: '', setInput: () => {}, addQuotedText: harness.addQuotedText, textareaRef: { current: null }, queuedDrafts: [], pendingOutgoingMessages: [], pendingOutgoingQueuedDrafts: [] }),
}));
vi.mock('@/modules/chat/hooks/useSessionStore', () => ({ useSessionStore: () => ({getSessionSlot:()=>null}) }));
vi.mock('@/modules/chat/transcript/ChatMessagesPane', () => ({ default: ({ onSideChatSelection }: { onSideChatSelection?: (text: string) => void }) => onSideChatSelection ? <button onClick={() => onSideChatSelection('selected context')}>start side</button> : null }));
vi.mock('@/modules/chat/composer/ChatComposer', () => ({ default: ({ compact }: { compact?: boolean }) => <textarea aria-label={compact ? 'side question' : 'message'} /> }));
vi.mock('@/modules/chat/modals/CommandResultModal', () => ({ default: () => null }));

const { default: ChatInterface } = await import('@/modules/chat/ChatInterface');

const project: Project = { projectId: 'p1', displayName: 'repo', fullPath: '/work/repo', path: '/work/repo' };
const session: ProjectSession = { id: harness.sessionId, provider: 'claude' };

test('archived history has no composer; active history restores the composer after metadata loads', async () => {
  const request = vi.spyOn(api, 'sessionDetails').mockResolvedValue(new Response(JSON.stringify({
    data: { sessionId: harness.sessionId, isArchived: true },
  })));
  const view = render(<ChatInterface isActive selectedProject={project} selectedSession={session} ws={null} sendMessage={() => {}} />);
  await waitFor(() => assert.match(view.getByRole('status').textContent ?? '', /已归档/));
  assert.equal(view.queryByRole('textbox'), null);
  view.unmount();
  request.mockResolvedValue(new Response(JSON.stringify({ data: { sessionId: harness.sessionId, isArchived: false } })));
  const active = render(<ChatInterface isActive selectedProject={project} selectedSession={session} ws={null} sendMessage={() => {}} />);
  await waitFor(() => assert.ok(active.getByRole('textbox')));
});

test('ChatInterface gives useScheduledMessages the websocket subscribe, so the banner stays live', () => {
  render(
    <ChatInterface
      isActive
      selectedProject={project}
      selectedSession={session}
      ws={null}
      sendMessage={() => {}}
    />,
  );

  const calls = harness.useScheduledMessages.mock.calls;
  assert.ok(calls.length > 0, 'ChatInterface no longer reads the scheduled list through useScheduledMessages');
  for (const [sessionId, subscribe] of calls) {
    assert.equal(sessionId, harness.sessionId);
    assert.equal(
      subscribe,
      harness.subscribe,
      'useScheduledMessages must get the websocket context\'s subscribe, or scheduled_messages_changed is never heard',
    );
  }
});


test('selecting side chat opens a separate compact composer and attaches the selection only there', async () => {
  harness.addQuotedText.mockClear();
  vi.spyOn(api, 'sideChat').mockImplementation(async () => new Response(JSON.stringify({ data: null })));
  vi.spyOn(api, 'renameSession').mockResolvedValue(new Response('{}'));
  vi.spyOn(api, 'sessionDetails').mockImplementation(async id => new Response(JSON.stringify({ data: { sessionId: id, isArchived: false } })));
  const create = vi.spyOn(api.providers, 'createSession').mockResolvedValue(new Response(JSON.stringify({ data: { sessionId: 'side-integration' } })));
  const view = render(<ChatInterface isActive selectedProject={project} selectedSession={session} ws={null} sendMessage={() => {}} />);
  await waitFor(() => assert.ok(view.getByLabelText('message')));
  fireEvent.click(view.getByRole('button', { name: 'start side' }));
  await waitFor(() => assert.ok(view.getByLabelText('side question')));
  assert.equal(create.mock.calls[0][0].permissionMode, 'plan');
  assert.equal(harness.addQuotedText.mock.calls.length, 1);
  assert.equal(harness.addQuotedText.mock.calls[0][0], 'selected context');
  assert.ok(view.getByLabelText('message'));
});
