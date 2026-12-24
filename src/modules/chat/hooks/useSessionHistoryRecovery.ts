import { useEffect, useRef } from 'react';

const RETRY_DELAYS = [1500, 3000, 6000, 15000, 30000];
const PERMANENT_ERRORS = new Set(['CODEX_HISTORY_SOURCE_UNAVAILABLE', 'SESSION_NOT_FOUND', 'AUTH_TOKEN_INVALID', 'HUB_AUTH_REQUIRED', 'FORBIDDEN']);

/** ChatInterface retries transient history failures without sending chat input or hiding cached text. */
export function useSessionHistoryRecovery({ sessionId, active, status, errorCode, retry }: {
  sessionId: string | null;
  active: boolean;
  status: string;
  errorCode?: string;
  retry: () => Promise<boolean>;
}) {
  // Carry the retry budget through loading/error transitions, scoped to this conversation.
  const budget = useRef({ sessionId, attempt: 0 });
  useEffect(() => {
    if (budget.current.sessionId !== sessionId) budget.current = { sessionId, attempt: 0 };
    if (!active || !sessionId || status !== 'error' || PERMANENT_ERRORS.has(errorCode ?? '')) return;
    const current = budget.current;
    let disposed = false;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (immediate = false) => {
      clearTimeout(timer);
      if (disposed || running || current.attempt >= RETRY_DELAYS.length
        || document.visibilityState === 'hidden' || navigator.onLine === false) return;
      timer = setTimeout(async () => {
        if (disposed || document.visibilityState === 'hidden' || navigator.onLine === false) return;
        running = true; current.attempt++;
        let succeeded = false;
        try { succeeded = await retry(); } catch { /* Treat network exceptions as a failed read, never resend input. */ }
        running = false;
        if (succeeded) current.attempt = 0;
        else if (!disposed) schedule();
      }, immediate ? 0 : RETRY_DELAYS[current.attempt]);
    };
    const resume = () => {
      if (document.visibilityState === 'hidden' || navigator.onLine === false) return;
      current.attempt = 0; schedule(true);
    };
    schedule();
    window.addEventListener('online', resume);
    window.addEventListener('focus', resume);
    window.addEventListener('cloudcli:resume', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      disposed = true; clearTimeout(timer);
      window.removeEventListener('online', resume);
      window.removeEventListener('focus', resume);
      window.removeEventListener('cloudcli:resume', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [sessionId, active, status, errorCode, retry]);
}
