import { measureMessageResponse, recordMessageTraffic,recordUnmeasuredTraffic,IS_PLATFORM,getHubStorageKey,getHubBackendId,isHubRuntime,getHubRequestBackend,getHubResourceBackend,registerHubResourceBackend,withHubBackendUrl } from '@/shared/utils';
import type { HubBackupSettings, SessionListState } from '@/shared/types';
import { expireAuthSession, getAuthTokenStorageKey, getStoredAuthToken, storeAuthToken } from '@/shared/authToken';
import { readVoiceConfig, voiceConfigHeaders } from '@/shared/voiceConfig';

// Headers are a plain record rather than the full `HeadersInit` union so the
// defaults below can be merged with a caller's headers by spreading.
export type ApiRequestOptions = Omit<RequestInit, 'headers'> & {
  headers?: Record<string, string>;
  /** Route this request to a specific Hub backend (used by cross-server aggregation). */
  hubBackendId?: string;
};

// Utility function for authenticated API calls
export const authenticatedFetch = (
  url: string,
  options: ApiRequestOptions = {},
): Promise<Response> => {
  const { hubBackendId: requestedBackendId, ...requestOptions } = options;
  const hubBackendId = requestedBackendId ?? getHubRequestBackend(url, requestOptions.body) ?? getHubBackendId();
  const token = getStoredAuthToken(hubBackendId);

  const defaultHeaders: Record<string, string> = {};

  // Only set Content-Type for non-FormData requests
  if (!(requestOptions.body instanceof FormData)) {
    defaultHeaders['Content-Type'] = 'application/json';
  }

  if (!IS_PLATFORM && token) {
    defaultHeaders['Authorization'] = `Bearer ${token}`;
  }
  if (hubBackendId) defaultHeaders['X-CloudCLI-Backend'] = hubBackendId;

  const requestUrl=withHubBackendUrl(url,hubBackendId);
  const startedAt=performance.now();
  return fetch(requestUrl, {
    ...requestOptions,
    // Every response here can carry X-Refreshed-Token or X-Auth-Error, and a
    // served-from-cache response replays the headers it was stored with. Those
    // headers describe one moment in one session, so they must never be reused:
    // a stale X-Refreshed-Token overwrote the current token with an expired one
    // on every start, which then got discarded as expired.
    cache: 'no-store',
    headers: {
      ...defaultHeaders,
      ...requestOptions.headers,
      ...(hubBackendId ? { 'X-CloudCLI-Backend': hubBackendId } : {}),
    },
  }).then((response) => {
    const refreshedToken = response.headers.get('X-Refreshed-Token');
    if (refreshedToken && (!isHubRuntime() || (url.startsWith('/hub/auth/') && token === localStorage.getItem(getAuthTokenStorageKey())))) {
      storeAuthToken(refreshedToken, hubBackendId);
    }
    // Belt and braces for any path that still reaches a cached response: only a
    // real rejection ends the session. Note that a revalidated response surfaces
    // its stored status (typically 200), not the 304 from the wire, so the
    // header alone says nothing about the current request.
    if (response.status === 401 && (!isHubRuntime() || (url.startsWith('/hub/auth/') && token === localStorage.getItem(getAuthTokenStorageKey()))) && response.headers.get('X-Auth-Error')) {
      if (hubBackendId === getHubBackendId()) expireAuthSession();
      else localStorage.removeItem(getAuthTokenStorageKey(hubBackendId));
    }
    if(requestOptions.body!=null) {
      const acknowledged=response.headers.get('X-CloudCLI-Upload-Bytes');
      if(acknowledged!==null&&/^\d+$/.test(acknowledged)&&Number.isSafeInteger(Number(acknowledged)))recordMessageTraffic('up',Number(acknowledged));
      else recordUnmeasuredTraffic('up');
    }
    return measureMessageResponse(response,{url:new URL(requestUrl,window.location.href).href,startedAt});
  }).catch(error=>{
    // A disconnected request has no trustworthy completed transfer receipt.
    recordUnmeasuredTraffic('down');if(requestOptions.body!=null)recordUnmeasuredTraffic('up');
    throw error;
  });
};

// ─── Request helpers ────────────────────────────────────────────────────────
// Every endpoint below goes through these so verb, JSON encoding and query
// serialization stay consistent across the whole frontend.

type QueryValue = string | number | boolean | null | undefined;

// Serializes a query object into `?a=1&b=2` (or an empty string). Empty and
// `false` values are dropped so optional flags can be passed unconditionally.
const query = (params: Record<string, QueryValue>): string => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === '' || value === false) {
      continue;
    }
    search.set(key, String(value));
  }
  const serialized = search.toString();
  return serialized ? `?${serialized}` : '';
};

/**
 * Reads a `{ success, error, details }` envelope response, throwing the server's
 * message when the request failed.
 *
 * Endpoints return a bare Response, so call sites unwrap it themselves. Most do
 * so in ways that differ deliberately (bare casts where the caller inspects the
 * payload, abort-aware reads in the git panel); this is the shared form for
 * callers that want a failed request to throw.
 */
export class ApiRequestError extends Error {
  readonly code?: string;
  readonly details?: unknown;
  readonly status: number;

  constructor(message: string, options: { code?: string; details?: unknown; status: number }) {
    super(message);
    this.name = 'ApiRequestError';
    this.code = options.code;
    this.details = options.details;
    this.status = options.status;
  }
}

/**
 * Reads a `{ success, error, details }` envelope response, throwing an
 * ApiRequestError carrying the server's machine-readable error code when one
 * is present. Accepts both legacy string envelopes (`error: 'message'`) and
 * the structured AppError envelope (`error: { code, message, details }`).
 */
export async function readApiJson<T>(response: Response): Promise<T> {
  const data = await response.json();
  if (!response.ok || data.success === false) {
    const raw = data.error ?? data.details;
    const payload = raw && typeof raw === 'object' ? raw : {};
    const message = (typeof raw === 'string' ? raw : payload?.message) || data.details || `Request failed (${response.status})`;
    throw new ApiRequestError(message, {
      code: typeof payload?.code === 'string' ? payload.code : undefined,
      details: payload?.details ?? data.details,
      status: response.status,
    });
  }
  return data as T;
}

