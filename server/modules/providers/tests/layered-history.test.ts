import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, appendFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { sessionsDb } from '@/modules/database/index.js';
import { createLayeredHistoryService } from '@/modules/providers/services/layered-history.service.js';
import type { FetchHistoryResult, NormalizedMessage } from '@/shared/types.js';
const text = (id: string, content: string): NormalizedMessage => ({ id, sessionId: 'one', kind: 'text', provider: 'codex', role: 'assistant', timestamp: '2026-11-19T00:00:00.000Z', content });
async function fixture(run: (ctx: {
    root: string;
    source: string;
    history: FetchHistoryResult;
    service: ReturnType<typeof createLayeredHistoryService>;
    loads: () => number;
}) => Promise<void>) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'layered-history-'));
    const source = path.join(root, 'session.jsonl');
    await writeFile(source, '{"type":"session_meta","payload":{}}\n');
    const old = sessionsDb.getSessionById, oldProvider = sessionsDb.getSessionByProviderSessionId;
    sessionsDb.getSessionById = (() => ({ jsonl_path: source, provider: 'codex' })) as never;
    sessionsDb.getSessionByProviderSessionId = (() => undefined) as never;
    const history: FetchHistoryResult = { messages: [text('answer', 'Full reply'), { id: 'tool', sessionId: 'one', provider: 'codex', kind: 'tool_use', timestamp: '2026-11-19T00:00:01.000Z', toolId: 'native-tool', toolName: 'Bash', toolInput: { command: 'echo ' + 'secret-script'.repeat(5000) }, toolResult: { content: 'large-output'.repeat(100000), isError: false } }, text('last', 'Final reply')], total: 3, offset: 0, limit: null, hasMore: false };
    let count = 0;
    const load = async () => { count++; return history; };
    const service = createLayeredHistoryService(load, path.join(root, 'cache'));
    try {
        await run({ root, source, history, service, loads: () => count });
    }
    finally {
        sessionsDb.getSessionById = old;
        sessionsDb.getSessionByProviderSessionId = oldProvider;
        await rm(root, { recursive: true, force: true });
    }
}
test('outline, tool headers and details are separate; disk index survives service restart', async () => fixture(async ({ root, history, service, loads }) => {
    const [outline, coalesced] = await Promise.all([service.outline('one'), service.outline('one')]);
    assert.deepEqual(outline, coalesced);
    assert.equal(loads(), 1);
    assert.equal(outline.hasMore, false);
    assert.equal(outline.messages[0].content, 'Full reply');
    assert.equal(outline.messages.at(-1)?.content, 'Final reply');
    assert.ok(JSON.stringify(outline).length < 2000);
    assert.equal(JSON.stringify(outline).includes('secret-script'), false);
    assert.equal(JSON.stringify(outline).includes('large-output'), false);
    const ref = outline.messages[1].historyToolGroup!;
    assert.equal(ref.counts.script, 1);
    const page = await service.calls('one', ref.revision, ref.groupId);
    assert.equal(page.calls.length, 1);
    assert.ok(page.calls[0].preview.length <= 200);
    assert.equal('toolInput' in page.calls[0], false);
    const detail = await service.detail('one', ref.revision, page.calls[0].id);
    assert.deepEqual(detail.toolInput, history.messages[1].toolInput);
    assert.deepEqual(detail.toolResult, history.messages[1].toolResult);
    const restarted = createLayeredHistoryService(async () => { throw new Error('must not parse again'); }, path.join(root, 'cache'));
    assert.deepEqual(await restarted.outline('one'), outline);
    await assert.rejects(() => service.detail('another-session', ref.revision, page.calls[0].id), { code: 'HISTORY_SNAPSHOT_EXPIRED' });
    await assert.rejects(() => service.calls('one', '../../bad', ref.groupId), { code: 'HISTORY_SNAPSHOT_EXPIRED' });
}));
test('history mutations invalidate the outline, while old tools retain their immutable revision', async () => fixture(async ({ source, history, service, loads }) => {
    const old = await service.outline('one');
    const ref = old.messages[1].historyToolGroup!;
    history.messages[1] = { ...history.messages[1], toolResult: { content: 'new output', isError: false } };
    await appendFile(source, '{}\n');
    const next = await service.outline('one');
    assert.notEqual(next.historyRevision, old.historyRevision);
    assert.equal(loads(), 2);
    const oldCall = (await service.calls('one', ref.revision, ref.groupId)).calls[0];
    assert.notEqual((await service.detail('one', ref.revision, oldCall.id)).toolResult?.content, 'new output');
    const nextRef = next.messages[1].historyToolGroup!;
    const nextCall = (await service.calls('one', nextRef.revision, nextRef.groupId)).calls[0];
    assert.equal((await service.detail('one', nextRef.revision, nextCall.id)).toolResult?.content, 'new output');
}));
test('inline images become private lazy blobs; questions remain answerable', async () => fixture(async ({ history, service }) => {
    history.messages.unshift({ ...text('user', 'Question'), role: 'user', images: [{ name: 'one.png', data: 'data:image/png;base64,aGVsbG8=' }, { name: 'two.png', data: 'data:image/png;base64,d29ybGQ=' }] });
    history.messages.push({ id: 'ask', sessionId: 'one', provider: 'codex', kind: 'tool_use', timestamp: '2026-11-19T00:00:03Z', toolName: 'AskUserQuestion', toolInput: { questions: [{ question: 'Which?' }] } });
    const outline = await service.outline('one');
    const images = outline.messages[0].images as Array<{
        data?: string;
        historyAsset: {
            id: string;
            revision: string;
        };
    }>;
    assert.equal(images[0].data, undefined);
    assert.equal((await service.asset('one', images[0].historyAsset.revision, images[0].historyAsset.id)).body.toString(), 'hello');
    assert.equal((await service.asset('one', images[1].historyAsset.revision, images[1].historyAsset.id)).body.toString(), 'world');
    assert.ok(outline.messages.some(m => m.toolName === 'AskUserQuestion' && JSON.stringify(m.toolInput).includes('Which?')));
}));
test('tool header lists are paged and do not fetch or embed tool bodies', async () => fixture(async ({ history, service }) => {
    history.messages = Array.from({ length: 205 }, (_, i) => ({ ...history.messages[1], id: `t${i}`, toolId: `t${i}`, toolInput: { command: `command ${i}` } }));
    const outline = await service.outline('one');
    const ref = outline.messages[0].historyToolGroup!;
    assert.equal(ref.count, 205);
    const first = await service.calls('one', ref.revision, ref.groupId);
    const last = await service.calls('one', ref.revision, ref.groupId, 200);
    assert.equal(first.calls.length, 100);
    assert.equal(first.hasMore, true);
    assert.equal(last.calls.length, 5);
    assert.equal(last.hasMore, false);
    assert.equal(JSON.stringify(first).includes('large-output'), false);
}));
test('an append during parsing publishes a readable prefix and is reindexed on the next read', async () => fixture(async ({ root, source, history }) => {
    let loads = 0;
    const service = createLayeredHistoryService(async () => { loads++; if (loads === 1)
        await appendFile(source, '{}\n'); return history; }, path.join(root, 'append-cache'));
    assert.ok((await service.outline('one')).messages.length > 0);
    await service.outline('one');
    assert.equal(loads, 2);
}));
test('changing only an inherited parent invalidates a cached child', async () => fixture(async ({ root, source, history }) => {
    const parent = path.join(root, 'parent.jsonl');
    await writeFile(parent, '{"type":"session_meta","payload":{}}\n');
    await writeFile(source, JSON.stringify({ type: 'session_meta', payload: { history_base: { thread_id: 'parent', end_byte_offset: 1 } } }) + '\n');
    sessionsDb.getSessionByProviderSessionId = (() => ({ jsonl_path: parent })) as never;
    let loads = 0;
    const service = createLayeredHistoryService(async () => { loads++; return history; }, path.join(root, 'fork-cache'));
    const first = await service.outline('one');
    await appendFile(parent, '{}\n');
    const second = await service.outline('one');
    assert.equal(loads, 2);
    assert.notEqual(first.historyRevision, second.historyRevision);
}));


