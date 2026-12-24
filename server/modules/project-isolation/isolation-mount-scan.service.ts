import fs from 'node:fs/promises';
import path from 'node:path';

import { AppError } from '@/shared/utils.js';

const STAT_BATCH_SIZE = 32;
const MAX_ENTRIES = 250_000;

function unsafeMount(message: string): AppError {
  return new AppError(message, { code: 'PROJECT_ISOLATION_UNAVAILABLE', statusCode: 409 });
}

/** Project path validation scans every mounted entry, including ignored files, without serial shared-filesystem round trips. */
export async function scanIsolationMount(root: string): Promise<void> {
  let count = 0;
  const directories = [root];
  const links = new Map<string, { seen: number; total: number }>();
  while (directories.length) {
    const directory = directories.pop()!;
    const entries = await fs.readdir(directory, { withFileTypes: true });
    count += entries.length;
    if (count > MAX_ENTRIES) throw unsafeMount('Project is too large for the strict mount safety check.');
    for (let offset = 0; offset < entries.length; offset += STAT_BATCH_SIZE) {
      const batch = entries.slice(offset, offset + STAT_BATCH_SIZE);
      // Drain the bounded batch even on failure; no background checks outlive validation.
      const stats = await Promise.allSettled(batch.map(entry => fs.lstat(path.join(directory, entry.name))));
      for (let index = 0; index < batch.length; index += 1) {
        const result = stats[index];
        if (result.status === 'rejected') throw result.reason;
        const stat = result.value;
        const entry = batch[index];
        if (stat.isSymbolicLink()) continue; // Links resolve in the container's mount namespace.
        if (stat.isSocket() || stat.isBlockDevice() || stat.isCharacterDevice() || stat.isFIFO()) {
          throw unsafeMount('Project contains a socket, device or FIFO; strict isolation cannot expose host service endpoints.');
        }
        if (stat.isFile() && stat.nlink > 1) {
          const key = `${stat.dev}:${stat.ino}`;
          const link = links.get(key) ?? { seen: 0, total: stat.nlink };
          link.seen += 1;
          links.set(key, link);
        }
        // Cache tools may use an empty .git file as a repository-discovery
        // boundary. It cannot point outside the mount; nonempty gitfiles can.
        if (entry.name === '.git' && stat.isFile() && stat.size !== 0) throw unsafeMount('External Git worktree metadata is not supported in strict isolation yet.');
        if (stat.isDirectory()) directories.push(path.join(directory, entry.name));
      }
    }
  }
  if ([...links.values()].some(link => link.seen < link.total)) {
    throw unsafeMount('Project contains externally hard-linked files; create independent copies before enabling strict isolation.');
  }
}
