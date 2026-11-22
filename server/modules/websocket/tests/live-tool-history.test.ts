import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createLiveToolHistory, liveToolHistory } from '@/modules/websocket/services/live-tool-history.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import type { NormalizedMessage } from '@/shared/types.js';
const tool = (overrides: Partial<NormalizedMessage> = {}): NormalizedMessage => ({ id: 'native-call', toolId: 'native-call', sessionId: 'native-provider-session', provider: 'codex', kind: 'tool_use', timestamp: '2026-11-20T00:00:00Z', toolName: 'Bash', toolInput: { command: 'SCRIPT_PRIVATE_MARKER ' + 'large script '.repeat(10000) }, status: 'in_progress', ...overrides });
async function fixture(run: (store: ReturnType<typeof createLiveToolHistory>, root: string) => Promise<void>) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'live-tool-tier-'));
    const store = createLiveToolHistory(root);
    try {
        await run(store, root);
    }
    finally {
        await store.flushPending().catch(() => { });
        await rm(root, { recursive: true, force: true });
    }
}
test('tool snapshots contain only category/status/ref; headers and payloads are independent and survive restart', async () => fixture(async (store, root) => {
    const first = store.project('app', 'run-one', tool())!;
    const output = 'OUTPUT_PRIVATE_MARKER ' + 'complete output '.repeat(50000);
    const result = store.project('app', 'run-one', tool({ id: 'native-result', kind: 'tool_result', status: 'completed', content: output, toolInput: undefined, toolName: undefined }))!;
    assert.equal(first.id, result.id);
    assert.equal(result.kind, 'tool_use');
    assert.ok(JSON.stringify(result).length < 1000);
    assert.equal(JSON.stringify([first, result]).includes('PRIVATE_MARKER'), false);
    const ref = result.historyToolDetail!;
    const headers = await store.headers('app', ref.revision, [ref.id]);
    assert.match(headers[0].preview, /SCRIPT_PRIVATE_MARKER/);
    assert.ok(headers[0].preview.length <= 200);
    assert.equal('toolInput' in headers[0], false);
    assert.equal(headers[0].status, 'completed');
    const detail = await store.detail('app', ref.revision, ref.id);
    assert.equal(detail.sessionId, 'app');
    assert.deepEqual(detail.toolInput, tool().toolInput);
    assert.equal(detail.toolResult?.content, output);
    await store.flushPending();
    const restarted = createLiveToolHistory(root);
    assert.equal((await restarted.detail('app', ref.revision, ref.id)).toolResult?.content, output);
    await assert.rejects(() => store.detail('another-session', ref.revision, ref.id), { code: 'HISTORY_SNAPSHOT_EXPIRED' });
    await assert.rejects(() => store.headers('app', ref.revision, Array(101).fill(ref.id)), { code: 'INVALID_TOOL_IDS' });
    await assert.rejects(() => store.detail('app', ref.revision, '../../input'), { code: 'HISTORY_SNAPSHOT_EXPIRED' });
}));
test('new runs cannot reuse old payload identity; ordinary text and interactive questions remain available', async () => fixture(async (store) => {
    const first = store.project('app', 'first-run', tool())!;
    const second = store.project('app', 'second-run', tool({ toolInput: { command: 'second command' } }))!;
    assert.notEqual(first.historyToolDetail!.revision, second.historyToolDetail!.revision);
    assert.deepEqual((await store.detail('app', first.historyToolDetail!.revision, first.historyToolDetail!.id)).toolInput, tool().toolInput);
    const text: NormalizedMessage = { id: 'reply', kind: 'text', role: 'assistant', provider: 'codex', sessionId: 'native', timestamp: tool().timestamp, content: 'Complete prose stays streamed' };
    assert.equal(store.project('app', 'first-run', text), text);
    const question = tool({ id: 'ask', toolId: 'ask', toolName: 'AskUserQuestion', toolInput: { questions: [{ question: 'Choose?', options: [{ label: 'yes' }] }] }, parentToolUseId: 'agent' });
    const ask = store.project('app', 'first-run', question)!;
    assert.deepEqual(ask.toolInput, question.toolInput);
    assert.equal(ask.parentToolUseId, undefined);
    assert.equal(ask.historyToolDetail, undefined);
    const answer = tool({ id: 'answer', toolId: 'ask', kind: 'tool_result', toolName: undefined, toolInput: undefined, content: 'Answer accepted' });
    assert.deepEqual(store.project('app', 'first-run', answer), { ...answer, parentToolUseId: undefined });
    const approval = tool({ id: 'permission', kind: 'permission_request', toolInput: { command: 'requires user review' } });
    assert.equal(store.project('app', 'first-run', approval), approval);
}));
test('subagent tool payloads do not bypass projection and are readable only inside requested parent detail', async () => fixture(async (store) => {
    const parent = store.project('app', 'run-agent', tool({ id: 'agent', toolId: 'agent', toolName: 'Task', toolInput: { prompt: 'agent prompt' } }))!;
    const child = store.project('app', 'run-agent', tool({ id: 'child', toolId: 'child', parentToolUseId: 'agent' }))!;
    const done = store.project('app', 'run-agent', tool({ id: 'child-result', toolId: 'child', parentToolUseId: 'agent', kind: 'tool_result', toolName: undefined, toolInput: undefined, content: 'SUBAGENT_PRIVATE_RESULT', status: 'completed' }))!;
    assert.equal(child.id, parent.id);
    assert.equal(done.id, parent.id);
    assert.equal(JSON.stringify(done).includes('SUBAGENT_PRIVATE_RESULT'), false);
    const ref = parent.historyToolDetail!;
    const body = await store.detail('app', ref.revision, ref.id);
    assert.equal(body.subagentTools?.[0].toolResult?.content, 'SUBAGENT_PRIVATE_RESULT');
}));
test('inline live images become authenticated lazy asset references', async () => fixture(async (store) => {
    const text = tool({ id: 'image-user', kind: 'text', role: 'user', toolId: undefined, toolName: undefined, toolInput: undefined, images: [{ name: 'image.png', data: 'data:image/png;base64,aGVsbG8=' }] });
    const wire = store.project('app', 'image-run', text)!;
    assert.equal(JSON.stringify(wire).includes('aGVsbG8='), false);
    const image = (wire.images as Array<{
        historyAsset: {
            sessionId: string;
            revision: string;
            id: string;
        };
    }>)[0];
    assert.equal((await store.asset('app', image.historyAsset.revision, image.historyAsset.id)).body.toString(), 'hello');
}));
test('storage failure never falls back to sending full tool content', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'live-tool-failure-'));
    const file = path.join(root, 'not-a-directory');
    await writeFile(file, 'fixture');
    const store = createLiveToolHistory(file);
    try {
        const wire = store.project('app', 'failure-run', tool())!;
        assert.equal(JSON.stringify(wire).includes('SCRIPT_PRIVATE_MARKER'), false);
        const ref = wire.historyToolDetail!;
        await assert.rejects(() => store.detail('app', ref.revision, ref.id), { code: 'LIVE_TOOL_HISTORY_UNAVAILABLE' });
    }
    finally {
        await store.flushPending().catch(() => { });
        await rm(root, { recursive: true, force: true });
    }
});
test('gateway broadcast and sequence-ordered reconnect replay both contain compact tools, never complete stdout', async () => {
    const sessionId = `wire-live-${Date.now()}`, frames: NormalizedMessage[] = [];
    const connection = { readyState: 1, send: (payload: string) => frames.push(JSON.parse(payload)) };
    const run = chatRunRegistry.startRun({ appSessionId: sessionId, provider: 'codex', providerSessionId: null, userId: null, connection })!;
    try {
        run.writer.send(tool());
        for (let i = 0; i < 50; i++)
            run.writer.send(tool({ kind: 'tool_result', id: 'result', toolName: undefined, toolInput: undefined, content: `LATEST_OUTPUT_${i} ` + 'x'.repeat(20000), status: i === 49 ? 'completed' : 'in_progress' }));
        const replay = chatRunRegistry.replayEvents(sessionId, 0);
        assert.equal(replay.length, 1);
        assert.equal(replay[0].historyToolDetail?.version, 51);
        assert.equal(JSON.stringify(frames).includes('LATEST_OUTPUT'), false);
        assert.ok(Buffer.byteLength(JSON.stringify(frames)) < 50000);
        const ref = replay[0].historyToolDetail!;
        assert.match((await liveToolHistory.detail(sessionId, ref.revision, ref.id)).toolResult?.content ?? '', /^LATEST_OUTPUT_49/);
        run.writer.send({ id: 'prose', kind: 'text', provider: 'codex', sessionId: 'native', timestamp: tool().timestamp, role: 'assistant', content: 'FINAL_PROSE' });
        run.writer.sendComplete({ exitCode: 0 });
        const all = chatRunRegistry.replayEvents(sessionId, 0);
        assert.ok(all.some(message => message.content === 'FINAL_PROSE'));
        assert.equal(all.at(-1)?.kind, 'complete');
        assert.deepEqual(all.map(message => message.seq), all.map(message => message.seq).sort((a, b) => (a ?? 0) - (b ?? 0)));
    }
    finally {
        chatRunRegistry.clearAll();
        await liveToolHistory.flushPending();
    }
});
