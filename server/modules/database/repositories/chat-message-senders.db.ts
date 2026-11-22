import { createHash } from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';
import type { MessageSender, NormalizedMessage } from '@/shared/types.js';

type SenderRow = MessageSender & {
  contentHash: string;
  sentAt: number;
  anchor: string | null;
};

// Some transcripts do not expose anchors, or share a turn anchor across
// multiple user inputs. A short window avoids crediting older repeated text.
const HISTORY_MATCH_WINDOW_MS = 30_000;

function contentHash(message: NormalizedMessage): string {
  return createHash('sha256').update((message.content ?? '').replace(/\r\n/g, '\n').trim()).digest('hex');
}

/** Used by WebSocket and Providers to store authenticated senders and annotate provider history. */
export const chatMessageSendersDb = {
  getSender(userId: number): MessageSender | undefined {
    if (!Number.isSafeInteger(userId) || userId < 1) return undefined;
    const sender = getConnection().prepare(`
      SELECT COALESCE(hub.hub_user_id, CAST(users.id AS TEXT)) AS userId,
             CASE WHEN hub.hub_user_id IS NULL THEN users.username ELSE hub.display_username END AS username
      FROM users LEFT JOIN hub_user_mappings hub ON hub.user_id = users.id
      WHERE users.id = ? AND users.is_active = 1
    `).get(userId) as MessageSender | undefined;
    return sender?.username ? sender : undefined;
  },

  record(message: NormalizedMessage): void {
    if (message.kind !== 'text' || message.role !== 'user' || !message.sender) return;
    const sentAt = Date.parse(message.timestamp);
    if (!Number.isFinite(sentAt)) return;
    getConnection().prepare(`
      INSERT INTO chat_message_senders
        (session_id, message_id, sender_id, sender_username, content_hash, sent_at, transcript_anchor_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (session_id, message_id) DO UPDATE
      SET transcript_anchor_id = COALESCE(chat_message_senders.transcript_anchor_id, excluded.transcript_anchor_id)
    `).run(message.sessionId, message.id, message.sender.userId, message.sender.username,
      contentHash(message), sentAt, message.transcriptAnchorId ?? null);
  },

  copyAnchoredSenders(sourceSessionId: string, forkSessionId: string): void {
    // A fork can reuse native anchors. Unanchored messages must not be matched
    // to a different transcript by text and time alone.
    getConnection().prepare(`
      INSERT INTO chat_message_senders
        (session_id, message_id, sender_id, sender_username, content_hash, sent_at, transcript_anchor_id)
      SELECT ?, message_id, sender_id, sender_username, content_hash, sent_at, transcript_anchor_id
      FROM chat_message_senders WHERE session_id = ? AND transcript_anchor_id IS NOT NULL
    `).run(forkSessionId, sourceSessionId);
  },

  annotateHistory(sessionId: string, messages: NormalizedMessage[]): NormalizedMessage[] {
    if (!messages.some((message) => message.kind === 'text' && message.role === 'user')) return messages;
    const rows = getConnection().prepare(`
      SELECT sender_id AS userId, sender_username AS username, content_hash AS contentHash,
             sent_at AS sentAt, transcript_anchor_id AS anchor
      FROM chat_message_senders WHERE session_id = ?
    `).all(sessionId) as SenderRow[];
    if (!rows.length) return messages;
    const byContent = new Map<string, SenderRow[]>();
    for (const row of rows) {
      const candidates = byContent.get(row.contentHash) ?? [];
      candidates.push(row);
      byContent.set(row.contentHash, candidates);
    }
    return messages.map((message) => {
      if (message.kind !== 'text' || message.role !== 'user' || message.sender) return message;
      const rowsWithContent = byContent.get(contentHash(message)) ?? [];
      const time = Date.parse(message.timestamp);
      const candidates = rowsWithContent.filter((row) => {
        // Follow-up/Steer inputs can share a native turn but deliberately lack
        // an edit anchor. Use time+content only when either side lacks one;
        // an explicit anchor mismatch must never inherit another author.
        if (row.anchor && message.transcriptAnchorId) return row.anchor === message.transcriptAnchorId;
        return Math.abs(row.sentAt - time) <= HISTORY_MATCH_WINDOW_MS;
      });
      const first = candidates[0];
      if (!first || candidates.some((row) => row.userId !== first.userId)) return message;
      return { ...message, sender: { userId: first.userId, username: first.username } };
    });
  },
};
