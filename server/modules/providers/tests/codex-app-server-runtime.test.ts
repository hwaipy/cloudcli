import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { createCodexAppServerRuntime } from '@/modules/providers/list/codex/codex-app-server-runtime.provider.js';
import { CodexSessionsProvider } from '@/modules/providers/list/codex/codex-sessions.provider.js';
import type { ProviderRuntimeContext } from '@/shared/index.js';

type Event = Record<string, unknown>;

class ScriptedConnection {
  calls: string[] = [];
  callParams: Array<{ method: string; params: unknown }> = [];
  requestHandler?: (id: string | number, method: string, params: unknown) => boolean;
  responses: Array<{ id: string | number; result: unknown }> = [];
  onRequest(handler: (id: string | number, method: string, params: unknown) => boolean): void { this.requestHandler = handler; }
  respond(id: string | number, result: unknown): void { this.responses.push({ id, result: JSON.parse(JSON.stringify(result)) }); }
  ask(id: string | number, params: Record<string, unknown> = {}): boolean {
    return this.requestHandler?.(id, 'item/tool/requestUserInput', {
      threadId: 'native-1', turnId: 'turn-1', itemId: 'question-item', isBlocking: true,
      questions: [{ id: 'choice', header: 'Choice', question: 'Which?', options: [{ label: 'A', description: 'First' }] }], ...params,
    }) ?? false;
  }
  goal: Event | null = null;
  closed = false;
  private listener: ((event: { method?: string; params?: unknown }) => void) | null = null;
  private onClose: ((error: Error) => void) | null = null;

  async call(method: string, params?: unknown): Promise<unknown> {
    this.calls.push(method);
    this.callParams.push({ method, params });
    if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: 'native-1' } };
    if (method === 'thread/goal/get') return { goal: this.goal };
    if (method === 'thread/goal/set') {
      const input = params as Event;
      this.goal = { threadId: 'native-1', objective: 'Fixture goal', status: 'active', tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 0, updatedAt: 0, ...this.goal, ...input };
      this.emit('thread/goal/updated', { turnId: null, goal: this.goal });
      return { goal: this.goal };
    }
    if (method === 'thread/goal/clear') { this.goal = null; this.emit('thread/goal/cleared', { turnId: null }); return {}; }
    if (method === 'turn/start') return { turn: { id: 'turn-1' } };
    if (method === 'turn/interrupt') return {};
    throw new Error(`Unexpected method: ${method}`);
  }

  subscribe(listener: (event: { method?: string; params?: unknown }) => void, onClose: (error: Error) => void): () => void {
    this.listener = listener;
    this.onClose = onClose;
    return () => { this.listener = null; this.onClose = null; };
  }

  emit(method: string, params: Record<string, unknown>): void {
    this.listener?.({ method, params: { threadId: 'native-1', turnId: 'turn-1', ...params } });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.(new Error('closed'));
  }
}

function setup(options: { turnTimeoutMs?: number; interruptGraceMs?: number } = {}) {
  const connection = new ScriptedConnection();
  const runtime = createCodexAppServerRuntime({
    createConnection: () => connection as never,
    resolveIsolation: () => null,
    idleMs: 30_000,
    ...options,
  });
  const events: Event[] = [];
  const sessions = new CodexSessionsProvider();
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async (_sessionId, requested) => requested || undefined,
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
    normalizeMessage: (event, sessionId) => sessions.normalizeMessage(event, sessionId),
    isProviderInstalled: async () => true,
  };
  const start = (extra: Record<string, unknown> = {}) => runtime.run('hello', { sessionId: 'app-1', cwd: '/tmp', permissionMode: 'acceptEdits', ...extra }, {
    isWebSocketWriter: true,
    send: (event) => events.push(event as Event),
  }, context);
  return { connection, runtime, events, start, context };
}

async function waitForStart(connection: ScriptedConnection): Promise<void> {
  for (let attempt = 0; attempt < 30 && !connection.calls.includes('turn/start'); attempt += 1) {
    await delay(1);
  }
  assert.ok(connection.calls.includes('turn/start'));
}

