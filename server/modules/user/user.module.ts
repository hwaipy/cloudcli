import spawn from 'cross-spawn';

import { requireOwnedProject, requireAccessibleSession, requireUserId } from '@/modules/access/index.js';
import { sessionDraftsDb, sessionsDb, userDb, userPreferencesDb } from '@/modules/database/index.js';
import { broadcastSessionUpserted } from '@/modules/websocket/index.js';
import { providerRuntimeService, sessionsService } from '@/modules/providers/index.js';

import { createUserRouter } from './user.routes.js';
import { createUserService } from './user.service.js';

type GitCommandResult = { stdout: string };

function runGit(args: string[]): Promise<GitCommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { shell: false });
    let stdout = '';
    child.stdout?.on('data', (data: Buffer) => { stdout += data.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve({ stdout });
        return;
      }
      reject(new Error(`Git command failed with code ${code}`));
    });
  });
}

async function readSystemGitConfig() {
  const [nameResult, emailResult] = await Promise.all([
    runGit(['config', '--global', 'user.name']).catch(() => ({ stdout: '' })),
    runGit(['config', '--global', 'user.email']).catch(() => ({ stdout: '' })),
  ]);
  return {
    git_name: nameResult.stdout.trim() || null,
    git_email: emailResult.stdout.trim() || null,
  };
}

const userService = createUserService({
  beforeQueuedMessageAccepted: (scope) => sessionsService.assertSessionCanChat(scope),
  onQueuedMessageAccepted: (scope) => {
    if (!sessionsDb.getSessionById(scope)) return;
    // A queued user instruction takes precedence over the next native Goal continuation.
    void providerRuntimeService.pauseGoalForQueuedInput(scope).catch(error => {
      console.error('[User] Could not pause Goal for queued input', { scope, error });
    });
    sessionsService.activateSessionForChat(scope);
    sessionsDb.recordUserMessage(scope);
    void broadcastSessionUpserted(scope).catch((error) => {
      console.error('[User] Failed to broadcast queued message order', { scope, error });
    });
  },
  users: {
    getGitConfig: (userId) => userDb.getGitConfig(userId),
    updateGitConfig: (userId, gitName, gitEmail) => userDb.updateGitConfig(
      userId,
      gitName ?? '',
      gitEmail ?? '',
    ),
    completeOnboarding: (userId) => userDb.completeOnboarding(userId),
    hasCompletedOnboarding: (userId) => userDb.hasCompletedOnboarding(userId),
  },
  preferences: {
    getPreferences: (userId) => userPreferencesDb.getPreferences(userId),
    savePreferences: (userId, updates) => userPreferencesDb.savePreferences(userId, updates),
  },
  drafts: {
    getDrafts: (userId) => sessionDraftsDb.getDrafts(userId),
    saveDraft: (userId, scope, draft) => sessionDraftsDb.saveDraft(userId, scope, draft),
    saveDraftText: (userId, scope, text) => sessionDraftsDb.saveDraftText(userId, scope, text),
    appendQueuedMessage: (userId, scope, message) => sessionDraftsDb.appendQueuedMessage(userId, scope, message),
    reorderQueuedMessages: (userId, scope, expectedIds, orderedIds) => sessionDraftsDb.reorderQueuedMessages(userId, scope, expectedIds, orderedIds),
    clearQueuedMessage: (userId, scope, messageId) => sessionDraftsDb.clearQueuedMessage(userId, scope, messageId),
    deleteDraft: (userId, scope) => sessionDraftsDb.deleteDraft(userId, scope),
  },
  readSystemGitConfig,
  applyGlobalGitConfig: async (gitName, gitEmail) => {
    await runGit(['config', '--global', 'user.name', gitName]);
    await runGit(['config', '--global', 'user.email', gitEmail]);
  },
  logInfo: (message) => console.log(message),
  logError: (message, error) => console.error(message, error),
});

/** User router assembled for the authenticated server mount. */
export const userRoutes = createUserRouter(userService, (req, _res, next) => {
  try {
    if (req.method !== 'GET') {
      const scope = req.body?.scope;
      const userId = requireUserId(req);
      if (typeof scope !== 'string') {
        // The service returns its existing validation error for malformed scopes.
        next();
        return;
      }
      if (scope.startsWith('project:')) requireOwnedProject(userId, scope.slice('project:'.length));
      else requireAccessibleSession(userId, scope);
    }
    next();
  } catch (error) { next(error); }
});
