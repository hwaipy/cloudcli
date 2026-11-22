import { createContext,useContext } from 'react';

import type { PermissionContextValue } from '@/shared/types';


const PermissionContext = createContext<PermissionContextValue | null>(null);

export function usePermission(): PermissionContextValue | null {
  return useContext(PermissionContext);
}

export default PermissionContext;

export type { PermissionContextValue } from '@/shared/types';
