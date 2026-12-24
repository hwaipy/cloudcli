import express from 'express';

import { requireAccessibleSession, requireUserId } from '@/modules/access/index.js';
import { asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

import { continuousTasks } from './continuous-tasks.service.js';

/** Mounted by the server; every task operation requires access to its session. */
export const continuousTasksRoutes = express.Router();
continuousTasksRoutes.use('/:sessionId', (req, _res, next) => {
  try { requireAccessibleSession(requireUserId(req), String(req.params.sessionId)); next(); } catch (error) { next(error); }
});
continuousTasksRoutes.get('/:sessionId', asyncHandler(async (req, res) => {
  res.json(createApiSuccessResponse(await continuousTasks.get(String(req.params.sessionId))));
}));
continuousTasksRoutes.post('/:sessionId', asyncHandler(async (req, res) => {
  res.json(createApiSuccessResponse(await continuousTasks.start(String(req.params.sessionId), requireUserId(req), req.body ?? {})));
}));
continuousTasksRoutes.patch('/:sessionId', asyncHandler(async (req, res) => {
  const sessionId = String(req.params.sessionId), userId = requireUserId(req);
  res.json(createApiSuccessResponse(req.body?.action === 'update'
    ? await continuousTasks.update(sessionId, userId, req.body ?? {})
    : await continuousTasks.action(sessionId, req.body?.action, userId)));
}));
