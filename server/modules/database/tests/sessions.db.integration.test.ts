import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { chatMessageSendersDb, userDb } from '@/modules/database/index.js';
import { closeConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import { sessionsDb } from '@/modules/database/repositories/sessions.db.js';
import type { NormalizedMessage } from '@/shared/types.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'sessions-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('history distinguishes two people who sent the same text and leaves ambiguous legacy rows unattributed', async () => {
  await withIsolatedDatabase(() => {
    const alice = userDb.getOrCreateHubUser('hub-id-alice', 'Alice');
    const bob = userDb.getOrCreateHubUser('hub-id-bob', 'Bob');
    sessionsDb.createAppSession('shared', 'codex', '/workspace/shared');
    const base: NormalizedMessage = {
      id: 'local-a', sessionId: 'shared', kind: 'text', role: 'user', provider: 'codex',
      content: 'same input', timestamp: '2026-11-19T10:00:00.000Z',
    };
    const aliceSender = chatMessageSendersDb.getSender(Number(alice.id));
    const bobSender = chatMessageSendersDb.getSender(Number(bob.id));
    assert.deepEqual(aliceSender, { userId: 'hub-id-alice', username: 'Alice' });
    assert.deepEqual(bobSender, { userId: 'hub-id-bob', username: 'Bob' });
    chatMessageSendersDb.record({ ...base, sender: aliceSender });
    chatMessageSendersDb.record({ ...base, sender: aliceSender, transcriptAnchorId: 'turn-a' });
    chatMessageSendersDb.record({ ...base, id: 'local-b', sender: bobSender, transcriptAnchorId: 'turn-b' });
    const history = chatMessageSendersDb.annotateHistory('shared', [
      { ...base, id: 'history-a', transcriptAnchorId: 'turn-a' },
      { ...base, id: 'history-b', transcriptAnchorId: 'turn-b' },
      { ...base, id: 'untracked', transcriptAnchorId: 'different-turn' },
    ]);
    assert.deepEqual(history.map((message) => message.sender), [aliceSender, bobSender, undefined]);
    chatMessageSendersDb.record({ ...base, id: 'untagged-a', sender: aliceSender });
    chatMessageSendersDb.record({ ...base, id: 'untagged-b', sender: bobSender });
    assert.equal(chatMessageSendersDb.annotateHistory('shared', [{ ...base, id: 'unknown' }])[0]?.sender, undefined);
  });
});

test('session archive queries hide archived rows from active project views', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('session-active', 'claude', '/workspace/demo-project', 'Active Session');
    sessionsDb.createSession('session-archived', 'claude', '/workspace/demo-project', 'Archived Session');
    sessionsDb.updateSessionIsArchived('session-archived', true);

    const activeSessions = sessionsDb.getAllSessions();
    const archivedSessions = sessionsDb.getArchivedSessions();
    const activeProjectSessions = sessionsDb.getSessionsByProjectPath('/workspace/demo-project');
    const allProjectSessions = sessionsDb.getSessionsByProjectPathIncludingArchived('/workspace/demo-project');

    assert.deepEqual(activeSessions.map((session) => session.session_id), ['session-active']);
    assert.deepEqual(archivedSessions.map((session) => session.session_id), ['session-archived']);
    assert.deepEqual(activeProjectSessions.map((session) => session.session_id), ['session-active']);
    assert.deepEqual(
      allProjectSessions.map((session) => session.session_id).sort(),
      ['session-active', 'session-archived'],
    );
    assert.equal(sessionsDb.countSessionsByProjectPath('/workspace/demo-project'), 1);
  });
});

test('createSession reactivates archived rows when the session becomes active again', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('session-reused', 'claude', '/workspace/demo-project', 'First Name');
    sessionsDb.updateSessionIsArchived('session-reused', true);

    sessionsDb.createSession('session-reused', 'claude', '/workspace/demo-project', 'Updated Name');

    const activeSessions = sessionsDb.getAllSessions();
    const archivedSessions = sessionsDb.getArchivedSessions();
    const restoredSession = sessionsDb.getSessionById('session-reused');

    assert.equal(activeSessions.length, 1);
    assert.equal(activeSessions[0]?.session_id, 'session-reused');
    assert.equal(activeSessions[0]?.custom_name, 'Updated Name');
    assert.equal(archivedSessions.length, 0);
    assert.equal(restoredSession?.isArchived, 0);
  });
});

