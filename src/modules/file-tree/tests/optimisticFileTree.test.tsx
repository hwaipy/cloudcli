import { act, renderHook } from '@testing-library/react';
import { expect, test } from 'vitest';

import { useOptimisticFileTree } from '@/modules/file-tree/hooks/useOptimisticFileTree';
import type { FileTreeNode } from '@/shared/types';
const source: FileTreeNode[] = [{ name: 'folder', type: 'directory', path: '/p/folder', children: [{ name: 'a', type: 'file', path: '/p/folder/a' }] }];
test('directory rename rebases descendants immediately and failure rolls back without crossing projects', async () => {
  let reject!: (error: Error) => void;
  const response = new Promise<void>((_resolve, fail) => { reject = fail; });
  const { result, rerender } = renderHook(({ id }) => useOptimisticFileTree(source, id), { initialProps: { id: 'p' } });
  let pending!: Promise<void>;
  act(() => { pending = result.current.run({ projectId: 'p', path: '/p/folder', node: { ...source[0], name: 'renamed', path: '/p/renamed' } }, () => response, () => {}); });
  expect(result.current.files[0].children?.[0].path).toBe('/p/renamed/a');
  rerender({ id: 'other' });expect(result.current.files).toBe(source);
  rerender({ id: 'p' });
  await act(async () => { reject(new Error('denied')); await expect(pending).rejects.toThrow('denied'); });
  expect(result.current.files).toBe(source);
});
test('delete stays projected until authoritative reconciliation completes', async () => {
  let confirm!: () => void;
  const reconciliation = new Promise<void>(resolve => { confirm = resolve; });
  const { result } = renderHook(() => useOptimisticFileTree(source, 'p'));
  let pending!: Promise<void>;
  act(() => { pending = result.current.run({ projectId: 'p', path: '/p/folder/a' }, async () => {}, () => reconciliation); });
  expect(result.current.files[0].children).toHaveLength(0);
  await act(async () => { await Promise.resolve(); });
  expect(result.current.files[0].children).toHaveLength(0);
  await act(async () => { confirm(); await pending; });
  expect(result.current.files).toBe(source);
});
