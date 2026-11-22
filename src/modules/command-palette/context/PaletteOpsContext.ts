import { createContext,useContext,useEffect,useMemo } from 'react';

import type { PaletteOps,Registry } from '@/shared/types';

export const PaletteOpsContext = createContext<Registry | null>(null);

const defaultOps: PaletteOps = {
  openFile: () => undefined,
  openFileInEditor: () => undefined,
  openDirectory: () => undefined,
  openSettings: () => undefined,
  refreshProjects: () => undefined,
  insertComposerText: () => undefined,
};

export function usePaletteOps(): PaletteOps {
  const ref = useContext(PaletteOpsContext);
  return useMemo<PaletteOps>(
    () => ({
      openFile: (path) => (ref?.current.openFile ?? defaultOps.openFile)(path),
      openFileInEditor: (path, line) =>
        (ref?.current.openFileInEditor ?? defaultOps.openFileInEditor)(path, line),
      openDirectory: (path) => (ref?.current.openDirectory ?? defaultOps.openDirectory)(path),
      openSettings: (tab) => (ref?.current.openSettings ?? defaultOps.openSettings)(tab),
      refreshProjects: () => (ref?.current.refreshProjects ?? defaultOps.refreshProjects)(),
      insertComposerText: (text) =>
        (ref?.current.insertComposerText ?? defaultOps.insertComposerText)(text),
    }),
    [ref],
  );
}

export function usePaletteOpsRegister(partial: Partial<PaletteOps>) {
  const ref = useContext(PaletteOpsContext);
  const {
    openFile,
    openFileInEditor,
    openDirectory,
    openSettings,
    refreshProjects,
    insertComposerText,
  } = partial;

  useEffect(() => {
    if (!ref) return undefined;
    // The provider creates `ref.current` once and only ever mutates its fields,
    // so capturing the registry object here is equivalent to reading
    // `ref.current` in the cleanup — and keeps the cleanup off a live ref read.
    const registry = ref.current;
    const prev = { ...registry };
    if (openFile) registry.openFile = openFile;
    if (openFileInEditor) registry.openFileInEditor = openFileInEditor;
    if (openDirectory) registry.openDirectory = openDirectory;
    if (openSettings) registry.openSettings = openSettings;
    if (refreshProjects) registry.refreshProjects = refreshProjects;
    if (insertComposerText) registry.insertComposerText = insertComposerText;
    return () => {
      if (openFile && registry.openFile === openFile) registry.openFile = prev.openFile;
      if (openFileInEditor && registry.openFileInEditor === openFileInEditor) registry.openFileInEditor = prev.openFileInEditor;
      if (openDirectory && registry.openDirectory === openDirectory) registry.openDirectory = prev.openDirectory;
      if (openSettings && registry.openSettings === openSettings) registry.openSettings = prev.openSettings;
      if (refreshProjects && registry.refreshProjects === refreshProjects) registry.refreshProjects = prev.refreshProjects;
      if (insertComposerText && registry.insertComposerText === insertComposerText) registry.insertComposerText = prev.insertComposerText;
    };
  }, [ref, openFile, openFileInEditor, openDirectory, openSettings, refreshProjects, insertComposerText]);
}

// Preserve existing context imports while the component has its own Fast Refresh boundary.
export { PaletteOpsProvider } from '@/modules/command-palette/context/PaletteOpsProvider';

export type { PaletteOps } from '@/shared/types';