test("createSession leaves an archived row archived when the transcript has not changed", async () => {
  await withIsolatedDatabase(() => {
    const createdAt = "2026-07-18T09:00:00.000Z";
    const updatedAt = "2026-07-18T10:00:00.000Z";
    const jsonlPath = "/transcripts/session-untouched.jsonl";

    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, updatedAt, jsonlPath);
    sessionsDb.updateSessionIsArchived("session-untouched", true);

    // A full rescan re-indexes every transcript created since the last scan,
    // changed or not, and hands over the timestamps the file still carries.
    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, updatedAt, jsonlPath);

    assert.equal(sessionsDb.getSessionById("session-untouched")?.isArchived, 1);
    assert.equal(sessionsDb.getArchivedSessions().length, 1);
    assert.equal(sessionsDb.getAllSessions().length, 0);

    // Actually writing to the session again still brings it back.
    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, "2026-07-18T11:00:00.000Z", jsonlPath);

    assert.equal(sessionsDb.getSessionById("session-untouched")?.isArchived, 0);
  });
});

test("the upsert path counts an omitted timestamp as activity", async () => {
  await withIsolatedDatabase(() => {
    // An app-created row carries no provider id, so indexing it takes the
    // INSERT ... ON CONFLICT branch rather than the UPDATE above. Its
    // updated_at is CURRENT_TIMESTAMP, which resolves to whole seconds, so a
    // call in the same second is not *newer* -- the omitted timestamp itself
    // has to be what reactivates the row.
    sessionsDb.createAppSession("session-legacy", "claude", "/workspace/demo-project");
    sessionsDb.updateSessionIsArchived("session-legacy", true);

    sessionsDb.createSession("session-legacy", "claude", "/workspace/demo-project", "Indexed Name");

    assert.equal(sessionsDb.getSessionById("session-legacy")?.isArchived, 0);
  });
});

test("the upsert path leaves an archived row alone for a transcript older than it", async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession("session-stale", "claude", "/workspace/demo-project");
    sessionsDb.updateSessionIsArchived("session-stale", true);

    sessionsDb.createSession("session-stale", "claude", "/workspace/demo-project", "Indexed Name", "2026-07-18T09:00:00.000Z", "2026-07-18T10:00:00.000Z", "/transcripts/session-stale.jsonl");

    assert.equal(sessionsDb.getSessionById("session-stale")?.isArchived, 1);
  });
});


test('repository reads normalize SQLite UTC timestamps to ISO strings', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('session-timezone', 'claude', '/workspace/demo-project');

    const row = sessionsDb.getSessionById('session-timezone');
    assert.ok(row?.created_at.endsWith('Z'));
    assert.ok(row?.updated_at.endsWith('Z'));
    assert.match(row?.created_at ?? '', /^\d{4}-\d{2}-\d{2}T/);
    assert.match(row?.updated_at ?? '', /^\d{4}-\d{2}-\d{2}T/);
  });
});

test('recent sessions are globally ordered, paginated, and limited to visible conversations', async () => {
  await withIsolatedDatabase(() => {
    const fixtures: Array<Parameters<typeof sessionsDb.createSession>> = [
      ['session-oldest', 'claude', '/workspace/project-a', 'Oldest', '2026-07-18T09:00:00.000Z', '2026-07-18T10:00:00.000Z'],
      ['session-newest', 'codex', '/workspace/project-b', 'Newest', '2026-07-18T11:00:00.000Z', '2026-07-18T12:00:00.900Z'],
      ['session-same-second', 'claude', '/workspace/project-a', 'Same second, slightly older', '2026-07-18T12:00:00.000Z', '2026-07-18T12:00:00.100Z'],
      ['session-middle', 'claude', '/workspace/project-a', 'Middle', '2026-07-18T10:00:00.000Z', '2026-07-18T11:00:00.000Z'],
      ['session-archived', 'claude', '/workspace/project-a', 'Archived session', '2026-07-18T13:00:00.000Z', '2026-07-18T13:00:00.000Z'],
      ['session-hidden-project', 'claude', '/workspace/project-hidden', 'Archived project session', '2026-07-18T14:00:00.000Z', '2026-07-18T14:00:00.000Z'],
    ];
    fixtures.forEach((fixture) => sessionsDb.createSession(...fixture));

    sessionsDb.updateSessionIsArchived('session-archived', true);
    projectsDb.updateProjectIsArchived('/workspace/project-hidden', true);

    const firstPage = sessionsDb.getRecentSessionsPage(2, 0);
    const secondPage = sessionsDb.getRecentSessionsPage(2, 2);

    assert.equal(firstPage.total, 4);
    assert.deepEqual(
      firstPage.sessions.map((session) => session.session_id),
      ['session-same-second', 'session-newest'],
    );
    assert.equal(secondPage.total, 4);
    assert.deepEqual(
      secondPage.sessions.map((session) => session.session_id),
      ['session-middle', 'session-oldest'],
    );
  });
});

