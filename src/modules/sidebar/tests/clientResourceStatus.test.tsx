import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { ClientResourceStatus } from '@/modules/sidebar/ClientResourceStatus';

afterEach(() => { cleanup(); Reflect.deleteProperty(window, 'cloudcliDesktopPerformance'); Reflect.deleteProperty(window, 'cloudcliPerformance'); });
it('shows desktop aggregate process metrics with explicit CPU accounting', async () => {
  Object.assign(window, { cloudcliDesktopPerformance: { snapshot: vi.fn(async () => ({ current: { at: Date.now(), cpuPercent: 121.6, residentMiB: 840.6 } })) } });
  render(<ClientResourceStatus />);
  await screen.findByText('121.6%');
  expect(screen.getByText('840.6MiB')).toBeTruthy();
  expect(screen.getByLabelText(/CPU 100% 为一个逻辑核心/)).toBeTruthy();
});
it('never labels browser JS heap or main-thread busy time as process usage', async () => {
  Object.assign(window, { cloudcliPerformance: { snapshot: () => ({ heapMiB: 42, longTaskBusyPercent: 90 }) } });
  render(<ClientResourceStatus />);
  await screen.findByText('42.0MiB');
  expect(screen.getByLabelText('CPU 占用').textContent).toBe('—');
});
it('clears stale and failed native samples instead of presenting old values as live', async () => {
  const snapshot = vi.fn(async () => ({ current: { at: Date.now() - 10000, cpuPercent: 90, residentMiB: 500 } }));
  Object.assign(window, { cloudcliDesktopPerformance: { snapshot } });
  render(<ClientResourceStatus />);
  await waitFor(() => expect(snapshot).toHaveBeenCalled());
  expect(screen.getByLabelText('CPU 占用').textContent).toBe('—');
  expect(screen.getByLabelText('内存占用').textContent).toBe('—');
});
