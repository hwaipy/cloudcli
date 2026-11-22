/**
 * User repository.
 *
 * Provides typed CRUD operations for the `users` table.
 * User records back both sign-in and administrator-managed accounts.
 */

import { randomBytes } from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';

type UserRow = {
  id: number;
  username: string;
  password_hash: string;
  created_at: string;
  last_login: string | null;
  is_active: number;
  git_name: string | null;
  git_email: string | null;
  has_completed_onboarding: number;
  avatar: string | null;
};

type UserPublicRow = Pick<UserRow, 'id' | 'username' | 'avatar' | 'created_at' | 'last_login'>;

type UserGitConfig = {
  git_name: string | null;
  git_email: string | null;
};

type CreateUserResult = {
  id: number | bigint;
  username: string;
};

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const userDb = {
  /** Returns true if at least one user exists in the database. */
  hasUsers(): boolean {
    const db = getConnection();
    const row = db.prepare('SELECT COUNT(*) as count FROM users').get() as {
      count: number;
    };
    return row.count > 0;
  },

  /** Inserts a new user and returns the created ID + username. */
  createUser(username: string, passwordHash: string): CreateUserResult {
    const db = getConnection();
    const result = db
      .prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')
      .run(username, passwordHash);
    const userCount = db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number };
    if (userCount.count === 1) {
      db.prepare('UPDATE projects SET owner_user_id = ? WHERE owner_user_id IS NULL').run(result.lastInsertRowid);
      db.prepare('UPDATE sessions SET owner_user_id = ? WHERE owner_user_id IS NULL').run(result.lastInsertRowid);
    }
    return { id: result.lastInsertRowid, username };
  },

  /** Lists public account details for the administrator's user-management page. */
  listUsers(): UserPublicRow[] {
    return getConnection().prepare(
      'SELECT id, username, avatar, created_at, last_login FROM users WHERE is_active = 1 ORDER BY id'
    ).all() as UserPublicRow[];
  },

  /**
   * Looks up an active user by username.
   * Returns the full row (including password hash) for auth verification.
   */
  getUserByUsername(username: string): UserRow | undefined {
    const db = getConnection();
    return db
      .prepare('SELECT * FROM users WHERE username = ? AND is_active = 1')
      .get(username) as UserRow | undefined;
  },

  /** Reads an active account's password hash for authenticated profile updates. */
  getCredentialsById(userId: number): UserRow | undefined {
    return getConnection().prepare('SELECT * FROM users WHERE id = ? AND is_active = 1').get(userId) as UserRow | undefined;
  },

  /** Changes only the supplied account fields, leaving the other credential intact. */
  updateAccount(userId: number, username: string, passwordHash?: string): void {
    const db = getConnection();
    if (passwordHash === undefined) {
      db.prepare('UPDATE users SET username = ? WHERE id = ? AND is_active = 1').run(username, userId);
    } else {
      db.prepare('UPDATE users SET username = ?, password_hash = ? WHERE id = ? AND is_active = 1').run(username, passwordHash, userId);
    }
  },

  /** Persists one user's selected built-in avatar or bounded image data. */
  updateAvatar(userId: number, avatar: string | null): void {
    getConnection().prepare('UPDATE users SET avatar = ? WHERE id = ? AND is_active = 1').run(avatar, userId);
  },

  /** Updates the last_login timestamp. Non-fatal — logs but does not throw. */
  updateLastLogin(userId: number): void {
    try {
      const db = getConnection();
      db.prepare(
        'UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = ?'
      ).run(userId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('Failed to update last login', { error: message });
    }
  },

  /** Returns public user fields by ID (no password hash). */
  getUserById(userId: number): UserPublicRow | undefined {
    const db = getConnection();
    return db
      .prepare(
        'SELECT id, username, avatar, created_at, last_login FROM users WHERE id = ? AND is_active = 1'
      )
      .get(userId) as UserPublicRow | undefined;
  },

  /** Returns the first active user. Used for single-user mode lookups. */
  getFirstUser(): UserPublicRow | undefined {
    const db = getConnection();
    return db
      .prepare(
        'SELECT id, username, avatar, created_at, last_login FROM users WHERE is_active = 1 ORDER BY id LIMIT 1'
      )
      .get() as UserPublicRow | undefined;
  },

  /** Maps a Hub account to a local row so existing per-user project and session ownership remains enforced on this backend. */
  getOrCreateHubUser(hubUserId: string, username: string): UserPublicRow {
    const db = getConnection();
    db.exec(`CREATE TABLE IF NOT EXISTS hub_user_mappings (
      hub_user_id TEXT PRIMARY KEY NOT NULL,
      user_id INTEGER NOT NULL UNIQUE,
      display_username TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`);
    const transaction = db.transaction(() => {
      const mapped = db.prepare(`
        SELECT users.id, users.username, users.avatar, users.created_at, users.last_login
        FROM hub_user_mappings JOIN users ON users.id = hub_user_mappings.user_id
        WHERE hub_user_mappings.hub_user_id = ? AND users.is_active = 1
      `).get(hubUserId) as UserPublicRow | undefined;
      if (mapped) {
        db.prepare('UPDATE hub_user_mappings SET display_username = ? WHERE hub_user_id = ? AND display_username IS NOT ?')
          .run(username, hubUserId, username);
        return mapped;
      }

      const existingByName = db.prepare('SELECT id FROM users WHERE username = ? AND is_active = 1').get(username) as { id: number } | undefined;
      const existingMapping = existingByName
        ? db.prepare('SELECT hub_user_id FROM hub_user_mappings WHERE user_id = ?').get(existingByName.id) as { hub_user_id: string } | undefined
        : undefined;
      if (existingByName && !existingMapping) {
        db.prepare('INSERT INTO hub_user_mappings (hub_user_id, user_id, display_username) VALUES (?, ?, ?)').run(hubUserId, existingByName.id, username);
        return userDb.getUserById(existingByName.id)!;
      }

      const internalUsername = `hub_${hubUserId.slice(0, 20)}`;
      const created = db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')
        .run(internalUsername, `hub-internal:${randomBytes(48).toString('hex')}`);
      const localUserId = Number(created.lastInsertRowid);
      db.prepare('INSERT INTO hub_user_mappings (hub_user_id, user_id, display_username) VALUES (?, ?, ?)').run(hubUserId, localUserId, username);
      const userCount = (db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number }).count;
      if (userCount === 1) {
        db.prepare('UPDATE projects SET owner_user_id = ? WHERE owner_user_id IS NULL').run(localUserId);
        db.prepare('UPDATE sessions SET owner_user_id = ? WHERE owner_user_id IS NULL').run(localUserId);
      }
      return userDb.getUserById(localUserId)!;
    });
    return transaction.immediate() as UserPublicRow;
  },

  /** Stores the user's preferred git name and email. */
  updateGitConfig(
    userId: number,
    gitName: string,
    gitEmail: string
  ): void {
    const db = getConnection();
    db.prepare('UPDATE users SET git_name = ?, git_email = ? WHERE id = ?').run(
      gitName,
      gitEmail,
      userId
    );
  },

  /** Retrieves the user's git identity (name + email). */
  getGitConfig(userId: number): UserGitConfig | undefined {
    const db = getConnection();
    return db
      .prepare('SELECT git_name, git_email FROM users WHERE id = ?')
      .get(userId) as UserGitConfig | undefined;
  },

  /** Marks onboarding as complete for the given user. */
  completeOnboarding(userId: number): void {
    const db = getConnection();
    db.prepare(
      'UPDATE users SET has_completed_onboarding = 1 WHERE id = ?'
    ).run(userId);
  },

  /** Returns true if the user has finished the onboarding flow. */
  hasCompletedOnboarding(userId: number): boolean {
    const db = getConnection();
    const row = db
      .prepare('SELECT has_completed_onboarding FROM users WHERE id = ?')
      .get(userId) as { has_completed_onboarding: number } | undefined;
    return row?.has_completed_onboarding === 1;
  },
};
