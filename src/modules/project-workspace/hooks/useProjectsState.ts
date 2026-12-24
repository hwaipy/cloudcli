import { useLayoutEffect, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { NavigateFunction } from 'react-router-dom';

import { useCodexSessionShortcut } from '@/modules/project-workspace/hooks/useCodexSessionShortcut';
import { mutateOptimistically, projectOptimisticResources, useOptimisticResources } from '@/shared/hooks/useOptimisticResources';
import { api } from '@/shared/api';
import { writeDraftText } from '@/shared/chatDrafts';
import { isHubRuntime, getHubResourceBackend, registerHubResourceBackend } from '@/shared/utils';
import type { ServerEvent, AppTab, LLMProvider, Project, ProjectSession, IsSessionProcessing } from '@/shared/types';
import { mergeProjectSelectionMetadata } from '@/modules/project-workspace/utils/projectSelectionMetadata';
import { readSelectedProvider } from '@/shared/selectedProvider';

/** Wait between completed sidebar scans; slow requests never accumulate timer work. */
const PROJECT_LIST_REFRESH_INTERVAL = 10_000;

type UseProjectsStateArgs = {
  sessionId?: string;
  navigate: NavigateFunction;
  /** Subscription to the unified websocket event stream. */
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  isMobile: boolean;
  isSessionProcessing: IsSessionProcessing;
};

/**
 * Shape of the per-session sidebar delta (`kind: session_upserted`). It carries
 * everything needed to upsert one session row in place — no full project-list
 * snapshot is ever pushed.
 *
 * Produced on the wire by exactly one builder,
 * `server/modules/websocket/services/session-upsert-broadcast.service.ts`,
 * which both the on-disk sessions watcher and the chat run registry go through.
 */
type SessionUpsertedEvent = ServerEvent & {
  sessionId: string;
  providerSessionId?: string | null;
  provider: LLMProvider;
  session: ProjectSession;
  project: {
    projectId: string;
    path: string;
    fullPath: string;
    displayName: string;
    isStarred: boolean;
  } | null;
};

type FetchProjectsOptions = {
  showLoadingState?: boolean;
  /** Drop a polling response after its owning workspace unmounts. */
  isCurrent?: () => boolean;
};

type RegisterOptimisticSessionArgs = {
  sessionId: string;
  provider: LLMProvider;
  project: Project;
  summary?: string | null;
};

/**
 * Shape of `GET /api/providers/sessions/:sessionId` — the authoritative
 * session → owning-project resolution used when a `/session/<id>` URL points
 * at a session that is not present in the paginated project payloads.
 */
type SessionDetailsApiPayload = {
  data?: {
    sessionId?: string;
    provider?: string;
    summary?: string;
    createdAt?: string | null;
    lastActivity?: string | null;
    project?: {
      projectId?: string;
      path?: string;
      fullPath?: string;
      displayName?: string;
      isStarred?: boolean;
    } | null;
  };
};

type ProjectSessionPage = Pick<Project, 'sessions' | 'sessionMeta'>;

const DEFAULT_PROVIDER: LLMProvider = 'claude';

const serialize = (value: unknown) => JSON.stringify(value ?? null);

const getSessionProvider = (session: ProjectSession): LLMProvider => {
  const provider = session.__provider ?? session.provider;
  return typeof provider === 'string' && provider.trim()
    ? provider as LLMProvider
    : DEFAULT_PROVIDER;
};

const normalizeSessionProvider = (session: ProjectSession): ProjectSession => ({
  ...session,
  __provider: getSessionProvider(session),
});

const projectsHaveChanges = (
  prevProjects: Project[],
  nextProjects: Project[],
): boolean => {
  if (prevProjects.length !== nextProjects.length) {
    return true;
  }

  return nextProjects.some((nextProject, index) => {
    const prevProject = prevProjects[index];
    if (!prevProject) {
      return true;
    }

    return (
      nextProject.projectId !== prevProject.projectId ||
      nextProject.displayName !== prevProject.displayName ||
      nextProject.__hubBackendName !== prevProject.__hubBackendName ||
      nextProject.__hubBackendColor !== prevProject.__hubBackendColor ||
      nextProject.fullPath !== prevProject.fullPath ||
      Boolean(nextProject.isStarred) !== Boolean(prevProject.isStarred) ||
      serialize(nextProject.sessionMeta) !== serialize(prevProject.sessionMeta) ||
      serialize(nextProject.sessions) !== serialize(prevProject.sessions) ||
      serialize(nextProject.taskmaster) !== serialize(prevProject.taskmaster)
    );
  });
};

const mergeTaskMasterCache = (nextProjects: Project[], previousProjects: Project[]): Project[] => {
  if (previousProjects.length === 0) {
    return nextProjects;
  }

  // Keyed by `projectId` (the DB primary key) so caches stay correct across
  // renames and other mutations that might have changed the display name.
  const previousTaskMasterByProject = new Map(
    previousProjects
      .filter((project) => Boolean(project.taskmaster))
      .map((project) => [project.projectId, project.taskmaster]),
  );

  return nextProjects.map((project) => {
    const cachedTaskMasterInfo = previousTaskMasterByProject.get(project.projectId);
    if (!cachedTaskMasterInfo) {
      return project;
    }

    return {
      ...project,
      taskmaster: cachedTaskMasterInfo,
    };
  });
};

const getProjectSessions = (project: Project): ProjectSession[] => {
  return project.sessions ?? [];
};

const countLoadedProjectSessions = (project: Project): number => getProjectSessions(project).length;

/** Load every authenticated Hub server's projects and stamp each row with its owner. */
async function fetchProjectsFromEveryHubBackend(previous: Project[] = []): Promise<Project[]> {
  if (!isHubRuntime()) {
    const response = await api.projects();
    return await refreshExpandedSessionPages(previous, await response.json() as Project[]);
  }

  const backendsResponse = await api.hub.backends({ signal: AbortSignal.timeout(15_000) });
  if (!backendsResponse.ok) throw new Error(`Hub backend list failed (${backendsResponse.status})`);
  const payload = await backendsResponse.json() as { backends?: Array<{ id?: unknown; name?: unknown; color?: unknown }> };
  const backends = (payload.backends ?? []).filter((backend): backend is { id: string; name: string; color?: unknown; online?: boolean } =>
    typeof backend.id === 'string' && typeof backend.name === 'string',
  );
  const projectPages = await Promise.all(backends.map(async (backend) => {
    const color = typeof backend.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(backend.color) ? backend.color : undefined;
    try {
      const response = await api.projects(backend.id, { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`Project backend unavailable (${response.status})`);
      const projectsFromBackend = await response.json() as Project[];
      return await refreshExpandedSessionPages(previous.filter((project) => project.__hubBackendId === backend.id), projectsFromBackend.map((project) => ({
        ...project,
        __hubBackendId: backend.id,
        __hubBackendName: backend.name,
        __hubBackendColor: color,
        sessions: project.sessions?.map((session) => ({
          ...session,
          __hubBackendId: backend.id,
        })),
      })));
    } catch (error) {
      console.warn(`Could not load projects from Hub server ${backend.id}:`, error);
      return previous.filter((project) => project.__hubBackendId === backend.id).map((project) => ({ ...project, __hubBackendName: backend.name + (backend.online === false ? ' · 离线' : ' · 连接异常'), __hubBackendColor: color }));
    }
  }));
  const projects = projectPages.flat();
  for (const project of projects) {
    if (!project.__hubBackendId) continue;
    registerHubResourceBackend('project', project.projectId, project.__hubBackendId);
    for (const session of project.sessions ?? []) {
      registerHubResourceBackend('session', session.id, project.__hubBackendId);
    }
  }
  return projects;
}

const mergeSessionProviderLists = (baseSessions: ProjectSession[], additionalSessions: ProjectSession[]): ProjectSession[] => {
  const merged = [...baseSessions];
  const seenSessionIds = new Set(baseSessions.map((session) => String(session.id)));

  for (const session of additionalSessions) {
    const sessionId = String(session.id);
    if (seenSessionIds.has(sessionId)) {
      continue;
    }

    merged.push(session);
    seenSessionIds.add(sessionId);
  }

  return merged;
};

// A refresh is authoritative: never append old rows missing from the server.
// Re-fetch already expanded pages so pagination survives without reviving archives.
const refreshExpandedSessionPages = async (previous: Project[], incoming: Project[]): Promise<Project[]> => {
  const previousById = new Map(previous.map((project) => [project.projectId, project]));
  return Promise.all(incoming.map(async (project) => {
    const target = countLoadedProjectSessions(previousById.get(project.projectId) ?? project);
    let refreshed = project;
    while (refreshed.sessionMeta?.hasMore && countLoadedProjectSessions(refreshed) < target) {
      const offset = countLoadedProjectSessions(refreshed);
      const response = await api.projectSessions(project.projectId, { limit: Math.min(100, target - offset), offset }, {
        hubBackendId: project.__hubBackendId,
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`Project session refresh failed (${response.status})`);
      const page = await response.json() as ProjectSessionPage;
      const sessions = mergeSessionProviderLists(refreshed.sessions ?? [], (page.sessions ?? []).map((session) => ({
        ...session,
        ...(project.__hubBackendId ? { __hubBackendId: project.__hubBackendId } : {}),
      })));
      refreshed = { ...refreshed, sessions, sessionMeta: page.sessionMeta };
      if (sessions.length <= offset) break;
    }
    return refreshed;
  }));
};

const mergeProjectSessionPage = (
  existingProject: Project,
  sessionsPage: ProjectSessionPage,
): Project => {
  const mergedProject: Project = {
    ...existingProject,
    sessions: mergeSessionProviderLists(existingProject.sessions ?? [], sessionsPage.sessions ?? []),
  };

  const totalSessions = Number(sessionsPage.sessionMeta?.total ?? existingProject.sessionMeta?.total ?? 0);
  mergedProject.sessionMeta = {
    ...existingProject.sessionMeta,
    ...sessionsPage.sessionMeta,
    total: totalSessions,
    hasMore: countLoadedProjectSessions(mergedProject) < totalSessions,
  };

  return mergedProject;
};

const getSessionAliasIds = (event: SessionUpsertedEvent): Set<string> => {
  const ids = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== 'string') {
      return;
    }

    const trimmed = value.trim();
    if (trimmed) {
      ids.add(trimmed);
    }
  };

  add(event.sessionId);
  add(event.providerSessionId);
  add(event.session?.id);

  return ids;
};

/**
 * Upserts one session into a project's normalized session list.
 *
 * Existing rows are updated in place (summary/lastActivity changes from the
 * watcher); new rows are prepended since the watcher only fires for sessions
 * with fresh activity. `sessionMeta.total` grows only on insert.
 */
const upsertSessionIntoProject = (project: Project, event: SessionUpsertedEvent): Project => {
  const sessions = project.sessions ?? [];
  const aliasIds = getSessionAliasIds(event);
  const normalizedSession: ProjectSession = {
    ...event.session,
    id: event.sessionId,
    __provider: event.provider,
  };
  const existingIndex = sessions.findIndex((session) => aliasIds.has(String(session.id)));

  let nextSessions: ProjectSession[];
  let inserted = false;
  if (existingIndex >= 0) {
    let changed = false;
    nextSessions = [];

    for (const [index, session] of sessions.entries()) {
      if (index === existingIndex) {
        const updated = { ...session, ...normalizedSession };
        // Never let a later upsert that carries an empty summary blank out a
        // title we already have. Fresh sessions momentarily broadcast an empty
        // custom_name before the disk indexer fills it in, which would
        // otherwise flash the row back to the "New session" placeholder.
        if (!normalizedSession.summary?.trim() && session.summary?.trim()) {
          updated.summary = session.summary;
        }
        if (serialize(session) !== serialize(updated)) {
          changed = true;
        }
        nextSessions.push(updated);
        continue;
      }

      if (aliasIds.has(String(session.id))) {
        changed = true;
        continue;
      }

      nextSessions.push(session);
    }

    if (!changed) {
      return project;
    }
  } else {
    nextSessions = [normalizedSession, ...sessions];
    inserted = true;
  }

  const next: Project = { ...project, sessions: nextSessions };
  if (inserted) {
    const total = Number(project.sessionMeta?.total ?? 0) + 1;
    next.sessionMeta = {
      ...project.sessionMeta,
      total,
      hasMore: countLoadedProjectSessions(next) < total,
    };
  }

  return next;
};

const projectFromRegistration = (project: Project): Project => ({
  projectId: project.projectId,
  path: project.path || project.fullPath,
  fullPath: project.fullPath || project.path || '',
  displayName: project.displayName,
  isStarred: project.isStarred,
  sessions: project.sessions ?? [],
  sessionMeta: project.sessionMeta ?? { hasMore: false, total: countLoadedProjectSessions(project) },
  taskmaster: project.taskmaster,
});

const removeSessionFromProject = (project: Project, sessionIdToDelete: string): Project => {
  const sessions = project.sessions ?? [];
  const nextSessions = sessions.filter((session) => session.id !== sessionIdToDelete);
  if (nextSessions.length === sessions.length) {
    return project;
  }

  const updatedProject: Project = {
    ...project,
    sessions: nextSessions,
  };

  const totalSessions = Math.max(0, Number(project.sessionMeta?.total ?? 0) - 1);
  updatedProject.sessionMeta = {
    ...project.sessionMeta,
    total: totalSessions,
    hasMore: countLoadedProjectSessions(updatedProject) < totalSessions,
  };

  return updatedProject;
};

// Writes a confirmed rename onto the matching sidebar row. Returns the same
// project when it holds no such row, or the row already carries that title, so
// the sidebar list does not re-render for projects the rename did not touch.
const renameSessionInProject = (project: Project, sessionIdToRename: string, summary: string): Project => {
  const sessions = project.sessions ?? [];
  const existingIndex = sessions.findIndex((session) => session.id === sessionIdToRename);
  if (existingIndex < 0 || sessions[existingIndex].summary === summary) {
    return project;
  }

  const nextSessions = [...sessions];
  nextSessions[existingIndex] = { ...sessions[existingIndex], summary };
  return { ...project, sessions: nextSessions };
};

const VALID_TABS: Set<string> = new Set(['chat', 'files', 'git', 'tasks', 'browser']);

const isValidTab = (tab: string): tab is AppTab => {
  return VALID_TABS.has(tab) || tab.startsWith('plugin:');
};

const readPersistedTab = (): AppTab => {
  try {
    const stored = localStorage.getItem('activeTab');
    if (stored && isValidTab(stored)) {
      return stored as AppTab;
    }
  } catch {
    // localStorage unavailable
  }
  return 'chat';
};

export function useProjectsState({
  sessionId,
  navigate,
  subscribe,
  isMobile,
  isSessionProcessing,
}: UseProjectsStateArgs) {
  const [serverProjects, setProjects] = useState<Project[]>([]);
  const optimisticResources = useOptimisticResources();
  const projects = useMemo(() => projectOptimisticResources(serverProjects, optimisticResources), [serverProjects, optimisticResources]);
  const [selectedProject, setSelectedProject] = useState<Project | null>(null);
  const [selectedSession, setSelectedSession] = useState<ProjectSession | null>(null);
  const [activeTab, setActiveTab] = useState<AppTab>(readPersistedTab);

  useEffect(() => {
    try {
      localStorage.setItem('activeTab', activeTab);
    } catch {
      // Silently ignore storage errors
    }
  }, [activeTab]);

  // Mobile launches reveal the project drawer once; subsequent navigation controls dismissal.
  const [sidebarOpen, setSidebarOpen] = useState(isMobile);
  const [isLoadingProjects, setIsLoadingProjects] = useState(true);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState('agents');
  const [externalMessageUpdate, setExternalMessageUpdate] = useState(0);
  /**
   * `newSessionTrigger` is an explicit, monotonic intent signal for user-driven
   * New Session actions.
   *
   * It exists because `handleNewSession` can be invoked while the app is already in
   * the same visible state (`selectedSession === null`, `activeTab === 'chat'`,
   * route already `/`). In that case, React/router updates are idempotent and no
   * downstream reset logic runs.
   *
   * Usage across the codebase:
   * 1) Produced here in `handleNewSession` via increment (always changes).
   * 2) Returned from this hook and threaded through:
   *    useProjectsState -> ProjectWorkspaceRoute -> WorkspaceMain -> ChatInterface.
   * 3) Consumed in `useChatSessionState` as an effect dependency to forcibly clear
   *    chat-local state (`currentSessionId`, pending draft message, streaming flags,
   *    pending session storage keys, pagination/scroll artifacts).
   *
   * Keeping this signal dedicated avoids coupling resets to unrelated counters/events
   * (for example websocket/project refresh updates) that could cause accidental resets.
   */
  const [newSessionTrigger, setNewSessionTrigger] = useState(0);

  /**
   * Guards the one-time mount fetch below. `fetchProjects` is stable, so the
   * effect only ever re-runs because StrictMode remounts the tree in
   * development — and each extra run costs a full `/api/projects`, which
   * re-scans every provider transcript on the server and re-broadcasts the
   * sidebar's loading progress. Two overlapping scans finish far enough apart
   * that the progress bar replayed from zero, showing the loading screen twice
   * on every refresh.
   */
  const mountFetchStartedRef = useRef(false);
  /**
   * Ref mirrors for state the websocket subscription handler needs.
   *
   * The subscription is registered once (per `subscribe` identity) and events
   * are dispatched synchronously outside React's render cycle, so the handler
   * must read the latest values through refs instead of stale closures —
   * re-subscribing on every state change would risk missing events.
   */
  const selectedSessionRef = useRef(selectedSession);
  useLayoutEffect(() => { selectedSessionRef.current = selectedSession; }, [selectedSession]);
  const selectedProjectRef = useRef(selectedProject);
  useLayoutEffect(() => { selectedProjectRef.current = selectedProject; }, [selectedProject]);
  const projectsRef = useRef(serverProjects);
  useLayoutEffect(() => { projectsRef.current = serverProjects; }, [serverProjects]);
  const sessionIdRef = useRef(sessionId);
  useLayoutEffect(() => { sessionIdRef.current = sessionId; }, [sessionId]);
  /** URL session id whose backend lookup already ran (or is in flight) — one attempt per id. */
  const sessionLookupRef = useRef<string | null>(null);
  /**
   * Generation of the newest `/api/projects` request. Several independent
   * triggers call refreshProjectsSilently (a rename, a service-worker
   * notification, the worktrees view), and the server re-synchronizes sessions
   * before responding, so an older response can land last. Applying it would
   * revert the project list and — since the selected copy is derived from the
   * same payload — the workspace header and document title.
   */
  const projectsRequestIdRef = useRef(0);
  // Background ticks skip initial, explicit and websocket-triggered scans already in flight.
  const projectsFetchInFlightRef = useRef(0);

  useEffect(() => {
    sessionLookupRef.current = null;
  }, [sessionId]);

  const fetchProjects = useCallback(async ({ showLoadingState = true, isCurrent }: FetchProjectsOptions = {}) => {
    // Claimed before the request starts and read again in `finally`, so the
    // loading flag is only ever cleared by the response that actually wrote
    // `projects`.
    const requestId = (projectsRequestIdRef.current += 1);
    projectsFetchInFlightRef.current += 1;

    try {
      if (showLoadingState) {
        setIsLoadingProjects(true);
      }
      const projectData = await fetchProjectsFromEveryHubBackend(projectsRef.current);

      if (projectsRequestIdRef.current !== requestId || isCurrent?.() === false) {
        return;
      }

      setProjects((prevProjects) => {
        const projectsWithTaskMaster = mergeTaskMasterCache(projectData, prevProjects);
        const mergedProjects = projectsWithTaskMaster;

        if (prevProjects.length === 0) {
          return mergedProjects;
        }

        return projectsHaveChanges(prevProjects, mergedProjects)
          ? mergedProjects
          : prevProjects;
      });

      // `selectedProject` is a denormalized copy of one row of `projects`, so a
      // refresh that only writes `projects` leaves the workspace header and the
      // document title showing stale metadata — visible after a project rename,
      // which reaches this path via paletteOps.refreshProjects. Re-merging here
      // keeps the copy in step; mergeProjectSelectionMetadata returns the same
      // object when nothing workspace-visible changed, so the main region does
      // not re-render on unrelated refreshes.
      setSelectedProject((previousProject) => {
        if (!previousProject) {
          return previousProject;
        }

        const refreshedProject = projectData.find(
          (project) => project.projectId === previousProject.projectId,
        );
        return refreshedProject
          ? mergeProjectSelectionMetadata(previousProject, refreshedProject)
          : previousProject;
      });
    } catch (error) {
      if (isCurrent?.() !== false) console.error('Error fetching projects:', error);
    } finally {
      projectsFetchInFlightRef.current -= 1;
      // Only the newest request clears the flag, and it clears it whether or not
      // it asked for the spinner, because by now it has written the list.
      //
      // A superseded response must leave the spinner up: it returned above
      // without touching `projects`, so clearing here would render the sidebar's
      // "No projects found" empty state over the still-empty initial list until
      // the newest response lands. Anything that refreshes during the first load
      // — the websocket's reconnect re-sync, a command-palette refresh, React's
      // StrictMode double-mount — supersedes the initial fetch and used to
      // trigger exactly that flash.
      if (projectsRequestIdRef.current === requestId && isCurrent?.() !== false) {
        setIsLoadingProjects(false);
      }
    }
  }, []);

  const refreshProjectsSilently = useCallback(async () => {
    // Keep chat view stable while still syncing sidebar/session metadata in background.
    await fetchProjects({ showLoadingState: false });
  }, [fetchProjects]);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      if (!stopped) timer = setTimeout(() => { void poll(); }, PROJECT_LIST_REFRESH_INTERVAL);
    };
    const poll = async () => {
      try {
        if (document.visibilityState === 'hidden' || navigator.onLine === false || projectsFetchInFlightRef.current > 0) return;
        await fetchProjects({ showLoadingState: false, isCurrent: () => !stopped });
      } finally {
        schedule();
      }
    };
    // Browsers throttle hidden-tab timers; resume immediately instead of waiting
    // for a delayed tick. Share the in-flight guard with periodic refreshes.
    const resume = () => {
      if (document.visibilityState === 'hidden' || navigator.onLine === false || projectsFetchInFlightRef.current > 0) return;
      clearTimeout(timer);
      void poll();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    window.addEventListener('online', resume);
    schedule();
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('focus', resume);
      window.removeEventListener('online', resume);
    };
  }, [fetchProjects]);

  const registerOptimisticSession = useCallback(({
    sessionId: newSessionId,
    provider,
    project,
    summary,
  }: RegisterOptimisticSessionArgs) => {
    if (!newSessionId || !project?.projectId) {
      return;
    }

    const now = new Date().toISOString();
    const optimisticSession: ProjectSession = {
      id: newSessionId,
      summary: summary ?? '',
      messageCount: 0,
      createdAt: now,
      created_at: now,
      updated_at: now,
      lastActivity: now,
      __provider: provider,
      __projectId: project.projectId,
    };
    // A purely local record that reuses the wire shape to feed
    // `upsertSessionIntoProject`; it is never dispatched onto the socket. It
    // deliberately carries no `providerSessionId` — the row was created moments
    // ago by `POST /api/providers/sessions` and the provider has not reported
    // an id yet, so there is nothing truthful to put there.
    const upsert: SessionUpsertedEvent = {
      kind: 'session_upserted',
      sessionId: newSessionId,
      provider,
      session: optimisticSession,
      project: {
        projectId: project.projectId,
        path: project.path || project.fullPath,
        fullPath: project.fullPath || project.path || '',
        displayName: project.displayName,
        isStarred: Boolean(project.isStarred),
      },
      timestamp: now,
    };

    setProjects((previousProjects) => {
      const existingProject = previousProjects.find((candidate) => candidate.projectId === project.projectId);
      if (!existingProject) {
        return [upsertSessionIntoProject(projectFromRegistration(project), upsert), ...previousProjects];
      }

      const updatedProject = upsertSessionIntoProject(existingProject, upsert);
      if (updatedProject === existingProject) {
        return previousProjects;
      }

      return previousProjects.map((candidate) =>
        candidate.projectId === existingProject.projectId ? updatedProject : candidate,
      );
    });

    setSelectedSession((previousSession) => (
      previousSession?.id === newSessionId
        ? { ...previousSession, ...optimisticSession }
        : optimisticSession
    ));
  }, []);

  // Hydrates TaskMaster details for the given `projectId`. The project
  // identifier comes directly from the DB-driven /api/projects response.
  const hydrateProjectTaskMaster = useCallback(async (projectId: string) => {
    if (!projectId) {
      return;
    }

    try {
      const response = await api.projectTaskmaster(projectId);
      if (!response.ok) {
        return;
      }

      const data = (await response.json()) as { taskmaster?: Project['taskmaster'] };
      const taskMasterInfo = data.taskmaster;
      if (!taskMasterInfo) {
        return;
      }

      setProjects((previousProjects) =>
        previousProjects.map((project) =>
          project.projectId === projectId
            ? { ...project, taskmaster: taskMasterInfo }
            : project,
        ),
      );

      setSelectedProject((previousProject) => {
        if (!previousProject || previousProject.projectId !== projectId) {
          return previousProject;
        }

        return {
          ...previousProject,
          taskmaster: taskMasterInfo,
        };
      });
    } catch (error) {
      console.error(`Error fetching TaskMaster info for project ${projectId}:`, error);
    }
  }, []);

  const openSettings = useCallback((tab = 'tools') => {
    setSettingsInitialTab(tab);
    setShowSettings(true);
  }, []);

  useEffect(() => {
    if (mountFetchStartedRef.current) {
      return;
    }

    mountFetchStartedRef.current = true;
    void fetchProjects();
  }, [fetchProjects]);

  useEffect(() => {
    if (!selectedProject?.projectId) {
      return;
    }

    // eslint-disable-next-line react/set-state-in-effect -- The navigation/bootstrap effect coordinates backend hydration with stable URL selection.
    void hydrateProjectTaskMaster(selectedProject.projectId);
  }, [hydrateProjectTaskMaster, selectedProject?.projectId]);

  // Auto-select the project when there is only one, so the user lands on the new session page
  useEffect(() => {
    if (!isLoadingProjects && projects.length === 1 && !selectedProject && !sessionId) {
      // eslint-disable-next-line react/set-state-in-effect -- The navigation/bootstrap effect coordinates backend hydration with stable URL selection.
      setSelectedProject(projects[0]);
    }
  }, [isLoadingProjects, projects, selectedProject, sessionId]);

  // Realtime sidebar updates. The backend pushes per-session deltas
  // (`session_upserted`) instead of full project snapshots, so each event is
  // a keyed upsert that can never clobber unrelated client state — no
  // "suppress updates while a run is active" protection is needed anymore.
  useEffect(() => {
    const handleEvent = (event: ServerEvent) => {
      if(event.kind==='session_list_state_changed' || event.kind==='project_list_state_changed'){
        void refreshProjectsSilently();return;
      }
      // The project list is maintained purely by incremental `session_upserted`
      // deltas, so anything that happened while the socket was down is missing
      // from it until something else forces a refresh. Chat re-syncs itself on
      // this event; the sidebar has to as well.
      if (event.kind === 'websocket_reconnected') {
        void refreshProjectsSilently();
        return;
      }

      // Scans run independently on multiple backends; their counters are not
      // a combined startup progress and must not repaint the workspace.
      if (event.kind === 'loading_progress') return;

      if (event.kind !== 'session_upserted') {
        return;
      }

      const upsert = event as SessionUpsertedEvent;
      if (!upsert.sessionId || !upsert.session) {
        return;
      }
      const eventBackendId = (event as { __hubBackendId?: string }).__hubBackendId;
      if (eventBackendId) {
        registerHubResourceBackend('session', upsert.sessionId, eventBackendId);
        if (upsert.project?.projectId) {
          registerHubResourceBackend('project', upsert.project.projectId, eventBackendId);
        }
      }

      // The transcript of the currently viewed session changed on disk while
      // no run is active here (e.g. edited from another client or the CLI):
      // signal the chat view to reload its messages.
      const currentSelectedSession = selectedSessionRef.current;
      if (
        currentSelectedSession
        && upsert.sessionId === currentSelectedSession.id
        && !isSessionProcessing(upsert.sessionId)
      ) {
        setExternalMessageUpdate((prev) => prev + 1);
      }

      setProjects((previousProjects) => {
        const targetProjectId = upsert.project?.projectId;
        const existingProject = previousProjects.find((project) =>
          targetProjectId ? project.projectId === targetProjectId : getProjectSessions(project).some((session) => session.id === upsert.sessionId),
        );

        if (!existingProject) {
          // First session of a project this client has never seen: create the
          // project entry from the event payload.
          if (!upsert.project) {
            return previousProjects;
          }

          const newProject: Project = {
            projectId: upsert.project.projectId,
            path: upsert.project.path,
            fullPath: upsert.project.fullPath,
            displayName: upsert.project.displayName,
            isStarred: upsert.project.isStarred,
            sessions: [],
            sessionMeta: { hasMore: false, total: 0 },
          } as Project;

          const projectWithBackend = { ...newProject, __hubBackendId: eventBackendId };
          return [...previousProjects, upsertSessionIntoProject(projectWithBackend, {
            ...upsert,
            session: { ...upsert.session, __hubBackendId: eventBackendId },
          })];
        }

        const updatedProject = upsertSessionIntoProject(existingProject, {
          ...upsert,
          session: { ...upsert.session, __hubBackendId: existingProject.__hubBackendId },
        });
        if (updatedProject === existingProject) {
          return previousProjects;
        }

        return previousProjects.map((project) =>
          project.projectId === existingProject.projectId ? updatedProject : project,
        );
      });

      // Session-list changes belong to the sidebar's `projects` collection.
      // Only propagate workspace metadata changes to the selected project so
      // a background session upsert does not wake the main content tree.
      setSelectedProject((previousProject) => {
        if (!previousProject || !upsert.project) {
          return previousProject;
        }
        if (previousProject.projectId !== upsert.project.projectId) {
          return previousProject;
        }
        return mergeProjectSelectionMetadata(previousProject, upsert.project);
      });

      const aliasedSelectedSessionId =
        typeof upsert.providerSessionId === 'string' && upsert.providerSessionId !== upsert.sessionId
          ? upsert.providerSessionId
          : null;
      if (!aliasedSelectedSessionId) {
        return;
      }

      const normalizedSelectedSession: ProjectSession = {
        ...upsert.session,
        id: upsert.sessionId,
        __provider: upsert.provider,
        __projectId: upsert.project?.projectId ?? currentSelectedSession?.__projectId,
      };

      setSelectedSession((previousSession) => {
        if (previousSession?.id !== aliasedSelectedSessionId) {
          return previousSession;
        }

        return {
          ...previousSession,
          ...normalizedSelectedSession,
        };
      });

      if (sessionId === aliasedSelectedSessionId) {
        navigate(`/session/${upsert.sessionId}`);
      }
    };

    return subscribe(handleEvent);
  }, [isSessionProcessing, navigate, refreshProjectsSilently, sessionId, subscribe]);

  useEffect(() => {
    if (!sessionId) {
      return;
    }

    // Project membership is resolved through `projectId` after the migration.
    for (const project of projects) {
      const match = project.sessions?.find((session) => session.id === sessionId);
      if (match) {
        const normalizedSession = normalizeSessionProvider(match);
        const shouldUpdateProject = selectedProject?.projectId !== project.projectId;
        const shouldUpdateSession =
          selectedSession?.id !== sessionId || selectedSession.__provider !== normalizedSession.__provider;

        if (shouldUpdateProject) {
          // eslint-disable-next-line react/set-state-in-effect -- The navigation/bootstrap effect coordinates backend hydration with stable URL selection.
          setSelectedProject(project);
        }
        if (shouldUpdateSession) {
          setSelectedSession(normalizedSession);
        }
        return;
      }
    }

    if (selectedSession?.id === sessionId) {
      return;
    }

    // Session id is in the URL but not present on any loaded project payload.
    // The payloads are paginated (only each project's first session page is
    // loaded), so this is normal for deep links to older sessions. Never guess
    // the owning project from local state — that used to bind the session to
    // whatever project happened to be selected. Ask the backend instead; one
    // lookup per URL id.
    if (sessionLookupRef.current === sessionId) {
      return;
    }
    sessionLookupRef.current = sessionId;

    void (async () => {
      let details: SessionDetailsApiPayload['data'] | null = null;
      try {
        const response = await api.sessionDetails(sessionId);
        if (response.ok) {
          const payload = (await response.json()) as SessionDetailsApiPayload;
          details = payload.data ?? null;
        }
      } catch (error) {
        console.error(`Error resolving session ${sessionId}:`, error);
      }

      // The user navigated elsewhere while the lookup was in flight.
      if (sessionIdRef.current !== sessionId) {
        return;
      }

      if (!details) {
        setSelectedSession(null);
        setSelectedProject(null);
        navigate('/', { replace: true });
        return;
      }

      if (typeof details.sessionId === 'string' && details.sessionId && details.sessionId !== sessionId) {
        navigate(`/session/${details.sessionId}`, { replace: true });
        return;
      }

      const resolvedProjectId = details.project?.projectId;
      if (resolvedProjectId) {
        setSelectedProject((previousProject) => {
          if (previousProject?.projectId === resolvedProjectId) {
            return previousProject;
          }

          const loadedProject = projectsRef.current.find(
            (candidate) => candidate.projectId === resolvedProjectId,
          );
          if (loadedProject) {
            return loadedProject;
          }

          // Owning project is not in the active project list (e.g. archived):
          // synthesize a minimal entry so the chat view still gets its paths.
          return {
            projectId: resolvedProjectId,
            __hubBackendId: getHubResourceBackend('project', resolvedProjectId) ?? undefined,
            path: details.project?.path ?? details.project?.fullPath ?? '',
            fullPath: details.project?.fullPath ?? details.project?.path ?? '',
            displayName: details.project?.displayName ?? '',
            isStarred: Boolean(details.project?.isStarred),
            sessions: [],
            sessionMeta: { hasMore: false, total: 0 },
          };
        });
      }

      const resolvedSession: ProjectSession = {
        id: sessionId,
        summary: details.summary ?? '',
        createdAt: details.createdAt ?? undefined,
        lastActivity: details.lastActivity ?? undefined,
        __provider:
          typeof details.provider === 'string' && details.provider.trim()
            ? (details.provider as LLMProvider)
            : readSelectedProvider(),
        __projectId: resolvedProjectId,
      };

      setSelectedSession((previousSession) =>
        previousSession?.id === sessionId
          ? { ...previousSession, ...resolvedSession }
          : resolvedSession,
      );
    })();
  }, [navigate, sessionId, projects, selectedProject, selectedSession?.id, selectedSession?.__provider]);

  const handleProjectSelect = useCallback(
    (project: Project) => {
      setSelectedProject(project);
      setSelectedSession(null);
      navigate('/');

      if (isMobile) {
        setSidebarOpen(false);
      }
    },
    [isMobile, navigate],
  );

  const handleSessionSelect = useCallback(
    (session: ProjectSession) => {
      const sessionProject = projects.find((project) =>
        project.projectId === session.__projectId
        || project.sessions?.some((candidate) => candidate.id === session.id),
      );
      const backendId = session.__hubBackendId ?? sessionProject?.__hubBackendId;
      if (backendId) registerHubResourceBackend('session', session.id, backendId);
      if (sessionProject) setSelectedProject(sessionProject);
      setSelectedSession(session);

      if (activeTab === 'tasks' || activeTab === 'browser') {
        setActiveTab('chat');
      }

      if (isMobile) {
        // Sessions are tagged with the owning project's DB `projectId` when
        // picked from the sidebar (see useSidebarController); compare against
        // the current selection's `projectId` so we know whether to collapse
        // the sidebar after navigation.
        const sessionProjectId = session.__projectId;
        const currentProjectId = selectedProject?.projectId;

        if (sessionProjectId !== currentProjectId) {
          setSidebarOpen(false);
        }
      }

      navigate(`/session/${session.id}`);
    },
    [activeTab, isMobile, navigate, projects, selectedProject?.projectId],
  );

  const handleNewSession = useCallback(
    (project: Project) => {
      // An explicit new conversation must not restore an earlier unsent project draft.
      writeDraftText(`project:${project.projectId}`, '');
      setSelectedProject(project);
      setSelectedSession(null);
      setActiveTab('chat');
      setNewSessionTrigger((previous) => previous + 1);
      navigate('/');

      if (isMobile) {
        setSidebarOpen(false);
      }
    },
    [isMobile, navigate],
  );

  useCodexSessionShortcut(projects,isLoadingProjects,project=>{setShowSettings(false);handleNewSession(project);});

  const handleSessionDelete = useCallback(
    (sessionIdToDelete: string) => {
      if (selectedSession?.id === sessionIdToDelete) {
        setSelectedSession(null);
        navigate('/');
      }

      setProjects((prevProjects) =>
        prevProjects.map((project) => removeSessionFromProject(project, sessionIdToDelete)),
      );
    },
    [navigate, selectedSession?.id],
  );

  const handleSidebarRefresh = useCallback(async () => {
    try {
      const freshProjects = await fetchProjectsFromEveryHubBackend(projectsRef.current);
      const projectsWithTaskMaster = mergeTaskMasterCache(freshProjects, projects);
      const mergedProjects = projectsWithTaskMaster;

      setProjects((prevProjects) =>
        projectsHaveChanges(prevProjects, mergedProjects) ? mergedProjects : prevProjects,
      );

      if (!selectedProject) {
        return;
      }

      const refreshedProject = mergedProjects.find((project) => project.projectId === selectedProject.projectId);
      if (!refreshedProject) {
        return;
      }

      setSelectedProject((previousProject) => (
        previousProject?.projectId === refreshedProject.projectId
          ? mergeProjectSelectionMetadata(previousProject, refreshedProject)
          : previousProject
      ));

      if (!selectedSession) {
        return;
      }

      const refreshedSession = getProjectSessions(refreshedProject).find(
        (session) => session.id === selectedSession.id,
      );

      if (refreshedSession) {
        // Keep provider metadata stable when refreshed payload doesn't include __provider.
        const normalizedRefreshedSession =
          refreshedSession.__provider || !selectedSession.__provider
            ? refreshedSession
            : { ...refreshedSession, __provider: selectedSession.__provider };

        if (serialize(normalizedRefreshedSession) !== serialize(selectedSession)) {
          setSelectedSession(normalizedRefreshedSession);
        }
      }
    } catch (error) {
      console.error('Error refreshing sidebar:', error);
    }
  }, [projects, selectedProject, selectedSession]);

  /**
   * Persists a new title for one session and writes it onto both local copies
   * — the sidebar row in `projects` and the workspace header's `selectedSession`
   * — the moment the backend confirms. The rename route only updates the DB; it
   * does not broadcast a `session_upserted`, so nothing else would refresh the
   * header. Patching in place rather than refetching also keeps every session
   * page the sidebar has loaded past the first. The sidebar's Conversations
   * list folds the new title in from `projects` itself.
   *
   * Resolves `false` when the backend refused the rename; transport errors
   * propagate so the caller can tell the two apart, as the sidebar does.
   */
  const renameSession = useCallback(async (sessionIdToRename: string, summary: string): Promise<boolean> => {
    const trimmed = summary.trim();
    if (!trimmed) {
      return false;
    }

    let refused = false;
    try {
      await mutateOptimistically('session', sessionIdToRename, { title: trimmed }, async () => {
        const response = await api.renameSession(sessionIdToRename, trimmed);
        if (!response.ok) { refused = true; console.error('[Workspace] Failed to rename session:', response.status); throw new Error('Rename refused'); }

    setProjects((previousProjects) => {
      let changed = false;
      const nextProjects = previousProjects.map((project) => {
        const renamedProject = renameSessionInProject(project, sessionIdToRename, trimmed);
        if (renamedProject !== project) {
          changed = true;
        }
        return renamedProject;
      });
      return changed ? nextProjects : previousProjects;
    });

    setSelectedSession((previousSession) => {
      if (previousSession?.id !== sessionIdToRename || previousSession.summary === trimmed) {
        return previousSession;
      }
      // A session opened from a Conversations search hit carries the one-shot
      // jump target the chat reads off every new `selectedSession` identity.
      // Leave it behind, or the rename would scroll the transcript back to the
      // matched message and flash the search highlight again.
      const { __searchTargetSnippet: _snippet, __searchTargetTimestamp: _timestamp, ...session } = previousSession;
      return { ...session, summary: trimmed };
    });

      });
    } catch (error) { if (refused) return false; throw error; }
    return true;
  }, []);

  const loadMoreProjectSessions = useCallback(async (projectId: string) => {
    const project = projects.find((candidate) => candidate.projectId === projectId);
    if (!project) {
      return;
    }

    const loadedCount = countLoadedProjectSessions(project);
    const totalCount = Number(project.sessionMeta?.total ?? 0);
    if (totalCount > 0 && loadedCount >= totalCount) {
      return;
    }

    const response = await api.projectSessions(projectId, {
      limit: 20,
      offset: loadedCount,
    });

    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as { error?: string | { message?: string } };
      const errorPayload = payload.error;
      const message =
        typeof errorPayload === 'string'
          ? errorPayload
          : errorPayload && typeof errorPayload === 'object' && errorPayload.message
            ? errorPayload.message
            : `Failed to load more sessions for project ${projectId}`;
      throw new Error(message);
    }

    const sessionsPage = (await response.json()) as ProjectSessionPage;
    if (project.__hubBackendId) {
      sessionsPage.sessions = sessionsPage.sessions?.map((session) => ({
        ...session,
        __hubBackendId: project.__hubBackendId,
      }));
      for (const session of sessionsPage.sessions ?? []) {
        registerHubResourceBackend('session', session.id, project.__hubBackendId);
      }
    }

    setProjects((previousProjects) =>
      previousProjects.map((candidate) => {
        if (candidate.projectId !== projectId) {
          return candidate;
        }

        return mergeProjectSessionPage(candidate, sessionsPage);
      }),
    );
  }, [projects]);

  // `projectId` is the DB identifier passed from the sidebar's delete flow
  // after the migration away from folder-derived project names.
  const handleProjectDelete = useCallback(
    (projectId: string) => {
      if (selectedProject?.projectId === projectId) {
        setSelectedProject(null);
        setSelectedSession(null);
        navigate('/');
      }

      setProjects((prevProjects) => prevProjects.filter((project) => project.projectId !== projectId));
    },
    [navigate, selectedProject?.projectId],
  );

  const sidebarSharedProps = useMemo(
    () => ({
      projects,
      selectedProject,
      selectedSession: selectedSession && optimisticResources.get(`session:${selectedSession.id}`)?.title ? { ...selectedSession, summary: optimisticResources.get(`session:${selectedSession.id}`)!.title } : selectedSession,
      onProjectSelect: handleProjectSelect,
      onSessionSelect: handleSessionSelect,
      onNewSession: handleNewSession,
      onSessionDelete: handleSessionDelete,
      onLoadMoreSessions: loadMoreProjectSessions,
      onProjectDelete: handleProjectDelete,
      isLoading: isLoadingProjects,
      loadingProgress: null,
      onRefresh: handleSidebarRefresh,
      onShowSettings: () => setShowSettings(true),
      showSettings,
      settingsInitialTab,
      onCloseSettings: () => setShowSettings(false),
      isMobile,
    }),
    [
      optimisticResources,
      handleNewSession,
      handleProjectDelete,
      handleProjectSelect,
      handleSessionDelete,
      loadMoreProjectSessions,
      handleSessionSelect,
      handleSidebarRefresh,
      isLoadingProjects,
      isMobile,
      projects,
      settingsInitialTab,
      selectedProject,
      selectedSession,
      showSettings,
    ],
  );

  return {
    projects,
    selectedProject,
    selectedSession: selectedSession && optimisticResources.get(`session:${selectedSession.id}`)?.title ? { ...selectedSession, summary: optimisticResources.get(`session:${selectedSession.id}`)!.title } : selectedSession,
    activeTab,
    sidebarOpen,
    isLoadingProjects,
    showSettings,
    settingsInitialTab,
    externalMessageUpdate,
    newSessionTrigger,
    setActiveTab,
    setSidebarOpen,
    setShowSettings,
    openSettings,
    fetchProjects,
    refreshProjectsSilently,
    registerOptimisticSession,
    sidebarSharedProps,
    handleProjectSelect,
    handleSessionSelect,
    handleNewSession,
    handleSessionDelete,
    loadMoreProjectSessions,
    handleProjectDelete,
    handleSidebarRefresh,
    renameSession,
  };
}
