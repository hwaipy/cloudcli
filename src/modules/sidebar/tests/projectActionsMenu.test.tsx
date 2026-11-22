import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import { SessionFilingContext } from '@/modules/sidebar/context/SessionFilingContext';
import * as sharedUtils from '@/shared/utils';
import { ContextMenuProvider } from '@/shared/ui';
import type { MCPServerStatus, Project, ProjectSession, SessionListState, SidebarProjectListProps } from '@/shared/types';

let isCompactLayout = false;

vi.mock('@/modules/sidebar/hooks/useCompactSidebar', () => ({
  useCompactSidebar: () => isCompactLayout,
}));

const { default: SidebarProjectItem } = await import('@/modules/sidebar/SidebarProjectItem');

const project = {
  projectId: 'project-1',
  name: 'project-1',
  displayName: 'project one',
  fullPath: '/tmp/project-1',
  __hubBackendName: 'Test Ubuntu',
  sessions: [],
} as unknown as Project;

const t = ((key: string) => key) as SidebarProjectListProps['t'];
const noop = () => {};

function renderProject(compact: boolean, withOpenSession = false, state: SessionListState = 'project', expanded = false) {
  isCompactLayout = compact;
  const onToggleProject = vi.fn();
  const onProjectSelect = vi.fn();
  const onNewSession = vi.fn();
  const onStartEditingProject = vi.fn();
  const onDeleteProject = vi.fn();
  const onToggleStarProject = vi.fn();

  render(
    <ContextMenuProvider><SessionFilingContext.Provider value={{ state, move: async () => {}, moveProject: async () => {} }}><SidebarProjectItem
      project={project}
      selectedProject={withOpenSession ? { ...project, projectId: 'other-project' } : null}
      selectedSession={withOpenSession ? ({ id: 'open-session' } as ProjectSession) : null}
      isExpanded={expanded}
      isDeleting={false}
      isStarred={false}
      isEditing={false}
      renameDraft=""
      sessions={[]}
      initialSessionsLoaded={false}
      isLoadingMoreSessions={false}
      currentTime={new Date()}
      sessionRenameId={null}
      sessionRenameDraft=""
      tasksEnabled={false}
      mcpServerStatus={{} as MCPServerStatus}
      onRenameDraftChange={noop}
      onToggleProject={onToggleProject}
      onProjectSelect={onProjectSelect}
      onToggleStarProject={onToggleStarProject}
      onStartEditingProject={onStartEditingProject}
      onCancelEditingProject={noop}
      onSaveProjectName={noop}
      onDeleteProject={onDeleteProject}
      onSessionSelect={noop}
      onDeleteSession={noop}
      onLoadMoreSessions={noop}
      activeSessions={new Set()}
      backgroundSessionIds={new Set()}
      onNewSession={onNewSession}
      onStartEditingSession={noop}
      onCancelEditingSession={noop}
      onSaveEditingSession={noop}
      selectedSessionIds={null}
      onSetSessionSelection={noop}
      onToggleSessionSelected={noop}
      onCancelSessionSelection={noop}
      onDeleteSelectedSessions={noop}
      t={t}
    /></SessionFilingContext.Provider></ContextMenuProvider>,
  );

  return { onToggleProject, onProjectSelect, onNewSession, onStartEditingProject, onDeleteProject, onToggleStarProject };
}

afterEach(() => {
  isCompactLayout = false;
  vi.restoreAllMocks();
});

test('desktop project card expands without changing the open session project', () => {
  const callbacks = renderProject(false, true);
  const card = screen.getByText('project one').closest('[role="button"]');
  assert.ok(card);

  fireEvent.click(card);
  fireEvent.keyDown(card, { key: 'Enter' });

  assert.deepEqual(callbacks.onToggleProject.mock.calls, [['project-1'], ['project-1']]);
  assert.equal(callbacks.onProjectSelect.mock.calls.length, 0);
});

