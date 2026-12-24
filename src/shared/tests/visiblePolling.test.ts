import { afterEach, expect, test, vi } from 'vitest';

import { startVisiblePolling } from '@/shared/utils';
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
test('slow requests never overlap, even with focus and visibility events', async () => {
  vi.useFakeTimers();let finish!: () => void;
  const refresh = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const stop = startVisiblePolling(refresh, 1000);
  window.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(10000);
  expect(refresh).toHaveBeenCalledTimes(1);
  finish();await vi.advanceTimersByTimeAsync(1000);
  expect(refresh).toHaveBeenCalledTimes(2);
  stop();finish();await vi.advanceTimersByTimeAsync(10000);
  expect(refresh).toHaveBeenCalledTimes(2);
});
test('hidden tabs stop work and resume once when foregrounded', async () => {
  vi.useFakeTimers();let hidden = true;
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => hidden ? 'hidden' : 'visible');
  const refresh = vi.fn(async () => {});
  const stop = startVisiblePolling(refresh, 1000);
  await vi.advanceTimersByTimeAsync(5000);expect(refresh).not.toHaveBeenCalled();
  hidden=false;document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(0);expect(refresh).toHaveBeenCalledTimes(1);
  stop();
});
