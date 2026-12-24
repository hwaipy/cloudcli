import { resolve as resolvePath } from 'node:path';

import { AppError } from '@/shared/utils.js';
import { isolatedCodexLaunch, resolveIsolatedProject, stageIsolationAttachments } from '@/modules/project-isolation/index.js';
import type { CodexGoal, CodexProcessLaunch, NormalizedMessage } from '@/shared/types.js';
import {
  appendFilesInputTag,
  createCompleteMessage,
  createNormalizedMessage,
  normalizeImageDescriptors,
} from '@/shared/index.js';
import { notifyRunOutcome } from '@/modules/notifications/index.js';
import { CodexAppServerConnection } from '@/modules/providers/list/codex/codex-app-server-connection.provider.js';
import type { AnyRecord, ProviderRuntimeContext, ProviderRuntimeWriter, ProviderPermissionDecision } from '@/shared/index.js';

import { CodexUserInputRequests } from './codex-user-input.service.js';

type ActiveTurn = {
  id: string | null;
  goalDriven: boolean;
  goalMutationPending: boolean;
  turnInProgress: boolean;
  lastCompletedTurnId: string | null;
  done: Promise<'completed' | 'failed' | 'interrupted'>;
  resolve(status: 'completed' | 'failed' | 'interrupted'): void;
  connectionError: Error | null;
  writer: ProviderRuntimeWriter;
  context: ProviderRuntimeContext;
  appSessionId: string;
  aborted: boolean;
  errorShown: boolean;
  itemText: Map<string, string>;
  itemOutput: Map<string, string>;
  items: Map<string, AnyRecord>;
  turnTimer: ReturnType<typeof setTimeout> | null;
  interruptTimer: ReturnType<typeof setTimeout> | null;
};

type AppServerConnection = Pick<CodexAppServerConnection, 'call' | 'subscribe' | 'close' | 'onRequest' | 'respond'>;

type LiveThread = {
  connection: AppServerConnection;
  threadId: string;
  model?: string;
  active: ActiveTurn | null;
  goal: CodexGoal | null;
  goalCheckedAt?: number;
  goalSync?: Promise<void>;
  lastGoalSync?: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  isolationProjectId?: string;
  syncState?: CodexProcessLaunch['syncState'];
};

const IDLE_MS = 10 * 60_000;
// A live turn can legitimately run for hours. Leave the total duration uncapped
// unless an operator explicitly sets a positive limit in minutes.
const configuredTurnTimeoutMinutes = Number(process.env.CLOUDCLI_CODEX_TURN_TIMEOUT_MINUTES ?? 0);
const TURN_TIMEOUT_MS = Number.isFinite(configuredTurnTimeoutMinutes) && configuredTurnTimeoutMinutes > 0
  ? Math.min(configuredTurnTimeoutMinutes * 60_000, 2_147_483_647)
  : 0;
const INTERRUPT_GRACE_MS = 5_000;

function send(writer: ProviderRuntimeWriter, message: unknown): void {
  if (writer.isWebSocketWriter) writer.send(message);
  else writer.send(JSON.stringify(message));
}

function asRecord(value: unknown): AnyRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as AnyRecord : {};
}

function permissionOptions(mode: unknown): { sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'; approvalPolicy: 'never' | 'on-request' } {
  if (mode === 'plan') return { sandbox: 'read-only', approvalPolicy: 'never' };
  return mode === 'bypassPermissions'
    ? { sandbox: 'danger-full-access', approvalPolicy: 'never' }
    : { sandbox: 'workspace-write', approvalPolicy: mode === 'acceptEdits' ? 'never' : 'on-request' };
}

