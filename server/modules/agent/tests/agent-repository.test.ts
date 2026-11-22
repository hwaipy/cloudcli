import assert from 'node:assert/strict';
import test from 'node:test';

import { cloneAgentRepository } from '@/modules/agent/agent-repository.service.js';

function dependencies(): Parameters<typeof cloneAgentRepository>[0] {
  return {
    fileSystem: {
      access: async () => { throw new Error('missing fixture directory'); },
      mkdir: async () => undefined,
    },
    spawnProcess: (() => { throw new Error('Git must not start in this fixture'); }) as never,
    getGitRemoteUrl: async () => 'https://github.com/fixture/repository.git',
    normalizeGitHubUrl: url => url.replace(/\.git$/, '').replace(/\/$/, '').toLowerCase(),
  };
}

test('repository clone rejects an invalid host before filesystem or process work', async () => {
  const deps = dependencies();
  deps.fileSystem.access = async () => { assert.fail('invalid host reached filesystem'); };
  await assert.rejects(cloneAgentRepository(deps, 'https://example.invalid/fixture/repository', null, '/fixture'), /Invalid GitHub URL/);
});

test('filesystem rejection propagates instead of escaping an async Promise executor', { timeout: 1000 }, async () => {
  const deps = dependencies();
  const failure = new Error('fixture mkdir denied');
  deps.fileSystem.mkdir = async () => { throw failure; };
  await assert.rejects(cloneAgentRepository(deps, 'https://github.com/fixture/repository.git', null, '/fixture'), failure);
});

test('an existing matching checkout returns without launching a clone', async () => {
  const deps = dependencies();
  deps.fileSystem.access = async () => undefined;
  assert.deepEqual(await cloneAgentRepository(deps, 'https://github.com/fixture/repository.git', null, '/fixture'), { path: '/fixture', created: false });
});
