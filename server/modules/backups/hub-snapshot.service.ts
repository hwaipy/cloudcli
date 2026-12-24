import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

import Database from 'better-sqlite3';

import type { HubArchiveBackupSnapshot } from '@/shared/index.js';

import { backupDiskUsage, writeBackupJson } from './backup-storage.service.js';

/** Backup workers freeze the Hub archive database first, then copy precisely
 * the immutable objects referenced by that database. Concurrent later commits
 * are excluded; a missing/corrupt referenced object fails the entire snapshot. */
export async function createHubBackupSnapshot(archive: string, target: string, budget: number, metadata: Record<string, unknown>): Promise<HubArchiveBackupSnapshot> {
  await fs.mkdir(target, { recursive: true, mode: 0o700 });
  const source = new Database(path.join(archive, 'messages.sqlite'), { readonly: true });
  const dbFile = path.join(target, 'message-archive', 'messages.sqlite');
  await fs.mkdir(path.dirname(dbFile), { recursive: true, mode: 0o700 });
  try {
    const estimated = Number(source.pragma('page_count', { simple: true })) * Number(source.pragma('page_size', { simple: true }));
    const disk = await fs.statfs(target);
    if (estimated > budget || disk.bavail * disk.bsize < estimated + 512 * 1024 ** 2) throw new Error('Hub staging limit reached');
    await source.backup(dbFile);
  } finally { source.close(); }
  await fs.chmod(dbFile, 0o600);
  const frozen = new Database(dbFile, { readonly: true });
  let used = await backupDiskUsage(target);
  const objects = new Map<string, number | undefined>();
  try {
    const cursor = (frozen.prepare('SELECT COALESCE(MAX(cursor),0) AS cursor FROM changes').get() as { cursor: number }).cursor;
    const publishers = frozen.prepare('SELECT backend,seen,total,completed FROM publishers ORDER BY backend').all() as HubArchiveBackupSnapshot['publishers'];
    let missingAttachmentSessions = 0;
    for (const row of frozen.prepare('SELECT manifest FROM changes').iterate() as Iterable<{ manifest: string }>) {
      const manifest = JSON.parse(row.manifest) as { files: Record<string, { chunks: string[]; bytes: number }> };
      for (const file of Object.values(manifest.files)) {
        let bytes = 0;
        for (const hash of file.chunks) {
          if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid archive object reference');
          let size = objects.get(hash);
          if (size === undefined) {
            const stat = await fs.lstat(path.join(archive, 'objects', hash));
            if (!stat.isFile() || stat.size > 256 * 1024) throw new Error('Invalid archive object');
            size = stat.size; objects.set(hash, size);
          }
          bytes += size;
        }
        if (bytes !== file.bytes) throw new Error('Incomplete archive file');
      }
    }
    const missing = frozen.prepare("SELECT COUNT(*) AS n FROM heads h JOIN changes c ON c.cursor=h.cursor WHERE c.deleted=0 AND json_array_length(json_extract(c.manifest,'$.missingAttachments'))>0").get() as { n: number };
    missingAttachmentSessions = missing.n;
    const warnings = publishers.filter(p => p.completed < p.total).map(p => `${p.backend}: history backfill ${p.completed}/${p.total}`);
    for (const publisher of publishers) if (Date.now() - publisher.seen > 5 * 60_000) warnings.push(`${publisher.backend}: synchronization report is older than five minutes`);
    const configured = (metadata.configuration as { backends?: Array<{ id: string }> } | undefined)?.backends ?? [];
    for (const backend of configured) if (!publishers.some(p => p.backend === backend.id)) warnings.push(`${backend.id}: Hub has no synchronization report`);
    if (missingAttachmentSessions) warnings.push(`${missingAttachmentSessions} mirrored sessions report missing attachments`);
    const expected = used + [...objects.values()].reduce<number>((sum,size) => sum + (size ?? 0),0);
    const disk = await fs.statfs(target);
    if (expected > budget || disk.bavail * disk.bsize < expected - used + 512 * 1024 ** 2) throw new Error('Hub staging limit reached; original archive left unchanged');
    const output = path.join(target,'message-archive','objects'); await fs.mkdir(output, { mode: 0o700 });
    for (const [hash, size] of objects) {
      const input = await fs.open(path.join(archive,'objects',hash),'r');
      const destination = await fs.open(path.join(output,hash),'wx',0o600);
      const digest = createHash('sha256'); let copied = 0;
      try {
        const buffer = Buffer.alloc(64 * 1024);
        while (true) { const { bytesRead } = await input.read(buffer,0,buffer.length,null); if (!bytesRead) break;
          copied += bytesRead; if (copied > size!) throw new Error('Archive object changed during snapshot');
          const part=buffer.subarray(0,bytesRead); digest.update(part); await destination.write(part);
        }
      } finally { await input.close(); await destination.close(); }
      if (copied !== size || digest.digest('hex') !== hash) throw new Error('Archive object failed SHA-256 validation');
      used += copied;
    }
    const snapshot: HubArchiveBackupSnapshot = { version: 1, cursor, capturedAt: new Date().toISOString(), objects: objects.size, bytes: used, publishers, missingAttachmentSessions, warnings };
    await writeBackupJson(path.join(target,'snapshot.json'),snapshot);
    await writeBackupJson(path.join(target,'hub-metadata.json'),metadata);
    if (await backupDiskUsage(target) > budget) throw new Error('Hub staging limit reached');
    return snapshot;
  } finally { frozen.close(); }
}
