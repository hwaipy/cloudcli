import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import type { BackupManifest } from '@/shared/index.js';

import { acquireBackupLock, backupDiskUsage, readBackupJson, writeBackupJson } from './backup-storage.service.js';

const exec = promisify(execFile);
const CHUNK = 4 * 1024 * 1024;
const DATABASES = /^(state_\d+|goals_\d+|thread_history_\d+|memories_\d+|queue_\d+)\.sqlite$/;
const TABLES = ['projects', 'sessions', 'session_drafts', 'chat_message_senders', 'chat_send_receipts', 'superseded_provider_sessions', 'scheduled_messages', 'hub_user_mappings'];

async function* walk(directory: string, prefix = ''): AsyncGenerator<{ file: string; logical: string }> {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name), logical = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) yield* walk(file, logical);
    else if (entry.isFile()) yield { file, logical }; // Never follow symlinks outside an approved source root.
  }
}
async function exists(file: string): Promise<boolean> { try { await fs.access(file); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; } }

/** Backend collector child process and isolated tests use this to create immutable, bounded-memory chunk snapshots of authoritative histories. */
export async function collectBackupSnapshot(directory: string, home: string, database: string, discoverContainers = true): Promise<BackupManifest> {
  const release = await acquireBackupLock(path.join(directory, 'collector.lock'));
  try { return await collectUnlocked(directory, home, database, discoverContainers); } finally { await release(); }
}

