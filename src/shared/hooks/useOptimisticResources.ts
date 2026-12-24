import { useSyncExternalStore } from 'react';

import type { Project, ProjectSession, SessionListState } from '@/shared/types';

type Change = { project?: Project; session?: ProjectSession; title?: string; state?: SessionListState; hidden?: boolean };
type Entry = Change & { token: object };
let scopeEpoch = 0;
let snapshot: ReadonlyMap<string, Entry> = new Map();
const listeners = new Set<() => void>();
const queues = new Map<string, Promise<unknown>>();
const publish = (next: Map<string, Entry>) => { snapshot = next; listeners.forEach(listener => listener()); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** Auth clears transient projections and queued writes before another account can observe them. */
export function resetOptimisticResources() {
  scopeEpoch++;
  queues.clear();
  publish(new Map());
}

/** Workspace/sidebar share pending resource changes without waiting for HTTP or losing newer edits to stale completions. */
export function useOptimisticResources() { return useSyncExternalStore(subscribe, () => snapshot, () => snapshot); }

/** Serializes writes to one resource; paints immediately and removes only its own overlay after reconciliation or failure. */
export async function mutateOptimistically(kind: 'project' | 'session', id: string, change: Change, write: () => Promise<unknown>, reconcile: () => Promise<unknown> | unknown = () => {}) {
  const epoch = scopeEpoch;
  const key = `${kind}:${id}`;
  const token = {};
  publish(new Map(snapshot).set(key, { ...snapshot.get(key), ...change, token }));
  const previous = queues.get(key) ?? Promise.resolve();
  const task = previous.catch(() => {}).then(() => {
    if (epoch !== scopeEpoch) throw new Error('Account changed; queued operation cancelled.');
    return write();
  });
  queues.set(key, task);
  try { await task; if (epoch === scopeEpoch) await reconcile(); }
  finally {
    if (queues.get(key) === task) queues.delete(key);
    if (snapshot.get(key)?.token === token) { const next = new Map(snapshot); next.delete(key); publish(next); }
  }
}

/** Projects shown by workspace and sidebar retain identities except for the exact resources being changed. */
export function projectOptimisticResources(projects: Project[], changes: ReadonlyMap<string, Entry>, state: SessionListState = 'project'): Project[] {
  if (!changes.size) return projects;
  const available = [...projects];
  for (const entry of changes.values()) if (entry.state === state && entry.project && !entry.session && !available.some(p => p.projectId === entry.project!.projectId)) available.push(entry.project);
  return available.flatMap(project => {
    const change = changes.get(`project:${project.projectId}`);
    if (change?.hidden || (change?.state && change.state !== state)) return [];
    let next = change?.title || change?.state ? { ...project, ...(change.title ? { displayName: change.title } : {}), ...(change.state ? { isArchived: change.state === 'archived' } : {}) } : project;
    if (project.sessions) {
      const candidates = [...project.sessions];
      for (const entry of changes.values()) if (entry.state === state && entry.session && entry.project?.projectId === project.projectId && !candidates.some(s => s.id === entry.session!.id)) candidates.push(entry.session);
      const sessions = candidates.flatMap(session => {
        const update = changes.get(`session:${session.id}`);
        if (update?.hidden || (update?.state && update.state !== state)) return [];
        return [update?.title ? { ...session, summary: update.title } : session];
      });
      if (sessions.some((session, index) => session !== project.sessions?.[index]) || sessions.length !== project.sessions.length) {
        const removed = project.sessions.length - sessions.length;
        next = { ...next, sessions, ...(project.sessionMeta ? { sessionMeta: { ...project.sessionMeta, total: Math.max(0, (project.sessionMeta.total ?? project.sessions.length) - removed) } } : {}) };
      }
    }
    return [next];
  });
}
