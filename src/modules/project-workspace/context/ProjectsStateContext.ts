import { createContext,useContext } from 'react';

import type { ProjectActiveSessionState,ProjectCommandState,ProjectEffectsState,ProjectMainState,ProjectSidebarState } from '@/shared/types';


export const ProjectSidebarContext = createContext<ProjectSidebarState | null>(null);
export const ProjectMainContext = createContext<ProjectMainState | null>(null);
export const ProjectCommandContext = createContext<ProjectCommandState | null>(null);
export const ProjectEffectsContext = createContext<ProjectEffectsState | null>(null);
export const ProjectActiveSessionContext = createContext<ProjectActiveSessionState | null>(null);

function useRequiredProjectContext<T>(value: T | null, hookName: string): T {
  if (!value) {
    throw new Error(`${hookName} must be used within ProjectsStateProvider`);
  }
  return value;
}

export function useProjectSidebarState(): ProjectSidebarState {
  return useRequiredProjectContext(useContext(ProjectSidebarContext), 'useProjectSidebarState');
}

export function useProjectMainState(): ProjectMainState {
  return useRequiredProjectContext(useContext(ProjectMainContext), 'useProjectMainState');
}

export function useProjectCommandState(): ProjectCommandState {
  return useRequiredProjectContext(useContext(ProjectCommandContext), 'useProjectCommandState');
}

export function useProjectEffectsState(): ProjectEffectsState {
  return useRequiredProjectContext(useContext(ProjectEffectsContext), 'useProjectEffectsState');
}

export function useProjectActiveSessionState(): ProjectActiveSessionState {
  return useRequiredProjectContext(
    useContext(ProjectActiveSessionContext),
    'useProjectActiveSessionState',
  );
}

// Preserve existing context imports while the component has its own Fast Refresh boundary.
export { ProjectsStateProvider } from '@/modules/project-workspace/context/ProjectsStateProvider';

export type { ProjectsStateProviderProps } from '@/modules/project-workspace/context/ProjectsStateProvider';

export type { ProjectActiveSessionState,ProjectCommandState,ProjectEffectsState,ProjectMainState,ProjectSidebarState } from '@/shared/types';
