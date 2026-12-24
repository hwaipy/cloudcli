import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { recordMessageReplication, requestMessageReplication } from '@/modules/message-sync/index.js';
import type { LLMProvider,SessionListState,SessionUpsertedEvent } from '@/shared/types.js';
import { sessionOwnerScope } from '@/modules/access/index.js';
import { projectsDb,sessionsDb } from '@/modules/database/index.js';
import { generateDisplayName } from '@/modules/projects/index.js';
import { clientUserIds,connectedClients,WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * The single producer of the `session_upserted` delta.
 *
 * The event carries everything a sidebar needs to upsert a session in place
 * (its summary plus the owning project's metadata), so clients never refetch
 * the whole project list because one transcript changed on disk.
 *
 * It used to be built in two places — the on-disk sessions watcher and the
 * chat run registry — and only the registry's copy set `providerSessionId`.
 * That field is how the client notices a row it is showing has been merged
 * into its canonical app-session row, so a merge announced by any other path
 * left a stale duplicate in the sidebar. One builder, one shape.
 */
async function buildSessionUpsertedEvent(
  sessionIdOrProviderSessionId: string,
): Promise<SessionUpsertedEvent | null> {
  // Resolving by provider id first covers the watcher, which only ever sees
  // the id written in the transcript. For a row where the two ids are equal
  // — legacy rows, and any session indexed from disk before its mapping
  // existed — both lookups land on the same row anyway.
  const row = sessionsDb.getSessionByProviderSessionId(sessionIdOrProviderSessionId)
    ?? sessionsDb.getSessionById(sessionIdOrProviderSessionId);
  if (!row || row.isArchived || row.isStashed || row.side_chat_parent_id) {
    return null;
  }

  const projectPath = row.project_path;
  const project = projectPath ? projectsDb.getProjectPath(projectPath) : null;
  if (project?.isArchived || project?.isStashed) return null;
  const displayName = project?.custom_project_name?.trim()
    ? project.custom_project_name
    : await generateDisplayName(path.basename(projectPath ?? '') || (projectPath ?? ''), projectPath);

  return {
    kind: 'session_upserted',
    sessionId: row.session_id,
    ownerUserId: row.owner_user_id ?? null,
    providerSessionId: row.provider_session_id ?? null,
    // The column is a plain TEXT and typed as `string` on the row, but only
    // provider adapters ever write it.
    provider: row.provider as SessionUpsertedEvent['provider'],
    session: {
      id: row.session_id,
      summary: row.custom_name || '',
      messageCount: 0,
      lastActivity: row.last_user_message_at ?? row.created_at ?? new Date().toISOString(),
    },
    project: project
      ? {
        projectId: project.project_id,
        path: project.project_path,
        fullPath: project.project_path,
        displayName,
        isStarred: Boolean(project.isStarred),
      }
      : null,
    timestamp: new Date().toISOString(),
  };
}

function sendToConnectedClients(payloads: Array<{ payload: string; ownerUserId: number | null }>): void {
  if (payloads.length === 0) {
    return;
  }

  connectedClients.forEach((client) => {
    const userId = clientUserIds.get(client);
    if (client.readyState === WS_OPEN_STATE && userId !== undefined) {
      const ownerScope = sessionOwnerScope(userId);
      for (const { payload, ownerUserId } of payloads) {
        if (ownerScope === undefined || ownerUserId === ownerScope) client.send(payload);
      }
    }
  });
}

/** Announces one session. Used by the chat run registry when a run reports its provider-native id. */
export async function broadcastSessionUpserted(sessionIdOrProviderSessionId: string): Promise<void> {
  const event = await buildSessionUpsertedEvent(sessionIdOrProviderSessionId);
  if (event) {
    sendToConnectedClients([{ payload: JSON.stringify(event), ownerUserId: event.ownerUserId ?? null }]);
  }
}

/**
 * Announces a batch of sessions. Used by the providers module's sessions
 * watcher, whose debounced flush can carry dozens of ids at once — the client
 * set is walked once for the whole batch rather than once per session.
 */
export async function broadcastSessionUpsertedBatch(
  sessionIds: Iterable<string>,
): Promise<void> {
  const payloads: Array<{ payload: string; ownerUserId: number | null }> = [];
  for (const sessionId of sessionIds) {
    const event = await buildSessionUpsertedEvent(sessionId);
    if (event) {
      payloads.push({ payload: JSON.stringify(event), ownerUserId: event.ownerUserId ?? null });
    }
  }

  sendToConnectedClients(payloads);
}

/** @internal Exported for the broadcast tests, which assert the payload shape directly. */
export { buildSessionUpsertedEvent };

/** Providers notifies authorized viewers after an explicit sidebar filing change. */
export function broadcastSessionListStateChanged(sessionId: string, state: SessionListState): void {
  const row=sessionsDb.getSessionById(sessionId);if(!row)return;
  sendToConnectedClients([{ownerUserId:row.owner_user_id??null,payload:JSON.stringify({kind:'session_list_state_changed',sessionId,state,timestamp:new Date().toISOString()})}]);
}

/** Projects notifies all authorized clients even when a moved folder has no sessions. */
export function broadcastProjectListStateChanged(projectId: string, ownerUserId: number | null, state: SessionListState): void {
  sendToConnectedClients([{ ownerUserId, payload: JSON.stringify({ kind: 'project_list_state_changed', projectId, state, timestamp: new Date().toISOString() }) }]);
}

/** Providers notify every authorized client after a history-only revert; no removed transcript is broadcast. */
export function broadcastSessionHistoryReverted(sessionId: string): void {
  const row = sessionsDb.getSessionById(sessionId);
  if (!row) return;
  const event={kind:'history_reverted' as const,sessionId,id:randomUUID(),provider:row.provider as LLMProvider,timestamp:new Date().toISOString()};
  recordMessageReplication(event,event); requestMessageReplication(sessionId);
  sendToConnectedClients([{ ownerUserId: row.owner_user_id ?? null, payload: JSON.stringify(event) }]);
}
