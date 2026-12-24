# Local session outline cache

The frontend stores first-level history in IndexedDB (`cloudcli-session-outlines`).
Keys include the authenticated account, backend and application session ID.
Browser profiles and Electron installations have separate databases.

When a session is opened with no in-memory history, the local read and server
request start together. A valid local snapshot can be rendered immediately;
the server response remains authoritative. Equal first-level rows retain their
rendered array. Changed history replaces the snapshot while existing realtime
reconciliation protects input that has not yet reached the history file.

The cache contains user/assistant prose, thinking, author metadata, attachment
references and tool-group counts/lazy references. It excludes tool inputs,
tool outputs, approval payloads and inline image bytes. Opening individual tool
details and exporting full transcripts still require the backend.

Snapshots are throttled to at most one write per second per loaded session.
Storage is bounded to 128 sessions and an approximately 128 MiB logical budget,
with a 32 MiB per-session ceiling. Oldest-written entries are evicted first.
Oversized snapshots are skipped. These limits do not restrict server history.

Editing a round invalidates outstanding local reads and old HTTP responses.
HTTP 401/403/404/410 responses discard the affected cached transcript. Transient
network failures retain available cached text and expose the history error.
IndexedDB unavailability, quota failures and incompatible records are cache
misses, never failures of chat itself.

The cache is populated as sessions are used; a first visit still needs the
server. Clearing the application's website data removes local snapshots without
removing server-side conversations.
