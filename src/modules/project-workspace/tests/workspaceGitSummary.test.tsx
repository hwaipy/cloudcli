import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { useWorkspaceGitSummary } from '@/modules/project-workspace/hooks/useWorkspaceGitSummary';

const mocks = vi.hoisted(() => ({ status: vi.fn(), remote: vi.fn() }));
vi.mock('@/shared/api', () => ({ api: { git: { status: mocks.status, remoteStatus: mocks.remote } } }));
afterEach(() => { vi.clearAllMocks(); vi.useRealTimers(); });
const response = (data: unknown) => ({ ok: true, json: async () => data });

test('non-git projects hide the tab without requesting remote state', async () => {
  mocks.status.mockResolvedValue(response({ notGitRepository: true }));
  const { result } = renderHook(() => useWorkspaceGitSummary('plain', true, 'chat'));
  await waitFor(() => expect(result.current?.isRepository).toBe(false));
  expect(mocks.remote).not.toHaveBeenCalled();
});

test('counts unique changed files and locally known unpushed commits', async () => {
  mocks.status.mockResolvedValue(response({ modified: ['a'], staged: ['a', 'b'], untracked: ['c'] }));
  mocks.remote.mockResolvedValue(response({ ahead: 2, hasUpstream: true }));
  const { result } = renderHook(() => useWorkspaceGitSummary('repo', true, 'chat'));
  await waitFor(() => expect(result.current).toEqual({ isRepository: true, changedFiles: 3, ahead: 2, unpublished: false }));
});

test('does not misreport an unpublished branch as fully pushed', async () => {
  mocks.status.mockResolvedValue(response({ hasCommits: true }));
  mocks.remote.mockResolvedValue(response({ hasUpstream: false }));
  const { result } = renderHook(() => useWorkspaceGitSummary('repo', true, 'chat'));
  await waitFor(() => expect(result.current?.unpublished).toBe(true));
});

test('switching projects clears old counts immediately and ignores late requests', async () => {
  let complete: ((value: unknown) => void) | undefined;
  mocks.status.mockImplementation((id: string) => id === 'first' ? new Promise(resolve => { complete = resolve; }) : Promise.resolve(response({ notGitRepository: true })));
  const { result, rerender } = renderHook(({ id }) => useWorkspaceGitSummary(id, true, 'chat'), { initialProps: { id: 'first' } });
  rerender({ id: 'second' });
  expect(result.current).toBe(null);
  await waitFor(() => expect(result.current?.isRepository).toBe(false));
  await act(async () => complete?.(response({ modified: ['old-file'] })));
  expect(result.current?.isRepository).toBe(false);
  expect(mocks.remote).not.toHaveBeenCalled();
});

test('disabled workspace does not query host git', () => {
  const { result } = renderHook(() => useWorkspaceGitSummary('isolated', false, 'chat'));
  expect(result.current).toBe(null);
  expect(mocks.status).not.toHaveBeenCalled();
});


test('waits for slow isolated repository preparation and publishes Git before remote metadata', async () => {
  vi.useFakeTimers();
  let signal: AbortSignal | undefined;
  mocks.status.mockImplementation((_id: string, options: { signal: AbortSignal }) => {
    signal = options.signal;
    return new Promise(resolve => setTimeout(() => resolve(response({ modified: ['file'] })), 34000));
  });
  mocks.remote.mockImplementation(() => new Promise(() => {}));
  const { result, unmount } = renderHook(() => useWorkspaceGitSummary('slow-isolated', true, 'chat'));
  await act(async () => { await vi.advanceTimersByTimeAsync(34000); });
  expect(signal?.aborted).toBe(false);
  expect(result.current).toEqual({ isRepository: true, changedFiles: 1, ahead: 0 });
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(signal?.aborted).toBe(true);
  expect(result.current?.isRepository).toBe(true);
  unmount();
});
