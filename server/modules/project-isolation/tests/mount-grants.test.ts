import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readIsolationMountGrants } from '@/modules/project-isolation/isolation-mount-grants.service.js';

async function fixture(run: (context: { file: string; input: Parameters<typeof readIsolationMountGrants>[0]; save: (config: unknown) => Promise<void> }) => Promise<void>) {
 const root = await mkdtemp(path.join(os.tmpdir(), 'mount-grants-'));
 const file = path.join(root, 'project', 'mount-grants.json');
 await mkdir(path.dirname(file));
 const input = { projectId: 'project', projectRoot: '/workspace/project', stateRoot: root, baseImageId: 'sha256:' + 'a'.repeat(64), validateSource: async (source: string) => source };
 try { await run({ file, input, save: async config => { await writeFile(file, JSON.stringify(config), { mode: 0o600 }); } }); }
 finally { await rm(root, { recursive: true, force: true }); }
}

test('projects without operator grants keep exactly their original mounts', async () => {
 await fixture(async ({ input }) => assert.deepEqual(await readIsolationMountGrants(input), { mounts: [] }));
});
test('private backend-owned grants accept dedicated data directories and an approved writable-layer snapshot', async () => {
 await fixture(async ({ input, save }) => {
  const mounts = [{ source: '/external/papers', destination: '/data/example', readOnly: false }];
  const imageId = 'sha256:' + 'b'.repeat(64);
  await save({ version: 1, mounts, preservedImage: { imageId, baseImageId: input.baseImageId } });
  assert.deepEqual(await readIsolationMountGrants(input), { mounts, imageId });
 });
});
test('insecure or symlinked grant files are rejected', async () => {
 await fixture(async ({ input, file, save }) => {
  await save({ version: 1, mounts: [] });
  await chmod(file, 0o644);await assert.rejects(readIsolationMountGrants(input), /private/);
  await chmod(file, 0o600);await symlink(file, file + '.link');await rm(file);await symlink(file + '.link', file);
  await assert.rejects(readIsolationMountGrants(input), /private/);
 });
});
for (const destination of ['/etc', '/data', '/data/../etc', '/data/papers,readonly', '/workspace/project']) {
 test(`unsafe destination ${destination} cannot shadow the container or workspace`, async () => {
  await fixture(async ({ input, save }) => { await save({ version: 1, mounts: [{ source: '/external/papers', destination, readOnly: false }] }); await assert.rejects(readIsolationMountGrants(input)); });
 });
}
test('overlapping writable and read-only grants cannot bypass access modes', async () => {
 await fixture(async ({ input, save }) => {
  await save({ version: 1, mounts: [
   { source: '/external/papers', destination: '/data/papers', readOnly: false },
   { source: '/external/papers/private', destination: '/data/private', readOnly: true },
  ] });
  await assert.rejects(readIsolationMountGrants(input), /overlapping/);
 });
});
test('private state and workspace roots cannot be granted again', async () => {
 await fixture(async ({ input, save }) => {
  for (const source of [input.projectRoot, input.stateRoot]) {
   await save({ version: 1, mounts: [{ source, destination: '/data/papers', readOnly: false }] });
   await assert.rejects(readIsolationMountGrants(input), /overlaps/);
  }
 });
});
test('base image updates require reapproval instead of silently trusting an old snapshot', async () => {
 await fixture(async ({ input, save }) => {
  await save({ version: 1, mounts: [], preservedImage: { imageId: 'sha256:' + 'b'.repeat(64), baseImageId: 'sha256:' + 'c'.repeat(64) } });
  await assert.rejects(readIsolationMountGrants(input), /base image/);
 });
});
