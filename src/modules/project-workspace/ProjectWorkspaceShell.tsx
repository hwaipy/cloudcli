import { memo, useCallback, useState } from 'react';
import { useParams } from 'react-router-dom';

import { StartupLoading } from '@/shared/ui/StartupLoading';
import { WorkspaceStartupContext } from '@/shared/context/WorkspaceStartupContext';
import { useProjectMainState } from '@/modules/project-workspace/context/ProjectsStateContext';
import ProjectEffects from '@/modules/project-workspace/controllers/ProjectEffects';
import type { ProjectWorkspaceShellProps } from '@/shared/types';
import ProjectCommandPalette from '@/modules/project-workspace/ProjectCommandPalette';
import ProjectMainRegion from '@/modules/project-workspace/ProjectMainRegion';
import ProjectSidebarRegion from '@/modules/project-workspace/ProjectSidebarRegion';

/** Rendered by ProjectWorkspaceRoute to lay out the workspace sidebar, main region and global overlays. */
function ProjectWorkspaceShell({
  isMobile,
  ws,
  sendMessage,
  navigate,
}: ProjectWorkspaceShellProps) {
  const { sessionId } = useParams<{ sessionId?: string }>();
  const { isLoadingProjects } = useProjectMainState();
  // Initial startup is atomic: keep mounted children preparing out of sight
  // until both the list and the requested transcript can be presented.
  const [startupComplete, setStartupComplete] = useState(false);
  // Key readiness by session so a retained/background transcript cannot open the gate.
  const [readySession, setReadySession] = useState<string | null>(null);
  const reportReady = useCallback((id: string | null, ready: boolean) => {
    if (ready) setReadySession(id);
    else setReadySession(current => current === id ? null : current);
  }, []);
  if (!startupComplete && !isLoadingProjects && (!sessionId || readySession === sessionId)) {
    setStartupComplete(true);
  }
  return (
    <WorkspaceStartupContext.Provider value={startupComplete ? null : reportReady}>
    {!startupComplete && <StartupLoading label="正在加载工作区" />}
    <div
      className="fixed inset-0 flex bg-background"
      aria-hidden={!startupComplete || undefined}
      style={{ bottom: 'var(--keyboard-height, 0px)', visibility: startupComplete ? 'visible' : 'hidden' }}
    >
      <ProjectEffects navigate={navigate} />
      <ProjectSidebarRegion isMobile={isMobile} />

      <div className="flex min-w-0 flex-1 flex-col">
        <ProjectMainRegion
          isMobile={isMobile}
          ws={ws}
          sendMessage={sendMessage}
          navigate={navigate}
        />
      </div>

      <ProjectCommandPalette />
    </div>
    </WorkspaceStartupContext.Provider>
  );
}

export default memo(ProjectWorkspaceShell);
