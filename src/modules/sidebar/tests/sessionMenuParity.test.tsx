import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, expect, test, vi } from 'vitest';

import { SessionFilingContext } from '@/modules/sidebar/context/SessionFilingContext';
import SidebarSessionItem from '@/modules/sidebar/SidebarSessionItem';
import type { SessionListState } from '@/shared/types';
import { ContextMenuProvider } from '@/shared/ui';

const state = vi.hoisted(() => ({ compact: false }));
vi.mock('@/modules/sidebar/hooks/useCompactSidebar', () => ({ useCompactSidebar: () => state.compact }));
vi.mock('@/shared/hooks/useProviderCapabilities', () => ({ useSessionForkingProviders: () => new Set(['codex']) }));
vi.mock('@/modules/auth', () => ({ useOptionalAuth: () => null }));

afterEach(() => { cleanup(); state.compact = false; vi.restoreAllMocks(); vi.clearAllMocks(); });

function renderSession(filing: SessionListState = 'project', running = false, editing = false) {
  const rename = vi.fn(), fork = vi.fn(), remove = vi.fn(), select = vi.fn(), move = vi.fn(async () => {});
  const save = vi.fn(), cancel = vi.fn(), change = vi.fn();
  const view = render(<ContextMenuProvider><SessionFilingContext.Provider value={{ state: filing, move }}>
    <SidebarSessionItem project={{ projectId: 'project', displayName: 'Project', path: '/fixture', fullPath: '/fixture' }}
      session={{ id: 'fixture', summary: 'Fixture session', __provider: 'codex' }} selectedSession={null}
      isProcessing={running} hasBackgroundWork={false} currentTime={new Date('2026-11-21T00:00:00Z')}
      isEditing={editing} renameDraft={editing ? "Fixture session" : ""} onRenameDraftChange={change} onStartEditingSession={rename}
      onCancelEditingSession={cancel} onSaveEditingSession={save} onProjectSelect={() => {}}
      onSessionSelect={select} onDeleteSession={remove} onForkSession={fork} isSelecting={false} isChecked={false}
      onToggleSessionSelected={() => {}} t={((key: string) => key) as TFunction} />
  </SessionFilingContext.Provider></ContextMenuProvider>);
  return { view, rename, fork, remove, select, move, save, cancel, change };
}

const snapshot = () => screen.getAllByRole('menuitem').map(item => ({ label: item.textContent, disabled: item.hasAttribute('disabled') }));

for (const filing of ['project', 'stashed', 'archived'] as const) {
  for (const running of [false, true]) {
    test(`${filing} ${running ? 'running' : 'idle'} session has identical context and overflow actions`, async () => {
      renderSession(filing, running);
      // Click the actual anchor so generic link actions would be observable if accidentally merged.
      fireEvent.contextMenu(screen.getByText('Fixture session'), { clientX: 80, clientY: 80 });
      const contextual = snapshot();
      expect(contextual.at(-1)?.label).toBe('删除');
      expect(contextual.map(item => item.label)).toContain('在浏览器打开');
      expect(contextual.map(item => item.label)).toContain('重命名');
      expect(contextual.some(item => /复制|打开会话|重命名会话|归档或删除/.test(item.label ?? ''))).toBe(false);
      expect(contextual.map(item => item.label)).not.toContain('在新标签页打开链接');
      expect(contextual.find(item => item.label === '分叉会话')?.disabled).toBe(running);
      expect(contextual.find(item => item.label === '删除')?.disabled).toBe(running);
      fireEvent.keyDown(window, { key: 'Escape' });
      fireEvent.click(screen.getByRole('button', { name: 'Session options for Fixture session' }));
      await waitFor(() => expect(snapshot()).toEqual(contextual));
      expect(contextual.filter(item => ['激活会话', '挂起会话', '归档会话'].includes(item.label ?? ''))).toHaveLength(2);
    });
  }
}

test('mobile bottom-sheet actions match right-click items and use the same rename callback', async () => {
  state.compact = true;
  const { rename } = renderSession();
  fireEvent.contextMenu(screen.getByText('Fixture session'));
  const contextual = snapshot();
  fireEvent.keyDown(window, { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: 'Session options for Fixture session' }));
  const group = await screen.findByRole('group', { name: '会话操作' });
  expect(within(group).getAllByRole('button').map(item => ({ label: item.textContent, disabled: item.hasAttribute('disabled') }))).toEqual(contextual);
  fireEvent.click(within(group).getByText('重命名'));
  expect(rename).toHaveBeenCalledWith('project', 'fixture', 'Fixture session');
});

test('browser action opens the selected session externally from either menu surface', async () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  renderSession();
  fireEvent.contextMenu(screen.getByText('Fixture session'));
  fireEvent.click(screen.getByRole('menuitem', { name: '在浏览器打开' }));
  expect(open).toHaveBeenCalledWith(expect.stringContaining('/session/fixture'), '_blank', 'noopener,noreferrer');
  fireEvent.click(screen.getByRole('button', { name: 'Session options for Fixture session' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '在浏览器打开' }));
  expect(open).toHaveBeenCalledTimes(2);
  expect(open.mock.calls[0]).toEqual(open.mock.calls[1]);
});

test('delete still invokes the existing confirmation flow for the selected session', () => {
  const { remove } = renderSession();
  fireEvent.contextMenu(screen.getByText('Fixture session'));
  fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
  expect(remove).toHaveBeenCalledWith('fixture', 'Fixture session');
});

for (const compact of [false, true]) {
  test(`${compact ? 'mobile' : 'desktop'} rename replaces the original title instead of duplicating it`, async () => {
    state.compact = compact;
    const { save, change, select } = renderSession('project', false, true);
    const input = screen.getByRole('textbox', { name: '重命名' });
    expect(screen.queryByText('Fixture session')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Session options for Fixture session' })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(input));
    fireEvent.click(input);
    expect(select).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: 'New title' } });
    expect(change).toHaveBeenCalledWith('New title');
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(save).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.blur(input);
    expect(save).toHaveBeenCalledTimes(1);
  });
}

test('Escape cancels an inline rename without saving on blur', () => {
  const { save, cancel } = renderSession('project', false, true);
  const input = screen.getByRole('textbox', { name: '重命名' });
  fireEvent.keyDown(input, { key: 'Escape' });
  fireEvent.blur(input);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(save).not.toHaveBeenCalled();
});
