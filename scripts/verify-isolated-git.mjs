#!/usr/bin/env node
// Linux-only disposable HTTP + Rootless Docker verification. No production sessions or credentials.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import express from 'express';

const execute = promisify(execFile);
const work = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli-git-fixture-'));
const root = path.join(work, 'project');
const staged = path.resolve(process.argv[2] || 'dist-server');
process.env.DATABASE_PATH = path.join(work, 'auth.db');
process.env.CLOUDCLI_ISOLATION_STATE_DIR = path.join(work, 'state');
process.env.CODEX_HOME = path.join(work, 'fake-auth');
process.env.CLOUDCLI_ISOLATION_SSH_AGENT = '0';
delete process.env.OPENAI_API_KEY;
await fs.mkdir(root);
await fs.mkdir(process.env.CODEX_HOME);
await fs.writeFile(path.join(process.env.CODEX_HOME, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture-not-a-real-key' }));
const load = file => import(pathToFileURL(path.join(staged, 'server', file)).href);
const database = await load('modules/database/index.js');
const isolation = await load('modules/project-isolation/index.js');
await database.initializeDatabase();
database.userDb.createUser('git-fixture', 'not-a-login-hash');
const user = database.userDb.getUserByUsername('git-fixture');
database.userDb.updateGitConfig(user.id, 'Fixture User', 'fixture@example.invalid');
const project = database.projectsDb.createProjectPath(root, 'Git fixture', user.id, true).project;
const dockerHost = process.env.CLOUDCLI_ISOLATION_DOCKER_HOST || `unix:///run/user/${process.getuid()}/docker.sock`;
const docker = args => execute('docker', ['--host', dockerHost, ...args], { timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
let server;
try {
  const module = await load('modules/git/index.js');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: Number(req.headers['x-fixture-user'] ?? user.id) }; next(); });
  const hostAgent = async () => { throw new Error('Host AI must never run'); };
  app.use('/api/git', module.createGitModule({ queryClaude: hostAgent, queryCursor: hostAgent }));
  app.use((error, _req, res, _next) => res.status(error.statusCode ?? 500).json({ error: error.message }));
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/git`;
  const request = async (route, body) => {
    const response = await fetch(`${base}/${route}${body ? '' : `?project=${project.project_id}`}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ project: project.project_id, ...body }) } : {});
    const result = await response.json();
    assert.equal(response.ok, true, JSON.stringify(result));
    assert.equal(Boolean(result.error), false, JSON.stringify(result));
    return result;
  };
  const denied = await fetch(`${base}/status?project=${project.project_id}`, { headers: { 'x-fixture-user': '999999' } });
  assert.equal(denied.status, 404);
  await request('init', {});
  await fs.writeFile(path.join(root, 'a.txt'), 'initial\n');
  await request('commit', { message: 'fixture initial', files: ['a.txt'] });
  const status = await request('status');
  const container = `cloudcli-isolated-${project.project_id}`;
  await docker(['exec', container, 'git', 'init', '--bare', path.join(root, 'remote.git')]);
  await docker(['exec', container, 'git', 'remote', 'add', 'origin', path.join(root, 'remote.git')]);
  await request('publish', { branch: status.branch });
  await fs.writeFile(path.join(root, 'a.txt'), 'changed\n');
  const changed = await request('status');
  assert.ok(changed.modified.includes('a.txt'));
  const fileResponse = await fetch(`${base}/file-with-diff?project=${project.project_id}&file=a.txt`);
  assert.equal((await fileResponse.json()).currentContent, 'changed\n');
  await request('commit', { message: 'fixture second', files: ['a.txt'] });
  assert.equal((await request('remote-status')).ahead, 1);
  await request('push', {});
  assert.equal((await request('remote-status')).ahead, 0);
  await request('fetch', {});
  await request('pull', {});
  const outside = path.join(work, 'host-private');
  await fs.writeFile(outside, 'HOST_PRIVATE_MUST_NOT_LEAK');
  await fs.symlink(outside, path.join(root, 'escape'));
  const escape = await fetch(`${base}/file-with-diff?project=${project.project_id}&file=escape`);
  assert.ok(!(await escape.text()).includes('HOST_PRIVATE_MUST_NOT_LEAK'));
  await docker(['exec', container, 'node', '-e', `if(require('fs').existsSync(${JSON.stringify(outside)}))process.exit(1)`]);
  const metadata = JSON.parse((await docker(['inspect', container])).stdout)[0];
  assert.equal(metadata.HostConfig.NetworkMode, 'none');
  assert.equal(metadata.HostConfig.Privileged, false);
  await fs.writeFile(path.join(root, 'a.txt'), 'uncommitted\n');
  await request('discard', { file: 'a.txt' });
  assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), 'changed\n');
  console.log('ISOLATED_GIT_HTTP_OK: init/status/file-diff/commit/publish/push/fetch/pull/discard, identity, ownership and host-file denial');
} catch (error) {
  console.error(error); process.exitCode = 1;
} finally {
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  await isolation.removeProjectIsolation(project);
  database.closeConnection();
  await fs.rm(work, { recursive: true, force: true });
  process.exit(process.exitCode ?? 0);
}
