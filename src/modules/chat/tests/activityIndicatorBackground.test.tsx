import assert from 'node:assert/strict';

import { act, render, screen } from '@testing-library/react';
import { test, vi } from 'vitest';

import '@/modules/i18n';
import ActivityIndicator from '@/modules/chat/transcript/ActivityIndicator';
import type { BackgroundTaskSummary, SessionActivity } from '@/shared/types';

/**
 * The work row used to vanish at the turn's `complete` even
 * when the CLI stayed open for the agents, workflows or commands the turn
 * launched. A background-only entry now keeps it up, named for the work and
 * in the purple of the workflow and agent cards. The composer owns the only
 * Stop button when a response is in flight.
 */

const task = (overrides: Partial<BackgroundTaskSummary> = {}): BackgroundTaskSummary => ({
  taskId: 'wxkj4kcvd',
  toolUseId: 'toolu_workflow_1',
  taskType: 'local_workflow',
  description: 'Audit the frontend',
  workflowName: 'frontend-architecture-audit',
  startedAt: Date.now() - 65_000,
  ...overrides,
});

const backgroundActivity = (tasks: BackgroundTaskSummary[]): SessionActivity => ({
  statusText: null,
  canInterrupt: false,
  startedAt: Math.min(...tasks.map((entry) => entry.startedAt)),
  background: true,
  tasks,
});

test('a background-only session names its workflow, counts from its start and offers no Stop', () => {
  const { container } = render(<ActivityIndicator activity={backgroundActivity([task()])} />);

  assert.match(container.textContent ?? '', /Background work…/);
  assert.match(container.textContent ?? '', /Workflow frontend-architecture-audit/);
  assert.match(container.textContent ?? '', /1min 05s/, 'elapsed since the task started, not since the pill mounted');
  assert.equal(screen.queryByRole('button', { name: 'Stop' }), null);
  assert.ok(container.querySelector('.bg-purple-500'), 'the dot is the cards\' purple, not the primary colour');
});

test('an agent and a command are named by what they were asked to do; several tasks by their count', () => {
  const agent = render(
    <ActivityIndicator activity={backgroundActivity([task({ taskType: 'local_agent', description: 'Survey the repo', workflowName: undefined })])} />,
  );
  assert.match(agent.container.textContent ?? '', /Agent Survey the repo/);
  agent.unmount();

  const command = render(
    <ActivityIndicator activity={backgroundActivity([task({ taskType: 'local_bash', description: 'npm test', workflowName: undefined })])} />,
  );
  assert.match(command.container.textContent ?? '', /Command npm test/);
  command.unmount();

  const several = render(
    <ActivityIndicator activity={backgroundActivity([task(), task({ taskId: 'b5xsbzu5k', toolUseId: 'toolu_bash_1', taskType: 'local_bash' })])} />,
  );
  assert.match(several.container.textContent ?? '', /2 tasks/);
  several.unmount();

  // A workflow agent's own backgrounded command is listed (it can be stopped)
  // but it is the agent's business, not a second task of the session's.
  const nested = render(
    <ActivityIndicator activity={backgroundActivity([task(), task({ taskId: 'b5xsbzu5k', toolUseId: 'toolu_bash_1', taskType: 'local_bash', nested: true })])} />,
  );
  assert.match(nested.container.textContent ?? '', /Workflow frontend-architecture-audit/);
  assert.doesNotMatch(nested.container.textContent ?? '', /2 tasks/);
});

test('a response in flight shows the primary dot without a second Stop button', () => {
  const { container } = render(
    <ActivityIndicator activity={{ statusText: 'Thinking', canInterrupt: true, startedAt: Date.now() }} />,
  );

  assert.equal(screen.queryByRole('button', { name: 'Stop' }), null);
  assert.ok(container.querySelector('.bg-primary'));
  assert.equal(container.querySelector('.bg-purple-500'), null);
});


test('running timer switches to hours at the one-hour boundary', () => {
  vi.useFakeTimers();
  const view = render(<ActivityIndicator activity={{ statusText: 'Thinking', canInterrupt: true, startedAt: Date.now() - 3599_000 }} />);
  try {
    assert.match(view.container.textContent ?? '', /59min 59s/);
    act(() => { vi.advanceTimersByTime(1000); });
    assert.match(view.container.textContent ?? '', /1h 00min 00s/);
  } finally { view.unmount(); vi.useRealTimers(); }
});

test('a confirmed active Goal uses the dedicated control card instead of a duplicate processing row', async () => {
  const {updateObservedGoalStatus}=await import('@/modules/chat/hooks/useObservedGoalStatus');
  const {getHubStorageKey}=await import('@/shared/utils');
  updateObservedGoalStatus(`${getHubStorageKey('goal-status')}:goal-inline-fixture`,'active');
  const view=render(<ActivityIndicator sessionId="goal-inline-fixture" activity={{startedAt:Date.now(),statusText:null,canInterrupt:true}}/>);
  assert.equal(view.container.textContent, '');
  view.unmount();
});
