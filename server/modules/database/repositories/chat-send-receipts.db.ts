import { getConnection } from '@/modules/database/connection.js';

/** Retains accepted request IDs across restarts without expiry: a durable offline outbox may retry an old, unconfirmed submission. */
export const chatSendReceiptsDb = {
  hasAccepted(userId: number, sessionId: string, clientMessageId: string): boolean {
    const row = getConnection()
      .prepare(`
        SELECT 1 FROM chat_send_receipts
        WHERE user_id = ? AND session_id = ? AND client_message_id = ?
      `)
      .get(userId, sessionId, clientMessageId);
    return row !== undefined;
  },

  /** Removes only a known-unaccepted attempt marker; accepted message receipts must never be cleared for retry. */
  clearAttempt(userId: number, sessionId: string, clientMessageId: string): void {
    if (!clientMessageId.startsWith('steer-pending:')) throw new Error('Only pending Steer attempt markers can be cleared');
    getConnection().prepare('DELETE FROM chat_send_receipts WHERE user_id=? AND session_id=? AND client_message_id=?').run(userId, sessionId, clientMessageId);
  },

  recordAccepted(userId: number, sessionId: string, clientMessageId: string): void {
    const db = getConnection();
    db
      .prepare(`
        INSERT INTO chat_send_receipts (user_id, session_id, client_message_id)
        VALUES (?, ?, ?)
        ON CONFLICT (user_id, session_id, client_message_id) DO NOTHING
      `)
      .run(userId, sessionId, clientMessageId);
  },
};
