import { getConnection, sessionsDb } from '@/modules/database/index.js';
import { providerRuntimeService } from '@/modules/providers/index.js';
import { chatRunRegistry, runDetachedChatTurn } from '@/modules/websocket/index.js';
import type { GoalSyncMetadata } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

function invalid(message: string, code = 'INVALID_CODEX_GOAL', statusCode = 400): never {
  throw new AppError(message, { code, statusCode });
}
function sessionOptions(sessionId: string) {
  const session = sessionsDb.getSessionById(sessionId);
  if (!session || session.provider !== 'codex') invalid('原生 Goal 仅支持 Codex 会话。', 'GOAL_UNSUPPORTED', 409);
  return { sessionId, cwd: session.project_path, projectPath: session.project_path, model: session.model ?? undefined, effort: session.effort ?? undefined, permissionMode: session.permission_mode ?? undefined };
}
function legacyObjective(sessionId: string) {
  const db = getConnection();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='continuous_tasks'").get()) return null;
  const row = db.prepare('SELECT record FROM continuous_tasks WHERE session_id=?').get(sessionId) as { record: string } | undefined;
  if (!row) return null;
  const task = JSON.parse(row.record);
  return `${task.objective}\n\n验收标准：\n${task.criteria}`;
}

type GoalValue = Awaited<ReturnType<typeof providerRuntimeService.readGoal>>;
// Bounded, process-local snapshots. Never persist credentials or infer completion
// from a failed read. Entries are scoped to native thread and execution settings.
const snapshots = new Map<string, { key: string; goal?: GoalValue; checkedAt?: number; pending?: Promise<GoalValue>; error?: string; retryAfter?: number }>();
function invalidateSnapshot(sessionId: string): void { snapshots.delete(sessionId); }
/** Message-sync attaches this memory-only observation without waiting for native Goal reads. */
export function peekGoalMetadata(sessionId: string): GoalSyncMetadata {
  const live = providerRuntimeService.peekGoal(sessionId);
  if (live && live.state !== 'unknown') return live;
  const entry = snapshots.get(sessionId);
  if (!entry?.checkedAt) return { state: 'unknown', checkedAt: null, stale: true };
  // Execution identity changes must never expose another native thread's snapshot.
  const options = sessionOptions(sessionId);
  const session = sessionsDb.getSessionById(sessionId)!;
  if (entry.key !== JSON.stringify([session.provider_session_id, options])) return { state: 'unknown', checkedAt: null, stale: true };
  const stale = Boolean(entry.pending || entry.error || Date.now() - entry.checkedAt > 5000);
  return { state: stale ? 'unknown' : entry.goal?.status ?? 'none', checkedAt: entry.checkedAt, stale };
}
async function readGoalSnapshot(sessionId: string, options: ReturnType<typeof sessionOptions>) {
  const session = sessionsDb.getSessionById(sessionId)!;
  const key = JSON.stringify([session.provider_session_id, options]);
  let entry = snapshots.get(sessionId);
  if (entry?.key !== key) { snapshots.delete(sessionId); entry = undefined; }
  if (!entry) {
    if (snapshots.size >= 256) snapshots.delete(snapshots.keys().next().value!);
    entry = { key };
    snapshots.set(sessionId, entry);
  }
  const owned = entry;
  const refresh = () => {
    if (!owned.pending) {
      const started = performance.now();
      owned.pending = providerRuntimeService.readGoal(sessionId, options).then(goal => {
        if (snapshots.get(sessionId) === owned) { owned.goal = goal; owned.checkedAt = Date.now(); owned.error = undefined; owned.retryAfter = undefined; }
        return goal;
      }).catch(error => {
        if (snapshots.get(sessionId) === owned) { owned.error = 'Goal 状态刷新失败，保留最近确认的状态。'; owned.retryAfter = Date.now() + 5000; }
        throw error;
      }).finally(() => {
        owned.pending = undefined;
        console.info('[GoalSnapshot] refresh finished', { sessionId, elapsedMs: Math.round(performance.now() - started) });
      });
    }
    return owned.pending;
  };
  // A live runtime can answer immediately. Idle views get the last confirmed
  // state without waiting for container preparation; revalidate in background.
  if (owned.checkedAt === undefined) await refresh();
  else if (Date.now() >= (owned.retryAfter ?? 0)) {
    if (providerRuntimeService.hasRuntime(sessionId)) await refresh().catch(() => {});
    else if (Date.now() - owned.checkedAt > 5000) void refresh().catch(() => {});
  }
  return { goal: owned.goal ?? null, checkedAt: owned.checkedAt, stale: Boolean(owned.pending || owned.error), refreshError: owned.error };
}

