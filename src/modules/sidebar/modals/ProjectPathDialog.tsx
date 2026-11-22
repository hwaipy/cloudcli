import { Check, Copy, X } from 'lucide-react';
import { useId, useState } from 'react';

import type { Project } from '@/shared/types';
import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { copyTextToClipboard } from '@/shared/utils';

/** Sidebar project menus use this panel on both desktop and mobile. */
export function ProjectPathDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const id = useId();
  const path = project.fullPath || project.path || '';
  // Report the result of the user's clipboard action without changing the displayed path.
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`}
      className="w-[calc(100%_-_2rem)] max-w-lg p-5" onContextMenu={event => event.stopPropagation()}>
      <div className="mb-4 flex items-center justify-between gap-3">
        <DialogTitle id={`${id}-title`} className="not-sr-only text-base font-semibold">项目信息</DialogTitle>
        <button type="button" aria-label="关闭" onClick={onClose} className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted"><X className="h-4 w-4" /></button>
      </div>
      <p id={`${id}-description`} className="mb-4 break-words text-sm text-muted-foreground">{project.displayName}</p>
      <p className="mb-2 break-words text-sm"><span className="text-muted-foreground">所属后端：</span>{project.__hubBackendName || project.__hubBackendId || '当前后端'}</p>
      <label htmlFor={`${id}-path`} className="mb-2 block text-sm text-muted-foreground">后端上的完整路径</label>
      <textarea id={`${id}-path`} readOnly value={path} rows={3}
        className="w-full resize-none rounded-lg border border-border bg-muted/40 p-3 font-mono text-base text-foreground outline-none focus:ring-1 focus:ring-primary md:text-sm"
        onFocus={event => event.target.select()} />
      <div className="mt-4 flex items-center justify-end gap-3">
        {copyStatus === 'failed' && <span role="alert" className="text-sm text-destructive">复制失败，请选中路径手动复制。</span>}
        <button type="button" disabled={!path} onClick={async () => setCopyStatus(await copyTextToClipboard(path) ? 'copied' : 'failed')}
          className="flex min-h-10 items-center gap-2 rounded-lg bg-primary px-4 text-sm text-primary-foreground disabled:opacity-40">
          {copyStatus === 'copied' ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
          {copyStatus === 'copied' ? '已复制' : '复制路径'}
        </button>
      </div>
    </DialogContent>
  </Dialog>;
}
