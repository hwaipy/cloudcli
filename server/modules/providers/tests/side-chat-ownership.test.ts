import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';

test('side chats belong to exactly one parent, stay out of lists/counts, and closing retains their files', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'side-ownership-'));
  const previous = process.env.DATABASE_PATH;
  closeConnection(); process.env.DATABASE_PATH = path.join(root, 'auth.db');
  await initializeDatabase();
  try {
    sessionsDb.createAppSession('parent', 'codex', root);
    sessionsDb.createAppSession('other-parent', 'codex', root);
    const side = sessionsService.createAppSession('codex', root, '', 'plan', 'test-model', 'parent');
    assert.equal(sessionsService.getSideChat('parent')?.id, side.sessionId);
    assert.equal(sessionsService.getSideChat('other-parent'), null);
    assert.equal(sessionsDb.getSessionById(side.sessionId)?.side_chat_parent_id, 'parent');
    assert.equal(sessionsDb.getSessionsByProjectPath(root).length, 2);
    assert.equal(sessionsDb.getSessionsByProjectPathPage(root, 100, 0).length, 2);
    assert.equal(sessionsDb.countSessionsByProjectPath(root), 2);
    assert.equal(sessionsDb.getRecentSessionsPage(100, 0).sessions.some(row => row.session_id === side.sessionId), false);
    assert.equal(sessionsDb.getAllSessions().some(row => row.session_id === side.sessionId), false);
    assert.throws(() => sessionsService.adoptSideChat('other-parent', side.sessionId));
    await assert.rejects(sessionsService.closeSideChat('other-parent', side.sessionId));
    const file = path.join(root, 'side.jsonl'); await writeFile(file, 'preserved transcript');
    sessionsDb.repointSessionToProviderSession(side.sessionId, { providerSessionId: 'native-side', jsonlPath: file });
    await sessionsService.closeSideChat('parent', side.sessionId);
    assert.equal(sessionsService.getSideChat('parent'), null);
    assert.equal(await readFile(file, 'utf8'), 'preserved transcript');
    assert.throws(() => sessionsService.adoptSideChat('parent', side.sessionId));
    assert.throws(() => sessionsService.assertSessionCanChat(side.sessionId), { code: 'SIDE_CHAT_CLOSED' });
    assert.ok(sessionsDb.getSessionById(side.sessionId));
    const next = sessionsService.createAppSession('codex', root, '', 'plan', undefined, 'parent');
    assert.notEqual(next.sessionId, side.sessionId);
    sessionsDb.updateSessionIsArchived(next.sessionId, true);
    assert.equal(sessionsDb.getArchivedSessions().some(row => row.session_id === next.sessionId), false);
  } finally {
    closeConnection(); if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
    await rm(root, { recursive: true, force: true });
  }
});