// Serialize edits for one session; never hold this lock while a model turn runs.
const editing = new Set<string>();

async function admitGoal(sessionId: string, userId: number, content: string, options: Record<string, unknown>) {
  await new Promise<void>((resolve, reject) => {
    void runDetachedChatTurn({ sessionId, userId, content, options, onAccepted: resolve }, { runtime: providerRuntimeService })
      .then(result => { if (!result.started || result.error) reject(new AppError(result.error ?? 'Goal未启动。', { code: result.code ?? 'GOAL_START_FAILED', statusCode: 409 })); })
      .catch(reject);
  });
}

async function resumeExistingGoal(sessionId: string, userId: number) {
  const options = sessionOptions(sessionId);
  if (sessionsDb.getSessionListState(sessionId) !== 'project') invalid('请先将会话移至 Active。');
  const goal = await providerRuntimeService.readGoal(sessionId, options);
  if (!goal || goal.status === 'complete') invalid('没有可继续的 Goal，请设置新目标。');
  if (goal.status === 'budgetLimited') invalid('已达到预算或用量限制，请先调整预算或等待额度恢复。');
  if (chatRunRegistry.isProcessing(sessionId) || providerRuntimeService.hasBackgroundWork(sessionId)) invalid('请等待当前轮结束。', 'RUN_IN_PROGRESS', 409);
  await admitGoal(sessionId, userId, '继续当前 Codex 原生 Goal，保持既定目标、验收标准及授权范围。', { ...options, nativeGoal: {} });
  return { accepted: true };
}

