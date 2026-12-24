import { useEffect, useState } from 'react';
import { Cpu, MemoryStick } from 'lucide-react';

import type { DesktopPerformanceBridge, WebPerformanceMonitor } from '@/shared/types';
import { startVisiblePolling } from '@/shared/utils';

/** SidebarContent shows device-local resource use below the session list without rerendering the list. */
export function ClientResourceStatus() {
  // Only the compact latest measurement is retained; native sampling already runs in the desktop shell.
  const [sample, setSample] = useState<{ cpu: number | null; memory: number | null; native: boolean } | null>(null);
  useEffect(() => {
    let disposed = false;
    const stop = startVisiblePolling(async () => {
      const capabilities = window as Window & { cloudcliDesktopPerformance?: DesktopPerformanceBridge; cloudcliPerformance?: WebPerformanceMonitor };
      const native = capabilities.cloudcliDesktopPerformance;
      try {
        if (native) {
          const snapshot = await native.snapshot();
          const current = snapshot.current;
          const fresh = current && Date.now() - current.at <= 6000;
          if (!disposed) setSample({ native: true, cpu: fresh ? current.cpuPercent : null, memory: fresh ? current.residentMiB : null });
        } else {
          const memory = capabilities.cloudcliPerformance?.snapshot().heapMiB ?? null;
          if (!disposed) setSample({ native: false, cpu: null, memory });
        }
      } catch { if (!disposed) setSample({ native: Boolean(native), cpu: null, memory: null }); }
    }, 2000);
    return () => { disposed = true; stop(); };
  }, []);
  const format = (value: number | null | undefined, unit: string) => value == null ? '—' : `${value.toFixed(1)}${unit}`;
  const explanation = sample?.native
    ? '本机 CloudCLI 全部客户端进程；CPU 100% 为一个逻辑核心。内存为驻留内存合计，含共享页，不含远端 Hub 和后端。每 2 秒刷新。'
    : '浏览器无法提供进程 CPU 和完整内存占用；支持时仅显示当前网页 JavaScript 堆内存。— 表示不可用，不表示零。';
  return <div className="contents" title={explanation} aria-label={explanation}>
    <span className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap" aria-label="CPU 占用"><Cpu className="h-3 w-3" />{format(sample?.cpu, '%')}</span>
    <span className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap" aria-label={sample?.native ? '内存占用' : 'JavaScript 堆内存'}><MemoryStick className="h-3 w-3" />{format(sample?.memory, 'MiB')}</span>
  </div>;
}
