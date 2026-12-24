import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { CodexAppServerConnection } from '@/modules/providers/list/codex/codex-app-server-connection.provider.js';
import { CodexSessionsProvider } from '@/modules/providers/list/codex/codex-sessions.provider.js';

test('real native Revert retains one complete turn and its new history path is readable without an AI request', { timeout: 20000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-native-revert-'));
  const previousHome = process.env.CODEX_HOME;
  const previousDb = process.env.DATABASE_PATH;
  process.env.CODEX_HOME = root;
  process.env.DATABASE_PATH = path.join(root, 'cloudcli-test.db');
  closeConnection();
  await initializeDatabase();
  const connection = new CodexAppServerConnection();
  try {
    const started = await connection.call('thread/start', { cwd: root, ephemeral: false }) as { thread: { id: string } };
    const threadId = started.thread.id;
    const turnIds: string[] = [];
    for (let index = 0; index < 2; index++) {
      let finish!: () => void;
      const complete = new Promise<void>(resolve => { finish = resolve; });
      const unsubscribe = connection.subscribe(message => {
        const params = message.params as { turn?: { id?: string } } | undefined;
        if (message.method === 'turn/started' && params?.turn?.id) turnIds.push(params.turn.id);
        if (message.method === 'turn/completed') finish();
      }, finish);
      try {
        await connection.call('thread/shellCommand', { threadId, command: 'printf CLOUDCLI_REVERT_TEST', timeoutMs: 3000 });
        await complete;
      } finally { unsubscribe(); }
    }
    assert.equal(turnIds.length, 2);
    const reverted = await connection.call('thread/revert', { threadId, beforeTurnId: turnIds[1] }) as { thread: { path: string } };
    const after = await connection.call('thread/read', { threadId, includeTurns: true }) as { thread: { turns: Array<{ id: string }> } };
    assert.deepEqual(after.thread.turns.map(turn => turn.id), [turnIds[0]]);
    const appId = sessionsDb.createSession(threadId, 'codex', root, 'Native revert test', undefined, undefined, reverted.thread.path);
    const reader = new CodexSessionsProvider();
    assert.equal((await reader.resolveEditAnchor(appId, turnIds[0])).found, true);
    assert.equal((await reader.resolveEditAnchor(appId, turnIds[1])).found, false);
    // Shell-only turns have no chat bubbles, but their retained history chain must still parse.
    await reader.fetchHistory(appId);
  } finally {
    connection.close();
    closeConnection();
    if (previousHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousHome;
    if (previousDb === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previousDb;
    // close() signals the real CLI process; its final journal flush may still
    // race directory removal. Retry cleanup, never the Revert assertions.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