/** Used by authenticated task routes; native Codex state is the sole goal/usage authority. */
export const continuousTasks = {
  async get(sessionId: string) {
    const options = sessionOptions(sessionId);
    try {
      return { supported: true, ...await readGoalSnapshot(sessionId, options), busy: chatRunRegistry.isProcessing(sessionId), legacyObjective: legacyObjective(sessionId) };
    } catch (error) {
      if (error instanceof AppError && error.code === 'GOAL_UNSUPPORTED') return { supported: false, goal: null, reason: error.message, busy: false, legacyObjective: null };
      throw error;
    }
  },
  async start(sessionId: string, userId: number, body: Record<string, unknown>) {
    const options = sessionOptions(sessionId);
    if (editing.has(sessionId)) invalid('正在保存目标，请稍后重试。', 'GOAL_EDIT_IN_PROGRESS', 409);
    if (['criteria', 'maxRounds', 'hours'].some(key => key in body)) invalid('持续任务已升级为原生 Goal，请刷新页面后确认目标及Token预算。', 'GOAL_CLIENT_UPGRADE_REQUIRED');
    const objective = typeof body.objective === 'string' ? body.objective.trim() : '';
    if (!objective || objective.length > 4000) invalid('目标及验收标准须为1–4000个字符。');
    if (body.tokenBudget !== undefined && body.tokenBudget !== null && (!Number.isSafeInteger(body.tokenBudget) || Number(body.tokenBudget) <= 0)) invalid('Token预算必须为正整数，或留空不限额。');
    if (sessionsDb.getSessionListState(sessionId) !== 'project') invalid('请先将会话移至 Active。');
    // Only capability validation belongs before admission. Native RPC errors are
    // reported by the reserved run, just like ordinary chat startup failures.
    providerRuntimeService.assertGoalSupport();
    if (chatRunRegistry.isProcessing(sessionId) || providerRuntimeService.hasBackgroundWork(sessionId)) invalid('请先暂停 Goal 并等待当前轮结束。', 'RUN_IN_PROGRESS', 409);
    invalidateSnapshot(sessionId);
    const nativeGoal = { objective, ...(body.tokenBudget !== undefined ? { tokenBudget: body.tokenBudget } : {}) };
    await admitGoal(sessionId, userId, `启动 Codex 原生 Goal：\n${objective}`, { ...options, nativeGoal });
    return { accepted: true };
  },
  async update(sessionId: string, userId: number, body: Record<string, unknown>) {
    const options = sessionOptions(sessionId);
    const objective = typeof body.objective === 'string' ? body.objective.trim() : '';
    if (!objective || objective.length > 4000 || typeof body.expectedObjective !== 'string'
      || (body.resume !== undefined && typeof body.resume !== 'boolean')) invalid('请提供有效目标、原目标以及继续选项。');
    if (sessionsDb.getSessionListState(sessionId) !== 'project') invalid('请先将会话移至 Active。', 'GOAL_READ_ONLY', 409);
    if (editing.has(sessionId)) invalid('正在保存目标，请稍后重试。', 'GOAL_EDIT_IN_PROGRESS', 409);
    editing.add(sessionId);
    try {
      invalidateSnapshot(sessionId);
      const goal = await providerRuntimeService.updateGoal(sessionId, objective, body.expectedObjective as string, options);
      const session = sessionsDb.getSessionById(sessionId)!;
      snapshots.set(sessionId, { key: JSON.stringify([session.provider_session_id, options]), goal, checkedAt: Date.now() });
      let resumeError: string | undefined;
      if (body.resume) {
        try { await resumeExistingGoal(sessionId, userId); }
        catch (error) { resumeError = error instanceof Error ? error.message : '继续失败'; }
      }
      return { supported: true, goal, busy: chatRunRegistry.isProcessing(sessionId), checkedAt: Date.now(), stale: false,
        ...(resumeError ? { resumeError: `目标已保存，但未能继续：${resumeError}` } : {}) };
    } finally { editing.delete(sessionId); }
  },
  async action(sessionId: string, action: unknown, userId: number) {
    if (editing.has(sessionId)) invalid('正在保存目标，请稍后重试。', 'GOAL_EDIT_IN_PROGRESS', 409);
    const options = sessionOptions(sessionId);
    invalidateSnapshot(sessionId);
    if (action === 'pause' || action === 'clear') {
      const goal = await providerRuntimeService.controlGoal(sessionId, action, options);
      const session = sessionsDb.getSessionById(sessionId)!;
      snapshots.set(sessionId, { key: JSON.stringify([session.provider_session_id, options]), goal, checkedAt: Date.now() });
      return { supported: true, goal, busy: chatRunRegistry.isProcessing(sessionId), legacyObjective: legacyObjective(sessionId) };
    }
    if (action !== 'resume') invalid('未知 Goal 操作。');
    return resumeExistingGoal(sessionId, userId);
  },
};

/** Server startup disables the retired custom loop without deleting private objectives or activating native Goals. */
export function initializeContinuousTasks() {
  const db = getConnection();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='continuous_tasks'").get()) return;
  for (const row of db.prepare('SELECT session_id,record FROM continuous_tasks').all() as { session_id: string; record: string }[]) {
    const task = JSON.parse(row.record);
    if (task.status === 'active' || task.pending) {
      task.status = 'paused'; task.pending = false; task.note = '自建循环已停用；请确认目标与原生Token预算后启动Goal';
      db.prepare('UPDATE continuous_tasks SET record=? WHERE session_id=?').run(JSON.stringify(task), row.session_id);
    }
  }
  return () => {};
}
