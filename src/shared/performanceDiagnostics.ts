import type { WebPerformanceSnapshot } from '@/shared/types';

type Sample = { at: number; duration: number; type: string };
/** Main-thread health only: browser APIs cannot measure whole-process CPU or GPU usage. No message text, URLs or credentials are collected. */
export function startPerformanceDiagnostics() {
  const samples: Sample[] = [];
  const observers: PerformanceObserver[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  let longTaskMs = 0;
  let longTaskCount = 0;
  let visibleMs = 0;
  let last = performance.now();
  const record = (type: string, duration: number) => {
    samples.push({ at: Math.round(performance.now()), type, duration: Math.round(duration) });
    if (samples.length > 120) samples.shift();
  };
  const start = () => {
    if (timer) return;
    for (const type of ['longtask', 'event']) {
      if (typeof PerformanceObserver === 'undefined' || !PerformanceObserver.supportedEntryTypes?.includes(type)) continue;
      const observer = new PerformanceObserver(list => {
        if (document.visibilityState === 'hidden') return;
        for (const entry of list.getEntries()) {
          if (type === 'longtask') { longTaskMs += entry.duration; longTaskCount++; }
          if (entry.duration >= 50) record(type, entry.duration);
        }
      });
      observer.observe({ type });
      observers.push(observer);
    }
    last = performance.now();
    timer = setInterval(() => {
      const now = performance.now();
      if (document.visibilityState !== 'hidden') {
        visibleMs += now - last;
        const lag = now - last - 2000;
        if (lag > 100) record('event-loop-lag', lag);
      }
      last = now;
    }, 2000);
  };
  const stop = () => { if (timer) clearInterval(timer); timer = undefined; observers.splice(0).forEach(o => o.disconnect()); };
  const snapshot = (): WebPerformanceSnapshot => {
    const memory = (performance as Performance & { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
    return { longTaskCount, longTaskMs: Math.round(longTaskMs), visibleMs: Math.round(visibleMs), longTaskBusyPercent: visibleMs ? Math.round(10000 * longTaskMs / visibleMs) / 100 : 0,
      heapMiB: memory ? Math.round(memory.usedJSHeapSize / 1048576) : null,
      samples: samples.slice(), supported: typeof PerformanceObserver === 'undefined' ? [] : PerformanceObserver.supportedEntryTypes ?? [] };
  };
  const reset = () => { samples.length = 0; longTaskMs = 0; longTaskCount = 0; visibleMs = 0; last = performance.now(); };
  start();
  return { start, stop, reset, snapshot };
}
