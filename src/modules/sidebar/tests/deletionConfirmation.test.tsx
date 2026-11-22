import { fireEvent, render, screen } from '@testing-library/react';
import i18n from 'i18next';
import { expect, test, vi } from 'vitest';

import '@/modules/i18n';
import SidebarModals from '@/modules/sidebar/SidebarModals';
import type { PendingSidebarDeletion } from '@/shared/types';

vi.mock('@/modules/settings', () => ({ Settings: () => null }));
vi.mock('@/modules/version-upgrade', () => ({ VersionUpgradeModal: () => null }));
vi.mock('@/modules/project-creation-wizard', () => ({ ProjectCreationWizard: () => null }));

function show(pendingDeletion: PendingSidebarDeletion) {
  const project = vi.fn(), session = vi.fn(), sessions = vi.fn(), cancel = vi.fn();
  render(<SidebarModals projects={[]} showSettings={false} settingsInitialTab="account" onCloseSettings={() => {}}
    showNewProject={false} onCloseNewProject={() => {}} onProjectCreated={() => {}} pendingDeletion={pendingDeletion}
    onCancelDeletion={cancel} onConfirmDeleteProject={project} onConfirmDeleteSession={session} onConfirmDeleteSessions={sessions}
    showVersionModal={false} onCloseVersionModal={() => {}} releaseInfo={null} currentVersion="test" latestVersion={null}
    installMode="git" t={i18n.getFixedT('zh-CN', 'sidebar')} />);
  return { project, session, sessions, cancel };
}

for (const archived of [false, true]) {
  test(`session deletion (${archived ? 'archived' : 'active'}) offers only irreversible deletion and cancel`, () => {
    const actions = show({ kind: 'session', sessionId: 'fixture', sessionTitle: 'Fixture', isArchived: archived });
    expect(document.body.textContent).not.toMatch(/归档|archive/i);
    expect(screen.getByText(/无法撤销/)).toBeTruthy();
    expect(screen.getAllByRole('button')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: /永久删除/ }));
    expect(actions.session).toHaveBeenCalledExactlyOnceWith(true);
    expect(actions.project).not.toHaveBeenCalled();
  });
}

test('project deletion warns about data removal while preserving the source folder', () => {
  const actions = show({ kind: 'project', project: { projectId: 'fixture', path: '/fixture', fullPath: '/fixture', displayName: 'Fixture' }, sessionCount: 3 });
  expect(document.body.textContent).not.toMatch(/归档|archive/i);
  expect(screen.getByText(/项目源文件夹会保留/)).toBeTruthy();
  expect(screen.getAllByRole('button')).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: /永久删除/ }));
  expect(actions.project).toHaveBeenCalledExactlyOnceWith(true);
});

test('bulk deletion has no archive option and confirms permanent deletion', () => {
  const actions = show({ kind: 'sessions', sessionIds: ['one', 'two'] });
  expect(document.body.textContent).not.toMatch(/归档|archive/i);
  expect(screen.getByText(/无法撤销/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /永久删除/ }));
  expect(actions.sessions).toHaveBeenCalledExactlyOnceWith(true);
});

test('cancel never submits deletion', () => {
  const actions = show({ kind: 'session', sessionId: 'fixture', sessionTitle: 'Fixture', isArchived: false });
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(actions.cancel).toHaveBeenCalledTimes(1);
  expect(actions.session).not.toHaveBeenCalled();
});