/**
 * Picks the server's human-readable message out of a failed response body, or
 * null when it carries none. Accepts the legacy string envelope
 * (`error: 'message'`), the structured AppError envelope
 * (`error: { code, message, details }`) and a top-level `message`.
 *
 * The non-throwing counterpart of readApiJson, used by the auth and onboarding
 * screens because they show their own localized message when the server gives
 * none, by the plugins context for failed plugin list, install, update,
 * uninstall and toggle calls, which all answer with the structured envelope,
 * and by the chat drafts store to say why the server refused a queued message.
 */
export function readApiErrorMessage(body: unknown): string | null {
  if (!body || typeof body !== 'object') {
    return null;
  }

  const { error, message } = body as { error?: unknown; message?: unknown };
  const candidates = [
    error && typeof error === 'object' ? (error as { message?: unknown }).message : error,
    message,
  ];
  // The body is unchecked JSON: anything but a non-blank string is skipped, as
  // an object rendered as a React child throws and unmounts the screen.
  const readable = candidates.find(
    (candidate): candidate is string => typeof candidate === 'string' && candidate.trim() !== '',
  );
  return readable ?? null;
}

const get = (url: string, options: ApiRequestOptions = {}) => authenticatedFetch(url, options);

const withBody =
  (method: string) =>
    (url: string, body?: unknown, options: ApiRequestOptions = {}) =>
      authenticatedFetch(url, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...options,
      });

const post = withBody('POST');
const put = withBody('PUT');
const patch = withBody('PATCH');
const del = withBody('DELETE');

// ─── URL builders ───────────────────────────────────────────────────────────
// Exported for the consumers that cannot go through `authenticatedFetch`:
// `EventSource` and `XMLHttpRequest` need a bare URL.

/**
 * Persisted messages for one session. Omitting `limit` requests the whole
 * transcript; passing one always pairs it with an explicit offset so automatic
 * refreshes can never accidentally become an unbounded transcript request.
 */
export const sessionMessagesUrl = (
  sessionId: string,
  { limit = null, offset = 0, view, revision }: { limit?: number | null; offset?: number; view?: 'outline'; revision?: string } = {},
): string => {
  const base = `/api/providers/sessions/${encodeURIComponent(sessionId)}/messages`;
  if (view === 'outline') return `${base}${query({view,revision})}`;
  return limit === null || limit === undefined ? base : `${base}${query({limit,offset:offset??0})}`;
};

const fileContentPath = (projectId: string, filePath: string) =>
  `/api/file-tree/projects/${projectId}/files/content${query({ path: filePath })}`;

const pluginAssetPath = (pluginName: string, assetFile: string) =>
  withHubBackendUrl(`/api/plugins/${encodeURIComponent(pluginName)}/assets/${encodeURIComponent(assetFile)}`);

// ─── API endpoints ──────────────────────────────────────────────────────────
// Every `/api/...` path the frontend talks to is declared here; components
// import a named method instead of assembling URLs of their own.

// Memory-only, account-scoped snapshots preserve already-seen offline rows without hiding healthy backends.
type HubListPage = { rows: Array<Record<string, unknown>>; total: number };
let hubListScope = '';
const hubListCache = new Map<string, Map<string, HubListPage>>();
async function aggregateHubRows(url: string, key: 'projects' | 'sessions' | 'conversations'): Promise<Response> {
  if (!isHubRuntime()) return get(url);
  try {
    const listing = await fetch('/hub/backends', { cache: 'no-store' });
    if (!listing.ok) return listing;
    const { backends } = await listing.json() as { backends: Array<{ id: string; name: string; color?: string; online?: boolean }> };
    const parsed = new URL(url, window.location.origin);
    const offset = Number(parsed.searchParams.get('offset')) || 0;
    const limit = Number(parsed.searchParams.get('limit')) || 40;
    const scope = getHubStorageKey('hub-list-cache');
    if (scope !== hubListScope) { hubListCache.clear(); hubListScope = scope; }
    let cache = hubListCache.get(url);
    if (!cache) { cache = new Map(); hubListCache.set(url, cache); if (hubListCache.size > 32) hubListCache.delete(hubListCache.keys().next().value!); }
    const unavailableBackends: Array<{ id: string; name: string; cached: boolean }> = [];
    let available = 0;
    const pages = await Promise.all(backends.map(async (backend) => {
      try {
      if (backend.online === false) throw new Error('Backend offline');
      const rows: Array<Record<string, unknown>> = [];
      let total = 0;
      do {
        const pageUrl = new URL(parsed);
        if (key === 'conversations') {
          pageUrl.searchParams.set('limit', String(Math.min(100, offset + limit - rows.length)));
          pageUrl.searchParams.set('offset', String(rows.length));
        }
        const response = await get(pageUrl.pathname + pageUrl.search, { hubBackendId: backend.id, signal: AbortSignal.timeout(15000) });
        if (!response.ok) throw new Error('Backend list unavailable');
        const body = await response.json();
        const entries = body.data?.[key];
        if (!Array.isArray(entries)) throw new Error('Invalid backend list');
        total = Number(body.data?.total ?? entries.length);
        for (const row of entries) {
          const id = key === 'projects' ? row.projectId : row.sessionId ?? row.id;
          if (typeof id === 'string') registerHubResourceBackend(key === 'projects' ? 'project' : 'session', id, backend.id);
          rows.push({ ...row, __hubBackendId: backend.id, __hubBackendName: backend.name, __hubBackendColor: backend.color });
        }
        if (key !== 'conversations' || !entries.length || !body.data?.hasMore) break;
      } while (rows.length < offset + limit);
      const page = { rows, total };
      available++;
      if (getHubStorageKey('hub-list-cache') === scope) cache.set(backend.id, page);
      return page;
      } catch {
        const cached = cache.get(backend.id);
        unavailableBackends.push({ id: backend.id, name: backend.name, cached: Boolean(cached) });
        return cached ?? { rows: [], total: 0 };
      }
    }));
    if (backends.length && available === 0 && !pages.some(page => page.rows.length)) {
      return new Response(JSON.stringify({ error: '后端暂不可用，无法读取列表。', unavailableBackends }), { status: 503 });
    }
    let rows = pages.flatMap((page) => page.rows);
    const total = pages.reduce((sum, page) => sum + page.total, 0);
    if (key === 'conversations') rows = rows.sort((a, b) => String(b.lastActivity ?? '').localeCompare(String(a.lastActivity ?? ''))).slice(offset, offset + limit);
    return new Response(JSON.stringify({ success: true, data: { [key]: rows, total, hasMore: offset + rows.length < total, partial: unavailableBackends.length > 0, unavailableBackends } }), { status: 200 });
  } catch {
    return new Response(JSON.stringify({ error: 'Some backends are unavailable' }), { status: 503 });
  }
}

