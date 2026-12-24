import { useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type { ServerEvent, SessionListState } from '@/shared/types';

/** ChatInterface uses authoritative filing metadata and live moves to gate conversation controls. */
export function useSessionConversationState(
  sessionId: string | null,
  projectId: string | null,
  subscribe: (listener: (event: ServerEvent) => void) => () => void,
) {
  // Scope the result so switching sessions cannot expose the preceding session's writable controls.
  const [snapshot, setSnapshot] = useState<{ sessionId: string; state: SessionListState | 'error' } | null>(null);
  // A filing event invalidates metadata responses that began before that event.
  const revision = useRef(0);
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    const load = () => {
      const requestRevision = ++revision.current;
      void api.sessionDetails(sessionId).then(async response => {
        if (!response.ok) throw new Error('Session metadata unavailable');
        const payload = await response.json();
        if (cancelled || revision.current !== requestRevision) return;
        const details = payload.data;
        if (!details || details.sessionId !== sessionId) throw new Error('Session metadata identity mismatch');
        setSnapshot({ sessionId, state: details.isArchived || details.project?.isArchived ? 'archived' : details.isStashed || details.project?.isStashed ? 'stashed' : 'project' });
      }).catch(() => {
        if (!cancelled && revision.current === requestRevision) setSnapshot({ sessionId, state: 'error' });
      });
    };
    load();
    const unsubscribe = subscribe(event => {
      if (event.kind === 'websocket_reconnected') { load(); return; }
      if ((event.kind === 'session_list_state_changed' && event.sessionId === sessionId)
        || (event.kind === 'project_list_state_changed' && event.projectId === projectId)) {
        if (event.state !== 'project' && event.state !== 'stashed' && event.state !== 'archived') return;
        revision.current++;
        setSnapshot({ sessionId, state: event.state });
      }
    });
    return () => { cancelled = true; unsubscribe(); };
  }, [sessionId, projectId, subscribe]);
  const state = !sessionId ? 'project' : snapshot?.sessionId === sessionId ? snapshot.state : 'loading';
  return { state, readOnly: state === 'archived' || state === 'loading' || state === 'error' };
}
