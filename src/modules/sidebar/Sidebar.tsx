import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { mutateOptimistically, projectOptimisticResources, useOptimisticResources } from '@/shared/hooks/useOptimisticResources';
import { SessionFilingContext } from '@/modules/sidebar/context/SessionFilingContext';
import { api } from '@/shared/api';
import type { ArchivedSessionListItem, SessionListState, LLMProvider, LoadingProgress, MCPServerStatus, Project, ProjectSession, SidebarProjectListProps } from '@/shared/types';
import { clearDesktopSessionNotifications } from '@/shared/utils';
import { usePaletteOps } from '@/modules/command-palette';
import { useSidebarController } from '@/modules/sidebar/hooks/useSidebarController';
import SidebarCollapsed from '@/modules/sidebar/SidebarCollapsed';
import SidebarContent from '@/modules/sidebar/SidebarContent';
import SidebarModals from '@/modules/sidebar/SidebarModals';
import { useTaskMaster, useTasksSettings } from '@/modules/task-master';
import { useBackgroundSessionIdSet, useBusySessionIdSet } from '@/shared/context/SessionProtectionContext';
import { useSetUiPreference, useUiPreferences } from '@/shared/context/UiPreferencesContext';
import { useDeviceSettings } from '@/shared/hooks/useDeviceSettings';
import { useVersionCheck } from '@/shared/hooks/useVersionCheck';

type SidebarProps = {
  projects: Project[];
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  onProjectSelect: (project: Project) => void;
  onSessionSelect: (session: ProjectSession) => void;
  onNewSession: (project: Project) => void;
  onSessionDelete?: (sessionId: string) => void;
  onLoadMoreSessions?: (projectId: string) => Promise<void> | void;
  // `projectId` is the DB identifier; the sidebar hands it back to the parent
  // when the delete flow completes.
  onProjectDelete?: (projectId: string) => void;
  isLoading: boolean;
  loadingProgress: LoadingProgress | null;
  onRefresh: () => Promise<void> | void;
  onShowSettings: () => void;
  showSettings: boolean;
  settingsInitialTab: string;
  onCloseSettings: () => void;
  isMobile: boolean;
};

type TaskMasterSidebarContext = {
  setCurrentProject: (project: Project) => void;
  mcpServerStatus: MCPServerStatus;
};

