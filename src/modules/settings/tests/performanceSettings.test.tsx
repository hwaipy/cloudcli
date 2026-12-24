import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import PerformanceSettingsTab from '@/modules/settings/tabs/PerformanceSettingsTab';
import type { DesktopPerformanceSnapshot } from '@/shared/types';

afterEach(() => { cleanup(); Reflect.deleteProperty(window, 'cloudcliDesktopPerformance'); Reflect.deleteProperty(window, 'cloudcliPerformance'); });
const sample: DesktopPerformanceSnapshot = { logicalCores: 8, intervalMs: 2000, memoryAccounting: 'resident-sum-includes-shared',
  current: { at: Date.now(), cpuPercent: 150, residentMiB: 321, processCount: 2, memoryProcessCount: 2, processes: [
    { id: '1:1', pid: 1, type: 'Browser', name: 'Browser', cpuPercent: 10, residentMiB: 100, peakResidentMiB: 120, privateMiB: null },
    { id: '2:2', pid: 2, type: 'Tab', name: 'Tab', cpuPercent: 140, residentMiB: 221, peakResidentMiB: 250, privateMiB: null },
  ] }, history: [{ at: Date.now(), cpuPercent: 150, residentMiB: 321, processCount: 2, memoryProcessCount: 2 }] };
test('native totals, per-process rows, memory accounting and trends are visible without DevTools', async () => {
  Object.assign(window, { cloudcliDesktopPerformance: { snapshot: vi.fn(async () => sample) } });
  render(<PerformanceSettingsTab />);
  await screen.findByText('150.0%');
  expect(screen.getByText('渲染进程')).toBeTruthy();expect(screen.getByText(/PID 2/)).toBeTruthy();
  expect(screen.getByText(/不代表唯一物理内存/)).toBeTruthy();
  expect(screen.getAllByRole('img')).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: '暂停刷新' }));
  expect(screen.getByRole('button', { name: '继续刷新' })).toBeTruthy();
});
test('older shells explain missing process capability but retain web diagnostics', async () => {
  const reset = vi.fn();
  Object.assign(window, { cloudcliPerformance: { snapshot: () => ({ longTaskCount: 3, longTaskMs: 120, heapMiB: 20, samples: [] }), reset } });
  render(<PerformanceSettingsTab />);
  await waitFor(() => expect(screen.getByText('长任务：3 次')).toBeTruthy());
  expect(screen.getByText(/需要新版 Electron/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重置网页统计' }));expect(reset).toHaveBeenCalledTimes(1);
});
