import { sessionDraftsDb } from '@/modules/database/index.js';
import { resolveIsolatedProject } from '@/modules/project-isolation/index.js';
import { AppError } from '@/shared/utils.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { providerModelsService } from '@/modules/providers/services/provider-models.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import type { IProvider } from '@/shared/interfaces.js';
import type {
  AnyRecord,
  LLMProvider,
  ProviderPermissionDecision,
  ProviderRunFunction,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from '@/shared/types.js';

type ProviderRuntimeServiceDependencies = {
  resolveProjectIsolation: typeof resolveIsolatedProject;
  listProviders(): IProvider[];
  resolveProvider(provider: string): IProvider;
  resolveProviderSessionId(sessionId: string | null | undefined): string | null;
  resolveResumeModel(
    provider: LLMProvider,
    sessionId: string | undefined,
    requestedModel?: string | null,
  ): Promise<string | undefined>;
  getProviderModels: typeof providerModelsService.getProviderModels;
};

const defaultDependencies: ProviderRuntimeServiceDependencies = {
  resolveProjectIsolation: resolveIsolatedProject,
  listProviders: () => providerRegistry.listProviders(),
  resolveProvider: (provider) => providerRegistry.resolveProvider(provider),
  resolveProviderSessionId: (sessionId) => sessionsService.resolveProviderSessionId(sessionId),
  resolveResumeModel: (provider, sessionId, requestedModel) =>
    providerModelsService.resolveResumeModel(provider, sessionId, requestedModel),
  getProviderModels: (provider) => providerModelsService.getProviderModels(provider),
};

/**
 * Creates the application-facing provider runtime dispatcher.
 *
 * The provider registry owns each concrete runtime. This service supplies the
 * registry-backed model/session lookups at execution time so runtime adapters
 * never import services that resolve back through the registry.
 */
export function createProviderRuntimeService(
  dependencyOverrides: Partial<ProviderRuntimeServiceDependencies> = {},
) {
  const dependencies = { ...defaultDependencies, ...dependencyOverrides };

  const createRuntimeContext = (
    provider: IProvider,
  ): ProviderRuntimeContext => ({
    resolveProviderSessionId: dependencies.resolveProviderSessionId,
    hasPendingUserInput: (sessionId) => sessionDraftsDb.listQueuedMessages().some(message => message.sessionId === sessionId),
    resolveResumeModel: (sessionId, requestedModel) =>
      dependencies.resolveResumeModel(provider.id, sessionId, requestedModel),
    getProviderModels: async () => dependencies.getProviderModels(provider.id),
    normalizeMessage: (raw, sessionId) => provider.sessions.normalizeMessage(raw, sessionId),
    async isProviderInstalled() {
      try {
        return (await provider.auth.getStatus()).installed;
      } catch {
        // Preserve the runtime's original error when installation probing fails.
        return true;
      }
    },
  });

  const run = (
    providerName: LLMProvider,
    command: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
  ): Promise<unknown> => {
    if (dependencies.resolveProjectIsolation(options) && providerName !== 'codex') {
      return Promise.reject(new AppError('Strict projects currently support only Codex.', { code: 'ISOLATED_PROVIDER_UNSUPPORTED', statusCode: 409 }));
    }
    const provider = dependencies.resolveProvider(providerName);
    return provider.runtime.run(command, options, writer, createRuntimeContext(provider));
  };

  return {
    run,

    hasRuntime(providerName: string): boolean {
      try {
        return Boolean(dependencies.resolveProvider(providerName).runtime);
      } catch {
        return false;
      }
    },

    getRunner(provider: LLMProvider): ProviderRunFunction {
      return (command, options, writer) => run(provider, command, options, writer);
    },

    async abort(providerName: LLMProvider, sessionId: string): Promise<boolean> {
      return Boolean(await dependencies.resolveProvider(providerName).runtime.abort(sessionId));
    },

    async steer(providerName: LLMProvider, sessionId: string, text: string): Promise<boolean> {
      return Boolean(await dependencies.resolveProvider(providerName).runtime.steer?.(sessionId, text));
    },

    // Goal admission checks transport support without starting a second CLI/container.
    assertGoalSupport() {
      if (!dependencies.resolveProvider('codex').runtime.goals) throw new AppError('此后端不支持原生 Goal。', { code: 'GOAL_UNSUPPORTED', statusCode: 409 });
    },

    // Metadata callers must not wake a CLI, query native RPCs or wait for initialization.
    peekGoal(sessionId: string) {
      return dependencies.resolveProvider('codex').runtime.goals?.peek?.(sessionId);
    },

    async readGoal(sessionId: string, options: AnyRecord) {
      const provider = dependencies.resolveProvider('codex');
      if (!provider.runtime.goals) throw new AppError('此后端不支持原生 Goal。', { code: 'GOAL_UNSUPPORTED', statusCode: 409 });
      return provider.runtime.goals.read(sessionId, options, createRuntimeContext(provider));
    },

    async controlGoal(sessionId: string, action: 'pause' | 'clear', options: AnyRecord) {
      const provider = dependencies.resolveProvider('codex');
      if (!provider.runtime.goals) throw new AppError('此后端不支持原生 Goal。', { code: 'GOAL_UNSUPPORTED', statusCode: 409 });
      return provider.runtime.goals.control(sessionId, action, options, createRuntimeContext(provider));
    },

    async updateGoal(sessionId: string, objective: string, expectedObjective: string, options: AnyRecord) {
      const provider = dependencies.resolveProvider('codex');
      if (!provider.runtime.goals?.update) throw new AppError('此后端尚不支持编辑 Goal，请更新并重启后端。', { code: 'GOAL_EDIT_UNSUPPORTED', statusCode: 409 });
      return provider.runtime.goals.update(sessionId, objective, expectedObjective, options, createRuntimeContext(provider));
    },

    async pauseGoalForQueuedInput(sessionId: string) {
      await dependencies.resolveProvider('codex').runtime.goals?.pauseIfActive(sessionId);
    },

    async shutdown(): Promise<void> {
      await Promise.allSettled(dependencies.listProviders().map((provider) => provider.runtime.shutdown?.()));
    },

    async stopBackgroundTask(providerName: LLMProvider, sessionId: string, taskId: string): Promise<boolean> {
      // A runtime that never holds background work has no task to stop.
      const { runtime } = dependencies.resolveProvider(providerName);
      return Boolean(await runtime.stopBackgroundTask?.(sessionId, taskId));
    },

    hasBackgroundWork(sessionId: string): boolean {
      return dependencies.listProviders().some((provider) =>
        (provider.runtime.listBackgroundWork?.() ?? []).some((entry) => entry.sessionId === sessionId));
    },

    resolveToolApproval(requestId: string, decision: ProviderPermissionDecision): void {
      for (const provider of dependencies.listProviders()) {
        provider.runtime.permissions?.resolve(requestId, decision);
      }
    },

    getPendingApprovalsForSession(sessionId: string): unknown[] {
      return dependencies.listProviders().flatMap(
        (provider) => provider.runtime.permissions?.listPending(sessionId) ?? [],
      );
    },
  };
}

export const providerRuntimeService = createProviderRuntimeService();
