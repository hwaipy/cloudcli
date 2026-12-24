# Hub-only session backups

Backends continuously replicate their data into Hub. The scheduled backup job
never requests backend snapshots, uses backend registration keys, contacts backend
URLs, or waits for a backend to be online. It backs up only the locally durable
Hub message archive and sanitized Hub configuration.

## Snapshot and consistency

1. Use SQLite's online backup API to freeze `message-archive/messages.sqlite`,
   including committed WAL data, into a separate staging tree.
2. Read the maximum change cursor and all object references from the **frozen**
   database, not from the database that is still receiving messages.
3. Copy those immutable content-addressed objects, checking lengths and SHA-256.
   Uncommitted/unreferenced objects are excluded. Missing/corrupt referenced
   objects fail the backup; there is no fallback to a backend.
4. Save `snapshot.json` with the cursor, capture time, object counts, publisher
   reports and known missing-attachment warnings, plus sanitized Hub metadata.
5. Upload the stable tree through restic+rclone. Only successful cloud completion
   advances `lastCloudSuccess` and `cloudCursor`.

New commits during backup belong to the next snapshot. Backend backfill/attachment
coverage is reported as Hub knew it at this cursor; it is not an online audit of
backend disks. Incomplete upstream synchronization does not prevent protecting
what Hub already has, and never becomes a claim that all source data was received.
No live SQLite file is copied without its WAL by a plain filesystem copy.

## Policy and operation

Settings → 备份 (Hub administrators): 15-minute default interval, 1MiB/s total
cloud upload cap, 20GiB local staging cap. The obsolete backend collection speed
setting is ignored on read and removed on save. Only upload speed remains in UI.
Changing policy during a run is blocked except disabling future scheduled runs;
the in-flight run finishes normally.

The worker runs separately from Hub, with low scheduling priority and a 384MiB
Node heap. Production Linux uses a separate user systemd unit. It requests a
512MiB MemoryMax; enforcement depends on controller delegation. restic/rclone
are limited to two Go runtime CPUs. Upload concurrency is one. `--limit-upload`
limits data throughput; small protocol/TLS overhead is not an interface-level cap.

Failed uploads preserve the same staged Hub cursor for retry before creating a
new snapshot. Old backend-format pending staging is **not** uploaded as a Hub
snapshot; those local files and historical cloud restore points are left intact.
Staging full/low disk stops the job rather than deleting original archive data.
All cloud restore points are currently retained; no automatic destructive prune.

A modern restic and rclone must be installed on Hub. Its service account owns the
Google Drive remote (default `gdrive:CloudCLI Backups`). Google credentials remain
on Hub. Save settings and separately download the generated recovery password.
Encryption-password loss makes the repository unrecoverable. Independent provider,
SSH and Google login configurations/passwords are not included; conversation
content itself is preserved in full, including anything users put into messages.

No backend restart is required for this backup implementation. Google Drive
consent and a renewable remote credential are still necessary for cloud upload.
The existence of an rclone remote is readiness, not proof of a successful backup.

## Restore

With the saved recovery key and an authorized rclone remote:

```
export RESTIC_PASSWORD_FILE=/secure/path/cloudcli-backup-recovery-key.txt
restic -r 'rclone:gdrive:CloudCLI Backups/repository' snapshots
restic -r 'rclone:gdrive:CloudCLI Backups/repository' check
restic -r 'rclone:gdrive:CloudCLI Backups/repository' restore SNAPSHOT_ID --target /safe/new/restore-directory
```

Find `staged-hub/` inside the restored absolute source path. It contains
`snapshot.json`, `hub-metadata.json`, `message-archive/messages.sqlite`, and
`message-archive/objects/`. Verify the frozen cursor, referenced object hashes,
and a sample of readable histories/tools/attachments in isolation before replacing
a running Hub archive. Restore permissions/ownership and keep account mappings
consistent. Reconfigure independent credentials separately.

Older snapshots with `staged/<backend>/` retain the old backend-export layout;
they remain recoverable, but are not the input to new Hub-only backups.

## Live progress and interrupted runs

New workers publish sanitized aggregate restic JSON status and rclone transfer
statistics every two seconds. The UI distinguishes logical file processing from
cloud traffic (which includes reads, writes and retries). Scanning can revise the
total, and 100% processed is not success until restic exits successfully after
committing its snapshot. Last-observed-transfer time makes a quiet connection
visible without declaring every pause a network failure. Workers started before
this feature keep running; the UI explicitly reports their missing telemetry.

Failed uploads keep the same frozen staged-hub tree. A retry reuses restic's
already uploaded and indexed blocks. This is block-level continuation, not a
byte-range promise for an unfinished cloud object: recent unindexed data can be
resent and an initial backup may rescan files. Disabled scheduling still means
manual retry is required after a worker exits with an error.
