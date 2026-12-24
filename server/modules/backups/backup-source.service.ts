import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { getDatabasePath } from '@/modules/database/index.js';

const exec = promisify(execFile);
let collecting: Promise<string> | undefined;
/** Source transport delegates process admission to this service so concurrent Hub requests share one immutable snapshot. */
export function prepareBackupSource(): Promise<string> {
  collecting ??= exec(process.execPath, ['--max-old-space-size=384', fileURLToPath(new URL('./backup-collector.service.js', import.meta.url)), JSON.stringify({ directory: backupObjectDirectory(), home: os.homedir(), database: getDatabasePath() })], { maxBuffer: 32 * 1024 ** 2, timeout: 10 * 60_000 }).then(r => r.stdout).finally(() => { collecting = undefined; });
  return collecting;
}
/** Source transport exposes only validated content hashes within this private directory. */
export function backupObjectDirectory(): string { return path.join(os.homedir(), '.cloudcli', 'backup-source'); }
