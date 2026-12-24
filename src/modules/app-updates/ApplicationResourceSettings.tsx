import { useState } from 'react';
import { Loader2, RefreshCw, Trash2 } from 'lucide-react';

import { forceApplicationResources } from '@/modules/app-updates/resourceUpdates';

/** Settings/About provides the same resource-only repair action in browsers, PWA and native wrappers. */
export function ApplicationResourceSettings() {
  // Keep repeated clicks from starting parallel downloads or reloads.
  const [updating, setUpdating] = useState(false);
  // Preserve a readable failure while keeping the old application usable.
  const [error, setError] = useState('');
  // Serialize maintenance actions and show their result without changing chat state.
  const [maintenance, setMaintenance] = useState(false);
  const [notice, setNotice] = useState('');
  const clean = async (failed: boolean) => {
    setMaintenance(true); setError(''); setNotice('');
    try {
      // Maintenance is user-triggered; do not pull the chat runtime into app-update startup.
      const { countSessionOutlines, clearSessionOutlines, failedOutgoingIds, discardFailedOutgoing } = await import('@/modules/chat');
      const ids = failed ? await failedOutgoingIds() : [];
      const count = failed ? ids.length : await countSessionOutlines();
      if (!count) { setNotice(failed ? '没有失败的待发送消息。' : '没有聊天缓存。'); return; }
      if (!window.confirm(failed ? `清理 ${count} 条失败待发送消息？这些本地内容将被移除，不会重发；服务器历史、草稿和正常待发送消息保留。` : `清空 ${count} 条本地会话缓存并重新加载？服务器历史、登录、草稿和待发送消息保留。`)) return;
      if (failed) setNotice(`已清理 ${await discardFailedOutgoing(ids)} 条失败待发送消息。`);
      else { await clearSessionOutlines(); window.location.reload(); }
    } catch (failure) { setError(failure instanceof Error ? failure.message : '清理失败'); }
    finally { setMaintenance(false); }
  };
  return <section className="space-y-3 rounded-xl border border-border p-4">
    <h3 className="font-medium">程序资源缓存</h3>
    <p className="text-sm text-muted-foreground">程序资源保存在本机，有更新时下载新版本。强制更新会重新下载资源并重新载入界面，保留登录、聊天记录、草稿和待发送消息。</p>
    <button type="button" disabled={updating || maintenance} className="inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-sm hover:bg-accent disabled:opacity-50" onClick={async () => {
      setUpdating(true); setError('');
      try { await forceApplicationResources(); } catch (failure) { setError(failure instanceof Error ? failure.message : '资源更新失败'); setUpdating(false); }
    }}>{updating ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}{updating ? '正在下载并校验…' : '强制更新程序资源'}</button>
    <div className="flex flex-wrap gap-2">
      <button type="button" disabled={maintenance || updating} className="inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-sm disabled:opacity-50" onClick={() => { void clean(false); }}><Trash2 className="h-4 w-4" />清空聊天缓存</button>
      <button type="button" disabled={maintenance || updating} className="inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-sm disabled:opacity-50" onClick={() => { void clean(true); }}><Trash2 className="h-4 w-4" />清理失败待发送消息</button>
    </div>
    {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </section>;
}
