import { randomUUID } from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';
import type { QueuedChatMessage } from '@/shared/types.js';
import { readQueuedChatMessages } from '@/shared/utils.js';

import { chatSendReceiptsDb } from './chat-send-receipts.db.js';

/**
 * One chat scope's unsent state: the text still in the composer, plus the
 * ordered turns queued behind an in-flight turn. Both are optional — a scope
 * can hold only a draft, only queued turns, or both.
 */
export type SessionDraftRecord = {
  scope: string;
  text: string;
  queuedMessage: unknown | null;
  updatedAt: string;
};

type DraftRow = {
  draft_scope: string;
  draft_text: string;
  queued_message: string | null;
  updated_at: string;
};

/** A server-owned queued turn together with the exact stored value used to claim it once. */
export type QueuedSessionMessageRecord = {
  userId: number;
  sessionId: string;
  queuedMessage: unknown;
  claimToken: string;
};

type QueuedMessageRow = {
  user_id: number;
  draft_scope: string;
  queued_message: string;
};

/** A queued message that no longer parses is treated as absent, not fatal. */
function parseQueuedMessage(raw: string | null): unknown | null {
  if (!raw) {
    return null;
  }

  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/** The messages waiting in one scope, including a legacy single stored message. */
function readStoredQueuedMessages(userId: number, scope: string): QueuedChatMessage[] {
  const row = getConnection()
    .prepare('SELECT queued_message FROM session_drafts WHERE user_id = ? AND draft_scope = ?')
    .get(userId, scope) as { queued_message: string | null } | undefined;
  return readQueuedChatMessages(parseQueuedMessage(row?.queued_message ?? null));
}

/** Stores a scope's queued message without touching its draft text. */
function writeStoredQueuedMessage(userId: number, scope: string, rawQueuedMessage: string): void {
  getConnection()
    .prepare(
      `INSERT INTO session_drafts (user_id, draft_scope, draft_text, queued_message, updated_at)
       VALUES (?, ?, '', ?, CURRENT_TIMESTAMP)
       ON CONFLICT(user_id, draft_scope) DO UPDATE SET
         queued_message = excluded.queued_message,
         updated_at = CURRENT_TIMESTAMP`
    )
    .run(userId, scope, rawQueuedMessage);
}

function toRecord(row: DraftRow): SessionDraftRecord {
  return {
    scope: row.draft_scope,
    text: row.draft_text,
    queuedMessage: parseQueuedMessage(row.queued_message),
    updatedAt: row.updated_at,
  };
}

export const sessionDraftsDb = {
  /**
   * Returns every draft the user has, newest first.
   *
   * The client pulls the whole set once per load: drafts are short strings, and
   * having them all up front means switching sessions restores a draft written
   * on another device without a round trip.
   */
  getDrafts(userId: number): SessionDraftRecord[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT draft_scope, draft_text, queued_message, updated_at
         FROM session_drafts
         WHERE user_id = ?
         ORDER BY datetime(updated_at) DESC`
      )
      .all(userId) as DraftRow[];

    return rows.map(toRecord);
  },

  /** Lists persisted queued turns whose scopes are real chat sessions. */
  listQueuedMessages(): QueuedSessionMessageRecord[] {
    const rows = getConnection()
      .prepare(
        `SELECT drafts.user_id, drafts.draft_scope, drafts.queued_message
         FROM session_drafts AS drafts
         INNER JOIN sessions ON sessions.session_id = drafts.draft_scope
         WHERE drafts.queued_message IS NOT NULL`
      )
      .all() as QueuedMessageRow[];

    return rows.flatMap((row) => {
      const first = readQueuedChatMessages(parseQueuedMessage(row.queued_message))[0];
      return first ? [{
        userId: row.user_id,
        sessionId: row.draft_scope,
        queuedMessage: first,
        claimToken: row.queued_message,
      }] : [];
    });
  },

  /** Atomically removes a queued turn only if it has not been edited since listing. */
  claimQueuedMessage(candidate: QueuedSessionMessageRecord): boolean {
    const remaining = readQueuedChatMessages(parseQueuedMessage(candidate.claimToken)).slice(1);
    const result = getConnection()
      .prepare(
        `UPDATE session_drafts
         SET queued_message = ?, updated_at = CURRENT_TIMESTAMP
         WHERE user_id = ? AND draft_scope = ? AND queued_message = ?`
      )
      .run(remaining.length > 0 ? JSON.stringify(remaining) : null, candidate.userId, candidate.sessionId, candidate.claimToken);
    return result.changes > 0;
  },

  /**
   * Restores a claim lost to the narrow race where another run starts first.
   *
   * A message the user queued after the claim stays queued behind the restored
   * one rather than being overwritten by it, so neither is lost and the order
   * they were queued in is kept.
   */
  restoreQueuedMessage(candidate: QueuedSessionMessageRecord): void {
    const restored = readQueuedChatMessages(candidate.queuedMessage)[0];
    if (!restored) {
      return;
    }

    const db = getConnection();
    db.transaction(() => {
      const queuedSinceClaim = readStoredQueuedMessages(candidate.userId, candidate.sessionId);
      writeStoredQueuedMessage(
        candidate.userId,
        candidate.sessionId,
        JSON.stringify([restored, ...queuedSinceClaim]),
      );
    })();
  },

  /** Appends one independent turn, preserving per-message options and attachments. */
  appendQueuedMessage(
    userId: number,
    scope: string,
    message: QueuedChatMessage
  ): { queuedMessage: QueuedChatMessage; queuedMessages: QueuedChatMessage[]; appended: boolean } {
    const db = getConnection();
    return db.transaction(() => {
      const waiting = readStoredQueuedMessages(userId, scope);
      const id = message.id || randomUUID();
      const existing = waiting.find((item) => item.id === id);
      if (existing) {
        chatSendReceiptsDb.recordAccepted(userId, scope, `queue:${id}`);
        return { queuedMessage: existing, queuedMessages: waiting, appended: false };
      }
      const queuedMessage = { ...message, id };
      // A consumed queue item must not be resurrected by a lost-HTTP-ACK retry.
      if (chatSendReceiptsDb.hasAccepted(userId, scope, `queue:${id}`)) return { queuedMessage, queuedMessages: waiting, appended: false };
      const queuedMessages = [...waiting, queuedMessage];
      writeStoredQueuedMessage(userId, scope, JSON.stringify(queuedMessages));
      chatSendReceiptsDb.recordAccepted(userId, scope, `queue:${id}`);
      return { queuedMessage, queuedMessages, appended: waiting.length > 0 };
    })();
  },

  /** Reorders only the exact queue the client saw; a concurrent claim or append wins. */
  reorderQueuedMessages(
    userId: number,
    scope: string,
    expectedIds: string[],
    orderedIds: string[],
  ): QueuedChatMessage[] | null {
    const db = getConnection();
    return db.transaction(() => {
      const waiting = readStoredQueuedMessages(userId, scope);
      const currentIds = waiting.map((message) => message.id);
      if (currentIds.length !== expectedIds.length
        || currentIds.some((id, index) => id !== expectedIds[index])) return null;
      const byId = new Map(waiting.map((message) => [message.id, message]));
      const reordered = orderedIds.map((id) => byId.get(id));
      if (reordered.some((message) => !message)) return null;
      const next = reordered as QueuedChatMessage[];
      writeStoredQueuedMessage(userId, scope, JSON.stringify(next));
      return next;
    })();
  },

  /** Atomically takes one identified turn so the dispatcher cannot send it too. */
  takeQueuedMessage(userId: number, scope: string, messageId: string): { message: QueuedChatMessage; index: number } | null {
    const db = getConnection();
    return db.transaction(() => {
      const waiting = readStoredQueuedMessages(userId, scope);
      const index = waiting.findIndex((message) => message.id === messageId);
      if (index < 0) return null;
      const [message] = waiting.splice(index, 1);
      db.prepare('UPDATE session_drafts SET queued_message = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND draft_scope = ?')
        .run(waiting.length ? JSON.stringify(waiting) : null, userId, scope);
      return { message, index };
    })();
  },

  /** Puts back a turn whose steer was refused, without overwriting newer queue edits. */
  restoreTakenQueuedMessage(userId: number, scope: string, message: QueuedChatMessage, index: number): void {
    const db = getConnection();
    db.transaction(() => {
      const waiting = readStoredQueuedMessages(userId, scope);
      if (waiting.some((item) => item.id === message.id)) return;
      waiting.splice(Math.min(index, waiting.length), 0, message);
      writeStoredQueuedMessage(userId, scope, JSON.stringify(waiting));
    })();
  },

  /** Removes one queued turn by ID, or the entire queue for legacy callers. */
  clearQueuedMessage(userId: number, scope: string, messageId?: string): void {
    const db = getConnection();
    db.transaction(() => {
      const remaining = messageId
        ? readStoredQueuedMessages(userId, scope).filter((message) => (message.id ?? 'legacy') !== messageId)
        : [];
      db.prepare(
        `UPDATE session_drafts
         SET queued_message = ?, updated_at = CURRENT_TIMESTAMP
         WHERE user_id = ? AND draft_scope = ?`
      ).run(remaining.length > 0 ? JSON.stringify(remaining) : null, userId, scope);
      sessionDraftsDb.deleteEmptyDraft(userId, scope);
    })();
  },

  /**
   * Removes a row left with neither text nor a queued message: after its last
   * queued turn is claimed, its queued message is cleared, or its text emptied.
   */
  deleteEmptyDraft(userId: number, scope: string): void {
    getConnection()
      .prepare(
        `DELETE FROM session_drafts
         WHERE user_id = ? AND draft_scope = ? AND draft_text = '' AND queued_message IS NULL`
      )
      .run(userId, scope);
  },

  /**
   * Writes one scope's composer text and leaves its queued message alone, or
   * deletes the row when neither is left.
   *
   * The composer saves its text on a debounce, from whatever copy of the queue
   * that page last saw. Writing only the text keeps that save from putting back
   * a queued message the dispatcher has already sent, or from replacing one that
   * another tab has added to.
   */
  saveDraftText(userId: number, scope: string, text: string): void {
    const db = getConnection();
    db.transaction(() => {
      db.prepare(
        `INSERT INTO session_drafts (user_id, draft_scope, draft_text, queued_message, updated_at)
         VALUES (?, ?, ?, NULL, CURRENT_TIMESTAMP)
         ON CONFLICT(user_id, draft_scope) DO UPDATE SET
           draft_text = excluded.draft_text,
           updated_at = CURRENT_TIMESTAMP`
      ).run(userId, scope, text);
      sessionDraftsDb.deleteEmptyDraft(userId, scope);
    })();
  },

  /**
   * Writes one scope's draft, or deletes the row when nothing is left to keep.
   *
   * Deleting on empty is what stops the table growing a permanent row for every
   * session the user ever opened and typed a character into.
   */
  saveDraft(
    userId: number,
    scope: string,
    draft: { text: string; queuedMessage: unknown | null }
  ): void {
    const db = getConnection();

    if (!draft.text && draft.queuedMessage === null) {
      db.prepare('DELETE FROM session_drafts WHERE user_id = ? AND draft_scope = ?')
        .run(userId, scope);
      return;
    }

    db.prepare(
      `INSERT INTO session_drafts (user_id, draft_scope, draft_text, queued_message, updated_at)
       VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(user_id, draft_scope) DO UPDATE SET
         draft_text = excluded.draft_text,
         queued_message = excluded.queued_message,
         updated_at = CURRENT_TIMESTAMP`
    ).run(
      userId,
      scope,
      draft.text,
      draft.queuedMessage === null ? null : JSON.stringify(draft.queuedMessage)
    );
  },

  deleteDraft(userId: number, scope: string): void {
    const db = getConnection();
    db.prepare('DELETE FROM session_drafts WHERE user_id = ? AND draft_scope = ?')
      .run(userId, scope);
  },
};
