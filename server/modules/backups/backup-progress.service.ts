import type { BackupState } from '@/shared/index.js';

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
/** Worker parses only aggregate restic/rclone counters; paths, tokens and full command output never enter the public status. */
export function applyBackupProgressLine(state: BackupState, line: string, now = new Date().toISOString()): boolean {
  let message: Record<string, unknown>;
  try { const start=line.indexOf('{'); if(start<0)return false; message=JSON.parse(line.slice(start)); } catch { return false; }
  if (!message || typeof message!=='object') return false;
  if(message.message_type==='status'||message.message_type==='summary') {
    const summary=message.message_type==='summary';
    const progress={...state.progress,updatedAt:now};
    const processed=summary?message.total_bytes_processed:message.bytes_done;
    if(finite(processed))progress.processedBytes=processed;
    if(finite(message.total_bytes))progress.totalBytes=message.total_bytes;
    if(finite(message.files_done))progress.filesDone=message.files_done;
    if(finite(message.total_files))progress.totalFiles=message.total_files;
    progress.secondsRemaining=finite(message.seconds_remaining)?message.seconds_remaining:undefined;
    progress.committing=summary||Boolean(progress.totalBytes&&progress.processedBytes!>=progress.totalBytes);
    state.progress=progress;return true;
  }
  // Rclone counts data transferred in either direction. Never call this an upload-only percentage.
  const stats=message.stats as Record<string,unknown>|undefined;
  if(stats&&typeof stats==='object'&&finite(stats.bytes)) {
    const previous=state.progress;
    state.progress={...previous,updatedAt:now,transferUpdatedAt:now,transferBytes:stats.bytes,
      transferBytesPerSecond:finite(stats.speed)?stats.speed:undefined,
      lastTransferAt:stats.bytes>(previous?.transferBytes??0)?now:previous?.lastTransferAt};
    return true;
  }
  return false;
}
