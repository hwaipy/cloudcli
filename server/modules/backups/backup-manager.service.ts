import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import type { BackupSettings, BackupState, BackupWorkerInput } from '@/shared/index.js';

import { defaultBackupSettings, emptyBackupState, readBackupJson, validateBackupSettings, writeBackupJson } from './backup-storage.service.js';

const exec = promisify(execFile);
/** Hub alone owns cloud credentials, configuration and scheduling; workers survive navigation and run outside its event loop. */
export function createBackupManager(directory: string, archiveDirectory: string, getHubMetadata: () => Record<string, unknown> = () => ({})) {
  let launching = false;
  const settingsFile = path.join(directory, 'settings.json'), stateFile = path.join(directory, 'state.json');
  const keyFile = path.join(directory, 'repository-password');
  const ready = fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const configuration = async () => { await ready; return validateBackupSettings(await readBackupJson(settingsFile, defaultBackupSettings)); };
  const tools = async () => {
    const results = await Promise.all(['restic', 'rclone'].map(async binary => { try { await exec(binary, ['version'], { timeout: 5000, maxBuffer: 65536 }); return true; } catch { return false; } }));
    let remotes: string[] = []; if (results[1]) try { remotes = (await exec('rclone', ['listremotes'], { timeout: 5000, maxBuffer: 65536 })).stdout.trim().split('\n').filter(Boolean); } catch { /* Status explains that remote authorization is missing. */ }
    return { restic: results[0], rclone: results[1], remotes };
  };
  const status = async () => {
    const settings = await configuration(); const state = await readBackupJson<BackupState>(stateFile, emptyBackupState());
    let running = launching;
    try { const pid = Number(await fs.readFile(path.join(directory, 'worker.lock'), 'utf8')); if (Number.isInteger(pid) && pid > 0) { process.kill(pid, 0); running = true; } } catch { /* No live worker. */ }
    if (!running && ['collecting','uploading'].includes(state.phase)) { state.phase = 'error'; state.error = 'Backup worker was interrupted; next attempt will retry'; }
    return { settings, state, running, tools: await tools(), recoveryKeyAvailable: await fs.access(keyFile).then(()=>true,()=>false) };
  };
  const run = async () => {
    const snapshot = await status();
    if (snapshot.running) return { accepted: false, reason: 'Backup already running' };
    if (!snapshot.tools.restic || !snapshot.tools.rclone) throw new Error('Install restic and rclone on the Hub first');
    if (!snapshot.tools.remotes.includes(snapshot.settings.remote.split(':')[0] + ':')) throw new Error('Google Drive is not authorized on the Hub; configure the named rclone remote first');
    if (launching) return { accepted: false, reason: 'Backup already starting' };
    launching = true;
    try {
      const args = ['--max-old-space-size=384', fileURLToPath(new URL('./backup-worker.service.js', import.meta.url))];
      const managed = process.platform === 'linux' && process.env.CLOUDCLI_BACKUP_SYSTEMD_USER === '1';
      const env = managed ? { ...process.env, XDG_RUNTIME_DIR: `/run/user/${process.getuid?.()}`, DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${process.getuid?.()}/bus` } : process.env;
      const child = managed
        ? spawn('systemd-run', ['--user', '--pipe', '--wait', '--collect', `--unit=cloudcli-backup-${randomBytes(6).toString('hex')}`, '--property=Nice=10', '--property=MemoryMax=512M', `--setenv=PATH=${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`, '--setenv=GOMAXPROCS=2', process.execPath, ...args], { env, detached: true, stdio: ['pipe', 'ignore', 'ignore'] })
        : spawn(process.execPath, args, { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
      const input: BackupWorkerInput = { directory, archiveDirectory, settings: snapshot.settings, hubMetadata: getHubMetadata() };
      await new Promise<void>((resolve,reject) => { child.once('error', reject); child.once('spawn', () => resolve()); });
      child.stdin!.on('error', () => {}); child.stdin!.end(JSON.stringify(input));
      // Keep admission reserved until the worker has acquired its durable process lock.
      for (let i=0;i<50;i++) { if (await fs.access(path.join(directory, 'worker.lock')).then(()=>true,()=>false)) break; await new Promise(resolve => setTimeout(resolve, 100)); }
      if (child.exitCode !== null && child.exitCode !== 0) throw new Error('Backup worker could not start; check the Hub worker service');
      child.unref(); return { accepted: true };
    } finally { launching = false; }
  };
  const timer = setInterval(() => { void (async () => {
    const settings = await configuration(); if (!settings.enabled) return;
    const state = await readBackupJson<BackupState>(stateFile, emptyBackupState());
    const last = Date.parse(state.finishedAt ?? '');
    if (Number.isFinite(last) && Date.now() - last < settings.intervalMinutes * 60_000) return;
    await run();
  })().catch(async error => {
    const state = await readBackupJson<BackupState>(stateFile, emptyBackupState());
    state.phase = 'error'; state.error = (error as Error).message; state.finishedAt = new Date().toISOString();
    await writeBackupJson(stateFile, state).catch(() => {});
  }); }, 60_000); timer.unref();
  return {
    status, run,
    async save(raw: unknown) {
      const settings: BackupSettings = validateBackupSettings(raw);
      const current = await status();
      if (current.running && Object.keys(settings).some(key => key !== 'enabled' && settings[key as keyof BackupSettings] !== current.settings[key as keyof BackupSettings])) throw new Error('Wait for the current backup to finish before changing policy; the schedule can still be disabled');
      try { await fs.writeFile(keyFile, randomBytes(48).toString('base64url'), { mode: 0o600, flag: 'wx' }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      await writeBackupJson(settingsFile, settings); return status();
    },
    async recoveryKey() { return fs.readFile(keyFile, 'utf8'); },
    close() { clearInterval(timer); },
  };
}
