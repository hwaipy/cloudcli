import { createContext, useContext } from 'react';

import type { useSessionStore } from '@/modules/chat/hooks/useSessionStore';

export const HistoryContext = createContext<ReturnType<typeof useSessionStore> | null>(null);
/** Workspace reads the app-owned history manager without owning its lifetime. */
export function useGlobalMessageStore() { return useContext(HistoryContext); }
