import path from 'node:path';

import express from 'express';

import { prepareBackupSource, backupObjectDirectory } from './backup-source.service.js';

/** Backend entry point mounts this after Hub authentication; only Hub-signed administrators can collect all users' session data. */
export const backupSourceRoutes = express.Router();
backupSourceRoutes.use((req, res, next) => {
  const user = (req as express.Request & { user?: { isAdmin?: boolean; hubUserId?: string } }).user;
  if (!user?.isAdmin || !user.hubUserId) { res.status(403).json({ error: 'Hub administrator required' }); return; }
  next();
});
backupSourceRoutes.post('/snapshot', async (_req, res, next) => {
  try {
    res.type('application/json').send(await prepareBackupSource());
  } catch (error) { next(error); }
});
backupSourceRoutes.get('/objects/:hash', (req, res) => {
  if (!/^[a-f0-9]{64}$/.test(req.params.hash)) { res.status(400).json({ error: 'Invalid backup object' }); return; }
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(backupObjectDirectory(), 'objects', req.params.hash));
});
