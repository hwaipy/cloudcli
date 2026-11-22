import { createContext,useContext } from 'react';

import type { WebSocketContextType } from '@/shared/types';


export const WebSocketContext = createContext<WebSocketContextType | null>(null);

/** Used by chat, project-workspace and task-master to share live backend transports. */
export const useWebSocket = () => {
  const context = useContext(WebSocketContext);
  if (!context) {
    throw new Error('useWebSocket must be used within a WebSocketProvider');
  }
  return context;
};

// Preserve existing context imports while the component has its own Fast Refresh boundary.
export { WebSocketProvider } from '@/shared/context/WebSocketProvider';

export type { ConnectionStatus,ServerEventListener,WebSocketContextType } from '@/shared/types';
