import { Loader2, Quote, XIcon } from 'lucide-react';
import { useEffect, useId, useState } from 'react';

import { Markdown } from '@/modules/chat/transcript/Markdown';
import { api } from '@/shared/api';
import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import type { ChatAttachment } from '@/shared/types';
import { getHubResourceBackend } from '@/shared/utils';

/** ComposerAttachment and ChatMessageFiles display quoted context as text, with a full-text dialog instead of file/download controls. */
export function ChatQuote({ file, projectId, onRemove, error }: {
  file: File | ChatAttachment;
  projectId?: string | null;
  onRemove?: () => void;
  error?: string;
}) {
  // The same quote card owns its modal and retains successfully read text for reopening.
  const [open, setOpen] = useState(false);
  // Tie loaded contents to their source so a reused card never shows another quote's text.
  const [quote, setQuote] = useState<{ file: File | ChatAttachment; text: string; source: string } | null>(null);
  // Failed authenticated reads remain visible and can be retried without downloading a file.
  const [readFailure, setReadFailure] = useState<{ file: File | ChatAttachment; message: string } | null>(null);
  const failure = readFailure?.file === file ? readFailure.message : null;
  // An explicit retry repeats only this quote's lazy content read.
  const [attempt, setAttempt] = useState(0);
  const descriptionId = useId();
  const local = file instanceof File;
  const loaded = quote?.file === file ? quote : null;
  useEffect(() => {
    if (quote?.file === file || (!local && !open)) return;
    let cancelled = false;
    void (async () => {
      let raw: string;
      if (file instanceof File) {
        raw = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(new Error('无法读取引用内容'));
          reader.readAsText(file);
        });
      } else {
        const name = file.path?.split(/[\\/]/).pop();
        if (!name) throw new Error('引用内容地址不可用');
        const response = await api.assets.file(name, getHubResourceBackend('project', projectId) ?? undefined);
        if (!response.ok) throw new Error(`引用加载失败（HTTP ${response.status}）`);
        raw = await response.text();
      }
      const match = raw.match(/^# 聊天引用\r?\n\r?\n来源会话：([^\r\n]*)\r?\n\r?\n([\s\S]*)$/);
      const value = match ? { source: match[1], text: match[2].replace(/^> ?/gm, '').replace(/\r?\n$/, '') } : { source: '', text: raw };
      if (!cancelled) setQuote({ file, ...value });
    })().catch(reason => { if (!cancelled) setReadFailure({ file, message: reason instanceof Error ? reason.message : '引用加载失败' }); });
    return () => { cancelled = true; };
  }, [file, local, open, projectId, quote, attempt]);
  return <>
    <div className="relative max-w-full">
      <button type="button" onClick={() => { setReadFailure(null); setOpen(true); }} aria-label="查看引用全文"
        className="flex w-64 max-w-full items-start gap-2 rounded-xl border border-border/50 bg-muted/40 px-3 py-2.5 text-left transition-colors hover:bg-muted">
        <Quote className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
        <div className="min-w-0 flex-1 border-l-2 border-primary/30 pl-2">
          <p className="text-xs font-medium text-muted-foreground">引用{loaded?.source ? ` · ${loaded.source}` : ''}</p>
          <p className="mt-1 line-clamp-2 whitespace-pre-wrap break-words text-sm text-foreground">{loaded?.text || (local ? failure || '正在读取引用…' : '点击查看引用全文')}</p>
        </div>
      </button>
      {onRemove && <button type="button" onClick={onRemove} aria-label="移除引用" className="absolute -right-1.5 -top-1.5 rounded-full border border-border bg-background p-1 shadow-sm"><XIcon className="h-3 w-3" /></button>}
      {error && <p role="alert" className="mt-1 text-xs text-destructive">{error}</p>}
    </div>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent aria-describedby={descriptionId} className="flex max-h-[80dvh] w-[calc(100%-2rem)] max-w-2xl flex-col p-5">
        <div className="flex items-center justify-between gap-3">
          <DialogTitle className="not-sr-only text-base font-semibold">引用内容</DialogTitle>
          <button type="button" onClick={() => setOpen(false)} aria-label="关闭引用" className="rounded p-1 hover:bg-muted"><XIcon className="h-4 w-4" /></button>
        </div>
        <p id={descriptionId} className="mt-1 truncate text-xs text-muted-foreground">{loaded?.source ? `来源会话：${loaded.source}` : '作为下一次提问的引用上下文'}</p>
        <div className="mt-3 min-h-0 overflow-y-auto overscroll-contain">
          {loaded ? <blockquote className="min-w-0 break-words border-l-2 border-primary/40 pl-3 text-sm leading-relaxed"><Markdown breaks>{loaded.text}</Markdown></blockquote>
            : failure ? <div role="alert" className="text-sm text-destructive">{failure}<button type="button" className="ml-3 underline" onClick={() => { setReadFailure(null); setAttempt(value => value + 1); }}>重试</button></div>
              : <div role="status" aria-label="正在加载引用" className="flex justify-center py-8"><Loader2 className="h-5 w-5 animate-spin" /></div>}
        </div>
      </DialogContent>
    </Dialog>
  </>;
}
