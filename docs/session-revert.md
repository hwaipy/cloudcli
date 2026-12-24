# Session Revert

Completed Codex answers preceding another turn offer **Revert** beside Fork and in their context menu. Confirmation retains the selected turn including its answer, removes later turns from the native conversation, and leaves all project files unchanged. The newest turn has no Revert action. Claude and other providers do not expose this Codex-only action.

The backend uses `thread/revert` with `beforeTurnId` naming the first turn to remove. This is a native history replacement, not a fork or a file restore. Codex supports persistent paginated threads only; legacy history returns `REVERT_LEGACY_HISTORY_UNSUPPORTED` without a fallback. Earlier physical rollout files can remain in native storage: this feature is not secure erasure of transcript bytes.

A synchronous per-session history gate excludes concurrent run admission and reverts. Active turns, background work and active Goals must finish or pause first. Existing runtime connections execute the operation through their current native writer; idle sessions use a short-lived App Server. The returned continuation path replaces the app's transcript path without changing its app or native thread ID.

Successful operations invalidate server history and completed replay buffers, notify authorized connected clients, and clear their memory/IndexedDB transcript copies before fetching retained history. Offline clients reconcile against the authoritative history when they reconnect. Queue drafts and scheduled messages are not deleted by Revert.

Deploy frontend and backend artifacts. No Hub change or database migration is required. Backends require a manual restart; deploying artifacts does not restart them.
