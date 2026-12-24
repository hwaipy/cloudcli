import { useMemo, useSyncExternalStore } from 'react';

import type { ChatAttachment, ChatImage, ChatMessage, OutgoingMessage, QueuedDraft } from '@/shared/types';
import { outgoingMessages } from '@/modules/chat/utils/outgoingMessages';

/** Composer/transcript renders the same account-scoped outbox across navigation and reconnects. */
export function useOutgoingMessages(account: string, scope: string, sessionId: string | null, projectId?: string) {
  const all = useSyncExternalStore(outgoingMessages.subscribe, outgoingMessages.snapshot, outgoingMessages.snapshot);
  return useMemo(() => {
    const jobs = all.filter(job => job.account === account && (job.sessionId ? job.sessionId === sessionId : job.scope === scope || (!sessionId && job.project.projectId === projectId)));
    const messages: ChatMessage[] = [];
    const queued: QueuedDraft[] = [];
    for (const job of jobs) {
      const detail = job.delivery.status === 'blocked' ? '发送未成功，内容已保留。'
        : job.delivery.status === 'retrying' ? '发送尚未确认，正在后台自动重试；请勿重复发送。'
        : !job.uploadedAttachments && job.attachments.length ? '正在准备并上传附件…'
        : !job.sessionId ? '正在创建并准备会话…'
        : job.delivery.mode === 'queue' ? '正在保存排队消息…'
        : job.delivery.mode === 'steer' ? '正在发送调整指令，等待后端确认…'
        : '正在发送，等待后端确认…';
      const delivery = { ...job.delivery, detail };
      if (job.delivery.mode === 'queue') {
        queued.push({ id: job.queuedMessageId ?? job.id, content: job.content, attachments: job.attachments, uploadedAttachments: job.uploadedAttachments, options: job.options, delivery });
        continue;
      }
      const blobs = outgoingMessages.previews(job);
      const image = (file: ChatAttachment) => file.mimeType?.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|avif|heic)$/i.test(file.name || '');
      const files: ChatAttachment[] = job.uploadedAttachments ?? job.attachments.map(file => ({ name: file.name, size: file.size, mimeType: file.type }));
      const images: ChatImage[] = files.map((file, index) => image(file) ? ({ ...file, ...(!job.uploadedAttachments ? { data: blobs[index] } : {}) }) : null).filter((file): file is ChatImage => file !== null);
      messages.push({ type: 'user', content: job.content, timestamp: job.createdAt, sessionId: job.sessionId ?? undefined,
        realtimeMessageId: outgoingIdentity(job), delivery, sender: job.sender, images, files: files.filter(file => !image(file)), ...(job.anchorId ? { replacesAnchorId: job.anchorId } : {}) });
    }
    return { jobs, messages, queued };
  }, [all, account, scope, sessionId, projectId]);
}

function outgoingIdentity(job: OutgoingMessage): string { return job.delivery.mode === 'steer' ? `local_steer_${job.id}` : `local_${job.id}`; }