/** Exported through the sidebar barrel; the project-workspace module renders it as the app's project and session navigation panel. */
function Sidebar({
  projects,
  selectedProject,
  selectedSession,
  onProjectSelect,
  onSessionSelect,
  onNewSession,
  onSessionDelete,
  onLoadMoreSessions,
  onProjectDelete,
  isLoading,
  loadingProgress,
  onRefresh,
  onShowSettings,
  showSettings,
  settingsInitialTab,
  onCloseSettings,
  isMobile,
}: SidebarProps) {
  const { t } = useTranslation(['sidebar', 'common']);
  const { isPWA } = useDeviceSettings({ trackMobile: false });
  const { updateAvailable, restartRequired, latestVersion, currentVersion, releaseInfo, installMode } = useVersionCheck(
    'hwaipy',
    'cloudcli',
  );
  const preferences = useUiPreferences();
  const setPreference = useSetUiPreference();
  const { sidebarVisible } = preferences;
  const { setCurrentProject, mcpServerStatus } = useTaskMaster() as TaskMasterSidebarContext;
  const { tasksEnabled } = useTasksSettings();
  const paletteOps = usePaletteOps();
  // Only membership is rendered here, so subscribing to the full activity map
  // would re-render the whole tree on every provider status frame.
  const activeSessions = useBusySessionIdSet();
  const backgroundSessionIds = useBackgroundSessionIdSet();
  // Newly created projects stay above the ordinary sort until this sidebar is remounted.
  const [recentlyCreatedProjectIds, setRecentlyCreatedProjectIds] = useState<string[]>([]);

  const {
    isSidebarCollapsed,
    isProjectExpanded,
    activeRename,
    showNewProject,
    initialSessionsLoaded,
    currentTime,
    searchFilter,
    searchMode,
    setSearchMode,
    conversationResults,
    isSearching,
    searchProgress,
    clearConversationResults,
    runningSessionsCount,
    deletingProjects,
    pendingDeletion,
    showVersionModal,
    filteredProjects,
    archivedProjects: serverArchivedProjects,
    archivedSessions: serverArchivedSessions,
    stashedSessions: serverStashedSessions,
    stashedProjects: serverStashedProjects,
    collectionWarning,
    refreshSessionCollections,
    archivedSessionsCount,
    isArchivedSessionsLoading,
    recentConversations,
    recentConversationsTotal,
    recentConversationsHasMore,
    isRecentConversationsLoading,
    isLoadingMoreRecentConversations,
    recentConversationsError,
    reloadRecentConversations,
    loadMoreRecentConversations,
    toggleProject,
    handleSessionClick,
    toggleStarProject,
    isProjectStarred,
    getProjectSessions,
    loadingMoreProjects,
    loadMoreSessionsForProject,
    startEditingProject,
    startEditingSession,
    updateRenameDraft,
    cancelRename,
    saveProjectName,
    showDeleteSessionConfirmation,
    confirmDeleteSession,
    sessionSelection,
    setProjectSessionSelection,
    toggleSessionSelected,
    cancelSessionSelection,
    showDeleteSelectedSessionsConfirmation,
    confirmDeleteSessions,
    requestProjectDelete,
    confirmDeleteProject,
    handleProjectSelect,
    openArchivedSession,
    restoreArchivedProject,
    restoreArchivedSession,
    updateSessionSummary,
    forkSession,
    collapseSidebar: handleCollapseSidebar,
    expandSidebar: handleExpandSidebar,
    setShowNewProject,
    setSearchFilter,
    setPendingDeletion,
    setShowVersionModal,
  } = useSidebarController({
    projects,
    recentlyCreatedProjectIds,
    selectedProject,
    selectedSession,
    activeSessions,
    backgroundSessionIds,
    isLoading,
    isMobile,
    t,
    onRefresh,
    onProjectSelect,
    onSessionSelect,
    onSessionDelete,
    onLoadMoreSessions,
    onProjectDelete,
    setCurrentProject,
    setSidebarVisible: (visible) => setPreference('sidebarVisible', visible),
    sidebarVisible,
    keepProjectsExpanded: preferences.keepProjectsExpanded,
  });

  const resourceChanges = useOptimisticResources();
  const archivedProjects = useMemo(() => projectOptimisticResources(serverArchivedProjects, resourceChanges, 'archived').map(p => ({ ...p, isArchived: true })), [serverArchivedProjects, resourceChanges]);
  const stashedProjects = useMemo(() => projectOptimisticResources(serverStashedProjects, resourceChanges, 'stashed').map(p => ({ ...p, isArchived: false })), [serverStashedProjects, resourceChanges]);
  const projectSessions = useCallback((source: ArchivedSessionListItem[], state: SessionListState) => {
    const rows = [...source];
    for (const [key, update] of resourceChanges) {
      if (!key.startsWith('session:') || update.state !== state || !update.session || !update.project || rows.some(s => s.sessionId === update.session!.id)) continue;
      const p = update.project, session = update.session;
      rows.push({ sessionId: session.id, sessionTitle: session.summary ?? '', provider: session.__provider ?? session.provider ?? 'codex', projectId: p.projectId, projectPath: p.fullPath ?? p.path, projectDisplayName: p.displayName, createdAt: null, updatedAt: null, lastActivity: null, isProjectArchived: state === 'archived', __hubBackendId: p.__hubBackendId, __hubBackendColor: p.__hubBackendColor });
    }
    return rows.flatMap(row => {
      const update = resourceChanges.get(`session:${row.sessionId}`);
      const parent = row.projectId ? resourceChanges.get(`project:${row.projectId}`) : undefined;
      if (update?.hidden || parent?.hidden || (update?.state && update.state !== state) || (parent?.state && parent.state !== state)) return [];
      return [{ ...row, sessionTitle: update?.title ?? row.sessionTitle, projectDisplayName: parent?.title ?? row.projectDisplayName }];
    });
  }, [resourceChanges]);
  const archivedSessions = useMemo(() => projectSessions(serverArchivedSessions, 'archived'), [projectSessions, serverArchivedSessions]);
  const stashedSessions = useMemo(() => projectSessions(serverStashedSessions, 'stashed'), [projectSessions, serverStashedSessions]);

  useEffect(() => {
    if (typeof document === 'undefined') {
      return;
    }

    document.documentElement.classList.toggle('pwa-mode', isPWA);
    document.body.classList.toggle('pwa-mode', isPWA);
  }, [isPWA]);

  const handleProjectCreated = (project?: Record<string, unknown>) => {
    const projectId = project?.projectId;
    if (typeof projectId === 'string') {
      setRecentlyCreatedProjectIds((previous) => [
        projectId,
        ...previous.filter((id) => id !== projectId),
      ]);
    }
    void paletteOps.refreshProjects();
  };

  // Stable so memo() on the row components can bail out; an inline arrow here
  // would give every row a new callback on each sidebar render.
  const handleSaveProjectName = useCallback((projectId: string, nextName: string) => {
    void saveProjectName(projectId, nextName);
  }, [saveProjectName]);

  const handleSaveSessionName = useCallback(
    (projectName: string, sessionId: string, summary: string, provider: LLMProvider) => {
      void updateSessionSummary(projectName, sessionId, summary, provider);
    },
    [updateSessionSummary],
  );

  const projectListProps: SidebarProjectListProps = {
    projects,
    filteredProjects,
    selectedProject,
    selectedSession,
    isLoading,
    loadingProgress,
    isProjectExpanded,
    activeRename,
    initialSessionsLoaded,
    currentTime,
    deletingProjects,
    tasksEnabled,
    mcpServerStatus,
    getProjectSessions,
    loadingMoreProjects,
    activeSessions,
    backgroundSessionIds,
    isProjectStarred,
    onRenameDraftChange: updateRenameDraft,
    onToggleProject: toggleProject,
    onProjectSelect: handleProjectSelect,
    onToggleStarProject: toggleStarProject,
    onStartEditingProject: startEditingProject,
    onCancelEditingProject: cancelRename,
    onSaveProjectName: handleSaveProjectName,
    onDeleteProject: requestProjectDelete,
    onSessionSelect: handleSessionClick,
    onDeleteSession: showDeleteSessionConfirmation,
    onForkSession: forkSession,
    onLoadMoreSessions: loadMoreSessionsForProject,
    onNewSession,
    onStartEditingSession: startEditingSession,
    onCancelEditingSession: cancelRename,
    onSaveEditingSession: handleSaveSessionName,
    sessionSelection,
    onSetSessionSelection: setProjectSessionSelection,
    onToggleSessionSelected: toggleSessionSelected,
    onCancelSessionSelection: cancelSessionSelection,
    onDeleteSelectedSessions: showDeleteSelectedSessionsConfirmation,
    t,
  };

  const moveSessions=useCallback(async(ids:string[],state:SessionListState)=>{
    const results=await Promise.allSettled(ids.map(async id=>{
      const parent = [...projects, ...serverArchivedProjects, ...serverStashedProjects].find(p => p.sessions?.some(s => s.id === id));
      await mutateOptimistically('session', id, { state, project: parent, session: parent?.sessions?.find(s => s.id === id) }, async () => {
        const response=await api.setSessionListState(id,state);
        if(!response.ok)throw new Error(`会话状态调整失败（HTTP ${response.status}）。`);
        if(state==='archived')clearDesktopSessionNotifications([id]);
      }, async () => { await Promise.all([Promise.resolve(onRefresh()),refreshSessionCollections()]); });
    }));
    const failures=results.filter(result=>result.status==='rejected');
    if(failures.length)alert(`${failures.length} 条会话未能移动，已恢复显示。${(failures[0] as PromiseRejectedResult).reason?.message??''}`);
  },[onRefresh,refreshSessionCollections,projects,serverArchivedProjects,serverStashedProjects]);
  const moveProject = useCallback(async (id: string, state: SessionListState) => {
    try {
      const project = [...projects, ...serverArchivedProjects, ...serverStashedProjects].find(p => p.projectId === id);
      await mutateOptimistically('project', id, { state, project }, async () => {
        const response = await api.setProjectListState(id, state);
        if (!response.ok) throw new Error(`移动项目失败（HTTP ${response.status}），已恢复显示。`);
        if(state==='archived'&&project)clearDesktopSessionNotifications(project.sessions?.map(session=>session.id)??[],project.__hubBackendId);
      }, async () => { await Promise.all([Promise.resolve(onRefresh()), refreshSessionCollections()]); });
    } catch (error) { alert(error instanceof Error ? error.message : '移动项目失败'); }
  }, [onRefresh, refreshSessionCollections,projects,serverArchivedProjects,serverStashedProjects]);
  const filing=useMemo(()=>({state:(searchMode==='stashed'?'stashed':searchMode==='archived'?'archived':'project') as SessionListState,move:moveSessions,moveProject,restoreProject:restoreArchivedProject}),[searchMode,moveSessions,moveProject,restoreArchivedProject]);

  return (
    <SessionFilingContext.Provider value={filing}>
        <SidebarModals
          projects={projects}
        showSettings={showSettings}
        settingsInitialTab={settingsInitialTab}
        onCloseSettings={onCloseSettings}
        showNewProject={showNewProject}
        onCloseNewProject={() => setShowNewProject(false)}
        onProjectCreated={handleProjectCreated}
        pendingDeletion={pendingDeletion}
        onCancelDeletion={() => setPendingDeletion(null)}
        onConfirmDeleteProject={confirmDeleteProject}
        onConfirmDeleteSession={confirmDeleteSession}
        onConfirmDeleteSessions={confirmDeleteSessions}
        showVersionModal={showVersionModal}
        onCloseVersionModal={() => setShowVersionModal(false)}
        releaseInfo={releaseInfo}
        currentVersion={currentVersion}
        latestVersion={latestVersion}
        installMode={installMode}
        t={t}
      />

      {isSidebarCollapsed ? (
        <SidebarCollapsed
          onExpand={handleExpandSidebar}
          onShowSettings={onShowSettings}
          updateAvailable={updateAvailable}
          restartRequired={restartRequired}
          onShowVersionModal={() => setShowVersionModal(true)}
          t={t}
        />
      ) : (
        <>
        <SidebarContent
            isPWA={isPWA}
            isMobile={isMobile}
            isLoading={isLoading}
            projects={projects}
            runningSessionsCount={runningSessionsCount}
            archivedProjects={archivedProjects}
            archivedSessions={archivedSessions}
            stashedSessions={stashedSessions}
            stashedProjects={stashedProjects}
            collectionWarning={collectionWarning}
            archivedSessionsCount={archivedSessionsCount}
            isArchivedSessionsLoading={isArchivedSessionsLoading}
            recentConversations={recentConversations}
            recentConversationsTotal={recentConversationsTotal}
            recentConversationsHasMore={recentConversationsHasMore}
            isRecentConversationsLoading={isRecentConversationsLoading}
            isLoadingMoreRecentConversations={isLoadingMoreRecentConversations}
            recentConversationsError={recentConversationsError}
            searchFilter={searchFilter}
            onSearchFilterChange={setSearchFilter}
            onClearSearchFilter={() => setSearchFilter('')}
            searchMode={searchMode}
            onSearchModeChange={(mode) => {
              setSearchMode(mode);
              if (mode === 'projects') clearConversationResults();
            }}
            conversationResults={conversationResults}
            isSearching={isSearching}
            searchProgress={searchProgress}
            onRestoreArchivedProject={restoreArchivedProject}
            onLoadMoreRecentConversations={loadMoreRecentConversations}
            onRetryRecentConversations={reloadRecentConversations}
            onArchivedSessionClick={openArchivedSession}
            onRestoreArchivedSession={restoreArchivedSession}
            onDeleteArchivedSession={(session) => {
              showDeleteSessionConfirmation(
                session.sessionId,
                session.sessionTitle,
                { isArchived: true },
              );
            }}
            onConversationResultClick={(projectId: string | null, sessionId: string, provider: string, messageTimestamp?: string | null, messageSnippet?: string | null) => {
              // `projectId` (DB key) is the canonical identifier post-migration.
              // The server emits null when it can't resolve a project row for
              // the search hit; treat that as "no project" and still navigate
              // to the session so the user can open it from the URL.
              const resolvedProvider = (provider || 'claude') as LLMProvider;
              const project = projectId ? projects.find(p => p.projectId === projectId) : null;
              const searchTarget = { __searchTargetTimestamp: messageTimestamp || null, __searchTargetSnippet: messageSnippet || null };
              const sessionObj = {
                id: sessionId,
                __provider: resolvedProvider,
                __projectId: projectId ?? undefined,
                ...searchTarget,
              };
              if (project) {
                handleProjectSelect(project);
                const sessions = getProjectSessions(project);
                const existing = sessions.find(s => s.id === sessionId);
                if (existing) {
                  handleSessionClick({ ...existing, ...searchTarget }, project.projectId);
                } else {
                  handleSessionClick(sessionObj, project.projectId);
                }
              } else {
                handleSessionClick(sessionObj, projectId ?? '');
              }
            }}
            onCreateProject={() => setShowNewProject(true)}
            onCollapseSidebar={handleCollapseSidebar}
            updateAvailable={updateAvailable}
            restartRequired={restartRequired}
            releaseInfo={releaseInfo}
            latestVersion={latestVersion}
            onShowVersionModal={() => setShowVersionModal(true)}
            onShowSettings={onShowSettings}
            projectListProps={projectListProps}
            t={t}
          />
        </>
      )}

    </SessionFilingContext.Provider>
  );
}

export default memo(Sidebar);
