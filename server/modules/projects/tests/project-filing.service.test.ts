import assert from 'node:assert/strict';
import test from 'node:test';

import { projectsDb, sessionsDb } from '@/modules/database/index.js';
import { getArchivedProjectsWithSessions } from '@/modules/projects/services/projects-with-sessions-fetch.service.js';

test('Stashed project summaries exclude individually archived siblings', async () => {
  const originalProjects = projectsDb.getArchivedProjectPaths;
  const originalSessions = sessionsDb.getSessionsByProjectPathIncludingArchived;
  try {
    projectsDb.getArchivedProjectPaths = (owner, state) => {
      assert.equal(owner, 7);
      assert.equal(state, 'stashed');
      return [{ project_id: 'folder', project_path: '/fixture', custom_project_name: 'Folder', isStarred: 0, isArchived: 0, isStashed: 1 }];
    };
    sessionsDb.getSessionsByProjectPathIncludingArchived = () => [
      { session_id: 'stashed', provider: 'codex', project_path: '/fixture', isArchived: 0, isStashed: 1 },
      { session_id: 'archived', provider: 'codex', project_path: '/fixture', isArchived: 1, isStashed: 0 },
    ] as ReturnType<typeof sessionsDb.getSessionsByProjectPathIncludingArchived>;
    const result = await getArchivedProjectsWithSessions({ skipSynchronization: true, ownerUserId: 7, state: 'stashed' });
    assert.deepEqual(result[0].sessions.map(row => row.id), ['stashed']);
    assert.equal(result[0].isArchived, false);
    assert.equal(result[0].sessionMeta.total, 1);
  } finally {
    projectsDb.getArchivedProjectPaths = originalProjects;
    sessionsDb.getSessionsByProjectPathIncludingArchived = originalSessions;
  }
});
