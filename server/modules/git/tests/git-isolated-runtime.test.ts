import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

import { createIsolatedGitRuntime } from '@/modules/git/git-isolated-runtime.service.js';

const execute = promisify(execFile);

test('isolated Git adapter runs status, diff, commit and push with argv boundaries and project-only file IO', async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'strict-git-'));
  const root = path.join(temporary, "project with 'quotes 中文");
  await mkdir(root);
  const calls: string[][] = [];
  // Run the container-side protocol in a disposable local process for deterministic unit coverage.
  const run: NonNullable<Parameters<typeof createIsolatedGitRuntime>[2]> = (command, args, options) => {
    assert.equal(command, 'docker-fixture');
    assert.deepEqual(args.slice(0, 3), ['exec', 'project-container', '/usr/local/bin/node']);
    calls.push(args);
    return execute(process.execPath, args.slice(3), options);
  };
  const runtime = createIsolatedGitRuntime({ command: 'docker-fixture', args: ['exec', 'project-container'] }, root, run, { name: 'Fixture User', email: 'fixture@example.invalid' });
  const git = (args: string[]) => runtime.runCommand!('git', args, { cwd: root });
  try {
    await git(['init']);
    await writeFile(path.join(root, 'a.txt'), 'initial\n');
    await git(['add', '--', 'a.txt']);
    await git(['commit', '-m', 'fixture initial']);
    const remote = path.join(root, 'remote.git');
    await git(['init', '--bare', remote]);
    await git(['remote', 'add', 'origin', remote]);
    await git(['push', '-u', 'origin', 'HEAD']);
    await writeFile(path.join(root, 'a.txt'), 'changed\n');
    assert.match((await git(['status', '--porcelain'])).stdout, /a.txt/);
    assert.match((await git(['diff', '--', 'a.txt'])).stdout, /changed/);
    assert.equal(await runtime.fileSystem.readFile(path.join(root, 'a.txt'), 'utf8'), 'changed\n');
    assert.equal((await runtime.fileSystem.stat(path.join(root, 'a.txt'))).isDirectory(), false);
    await git(['add', '--', 'a.txt']);
    await git(['commit', '-m', 'fixture second']);
    assert.equal((await git(['rev-list', '--count', '@{upstream}..HEAD'])).stdout.trim(), '1');
    await git(['push']);
    assert.equal((await git(['rev-list', '--count', '@{upstream}..HEAD'])).stdout.trim(), '0');
    const outside = path.join(temporary, 'private.txt');
    await writeFile(outside, 'private');
    await symlink(outside, path.join(root, 'escape'));
    await assert.rejects(runtime.fileSystem.readFile(outside, 'utf8'), /outside project/);
    await assert.rejects(runtime.fileSystem.readFile(path.join(root, 'escape'), 'utf8'));
    await assert.rejects(runtime.fileSystem.unlink(path.join(root, 'escape')));
    await assert.rejects(runtime.fileSystem.rm(root, { recursive: true }));
    await assert.rejects(runtime.runCommand!('git', ['status'], { cwd: temporary }));
    await assert.rejects(runtime.runCommand!('sh', ['-c', 'true'], { cwd: root }));
    assert.equal(await readFile(outside, 'utf8'), 'private');
    await writeFile(path.join(root, 'remove.txt'), 'remove');
    await runtime.fileSystem.unlink(path.join(root, 'remove.txt'));
    assert.ok(calls.length > 10);
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

test('unavailable Docker is an error and never falls back to host git or host fs', async () => {
  const fail = async () => { throw new Error('container unavailable'); };
  const runtime = createIsolatedGitRuntime({ command: 'docker', args: [] }, '/project', fail);
  await assert.rejects(runtime.runCommand!('git', ['status'], { cwd: '/project' }), /container unavailable/);
  await assert.rejects(runtime.fileSystem.readFile('/project/file', 'utf8'), /container unavailable/);
});
