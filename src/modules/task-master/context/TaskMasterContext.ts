import { createContext,useContext } from 'react';

import type { TaskMasterContextValue } from '@/shared/types';


export const TaskMasterContext = createContext<TaskMasterContextValue | null>(null);

export function useTaskMaster() {
  const context = useContext(TaskMasterContext);
  if (!context) {
    throw new Error('useTaskMaster must be used within a TaskMasterProvider');
  }
  return context;
}

// Preserve existing context imports while the component has its own Fast Refresh boundary.
export { TaskMasterProvider } from '@/modules/task-master/context/TaskMasterProvider';

export type { TaskMasterWebSocketMessage } from '@/modules/task-master/context/TaskMasterProvider';

export type { TaskMasterContextError,TaskMasterContextValue,TaskMasterMcpStatus,TaskMasterProjectInput } from '@/shared/types';
