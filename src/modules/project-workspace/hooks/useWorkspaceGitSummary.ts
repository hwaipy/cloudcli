import { useEffect, useState } from 'react';

import { startVisiblePolling } from '@/shared/utils';
import { api } from '@/shared/api';
import type { GitRemoteStatus, GitStatusResponse, WorkspaceGitSummary } from '@/shared/types';

/** WorkspaceHeader reads compact repository metadata without loading diffs or commit history. */
export function useWorkspaceGitSummary(projectId: string, enabled: boolean, _activeTab: string): WorkspaceGitSummary | null {
  // Key results by project so switching projects never displays another folder's counts.
  const [result, setResult] = useState<{ projectId: string; summary: WorkspaceGitSummary } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let pending = false;
    let controller: AbortController | null = null;
    const refresh = async () => {
      if (pending || document.visibilityState === 'hidden') return;
      pending = true;
      controller = new AbortController();
      // Strict containers may need credential/SSH preparation before the first Git read.
      // Keep that bounded wait separate from the optional upstream metadata request.
      let timeout = setTimeout(() => controller?.abort(), 60000);
      try {
        const response = await api.git.status(projectId, { signal: controller.signal });
        if (!response.ok) return;
        const status = await response.json() as GitStatusResponse;
        if (disposed || controller.signal.aborted) return;
        if (status.notGitRepository) {
          setResult(previous => previous?.projectId === projectId && !previous.summary.isRepository ? previous : { projectId, summary: { isRepository: false, changedFiles: 0, ahead: 0 } });
          return;
        }
        if (status.error) return;
        const changedFiles = new Set([...(status.modified ?? []), ...(status.added ?? []), ...(status.deleted ?? []), ...(status.untracked ?? []), ...(status.staged ?? [])]).size;
        // Publish local changes even if upstream metadata is unavailable.
        setResult(previous => ({ projectId, summary: { isRepository: true, changedFiles, ahead: previous?.projectId === projectId ? previous.summary.ahead : 0 } }));
        clearTimeout(timeout);
        timeout = setTimeout(() => controller?.abort(), 10000);
        const remoteResponse = await api.git.remoteStatus(projectId, { signal: controller.signal });
        if (!remoteResponse.ok) return;
        const remote = await remoteResponse.json() as GitRemoteStatus;
        if (!disposed && !controller.signal.aborted && !remote.error) {
          setResult({ projectId, summary: { isRepository: true, changedFiles, ahead: Math.max(0, remote.ahead ?? 0), unpublished: remote.hasUpstream === false && status.hasCommits === true } });
        }
      } catch { /* Transient network failures must not erase a known repository state. */ }
      finally { clearTimeout(timeout); pending = false; }
    };
    const stop = startVisiblePolling(refresh, 30000);
    return () => { disposed = true; controller?.abort(); stop(); };
  }, [projectId, enabled]);
  return enabled && result?.projectId === projectId ? result.summary : null;
}
