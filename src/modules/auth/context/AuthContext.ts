import { createContext,useContext } from 'react';

import type { AuthContextValue } from '@/shared/types';

export const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }

  return context;
}

/** Allows transcript renderers outside the live app shell, such as exports and tests, to omit AuthProvider. */
export function useOptionalAuth(): AuthContextValue | null {
  return useContext(AuthContext);
}

// Preserve existing context imports while the component has its own Fast Refresh boundary.
export { AuthProvider } from '@/modules/auth/context/AuthProvider';

export type { AuthProviderProps,AuthSessionPayload,AuthStatusPayload,AuthUserPayload,OnboardingStatusPayload } from '@/modules/auth/context/AuthProvider';

export type { AuthContextValue,AuthUser } from '@/shared/types';
