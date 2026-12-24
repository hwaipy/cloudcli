import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { ensureIsolationCodex } from '../isolation-codex.service.js';

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli-codex-upgrade-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const packageRoot = path.join(root, 'bundle/codex');
  const nativeRoot = path.join(root, 'bundle/codex-linux-arm64');
  await fs.mkdir(path.join(packageRoot, 'bin'), { recursive: true });
  await fs.mkdir(nativeRoot, { recursive: true });
  await fs.writeFile(path.join(packageRoot, 'bin/codex.js'), "console.log('codex-cli 0.177.4');\n");
  const calls: string[][] = [];
  const value = {
    version: '0.177.4', packageRoot, nativeRoot, nativeName: 'codex-linux-arm64',
    execute: async (args: string[]) => {
      calls.push(args);
      if (args.includes('readlink')) return { stdout: '/run/cloudcli-egress/codex-runtime/current/node_modules/@openai/codex\n' };
      return { stdout: 'codex-cli 0.177.4\n' };
    },
  };
  return { root, state: path.join(root, 'state'), calls, value };
}

test('shared runtime publication is versioned, private and reused without modifying a matching launcher', async t => {
  const r = await fixture(t);
  await ensureIsolationCodex('cloudcli-isolated-first', r.state, r.value);
  await ensureIsolationCodex('cloudcli-isolated-second', r.state, r.value);
  const runtime = path.join(r.state, '.egress/codex-runtime');
  assert.equal(await fs.readlink(path.join(runtime, 'current')), 'versions/0.177.4');
  assert.deepEqual(await fs.readdir(path.join(runtime, 'versions')), ['0.177.4']);
  assert.equal((await fs.stat(runtime)).mode & 0o077, 0);
  assert.ok(!r.calls.some(call => call.includes('sh')));
});

test('migration only changes the launcher and never stops or recreates a container', async t => {
  const r = await fixture(t);
  const execute = r.value.execute;
  r.value.execute = async args => {
    if (args.includes('readlink')) { r.calls.push(args); return { stdout: '' }; }
    return execute(args);
  };
  await ensureIsolationCodex('cloudcli-isolated-test', r.state, r.value);
  assert.ok(r.calls.every(call => call[0] === 'exec'));
  assert.ok(!r.calls.some(call => call[0] === 'cp'));
  assert.match(r.calls.find(call => call.includes('sh'))!.at(-1)!, /ln -s/);
});

test('invalid new runtime cannot replace an existing shared current pointer', async t => {
  const r = await fixture(t);
  await fs.writeFile(path.join(r.value.packageRoot, 'bin/codex.js'), "console.log('bad version');\n");
  const runtime = path.join(r.state, '.egress/codex-runtime');
  await fs.mkdir(runtime, { recursive: true });
  await fs.symlink('versions/old', path.join(runtime, 'current'));
  await assert.rejects(ensureIsolationCodex('cloudcli-isolated-test', r.state, r.value), /verification failed/);
  assert.equal(await fs.readlink(path.join(runtime, 'current')), 'versions/old');
  assert.equal(r.calls.length, 0);
});

test('failed container executable verification restores the original launcher and preserves business files', async t => {
  const r = await fixture(t);
  const containerRoot = path.join(r.root, 'container');
  await fs.mkdir(path.join(containerRoot, 'codex'), { recursive: true });
  await fs.mkdir(path.join(containerRoot, 'bin'), { recursive: true });
  await fs.writeFile(path.join(containerRoot, 'codex/original'), 'original CLI');
  await fs.writeFile(path.join(containerRoot, 'business-file'), 'preserve me');
  await fs.writeFile(path.join(containerRoot, 'bin/codex'), '#!/bin/sh\necho codex-cli 0.166.0\n', { mode: 0o755 });
  r.value.execute = async args => {
    if (args.includes('readlink')) return { stdout: '' };
    if (args.includes('sh')) return promisify(execFile)('sh', ['-c', args.at(-1)!.replaceAll('/opt/cloudcli/node_modules/@openai', containerRoot)], { env: { ...process.env, PATH: `${containerRoot}/bin:${process.env.PATH}` } });
    return { stdout: '' };
  };
  await assert.rejects(ensureIsolationCodex('cloudcli-isolated-test', r.state, r.value));
  assert.equal(await fs.readFile(path.join(containerRoot, 'codex/original'), 'utf8'), 'original CLI');
  assert.equal(await fs.readFile(path.join(containerRoot, 'business-file'), 'utf8'), 'preserve me');
});

test('unsafe runtime metadata is rejected before publication or Docker operations', async t => {
  const r = await fixture(t);
  r.value.version = 'latest; unsafe';
  await assert.rejects(ensureIsolationCodex('cloudcli-isolated-test', r.state, r.value), /Invalid bundled/);
  assert.equal(r.calls.length, 0);
});