for (const compact of [false, true]) {
  test(`${compact ? 'compact' : 'desktop'} project menu runs its actions without toggling the card`, () => {
    const callbacks = renderProject(compact);
    const trigger = screen.getByRole('button', { name: 'project one: projects.actions' });

    const action = (name: string) => compact
      ? within(screen.getByRole('dialog', { name: 'projects.actions' })).getByRole('button', { name })
      : screen.getByRole('menuitem', { name });

    assert.equal(trigger.getAttribute('aria-haspopup'), compact ? 'dialog' : 'menu');
    fireEvent.click(trigger);
    assert.equal(callbacks.onToggleProject.mock.calls.length, 0);
    fireEvent.click(action('sessions.newSession'));
    assert.deepEqual(callbacks.onNewSession.mock.calls[0], [project]);

    fireEvent.click(trigger);
    fireEvent.click(action('projects.edit'));
    assert.deepEqual(callbacks.onStartEditingProject.mock.calls[0], [project]);

    fireEvent.click(trigger);
    fireEvent.click(action('projects.delete'));
    assert.deepEqual(callbacks.onDeleteProject.mock.calls[0], [project]);
    assert.equal(callbacks.onToggleProject.mock.calls.length, 0);
  });
}

for (const compact of [false, true]) {
  test(`${compact ? 'compact' : 'desktop'} project right-click reuses project actions without changing the current session`, () => {
    const callbacks = renderProject(compact, true);
    fireEvent.contextMenu(screen.getByText('project one'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'sessions.newSession' }));
    assert.deepEqual(callbacks.onNewSession.mock.calls, [[project]]);
    assert.equal(callbacks.onToggleProject.mock.calls.length, 0);
    assert.equal(callbacks.onProjectSelect.mock.calls.length, 0);
  });
}

for (const compact of [false, true]) {
  for (const context of [false, true]) {
    test(`${compact ? 'mobile' : 'desktop'} ${context ? 'context' : 'overflow'} menu shows the backend path and copies it`, async () => {
      const copy = vi.spyOn(sharedUtils, 'copyTextToClipboard').mockResolvedValue(true);
      const callbacks = renderProject(compact);
      assert.ok(screen.getByText('project one').closest('[title="/tmp/project-1"]'));
      if (context) fireEvent.contextMenu(screen.getByText('project one'));
      else fireEvent.click(screen.getByRole('button', { name: 'project one: projects.actions' }));
      fireEvent.click(screen.getByRole(compact && !context ? 'button' : 'menuitem', { name: '项目信息' }));
      const dialog = screen.getByRole('dialog', { name: '项目信息' });
      assert.ok(within(dialog).getByText('Test Ubuntu'));
      assert.equal((within(dialog).getByRole('textbox', { name: '后端上的完整路径' }) as HTMLTextAreaElement).value, '/tmp/project-1');
      fireEvent.click(within(dialog).getByRole('button', { name: '复制路径' }));
      await waitFor(() => assert.equal(copy.mock.calls.length, 1));
      assert.deepEqual(copy.mock.calls[0], ['/tmp/project-1']);
      await screen.findByRole('button', { name: '已复制' });
      fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
      assert.equal(screen.queryByRole('dialog'), null);
      assert.equal(callbacks.onToggleProject.mock.calls.length, 0);
      assert.equal(callbacks.onProjectSelect.mock.calls.length, 0);
    });
  }
}

for (const compact of [false, true]) {
  for (const state of ['project', 'stashed', 'archived'] as const) {
    for (const expanded of [false, true]) {
      test(`${compact ? 'mobile' : 'desktop'} ${state} ${expanded ? 'expanded' : 'collapsed'} project menus have identical items, order and availability`, () => {
        renderProject(compact, false, state, expanded);
        fireEvent.contextMenu(screen.getByText('project one'));
        const snapshot = (items: HTMLElement[]) => items.map(item => ({ label: item.textContent, disabled: item.hasAttribute('disabled') }));
        const contextual = snapshot(screen.getAllByRole('menuitem'));
        assert.equal(contextual.at(-1)?.label, 'projects.delete');
        assert.ok(contextual.every(item => !['展开项目', '收起项目', 'tooltips.addToFavorites', 'tooltips.removeFromFavorites', '查看项目路径'].includes(item.label ?? '')));
        const infoIndex = contextual.findIndex(item => item.label === '项目信息');
        assert.ok(infoIndex > contextual.findIndex(item => item.label === 'projects.edit'));
        const stashIndex = contextual.findIndex(item => item.label === '移至 Stashed');
        if (stashIndex >= 0) assert.ok(infoIndex < stashIndex);
        fireEvent.keyDown(window, { key: 'Escape' });
        fireEvent.click(screen.getByRole('button', { name: 'project one: projects.actions' }));
        const overflow = compact
          ? within(screen.getByRole('group', { name: 'projects.actions' })).getAllByRole('button')
          : screen.getAllByRole('menuitem');
        assert.deepEqual(snapshot(overflow), contextual);
      });
    }
  }
}
