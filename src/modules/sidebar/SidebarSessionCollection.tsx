import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import SidebarProjectList from '@/modules/sidebar/SidebarProjectList';
import { getAllSessions, sortProjects } from '@/modules/sidebar/utils/sidebarProjectFormatting';
import { readProjectSortOrder } from '@/modules/sidebar/utils/sidebarStoredPreferences';
import type { ArchivedProjectListItem, ArchivedSessionListItem, Project, SessionWithProvider, SidebarProjectListProps } from '@/shared/types';
/** SidebarContent reuses the normal project tree for Stashed and Archived sessions. */
export function SidebarSessionCollection({ sessions, archivedProjects = [], projectListProps, onOpen, loading, query }: {
    sessions: ArchivedSessionListItem[];
    archivedProjects?: ArchivedProjectListItem[];
    projectListProps: SidebarProjectListProps;
    onOpen: (session: ArchivedSessionListItem) => void;
    loading: boolean;
    query: string;
}) {
    const { t } = useTranslation('sidebar');
    const { projects, records } = useMemo(() => {
        const groups = new Map<string, Project>();
        const records = new Map<string, ArchivedSessionListItem>();
        for (const project of archivedProjects) {
            groups.set(project.projectId, { ...project, sessions: [] });
            for (const session of getAllSessions(project))
                records.set(session.id, { sessionId: session.id, provider: session.__provider ?? session.provider ?? 'claude', projectId: project.projectId, projectPath: project.fullPath, projectDisplayName: project.displayName, sessionTitle: session.summary ?? session.title ?? session.id, lastActivity: session.lastActivity ?? null, createdAt: null, updatedAt: null, isProjectArchived: Boolean(project.isArchived) });
        }
        for (const session of sessions)
            records.set(session.sessionId, session);
        const filter = query.trim().toLocaleLowerCase();
        for (const record of records.values()) {
            const id = record.projectId ?? record.projectPath ?? `orphan:${record.sessionId}`;
            const source = projectListProps.projects.find(project => project.projectId === record.projectId);
            const project = groups.get(id) ?? { ...source, __hubBackendId: record.__hubBackendId ?? source?.__hubBackendId, __hubBackendName: record.__hubBackendName ?? source?.__hubBackendName, __hubBackendColor: record.__hubBackendColor ?? source?.__hubBackendColor, projectId: id, displayName: record.projectDisplayName, path: record.projectPath ?? '', fullPath: record.projectPath ?? '', isStarred: source?.isStarred ?? false, sessions: [] };
            if (filter && !`${record.sessionTitle} ${record.projectDisplayName}`.toLocaleLowerCase().includes(filter))
                continue;
            project.sessions!.push({ id: record.sessionId, summary: record.sessionTitle, provider: record.provider, __provider: record.provider, __projectId: record.projectId ?? undefined, lastActivity: record.lastActivity ?? undefined });
            groups.set(id, project);
        }
        for (const project of groups.values())
            project.sessionMeta = { total: project.sessions?.length ?? 0, hasMore: false };
        return { projects: sortProjects([...groups.values()].filter(project => !filter || project.sessions?.length || project.displayName.toLocaleLowerCase().includes(filter)), readProjectSortOrder(), projectListProps.filteredProjects?.map(project => project.projectId)), records };
    }, [sessions, archivedProjects, projectListProps.projects, projectListProps.filteredProjects, query]);
    const initialized = useMemo(() => new Set(projects.map(project => project.projectId)), [projects]);
    if (loading && !projects.length)
        return <div role="status" className="p-4 text-sm text-muted-foreground">{t('archived.loadingTitle', 'Loading…')}</div>;
    if (!projects.length)
        return <div className="p-6 text-center text-sm text-muted-foreground">{t('collections.empty', '暂无会话')}</div>;
    return <SidebarProjectList {...projectListProps} projects={projects} filteredProjects={projects} initialSessionsLoaded={initialized} getProjectSessions={project => getAllSessions(project).map(session => ({ ...session, __provider: session.__provider ?? session.provider ?? 'claude' } as SessionWithProvider))} onSessionSelect={session => { const record = records.get(session.id); if (record)
        onOpen(record); }}/>;
}
