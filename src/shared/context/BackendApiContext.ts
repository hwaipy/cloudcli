import { createContext, useContext } from 'react';

import { api } from '@/shared/api';

// A scoped client belongs to an editor subtree, never to a mutable global backend selection.
export const BackendApiContext = createContext({ api, backendId: undefined as string | undefined });

/** Provider editors and their data hooks use the selected management backend's immutable client. */
export function useBackendApi() { return useContext(BackendApiContext); }

// Preserve existing context imports while the component has its own Fast Refresh boundary.
export { BackendApiProvider } from '@/shared/context/BackendApiProvider';