async function resolveHubSession(sessionId: string): Promise<Response> {
  const url = `/api/providers/sessions/${encodeURIComponent(sessionId)}`;
  if (!isHubRuntime() || getHubResourceBackend('session', sessionId)) return get(url);
  const listing = await fetch('/hub/backends', { cache: 'no-store' });
  if (!listing.ok) return listing;
  const { backends } = await listing.json() as { backends: Array<{ id: string; online?: boolean }> };
  const matches = (await Promise.all(backends.filter((b) => b.online !== false).map(async (backend) => {
    try {
      const response = await get(url, { hubBackendId: backend.id });
      if (!response.ok) return null;
      const payload = await response.clone().json();
      const details = payload.data ?? payload;
      if (!details.sessionId) return null;
      return { response, backendId: backend.id, details };
    } catch { return null; }
  }))).filter((entry) => entry !== null);
  if (matches.length !== 1) return new Response(JSON.stringify({ error: matches.length ? 'Ambiguous session ownership' : 'Session not found' }), { status: matches.length ? 409 : 404 });
  const match = matches[0]!;
  registerHubResourceBackend('session', sessionId, match.backendId);
  registerHubResourceBackend('session', match.details.sessionId, match.backendId);
  if (match.details.project?.projectId) registerHubResourceBackend('project', match.details.project.projectId, match.backendId);
  return match.response;
}

async function mutateOwnedDraft(method: string, url: string, scope: string, values: Record<string, unknown> = {}, options: ApiRequestOptions = {}): Promise<Response> {
  let backendId = getHubRequestBackend(url, JSON.stringify({ scope }));
  if (isHubRuntime() && !backendId) {
    if (!scope.startsWith('project:')) {
      const resolved = await resolveHubSession(scope);
      if (!resolved.ok) return resolved;
      backendId = getHubResourceBackend('session', scope);
    } else {
      const listing = await fetch('/hub/backends', { cache: 'no-store' });
      if (!listing.ok) return listing;
      const { backends } = await listing.json() as { backends: Array<{ id: string; online?: boolean }> };
      if (backends.some((b) => b.online === false)) return new Response('Draft ownership unavailable', { status: 503 });
      const projectId = scope.slice(8);
      const owners = (await Promise.all(backends.map(async (b) => {
        try {
          const response = await get(`/api/projects/${encodeURIComponent(projectId)}/sessions?limit=1`, { hubBackendId: b.id });
          return response.ok ? b.id : null;
        } catch { return null; }
      }))).filter((id) => id !== null);
      if (owners.length !== 1) return new Response('Draft ownership is missing or ambiguous', { status: 409 });
      backendId = owners[0]!;
      registerHubResourceBackend('project', projectId, backendId);
    }
  }
  return authenticatedFetch(url, { ...options, method, body: JSON.stringify({ scope, ...values }), ...(backendId ? { hubBackendId: backendId } : {}) });
}

const baseGet = get;
const basePost = post;
const basePut = put;
const basePatch = patch;
const baseDelete = del;

