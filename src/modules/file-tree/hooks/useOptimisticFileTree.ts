import { useCallback, useMemo, useRef, useState } from 'react';

import type { FileTreeNode } from '@/shared/types';

type Edit = { projectId: string; path: string; node?: FileTreeNode; parent?: string };
function projectTree(files: FileTreeNode[], edit: Edit): FileTreeNode[] {
  let found = false;
  const rewrite = (rows: FileTreeNode[]): FileTreeNode[] => rows.flatMap(row => {
    if (row.path === edit.path) {
      found = true;
      if (!edit.node) return [];
      const rebase = (node: FileTreeNode): FileTreeNode => ({ ...node, path: edit.node!.path + node.path.slice(row.path.length), ...(node.children ? { children: node.children.map(rebase) } : {}) });
      return [{ ...edit.node, ...(row.children ? { children: row.children.map(rebase) } : {}) }];
    }
    if (!row.children) return [row];
    const children = rewrite(row.children);
    return [children.some((child, i) => child !== row.children?.[i]) || children.length !== row.children.length ? { ...row, children } : row];
  });
  const next = rewrite(files);
  if (!found && edit.node && edit.parent !== undefined) {
    const append = (rows: FileTreeNode[]): FileTreeNode[] => rows.map(row => row.path === edit.parent
      ? { ...row, children: [...(row.children ?? []), edit.node!] }
      : row.children ? { ...row, children: append(row.children) } : row);
    return files.some(row => edit.path.startsWith(row.path + '/')) ? append(next) : [...next, edit.node];
  }
  return next;
}
/** FileTree owns pending tree projections; operations use its transaction so slow requests never hold an editor open. */
export function useOptimisticFileTree(source: FileTreeNode[], projectId: string | undefined) {
  // Edits retain their owning project and cannot leak into a newly selected folder.
  const [edits, setEdits] = useState<ReadonlyMap<object, Edit>>(new Map());
  const pending = useRef(new Set<string>());
  const run = useCallback(async (edit: Edit, write: () => Promise<unknown>, reconcile: () => Promise<unknown> | unknown) => {
    const key = `${edit.projectId}:${edit.path}`;
    if (pending.current.has(key)) throw new Error('此文件的操作尚未完成，请稍候。');
    pending.current.add(key);
    const token = {};
    setEdits(previous => new Map(previous).set(token, edit));
    try { await write(); await reconcile(); }
    finally { pending.current.delete(key); setEdits(previous => { const next = new Map(previous); next.delete(token); return next; }); }
  }, []);
  const files = useMemo(() => [...edits.values()].filter(edit => edit.projectId === projectId).reduce(projectTree, source), [source, edits, projectId]);
  return { files, run };
}
