import { createContext, useContext } from 'react';

import type { SessionListState } from '@/shared/types';
/** Sidebar owns filing mutations; row and project menus share this contract. */
export const SessionFilingContext = createContext<{
    state: SessionListState;
    moveProject?: (id: string, state: SessionListState) => Promise<void>;
    restoreProject?: (id: string) => Promise<void>;
    move: (sessionIds: string[], state: SessionListState) => Promise<void>;
} | null>(null);
/** Sidebar's row menus expose the same state transitions in right-click and three-dot menus. */
export function useSessionFilingMenu(sessionIds: string | string[], project?: {
    projectId: string;
    isArchived?: boolean;
}) {
    const filing = useContext(SessionFilingContext);
    if (!filing)
        return [];
    const ids = typeof sessionIds === 'string' ? [sessionIds] : sessionIds;
    const items = (['project', 'stashed', 'archived'] as const).filter(state => state !== filing.state).map(state => ({
        key: `file-${state}`,
        label: state === 'project' ? '移至 Activate' : state === 'stashed' ? '移至 Stashed' : '移至 Archived',
        disabled: project ? !filing.moveProject : !ids.length,
        onSelect: () => project ? filing.moveProject?.(project.projectId, state) : filing.move(ids, state),
    }));
    return items;
}
