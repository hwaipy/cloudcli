import { ChevronRight, Loader2, MessageSquare, XIcon } from 'lucide-react';
import { useRef, useState } from 'react';
import type { ReactNode } from 'react';

/** ChatInterface renders a parent-owned side panel; minimizing keeps the draft, while Close retires its entry point. */
export function SideChatPanel({ open, onOpenChange, creating, closing = false, onClose, error, onRetry, children }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  creating: boolean;
  closing?: boolean;
  onClose?: () => Promise<void>;
  error?: string;
  onRetry?: () => void;
  children: ReactNode;
}) {
  // A normalized position keeps the edge handle reachable after rotation and page reloads.
  const [position, setPosition] = useState(() => {
    try { const value = Number(localStorage.getItem('cloudcli:side-chat-handle-position')); if (value > 0 && value < 1) return value; } catch { /* Optional preference. */ }
    return 0.5;
  });
  // Pointer capture separates drags from clicks without opening the panel on release.
  const drag = useRef<{ pointer: number; startY: number; top: number; height: number; moved: boolean; position: number } | null>(null);
  const suppressClick = useRef(false);
  return <>
    {!open && <button type="button" className="side-chat-launcher" style={{ top: `clamp(8px, ${position * 100}%, calc(100% - 64px))`, touchAction: 'none' }} aria-label="展开侧聊" title="点击展开侧聊，拖动调整位置"
      onPointerDown={event => {
        const button = event.currentTarget;
        const fixed = getComputedStyle(button).position === 'fixed';
        const parent = fixed ? null : button.offsetParent as HTMLElement | null;
        const rect = button.getBoundingClientRect();
        drag.current = { pointer: event.pointerId, startY: event.clientY, top: rect.top - (parent?.getBoundingClientRect().top ?? 0), height: parent?.clientHeight || window.innerHeight, moved: false, position };
        suppressClick.current = false;
        button.setPointerCapture?.(event.pointerId);
      }}
      onPointerMove={event => {
        const current = drag.current;
        if (!current || current.pointer !== event.pointerId) return;
        const delta = event.clientY - current.startY;
        if (!current.moved && Math.abs(delta) < 5) return;
        current.moved = true;
        current.position = Math.max(8, Math.min(current.height - 64, current.top + delta)) / current.height;
        setPosition(current.position);
      }}
      onPointerUp={event => {
        const current = drag.current;
        if (!current || current.pointer !== event.pointerId) return;
        suppressClick.current = current.moved;
        if (current.moved) { try { localStorage.setItem('cloudcli:side-chat-handle-position', String(current.position)); } catch { /* Optional preference. */ } }
        drag.current = null;
        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
      }}
      onPointerCancel={() => { drag.current = null; suppressClick.current = false; }}
      onClick={() => { if (suppressClick.current) { suppressClick.current = false; return; } onOpenChange(true); }}><MessageSquare className="h-4 w-4" /></button>}
    <aside aria-label="侧聊" className={`side-chat-panel ${open ? '' : 'hidden'}`}>
      <div className="absolute right-1 top-1 z-20 flex gap-1">
        <button type="button" aria-label="收起侧聊" className="rounded-full bg-background/95 p-1.5 text-muted-foreground shadow-sm hover:bg-muted" onClick={() => onOpenChange(false)}><ChevronRight className="h-4 w-4" /></button>
        {onClose && <button type="button" aria-label="关闭侧聊" title="关闭后暂时无法找回，记录文件保留" disabled={creating || closing} className="rounded-full bg-background/95 p-1.5 text-muted-foreground shadow-sm hover:bg-muted disabled:opacity-40" onClick={() => { if (window.confirm('停止并关闭此侧聊？关闭后暂时无法重新打开，记录文件会保留。')) void onClose(); }}>{closing ? <Loader2 className="h-4 w-4 animate-spin" /> : <XIcon className="h-4 w-4" />}</button>}
      </div>
      {creating && <div role="status" aria-label="正在创建侧聊" className="flex h-full items-center justify-center"><Loader2 className="h-5 w-5 animate-spin" /></div>}
      {error && <p role="alert" className="m-4 pt-8 text-sm text-destructive">{error}。已选引用仍保留。{onRetry && <button type="button" className="ml-2 underline" onClick={onRetry}>重试</button>}</p>}
      {children}
    </aside>
  </>;
}
