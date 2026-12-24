import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CodexAppServerConnection } from '@/modules/providers/list/codex/codex-app-server-connection.provider.js';
import { createCodexAppServerRuntime } from '@/modules/providers/list/codex/codex-app-server-runtime.provider.js';
import { CodexSessionsProvider } from '@/modules/providers/list/codex/codex-sessions.provider.js';
import type { ProviderRuntimeContext } from '@/shared/types.js';

test('bundled Codex drives native Goal rounds, accounts budget and reads persisted state without waking it', { timeout: 30000 }, async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'cloudcli-native-goal-'));
  const previousHome = process.env.CODEX_HOME;
  let requests = 0, explicitTurns = 0;
  let releaseModel!: () => void;
  const configured = new Promise<void>(resolve => { releaseModel = resolve; });
  // A real App Server talks exclusively to this local fixture, never a paid upstream.
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* Drain request without logging prompts or credentials. */ }
    requests++;
    await configured; // Deterministic barrier: first model response follows Goal activation.
    const id = `response_${requests}`;
    const item = { id: `message_${requests}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: `Native round ${requests}`, annotations: [] }] };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const emit = (type: string, data: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    emit('response.created', { response: { id, status: 'in_progress', output: [] } });
    emit('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress' } });
    emit('response.content_part.added', { item_id: item.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
    emit('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text });
    emit('response.output_text.done', { item_id: item.id, output_index: 0, content_index: 0, text: item.content[0].text });
    emit('response.output_item.done', { output_index: 0, item });
    emit('response.completed', { response: { id, status: 'completed', output: [item], usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } } });
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  await writeFile(path.join(home, 'config.toml'), `model_provider="fixture"\nmodel="gpt-6.1-sol"\n[model_providers.fixture]\nname="fixture"\nbase_url="http://127.0.0.1:${port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\n[features]\ngoals=true\n`);
  process.env.CODEX_HOME = home;
  const runtime = createCodexAppServerRuntime({
    resolveIsolation: () => null,
    createConnection: () => {
      const connection = new CodexAppServerConnection();
      return {
        async call(method, params) {
          if (method === 'turn/start') explicitTurns++;
          const result = await connection.call(method, params);
          if (method === 'thread/goal/set' && (params as { status?: string })?.status === 'active') releaseModel();
          return result;
        },
        subscribe: connection.subscribe.bind(connection), close: connection.close.bind(connection),
        onRequest: connection.onRequest.bind(connection), respond: connection.respond.bind(connection),
      };
    },
  });
  const output: Record<string, unknown>[] = [];
  let threadId = '';
  const sessions = new CodexSessionsProvider();
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null, resolveResumeModel: async () => 'gpt-6.1-sol',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }), isProviderInstalled: async () => true,
    normalizeMessage: (event, id) => sessions.normalizeMessage(event, id),
  };
  try {
    await runtime.run('Verify native Goal fixture', { sessionId: 'fixture', cwd: home, permissionMode: 'bypassPermissions', nativeGoal: { objective: 'Verify fixture with evidence', tokenBudget: 360 } }, {
      isWebSocketWriter: true, send: event => output.push(event as Record<string, unknown>), setSessionId: id => { threadId = id; },
    }, context);
    const goal = await runtime.goals.read('fixture', {}, context);
    assert.ok(goal); assert.equal(goal.status, 'budgetLimited'); assert.equal(goal.tokensUsed, 360);
    assert.equal(requests, 3); assert.equal(explicitTurns, 1, 'continuation turns must come from Codex, not host prompt injection');
    assert.equal(output.filter(event => event.kind === 'complete').length, 1);
    assert.ok(output.some(event => event.kind === 'text' && event.content === 'Native round 3'));
    await runtime.shutdownAll();
    const persisted = await runtime.goals.read('fixture', {}, { ...context, resolveProviderSessionId: () => threadId });
    assert.equal(persisted?.status, 'budgetLimited'); assert.equal(requests, 3, 'read must never resume native execution');
    const revised = await runtime.goals.update('fixture', 'Revised fixture objective', goal.objective, {}, { ...context, resolveProviderSessionId: () => threadId });
    assert.equal(revised.objective, 'Revised fixture objective');
    assert.equal(revised.status, goal.status); assert.equal(revised.tokensUsed, goal.tokensUsed);
    assert.equal(explicitTurns, 1, 'editing a persisted Goal must not start another turn');
    await runtime.goals.control('fixture', 'clear', {}, { ...context, resolveProviderSessionId: () => threadId });
    assert.equal(await runtime.goals.read('fixture', {}, { ...context, resolveProviderSessionId: () => threadId }), null);
    assert.equal(requests, 3, 'clearing persisted state must not start a thread');
  } finally {
    releaseModel(); await runtime.shutdownAll(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (previousHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousHome;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
