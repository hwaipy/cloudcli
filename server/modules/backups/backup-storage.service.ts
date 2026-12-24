import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

import type { BackupSettings, BackupState } from '@/shared/index.js';

/** Used by the Hub backup manager and worker for versioned, private durable settings. */
export const defaultBackupSettings: BackupSettings = { enabled: false, intervalMinutes: 15, uploadMiBps: 1, stagingGiB: 20, remote: 'gdrive:CloudCLI Backups' };
/** Used by Hub transport validation; rejects executable options, invalid schedules and zero/unbounded transfer limits. */
export function validateBackupSettings(raw: unknown): BackupSettings {
  const b = raw as BackupSettings;
  if (!b || typeof b.enabled !== 'boolean' || !Number.isInteger(b.intervalMinutes) || b.intervalMinutes < 5 || b.intervalMinutes > 1440
    || !Number.isFinite(b.uploadMiBps) || b.uploadMiBps < 0.125 || b.uploadMiBps > 100
    || !Number.isInteger(b.stagingGiB) || b.stagingGiB < 2 || b.stagingGiB > 1024
    || typeof b.remote !== 'string' || !/^[a-zA-Z0-9_-]+:[^\r\n\0]{1,200}$/.test(b.remote) || b.remote.includes('..')) throw new Error('Invalid backup settings');
  return { enabled: b.enabled, intervalMinutes: b.intervalMinutes, uploadMiBps: b.uploadMiBps, stagingGiB: b.stagingGiB, remote: b.remote.trim() };
}
/** Used by collectors and Hub workers to commit manifests/settings only after the complete write. */
export async function writeBackupJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  await fs.rename(temporary, file);
}
/** Used by Hub manager/worker to recover durable state without hiding corrupt existing files. */
export async function readBackupJson<T>(file: string, fallback: T): Promise<T> {
  try { return JSON.parse(await fs.readFile(file, 'utf8')) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback; throw error; }
}
/** Used by the manager to initialize a new backup installation's status. */
export function emptyBackupState(): BackupState { return { phase: 'idle', transferredBytes: 0 }; }
/** Used by collector and Hub ingestion to prevent staging from exhausting the host filesystem. */
export async function backupDiskUsage(directory: string): Promise<number> {
  let total = 0;
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) total += await backupDiskUsage(file);
    else if (entry.isFile()) total += (await fs.stat(file)).size;
  }
  return total;
}

/** Collector and Hub workers use an on-disk PID lock so a parent restart cannot overlap a still-running backup process. */
export async function acquireBackupLock(file: string): Promise<() => Promise<void>> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  let lock;
  try { lock = await fs.open(file, 'wx', 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const pid = Number(await fs.readFile(file, 'utf8'));
    if (!Number.isInteger(pid) || pid < 1) throw new Error('Backup lock is invalid; inspect before retry');
    try { process.kill(pid, 0); throw new Error('Backup already running'); }
    catch (failure) { if ((failure as NodeJS.ErrnoException).code !== 'ESRCH') throw failure; }
    await fs.unlink(file); lock = await fs.open(file, 'wx', 0o600);
  }
  await lock.writeFile(String(process.pid)); await lock.close();
  return () => fs.unlink(file);
}
