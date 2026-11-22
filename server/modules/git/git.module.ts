import * as fs from 'node:fs/promises';

import spawn from 'cross-spawn';
import express from 'express';

import { requireOwnedProject, requireUserId } from '@/modules/access/index.js';
import { projectsDb, userDb } from '@/modules/database/index.js';
import { isolatedGitLaunch } from '@/modules/project-isolation/index.js';
import { AppError } from '@/shared/utils.js';

import { createIsolatedGitRuntime } from './git-isolated-runtime.service.js';
import { createGitRouter } from './git.routes.js';

type GitExternalDependencies = Pick<
  Parameters<typeof createGitRouter>[0],
  'queryClaude' | 'queryCursor'
>;

/** Assembles the Git router with runners from the centralized provider runtime service. */
export function createGitModule(externalDependencies: GitExternalDependencies) {
  const normalRouter = createGitRouter({
    fileSystem: fs,
    spawnProcess: spawn,
    resolveProjectPathById: projectId => projectsDb.getProjectById(projectId)?.project_path ?? null,
    authorizeProject: (request, projectId) => requireOwnedProject(requireUserId(request), projectId),
    ...externalDependencies,
  });
  const router = express.Router();
  router.use(async (request, response, next) => {
    try {
      const userId = requireUserId(request);
      const projectId = String(request.method === 'GET' ? request.query.project ?? '' : request.body?.project ?? '');
      requireOwnedProject(userId, projectId);
      const project = projectsDb.getProjectById(projectId);
      if (!project?.strict_file_isolation) return normalRouter(request, response, next);
      const launch = await isolatedGitLaunch(project);
      response.once('finish', launch.cleanup);
      response.once('close', launch.cleanup);
      if (response.destroyed) { launch.cleanup(); return; }
      const rejectHostAgent = async () => { throw new AppError('Host AI helpers are unavailable in strict Git projects.', { code: 'ISOLATED_GIT_AI_UNSUPPORTED', statusCode: 409 }); };
      const identity = userDb.getGitConfig(userId);
      const isolatedRouter = createGitRouter({
        ...createIsolatedGitRuntime(launch, launch.root, undefined, { name: identity?.git_name, email: identity?.git_email }),
        spawnProcess: spawn,
        resolveProjectPathById: id => id === projectId ? launch.root : null,
        queryClaude: rejectHostAgent,
        queryCursor: rejectHostAgent,
      });
      return isolatedRouter(request, response, next);
    } catch (error) { next(error); }
  });
  return router;
}
