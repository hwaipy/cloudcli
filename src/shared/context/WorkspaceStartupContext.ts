import { createContext } from 'react';

/** Chat reports initial transcript readiness to the workspace's startup gate. */
export const WorkspaceStartupContext = createContext<((sessionId: string | null, ready: boolean) => void) | null>(null);
