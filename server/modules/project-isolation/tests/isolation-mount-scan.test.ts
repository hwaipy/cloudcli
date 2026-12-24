import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { scanIsolationMount } from '../isolation-mount-scan.service.js';

test('mount scan batches slow metadata reads with a fixed concurrency bound', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mount-scan-'));
  try {
    await Promise.all(Array.from({ length: 100 }, (_, i) => fs.writeFile(path.join(root, `file-${i}`), '')));
    const original = fs.lstat;
    let active = 0;
    let peak = 0;
    let calls = 0;
    let release!: () => void;
    let batchStarted!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { batchStarted = resolve; });
    const mock = t.mock.method(fs, 'lstat', async (filename: string) => {
      active += 1; calls += 1; peak = Math.max(peak, active);
      if (active === 32) batchStarted();
      try { await gate; return await original(filename); } finally { active -= 1; }
    });
    const scan = scanIsolationMount(root);
    await started;
    assert.equal(active, 32);
    release();
    await scan;
    assert.equal(calls, 100);
    assert.equal(peak, 32);
    assert.equal(active, 0);
    mock.mock.restore();
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('ignored directories remain checked, internal hard links work and external links fail', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mount-policy-'));
  const root = path.join(base, 'project');
  try {
    await fs.mkdir(path.join(root, '.ignored'), { recursive: true });
    await fs.writeFile(path.join(root, '.gitignore'), '.ignored/\n');
    const file = path.join(root, '.ignored', 'file');
    await fs.writeFile(file, '');
    await fs.link(file, path.join(root, 'internal-link'));
    await fs.symlink(base, path.join(root, 'symlink')); // Never traverse outside via symlinks.
    await scanIsolationMount(root);
    await fs.link(file, path.join(base, 'external-link'));
    await assert.rejects(scanIsolationMount(root), /externally hard-linked/);
    await fs.unlink(path.join(base, 'external-link'));
    await fs.writeFile(path.join(root, '.ignored', '.git'), '');
    await scanIsolationMount(root); // Empty cache boundary is not an external worktree.
    await fs.writeFile(path.join(root, '.ignored', '.git'), 'gitdir: /outside');
    await assert.rejects(scanIsolationMount(root), /External Git worktree/);
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});

test('ignored host sockets are rejected', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mount-socket-'));
  const server = net.createServer();
  try {
    await fs.writeFile(path.join(root, '.gitignore'), '*.sock\n');
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(path.join(root, 'host.sock'), resolve); });
    await assert.rejects(scanIsolationMount(root), /socket, device or FIFO/);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('filesystem failure drains in-flight checks before returning and the next scan can retry', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mount-failure-'));
  try {
    await fs.writeFile(path.join(root, 'a'), '');
    await fs.writeFile(path.join(root, 'b'), '');
    const original = fs.lstat;
    let release!: () => void;
    let ready!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { ready = resolve; });
    const mock = t.mock.method(fs, 'lstat', async (filename: string) => {
      if (filename.endsWith('/a')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      ready(); await gate; return original(filename);
    });
    let settled = false;
    const check = assert.rejects(scanIsolationMount(root), /permission denied/).then(() => { settled = true; });
    await started;
    await Promise.resolve();
    assert.equal(settled, false);
    release(); await check;
    mock.mock.restore();
    await scanIsolationMount(root);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