test('a corrupted disposable outline rebuilds instead of returning empty history',async()=>fixture(async({root,service,loads})=>{
 const first=await service.outline('one');
 const {createHash}=await import('node:crypto');const folder=createHash('sha256').update('one').digest('hex');
 await writeFile(path.join(root,'cache',folder,first.historyRevision!,'outline.gz'),'broken');
 const rebuilt=await service.outline('one');assert.equal(loads(),2);assert.equal(rebuilt.messages[0].content,'Full reply');assert.notEqual(rebuilt.historyRevision,first.historyRevision);
}));

test('runtime-liveness invalidation rebuilds an outline even when JSONL has not changed', async () => fixture(async ({ root, history }) => {
    let generation = 0, loads = 0;
    const service = createLayeredHistoryService(async () => { loads++; return history; }, path.join(root, 'runtime-cache'), () => generation);
    const first = await service.outline('one');
    generation++;
    const second = await service.outline('one');
    assert.equal(loads, 2);
    assert.notEqual(first.historyRevision, second.historyRevision);
}));


test('outline resolves native underscore segments even when the thread index points forward', async () => fixture(async ({ root, service }) => {
    const originalId = '01900000-0000-7000-8000-000000000001';
    const segmentId = '01900000-0000-7000-8000-000000000002';
    const directory = path.join(root, '.codex', 'sessions', '2026', '11', '27');
    await mkdir(directory, { recursive: true });
    const original = path.join(directory, `rollout-${originalId}.jsonl`);
    const segment = path.join(directory, `rollout-${originalId}_${segmentId}.jsonl`);
    const child = path.join(directory, 'child.jsonl');
    await writeFile(original, JSON.stringify({ type: 'session_meta', payload: {} }) + '\n');
    await writeFile(segment, JSON.stringify({ type: 'session_meta', payload: { history_base: { thread_id: originalId } } }) + '\n');
    await writeFile(child, JSON.stringify({ type: 'session_meta', payload: { history_base: { thread_id: segmentId } } }) + '\n');
    sessionsDb.getSessionById = (() => ({ jsonl_path: child, provider: 'codex' })) as never;
    sessionsDb.getSessionByProviderSessionId = (() => ({ jsonl_path: segment })) as never;
    assert.equal((await service.outline('one')).messages[0].content, 'Full reply');
}));

test('conditional snapshot validation returns no outline and detects source mutations', async () => fixture(async ({ source, service, loads }) => {
    const original = await service.outline('one');
    assert.equal(await service.matchesRevision('one', original.historyRevision!), true);
    assert.equal(loads(), 1);
    await appendFile(source, '{}\n');
    assert.equal(await service.matchesRevision('one', original.historyRevision!), false);
    const next = await service.outline('one');
    assert.equal(await service.matchesRevision('one', next.historyRevision!), true);
    assert.equal(await service.matchesRevision('one', 'invalid'), false);
    assert.equal(loads(), 2);
}));
