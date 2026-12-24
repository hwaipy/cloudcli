import { Loader2, XIcon } from 'lucide-react';

import { isChatQuoteAttachment } from '@/shared/utils';

/** ChatComposer shows rejection reasons even when no file was accepted, and distinguishes pending files from uploads. */
export function AttachmentFeedback({ errors, fileCount, quoteCount = 0, uploading, onDismiss }: {
  errors: Map<string, string>;
  fileCount: number;
  quoteCount?: number;
  uploading: boolean;
  onDismiss?: () => void;
}) {
  return <>
    {errors.size > 0 && <div role="alert" className="mb-2 flex items-start gap-2 text-xs text-destructive">
      <div className="min-w-0 flex-1 space-y-1">
        {[...errors].map(([name, error]) => <p key={name} className="break-words">{isChatQuoteAttachment({ name }) ? '引用' : name}：{error}</p>)}
      </div>
      {onDismiss && <button type="button" onClick={onDismiss} aria-label="关闭附件错误" className="shrink-0 rounded p-1 hover:bg-muted"><XIcon className="h-3.5 w-3.5" /></button>}
    </div>}
    {fileCount > 0 && <div role="status" className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
      {uploading && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
      {quoteCount === fileCount
        ? uploading ? '正在准备引用，请稍候…' : '引用已添加，将随下一条问题发送。'
        : uploading ? '正在上传附件，请稍候…' : '附件已添加，点击发送后上传（每个文件最多 10 MiB）。'}
    </div>}
  </>;
}
