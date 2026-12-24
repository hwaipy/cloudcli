import { MessageSquarePlus, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { createPortal } from 'react-dom';

import { readChatSelectionText } from '@/shared/utils';

/** ChatMessagesPane offers desktop and touch selections as attachments for the next question. */
export function TranscriptSelectionQuote({ containerRef, onQuote, onSideChat }: {
  containerRef: RefObject<HTMLDivElement | null>;
  onQuote: (text: string) => void;
  onSideChat?: (text: string) => void;
}) {
  const hasSideChat = Boolean(onSideChat);
  // Keep the selected text when tapping the action moves focus out of the transcript.
  const [selection, setSelection] = useState<{ text: string; left: number; top: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // Browsers may retain a selected range after scrolling or tapping a control.
  // Remember dismissals so unrelated pointer events cannot resurrect that range.
  const dismissedRange = useRef<Range | null>(null);
  const dismiss = useCallback((clearNative = false) => {
    // Closing the UI must not depend on a detached WebKit range remaining valid.
    setSelection(null);
    let current: Selection | null = null;
    try {
      current = window.getSelection();
      dismissedRange.current = current?.rangeCount ? current.getRangeAt(0).cloneRange() : null;
    } catch { dismissedRange.current = null; }
    if (clearNative) {
      try { current?.removeAllRanges(); dismissedRange.current = null; } catch { /* UI is already closed. */ }
    }
  }, []);
  useEffect(() => {
    const update = (event?: Event) => {
      try {
        if (event?.type === 'pointerup') {
          const target = event.target;
          if (!(target instanceof Node) || menuRef.current?.contains(target) || !containerRef.current?.contains(target)) return;
        }
        const current = window.getSelection();
        const root = containerRef.current;
        const text = readChatSelectionText(current);
        if (!root || !current?.rangeCount || current.isCollapsed || root.closest('[hidden], [inert], [aria-hidden="true"]') || !text.trim() || !current.anchorNode || !current.focusNode
          || !root.contains(current.anchorNode) || !root.contains(current.focusNode)) {
          if (!current?.rangeCount || current.isCollapsed) dismissedRange.current = null;
          setSelection(null); return;
        }
        const anchor = current.anchorNode.nodeType === Node.ELEMENT_NODE ? current.anchorNode as Element : current.anchorNode.parentElement;
        if (!anchor?.closest('.chat-message')) { setSelection(null); return; }
        const range = current.getRangeAt(0);
        const previous = dismissedRange.current;
        if (previous && range.compareBoundaryPoints(Range.START_TO_START, previous) === 0
          && range.compareBoundaryPoints(Range.END_TO_END, previous) === 0) return;
        dismissedRange.current = null;
        const rect = range.getBoundingClientRect();
        setSelection({ text, left: Math.max(8, Math.min(rect.left, window.innerWidth - (hasSideChat ? 272 : 152))),
          top: Math.max(8, Math.min(rect.bottom + 8, window.innerHeight - 48)) });
      } catch { setSelection(null); }
    };
    const outside = (event: PointerEvent) => {
      if (!menuRef.current) return;
      const target = event.target;
      if (!(target instanceof Node) || menuRef.current?.contains(target)) return;
      const control = target instanceof Element && target.closest('button, input, textarea, select, a, [role="dialog"]');
      dismiss(!containerRef.current?.contains(target) || Boolean(control));
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !menuRef.current) return;
      event.preventDefault(); event.stopPropagation(); dismiss(true);
    };
    const hide = () => dismiss();
    const visibility = () => { if (document.visibilityState !== 'visible') dismiss(); };
    document.addEventListener('selectionchange', update);
    document.addEventListener('pointerup', update);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape, true);
    document.addEventListener('contextmenu', hide, true);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('blur', hide);
    window.addEventListener('resize', hide);
    window.visualViewport?.addEventListener('resize', hide);
    // A scrolled-away selection should not leave a floating action over unrelated text.
    const root = containerRef.current;
    root?.addEventListener('scroll', hide, { passive: true });
    return () => {
      document.removeEventListener('selectionchange', update);
      document.removeEventListener('pointerup', update);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape, true);
      document.removeEventListener('contextmenu', hide, true);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('blur', hide);
      window.removeEventListener('resize', hide);
      window.visualViewport?.removeEventListener('resize', hide);
      root?.removeEventListener('scroll', hide);
    };
  }, [containerRef, hasSideChat, dismiss]);
  if (!selection) return null;
  return createPortal(<div ref={menuRef} role="toolbar" aria-label="选中文字操作"
    className="transcript-selection-quote fixed z-[14000] inline-flex items-center gap-1 rounded-lg border border-border bg-popover p-1 text-sm text-popover-foreground shadow-lg"
    style={{ '--quote-selection-left': `${selection.left}px`, '--quote-selection-top': `${selection.top}px` } as CSSProperties}
    onPointerDown={event => event.preventDefault()}>
    <button type="button" aria-label="添加到问题" className="inline-flex items-center gap-2 rounded px-2 py-1 hover:bg-muted"
    onClick={() => { const text = selection.text; dismiss(true); onQuote(text); }}>
    <MessageSquarePlus className="h-4 w-4" />添加到问题
  </button>
    {onSideChat && <button type="button" className="rounded px-2 py-1 hover:bg-muted" onClick={() => { const text = selection.text; dismiss(true); onSideChat(text); }}>添加到侧聊</button>}
    <button type="button" aria-label="关闭选中文字菜单" title="关闭" className="rounded p-1 text-muted-foreground hover:bg-muted" onClick={() => dismiss(true)}><X className="h-4 w-4" /></button>
  </div>, document.body);
}