async function collectUnlocked(directory: string, home: string, database: string, discoverContainers: boolean): Promise<BackupManifest> {
  await fs.mkdir(path.join(directory, 'objects'), { recursive: true, mode: 0o700 });
  await fs.rm(path.join(directory, 'database-work'), { recursive: true, force: true });
  for (const name of await fs.readdir(path.join(directory, 'objects'))) if (name.endsWith('.tmp')) await fs.rm(path.join(directory, 'objects', name), { force: true });
  let usage = await backupDiskUsage(directory);
  const sourceGiB = Number(process.env.CLOUDCLI_BACKUP_SOURCE_GIB ?? 12);
  if (!Number.isFinite(sourceGiB) || sourceGiB < 1 || sourceGiB > 1024) throw new Error('Invalid backend staging quota');
  const cap = sourceGiB * 1024 ** 3;
  const manifest: BackupManifest = { version: 1, createdAt: new Date().toISOString(), files: [], warnings: [] };
  const previous = await readBackupJson<Record<string, { stamp: string; descriptor: BackupManifest['files'][number] }>>(path.join(directory, 'source-index.json'), {});
  const next: typeof previous = {};
  const native = process.env.CODEX_HOME || path.join(home, '.codex');
  const sources = [{ root: native, logical: 'codex', claude: false }, { root: path.join(home, '.claude', 'projects'), logical: 'claude/projects', claude: true }];
  if (discoverContainers && process.platform === 'linux') {
    // Docker metadata identifies state volumes, including stopped containers. Never start a container for backup.
    if (!process.env.DOCKER_HOST && await exists(`/run/user/${process.getuid?.()}/docker.sock`)) process.env.DOCKER_HOST = `unix:///run/user/${process.getuid?.()}/docker.sock`;
    const names = (await exec('docker', ['ps', '-a', '--format', '{{.Names}}'], { timeout: 30_000, maxBuffer: 1024 ** 2 })).stdout.split('\n').filter(n => /^cloudcli-isolated-[a-f0-9-]{36}$/.test(n));
    const seen = new Set<string>();
    if (names.length) {
      const containers = JSON.parse((await exec('docker', ['inspect', ...names], { timeout: 30_000, maxBuffer: 4 * 1024 ** 2 })).stdout) as Array<{ Name: string; Mounts: Array<{ Type: string; Source: string; Destination: string }> }>;
      for (const container of containers) for (const mount of container.Mounts) {
        if (mount.Type !== 'volume' || !mount.Destination.endsWith('/codex') || seen.has(mount.Source)) continue;
        seen.add(mount.Source); sources.push({ root: mount.Source, logical: `isolated/${container.Name.replace(/^\//, '')}/codex`, claude: false });
      }
    }
  }
  const addFile = async (source: string, logical: string, isDatabase = false) => {
    const before = await fs.stat(source);
    const stamp = `${before.dev}:${before.ino}:${before.size}:${before.mtimeMs}:${before.ctimeMs}`;
    if (!isDatabase && previous[logical]?.stamp === stamp) { manifest.files.push(previous[logical].descriptor); next[logical] = previous[logical]; return; }
    const input = await fs.open(source, 'r');
    let temporary: string | undefined;
    try {
      let size = before.size;
      if (logical.endsWith('.jsonl') && size) {
        // Freeze on the last complete JSONL record, retaining its original bytes for fork offsets.
        const tail = Buffer.alloc(65536); let cursor = size; size = 0;
        while (cursor > 0) { const start = Math.max(0, cursor - tail.length); const { bytesRead } = await input.read(tail, 0, cursor - start, start); const last = tail.subarray(0, bytesRead).lastIndexOf(10); if (last >= 0) { size = start + last + 1; break; } cursor = start; }
      }
      const descriptor = { path: logical, size, chunks: [] as string[] };
      for (let offset = 0; offset < size; offset += CHUNK) {
        const buffer = Buffer.alloc(Math.min(CHUNK, size - offset)); let read = 0;
        while (read < buffer.length) { const result = await input.read(buffer, read, buffer.length - read, offset + read); if (!result.bytesRead) throw new Error('Source changed during snapshot'); read += result.bytesRead; }
        const hash = createHash('sha256').update(buffer).digest('hex'); const target = path.join(directory, 'objects', hash);
        if (!(await exists(target))) {
          if (usage + buffer.length > cap) throw new Error('Backend backup staging is full; existing snapshots retained');
          const disk = await fs.statfs(directory); if (disk.bavail * disk.bsize < buffer.length + 512 * 1024 ** 2) throw new Error('Insufficient backend disk space');
          temporary = `${target}.tmp`; await fs.writeFile(temporary, buffer, { mode: 0o600 }); await fs.rename(temporary, target); temporary = undefined; usage += buffer.length;
        }
        descriptor.chunks.push(hash);
      }
      const after = await fs.stat(source);
      if (after.ino !== before.ino || after.size < before.size || (!logical.endsWith('.jsonl') && (after.mtimeMs !== before.mtimeMs || after.size !== before.size))) throw new Error('Source changed during snapshot; retry required');
      if (logical.endsWith('.jsonl') && (after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs)) {
        // Appends are safe; an edit/revert racing the copy must not create a mixed history.
        for (let i = 0; i < descriptor.chunks.length; i++) {
          const buffer = Buffer.alloc(Math.min(CHUNK, size - i * CHUNK)); let read = 0;
          while (read < buffer.length) { const result = await input.read(buffer, read, buffer.length - read, i * CHUNK + read); if (!result.bytesRead) throw new Error('History changed during snapshot'); read += result.bytesRead; }
          if (createHash('sha256').update(buffer).digest('hex') !== descriptor.chunks[i]) throw new Error('History edited during snapshot; retry required');
        }
      }
      manifest.files.push(descriptor); next[logical] = { stamp, descriptor };
    } finally { await input.close(); if (temporary) await fs.rm(temporary, { force: true }); }
  };
  const work = path.join(directory, 'database-work'); await fs.mkdir(work, { recursive: true, mode: 0o700 });
  try {
    for (const source of sources) {
      if (!(await exists(source.root))) continue;
      const approved = async function* () {
        if (source.claude) { yield* walk(source.root); return; }
        for (const entry of await fs.readdir(source.root, { withFileTypes: true })) {
          if (entry.isDirectory() && ['sessions', 'archived_sessions'].includes(entry.name)) yield* walk(path.join(source.root, entry.name), entry.name);
          else if (entry.isFile() && (entry.name === 'session_index.jsonl' || DATABASES.test(entry.name))) yield { file: path.join(source.root, entry.name), logical: entry.name };
        }
      };
      for await (const item of approved()) {
        const relevant = source.claude ? item.logical.endsWith('.jsonl') : ((item.logical.startsWith('sessions/') || item.logical.startsWith('archived_sessions/')) && /\.jsonl(\.zst)?$/.test(item.logical)) || item.logical === 'session_index.jsonl' || DATABASES.test(item.logical);
        if (!relevant) continue;
        const logical = `${source.logical}/${item.logical}`;
        if (DATABASES.test(item.logical)) {
          const sourceSize = (await fs.stat(item.file)).size;
          const disk = await fs.statfs(directory);
          if (usage + sourceSize > cap || disk.bavail * disk.bsize < sourceSize + 512 * 1024 ** 2) throw new Error('Insufficient backend snapshot space');
          const target = path.join(work, 'snapshot.sqlite'); const db = new Database(item.file, { readonly: true });
          try { await db.backup(target); } finally { db.close(); }
          await addFile(target, logical, true); await fs.rm(target, { force: true });
        } else await addFile(item.file, logical);
      }
    }
    const assets = path.join(home, '.cloudcli', 'assets');
    if (await exists(assets)) for await (const item of walk(assets)) await addFile(item.file, `cloudcli/assets/${item.logical}`);
    if (await exists(database)) {
      const snapshot = path.join(work, 'application.sqlite'); const db = new Database(database, { readonly: true });
      try { await db.backup(snapshot); } finally { db.close(); }
      const frozen = new Database(snapshot, { readonly: true }); const metadata = path.join(work, 'metadata.jsonl'); const output = await fs.open(metadata, 'w', 0o600);
      try {
        for (const table of TABLES) {
          if (!frozen.prepare("select name from sqlite_master where type='table' and name=?").get(table)) continue;
          for (const row of frozen.prepare(`select * from "${table}"`).iterate()) await output.write(JSON.stringify({ table, row }) + '\n');
        }
        // Ownership identities only; never password hashes, login tokens, provider keys or credential tables.
        if (frozen.prepare("select name from sqlite_master where type='table' and name='users'").get()) for (const row of frozen.prepare('select id, username from users').iterate()) await output.write(JSON.stringify({ table: 'users', row }) + '\n');
      } finally { await output.close(); frozen.close(); }
      await addFile(metadata, 'cloudcli/metadata.jsonl');
    }
    manifest.files.sort((a,b) => a.path.localeCompare(b.path));
    await writeBackupJson(path.join(directory, 'manifest.json'), manifest);
    await writeBackupJson(path.join(directory, 'source-index.json'), next);
    // Keep only current and prior committed manifests' objects. No cloud operation deletes original sessions.
    const old = await readBackupJson<BackupManifest | null>(path.join(directory, 'previous-manifest.json'), null);
    const retained = new Set([...manifest.files, ...(old?.files ?? [])].flatMap(f => f.chunks));
    for (const name of await fs.readdir(path.join(directory, 'objects'))) if (/^[a-f0-9]{64}$/.test(name) && !retained.has(name)) await fs.unlink(path.join(directory, 'objects', name));
    await writeBackupJson(path.join(directory, 'previous-manifest.json'), manifest);
    return manifest;
  } finally { await fs.rm(work, { recursive: true, force: true }); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { os.setPriority(10); } catch { /* Hosts may forbid lowering process scheduling priority. */ }
  const input = JSON.parse(process.argv[2] || '{}') as { directory: string; home: string; database: string };
  collectBackupSnapshot(input.directory, input.home, input.database).then(result => process.stdout.write(JSON.stringify(result))).catch(error => { console.error(error.message); process.exitCode = 1; });
}