function emitItem(active: ActiveTurn, item: AnyRecord, overrides: AnyRecord = {}): void {
  const itemId = String(item.id || overrides.itemId || '');
  const kind = String(item.type || '');
  const fields: AnyRecord = { type: 'item', itemId, status: item.status, ...overrides };
  switch (kind) {
    case 'agentMessage':
      fields.itemType = 'agent_message';
      fields.message = { role: 'assistant', content: overrides.text ?? item.text ?? '' };
      fields.phase = item.phase;
      fields.codexQuestions = item.questions;
      if (!fields.message.content) return;
      break;
    case 'reasoning':
      fields.itemType = 'reasoning';
      fields.message = { role: 'assistant', content: overrides.text ?? (Array.isArray(item.summary) ? item.summary.join('') : '') };
      if (!fields.message.content) return;
      break;
    case 'commandExecution':
      fields.itemType = 'command_execution';
      fields.command = item.command;
      fields.output = overrides.output ?? item.aggregatedOutput ?? '';
      fields.exitCode = item.exitCode;
      fields.status = item.status === 'inProgress' ? 'in_progress' : item.status;
      break;
    case 'fileChange':
      fields.itemType = 'file_change';
      fields.changes = item.changes;
      break;
    case 'mcpToolCall':
      fields.itemType = 'mcp_tool_call';
      fields.server = item.server;
      fields.tool = item.tool;
      fields.arguments = item.arguments;
      fields.result = item.result;
      fields.error = item.error;
      fields.status = item.status === 'inProgress' ? 'in_progress' : item.status;
      break;
    case 'webSearch':
      fields.itemType = 'web_search';
      fields.query = item.query;
      break;
    case 'plan':
      fields.itemType = 'agent_message';
      fields.message = { role: 'assistant', content: item.text ?? '' };
      fields.phase = 'commentary';
      if (!fields.message.content) return;
      break;
    default:
      return;
  }
  for (const message of active.context.normalizeMessage(fields, active.appSessionId)) {
    send(active.writer, message);
  }
}

function handleNotification(live: LiveThread, message: { method?: string; params?: unknown }): void {
  if (!message.method) return;
  const params = asRecord(message.params);
  if (params.threadId !== live.threadId) return;
  const active = live.active;
  if (message.method === 'thread/goal/updated' || message.method === 'thread/goal/cleared') {
    live.goalCheckedAt = Date.now();
    live.goal = message.method === 'thread/goal/cleared' ? null : params.goal as CodexGoal;
    if (active) {
      if (live.goal?.status === 'active') active.goalDriven = true;
      else if (active.goalDriven && !active.turnInProgress && !active.goalMutationPending) active.resolve('completed');
    }
    return;
  }
  if (!active) return;
  const turnId = typeof params.turnId === 'string' ? params.turnId : asRecord(params.turn).id;
  if (active.id && turnId && turnId !== active.id) return;

  switch (message.method) {
    case 'turn/started':
      send(active.writer, createNormalizedMessage({ kind: 'status', provider: 'codex', sessionId: active.appSessionId, text: '模型正在处理…' }));
      if (typeof turnId === 'string') { active.id = turnId; active.turnInProgress = true; }
      break;
    case 'item/started':
    case 'item/completed':
      {
        const item = asRecord(params.item);
        if (typeof item.id === 'string') active.items.set(item.id, item);
        emitItem(active, item);
      }
      break;
    case 'item/agentMessage/delta': {
      const id = String(params.itemId || '');
      const text = (active.itemText.get(id) ?? '') + String(params.delta ?? '');
      active.itemText.set(id, text);
      emitItem(active, { ...active.items.get(id), type: 'agentMessage', id, text }, { text });
      break;
    }
    case 'item/commandExecution/outputDelta': {
      const id = String(params.itemId || '');
      const output = (active.itemOutput.get(id) ?? '') + String(params.delta ?? '');
      active.itemOutput.set(id, output);
      emitItem(active, { ...active.items.get(id), type: 'commandExecution', id, status: 'inProgress' }, { output });
      break;
    }
    case 'item/reasoning/summaryTextDelta': {
      const id = String(params.itemId || '');
      const text = (active.itemText.get(id) ?? '') + String(params.delta ?? '');
      active.itemText.set(id, text);
      emitItem(active, { type: 'reasoning', id }, { text });
      break;
    }
    case 'thread/tokenUsage/updated': {
      const usage = asRecord(params.tokenUsage);
      const cumulative = asRecord(usage.total);
      const last = asRecord(usage.last);
      const sessionTotalTokens = Number(cumulative.totalTokens);
      const inputTokens = Number(last.inputTokens);
      const outputTokens = Number(last.outputTokens);
      if (!Number.isFinite(sessionTotalTokens) || sessionTotalTokens < 0
        || !Number.isFinite(inputTokens) || inputTokens < 0
        || !Number.isFinite(outputTokens) || outputTokens < 0) break;
      const used = inputTokens + outputTokens;
      const contextWindow = Number(usage.modelContextWindow);
      send(active.writer, createNormalizedMessage({
        kind: 'status', text: 'token_budget', provider: 'codex', sessionId: active.appSessionId,
        tokenBudget: {
          used, contextUsed: used, sessionTotalTokens, inputTokens, outputTokens,
          breakdown: { input: inputTokens, output: outputTokens },
          ...(Number.isFinite(contextWindow) && contextWindow > 0 ? { total: contextWindow } : {}),
        },
      }));
      break;
    }
    case 'error': {
      const error = asRecord(params.error);
      active.errorShown = true;
      send(active.writer, createNormalizedMessage({
        kind: 'error', provider: 'codex', sessionId: active.appSessionId,
        content: String(error.message || 'Codex App Server error'),
      }));
      break;
    }
    case 'turn/completed': {
      const turn = asRecord(params.turn);
      const status = turn.status === 'completed' || turn.status === 'interrupted' ? turn.status : 'failed';
      if (active.goalDriven && live.syncState && !live.goalSync && Date.now() - (live.lastGoalSync ?? 0) > 10000) {
        live.lastGoalSync = Date.now();
        live.goalSync = (async () => {
          const files = await live.syncState?.();
          if (!files?.length) return;
          const { sessionSynchronizerService } = await import('@/modules/providers/services/session-synchronizer.service.js');
          for (const file of files) await sessionSynchronizerService.synchronizeProviderFile('codex', file);
        })().catch(() => { console.warn('[CodexGoal] Incremental history sync failed', { sessionId: active.appSessionId }); }).finally(() => { live.goalSync = undefined; });
      }
      active.itemText.clear(); active.itemOutput.clear(); active.items.clear();
      active.turnInProgress = false;
      active.lastCompletedTurnId = typeof turnId === 'string' ? turnId : active.id;
      if (status === 'completed' && active.goalDriven && (live.goal?.status === 'active' || active.goalMutationPending)) {
        active.id = null; // The next native continuation owns a new turn id, but the same gateway run.
      } else active.resolve(status);
      break;
    }
  }
}

