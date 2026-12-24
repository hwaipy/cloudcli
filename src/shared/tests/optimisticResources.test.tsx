import { act, renderHook } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { mutateOptimistically, projectOptimisticResources, resetOptimisticResources, useOptimisticResources } from '@/shared/hooks/useOptimisticResources';
import type { Project } from '@/shared/types';

const fixture = [{ projectId: 'p', displayName: 'Original', sessions: [{ id: 's', summary: 'Original session' }], sessionMeta: { total: 1, hasMore: false } }] as Project[];
test('slow writes paint immediately; rejected writes restore the original resources', async () => {
  const { result, unmount } = renderHook(useOptimisticResources);
  let reject!: (error: Error) => void;
  const deferred = new Promise<void>((_resolve, fail) => { reject = fail; });
  let pending!: Promise<unknown>;
  act(() => { pending = mutateOptimistically('session', 's', { hidden: true }, () => deferred); });
  expect(projectOptimisticResources(fixture, result.current)[0].sessions).toHaveLength(0);
  await act(async () => { await Promise.resolve(); reject(new Error('offline')); await expect(pending).rejects.toThrow('offline'); });
  expect(projectOptimisticResources(fixture, result.current)).toBe(fixture);
  unmount();
});
test('same-resource writes are serialized and an older completion cannot erase the latest optimistic title', async () => {
  const { result, unmount } = renderHook(useOptimisticResources);
  let complete!: () => void;
  const deferred = new Promise<void>(resolve => { complete = resolve; });
  const firstWrite = vi.fn(() => deferred);
  const secondWrite = vi.fn(async () => {});
  let first!: Promise<unknown>, second!: Promise<unknown>;
  act(() => {
    first = mutateOptimistically('session', 's', { title: 'First' }, firstWrite);
    second = mutateOptimistically('session', 's', { title: 'Second' }, secondWrite);
  });
  expect(projectOptimisticResources(fixture, result.current)[0].sessions?.[0].summary).toBe('Second');
  await act(async () => { await Promise.resolve(); });
  expect(secondWrite).not.toHaveBeenCalled();
  await act(async () => { complete(); await Promise.all([first, second]); });
  expect(secondWrite).toHaveBeenCalledTimes(1);
  expect(result.current.size).toBe(0);
  unmount();
});
test('a project moves into the destination collection before the server responds', async () => {
  const { result, unmount } = renderHook(useOptimisticResources);
  let finish!: () => void, pending!: Promise<unknown>;
  const deferred = new Promise<void>(resolve => { finish = resolve; });
  act(() => { pending = mutateOptimistically('project', 'p', { state: 'stashed', project: fixture[0] }, () => deferred); });
  expect(projectOptimisticResources(fixture, result.current)).toHaveLength(0);
  expect(projectOptimisticResources([], result.current, 'stashed')).toHaveLength(1);
  await act(async () => { await Promise.resolve(); finish(); await pending; });
  unmount();
});


test('signing out clears projections and cancels queued writes from the previous account', async () => {
  const { result, unmount } = renderHook(useOptimisticResources);
  let finish!: () => void;
  const deferred = new Promise<void>(resolve => { finish = resolve; });
  const nextWrite = vi.fn(async () => {});
  let first!: Promise<unknown>, second!: Promise<unknown>;
  act(() => {
    first = mutateOptimistically('session', 's', { title: 'Private draft' }, () => deferred);
    second = mutateOptimistically('session', 's', { title: 'Queued draft' }, nextWrite);
  });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  act(() => resetOptimisticResources());
  expect(result.current.size).toBe(0);
  await act(async () => { finish(); await first; await expect(second).rejects.toThrow('Account changed'); });
  expect(nextWrite).not.toHaveBeenCalled();
  unmount();
});
