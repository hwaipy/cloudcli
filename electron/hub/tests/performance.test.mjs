import test from 'node:test';
import assert from 'node:assert/strict';
import { createProcessMonitor } from '../performance.mjs';

const row = (pid, creationTime, cumulative, memory = 1024) => ({ pid, creationTime, type: 'Tab', cpu: { cumulativeCPUUsage: cumulative, percentCPUUsage: 999 }, memory: { workingSetSize: memory, peakWorkingSetSize: memory * 2 } });
test('CPU uses controlled cumulative deltas, memory units are MiB, and reads cannot reset sampling', () => {
  let now = 1000, rows = [row(1, 1, 10)];
  const monitor = createProcessMonitor({ readMetrics: () => rows, now: () => now, logicalCores: 8 });
  monitor.sample();assert.equal(monitor.snapshot().current.cpuPercent, null);
  now += 2000;rows = [row(1, 1, 13), row(2, 2, 1)];monitor.sample();
  const result = monitor.snapshot();assert.equal(result.current.cpuPercent, 150);
  assert.equal(result.current.residentMiB, 2);assert.equal(result.current.processes[1].cpuPercent, null);
  assert.equal(result.current.processes[0].privateMiB, null);
  assert.equal(monitor.snapshot().history.length, 2);
});
test('PID reuse, missing counters and exited processes do not fabricate CPU or memory', () => {
  let now = 1000, rows = [row(1, 1, 10)];
  const monitor = createProcessMonitor({ readMetrics: () => rows, now: () => now, historyLimit: 3 });
  monitor.sample();now += 2000;rows = [row(1, 2, 1)];monitor.sample();
  assert.equal(monitor.snapshot().current.cpuPercent, null);
  now += 2000;rows = [{ pid: 3, creationTime: 3, type: 'Utility', cpu: {}, memory: {} }];monitor.sample();
  assert.equal(monitor.snapshot().current.residentMiB, null);
  assert.equal(monitor.snapshot().current.processes.length, 1);
  now += 2000;rows = [];monitor.sample();assert.equal(monitor.snapshot().history.length, 3);
});
test('older Electron CPU counters are a fallback after the first sample', () => {
  let now = 1000;
  const monitor = createProcessMonitor({ readMetrics: () => [{ pid: 1, creationTime: 1, type: 'Browser', cpu: { percentCPUUsage: 23 } }], now: () => now });
  monitor.sample();now += 2000;monitor.sample();assert.equal(monitor.snapshot().current.cpuPercent, 23);
});
