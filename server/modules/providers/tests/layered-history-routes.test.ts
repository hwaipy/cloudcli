import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';

import { sessionsDb } from '@/modules/database/index.js';
import providerRoutes from '@/modules/providers/provider.routes.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import type { NormalizedMessage } from '@/shared/types.js';
test('every history layer enforces session access and keeps responses private', async () => {
    const original = sessionsDb.getSessionById;
    const saved = { unchanged: sessionsService.isOutlineUnchanged, outline: sessionsService.fetchOutline, calls: sessionsService.fetchHistoryCalls, liveCalls: sessionsService.fetchLiveHistoryCalls, detail: sessionsService.fetchHistoryDetail, asset: sessionsService.fetchHistoryAsset };
    const oldShare = process.env.CLOUDCLI_SHARE_SESSIONS;
    delete process.env.CLOUDCLI_SHARE_SESSIONS;
    sessionsDb.getSessionById = ((id: string, owner: number) => id === 'owned' && owner === 1 ? { session_id: id, provider: 'codex' } : undefined) as never;
    const message: NormalizedMessage = { id: 'text', sessionId: 'owned', provider: 'codex', kind: 'text', role: 'assistant', content: 'reply', timestamp: '2026-11-20T00:00:00Z' };
    sessionsService.isOutlineUnchanged = async (_id, revision) => revision === 'snapshot';
    sessionsService.fetchOutline = async () => ({ messages: [message], total: 1, offset: 0, limit: null, hasMore: false, historyRevision: 'snapshot' });
    sessionsService.fetchHistoryCalls = async () => ({ calls: [], total: 0, offset: 0, hasMore: false });
    sessionsService.fetchHistoryDetail = async () => message;
    sessionsService.fetchHistoryAsset = async () => ({ mime: 'image/png', body: Buffer.from('image') });
    sessionsService.fetchLiveHistoryCalls = async () => ({ calls: [], total: 0, hasMore: false });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        (req as unknown as {
            user: {
                id: number;
            };
        }).user = { id: Number(req.headers['x-test-user'] ?? 0) };
        next();
    });
    app.use('/api/providers', providerRoutes);
    app.use((error: Error & {
        statusCode?: number;
        code?: string;
    }, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(error.statusCode ?? 500).json({ error: { code: error.code } }); });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
        for (const suffix of ['/messages?view=outline', '/history-progress', '/history/revision/groups/group', '/history/revision/tools/tool', '/history/revision/assets/image']) {
            const allowed = await fetch(`${base}/api/providers/sessions/owned${suffix}`, { headers: { 'x-test-user': '1' } });
            assert.equal(allowed.status, 200);
            assert.equal(allowed.headers.get('cache-control'), 'private, no-store');
            if (suffix.includes('view=outline')) {
                assert.equal(allowed.headers.get('content-encoding'), 'gzip');
                const body = await allowed.json() as {
                    data: {
                        historyRevision: string;
                    };
                };
                assert.equal(body.data.historyRevision, 'snapshot');
            }
            else
                await allowed.arrayBuffer();
            const denied = await fetch(`${base}/api/providers/sessions/owned${suffix}`, { headers: { 'x-test-user': '2' } });
            assert.equal(denied.status, 404);
            await denied.arrayBuffer();
            const anonymous = await fetch(`${base}/api/providers/sessions/owned${suffix}`);
            assert.equal(anonymous.status, 401);
            await anonymous.arrayBuffer();
        }
        for (const [revision, user, status] of [['snapshot', '1', 304], ['obsolete', '1', 200], ['snapshot', '2', 404], ['snapshot', '0', 401]] as const) {
            const result = await fetch(`${base}/api/providers/sessions/owned/messages?view=outline&revision=${revision}`, { headers: { 'x-test-user': user } });
            assert.equal(result.status, status);
            assert.equal(result.headers.get('cache-control'), status === 304 || status === 200 ? 'private, no-store' : null);
            if (status === 304) assert.equal((await result.arrayBuffer()).byteLength, 0);
            else await result.arrayBuffer();
        }
        for (const [user, status] of [['1', 200], ['2', 404], ['0', 401]] as const) {
            const result = await fetch(`${base}/api/providers/sessions/owned/history/live_revision/live-calls`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': user }, body: JSON.stringify({ ids: ['tool'] }) });
            assert.equal(result.status, status);
            await result.arrayBuffer();
        }
        const invalid = await fetch(`${base}/api/providers/sessions/owned/history/live_revision/live-calls`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': '1' }, body: JSON.stringify({ ids: [false] }) });
        assert.equal(invalid.status, 400);
        await invalid.arrayBuffer();
    }
    finally {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        sessionsDb.getSessionById = original;
        sessionsService.isOutlineUnchanged = saved.unchanged;
        sessionsService.fetchOutline = saved.outline;
        sessionsService.fetchHistoryCalls = saved.calls;
        sessionsService.fetchLiveHistoryCalls = saved.liveCalls;
        sessionsService.fetchHistoryDetail = saved.detail;
        sessionsService.fetchHistoryAsset = saved.asset;
        if (oldShare === undefined)
            delete process.env.CLOUDCLI_SHARE_SESSIONS;
        else
            process.env.CLOUDCLI_SHARE_SESSIONS = oldShare;
    }
});
