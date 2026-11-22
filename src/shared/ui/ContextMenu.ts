import { createContext,useContext } from 'react';

import type { OpenMenu } from '@/shared/types';

export const ContextMenuContext = createContext<OpenMenu>(() => {});

/** Sidebar, chat and file-tree use this hook to open the shared menu at the pointer. */
export function useAppContextMenu() { return useContext(ContextMenuContext); }

// Preserve existing context imports while the component has its own Fast Refresh boundary.
export { ContextMenuProvider } from '@/shared/ui/ContextMenuProvider';

export type { MenuState } from '@/shared/ui/ContextMenuProvider';

export type { OpenMenu } from '@/shared/types';
