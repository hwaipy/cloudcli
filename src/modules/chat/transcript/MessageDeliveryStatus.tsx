import { useState } from 'react';
import { TriangleAlert, Loader2 } from 'lucide-react';

import type { MessageDelivery } from '@/shared/types';
import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { outgoingMessages } from '@/modules/chat/utils/outgoingMessages';

type Props = { delivery?: MessageDelivery };
/** User bubbles and queued cards share delayed ACK feedback; successful delivery removes this slot. */
export function MessageDeliveryStatus({ delivery }: Props) {
  // Touch users can inspect the same transport details available on hover.
  const [detailsOpen, setDetailsOpen] = useState(false);
  if (!delivery) return null;
  const blocked = delivery.status === 'blocked';
  const label = delivery.detail || (blocked ? '发送失败，点击查看详情' : delivery.status === 'retrying' ? '正在重试发送' : '等待发送确认');
  return <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground" data-message-delivery={delivery.status}>
    {delivery.mode === 'steer' && <span>Steer</span>}
    {(blocked || delivery.slow) && <button type="button" title={[label, delivery.error].filter(Boolean).join('\n')} aria-label={label} onClick={() => setDetailsOpen(true)} className={blocked ? 'inline-flex text-destructive' : 'inline-flex text-muted-foreground'}>
      {blocked ? <TriangleAlert className="h-3.5 w-3.5" /> : <Loader2 className="h-3.5 w-3.5 animate-spin" />}
    </button>}
    <Dialog open={detailsOpen} onOpenChange={setDetailsOpen}>
      <DialogContent>
        <DialogTitle>消息发送状态</DialogTitle>
        <p className="text-sm">{label}</p>
        {delivery.error && <p className="break-words text-sm text-muted-foreground">{delivery.error}</p>}
        {blocked && <button type="button" className="rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground" onClick={() => { setDetailsOpen(false); outgoingMessages.retry(delivery.id); }}>重试发送</button>}
      </DialogContent>
    </Dialog>
  </span>;
}
