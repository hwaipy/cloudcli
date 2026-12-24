import { useContext } from 'react';
import { act, render } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import { WorkspaceStartupContext } from '@/shared/context/WorkspaceStartupContext';
import ProjectWorkspaceShell from '@/modules/project-workspace/ProjectWorkspaceShell';

let loadingProjects = true;
let routeSession: string | undefined = 'target';
let report: ((id: string | null, ready: boolean) => void) | null = null;
vi.mock('react-router-dom', () => ({ useParams: () => ({ sessionId: routeSession }) }));
vi.mock('@/modules/project-workspace/context/ProjectsStateContext', () => ({ useProjectMainState: () => ({ isLoadingProjects: loadingProjects }) }));
vi.mock('@/modules/project-workspace/controllers/ProjectEffects', () => ({ default: () => null }));
vi.mock('@/modules/project-workspace/ProjectCommandPalette', () => ({ default: () => null }));
vi.mock('@/modules/project-workspace/ProjectSidebarRegion', () => ({ default: () => <div>Session list</div> }));
vi.mock('@/modules/project-workspace/ProjectMainRegion', () => ({ default: function MockMainRegion() {
  report = useContext(WorkspaceStartupContext);
  return <div>Transcript</div>;
} }));
const props = { isMobile: false, ws: null, sendMessage: vi.fn(), navigate: vi.fn() };
beforeEach(() => { loadingProjects = true; routeSession = 'target'; report = null; });

test('startup hides both mounted regions until the target transcript and list are ready', () => {
  const view = render(<ProjectWorkspaceShell {...props} />);
  expect(view.getByRole('status').getAttribute('aria-label')).toBe('正在加载工作区');
  const shell = view.container.querySelector('[aria-hidden][style]') as HTMLElement;
  expect(shell.style.visibility).toBe('hidden');
  loadingProjects = false;
  view.rerender(<ProjectWorkspaceShell {...props} isMobile />);
  act(() => report?.('other-session', true));
  expect(view.getByRole('status')).toBeTruthy();
  act(() => report?.('target', true));
  expect(view.queryByRole('status')).toBeNull();
  expect(shell.style.visibility).toBe('visible');
  loadingProjects = true;
  view.rerender(<ProjectWorkspaceShell {...props} />);
  expect(view.queryByRole('status')).toBeNull();
});

test('startup without a selected session only waits for projects', () => {
  routeSession = undefined;
  const view = render(<ProjectWorkspaceShell {...props} />);
  loadingProjects = false;
  view.rerender(<ProjectWorkspaceShell {...props} isMobile />);
  expect(view.queryByRole('status')).toBeNull();
});