test('transcript updates do not reorder sessions; accepted user messages do', async () => {
  await withIsolatedDatabase(() => {
    const project = '/workspace/sidebar-order';
    sessionsDb.createSession('older', 'codex', project, 'Older', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z');
    sessionsDb.createSession('newer', 'codex', project, 'Newer', '2021-01-01T00:00:00.000Z', '2021-01-01T00:00:00.000Z');

    sessionsDb.recordUserMessage('older');
    const sentAt = sessionsDb.getSessionById('older')?.last_user_message_at;
    assert.ok(sentAt);

    // A provider reply arrives later, but it is not another user send.
    sessionsDb.createSession('newer', 'codex', project, 'Newer', '2021-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z');
    assert.equal(sessionsDb.getSessionById('older')?.last_user_message_at, sentAt);
    assert.equal(sessionsDb.getSessionById('newer')?.last_user_message_at, null);
    assert.deepEqual(
      sessionsDb.getSessionsByProjectPathPage(project, 2, 0).map((row) => row.session_id),
      ['older', 'newer'],
    );
    assert.deepEqual(
      sessionsDb.getRecentSessionsPage(2, 0).sessions.map((row) => row.session_id),
      ['older', 'newer'],
    );
  });
});

test('AI title replacement is atomic, preserves a renamed row, and never recreates a missing session', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('auto-title','codex','/workspace/demo-project','Temporary');
    assert.equal(sessionsDb.updateSessionCustomNameIfUnchanged('auto-title','Temporary','Generated title'),true);
    assert.equal(sessionsDb.getSessionById('auto-title')?.custom_name,'Generated title');
    sessionsDb.updateSessionCustomName('auto-title','My custom title');
    assert.equal(sessionsDb.updateSessionCustomNameIfUnchanged('auto-title','Generated title','Late AI title'),false);
    assert.equal(sessionsDb.getSessionById('auto-title')?.custom_name,'My custom title');
    assert.equal(sessionsDb.updateSessionCustomNameIfUnchanged('does-not-exist','Temporary','Generated'),false);
  });
});

test('unanchored Steer history can recover its recorded sender without accepting explicit anchor mismatches', async () => {
  await withIsolatedDatabase(() => {
    const user=userDb.getOrCreateHubUser('sender-test-one','SenderOne');
    sessionsDb.createAppSession('sender-steer','codex','/workspace/sender');
    const sender=chatMessageSendersDb.getSender(Number(user.id))!;
    const recorded:NormalizedMessage={id:'steer-accepted',sessionId:'sender-steer',provider:'codex',kind:'text',role:'user',content:'follow up',timestamp:'2026-11-20T00:00:00Z',sender,transcriptAnchorId:'current-turn'};
    chatMessageSendersDb.record(recorded);
    const history:NormalizedMessage={...recorded,id:'native',timestamp:'2026-11-20T00:00:01Z',sender:undefined,transcriptAnchorId:undefined};
    assert.equal(chatMessageSendersDb.annotateHistory('sender-steer',[history])[0].sender?.username,'SenderOne');
    assert.equal(chatMessageSendersDb.annotateHistory('sender-steer',[{...history,transcriptAnchorId:'another-turn'}])[0].sender,undefined);
  });
});