/** Builds an immutable API client pinned to one backend, safe across concurrent tabs and requests. */
export function createBackendApi(backendId?: string) {
  const optionsFor = (options: ApiRequestOptions = {}): ApiRequestOptions => ({ ...options, hubBackendId: options.hubBackendId ?? backendId });
  const get = (url: string, options?: ApiRequestOptions) => baseGet(url, optionsFor(options));
  const post = (url: string, body?: unknown, options?: ApiRequestOptions) => basePost(url, body, optionsFor(options));
  const put = (url: string, body?: unknown, options?: ApiRequestOptions) => basePut(url, body, optionsFor(options));
  const patch = (url: string, body?: unknown, options?: ApiRequestOptions) => basePatch(url, body, optionsFor(options));
  const del = (url: string, body?: unknown, options?: ApiRequestOptions) => baseDelete(url, body, optionsFor(options));
  return {
  hub: {
    notificationState: (targets: Array<{backendId:string;sessionId:string;cursor?:number}>, markRead = false) => post('/hub/message-sync/notification-state', {targets,markRead}),
    activeMessageVersions: (version: string, options: ApiRequestOptions = {}) => get(`/hub/message-sync/active${query({version})}`, options),
    messageChanges: (after: number, options: ApiRequestOptions = {}, sessionId?: string) => get(`/hub/message-sync/changes${query({after,...(sessionId?{session_id:sessionId,scope:'active'}:{})})}`, options),
    backends: (options: Pick<RequestInit, 'signal'> = {}): Promise<Response> => fetch('/hub/backends', { ...options, cache: 'no-store' }),
    managedBackends: () => get('/hub/admin/backends'),
    backups: () => get('/hub/admin/backups'),
    saveBackups: (settings: HubBackupSettings) => put('/hub/admin/backups', settings),
    runBackup: () => post('/hub/admin/backups/run'),
    backupRecoveryKey: () => post('/hub/admin/backups/recovery-key'),
    updateBackend: (id: string, name: string, color: string) => patch(`/hub/admin/backends/${encodeURIComponent(id)}`, { name, color }),
    createBackend: (name: string) => post('/hub/admin/backends', { name }),
    createBackendKey: (id: string) => post(`/hub/admin/backends/${encodeURIComponent(id)}/key`),
  },
  // Public application files must never carry account authorization headers.
  applicationResources: {
    manifest: () => fetch(`${import.meta.env.BASE_URL}desktop-assets.json`, { cache: 'no-store', signal: AbortSignal.timeout(15_000) }),
    file: (file: string) => fetch(`${import.meta.env.BASE_URL}${file}`, { cache: 'reload', signal: AbortSignal.timeout(60_000) }),
  },
  // Auth endpoints (no token required)
  auth: {
    status: () => fetch('/hub/auth/status', { cache: 'no-store' }),
    login: (username: string, password: string) => fetch('/hub/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }),
    register: (username: string, password: string) => fetch('/hub/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }),
    refresh: () => post('/hub/auth/refresh'),
    user: () => get('/hub/auth/user'),
    updateOwnAccount: (username: string, currentPassword: string, newPassword?: string) => patch('/hub/auth/user', { username, currentPassword, newPassword }),
    updateOwnAvatar: (avatar: string | null) => patch('/hub/auth/user/avatar', { avatar }),
    users: () => get('/hub/auth/users'),
    createUser: (username: string, password: string) => post('/hub/auth/users', { username, password }),
    updateUser: (id: number | string, username: string, newPassword?: string) => patch(`/hub/auth/users/${encodeURIComponent(id)}`, { username, newPassword }),
  },

  // Protected endpoints
  // config endpoint removed - no longer needed (frontend uses window.location)
  // After the projectName → projectId migration the path/query identifier is
  // the DB-assigned `projectId`; parameter names reflect that for clarity.
  projectIsolationCapabilities: (backendId?: string) => get('/api/projects/isolation-capabilities', backendId ? { hubBackendId: backendId } : {}),
  projects: (backendId?: string, options: Pick<RequestInit, 'signal'> = {}) => get('/api/projects', { ...options, ...(backendId ? { hubBackendId: backendId } : {}) }),
  stashedProjects: () => aggregateHubRows('/api/projects/stashed', 'projects'),
  setProjectListState: (projectId: string, state: SessionListState) => post(`/api/projects/${encodeURIComponent(projectId)}/list-state`, { state }),
  archivedProjects: () => aggregateHubRows('/api/projects/archived', 'projects'),
  projectSessions: (
    projectId: string,
    { limit = 20, offset = 0 }: { limit?: number; offset?: number } = {},
    options: ApiRequestOptions = {},
  ) =>
    get(
      `/api/projects/${encodeURIComponent(projectId)}/sessions${query({ limit, offset })}`,
      options,
    ),
  projectTaskmaster: (projectId: string) =>
    get(`/api/projects/${encodeURIComponent(projectId)}/taskmaster`),
  renameProject: (projectId: string, displayName: string) =>
    put(`/api/projects/${projectId}/rename`, { displayName }),
  restoreProject: (projectId: string) =>
    post(`/api/projects/${encodeURIComponent(projectId)}/restore`),
  // `hardDelete` => server `?force=true` (remove DB row + Claude *.jsonl + sessions rows for path).
  deleteProject: (projectId: string, hardDelete = false) =>
    del(`/api/projects/${projectId}${query({ force: hardDelete })}`),
  createProject: (projectData: unknown, backendId?: string) =>
    post('/api/projects/create-project', projectData, backendId ? { hubBackendId: backendId } : {}),
  migrateLegacyProjectStars: (projectIds: string[]) =>
    post('/api/projects/migrate-legacy-stars', { projectIds }),
  toggleProjectStar: (projectId: string) =>
    post(`/api/projects/${encodeURIComponent(projectId)}/toggle-star`),
  // A clone is two requests: the details (GitHub token included) go in this
  // POST body, and the returned `cloneId` is all the progress stream's URL
  // carries — URLs land in access logs, proxy logs and browser history.
  startProjectClone: (cloneRequest: {
    path: string;
    githubUrl: string;
    githubTokenId: number | null;
    newGithubToken: string | null;
  }, backendId?: string) =>
    post('/api/projects/clone', cloneRequest, backendId ? { hubBackendId: backendId } : {}),
  // EventSource cannot send an Authorization header, so the token rides along as
  // a query parameter on the streaming endpoints below.
  cloneProjectProgressUrl: ({ cloneId, backendId }: { cloneId: string; backendId?: string }) =>
    withHubBackendUrl(`/api/projects/clone-progress${query({ cloneId, token: getStoredAuthToken(backendId) })}`, backendId),
  searchConversationsUrl: (searchQuery: string, limit = 50, backendId?: string) =>
    withHubBackendUrl(`/api/providers/search/sessions${query({
      q: searchQuery,
      limit,
      token: getStoredAuthToken(),
    })}`, backendId),

  // Session endpoints. Provider/project metadata are resolved by the backend
  // from the session id.
  // Session deletion mirrors project deletion:
  // - default: archive only (`isArchived = 1`)
  // - hardDelete: remove the row and, by default, its persisted transcript file
  deleteSession: (sessionId: string, hardDelete = false) =>
    del(`/api/providers/sessions/${sessionId}${query({ force: hardDelete })}`),
  getStashedSessions: () => aggregateHubRows('/api/providers/sessions/stashed', 'sessions'),
  setSessionListState: (sessionId:string,state:SessionListState) => post(`/api/providers/sessions/${encodeURIComponent(sessionId)}/list-state`,{state}),
  getArchivedSessions: () => aggregateHubRows('/api/providers/sessions/archived', 'sessions'),
  // Resolves one session (by app id or provider-native id) to its metadata and
  // owning project — used when a /session/<id> URL isn't in loaded payloads.
  sideChat: (parentId: string) => get(`/api/providers/sessions/${encodeURIComponent(parentId)}/side-chat`),
  sideChatAction: (parentId: string, childId: string, action: 'adopt' | 'close') => post(`/api/providers/sessions/${encodeURIComponent(parentId)}/side-chat/${action}`, { childId }),
  sessionDetails: (sessionId: string) => resolveHubSession(sessionId),
  runningSessions: () => aggregateHubRows('/api/providers/sessions/running', 'sessions'),
  recentConversations: ({ limit = 40, offset = 0 }: { limit?: number; offset?: number } = {}) =>
    aggregateHubRows(`/api/providers/sessions/recent${query({ limit, offset })}`, 'conversations'),
  providerSessionId: (sessionId: string) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/provider-id`),
  restoreSession: (sessionId: string) => post(`/api/providers/sessions/${sessionId}/restore`),
  // Creates an independent session holding this one's conversation up to
  // `upToAnchorId` (all of it when omitted). The source is left untouched.
  forkSession: (sessionId: string, body: { upToAnchorId?: string; title?: string } = {}) =>
    post(`/api/providers/sessions/${encodeURIComponent(sessionId)}/fork`, body),
  revertSession: (sessionId: string, keepThroughId: string) =>
    post(`/api/providers/sessions/${encodeURIComponent(sessionId)}/revert`, { keepThroughId }),
  renameSession: (sessionId: string, summary: string) =>
    put(`/api/providers/sessions/${sessionId}`, { summary }),
  // What one agent of a workflow run did, read from its transcript on demand
  // when its row in the workflow card is opened.
  workflowAgentActivity: (sessionId: string, runId: string, agentId: string) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/workflows/${encodeURIComponent(runId)}/agents/${encodeURIComponent(agentId)}`),

  // Native Codex Goal controls routed to the session backend.
  continuousTask: {
    update: (sessionId: string, body: { objective: string; expectedObjective: string; resume: boolean }) => patch(`/api/continuous-tasks/${encodeURIComponent(sessionId)}`, { action: 'update', ...body }, { hubBackendId: getHubResourceBackend('session', sessionId) ?? undefined }),
    get: (sessionId: string) => get(`/api/continuous-tasks/${encodeURIComponent(sessionId)}`, { hubBackendId: getHubResourceBackend('session', sessionId) ?? undefined }),
    start: (sessionId: string, body: { objective: string; tokenBudget?: number | null }) => post(`/api/continuous-tasks/${encodeURIComponent(sessionId)}`, body, { hubBackendId: getHubResourceBackend('session', sessionId) ?? undefined }),
    action: (sessionId: string, action: 'pause' | 'resume' | 'clear') => patch(`/api/continuous-tasks/${encodeURIComponent(sessionId)}`, { action }, { hubBackendId: getHubResourceBackend('session', sessionId) ?? undefined }),
  },

  // Scheduled messages: send a message to a session at a future time.
  scheduledMessages: {
    list: (sessionId?: string) =>
      get(`/api/scheduled-messages${sessionId ? query({ sessionId }) : ''}`),
    create: (body: { sessionId: string; content: string; scheduledFor: string; options?: unknown }) =>
      post('/api/scheduled-messages', body),
    cancel: (id: string) => del(`/api/scheduled-messages/${encodeURIComponent(id)}`),
  },

  // Workspace file tree
  readFile: (projectId: string, filePath: string) =>
    get(`/api/file-tree/projects/${projectId}/file${query({ filePath })}`),
  // Raw bytes for a workspace file. The endpoint requires the auth header, so
  // media call sites fetch a blob through here instead of using a bare `src`.
  readFileBlob: (projectId: string, filePath: string, options: ApiRequestOptions = {}) =>
    get(fileContentPath(projectId, filePath), options),
  saveFile: (projectId: string, filePath: string, content: string) =>
    put(`/api/file-tree/projects/${projectId}/file`, { filePath, content }),
  getFiles: (projectId: string, options: ApiRequestOptions = {}) =>
    get(`/api/file-tree/projects/${projectId}/files${query({ respectGitignore: true })}`, options),

  // File operations
  createFile: (
    projectId: string,
    { path, type, name }: { path: string; type: string; name: string },
  ) => post(`/api/file-tree/projects/${projectId}/files/create`, { path, type, name }),

  renameFile: (projectId: string, { oldPath, newName }: { oldPath: string; newName: string }) =>
    put(`/api/file-tree/projects/${projectId}/files/rename`, { oldPath, newName }),

  deleteFile: (projectId: string, { path, type }: { path: string; type: string }) =>
    del(`/api/file-tree/projects/${projectId}/files`, { path, type }),

  // Uploads with a progress bar go through XMLHttpRequest, which needs the URL.
  uploadFilesUrl: (projectId: string) =>
    withHubBackendUrl(`/api/file-tree/projects/${encodeURIComponent(projectId)}/files/upload`, getHubRequestBackend(`/api/file-tree/projects/${encodeURIComponent(projectId)}/files/upload`)),

  // Browse filesystem for project suggestions
  browseFilesystem: (dirPath: string | null = null, backendId?: string) =>
    get(`/api/file-tree/browse-filesystem${query({ path: dirPath })}`, backendId ? { hubBackendId: backendId } : {}),

  createFolder: (folderPath: string, backendId?: string) =>
    post('/api/file-tree/create-folder', { path: folderPath }, backendId ? { hubBackendId: backendId } : {}),

  // Git endpoints. The `project` param carries the DB projectId post-migration.
  git: {
    status: (projectId: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/status${query({ project: projectId })}`, options),
    diff: (projectId: string, filePath: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/diff${query({ project: projectId, file: filePath })}`, options),
    commitDiff: (projectId: string, commit: string) =>
      get(`/api/git/commit-diff${query({ project: projectId, commit })}`),
    fileWithDiff: (projectId: string, filePath: string) =>
      get(`/api/git/file-with-diff${query({ project: projectId, file: filePath })}`),
    branches: (projectId: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/branches${query({ project: projectId })}`, options),
    branchDiff: (projectId: string, base: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/branch-diff${query({ project: projectId, base })}`, options),
    // `oldPath` is the pre-rename path of a renamed file so the server can diff the rename itself.
    branchDiffFile: (
      projectId: string,
      base: string,
      filePath: string,
      oldPath?: string,
      options: ApiRequestOptions = {},
    ) => get(`/api/git/branch-diff/file${query({ project: projectId, base, file: filePath, oldPath })}`, options),
    remoteStatus: (projectId: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/remote-status${query({ project: projectId })}`, options),
    commits: (
      projectId: string,
      { limit }: { limit?: number } = {},
      options: ApiRequestOptions = {},
    ) => get(`/api/git/commits${query({ project: projectId, limit })}`, options),
    checkout: (projectId: string, branch: string) =>
      post('/api/git/checkout', { project: projectId, branch }),
    createBranch: (projectId: string, branch: string) =>
      post('/api/git/create-branch', { project: projectId, branch }),
    deleteBranch: (projectId: string, branch: string, force = false) =>
      post('/api/git/delete-branch', { project: projectId, branch, force }),
    fetch: (projectId: string) => post('/api/git/fetch', { project: projectId }),
    pull: (projectId: string) => post('/api/git/pull', { project: projectId }),
    push: (projectId: string) => post('/api/git/push', { project: projectId }),
    publish: (projectId: string, branch: string) =>
      post('/api/git/publish', { project: projectId, branch }),
    discard: (projectId: string, file: string) =>
      post('/api/git/discard', { project: projectId, file }),
    deleteUntracked: (projectId: string, file: string) =>
      post('/api/git/delete-untracked', { project: projectId, file }),
    stage: (projectId: string, files: string[]) =>
      post('/api/git/stage', { project: projectId, files }),
    unstage: (projectId: string, files: string[]) =>
      post('/api/git/unstage', { project: projectId, files }),
    commit: (projectId: string, message: string, files: string[]) =>
      post('/api/git/commit', { project: projectId, message, files }),
    initialCommit: (projectId: string) => post('/api/git/initial-commit', { project: projectId }),
    init: (projectId: string) => post('/api/git/init', { project: projectId }),
    revertLocalCommit: (projectId: string) =>
      post('/api/git/revert-local-commit', { project: projectId }),
    generateCommitMessage: (projectId: string, files: string[], provider: string) =>
      post('/api/git/generate-commit-message', { project: projectId, files, provider }),
  },

  worktrees: {
    list: (projectId: string) => get(`/api/worktrees${query({ project: projectId })}`),
    create: (
      projectId: string,
      { branch, baseBranch }: { branch: string; baseBranch: string | null },
    ) => post('/api/worktrees/create', { project: projectId, branch, baseBranch }),
    open: (projectId: string, worktreePath: string) =>
      post('/api/worktrees/open', { project: projectId, worktreePath }),
    merge: (
      projectId: string,
      worktreePath: string,
      options: { squash?: boolean; message?: string; removeAfterMerge?: boolean },
    ) => post('/api/worktrees/merge', { project: projectId, worktreePath, ...options }),
    remove: (
      projectId: string,
      worktreePath: string,
      options: { force?: boolean; deleteBranch?: boolean },
    ) => post('/api/worktrees/remove', { project: projectId, worktreePath, ...options }),
  },

  // Provider (coding agent) endpoints — models, capabilities, sessions, MCP, skills.
  providers: {
    capabilities: (backendId?: string, options: ApiRequestOptions = {}) => get('/api/providers/capabilities', { ...options, ...(backendId ? { hubBackendId: backendId } : {}) }),
    authStatus: (provider: string, backendId?: string, options: Pick<RequestInit, 'signal'> = {}) =>
      get(`/api/providers/${encodeURIComponent(provider)}/auth/status`, { ...options, ...(backendId ? { hubBackendId: backendId } : {}) }),
    codexPlanUsage: (backendId: string) => get('/api/providers/codex/plan-usage', { signal: AbortSignal.timeout(20_000), ...(backendId ? { hubBackendId: backendId } : {}) }),
    claudePlanUsage: (backendId: string) => get('/api/providers/claude/plan-usage', { signal: AbortSignal.timeout(20_000), ...(backendId ? { hubBackendId: backendId } : {}) }),
    codexTransport: () => get('/api/providers/codex/transport'),
    cliStatus: (provider: string) =>
      get(`/api/providers/${encodeURIComponent(provider)}/cli`),
    updateCli: (provider: string) =>
      post(`/api/providers/${encodeURIComponent(provider)}/cli/update`),
    claudeSettingsPermissions: () => get('/api/providers/claude/settings-permissions'),

    models: (provider: string, backendId?: string, availableOnly = false) => get(`/api/providers/${provider}/${availableOnly ? 'available-models' : 'models'}`,  backendId ? { hubBackendId: backendId } : {}),
    createModel: (provider: string, input: unknown, backendId?: string) =>
      post(`/api/providers/${provider}/models`, input, backendId ? { hubBackendId: backendId } : {}),
    updateModel: (provider: string, recordId: string | number, input: unknown, backendId?: string) =>
      patch(`/api/providers/${provider}/models/${recordId}`, input, backendId ? { hubBackendId: backendId } : {}),
    deleteModel: (provider: string, recordId: string | number, backendId?: string) =>
      del(`/api/providers/${provider}/models/${recordId}`, undefined, backendId ? { hubBackendId: backendId } : {}),
    setCustomModelsOnly: (provider: string, enabled: boolean, backendId?: string) =>
      put(`/api/providers/${provider}/models/custom-only`, { enabled }, backendId ? { hubBackendId: backendId } : {}),

    createSession: (payload: {
      provider: string;
      projectPath: string;
      initialMessage?: unknown;
      sideChatParentId?: string;
      clientSessionId?: string;
      model?: string;
      permissionMode?: string;
    }, backendId?: string, options: ApiRequestOptions = {}) => {
      const owner = backendId ?? getHubRequestBackend('/api/providers/sessions', JSON.stringify(payload));
      return post('/api/providers/sessions', payload, { ...options, ...(owner ? { hubBackendId: owner } : {}) }).then(async (response) => {
        if (response.ok && owner) {
          const result = await response.clone().json();
          const sessionId = result.data?.sessionId ?? result.sessionId;
          if (typeof sessionId === 'string') registerHubResourceBackend('session', sessionId, owner);
        }
        return response;
      });
    },
    sessionMessages: (
      sessionId: string,
      pagination: { limit?: number | null; offset?: number; view?: 'outline'; revision?: string } = {},
      options: ApiRequestOptions = {},
    ) => get(sessionMessagesUrl(sessionId, pagination), options),
    sessionHistoryProgress: (sessionId: string, options: ApiRequestOptions = {}) =>
      get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/history-progress`,options),
    historyCalls: (ref: {sessionId: string; revision: string; groupId: string}, offset = 0, options: ApiRequestOptions = {}, at?: string) =>
      get(`/api/providers/sessions/${encodeURIComponent(ref.sessionId)}/history/${encodeURIComponent(ref.revision)}/groups/${encodeURIComponent(ref.groupId)}${query({offset,at})}`,options),
    liveHistoryCalls: (ref: {sessionId:string;revision:string}, ids:string[], options:ApiRequestOptions={}) =>
      post(`/api/providers/sessions/${encodeURIComponent(ref.sessionId)}/history/${encodeURIComponent(ref.revision)}/live-calls`,{ids},options),
    historyDetail: (ref: {sessionId: string; revision: string}, id: string, options: ApiRequestOptions = {}) =>
      get(`/api/providers/sessions/${encodeURIComponent(ref.sessionId)}/history/${encodeURIComponent(ref.revision)}/tools/${encodeURIComponent(id)}`,options),
    historyAsset: (ref: {sessionId: string; revision: string; id: string}, options: ApiRequestOptions = {}) =>
      get(`/api/providers/sessions/${encodeURIComponent(ref.sessionId)}/history/${encodeURIComponent(ref.revision)}/assets/${encodeURIComponent(ref.id)}`,options),
    sessionTokenUsage: (sessionId: string) =>
      get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/token-usage`),
    sessionActiveModel: (provider: string, sessionId: string) =>
      get(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-model`),
    setSessionActiveModel: (provider: string, sessionId: string, model: string) =>
      post(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-model`, {
        model,
      }),
    setSessionActiveEffort: (provider: string, sessionId: string, effort: string) =>
      post(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-effort`, {
        effort,
      }),
    setSessionPermissionMode: (provider: string, sessionId: string, permissionMode: string) =>
      post(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/permission-mode`, {
        permissionMode,
      }),
    sessionPermissionMode: (provider: string, sessionId: string) =>
      get(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/permission-mode`),

    mcpServers: (
      provider: string,
      { scope, workspacePath }: { scope: string; workspacePath?: string },
    ) => get(`/api/providers/${provider}/mcp/servers${query({ scope, workspacePath })}`),
    saveMcpServer: (provider: string, payload: unknown) =>
      post(`/api/providers/${provider}/mcp/servers`, payload),
    deleteMcpServer: (
      provider: string,
      serverName: string,
      { scope, workspacePath }: { scope: string; workspacePath?: string },
    ) =>
      del(
        `/api/providers/${provider}/mcp/servers/${encodeURIComponent(serverName)}${query({ scope, workspacePath })}`,
      ),
    saveGlobalMcpServer: (payload: unknown) => post('/api/providers/mcp/servers/global', payload),

    skills: (provider: string, { workspacePath }: { workspacePath?: string } = {}) =>
      get(`/api/providers/${encodeURIComponent(provider)}/skills${query({ workspacePath })}`),
    saveSkills: (provider: string, payload: unknown) =>
      post(`/api/providers/${provider}/skills`, payload),
  },

  // Slash commands
  commands: {
    // `projectPath` stays optional: a workspace without a resolved path omits
    // the field entirely, which is what the server expects.
    list: (projectPath: string | undefined) => post('/api/commands/list', { projectPath }),
    execute: (payload: unknown, backendId?: string) => post('/api/commands/execute', payload, backendId ? { hubBackendId: backendId } : {}),
  },

  // Chat attachments, stored globally under ~/.cloudcli/assets
  assets: {
    uploadFiles: (formData: FormData, backendId?: string, options: Pick<ApiRequestOptions, 'signal'> = {}) =>
      authenticatedFetch('/api/assets/files', {
        ...(backendId ? { hubBackendId: backendId } : {}),
        method: 'POST',
        headers: {}, // Let browser set Content-Type for FormData
        body: formData,
        signal: options.signal,
      }),
    file: (storedName: string, backendId?: string) => get(`/api/assets/files/${encodeURIComponent(storedName)}`, backendId ? { hubBackendId: backendId } : {}),
    image: (filename: string, options: ApiRequestOptions = {}) =>
      get(`/api/assets/images/${encodeURIComponent(filename)}`, options),
  },

  // TaskMaster endpoints — all addressed by DB projectId post-migration.
  taskmaster: {
    // Update a task
    updateTask: (projectId: string, taskId: string | number, updates: unknown) =>
      put(`/api/taskmaster/update-task/${projectId}/${taskId}`, updates),

    tasks: (projectId: string) => get(`/api/taskmaster/tasks/${encodeURIComponent(projectId)}`),
    mcpStatus: () => get('/api/taskmaster/mcp-status'),
    installationStatus: () => get('/api/taskmaster/installation-status'),

    prdFiles: (projectId: string) => get(`/api/taskmaster/prd/${encodeURIComponent(projectId)}`),
    prdFile: (projectId: string, fileName: string) =>
      get(`/api/taskmaster/prd/${encodeURIComponent(projectId)}/${encodeURIComponent(fileName)}`),
    savePrd: (projectId: string, { fileName, content }: { fileName: string; content: string }) =>
      post(`/api/taskmaster/prd/${encodeURIComponent(projectId)}`, { fileName, content }),
  },

  // User endpoints
  user: {
    gitConfig: () => get('/api/user/git-config'),
    updateGitConfig: (gitName: string, gitEmail: string) =>
      post('/api/user/git-config', { gitName, gitEmail }),
    onboardingStatus: () => get('/api/user/onboarding-status'),
    completeOnboarding: () => post('/api/user/complete-onboarding'),

    // Preferences and chat drafts live server-side so they follow the user
    // from one device to another. `savePreferences` is a merge-patch: only the
    // keys it is given are written.
    preferences: () => get(isHubRuntime() ? '/hub/auth/preferences' : '/api/user/preferences'),
    savePreferences: (updates: Record<string, unknown>) =>
      patch(isHubRuntime() ? '/hub/auth/preferences' : '/api/user/preferences', updates),
    drafts: async () => {
      if (!isHubRuntime()) return get('/api/user/drafts');
      const response = await api.hub.backends();
      if (!response.ok) return response;
      const { backends } = await response.json() as { backends: Array<{ id: string; online?: boolean }> };
      const pages = await Promise.all(backends.map(async (backend) => {
        if (backend.online === false) throw new Error('Draft backend offline');
        const page = await get('/api/user/drafts', { hubBackendId: backend.id });
        if (!page.ok) throw new Error('Draft backend unavailable');
        const payload = await page.json();
        return (payload.drafts ?? []).map((draft: { scope: string }) => {
          const project = draft.scope.startsWith('project:');
          registerHubResourceBackend(project ? 'project' : 'session', project ? draft.scope.slice(8) : draft.scope, backend.id);
          return draft;
        });
      })).catch(() => null);
      // An offline backend must not make hydration delete its cached drafts.
      return pages ? new Response(JSON.stringify({ drafts: pages.flat() }), { status: 200 })
        : new Response(JSON.stringify({ error: 'Some draft backends are unavailable' }), { status: 503 });
    },
    // Without `queuedMessage` only the text is written; the stored queued
    // message is left as it is.
    saveDraft: (scope: string, draft: { text: string; queuedMessage?: unknown }) =>
      mutateOwnedDraft('PUT', '/api/user/drafts', scope, draft),
    // Appends to the scope's queued message on the server and returns the
    // message that is now queued.
    appendQueuedMessage: (scope: string, queuedMessage: unknown) =>
      mutateOwnedDraft('POST', '/api/user/drafts/queued-message', scope, { queuedMessage }, { signal: AbortSignal.timeout(30_000) }),
    reorderQueuedMessages: (scope: string, expectedIds: string[], orderedIds: string[]) =>
      mutateOwnedDraft('PATCH', '/api/user/drafts/queued-message/order', scope, { expectedIds, orderedIds }),
    clearQueuedMessage: (scope: string, messageId?: string) => mutateOwnedDraft('DELETE', '/api/user/drafts/queued-message', scope, { messageId }),
  },

  // Device-specific notification registration and backend-routed sockets.
  desktopNotifications: {
    register: (endpointId: string, enabled: boolean, backendId?: string) =>
      post('/api/notifications/endpoints/current', { channel: 'desktop', endpointId, label: 'CloudCLI desktop', enabled }, { hubBackendId: backendId }),
    socketUrl: (token: string, backendId?: string) => withHubBackendUrl(
      `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}/desktop-notifications?token=${encodeURIComponent(token)}`, backendId),
  },

  // Server-side settings: API keys, stored credentials, notifications, web push
  settings: {
    apiKeys: () => get('/api/settings/api-keys'),
    createApiKey: (keyName: string) => post('/api/settings/api-keys', { keyName }),
    deleteApiKey: (keyId: string) => del(`/api/settings/api-keys/${keyId}`),
    toggleApiKey: (keyId: string, isActive: boolean) =>
      patch(`/api/settings/api-keys/${keyId}/toggle`, { isActive }),

    credentials: (type: string, options: ApiRequestOptions = {}) =>
      get(`/api/settings/credentials${query({ type })}`, options),
    createCredential: (payload: {
      credentialName: string;
      credentialType: string;
      credentialValue: string;
      description?: string;
    }) => post('/api/settings/credentials', payload),
    deleteCredential: (credentialId: string) => del(`/api/settings/credentials/${credentialId}`),
    toggleCredential: (credentialId: string, isActive: boolean) =>
      patch(`/api/settings/credentials/${credentialId}/toggle`, { isActive }),

    notificationPreferences: () => get('/api/settings/notification-preferences'),
    saveNotificationPreferences: (preferences: unknown) =>
      put('/api/settings/notification-preferences', preferences),

    push: {
      vapidPublicKey: (backendId?: string) => get('/api/settings/push/vapid-public-key', { hubBackendId: backendId }),
      subscribe: (subscription: { endpoint?: string; keys?: unknown }, backendId?: string) =>
        post('/api/settings/push/subscribe', subscription, { hubBackendId: backendId }),
      unsubscribe: (endpoint: string, backendId?: string) => post('/api/settings/push/unsubscribe', { endpoint }, { hubBackendId: backendId }),
    },
  },

  plugins: {
    list: () => get('/api/plugins'),
    install: (url: string) => post('/api/plugins/install', { url }),
    uninstall: (name: string) => del(`/api/plugins/${encodeURIComponent(name)}`),
    update: (name: string) => post(`/api/plugins/${encodeURIComponent(name)}/update`),
    toggle: (name: string, enabled: boolean) =>
      put(`/api/plugins/${encodeURIComponent(name)}/enable`, { enabled }),
    // Plugin bundles/icons are fetched with auth headers and handed to the
    // browser as blobs, so a bare asset URL is never requested unauthenticated.
    asset: (pluginName: string, assetFile: string) => get(pluginAssetPath(pluginName, assetFile)),
    // Exposed so the icon cache can key on the resolved asset path.
    assetUrl: pluginAssetPath,
    rpc: (pluginName: string, method: string, path: string, body?: unknown) =>
      authenticatedFetch(
        `/api/plugins/${encodeURIComponent(pluginName)}/rpc/${String(path).replace(/^\//, '')}`,
        {
          method: method || 'GET',
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        },
      ),
  },

  browserUse: {
    status: () => get('/api/browser-use/status'),
    settings: () => get('/api/browser-use/settings'),
    saveSettings: (settings: unknown) => put('/api/browser-use/settings', settings),
    sessions: () => get('/api/browser-use/sessions'),
    stopSession: (sessionId: string) => post(`/api/browser-use/sessions/${sessionId}/stop`),
    deleteSession: (sessionId: string) => del(`/api/browser-use/sessions/${sessionId}`),
    installRuntime: () => post('/api/browser-use/runtime/install'),
  },

  voice: {
    health: () => get('/api/voice/health'),
    transcribe: (formData: FormData, headers: Record<string, string> = {}) =>
      authenticatedFetch('/api/voice/transcribe', {
        method: 'POST',
        headers,
        body: formData,
      }),
    tts: (text: string, options: ApiRequestOptions = {}) => post('/api/voice/tts', { text }, options),
  },

  system: {
    update: () => post('/api/system/update'),
  },
  };
}

