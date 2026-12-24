import { useEffect, useState } from 'react';
import { Download, Play, RefreshCw, Save } from 'lucide-react';

import { api, readApiErrorMessage } from '@/shared/api';
import { formatDateTime24, formatDuration, startVisiblePolling } from '@/shared/utils';
import type { HubBackupSettings, HubBackupStatus } from '@/shared/types';

const formatTime = (value?: string) => value ? formatDateTime24(value, undefined, 'zh-CN') : '尚未完成';
const formatSize = (value = 0) => `${(value / 1024 ** 2).toFixed(1)}MiB`;
/** Settings hosts this administrator-only page for Hub-wide policy, collection and confirmed cloud status. */
export default function BackupsSettingsTab() {
  // Durable status is refreshed only while this settings page is visible.
  const [status, setStatus] = useState<HubBackupStatus | null>(null);
  // Local form edits remain independent of polling snapshots until explicitly saved.
  const [draft, setDraft] = useState<HubBackupSettings | null>(null);
  // One action at a time prevents conflicting policy writes; failures stay visible.
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  // Sample the clock with each status response so staleness is stable during a render.
  const [observedAt, setObservedAt] = useState(0);
  const refresh = async () => {
    const response = await api.hub.backups();
    if (!response.ok) throw new Error(await readApiErrorMessage(response) ?? '备份请求失败');
    const data = await response.json() as HubBackupStatus; setStatus(data); setObservedAt(Date.now()); setDraft(previous => previous ?? data.settings);
  };
  useEffect(() => { let disposed = false; const stop = startVisiblePolling(async () => {
    try { const response = await api.hub.backups(); if (!response.ok) throw new Error(await readApiErrorMessage(response) ?? '备份请求失败'); const data = await response.json() as HubBackupStatus; if (!disposed) { setStatus(data); setObservedAt(Date.now()); setDraft(previous => previous ?? data.settings); } }
    catch (e) { if (!disposed) setError((e as Error).message); }
  }, 5000); return () => { disposed = true; stop(); }; }, []);
  const action = async (operation: () => Promise<void>) => { setBusy(true); setError(''); setNotice(''); try { await operation(); await refresh(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } };
  if (!status || !draft) return <div role="status">{error || '正在读取备份设置…'}</div>;
  const field = (label: string, key: 'intervalMinutes' | 'uploadMiBps' | 'stagingGiB', min: number, max: number, step = 1) => <label className="flex items-center justify-between gap-4">{label}<input type="number" min={min} max={max} step={step} value={draft[key]} disabled={busy || status.running} onChange={e => setDraft({ ...draft, [key]: Number(e.target.value) })} className="w-28 rounded border border-border bg-background px-3 py-2"/></label>;
  const progress=status.state.progress;
  const percent=progress?.totalBytes!==undefined&&progress.totalBytes>0&&progress.processedBytes!==undefined
    ? Math.min(100,Math.max(0,100*progress.processedBytes/progress.totalBytes)):undefined;
  const stale=progress ? observedAt-Date.parse(progress.updatedAt)>10000 : false;
  const transferStale=progress?.transferUpdatedAt ? observedAt-Date.parse(progress.transferUpdatedAt)>10000 : true;
  return <div className="space-y-6">
    <header><h2 className="text-xl font-semibold">会话备份</h2><p className="mt-2 text-sm text-muted-foreground">仅备份 Hub 本地已持久化的对话镜像、引用数据块和必要配置，加密并限速上传至 Google Drive。备份不连接后端，也不会等待后端上线；未同步的内容会记录在快照说明中。</p></header>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {notice && <p role="status" className="text-sm text-primary">{notice}</p>}
    <section className="space-y-4 rounded-xl border border-border p-4">
      <label className="flex items-center justify-between">定期备份<input type="checkbox" checked={draft.enabled} disabled={busy} onChange={e => setDraft({ ...draft, enabled: e.target.checked })}/></label>
      <p className="text-xs text-muted-foreground">关闭后不再启动新任务；已经开始的备份会继续完成。</p>
      {field('周期（分钟）', 'intervalMinutes', 5, 1440)}
      {field('Hub → Drive 总限速（MiB/s）', 'uploadMiBps', 0.125, 100, 0.125)}
      {field('Hub 暂存上限（GiB）', 'stagingGiB', 2, 1024)}
      <label className="block space-y-2"><span>云端备份位置</span><input value={draft.remote} disabled={busy || status.running} onChange={e => setDraft({ ...draft, remote: e.target.value })} className="w-full rounded border border-border bg-background px-3 py-2"/><span className="block text-xs text-muted-foreground">例如 gdrive:CloudCLI Backups。Drive 凭据只保存在 Hub 的 rclone 配置中。</span></label>
      <div className="flex flex-wrap gap-3">
        <button disabled={busy} onClick={() => void action(async () => { const response = await api.hub.saveBackups(draft); if (!response.ok) throw new Error(await readApiErrorMessage(response) ?? '备份请求失败'); setNotice('备份策略已保存'); })} className="flex items-center gap-2 rounded border px-3 py-2 disabled:opacity-50"><Save size={16}/>保存设置</button>
        <button disabled={busy || status.running} onClick={() => void action(async () => { const response = await api.hub.runBackup(); if (!response.ok) throw new Error(await readApiErrorMessage(response) ?? '备份请求失败'); setNotice('已请求备份，等待后台进度'); })} className="flex items-center gap-2 rounded border px-3 py-2 disabled:opacity-50"><Play size={16}/>立即备份</button>
        <button disabled={busy} onClick={() => void action(refresh)} className="flex items-center gap-2 rounded border px-3 py-2"><RefreshCw size={16}/>刷新状态</button>
      </div>
    </section>
    <section className="space-y-2 text-sm">
      <h3 className="font-medium">后台状态</h3>
      <p role="status">{status.running ? status.state.phase === 'uploading' ? '正在上传至 Drive' : '正在生成 Hub 本地快照' : status.state.phase === 'error' ? '备份未完成' : '等待下一次备份'}</p>
      {status.running && status.state.phase==='uploading' && <div className="space-y-2 rounded border border-border p-3">
        {!progress ? <p>本次任务尚未提供实时进度（旧版进程不支持采集）；不会将本地快照大小当作已上传量。</p> : <>
          <p>{progress.committing ? '正在完成传输并提交云端快照' : percent===undefined ? '正在扫描并准备备份' : `备份处理进度：${percent.toFixed(1)}%`}</p>
          {percent!==undefined && <progress aria-label="备份处理进度" max={100} value={percent} className="h-2 w-full accent-primary" />}
          {progress.processedBytes!==undefined && <p>已处理 {formatSize(progress.processedBytes)} / {progress.totalBytes===undefined?'扫描中':formatSize(progress.totalBytes)}</p>}
          {progress.transferBytes!==undefined && <p>本轮云端传输：{formatSize(progress.transferBytes)} · {transferStale||progress.transferBytesPerSecond===undefined?'速度暂不可知':`${formatSize(progress.transferBytesPerSecond)}/s`}</p>}
          {progress.transferBytes!==undefined && <p className="text-xs text-muted-foreground">最近观察到传输：{progress.lastTransferAt?formatTime(progress.lastTransferAt):'尚未观察到'}{progress.lastTransferAt && observedAt-Date.parse(progress.lastTransferAt)>15000?' · 暂未观察到新传输（可能正在扫描、去重、提交或等待网络）':''}</p>}
          {progress.secondsRemaining!==undefined && progress.secondsRemaining>0 && !stale && <p>预计剩余：{formatDuration(progress.secondsRemaining*1000)}</p>}
          <p className="text-xs text-muted-foreground">进度更新：{formatTime(progress.updatedAt)}{stale?' · 暂未收到新进度，可能正在等待网络或提交':''}</p>
          <p className="text-xs text-muted-foreground">百分比表示文件内容处理进度；云端传输含数据与索引的读写，重试可能重复计数。去重和压缩后，传输量不等于快照大小；成功提交快照后才算完成。</p>
        </>}
        <p className="text-xs text-muted-foreground">中断后重试会复用已上传且已建索引的数据块，保留本地待上传快照；首次备份重试仍可能重新扫描文件。</p>
      </div>}
      <p>最近云端成功：{formatTime(status.state.lastCloudSuccess)}</p><p>本地快照数据量：{formatSize(status.state.transferredBytes)}</p>
      {status.state.pending && <p>Hub 有待上传快照，云端成功前优先重试同一份快照。</p>}
      {status.state.error && <p role="alert" className="break-words text-destructive">{status.state.error}</p>}
      {status.state.snapshot && <div className="space-y-2 rounded border border-border p-3">
        <p>Hub 快照时间：{formatTime(status.state.snapshot.capturedAt)}</p>
        <p>快照游标：{status.state.snapshot.cursor} · 云端已备份游标：{status.state.cloudCursor ?? '尚未完成'}</p>
        <p>{status.state.snapshot.objects} 个数据块</p>
        {status.state.snapshot.publishers.map(p => <p key={p.backend}>{p.backend}：镜像回填 {p.completed}/{p.total} · 状态报告 {formatTime(new Date(p.seen).toISOString())}</p>)}
        {status.state.snapshot.warnings.map(message => <p key={message} className="text-amber-600">{message}</p>)}
        <p className="text-xs text-muted-foreground">以上是 Hub 已知的同步覆盖情况，不代表备份时向后端做了完整性检查。</p>
      </div>}

    </section>
    <section className="space-y-3 rounded-xl border border-border p-4 text-sm">
      <h3 className="font-medium">接入与恢复</h3>
      <p>Hub 工具：restic {status.tools.restic ? '已安装' : '未安装'} · rclone {status.tools.rclone ? '已安装' : '未安装'}</p>
      <p>Drive 授权：{status.tools.remotes.includes(draft.remote.split(':')[0] + ':') ? '对应 remote 已配置' : '尚未配置。需要在 Hub 执行 rclone config，完成一次 Google Drive 浏览器授权。'}</p>
      <p>备份为加密仓库，不能在 Drive 直接阅读。请另存恢复密钥；丢失密钥将无法恢复。当前保留所有云端快照，不自动清理历史备份。</p>
      <button disabled={!status.recoveryKeyAvailable || busy} onClick={() => void action(async () => { const response = await api.hub.backupRecoveryKey(); if (!response.ok) throw new Error(await readApiErrorMessage(response) ?? '备份请求失败'); const url = URL.createObjectURL(await response.blob()); const a = document.createElement('a'); a.href = url; a.download = 'cloudcli-backup-recovery-key.txt'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); })} className="flex items-center gap-2 rounded border px-3 py-2 disabled:opacity-50"><Download size={16}/>下载恢复密钥</button>
    </section>
  </div>;
}
