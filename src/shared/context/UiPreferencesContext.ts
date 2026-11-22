import { createContext,useContext } from 'react';

import type { UiPreferenceActions } from '@/shared/types';
import type { UiPreferences } from '@/shared/uiPreferences';

export const UiPreferencesStateContext = createContext<UiPreferences | null>(null);
export const UiPreferencesActionsContext = createContext<UiPreferenceActions | null>(null);

/**
 * Reads the UI preferences. Components that only write should use
 * useSetUiPreference instead, so a toggle does not re-render them.
 */
export function useUiPreferences(): UiPreferences {
  const preferences = useContext(UiPreferencesStateContext);
  if (!preferences) {
    throw new Error('useUiPreferences must be used within a UiPreferencesProvider');
  }
  return preferences;
}

/** Stable setter, so writers never re-render on a preference change. */
export function useSetUiPreference(): UiPreferenceActions['setPreference'] {
  const actions = useContext(UiPreferencesActionsContext);
  if (!actions) {
    throw new Error('useSetUiPreference must be used within a UiPreferencesProvider');
  }
  return actions.setPreference;
}

// Preserve existing context imports while the component has its own Fast Refresh boundary.
export { UiPreferencesProvider } from '@/shared/context/UiPreferencesProvider';

export type { UiPreferenceActions } from '@/shared/types';