/** Default client for resource-routed application requests. */
export const api = createBackendApi();

// ---------------------------

//----------------- VOICE TRANSCRIPTION AND SPEECH ------------

/**
 * Builds a URL against the user's own OpenAI-compatible voice endpoint. Private to the
 * voice helpers below, which bypass the CloudCLI proxy when a base URL is configured.
 */
function voiceDirectUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/$/, '')}${path}`;
}

/**
 * Serializes the active voice configuration so callers can detect a settings change and
 * drop cached synthesized audio.
 */
export function voiceConfigSignature(): string {
  return JSON.stringify(readVoiceConfig());
}

/**
 * Transcribes recorded audio, posting directly to the user's configured OpenAI-compatible
 * endpoint when one is set and otherwise going through the CloudCLI voice proxy.
 */
export function transcribeVoice(blob: Blob, filename: string): Promise<Response> {
  const config = readVoiceConfig();
  const body = new FormData();

  if (config.baseUrl.trim()) {
    body.append('file', blob, filename);
    body.append('model', config.sttModel || 'whisper-1');
    return fetch(voiceDirectUrl(config.baseUrl.trim(), '/audio/transcriptions'), {
      method: 'POST',
      headers: config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {},
      body,
    });
  }

  body.append('audio', blob, filename);
  return api.voice.transcribe(body, voiceConfigHeaders());
}

/**
 * Synthesizes speech for the given text, using the user's configured OpenAI-compatible
 * endpoint when one is set and otherwise the CloudCLI voice proxy.
 */
export function synthesizeVoice(text: string, signal: AbortSignal): Promise<Response> {
  const config = readVoiceConfig();

  if (config.baseUrl.trim()) {
    return fetch(voiceDirectUrl(config.baseUrl.trim(), '/audio/speech'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: config.ttsModel || 'tts-1',
        voice: config.ttsVoice || 'alloy',
        input: text,
        ...(config.ttsFormat.trim() ? { response_format: config.ttsFormat.trim() } : {}),
      }),
      signal,
    });
  }

  return api.voice.tts(text, { headers: voiceConfigHeaders(), signal });
}
