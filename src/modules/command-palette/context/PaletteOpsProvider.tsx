import type { ReactNode } from 'react';
import { useRef } from 'react';

import { type PaletteOps, PaletteOpsContext } from "@/modules/command-palette/context/PaletteOpsContext";


/** Mounted by the project-workspace module so CommandPalette and the chat, code-editor and sidebar modules share one set of palette operations. */
export function PaletteOpsProvider({ children }: { children: ReactNode }) {
  const ref = useRef<Partial<PaletteOps>>({});
  return <PaletteOpsContext.Provider value={ref}>{children}</PaletteOpsContext.Provider>;
}
