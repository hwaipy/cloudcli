# Hub message replication

Registered backends publish messages even when no chat client is connected.
The registration key authenticates uploads, while normal Hub account tokens
and per-session ownership authorize reads. Backend IDs namespace all records.

## Durable data

Hub stores `message-archive/messages.sqlite` and content-addressed objects next
to its auth file, outside deployment releases. WAL commits and object fsyncs
precede acknowledgements. A manifest is published only after every referenced
chunk exists and has the declared size. Replaying an acknowledged revision is
idempotent and cannot move a newer head backwards.

Each source snapshot contains:

- `outline.gz`: all prose and lazy tool/image references;
- `index.gz` and `details.pack`: tool headers, full inputs/results and images;
- `full.gz`: the unfiltered normalized history, including hidden nested rows;
- `native/…`: exact native JSONL prefixes (gzip) or existing JSONL.zst bytes,
  including inherited/subagent sources tracked by the history reader;
- `assets/…`: explicitly referenced uploaded attachment bytes.

Only uploaded attachment files inside the real global asset directory are
read as attachment blobs. Arbitrary project files referenced in prose are
not implicitly uploaded. Missing historical attachments are listed in the
manifest; they are not silently treated as successfully recovered bytes.

Live events have a separate SQLite outbox under the backend's private state
directory. The gateway records pre-projection payloads, including nested rows
that have no standalone UI bubble. The publisher stores full event bytes and
compact client events separately. Stream token deltas are not journalled as
independent history messages: the resulting text/thinking items and native
rollout are preserved. Failed uploads retain their local outbox rows. The first publication freezes
owner attribution and optional merged tool details in the outbox transaction;
retrying a lost ACK never re-reads mutable enrichment and changes its manifest.

## Sync and access

The publisher uses `/hub/message-sync/status`, `/missing`, `/chunk`, `/commit`.
Authentication uses that backend's provisioned key, not a Codex provider key.
Periodic head comparison detects missing/restored Hub data and requests
backfill again. Old, archived and side-chat sessions are included; side chats
remain absent from the normal sidebar.

Clients read `/hub/message-sync/changes?after=<cursor>`. Only prose, thin tool
references and snapshot versions cross the first-level feed. Full tools and
attachments use the existing history/asset APIs, served by Hub without an
online source backend once their corresponding layer has been uploaded.

The cursor currently lives for the authenticated store's lifetime. Restarting
the app safely replays the feed (stable IDs and version guards deduplicate),
rather than assuming an evictable local cache contains everything before a
persisted cursor. It does not redownload tool bodies by default.

Deletion tombstones revoke older layers and attachments; Revert emits an
ordered history-reset marker. Reset generations persist in the backend outbox
and Hub database. A committed reset immediately fences earlier history layers,
events and in-flight snapshot uploads; older retries are acknowledged without
being republished. Client page retries apply a reset once and retain an
incomplete status until its replacement snapshot is cached. An owner change revokes old-owner reads. No
operation starts or replays a model run.

## Deployment and recovery

Deploy Hub, frontend and backend artifacts. Hub/frontend may restart. Backend
restart remains manual; until the new publisher runs, the sidebar reports
`等待后端同步`. Initial backfill can transfer substantial backend-to-Hub data;
client traffic remains tiered. `已同步` must not be interpreted as a verified
complete historical backup when a source reports missing attachments/errors.

Keep the SQLite database, its WAL when applicable, and objects together in any
backup. Use SQLite backup/checkpoint coordination instead of copying only a
live main DB file. Hub persistence is independent of deployment releases; it
is not a substitute for an independently tested backup.

When only part of a live tool batch has reached Hub, the existing backend proxy
may fulfill the request. The archive handler returns the exact buffered POST
bytes so the proxy never pipes an already-consumed request stream.
