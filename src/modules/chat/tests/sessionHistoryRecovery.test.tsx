import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { useSessionHistoryRecovery } from '@/modules/chat/hooks/useSessionHistoryRecovery';

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function setup(retry = vi.fn(async () => false)) {
  const view = renderHook(({ sessionId, active, errorCode }) => useSessionHistoryRecovery({
    sessionId, active, errorCode, status: 'error', retry,
  }), { initialProps: { sessionId: 'one', active: true, errorCode: undefined as string | undefined } });
  return { ...view, retry };
}

test('transient failures retry with a bounded backoff and a foreground event starts a new recovery episode', async () => {
  const view = setup();
  await act(async () => { await vi.advanceTimersByTimeAsync(1499); });
  expect(view.retry).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
  expect(view.retry).toHaveBeenCalledTimes(5);
  await act(async () => { await vi.advanceTimersByTimeAsync(120000); });
  expect(view.retry).toHaveBeenCalledTimes(5);
  await act(async () => { window.dispatchEvent(new Event('focus')); await vi.advanceTimersByTimeAsync(1); });
  expect(view.retry).toHaveBeenCalledTimes(6);
});

test('success stops retrying and session changes cancel the previous recovery timer', async () => {
  const view = setup(vi.fn(async () => true));
  await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
  expect(view.retry).toHaveBeenCalledTimes(1);
  view.rerender({ sessionId: 'two', active: true, errorCode: undefined });
  view.rerender({ sessionId: 'three', active: true, errorCode: undefined });
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(view.retry).toHaveBeenCalledTimes(2);
});

test('inactive and offline views do not issue retries; coming online recovers without resending chat', async () => {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const view = setup();
  await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
  expect(view.retry).not.toHaveBeenCalled();
  online.mockReturnValue(true);
  await act(async () => { window.dispatchEvent(new Event('online')); await vi.advanceTimersByTimeAsync(1); });
  expect(view.retry).toHaveBeenCalledTimes(1);
  view.rerender({ sessionId: 'one', active: false, errorCode: undefined });
  await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
  expect(view.retry).toHaveBeenCalledTimes(1);
});

test('deterministic missing-history failures require explicit retry rather than polling forever', async () => {
  const view = setup();
  view.rerender({ sessionId: 'one', active: true, errorCode: 'CODEX_HISTORY_SOURCE_UNAVAILABLE' });
  await act(async () => { window.dispatchEvent(new Event('online')); await vi.advanceTimersByTimeAsync(120000); });
  expect(view.retry).not.toHaveBeenCalled();
});
