import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import type { BackupState, BackupWorkerInput, HubArchiveBackupSnapshot } from '@/shared/index.js';

import { applyBackupProgressLine } from './backup-progress.service.js';
import { createHubBackupSnapshot } from './hub-snapshot.service.js';
import { acquireBackupLock, backupDiskUsage, emptyBackupState, readBackupJson, writeBackupJson } from './backup-storage.service.js';

function command(binary: string, args: string[], env: NodeJS.ProcessEnv = process.env, onLine?: (line: string) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    // Commands use arguments, never shell interpolation. Diagnostics are bounded and kept out of backup payloads.
    const child = spawn(binary, args, { env, stdio: ['ignore', onLine ? 'pipe' : 'ignore', 'pipe'] }); let output = '';
    child.stderr!.on('data', chunk => { output = (output + chunk.toString()).slice(-3000); });
    const readers = onLine ? [child.stdout, child.stderr].filter(Boolean).map(stream => { const reader=createInterface({input:stream!});reader.on('line',line=>{if(line.length<=65536)onLine(line);});return reader; }) : [];
    const timeout = setTimeout(() => child.kill('SIGTERM'), 6 * 60 * 60_000); timeout.unref();
    child.on('error', error => { clearTimeout(timeout); reject(error); });
    child.on('close', code => { clearTimeout(timeout);readers.forEach(reader=>reader.close()); if (code === 0) resolve(); else reject(new Error(`${binary} failed (${code ?? 'terminated'}): ${output}`)); });
  });
}
/** Hub spawns this process so hashing, database snapshots and cloud tooling never run in the chat/Hub event loop. */
export async function runBackupWorker(input: BackupWorkerInput): Promise<void> {
  const { directory, settings } = input;
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const releaseLock = await acquireBackupLock(path.join(directory, 'worker.lock'));
  const stateFile = path.join(directory, 'state.json');
  const state = await readBackupJson<BackupState>(stateFile, emptyBackupState());
  state.startedAt = new Date().toISOString(); state.transferredBytes = 0; state.error = undefined; state.progress = undefined;
  // Serialize progress and terminal writes so a delayed sample cannot overwrite final success.
  let saving=Promise.resolve(),progressWriting=false,dirty=false;
  const save = () => {const snapshot=structuredClone(state);saving=saving.catch(()=>{}).then(()=>writeBackupJson(stateFile,snapshot));return saving;};
  const progressTimer=setInterval(()=>{if(!dirty||progressWriting)return;dirty=false;progressWriting=true;void save().catch(()=>{}).finally(()=>{progressWriting=false;});},2000);
  progressTimer.unref();
  const trees = path.join(directory, 'staged-hub');
  const temporary = path.join(directory, 'staged-hub.new');
  const old = path.join(directory, 'staged-hub.old');
  const cap = settings.stagingGiB * 1024 ** 3;
  try {
    if (!(await fs.access(trees).then(()=>true,()=>false)) && await fs.access(old).then(()=>true,()=>false)) await fs.rename(old,trees);
    const validPending = state.pending && state.snapshot?.version === 1;
    if (validPending) {
      const saved = await readBackupJson<HubArchiveBackupSnapshot | null>(path.join(trees,'snapshot.json'),null);
      if (!saved || saved.cursor !== state.snapshot!.cursor || saved.capturedAt !== state.snapshot!.capturedAt) throw new Error('Pending Hub snapshot metadata mismatch; staged data retained for recovery');
    }
    if (!validPending) {
      state.pending = false; state.phase = 'collecting'; await save();
      await fs.rm(temporary,{recursive:true,force:true});
      const used = await backupDiskUsage(directory);
      const snapshot = await createHubBackupSnapshot(input.archiveDirectory,temporary,cap-used,{configuration:input.hubMetadata??{},backupPolicy:settings});
      await fs.rm(old,{recursive:true,force:true});
      try { await fs.rename(trees,old); } catch(error) { if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error; }
      await fs.rename(temporary,trees);
      state.snapshot = snapshot; state.transferredBytes = snapshot.bytes; state.pending = true; await save();
      await fs.rm(old,{recursive:true,force:true});
    }
    state.phase = 'uploading'; await save();
    const password = path.join(directory, 'repository-password'); await fs.access(password);
    const env = { ...process.env, GOMAXPROCS: '2', RESTIC_PASSWORD_FILE: password, RESTIC_CACHE_DIR: path.join(directory, 'restic-cache'), RESTIC_PROGRESS_FPS: '0.5' };
    const repository = `rclone:${settings.remote.replace(/\/$/, '')}/repository`;
    const base = ['-r', repository, '--limit-upload', String(Math.floor(settings.uploadMiBps * 1024)), '-o', 'rclone.args=serve restic --stdio --transfers 1 --checkers 1'];
    if ((await readBackupJson<string | null>(path.join(directory, 'repository.json'), null)) !== settings.remote) {
      try { await command('restic', [...base, 'cat', 'config'], env); }
      catch { await command('restic', [...base, 'init'], env); }
      await writeBackupJson(path.join(directory, 'repository.json'), settings.remote);
    }
    // Each snapshot is a complete logical restore point; restic uploads only new content-addressed blocks.
    const backupBase=base.map(arg=>arg.startsWith('rclone.args=')?arg+' --stats 2s --stats-log-level NOTICE --use-json-log':arg);
    await command('restic', [...backupBase, 'backup', '--json', '--host', 'cloudcli-hub', '--tag', 'cloudcli-sessions', trees], env, line=>{if(applyBackupProgressLine(state,line))dirty=true;});
    const now = new Date().toISOString(); state.lastCloudSuccess = now; state.pending = false;
    state.cloudCursor = state.snapshot!.cursor;
    state.phase = 'idle'; state.finishedAt = now; await save();
  } catch (error) { state.phase = 'error'; state.error = (error as Error).message; state.finishedAt = new Date().toISOString(); await save(); await fs.rm(temporary,{recursive:true,force:true}); throw error; }
  finally { clearInterval(progressTimer);await saving.catch(()=>{});await releaseLock(); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { os.setPriority(10); } catch { /* Best effort lower scheduling priority. */ }
  let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => { input += chunk; if (input.length > 1024 ** 2) process.exit(1); });
  process.stdin.on('end', () => { runBackupWorker(JSON.parse(input)).catch(error => { console.error(error.message); process.exitCode = 1; }); });
}
