import os from 'node:os';

const finite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const mib = value => finite(value) === null ? null : value / 1024;

/** Main process owns the sampling interval; renderer reads never reset Electron's CPU counters. No paths, titles or command lines are collected. */
export function createProcessMonitor({ readMetrics, now = Date.now, logicalCores = os.availableParallelism?.() ?? os.cpus().length, intervalMs = 2000, historyLimit = 300 }) {
  let previous = new Map();
  let current = null;
  const history = [];
  let timer;
  const sample = () => {
    const at = now();
    const rows = readMetrics();
    const next = new Map();
    const processes = rows.map(row => {
      const id = `${row.pid}:${row.creationTime}`;
      const old = previous.get(id);
      const cumulative = finite(row.cpu?.cumulativeCPUUsage);
      const seconds = old ? (at - old.at) / 1000 : 0;
      let cpuPercent = null;
      if (old && seconds > 0) {
        cpuPercent = cumulative !== null && old.cumulative !== null
          ? Math.max(0, 100 * (cumulative - old.cumulative) / seconds)
          : finite(row.cpu?.percentCPUUsage);
      }
      next.set(id, { at, cumulative });
      return { id, pid: row.pid, type: row.type, name: row.name || row.serviceName || row.type,
        cpuPercent, residentMiB: mib(row.memory?.workingSetSize), peakResidentMiB: mib(row.memory?.peakWorkingSetSize), privateMiB: mib(row.memory?.privateBytes) };
    });
    previous = next;
    const sum = key => processes.reduce((value, row) => value + (row[key] ?? 0), 0);
    const summary = { at, cpuPercent: processes.some(row => row.cpuPercent !== null) ? sum('cpuPercent') : null,
      residentMiB: processes.some(row => row.residentMiB !== null) ? sum('residentMiB') : null,
      processCount: processes.length, memoryProcessCount: processes.filter(row => row.residentMiB !== null).length };
    current = { ...summary, processes };
    history.push(summary);
    if (history.length > historyLimit) history.splice(0, history.length - historyLimit);
    return current;
  };
  const safeSample = () => { try { sample(); } catch { /* A transient OS failure retains the last sample with its original timestamp. */ } };
  return {
    start() { if (timer) return; safeSample(); timer = setInterval(safeSample, intervalMs); timer.unref?.(); },
    stop() { clearInterval(timer); timer = undefined; previous = new Map(); },
    snapshot() { return { intervalMs, logicalCores, current, history: history.slice(), memoryAccounting: 'resident-sum-includes-shared' }; },
    sample,
  };
}
