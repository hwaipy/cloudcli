import { createContext,useContext } from 'react';

import type { ThemeContextValue } from '@/shared/types';


export const ThemeContext = createContext<ThemeContextValue | null>(null);


export const useTheme = () => {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return context;
};

// Preserve existing context imports while the component has its own Fast Refresh boundary.
export { ThemeProvider } from '@/shared/context/ThemeProvider';

export type { ThemeContextValue } from '@/shared/types';
