import { useEffect, useState } from 'react';

import { WeeklyQuotaStatus } from '@/modules/sidebar/WeeklyQuotaStatus';
import { ClientResourceStatus } from '@/modules/sidebar/ClientResourceStatus';
import { readMessageSyncTraffic } from '@/shared/utils';

const format = (bytes: number|null) => bytes===null?'0.0KB/s':bytes>=1073741824?`${(bytes/1073741824).toFixed(1)}GB/s`:bytes>=1048576?`${(bytes/1048576).toFixed(1)}MB/s`:`${(bytes/1024).toFixed(1)}KB/s`;
/** SidebarContent keeps metrics in one scrollbar-free horizontal row outside the scrolling list. */
export function MessageSyncStatus({ backendId, provider }: { backendId?: string; provider?: string }) {
  // Sample counters rather than rerendering the sidebar for each network frame.
  const [sample,setSample]=useState(()=>({...readMessageSyncTraffic(),upRate:0 as number|null,downRate:0 as number|null,at:performance.now()}));
  useEffect(()=>{
    const timer=setInterval(()=>{
      const next=readMessageSyncTraffic(),at=performance.now();
      setSample(previous=>({...next,at,
        upRate:next.sentUnknown>previous.sentUnknown?null:Math.max(0,next.sent-previous.sent)*1000/Math.max(1,at-previous.at),
        downRate:next.receivedUnknown>previous.receivedUnknown?null:Math.max(0,next.received-previous.received)*1000/Math.max(1,at-previous.at),
      }));
    },1000);
    return()=>clearInterval(timer);
  },[]);
  return <div role="status" tabIndex={0} aria-label="性能与同步状态，可左右滚动" className="scrollbar-hide flex min-w-0 max-w-full shrink-0 flex-nowrap items-center gap-x-1 overflow-x-auto overflow-y-hidden overscroll-x-contain whitespace-nowrap border-t border-border px-1 py-1.5 text-[10px] tabular-nums text-muted-foreground [-webkit-overflow-scrolling:touch]">
    <ClientResourceStatus />
    <WeeklyQuotaStatus backendId={backendId} provider={provider} />
    <div className="contents" title="API 与聊天 WebSocket 的压缩后正文流量，不含 HTTP、WebSocket 帧头及 TLS 开销；HTTP 在请求完成后计入。上传使用 Hub 确认收到的字节数；下载使用编码正文长度或浏览器网络计量。无法实测的采样显示 0.0KB/s，不使用解压后大小或发送前估算替代。">
      <span className="inline-block shrink-0 whitespace-nowrap" aria-label="上传速度">↑{format(sample.upRate)}</span>
      <span className="inline-block shrink-0 whitespace-nowrap" aria-label="下载速度">↓{format(sample.downRate)}</span>
    </div>
  </div>;
}
