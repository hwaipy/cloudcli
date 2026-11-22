export { default as ProjectWorkspaceRoute } from '@/modules/project-workspace/ProjectWorkspaceRoute';

import type { useProjectsState } from '@/modules/project-workspace/hooks/useProjectsState';

/** Shared context contracts derive from the workspace controller without exposing its implementation. */
export type ProjectWorkspaceState = ReturnType<typeof useProjectsState>;
