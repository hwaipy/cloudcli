import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';

import Database from 'better-sqlite3';

import { collectBackupSnapshot } from '../backup-collector.service.js';
import { validateBackupSettings, defaultBackupSettings } from '../backup-storage.service.js';

test('snapshot roundtrip retains native bytes, archived/fork parents, attachments and consistent WAL, but excludes credentials', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli-backup-'));
  try {
    const home = path.join(dir, 'home'), root = path.join(home, '.codex'), staging = path.join(dir, 'staging');
    await fs.mkdir(path.join(root, 'sessions'), { recursive: true }); await fs.mkdir(path.join(root, 'archived_sessions'), { recursive: true }); await fs.mkdir(path.join(home, '.cloudcli', 'assets'), { recursive: true });
    const history = '{"timestamp":"2026-12-10T00:00:00Z","payload":{"text":"中文\\n原始字节"}}\n';
    await fs.writeFile(path.join(root, 'sessions', 'child.jsonl'), history + '{"partial":');
    await fs.writeFile(path.join(root, 'archived_sessions', 'parent.jsonl.zst'), Buffer.from('compressed-original-placeholder'));
    await fs.writeFile(path.join(root, 'auth.json'), 'SECRET_SHOULD_NOT_BE_BACKED_UP');
    await fs.writeFile(path.join(root, 'config.toml'), 'API_KEY_SECRET');
    await fs.writeFile(path.join(home, '.cloudcli', 'assets', 'paper.pdf'), Buffer.from([0,1,2,3]));
    const native = new Database(path.join(root, 'goals_1.sqlite')); native.pragma('journal_mode=WAL'); native.exec("create table goals(value text); insert into goals values('active')");
    const application = path.join(dir, 'auth.db'), db = new Database(application); db.exec("create table sessions(id text); insert into sessions values('fork'); create table users(id integer,username text,password_hash text); insert into users values(1,'owner','PASSWORD_HASH'); create table credentials(value text); insert into credentials values('API_KEY')"); db.close();
    const manifest = await collectBackupSnapshot(staging, home, application, false);
    const restore = async (name: string) => { const file = manifest.files.find(f => f.path === name)!; assert.ok(file); const chunks = await Promise.all(file.chunks.map(hash => fs.readFile(path.join(staging, 'objects', hash)))); return Buffer.concat(chunks); };
    assert.equal((await restore('codex/sessions/child.jsonl')).toString(), history);
    assert.equal((await restore('codex/archived_sessions/parent.jsonl.zst')).toString(), 'compressed-original-placeholder');
    const metadata = (await restore('cloudcli/metadata.jsonl')).toString(); assert.match(metadata, /fork/); assert.match(metadata, /owner/); assert.doesNotMatch(metadata, /API_KEY|PASSWORD_HASH/);
    assert.equal(manifest.files.some(f => /config.toml|auth.json/.test(f.path)), false);
    const target = path.join(dir, 'restored.sqlite'); await fs.writeFile(target, await restore('codex/goals_1.sqlite')); const restored = new Database(target, { readonly: true }); assert.deepEqual(restored.prepare('select * from goals').all(), [{ value: 'active' }]); restored.close(); native.close();
    for (const file of manifest.files) for (const hash of file.chunks) assert.equal(createHash('sha256').update(await fs.readFile(path.join(staging,'objects',hash))).digest('hex'), hash);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('an appended history reuses complete chunks, unchanged snapshots are idempotent, and revert keeps the old object for recovery', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli-backup-incremental-'));
  try {
    const root = path.join(dir, 'home', '.codex', 'sessions'); await fs.mkdir(root, { recursive: true });
    const source = path.join(root, 'session.jsonl'), staging = path.join(dir, 'staging');
    const history = Buffer.alloc(4 * 1024 ** 2, 'x'); history[history.length-1] = 10;
    await fs.writeFile(source, history);
    const a = await collectBackupSnapshot(staging, path.join(dir,'home'), path.join(dir,'missing.db'), false);
    const b = await collectBackupSnapshot(staging, path.join(dir,'home'), path.join(dir,'missing.db'), false); assert.deepEqual(a.files, b.files);
    await fs.appendFile(source, '{"new":true}\n'); const c = await collectBackupSnapshot(staging, path.join(dir,'home'), '', false);
    assert.equal(c.files[0].chunks[0], a.files[0].chunks[0]); assert.equal(c.files[0].chunks.length,2);
    await fs.writeFile(source, '{"reverted":true}\n'); const d = await collectBackupSnapshot(staging,path.join(dir,'home'),'',false);
    assert.equal(d.files[0].size,18); await fs.access(path.join(staging,'objects',a.files[0].chunks[0]));
  } finally { await fs.rm(dir,{recursive:true,force:true}); }
});

test('validates scheduling, upload and staging limits', () => {
  assert.deepEqual(validateBackupSettings(defaultBackupSettings),defaultBackupSettings);
  for (const patch of [{uploadMiBps:-1},{intervalMinutes:0},{remote:'--exec rm'},{stagingGiB:0}]) assert.throws(()=>validateBackupSettings({...defaultBackupSettings,...patch}));

});
