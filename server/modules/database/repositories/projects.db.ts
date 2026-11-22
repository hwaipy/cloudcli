import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { getConnection } from '@/modules/database/connection.js';
import type { CreateProjectPathResult, ProjectRepositoryRow, SessionListState } from '@/shared/types.js';
import { normalizeProjectPath } from '@/shared/utils.js';

function normalizeProjectDisplayName(projectPath: string, customProjectName: string | null): string {
    const trimmedCustomName = typeof customProjectName === 'string' ? customProjectName.trim() : '';
    if (trimmedCustomName.length > 0) {
        return trimmedCustomName;
    }

    const directoryName = path.basename(projectPath);
    return directoryName || projectPath;
}

function resolveProjectOwner(db: ReturnType<typeof getConnection>, ownerUserId?: number): number | null {
    if (ownerUserId !== undefined) return ownerUserId;
    const firstUser = db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get() as { id: number } | undefined;
    return firstUser?.id ?? null;
}

export const projectsDb = {
    createProjectPath(projectPath: string, customProjectName: string | null = null, ownerUserId?: number, strictFileIsolation = false): CreateProjectPathResult {
        const db = getConnection();
        const normalizedProjectPath = normalizeProjectPath(projectPath);
        const normalizedProjectName = normalizeProjectDisplayName(normalizedProjectPath, customProjectName);
        const attemptedId = randomUUID();
        const ownerId = resolveProjectOwner(db, ownerUserId);
        const row = db.prepare(`
        INSERT INTO projects (project_id, project_path, custom_project_name, owner_user_id, isArchived, isStashed, strict_file_isolation)
            VALUES (?, ?, ?, ?, 0, 0, ?)
            ON CONFLICT(project_path) DO UPDATE SET
            isArchived = 0
            WHERE projects.isArchived = 1 AND projects.owner_user_id IS excluded.owner_user_id AND projects.strict_file_isolation = excluded.strict_file_isolation
            RETURNING project_id, project_path, owner_user_id, custom_project_name, isStarred, isArchived, isStashed, strict_file_isolation
        `).get(attemptedId, normalizedProjectPath, normalizedProjectName, ownerId, strictFileIsolation ? 1 : 0) as ProjectRepositoryRow | undefined;

        if (row) {
            return {
                outcome: row.project_id === attemptedId ? 'created' : 'reactivated_archived',
                project: row,
            };
        }

        const existingProject = projectsDb.getProjectPath(normalizedProjectPath);
        return {
            outcome: 'active_conflict',
            project: existingProject,
        };
    },

    getProjectPath(projectPath: string): ProjectRepositoryRow | null {
        const db = getConnection();
        const normalizedProjectPath = normalizeProjectPath(projectPath);
        const row = db.prepare(`
            SELECT project_id, project_path, owner_user_id, custom_project_name, isStarred, isArchived, isStashed, strict_file_isolation
            FROM projects
            WHERE project_path = ?
        `).get(normalizedProjectPath) as ProjectRepositoryRow | undefined;

        return row ?? null;
    },

    getProjectById(projectId: string, ownerUserId?: number): ProjectRepositoryRow | null {
        const db = getConnection();
        const row = db.prepare(`
            SELECT project_id, project_path, owner_user_id, custom_project_name, isStarred, isArchived, isStashed, strict_file_isolation
            FROM projects
            WHERE project_id = ? AND (? IS NULL OR owner_user_id = ?)
        `).get(projectId, ownerUserId ?? null, ownerUserId ?? null) as ProjectRepositoryRow | undefined;

        return row ?? null;
    },

    /**
     * Resolve the absolute project directory from a database project_id.
     *
     * This is the canonical lookup used after the projectName → projectId migration:
     * API routes receive the DB-assigned `projectId` and must resolve the real folder
     * path through this helper before touching the filesystem. Returns `null` when the
     * project row does not exist so callers can respond with a 404.
     */
    getProjectPathById(projectId: string): string | null {
        const db = getConnection();
        const row = db.prepare(`
            SELECT project_path
            FROM projects
            WHERE project_id = ?
        `).get(projectId) as Pick<ProjectRepositoryRow, 'project_path'> | undefined;

        return row?.project_path ?? null;
    },

    getProjectPaths(ownerUserId?: number): ProjectRepositoryRow[] {
        const db = getConnection();
        return db.prepare(`
            SELECT project_id, project_path, owner_user_id, custom_project_name, isStarred, isArchived, isStashed, strict_file_isolation
            FROM projects
            WHERE isArchived = 0 AND isStashed = 0 AND (? IS NULL OR owner_user_id = ?)
        `).all(ownerUserId ?? null, ownerUserId ?? null) as ProjectRepositoryRow[];
    },

    /**
     * Archived rows are queried separately so archive-focused UIs can present
     * hidden workspaces without reintroducing them into the active sidebar list.
     */
    getArchivedProjectPaths(ownerUserId?: number, state: SessionListState = 'archived'): ProjectRepositoryRow[] {
        const db = getConnection();
        return db.prepare(`
            SELECT project_id, project_path, owner_user_id, custom_project_name, isStarred, isArchived, isStashed, strict_file_isolation
            FROM projects
            WHERE isArchived = ? AND isStashed = ? AND (? IS NULL OR owner_user_id = ?)
        `).all(state === 'archived' ? 1 : 0, state === 'stashed' ? 1 : 0, ownerUserId ?? null, ownerUserId ?? null) as ProjectRepositoryRow[];
    },

    getCustomProjectName(projectPath: string): string | null {
        const db = getConnection();
        const normalizedProjectPath = normalizeProjectPath(projectPath);
        const row = db.prepare(`
            SELECT custom_project_name
            FROM projects
            WHERE project_path = ?
        `).get(normalizedProjectPath) as Pick<ProjectRepositoryRow, 'custom_project_name'> | undefined;

        return row?.custom_project_name ?? null;
    },

    updateCustomProjectName(projectPath: string, customProjectName: string | null): void {
        const db = getConnection();
        const normalizedProjectPath = normalizeProjectPath(projectPath);
        db.prepare(`
            INSERT INTO projects (project_id, project_path, custom_project_name, owner_user_id)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(project_path) DO UPDATE SET custom_project_name = excluded.custom_project_name
        `).run(randomUUID(), normalizedProjectPath, customProjectName, resolveProjectOwner(db));
    },

    updateCustomProjectNameById(projectId: string, customProjectName: string | null): void {
        const db = getConnection();
        db.prepare(`
            UPDATE projects
            SET custom_project_name = ?
            WHERE project_id = ?
        `).run(customProjectName, projectId);
    },

    updateProjectIsStarred(projectPath: string, isStarred: boolean): void {
        const db = getConnection();
        const normalizedProjectPath = normalizeProjectPath(projectPath);
        db.prepare(`
            UPDATE projects
            SET isStarred = ?
            WHERE project_path = ?
        `).run(isStarred ? 1 : 0, normalizedProjectPath);
    },

    updateProjectIsStarredById(projectId: string, isStarred: boolean): void {
        const db = getConnection();
        db.prepare(`
            UPDATE projects
            SET isStarred = ?
            WHERE project_id = ?
        `).run(isStarred ? 1 : 0, projectId);
    },

    updateProjectIsArchived(projectPath: string, isArchived: boolean): void {
        const db = getConnection();
        const normalizedProjectPath = normalizeProjectPath(projectPath);
        db.prepare(`
            UPDATE projects
            SET isArchived = ?, isStashed = 0
            WHERE project_path = ?
        `).run(isArchived ? 1 : 0, normalizedProjectPath);
    },

    updateProjectIsArchivedById(projectId: string, isArchived: boolean): void {
        const db = getConnection();
        db.prepare(`
            UPDATE projects
            SET isArchived = ?, isStashed = 0
            WHERE project_id = ?
        `).run(isArchived ? 1 : 0, projectId);
    },

    /** Projects service atomically moves the folder and every persisted session, not a loaded page. */
    updateProjectListState(projectId: string, state: SessionListState): void {
        const db = getConnection();
        db.transaction(() => {
            const row = projectsDb.getProjectById(projectId);
            if (!row) throw new Error('Project not found');
            const archived = state === 'archived' ? 1 : 0;
            const stashed = state === 'stashed' ? 1 : 0;
            db.prepare('UPDATE projects SET isArchived=?, isStashed=? WHERE project_id=?').run(archived, stashed, projectId);
            db.prepare('UPDATE sessions SET isArchived=?, isStashed=?, sidebar_state_explicit=1 WHERE project_path=?').run(archived, stashed, row.project_path);
        })();
    },

    deleteProjectPath(projectPath: string): void {
        const db = getConnection();
        const normalizedProjectPath = normalizeProjectPath(projectPath);
        db.prepare(`
            DELETE FROM projects
            WHERE project_path = ?
        `).run(normalizedProjectPath);
    },

    deleteProjectById(projectId: string): void {
        const db = getConnection();
        db.prepare(`
            DELETE FROM projects
            WHERE project_id = ?
        `).run(projectId);
    },
};
