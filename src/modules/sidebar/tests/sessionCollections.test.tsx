import { fireEvent, render, screen, cleanup } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import type { ArchivedSessionListItem, SidebarProjectListProps } from '@/shared/types';
import { SidebarSessionCollection } from '@/modules/sidebar/SidebarSessionCollection';
import { SessionFilingContext, useSessionFilingMenu } from '@/modules/sidebar/context/SessionFilingContext';
vi.mock('@/modules/sidebar/SidebarProjectList', () => ({ default: (props: SidebarProjectListProps) => <>{props.filteredProjects.map(project => <section key={project.projectId} aria-label={project.displayName} data-color={project.__hubBackendColor}><span>{project.sessionMeta?.total}</span>{props.getProjectSessions(project).map(session => <button key={session.id} onClick={() => props.onSessionSelect(session, project.projectId)}>{session.summary}</button>)}</section>)}</> }));
afterEach(cleanup);
const row = (id: string, projectId = 'p'): ArchivedSessionListItem => ({ sessionId: id, provider: 'codex', projectId, projectPath: '/fixture/' + projectId, projectDisplayName: 'Project ' + projectId, sessionTitle: 'Session ' + id, createdAt: null, updatedAt: null, lastActivity: null, isProjectArchived: false });
test('collections group sessions by project with their own counts and open the original record', () => {
    const open = vi.fn();
    const a = row('a'), b = row('b'), c = row('c', 'other');
    render(<SidebarSessionCollection sessions={[a, b, c]} projectListProps={{ projects: [] } as unknown as SidebarProjectListProps} onOpen={open} loading={false} query=""/>);
    expect(screen.getAllByRole('region')).toHaveLength(2);
    expect(screen.getByRole('region', { name: 'Project p' }).textContent).toContain('2');
    fireEvent.click(screen.getByText('Session b'));
    expect(open).toHaveBeenCalledWith(b);
});
test('every collection exposes exactly the other two destinations through shared menu actions', () => {
    const move = vi.fn(async () => { });
    function Menu() { const items = useSessionFilingMenu('session'); return <>{items.map(item => <button key={item.key} onClick={() => void item.onSelect()}>{item.label}</button>)}</>; }
    const view = render(<SessionFilingContext.Provider value={{ state: 'project', move }}><Menu /></SessionFilingContext.Provider>);
    expect(screen.queryByText('移至 Activate')).toBeNull();
    fireEvent.click(screen.getByText('移至 Stashed'));
    expect(move).toHaveBeenCalledWith(['session'], 'stashed');
    view.rerender(<SessionFilingContext.Provider value={{ state: 'stashed', move }}><Menu /></SessionFilingContext.Provider>);
    expect(screen.queryByText('移至 Stashed')).toBeNull();
    fireEvent.click(screen.getByText('移至 Archived'));
    expect(move).toHaveBeenCalledWith(['session'], 'archived');
    view.rerender(<SessionFilingContext.Provider value={{ state: 'archived', move }}><Menu /></SessionFilingContext.Provider>);
    fireEvent.click(screen.getByText('移至 Activate'));
    expect(move).toHaveBeenCalledWith(['session'], 'project');
});

test('archived project and standalone archived session groups retain backend colors without active projects', () => {
 const session = { ...row('colored'), __hubBackendId: 'ubuntu', __hubBackendColor: '#ffaa00' };
 render(<SidebarSessionCollection sessions={[session]} archivedProjects={[{ projectId: 'archived', isArchived: true, displayName: 'Archived folder', path: '/archived', fullPath: '/archived', __hubBackendColor: '#00aa88', sessions: [] }]} projectListProps={{ projects: [] } as unknown as SidebarProjectListProps} onOpen={() => {}} loading={false} query=""/>);
 expect(screen.getByRole('region', {name: 'Project p'}).getAttribute('data-color')).toBe('#ffaa00');
 expect(screen.getByRole('region', {name: 'Archived folder'}).getAttribute('data-color')).toBe('#00aa88');
});

test('project moves use the whole-project endpoint, including empty folders', () => {
 const move = vi.fn(async () => {}), moveProject = vi.fn(async () => {});
 function Menu() { return <>{useSessionFilingMenu([], { projectId: 'empty' }).map(item => <button key={item.key} disabled={item.disabled} onClick={() => void item.onSelect()}>{item.label}</button>)}</>; }
 render(<SessionFilingContext.Provider value={{ state: 'project', move, moveProject }}><Menu /></SessionFilingContext.Provider>);
 fireEvent.click(screen.getByText('移至 Stashed'));
 expect(moveProject).toHaveBeenCalledWith('empty', 'stashed');
 expect(move).not.toHaveBeenCalled();
});
