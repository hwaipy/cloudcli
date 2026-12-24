import { useEffect, useState } from 'react';
import { Activity, Cpu, MemoryStick, Pause, Play, RotateCcw } from 'lucide-react';

import type { DesktopPerformanceBridge, DesktopPerformancePoint, DesktopPerformanceSnapshot, WebPerformanceMonitor } from '@/shared/types';
import { formatDateTime24, formatDuration, startVisiblePolling } from '@/shared/utils';
import SettingsSection from '@/modules/settings/SettingsSection';

type WebMonitor = WebPerformanceMonitor;
const capabilities = () => window as Window & { cloudcliDesktopPerformance?: DesktopPerformanceBridge; cloudcliPerformance?: WebMonitor };
const number = (value: number | null | undefined, suffix = '') => typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(1)}${suffix}` : '—';

function Trend({ history, field, title, unit }: { history: DesktopPerformancePoint[]; field: 'cpuPercent' | 'residentMiB'; title: string; unit: string }) {
  const values = history.map(point => point[field]);
  const max = Math.max(field === 'cpuPercent' ? 100 : 1, ...values.filter((value): value is number => value !== null));
  const segments: string[] = [];
  let path = '';
  values.forEach((value, index) => {
    if (value === null) { if (path) segments.push(path); path = ''; return; }
    path += `${path ? 'L' : 'M'}${(index * 600 / Math.max(1, values.length - 1)).toFixed(1)},${(84 - value * 80 / max).toFixed(1)} `;
  });
  if (path) segments.push(path);
  return <div className="min-w-0 rounded-xl border border-border p-3">
    <div className="mb-2 flex justify-between text-xs text-muted-foreground"><span>{title} · 最近10分钟</span><span>0–{number(max, unit)}</span></div>
    <svg viewBox="0 0 600 90" role="img" aria-label={`${title}历史曲线`} className="h-24 w-full text-primary" preserveAspectRatio="none">
      <path d="M0 84H600" stroke="currentColor" opacity="0.15" />
      {segments.map((segment, index) => <path key={index} d={segment} fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" />)}
    </svg>
  </div>;
}

/** Settings renders native per-process resource usage beside the existing local renderer-health diagnostics. */
export default function PerformanceSettingsTab() {
  // Snapshots are polled only while this page is visible; the native ring buffer continues independently.
  const [snapshot, setSnapshot] = useState<DesktopPerformanceSnapshot | null>(null);
  const [web, setWeb] = useState<ReturnType<WebMonitor['snapshot']> | null>(null);
  // Pause freezes the displayed measurement so a troublesome sample can be inspected.
  const [paused, setPaused] = useState(false);
  const [sort, setSort] = useState<'cpuPercent' | 'residentMiB'>('cpuPercent');
  const [error, setError] = useState('');
  // The main-process timestamp is checked at read time, without adding a render-loop clock.
  const [stale, setStale] = useState(false);
  useEffect(() => {
    if (paused) return;
    let disposed = false;
    return (() => {
      const stop = startVisiblePolling(async () => {
        try {
          const native = await capabilities().cloudcliDesktopPerformance?.snapshot();
          if (disposed) return;
          if (native) { setSnapshot(native); setStale(Boolean(native.current && Date.now() - native.current.at > 6000)); }
          setWeb(capabilities().cloudcliPerformance?.snapshot() ?? null);
          setError('');
        } catch { if (!disposed) setError('无法读取性能数据，正在自动重试。'); }
      }, 2000);
      return () => { disposed = true; stop(); };
    })();
  }, [paused]);
  const current = snapshot?.current;
  const processes = [...(current?.processes ?? [])].sort((a, b) => (b[sort] ?? -1) - (a[sort] ?? -1) || a.pid - b.pid);
  const typeLabel: Record<string, string> = { Browser: '主进程', Tab: '渲染进程', GPU: 'GPU 进程', Utility: '辅助进程', 'Sandbox helper': '沙箱辅助进程' };
  return <div className="space-y-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div><h2 className="flex items-center gap-2 text-lg font-semibold"><Activity className="h-5 w-5" />性能诊断</h2><p className="mt-1 text-xs text-muted-foreground">仅统计本机 CloudCLI 客户端，不含远端 Hub、Codex 或 Claude 后端。数据留在本机内存中。</p></div>
      <button type="button" onClick={() => setPaused(value => !value)} className="flex items-center gap-2 rounded-lg border px-3 py-2 text-sm">{paused ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}{paused ? '继续刷新' : '暂停刷新'}</button>
    </div>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!capabilities().cloudcliDesktopPerformance && <p className="rounded-lg bg-muted p-3 text-sm">进程级统计需要新版 Electron 客户端。若正在使用旧版，请更新客户端并重启；浏览器只能显示下方网页诊断。</p>}
    {capabilities().cloudcliDesktopPerformance && !current && <p className="text-sm text-muted-foreground">正在等待进程采样…</p>}
    {snapshot && current && <>
      <div className="grid gap-3 sm:grid-cols-3">
        {[{ label: 'CPU · 单核口径', value: number(current.cpuPercent, '%'), Icon: Cpu }, { label: '驻留内存合计 · 含共享页', value: number(current.residentMiB, ' MiB'), Icon: MemoryStick }, { label: '客户端进程数', value: String(current.processCount), Icon: Activity }].map(({ label, value, Icon }) => <div key={label} className="rounded-xl border border-border p-4"><div className="flex items-center gap-2 text-xs text-muted-foreground"><Icon className="h-4 w-4" />{label}</div><div className="mt-2 font-mono text-2xl tabular-nums">{value}</div></div>)}
      </div>
      <p className="text-xs text-muted-foreground">每{formatDuration(snapshot.intervalMs)}采样；100% 代表占满一个逻辑核心，整机有 {snapshot.logicalCores} 个逻辑核心。驻留内存合计可能重复计入共享页，不代表唯一物理内存。{current.memoryProcessCount !== current.processCount && `仅 ${current.memoryProcessCount}/${current.processCount} 个进程提供内存数据。`}{stale && !paused && ' 当前样本已过期，等待新样本。'}</p>
      <div className="grid gap-3 md:grid-cols-2"><Trend history={snapshot.history} field="cpuPercent" title="CPU" unit="%" /><Trend history={snapshot.history} field="residentMiB" title="驻留内存合计" unit=" MiB" /></div>
      <SettingsSection title="进程明细" description="仅列出当前属于 CloudCLI 的进程；CPU 首次采样或系统不支持的数值显示为 —。">
        <label className="mb-3 flex items-center gap-2 text-xs">排序<select aria-label="进程排序" value={sort} onChange={event => setSort(event.target.value as typeof sort)} className="rounded border bg-background p-1"><option value="cpuPercent">CPU</option><option value="residentMiB">内存</option></select></label>
        <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-left text-sm"><thead className="text-xs text-muted-foreground"><tr>{['进程 / PID', 'CPU', '驻留内存', '峰值驻留', '私有内存'].map(label => <th key={label} className="px-2 py-2 font-medium">{label}</th>)}</tr></thead><tbody>{processes.map(process => <tr key={process.id} className="border-t border-border"><td className="px-2 py-2"><div>{typeLabel[process.type] ?? process.type}</div><div className="text-xs text-muted-foreground">{process.name} · PID {process.pid}</div></td><td className="px-2 py-2 font-mono tabular-nums">{number(process.cpuPercent, '%')}</td><td className="px-2 py-2 font-mono tabular-nums">{number(process.residentMiB, ' MiB')}</td><td className="px-2 py-2 font-mono tabular-nums">{number(process.peakResidentMiB, ' MiB')}</td><td className="px-2 py-2 font-mono tabular-nums">{number(process.privateMiB, ' MiB')}</td></tr>)}</tbody></table></div>
        <p className="mt-3 text-xs text-muted-foreground">私有内存并非所有系统都支持；不能用“驻留 − 私有”推算共享内存。采样时间 {formatDateTime24(current.at)}。</p>
      </SettingsSection>
    </>}
    <SettingsSection title="网页主线程" description="这里的长任务占比不是进程 CPU，占用统计与上方独立。">
      <div className="grid gap-2 text-sm sm:grid-cols-3"><span>长任务：{web?.longTaskCount ?? '—'} 次</span><span>累计耗时：{web ? number(web.longTaskMs, ' ms') : '—'}</span><span>JS 堆：{number(web?.heapMiB, ' MiB')}</span></div>
      <button type="button" onClick={() => { capabilities().cloudcliPerformance?.reset(); setWeb(capabilities().cloudcliPerformance?.snapshot() ?? null); }} className="mt-3 flex items-center gap-2 text-xs text-muted-foreground"><RotateCcw className="h-3.5 w-3.5" />重置网页统计</button>
      {Boolean(web?.samples.length) && <div className="mt-3 max-h-40 overflow-y-auto font-mono text-xs text-muted-foreground">{web!.samples.slice(-10).reverse().map((sample, index) => <div key={index} className="py-1">{sample.type} · {sample.duration}ms</div>)}</div>}
    </SettingsSection>
  </div>;
}
