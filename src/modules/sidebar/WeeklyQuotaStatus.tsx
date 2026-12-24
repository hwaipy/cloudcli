import { useEffect, useState } from 'react';
import { Gauge } from 'lucide-react';

import { api, readApiJson } from '@/shared/api';
import { getHubBackendId, startVisiblePolling } from '@/shared/utils';

type WeeklyWindow = { usedPercent: number; resetMs: number };

/** MessageSyncStatus shows the selected backend/provider's weekly allowance relative to elapsed time. */
export function WeeklyQuotaStatus({ backendId = getHubBackendId() ?? '', provider = 'codex' }: { backendId?: string; provider?: string }) {
  // Retain only the current ownership boundary's successful weekly window and sampling time.
  const [sample, setSample] = useState<{ owner: string; window: WeeklyWindow | null; now: number } | null>(null);
  const owner = `${backendId}:${provider}`;
  useEffect(() => {
    let disposed = false;
    const stop = startVisiblePolling(async () => {
      let weekly: WeeklyWindow | null = null;
      try {
        if (provider === 'codex') {
          const { data } = await readApiJson<{ data: { buckets: { primary: { usedPercent: number; windowDurationMins: number | null; resetsAt: number | null } | null; secondary: { usedPercent: number; windowDurationMins: number | null; resetsAt: number | null } | null }[] } }>(await api.providers.codexPlanUsage(backendId));
          const windows = data.buckets.flatMap(bucket => [bucket.primary, bucket.secondary]).filter(window => window?.windowDurationMins === 10080 && window.resetsAt != null);
          // Multiple applicable weekly limits constrain the same allowance: show the most restrictive.
          const now = Date.now();
          const candidates = windows.flatMap(window => window && window.resetsAt != null ? [{ usedPercent: window.usedPercent, resetMs: window.resetsAt * 1000 }] : []).filter(window => Number.isFinite(window.usedPercent) && Number.isFinite(window.resetMs) && window.resetMs > now);
          candidates.sort((a, b) => (1 - a.usedPercent / 100) * 168 - (a.resetMs - now) / 3600000 - ((1 - b.usedPercent / 100) * 168 - (b.resetMs - now) / 3600000));
          weekly = candidates[0] ?? null;
        } else if (provider === 'claude') {
          const { data } = await readApiJson<{ data: { windows: { key: string; usedPercent: number; resetsAt: string | null }[] } }>(await api.providers.claudePlanUsage(backendId));
          const window = data.windows.find(window => window.key === 'seven_day');
          if (window?.resetsAt) weekly = { usedPercent: window.usedPercent, resetMs: Date.parse(window.resetsAt) };
        }
      } catch { /* Unavailable quotas must never look like unused allowance. */ }
      if (!disposed) setSample({ owner, window: weekly, now: Date.now() });
    }, 60_000);
    return () => { disposed = true; stop(); };
  }, [backendId, provider, owner]);
  const current = sample?.owner === owner ? sample : null;
  const weekly = current?.window;
  const valid = weekly && Number.isFinite(weekly.usedPercent) && weekly.usedPercent >= 0 && weekly.usedPercent <= 100 && Number.isFinite(weekly.resetMs) && weekly.resetMs > current.now;
  const resetHours = valid ? (weekly.resetMs - current.now) / 3600000 : null;
  const advanceHours = valid && resetHours !== null ? (1 - weekly.usedPercent / 100) * 168 - resetHours : null;
  const hours = advanceHours === null ? null : Math.trunc(advanceHours);
  // Compare the actual durations before truncating the displayed hour count.
  const aheadOfReset = advanceHours !== null && resetHours !== null && advanceHours > resetHours;
  const resetWholeHours = resetHours === null ? null : Math.trunc(resetHours);
  const resetValue = resetWholeHours === null ? '—' : `${Math.floor(resetWholeHours / 24)}d${resetWholeHours % 24}h`;
  const value = hours === null ? '—' : `${hours < 0 ? '' : '+'}${hours}h`;
  const title = `${provider} · 距重置剩余时间 / 相对用量。相对用量：剩余额度折算小时数 − 距离重置的小时数，小数截断。${valid ? `已用 ${weekly.usedPercent}%，重置 ${new Date(weekly.resetMs).toLocaleString('zh-CN', { hour12: false })}。` : '当前周用量不可用。'}`;
  return <span className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap text-muted-foreground" aria-label="套餐用量" title={title}>
    <Gauge className="h-3 w-3 shrink-0" />
    <span className="inline-flex">
      <span aria-label="距重置剩余时间">{resetValue}</span><span aria-hidden="true">/</span>
      <span aria-label="相对用量" className={`${hours !== null && hours < 0 ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground'}${aheadOfReset ? ' underline underline-offset-2' : ''}`}>{value}</span>
    </span>
  </span>;
}
