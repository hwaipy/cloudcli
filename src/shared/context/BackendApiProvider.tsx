import type { ReactNode } from 'react';
import { useMemo } from 'react';

import { createBackendApi } from '@/shared/api';
import { BackendApiContext } from "@/shared/context/BackendApiContext";


/** Backend management scopes descendant provider editors without changing global application routing. */
export function BackendApiProvider({ backendId, children }: { backendId: string; children: ReactNode }) {
  const value = useMemo(() => ({ api: createBackendApi(backendId), backendId }), [backendId]);
  return <BackendApiContext.Provider value={value}>{children}</BackendApiContext.Provider>;
}