test('App Server deltas replace one message and retain final-answer phase', async () => {
  const { connection, runtime, events, start } = setup();
  const running = start();
  await waitForStart(connection);
  connection.emit('turn/started', { turnId: 'turn-1', turn: { id: 'turn-1' } });
  assert.ok(events.some((event) => event.kind === 'status' && event.text === '模型正在处理…'));
  connection.emit('item/started', { item: { type: 'agentMessage', id: 'answer-1', text: '', phase: 'final_answer' } });
  connection.emit('item/agentMessage/delta', { itemId: 'answer-1', delta: 'Hel' });
  connection.emit('item/agentMessage/delta', { itemId: 'answer-1', delta: 'lo' });
  connection.emit('item/completed', { item: { type: 'agentMessage', id: 'answer-1', text: 'Hello', phase: 'final_answer' } });
  connection.emit('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  await running;
  const answers = events.filter((event) => event.id === 'answer-1');
  assert.deepEqual(answers.map((event) => event.content), ['Hel', 'Hello', 'Hello']);
  assert.ok(answers.every((event) => event.codexPhase === 'final_answer'));
  assert.ok(events.some((event) => event.kind === 'complete' && event.exitCode === 0));
  await runtime.shutdownAll();
  assert.equal(connection.closed, true);
});

test('App Server streams cumulative token usage for the active session and turn', async () => {
  const { connection, runtime, events, start } = setup();
  const running = start();
  await waitForStart(connection);
  const tokenUsage = {
    total: { totalTokens: 157_123_456 },
    last: { inputTokens: 40_525, outputTokens: 170 },
    modelContextWindow: 258_400,
  };
  connection.emit('thread/tokenUsage/updated', { tokenUsage });
  connection.emit('thread/tokenUsage/updated', { turnId: 'another-turn', tokenUsage });
  connection.emit('thread/tokenUsage/updated', {
    tokenUsage: { ...tokenUsage, total: { totalTokens: 157_124_456 } },
  });
  connection.emit('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  await running;

  const budgets = events.filter((event) => event.kind === 'status' && event.text === 'token_budget');
  assert.equal(budgets.length, 2);
  assert.equal(budgets[1].sessionId, 'app-1');
  assert.deepEqual(budgets[0].tokenBudget, {
    used: 40_695,
    contextUsed: 40_695,
    total: 258_400,
    sessionTotalTokens: 157_123_456,
    inputTokens: 40_525,
    outputTokens: 170,
    breakdown: { input: 40_525, output: 170 },
  });
  assert.equal((budgets[1].tokenBudget as { sessionTotalTokens: number }).sessionTotalTokens, 157_124_456);
  await runtime.shutdownAll();
});

test('a configured App Server turn limit reports the limit and releases its child', async () => {
  const { connection, events, start } = setup({ turnTimeoutMs: 20 });
  await start();
  assert.equal(connection.closed, true);
  assert.ok(events.some((event) => event.kind === 'error' && String(event.content).includes('configured running limit (20 ms)')));
  assert.ok(events.some((event) => event.kind === 'complete' && event.exitCode === 1));
});

test('a turn with no duration limit keeps running until App Server completes it', async () => {
  const { connection, runtime, events, start } = setup({ turnTimeoutMs: 0 });
  const running = start();
  await waitForStart(connection);
  let settled = false;
  void running.then(() => { settled = true; });

  await delay(40);
  assert.equal(settled, false);
  assert.equal(connection.closed, false);
  assert.equal(events.some((event) => event.kind === 'error'), false);

  connection.emit('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  await running;
  assert.ok(events.some((event) => event.kind === 'complete' && event.exitCode === 0));
  await runtime.shutdownAll();
});

test('accepted interrupt without completion releases its child after grace period', async () => {
  const { connection, runtime, start } = setup({ interruptGraceMs: 20 });
  const running = start();
  await waitForStart(connection);
  assert.equal(await runtime.abort('app-1'), true);
  await running;
  assert.equal(connection.closed, true);
  assert.ok(connection.calls.includes('turn/interrupt'));
});

test('runtime shutdown interrupts and closes an active App Server child', async () => {
  const { connection, runtime, start } = setup();
  const running = start();
  await waitForStart(connection);
  await runtime.shutdownAll();
  await running;
  assert.equal(connection.closed, true);
  assert.ok(connection.calls.includes('turn/interrupt'));
});

test('Codex question RPC is replayable, answers by question ID once, then continues streaming', async () => {
  const { connection, runtime, events, start } = setup();
  const running = start(); await waitForStart(connection);
  assert.equal(connection.ask('rpc-question'), true);
  const pending = runtime.permissions.listPending('app-1') as Array<{ requestId: string; input: unknown }>;
  assert.equal(pending.length, 1);
  assert.equal(runtime.permissions.listPending('another-session').length, 0);
  assert.ok(events.some((event) => event.kind === 'permission_request'));
  runtime.permissions.resolve(pending[0].requestId, { allow: true, updatedInput: { answers: { choice: 'A' } } });
  runtime.permissions.resolve(pending[0].requestId, { allow: true, updatedInput: { answers: { choice: 'B' } } });
  assert.deepEqual(connection.responses, [{ id: 'rpc-question', result: { answers: { choice: { answers: ['A'] } } } }]);
  assert.equal(runtime.permissions.listPending('app-1').length, 0);
  connection.emit('item/completed', { item: { id: 'final-question-answer', type: 'agentMessage', text: 'Continued', phase: 'final_answer' } });
  connection.emit('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  await running;
  assert.ok(events.some((event) => event.content === 'Continued'));
  assert.ok(events.some((event) => event.kind === 'permission_resolved'));
  await runtime.shutdownAll();
});

test('non-blocking questions survive completion, native resolution retracts them after the turn', async () => {
  const { connection, runtime, events, start } = setup();
  const running = start(); await waitForStart(connection);
  assert.equal(connection.ask(12, { isBlocking: false }), true);
  connection.emit('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  await running;
  assert.equal(runtime.permissions.listPending('app-1').length, 1);
  connection.emit('serverRequest/resolved', { requestId: 12 });
  assert.equal(runtime.permissions.listPending('app-1').length, 0);
  assert.ok(events.some((event) => event.kind === 'permission_cancelled'));
  await runtime.shutdownAll();
});

test('stale, malformed and wrong-thread questions are refused; interrupt cleans pending prompts', async () => {
  const { connection, runtime, start } = setup();
  const running = start(); await waitForStart(connection);
  assert.equal(connection.ask(1, { threadId: 'other' }), false);
  assert.equal(connection.ask(1, { turnId: 'old-turn' }), false);
  assert.equal(connection.ask(1, { questions: null }), false);
  assert.equal(connection.ask(1), true);
  await runtime.abort('app-1');
  connection.emit('turn/completed', { turn: { id: 'turn-1', status: 'interrupted' } });
  await running;
  assert.equal(runtime.permissions.listPending('app-1').length, 0);
  await runtime.shutdownAll();
});

test('skipping yields empty answers, while secret answers are never echoed into transcript frames', async () => {
  const { connection, runtime, events, start } = setup();
  const running = start(); await waitForStart(connection);
  connection.ask(4);
  let pending = runtime.permissions.listPending('app-1') as Array<{ requestId: string }>;
  runtime.permissions.resolve(pending[0].requestId, { allow: false });
  assert.deepEqual(connection.responses[0].result, { answers: {} });
  connection.ask(5, { questions: [{ id: 'token', header: 'Secret', question: 'Secret?', options: null, isSecret: true }] });
  pending = runtime.permissions.listPending('app-1') as Array<{ requestId: string }>;
  runtime.permissions.resolve(pending[0].requestId, { allow: true, updatedInput: { answers: { token: 'test-sensitive-answer' } } });
  assert.deepEqual(connection.responses[1].result, { answers: { token: { answers: ['test-sensitive-answer'] } } });
  assert.ok(!JSON.stringify(events).includes('test-sensitive-answer'));
  connection.emit('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  await running; await runtime.shutdownAll();
});

test('the plan permission choice selects native Codex Plan collaboration mode', async () => {
  const { connection, runtime, start } = setup();
  const running = start({ permissionMode: 'plan', model: 'gpt-6-luna' });
  await waitForStart(connection);
  const params = connection.callParams.find((call) => call.method === 'turn/start')!.params as { collaborationMode: unknown };
  assert.deepEqual(params.collaborationMode, { mode: 'plan', settings: { model: 'gpt-6-luna', reasoning_effort: null, developer_instructions: null } });
  connection.emit('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  await running; await runtime.shutdownAll();
});

test('binds the gateway input to its native turn without duplicating native userMessage items', async () => {
  const { connection, runtime, events, start } = setup();
  const input = { id: 'local_request', kind: 'text', role: 'user', content: 'hello', sessionId: 'app-1', provider: 'codex', timestamp: '2026-11-05T00:00:00Z' };
  const running = start({ acceptedUserMessage: input });
  await waitForStart(connection);
  connection.emit('item/completed', { item: { type: 'userMessage', id: 'native-user', content: [{ type: 'text', text: 'hello' }] } });
  connection.emit('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  await running;
  const inputs = events.filter(event => event.role === 'user');
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].id, 'local_request');
  assert.equal(inputs[0].transcriptAnchorId, 'turn-1');
  await runtime.shutdownAll();
});


test('native Goal owns automatic turns without additional host turn/start or premature completion', async () => {
  const { connection, runtime, events, start, context } = setup();
  const running = start({ nativeGoal: { objective: 'Verify fixture', tokenBudget: 500 } });
  await waitForStart(connection);
  for (let i = 0; i < 20 && !connection.calls.includes('thread/goal/set'); i++) await delay(1);
  connection.emit('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  await delay(1);
  assert.equal(events.some(event => event.kind === 'complete'), false);
  connection.emit('turn/started', { turnId: 'turn-2', turn: { id: 'turn-2', status: 'inProgress' } });
  connection.emit('item/completed', { turnId: 'turn-2', item: { type: 'agentMessage', id: 'native-answer-2', text: 'Second native round', phase: 'final_answer' } });
  connection.emit('thread/goal/updated', { turnId: 'turn-2', goal: { ...connection.goal, status: 'budgetLimited', tokensUsed: 500 } });
  connection.goal = { ...connection.goal, status: 'budgetLimited', tokensUsed: 500 };
  connection.emit('turn/completed', { turnId: 'turn-2', turn: { id: 'turn-2', status: 'completed' } });
  await running;
  assert.equal(connection.calls.filter(method => method === 'turn/start').length, 1);
  assert.ok(events.some(event => event.kind === 'text' && event.content === 'Second native round'));
  assert.equal(events.filter(event => event.kind === 'complete').length, 1);
  assert.equal((await runtime.goals.read('app-1', {}, context))?.status, 'budgetLimited');
  await runtime.shutdownAll();
});

test('pause or clear stops future native rounds while preserving the current turn', async () => {
  const { connection, runtime, events, start, context } = setup();
  const running = start({ nativeGoal: { objective: 'Pause fixture' } });
  await waitForStart(connection);
  for (let i = 0; i < 20 && !connection.calls.includes('thread/goal/set'); i++) await delay(1);
  await runtime.goals.control('app-1', 'pause', {}, context);
  assert.equal(events.some(event => event.kind === 'complete'), false);
  assert.equal(connection.calls.includes('turn/interrupt'), false);
  connection.emit('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  await running;
  await runtime.goals.control('app-1', 'clear', {}, context);
  assert.equal(await runtime.goals.read('app-1', {}, context), null);
  await runtime.shutdownAll();
});

test('reading stored Goal never resumes or starts a thread', async () => {
  const { connection, runtime, context } = setup();
  await runtime.goals.read('app-1', {}, { ...context, resolveProviderSessionId: () => 'native-1' });
  assert.deepEqual(connection.calls, ['thread/goal/get']);
  assert.equal(connection.closed, false, 'the read-only transport remains reusable');
  await runtime.goals.read('app-1', {}, { ...context, resolveProviderSessionId: () => 'native-1' });
  assert.deepEqual(connection.calls, ['thread/goal/get', 'thread/goal/get']);
  await runtime.shutdownAll();
  await delay(0);
  assert.equal(connection.closed, true);
});

test('stop in the native continuation gap pauses the Goal even without a turn id', async () => {
  const { connection, runtime, start } = setup();
  const running = start({ nativeGoal: { objective: 'Stop fixture' } });
  await waitForStart(connection);
  for (let i = 0; i < 20 && !connection.calls.includes('thread/goal/set'); i++) await delay(1);
  connection.emit('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  assert.equal(await runtime.abort('app-1'), true);
  await running;
  assert.equal(connection.goal?.status, 'paused');
  await runtime.shutdownAll();
});

test('queued UI input during Goal setup pauses native continuation before yielding the run', async () => {
  const { connection, runtime, context, start } = setup();
  context.hasPendingUserInput = () => true;
  const running = start({ nativeGoal: { objective: 'Yield to input' } });
  await waitForStart(connection);
  for (let i = 0; i < 20 && connection.goal?.status !== 'paused'; i++) await delay(1);
  assert.equal(connection.goal?.status, 'paused');
  connection.emit('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  await running;
  await runtime.shutdownAll();
});

test('opening a stored active Goal pauses it before thread resume so no unowned auto turn can start', async () => {
  const { connection, runtime, context, start } = setup();
  connection.goal = { threadId: 'native-1', objective: 'Stored goal', status: 'active' };
  context.resolveProviderSessionId = () => 'native-1';
  const running = start();
  await waitForStart(connection);
  assert.deepEqual(connection.calls.slice(0, 4), ['thread/goal/get', 'thread/goal/set', 'thread/resume', 'turn/start']);
  assert.equal(connection.goal.status, 'paused');
  connection.emit('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  await running;
  await runtime.shutdownAll();
});

test('stop during Goal preparation never starts a model turn after the stop', async () => {
  const { connection, runtime, context, start } = setup();
  let resolveModel!: (model: string) => void;
  context.resolveResumeModel = () => new Promise<string>(resolve => { resolveModel = resolve; });
  const running = start({ nativeGoal: { objective: 'Cancel before initialization' } });
  await assert.rejects(start({ nativeGoal: { objective: 'Do not overlap preparation' } }), /尚未结束/);
  assert.equal(await runtime.abort('app-1'), true);
  resolveModel('fixture-model');
  await running;
  assert.equal(connection.calls.includes('turn/start'), false);
  assert.equal(connection.calls.includes('thread/goal/set'), false);
  await runtime.shutdownAll();
});

test('plan/side-chat turns stay read-only and never request write escalation', async () => {
  const { connection, runtime, start } = setup();
  const running = start({ permissionMode: 'plan', model: 'test-model' });
  await waitForStart(connection);
  const opened = connection.callParams.find(call => call.method === 'thread/start')?.params as Event;
  const turn = connection.callParams.find(call => call.method === 'turn/start')?.params as Event;
  assert.equal(opened.sandbox, 'read-only');
  assert.equal(opened.approvalPolicy, 'never');
  assert.deepEqual(turn.sandboxPolicy, { type: 'readOnly' });
  assert.equal(turn.approvalPolicy, 'never');
  connection.emit('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  await running;
  await runtime.shutdownAll();
});

test('concurrent cold Goal reads coalesce and reuse one reader until native identity changes', async () => {
 const made: ScriptedConnection[] = [];
 const runtime = createCodexAppServerRuntime({ resolveIsolation: () => null, createConnection: () => { const c=new ScriptedConnection();made.push(c);return c as never; } });
 const {context}=setup();let thread='native-1';
 const ctx={...context,resolveProviderSessionId:()=>thread};
 await Promise.all([runtime.goals.read('reader',{},ctx),runtime.goals.read('reader',{},ctx)]);
 assert.equal(made.length,1);assert.equal(made[0].calls.length,1);
 await runtime.goals.read('reader',{},ctx);assert.equal(made.length,1);
 thread='native-2';await runtime.goals.read('reader',{},ctx);
 assert.equal(made.length,2);assert.equal(made[0].closed,true);
 await runtime.shutdownAll();
});

test('editing a live Goal uses its owning connection, preserves lifecycle and rejects stale editors',async()=>{
 const {runtime,connection,start,context}=setup();
 const running=start({nativeGoal:{objective:'Original',tokenBudget:1000}});
 while(!connection.goal)await delay(1);
 const initial={...connection.goal};
 const updated=await runtime.goals.update('app-1','Revised','Original',{},context);
 assert.equal(updated.objective,'Revised');assert.equal(updated.status,'active');assert.equal(updated.tokensUsed,initial.tokensUsed);
 const mutation=connection.callParams.filter(x=>x.method==='thread/goal/set').at(-1)?.params as Event;
 assert.equal(mutation.status,undefined);assert.equal(mutation.tokenBudget,undefined);
 const writes=connection.calls.filter(x=>x==='thread/goal/set').length;
 await runtime.goals.update('app-1','Revised','Original',{},context);
 assert.equal(connection.calls.filter(x=>x==='thread/goal/set').length,writes,'lost ACK retry does not write again');
 await assert.rejects(runtime.goals.update('app-1','Conflict','Original',{},context),/其他操作/);
 await runtime.goals.control('app-1','pause',{},context);
 connection.emit('turn/completed',{turn:{id:'turn-1',status:'completed'}});await running;
 const paused=await runtime.goals.update('app-1','Paused revision','Revised',{},context);assert.equal(paused.status,'paused');
 await runtime.goals.control('app-1','clear',{},context);
 await assert.rejects(runtime.goals.update('app-1','Do not create','Paused revision',{},context),/没有可编辑/);
 await runtime.shutdownAll();
});
