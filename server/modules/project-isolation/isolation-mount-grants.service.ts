import fs from 'node:fs/promises';
import path from 'node:path';

import { AppError } from '@/shared/utils.js';

type MountGrant = { source: string; destination: string; readOnly: boolean };

/** Isolation runtime reads operator-owned grants outside every container mount; agents cannot grant themselves host access. */
export async function readIsolationMountGrants(input: {
  projectId: string;
  projectRoot: string;
  stateRoot: string;
  baseImageId: string;
  validateSource: (source: string) => Promise<string>;
}): Promise<{ mounts: MountGrant[]; imageId?: string }> {
  const file = path.join(input.stateRoot, input.projectId, 'mount-grants.json');
  const invalid = (reason: string): never => { throw new AppError(`Invalid project mount grant: ${reason}`, { code: 'PROJECT_ISOLATION_UNAVAILABLE', statusCode: 409 }); };
  const stat = await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!stat) return { mounts: [] };
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > 65536) invalid('grant file must be private and backend-owned');
  const config = JSON.parse(await fs.readFile(file, 'utf8'));
  if (!config || config.version !== 1 || !Array.isArray(config.mounts) || config.mounts.length > 8) invalid('unsupported grant format');
  const overlap = (a: string, b: string) => a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
  const mounts: MountGrant[] = [];
  for (const entry of config.mounts) {
    if (typeof entry.source !== 'string' || typeof entry.destination !== 'string' || typeof entry.readOnly !== 'boolean') invalid('source, destination and readOnly are required');
    if (!entry.destination.startsWith('/data/') || path.normalize(entry.destination) !== entry.destination || /[,\r\n\0]/.test(entry.destination)) invalid('destination must be a dedicated /data/ path');
    const source = await input.validateSource(entry.source);
    if (overlap(source, input.projectRoot) || overlap(source, input.stateRoot) || overlap(entry.destination, input.projectRoot)) invalid('grant overlaps project or private state');
    if (mounts.some(grant => overlap(source, grant.source) || overlap(entry.destination, grant.destination))) invalid('overlapping grants can bypass read-only protection');
    mounts.push({ source, destination: entry.destination, readOnly: entry.readOnly });
  }
  if (config.preservedImage !== undefined) {
    const image = config.preservedImage;
    if (!image || !/^sha256:[a-f0-9]{64}$/.test(image.imageId) || image.baseImageId !== input.baseImageId) invalid('preserved image does not match the approved base image');
    return { mounts, imageId: image.imageId };
  }
  return { mounts };
}