test('explicit three-way filing is exclusive, paginates correctly and survives provider updates', async () => {
  await withIsolatedDatabase(() => {
    const root='/workspace/filing';
    sessionsDb.createSession('file-one','codex',root,'One','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
    sessionsDb.createSession('file-two','codex',root,'Two');
    sessionsDb.updateSessionListState('file-one','stashed');
    assert.equal(sessionsDb.countSessionsByProjectPath(root),1);
    assert.deepEqual(sessionsDb.getStashedSessions().map(row=>row.session_id),['file-one']);
    assert.equal(sessionsDb.getArchivedSessions().length,0);
    sessionsDb.createSession('file-one','codex',root,'One updated','2026-01-01T00:00:00Z','2026-02-01T00:00:00Z');
    assert.equal(sessionsDb.getSessionById('file-one')?.isStashed,1);
    sessionsDb.updateSessionListState('file-one','archived');
    sessionsDb.createSession('file-one','codex',root,'One updated again','2026-01-01T00:00:00Z','2026-03-01T00:00:00Z');
    assert.equal(sessionsDb.getSessionById('file-one')?.isArchived,1);
    assert.equal(sessionsDb.getStashedSessions().length,0);
    sessionsDb.updateSessionListState('file-one','project');
    assert.equal(sessionsDb.countSessionsByProjectPath(root),2);
    assert.equal(sessionsDb.getArchivedSessions().length,0);
  });
});

test('moving one child out of an archived project preserves its siblings in Archived',async()=>{
 await withIsolatedDatabase(()=>{
  const root='/workspace/archived-folder';sessionsDb.createSession('child-a','codex',root,'A');sessionsDb.createSession('child-b','codex',root,'B');
  projectsDb.updateProjectIsArchived(root,true);
  assert.equal(sessionsDb.getArchivedSessions().length,2);
  sessionsDb.updateSessionListState('child-a','stashed');
  assert.equal(Boolean(projectsDb.getProjectPath(root)?.isArchived),false);
  assert.deepEqual(sessionsDb.getArchivedSessions().map(row=>row.session_id),['child-b']);
  assert.deepEqual(sessionsDb.getStashedSessions().map(row=>row.session_id),['child-a']);
 });
});

for (const source of ['project', 'stashed', 'archived'] as const) {
  for (const destination of ['project', 'stashed', 'archived'] as const) {
    test(`whole project filing ${source} -> ${destination} includes unloaded sessions and survives indexing`, async () => {
      await withIsolatedDatabase(() => {
        const root = '/workspace/whole-folder';
        for (let i = 0; i < 26; i++) sessionsDb.createSession(`whole-${i}`, 'codex', root, `Session ${i}`);
        const project = projectsDb.getProjectPath(root)!;
        projectsDb.updateProjectListState(project.project_id, source);
        projectsDb.updateProjectListState(project.project_id, destination);
        assert.equal(projectsDb.getProjectPaths().some(row => row.project_id === project.project_id), destination === 'project');
        assert.equal(projectsDb.getArchivedProjectPaths(undefined, 'stashed').length, destination === 'stashed' ? 1 : 0);
        assert.equal(projectsDb.getArchivedProjectPaths().length, destination === 'archived' ? 1 : 0);
        assert.equal(sessionsDb.getStashedSessions().length, destination === 'stashed' ? 26 : 0);
        assert.equal(sessionsDb.getArchivedSessions().length, destination === 'archived' ? 26 : 0);
        assert.equal(sessionsDb.getRecentSessionsPage(100, 0).total, destination === 'project' ? 26 : 0);
        sessionsDb.createSession('whole-0', 'codex', root, 'Updated title', undefined, '2030-01-01T00:00:00Z');
        assert.equal(sessionsDb.getSessionById('whole-0')?.isArchived, destination === 'archived' ? 1 : 0);
        assert.equal(sessionsDb.getSessionById('whole-0')?.isStashed, destination === 'stashed' ? 1 : 0);
        assert.equal(projectsDb.getProjectPaths().some(row => row.project_id === project.project_id), destination === 'project');
        assert.equal(projectsDb.getProjectById(project.project_id)?.isArchived, destination === 'archived' ? 1 : 0);
      });
    });
  }
}

test('empty projects move, and extracting a session from Stashed preserves siblings', async () => {
  await withIsolatedDatabase(() => {
    const empty = projectsDb.createProjectPath('/workspace/empty').project!;
    projectsDb.updateProjectListState(empty.project_id, 'stashed');
    assert.equal(projectsDb.getProjectPaths().length, 0);
    assert.equal(projectsDb.getArchivedProjectPaths(undefined, 'stashed').length, 1);
    const root = '/workspace/stashed-parent';
    sessionsDb.createSession('stashed-a', 'codex', root, 'A');
    sessionsDb.createSession('stashed-b', 'codex', root, 'B');
    projectsDb.updateProjectListState(projectsDb.getProjectPath(root)!.project_id, 'stashed');
    sessionsDb.updateSessionListState('stashed-a', 'project');
    assert.deepEqual(sessionsDb.getStashedSessions().map(row => row.session_id), ['stashed-b']);
    assert.equal(sessionsDb.getSessionById('stashed-a')?.isStashed, 0);
    assert.equal(projectsDb.getProjectPath(root)?.isStashed, 0);
  });
});

test('moving a stashed child to Archived does not resurrect an empty Active folder', async () => {
 await withIsolatedDatabase(() => {
  const root = '/workspace/no-ghost';
  sessionsDb.createSession('ghost-a','codex',root,'A');
  sessionsDb.createSession('ghost-b','codex',root,'B');
  projectsDb.updateProjectListState(projectsDb.getProjectPath(root)!.project_id,'stashed');
  sessionsDb.updateSessionListState('ghost-a','archived');
  assert.equal(projectsDb.getProjectPaths().length,0);
  assert.deepEqual(sessionsDb.getStashedSessions().map(row=>row.session_id),['ghost-b']);
  assert.deepEqual(sessionsDb.getArchivedSessions().map(row=>row.session_id),['ghost-a']);
 });
});
