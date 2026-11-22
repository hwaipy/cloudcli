import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';

import { sessionsDb } from '@/modules/database/index.js';
import routes from '@/modules/providers/provider.routes.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
test('filing routes validate states and enforce the same owner boundary as history', async () => {
    const saved = { get: sessionsDb.getSessionById, set: sessionsService.setSessionListState, list: sessionsService.listArchivedSessions };
    const old = process.env.CLOUDCLI_SHARE_SESSIONS;
    delete process.env.CLOUDCLI_SHARE_SESSIONS;
    const accepted: string[] = [];
    const scopes: Array<number | undefined> = [];
    sessionsDb.getSessionById = ((id: string, owner: number) => id === 'mine' && owner === 1 ? { session_id: id, provider: 'codex' } : undefined) as never;
    sessionsService.setSessionListState = (id, state) => { accepted.push(state); return { sessionId: id, state }; };
    sessionsService.listArchivedSessions = (owner, state) => { scopes.push(owner); assert.equal(state, 'stashed'); return []; };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { (req as unknown as {
        user: {
            id: number;
        };
    }).user = { id: Number(req.headers['x-user'] ?? 0) }; next(); });
    app.use('/api/providers', routes);
    app.use((error: Error & {
        statusCode?: number;
    }, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(error.statusCode ?? 500).json({ error: error.message }); });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/providers`;
    try {
        for (const [owner, state, status] of [['1', 'project', 200], ['1', 'stashed', 200], ['1', 'archived', 200], ['1', 'invalid', 400], ['2', 'stashed', 404], ['0', 'stashed', 401]]) {
            const result = await fetch(base + '/sessions/mine/list-state', { method: 'POST', headers: { 'content-type': 'application/json', 'x-user': String(owner) }, body: JSON.stringify({ state }) });
            assert.equal(result.status, status);
            await result.arrayBuffer();
        }
        assert.deepEqual(accepted, ['project', 'stashed', 'archived']);
        for (const owner of ['1', '2']) {
            const result = await fetch(base + '/sessions/stashed', { headers: { 'x-user': owner } });
            assert.equal(result.status, 200);
            await result.arrayBuffer();
        }
        assert.deepEqual(scopes, [1, 2]);
    }
    finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
        sessionsDb.getSessionById = saved.get;
        sessionsService.setSessionListState = saved.set;
        sessionsService.listArchivedSessions = saved.list;
        if (old === undefined)
            delete process.env.CLOUDCLI_SHARE_SESSIONS;
        else
            process.env.CLOUDCLI_SHARE_SESSIONS = old;
    }
});
