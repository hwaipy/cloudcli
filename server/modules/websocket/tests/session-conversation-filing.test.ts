import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, projectsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { sessionsService } from '@/modules/providers/index.js';
import { handleChatConnection, runDetachedChatTurn } from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients, clientUserIds } from '@/modules/websocket/services/websocket-state.service.js';

test('archived conversations reject every send path; accepted Stashed input restores only that sibling', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'conversation-filing-'));
  const previous = process.env.DATABASE_PATH;
  closeConnection(); process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase(); userDb.createUser('fixture', 'fixture-hash');
  sessionsDb.createAppSession('one', 'codex', directory);
  sessionsDb.createAppSession('two', 'codex', directory);
  const project = projectsDb.getProjectPath(directory)!;
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1, send(this: EventEmitter, data: string) { this.emit('frame', JSON.parse(data)); },
  });
  let runs = 0;
  const dependencies = { runtime: {
    hasRuntime: () => true, getPendingApprovalsForSession: () => [], hasBackgroundWork: () => false,
    run: async () => { runs++; },
  } } as never;
  handleChatConnection(socket as never, { user: { id: 1 } } as never, dependencies);
  const send = (type: string, expected: string) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('No expected filing outcome')), 2000);
    const listener = (frame: Record<string, unknown>) => {
      if (frame.code !== expected && frame.kind !== expected) return;
      clearTimeout(timer); socket.off('frame', listener); resolve(frame);
    };
    socket.on('frame', listener);
    socket.emit('message', JSON.stringify({ type, sessionId: 'one', content: 'fixture', clientMessageId: type + expected }));
  });
  try {
    projectsDb.updateProjectListState(project.project_id, 'archived');
    assert.equal(sessionsService.getSessionDetailsById('one').isArchived, true);
    for (const action of ['chat.send', 'chat.edit-send', 'chat.steer']) {
      assert.equal((await send(action, 'SESSION_ARCHIVED')).code, 'SESSION_ARCHIVED');
    }
    const detached = await runDetachedChatTurn({ sessionId: 'one', userId: 1, content: 'fixture', interruptActiveRun: true }, dependencies);
    assert.equal(detached.code, 'SESSION_ARCHIVED'); assert.equal(runs, 0);
    assert.equal(sessionsDb.getSessionListState('one'), 'archived');
    projectsDb.updateProjectListState(project.project_id, 'stashed');
    await send('chat.send', 'chat_send_accepted');
    assert.equal(sessionsDb.getSessionListState('one'), 'project');
    assert.equal(sessionsDb.getSessionListState('two'), 'stashed');
    assert.equal(projectsDb.getProjectPath(directory)?.isStashed, 0);
    assert.equal(runs, 1);
    // A rejected request does not change filing state.
    sessionsDb.updateSessionListState('one', 'stashed');
    chatRunRegistry.startRun({ appSessionId: 'one', provider: 'codex', providerSessionId: null, connection: null, userId: 1 });
    await send('chat.send', 'RUN_IN_PROGRESS');
    assert.equal(sessionsDb.getSessionListState('one'), 'stashed');
  } finally {
    chatRunRegistry.clearAll(); connectedClients.clear(); clientUserIds.delete(socket as never); closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