type RuntimeOptions = {
  createConnection?: (launch?: CodexProcessLaunch) => AppServerConnection;
  resolveIsolation?: typeof resolveIsolatedProject;
  idleMs?: number;
  turnTimeoutMs?: number;
  interruptGraceMs?: number;
};

/** Builds the experimental runtime; provider tests inject a scripted connection to verify lifecycle behavior. */
export function createCodexAppServerRuntime({
  resolveIsolation = resolveIsolatedProject,
  createConnection = (launch?: CodexProcessLaunch) => new CodexAppServerConnection(launch),
  idleMs = IDLE_MS,
  turnTimeoutMs = TURN_TIMEOUT_MS,
  interruptGraceMs = INTERRUPT_GRACE_MS,
}: RuntimeOptions = {}) {
  const liveThreads = new Map<string, LiveThread>();
  // Read-only Goal RPCs never resume a thread or take its writer. Reuse their
  // short-lived transport instead of preparing the container for every poll.
  const goalReaders = new Map<string, { key: string; ready: Promise<AppServerConnection>; timer?: ReturnType<typeof setTimeout>; inFlight?: Promise<CodexGoal | null> }>();
  function closeGoalReader(id: string): void {
    const reader = goalReaders.get(id);
    if (!reader) return;
    goalReaders.delete(id);
    clearTimeout(reader.timer);
    void reader.ready.then(connection => connection.close()).catch(() => {});
  }
  function goalReader(id: string, threadId: string, options: AnyRecord): Promise<AppServerConnection> {
    const project = resolveIsolation(options);
    const key = JSON.stringify([threadId, project?.project_id, options.cwd, options.projectPath, options.model]);
    let reader = goalReaders.get(id);
    if (reader?.key !== key) { closeGoalReader(id); reader = undefined; }
    if (!reader) {
      // Bound dormant helper processes. Pending reads are never evicted mid-RPC.
      if (goalReaders.size >= 8) {
        const idle = [...goalReaders].find(([, value]) => !value.inFlight);
        if (idle) closeGoalReader(idle[0]);
        else throw new Error('Goal status readers are busy; retry shortly.');
      }
      const ready = (async () => {
        const started = performance.now();
        const launch = project ? await isolatedCodexLaunch(project) : undefined;
        const connection = createConnection(launch);
        connection.subscribe(() => {}, () => { if (goalReaders.get(id)?.ready === ready) closeGoalReader(id); });
        console.info('[CodexGoal] reader prepared', { sessionId: id, elapsedMs: Math.round(performance.now() - started), isolated: Boolean(project) });
        return connection;
      })();
      reader = { key, ready };
      goalReaders.set(id, reader);
      void ready.catch(() => { if (goalReaders.get(id) === reader) closeGoalReader(id); });
    }
    clearTimeout(reader.timer);
    const owned = reader;
    reader.timer = setTimeout(() => { if (goalReaders.get(id) === owned && !owned.inFlight) closeGoalReader(id); }, 60_000);
    reader.timer.unref();
    return reader.ready;
  }

  // Stop must also cancel a Goal while model resolution or container startup is still pending.
  const starting = new Map<string, { cancelled: boolean }>();
  const questions = new CodexUserInputRequests();

  function dispose(appSessionId: string): void {
    const live = liveThreads.get(appSessionId);
    if (!live) return;
    if (live.idleTimer) clearTimeout(live.idleTimer);
    liveThreads.delete(appSessionId);
    questions.cancel(appSessionId);
    live.connection.close();
  }

  function scheduleIdleClose(appSessionId: string, live: LiveThread): void {
    if (live.idleTimer) clearTimeout(live.idleTimer);
    if (questions.listPending(appSessionId).length) return;
    live.idleTimer = setTimeout(() => {
      if (!live.active && liveThreads.get(appSessionId) === live) dispose(appSessionId);
    }, idleMs);
    live.idleTimer.unref();
  }

async function acquireThread(appSessionId: string, providerSessionId: string | null, options: AnyRecord, active: ActiveTurn): Promise<LiveThread> {
  closeGoalReader(appSessionId);
  const isolatedProject = resolveIsolation(options);
  let live = liveThreads.get(appSessionId);
  if (live && live.isolationProjectId !== isolatedProject?.project_id) { dispose(appSessionId); live = undefined; }
  if (live && providerSessionId && live.threadId !== providerSessionId) {
    dispose(appSessionId); // An edit/fork changed the native thread id.
    live = undefined;
  }
  if (live) {
    if (live.active) throw new Error('Codex App Server already has an active turn for this session.');
    live.active = active;
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.idleTimer = null;
    return live;
  }
  const launch = isolatedProject ? await isolatedCodexLaunch(isolatedProject) : undefined;
  const connection = createConnection(launch);
  const permissions = permissionOptions(options.permissionMode);
  if (isolatedProject && options.permissionMode !== 'plan') permissions.sandbox = 'danger-full-access'; // The outer container is the enforced filesystem boundary.
  const cwd = String(options.cwd || options.projectPath || process.cwd());
  try {
    // Resume must not wake a stored active Goal before a gateway writer owns its events.
    // A regular user send takes precedence; explicit Goal resume reactivates it after turn/start.
    let previousGoal: CodexGoal | null = null;
    if (providerSessionId) {
      try {
        previousGoal = asRecord(await connection.call('thread/goal/get', { threadId: providerSessionId })).goal as CodexGoal ?? null;
        if (previousGoal?.status === 'active') {
          previousGoal = asRecord(await connection.call('thread/goal/set', { threadId: providerSessionId, status: 'paused', origin: 'user' })).goal as CodexGoal;
        }
      } catch (error) {
        if (options.nativeGoal || !/Unexpected method|method.*not found|unknown method/i.test(String(error))) throw error;
      }
    }
    const response = asRecord(await connection.call(providerSessionId ? 'thread/resume' : 'thread/start', providerSessionId
      ? { threadId: providerSessionId, excludeTurns: true, config: { 'features.goals': true }, cwd, approvalPolicy: permissions.approvalPolicy, sandbox: permissions.sandbox }
      : { cwd, config: { 'features.goals': true }, approvalPolicy: permissions.approvalPolicy, sandbox: permissions.sandbox, model: options.model, serviceName: 'cloudcli' }));
    const threadId = asRecord(response.thread).id;
    if (typeof threadId !== 'string' || !threadId) throw new Error('Codex App Server returned no thread id.');
    live = { connection, threadId, model: typeof response.model === 'string' ? response.model : options.model, active, goal: previousGoal, goalCheckedAt: Date.now(), idleTimer: null, isolationProjectId: isolatedProject?.project_id, syncState: launch?.syncState };
    liveThreads.set(appSessionId, live);
    const owned = live;
    connection.onRequest((id, method, raw) => {
      if (method !== 'item/tool/requestUserInput' && method !== 'tool/requestUserInput') return false;
      const params = asRecord(raw);
      const active = owned.active;
      if (!active || params.threadId !== owned.threadId || (active.id && params.turnId !== active.id)) return false;
      return questions.receive(appSessionId, id, params, active.writer, (result) => connection.respond(id, result));
    });
    connection.subscribe(
      (message) => {
        if (message.method === 'serverRequest/resolved') {
          const params = asRecord(message.params);
          if (params.threadId === owned.threadId && (typeof params.requestId === 'string' || typeof params.requestId === 'number')) {
            questions.cancel(appSessionId, params.requestId);
            if (!owned.active) scheduleIdleClose(appSessionId, owned);
          }
        }
        handleNotification(owned, message);
      },
      (error) => {
        questions.cancel(appSessionId);
        if (owned.active) {
          owned.active.connectionError = error;
          owned.active.resolve('failed');
        }
        if (liveThreads.get(appSessionId) === owned) liveThreads.delete(appSessionId);
        if (owned.idleTimer) clearTimeout(owned.idleTimer);
      },
    );
    return live;
  } catch (error) {
    connection.close();
    throw error;
  }
}

async function goalRpc(appSessionId: string, method: string, params: AnyRecord, options: AnyRecord, context: ProviderRuntimeContext): Promise<CodexGoal | null> {
  const live = liveThreads.get(appSessionId);
  const threadId = live?.threadId ?? context.resolveProviderSessionId(appSessionId);
  if (!threadId) return null;
  const started = performance.now();
  const perform = async () => {
    const pendingConnection = live ? Promise.resolve(live.connection) : goalReader(appSessionId, threadId, options);
    const ownedReader = goalReaders.get(appSessionId);
    const connection = await pendingConnection;
    try {
      const result = asRecord(await connection.call(method, { threadId, ...params }));
      const goal = result.goal as CodexGoal ?? null;
      if (live) {
        live.goal = goal;
        live.goalCheckedAt = Date.now();
        if (live.active?.goalDriven && !live.active.turnInProgress && goal?.status !== 'active') live.active.resolve('completed');
      }
      console.info('[CodexGoal] RPC finished', { sessionId: appSessionId, method, elapsedMs: Math.round(performance.now() - started), live: Boolean(live) });
      return goal;
    } catch (error) { if (!live && goalReaders.get(appSessionId) === ownedReader) closeGoalReader(appSessionId); throw error; }
    finally {
      const owned = goalReaders.get(appSessionId);
      if (!live && owned && owned === ownedReader) {
        clearTimeout(owned.timer);
        owned.timer = setTimeout(() => { if (goalReaders.get(appSessionId) === owned && !owned.inFlight) closeGoalReader(appSessionId); }, 60_000);
        owned.timer.unref();
      }
    }
  };
  // Concurrent idle status requests share exactly one native read.
  if (!live && method === 'thread/goal/get') {
    const connection = goalReader(appSessionId, threadId, options);
    const reader = goalReaders.get(appSessionId)!;
    if (reader.inFlight) return reader.inFlight;
    reader.inFlight = connection.then(() => {
      if (goalReaders.get(appSessionId) !== reader) throw new Error('Goal reader changed; retry status query.');
      return perform();
    }).finally(() => { reader.inFlight = undefined; });
    return reader.inFlight;
  }
  return perform();
}

return {
  goals: {
    peek(sessionId: string) {
      const live = liveThreads.get(sessionId);
      return live?.goalCheckedAt ? { state: live.goal?.status ?? 'none', checkedAt: live.goalCheckedAt, stale: false } as const
        : { state: 'unknown', checkedAt: null, stale: true } as const;
    },
    read: (sessionId: string, options: AnyRecord, context: ProviderRuntimeContext) => goalRpc(sessionId, 'thread/goal/get', {}, options, context),
    control: (sessionId: string, action: 'pause' | 'clear', options: AnyRecord, context: ProviderRuntimeContext) => goalRpc(sessionId, action === 'clear' ? 'thread/goal/clear' : 'thread/goal/set', { origin: 'user', ...(action === 'pause' ? { status: 'paused' } : {}) }, options, context),
    async update(sessionId: string, objective: string, expectedObjective: string, options: AnyRecord, context: ProviderRuntimeContext): Promise<CodexGoal> {
      const before = await goalRpc(sessionId, 'thread/goal/get', {}, options, context);
      if (!before || before.status === 'complete') throw new AppError('没有可编辑的未完成 Goal。', { code: 'GOAL_NOT_EDITABLE', statusCode: 409 });
      // An identical retry is safe after a lost acknowledgement. A different editor must refresh first.
      if (before.objective !== expectedObjective && before.objective !== objective) throw new AppError('目标已被其他操作修改，请重新打开编辑。', { code: 'GOAL_EDIT_CONFLICT', statusCode: 409 });
      if (before.objective !== objective) await goalRpc(sessionId, 'thread/goal/set', { objective, origin: 'user' }, options, context);
      const confirmed = await goalRpc(sessionId, 'thread/goal/get', {}, options, context);
      if (!confirmed || confirmed.objective !== objective) throw new AppError('尚未确认新目标已保存，请刷新后重试。', { code: 'GOAL_UPDATE_UNCONFIRMED', statusCode: 409 });
      return confirmed;
    },
    async pauseIfActive(sessionId: string) {
      const live = liveThreads.get(sessionId);
      if (live?.goal?.status === 'active') await live.connection.call('thread/goal/set', { threadId: live.threadId, status: 'paused', origin: 'user' });
    },
  },
  permissions: {
    listPending: (sessionId: string) => questions.listPending(sessionId),
    resolve: (requestId: string, decision: ProviderPermissionDecision) => {
      questions.resolve(requestId, decision);
      for (const [sessionId, live] of liveThreads) if (!live.active) scheduleIdleClose(sessionId, live);
    },
  },
  async run(command: string, options: AnyRecord, writer: ProviderRuntimeWriter, context: ProviderRuntimeContext): Promise<void> {
    const appSessionId = String(options.sessionId || '');
    if (!appSessionId) throw new Error('App Server requires an app session id.');
    const providerSessionId = context.resolveProviderSessionId(appSessionId);
    if (starting.has(appSessionId)) throw new Error('上一轮环境准备尚未结束，请稍后重试。');
    const startup = { cancelled: false };
    starting.set(appSessionId, startup);
    let model: string | undefined;
    try { model = await context.resolveResumeModel(appSessionId, options.model); }
    catch (error) { starting.delete(appSessionId); throw error; }
    if (startup.cancelled) { starting.delete(appSessionId); return; }
    let resolveDone!: ActiveTurn['resolve'];
    const done = new Promise<'completed' | 'failed' | 'interrupted'>((resolve) => {
      resolveDone = resolve;
    });
    const active: ActiveTurn = {
      id: null, done, resolve: resolveDone, connectionError: null,
      goalDriven: Boolean(options.nativeGoal), goalMutationPending: Boolean(options.nativeGoal), turnInProgress: false, lastCompletedTurnId: null,
      writer, context, appSessionId, aborted: false, errorShown: false,
      itemText: new Map(), itemOutput: new Map(), items: new Map(),
      turnTimer: null, interruptTimer: null,
    };
    const live = await acquireThread(appSessionId, providerSessionId, { ...options, model }, active).finally(() => { starting.delete(appSessionId); });
    if (startup.cancelled) { dispose(appSessionId); return; }
    if (!providerSessionId) {
      writer.setSessionId?.(live.threadId);
      send(writer, createNormalizedMessage({ kind: 'session_created', newSessionId: live.threadId, sessionId: live.threadId, provider: 'codex' }));
    }
    questions.updateWriter(appSessionId, writer);
    live.active = active;
    if (turnTimeoutMs > 0) {
      active.turnTimer = setTimeout(() => {
        if (live.active !== active) return;
        const limit = turnTimeoutMs >= 60_000
          ? `${Number((turnTimeoutMs / 60_000).toFixed(2))} minutes`
          : `${turnTimeoutMs} ms`;
        active.connectionError = new Error(`Codex App Server turn reached its configured running limit (${limit}).`);
        active.resolve('failed');
      }, turnTimeoutMs);
      active.turnTimer.unref();
    }
    let failure: Error | null = null;
    try {
      const cwd = String(options.cwd || options.projectPath || process.cwd());
      const isolated = live.isolationProjectId ? resolveIsolation(options) : null;
      const files = isolated ? await stageIsolationAttachments(isolated, Array.isArray(options.files) ? options.files : [], Number(writer.userId) || undefined) : options.files;
      const imageFiles = isolated ? await stageIsolationAttachments(isolated, Array.isArray(options.images) ? options.images : [], Number(writer.userId) || undefined) : options.images;
      const prompt = appendFilesInputTag(command, files);
      const images = normalizeImageDescriptors(imageFiles);
      const input = [
        { type: 'text', text: prompt || (images.length ? 'Please analyze the attached image(s).' : ''), text_elements: [] },
        ...images.map((image) => ({ type: 'localImage', path: resolvePath(cwd, image.path) })),
      ];
      const permissions = permissionOptions(options.permissionMode);
      if (live.isolationProjectId && options.permissionMode !== 'plan') permissions.sandbox = 'danger-full-access';
      const collaborationModel = model || live.model;
      const result = asRecord(await live.connection.call('turn/start', {
        threadId: live.threadId, input, cwd,
        ...(collaborationModel ? { collaborationMode: {
          mode: options.permissionMode === 'plan' ? 'plan' : 'default',
          settings: { model: collaborationModel, reasoning_effort: typeof options.effort === 'string' && options.effort !== 'default' ? options.effort : null, developer_instructions: null },
        } } : {}),
        ...(model ? { model } : {}),
        ...(typeof options.effort === 'string' && options.effort !== 'default' ? { effort: options.effort } : {}),
        approvalPolicy: permissions.approvalPolicy,
        sandboxPolicy: permissions.sandbox === 'danger-full-access'
          ? { type: 'dangerFullAccess' }
          : permissions.sandbox === 'read-only'
            ? { type: 'readOnly' }
            : { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false },
      }));
      const turnId = asRecord(result.turn).id;
      if (typeof turnId !== 'string') throw new Error('Codex App Server returned no turn id.');
      if (active.lastCompletedTurnId !== turnId && !active.id) { active.id = turnId; active.turnInProgress = true; }
      // Enrich the gateway-owned input instead of interpreting userMessage items.
      // The stable row id lets the frontend replace, then reconcile by native turn.
      const acceptedInput = options.acceptedUserMessage as NormalizedMessage | undefined;
      if (acceptedInput?.kind === 'text' && acceptedInput.role === 'user') {
        writer.send({ ...acceptedInput, transcriptAnchorId: turnId });
      }
      if (options.nativeGoal) {
        const config = asRecord(options.nativeGoal);
        const goal = asRecord(await live.connection.call('thread/goal/set', {
          threadId: live.threadId, origin: 'user', status: 'active',
          ...(typeof config.objective === 'string' ? { objective: config.objective } : {}),
          ...(config.tokenBudget !== undefined ? { tokenBudget: config.tokenBudget } : {}),
        })).goal as CodexGoal;
        live.goal = goal;
        live.goalCheckedAt = Date.now(); active.goalMutationPending = false;
        if (goal?.status === 'active' && context.hasPendingUserInput?.(appSessionId)) {
          live.goal = asRecord(await live.connection.call('thread/goal/set', { threadId: live.threadId, status: 'paused', origin: 'user' })).goal as CodexGoal;
        }
        if (live.goal?.status !== 'active' && !active.turnInProgress) active.resolve('completed');
      }
      const status = await done;
      await live.goalSync;
      const snapshots = await live.syncState?.();
      if (snapshots?.length) {
        // The registry imports this runtime; load its indexer only after runtime initialization.
        const { sessionSynchronizerService } = await import('@/modules/providers/services/session-synchronizer.service.js');
        for (const file of snapshots) await sessionSynchronizerService.synchronizeProviderFile('codex', file);
      }
      if (status === 'failed') throw active.connectionError ?? new Error('Codex App Server turn failed.');
      if (status === 'interrupted' || active.aborted) return;
      send(writer, createCompleteMessage({ provider: 'codex', sessionId: appSessionId, actualSessionId: live.threadId, exitCode: 0 }));
      notifyRunOutcome({ userId: writer.userId || null, provider: 'codex', sessionId: options.sessionId, runId: active.id, outcome: 'completed' });
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
      if (!active.aborted) {
        if (!active.errorShown) send(writer, createNormalizedMessage({ kind: 'error', provider: 'codex', sessionId: appSessionId, content: failure.message }));
        send(writer, createCompleteMessage({ provider: 'codex', sessionId: appSessionId, exitCode: 1 }));
        notifyRunOutcome({ userId: writer.userId || null, provider: 'codex', sessionId: options.sessionId, runId: active.id, outcome: 'failed', error: failure });
      }
    } finally {
      if (active.turnTimer) clearTimeout(active.turnTimer);
      if (active.interruptTimer) clearTimeout(active.interruptTimer);
      questions.finishTurn(appSessionId, active.aborted || Boolean(failure));
      live.active = null;
      if (failure) dispose(appSessionId);
      else if (liveThreads.get(appSessionId) === live) scheduleIdleClose(appSessionId, live);
    }
  },

  async steer(appSessionId: string, text: string): Promise<boolean> {
    const live = liveThreads.get(appSessionId);
    const active = live?.active;
    if (!live || !active?.id || active.aborted || !text.trim()) return false;
    const result = asRecord(await live.connection.call('turn/steer', {
      threadId: live.threadId,
      expectedTurnId: active.id,
      input: [{ type: 'text', text, text_elements: [] }],
    }));
    return result.turnId === active.id;
  },

  async abort(appSessionId: string): Promise<boolean> {
    const startup = starting.get(appSessionId);
    if (startup) startup.cancelled = true;
    const live = liveThreads.get(appSessionId);
    const active = live?.active;
    if (!live || !active || active.aborted) return Boolean(startup);
    active.aborted = true;
    try {
      if (live.goal?.status === 'active') await live.connection.call('thread/goal/set', { threadId: live.threadId, status: 'paused', origin: 'user' });
      if (!active.id) { active.resolve('interrupted'); return true; }
      await live.connection.call('turn/interrupt', { threadId: live.threadId, turnId: active.id });
      // An accepted interrupt can still fail to emit turn/completed. Close the
      // held child after a short grace period so the next turn can resume.
      if (live.active === active) {
        active.interruptTimer = setTimeout(() => {
          if (live.active !== active) return;
          active.resolve('interrupted');
          dispose(appSessionId);
        }, interruptGraceMs);
        active.interruptTimer.unref();
      }
      return true;
    } catch {
      active.aborted = false;
      return false;
    }
  },
  /** Sessions provider reverts through the existing writer, avoiding a second process owning the same thread. */
  async revertHistory(appSessionId: string, beforeTurnId: string): Promise<{ path: string | null } | null> {
    const live = liveThreads.get(appSessionId);
    if (!live) return null;
    if (live.active || starting.has(appSessionId) || live.goal?.status === 'active') {
      throw new AppError('会话仍在运行，不能 Revert。', { code: 'RUN_IN_PROGRESS', statusCode: 409 });
    }
    if (live.idleTimer) clearTimeout(live.idleTimer);
    try {
      const result = asRecord(await live.connection.call('thread/revert', { threadId: live.threadId, beforeTurnId }));
      await live.syncState?.();
      return { path: typeof asRecord(result.thread).path === 'string' ? asRecord(result.thread).path as string : null };
    } finally { dispose(appSessionId); }
  },

  async shutdownAll(): Promise<void> {
    for (const id of [...goalReaders.keys()]) closeGoalReader(id);
    for (const startup of starting.values()) startup.cancelled = true;
    const sessionIds = [...liveThreads.keys()];
    let shutdownTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        Promise.allSettled(sessionIds.map((sessionId) => this.abort(sessionId))),
        new Promise<void>((resolve) => {
          shutdownTimer = setTimeout(resolve, 3_000);
          shutdownTimer.unref();
        }),
      ]);
    } finally {
      if (shutdownTimer) clearTimeout(shutdownTimer);
    }
    for (const sessionId of sessionIds) dispose(sessionId);
  },
};
}

/** Used by the Codex provider when the App Server flag is enabled. */
export const codexAppServerRuntime = createCodexAppServerRuntime();
