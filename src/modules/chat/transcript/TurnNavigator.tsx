import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent, RefObject } from 'react';
import { useTranslation } from 'react-i18next';

import type { ChatMessage } from '@/shared/types';

/** ChatMessagesPane uses loaded user-message anchors for a compact, payload-free turn index. */
export function TurnNavigator({ messages, getMessageKey, scrollContainerRef, onNavigateIntent }: {
  messages: ChatMessage[];
  getMessageKey: (message: ChatMessage) => string;
  scrollContainerRef: RefObject<HTMLDivElement>;
  onNavigateIntent: () => void;
}) {
  const { t } = useTranslation('chat');
  const turns = useMemo(() => messages.filter(message => message.type === 'user' && !message.isToolUse)
    .map(message => ({ key: getMessageKey(message), summary: (message.displayText || message.content || '').slice(0, 512).replace(/\s+/g, ' ').trim().slice(0, 180) || t('turnNavigation.attachment') })), [messages, getMessageKey, t]);
  const signature = JSON.stringify(turns.map(turn => turn.key));
  const currentTurns = useRef(turns);
  useLayoutEffect(() => { currentTurns.current = turns; }, [turns]);
  // The active turn follows viewport position, not the last clicked marker.
  const [active, setActive] = useState(0);
  // One shared preview keeps hundreds of turns from mounting hundreds of tooltips.
  const [preview, setPreview] = useState<number | null>(null);
  const geometry = useRef<{ dirty: boolean; tops: Array<{ index: number; top: number }> }>({ dirty: true, tops: [] });
  const dragging = useRef(false);
  const lastDragged = useRef(-1);

  function measure() {
    const container = scrollContainerRef.current;
    if (!container || !geometry.current.dirty) return;
    const indexes = new Map(currentTurns.current.map((turn, index) => [turn.key, index]));
    const origin = container.getBoundingClientRect().top;
    const tops: Array<{ index: number; top: number }> = [];
    for (const node of container.querySelectorAll<HTMLElement>('[data-turn-key]')) {
      const index = indexes.get(node.dataset.turnKey ?? '');
      if (index !== undefined) tops.push({ index, top: node.getBoundingClientRect().top - origin + container.scrollTop });
    }
    geometry.current = { dirty: false, tops };
  }

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || currentTurns.current.length < 2) return;
    geometry.current.dirty = true;
    let frame = 0;
    const update = () => {
      frame = 0;
      if (container.scrollTop + container.clientHeight >= container.scrollHeight - 2) {
        setActive(currentTurns.current.length - 1); return;
      }
      measure();
      const tops = geometry.current.tops;
      if (!tops.length) return;
      const position = container.scrollTop + Math.min(100, container.clientHeight * 0.2);
      let low = 0, high = tops.length - 1;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (tops[middle].top <= position) low = middle; else high = middle - 1;
      }
      setActive(tops[low].index);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    const invalidate = () => { geometry.current.dirty = true; schedule(); };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(invalidate);
    const content = container.querySelector('[data-transcript-content]');
    if (content) observer?.observe(content);
    container.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', invalidate);
    schedule();
    return () => { if (frame) cancelAnimationFrame(frame); observer?.disconnect(); container.removeEventListener('scroll', schedule); window.removeEventListener('resize', invalidate); };
  // Streaming answer text does not change turn identity; ResizeObserver handles geometry changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, scrollContainerRef]);

  function navigate(index: number, smooth = true) {
    const container = scrollContainerRef.current;
    measure();
    const target = geometry.current.tops.find(item => item.index === index);
    if (!container || !target) return;
    onNavigateIntent();
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    container.scrollTo({ top: Math.max(0, target.top - 12), behavior: smooth && !reduced ? 'smooth' : 'auto' });
  }
  function pointerIndex(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    return Math.round(Math.max(0, Math.min(1, (event.clientY - rect.top - 6) / Math.max(1, rect.height - 12))) * (turns.length - 1));
  }
  function keyboard(event: KeyboardEvent<HTMLDivElement>) {
    const delta = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : event.key === 'PageUp' ? -10 : event.key === 'PageDown' ? 10 : 0;
    if (!delta && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? turns.length - 1 : Math.max(0, Math.min(turns.length - 1, (preview ?? active) + delta));
    setPreview(index); navigate(index);
  }
  if (turns.length < 2) return null;
  const selected = Math.min(active, turns.length - 1);
  const count = Math.min(turns.length, 64);
  const previewTurn = preview === null ? undefined : turns[preview];
  return (
    <div role="slider" tabIndex={0} aria-label={t('turnNavigation.label')} aria-orientation="vertical"
      aria-valuemin={1} aria-valuemax={turns.length} aria-valuenow={selected + 1}
      aria-valuetext={t('turnNavigation.preview', { index: selected + 1, total: turns.length, summary: turns[selected].summary })}
      className="absolute right-0.5 top-1/2 z-20 w-6 -translate-y-1/2 touch-none rounded-md outline-none hover:bg-muted/60 focus-visible:bg-muted/70"
      style={{ height: Math.min(320, Math.max(48, turns.length * 10)), maxHeight: '60%' }}
      onKeyDown={keyboard} onFocus={() => setPreview(selected)} onBlur={() => setPreview(null)}
      onPointerDown={event => { event.preventDefault(); event.currentTarget.focus({ preventScroll: true }); dragging.current = true; event.currentTarget.setPointerCapture?.(event.pointerId); const index = pointerIndex(event); lastDragged.current = index; setPreview(index); navigate(index); }}
      onPointerMove={event => { const index = pointerIndex(event); setPreview(index); if (dragging.current && index !== lastDragged.current) { lastDragged.current = index; navigate(index, false); } }}
      onPointerUp={() => { dragging.current = false; }} onPointerCancel={() => { dragging.current = false; setPreview(null); }}
      onPointerLeave={() => { if (!dragging.current) setPreview(null); }}>
      <div aria-hidden className="pointer-events-none absolute inset-x-0 inset-y-1.5">
        {Array.from({ length: count }, (_, index) => <span key={index} className="absolute right-2 h-0.5 w-1.5 rounded-full bg-muted-foreground/25" style={{ top: `${index / (count - 1) * 100}%` }} />)}
        <span className="absolute right-1.5 h-0.5 w-3 rounded-full bg-primary transition-[top] duration-100 motion-reduce:transition-none" style={{ top: `${selected / (turns.length - 1) * 100}%` }} />
      </div>
      {previewTurn && <div role="tooltip" className="pointer-events-none absolute right-8 w-max max-w-[min(18rem,75vw)] -translate-y-1/2 rounded-lg border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md" style={{ top: `${preview! / (turns.length - 1) * 100}%` }}>
        <div className="mb-1 text-muted-foreground">{t('turnNavigation.position', { index: preview! + 1, total: turns.length })}</div>
        <div className="line-clamp-3 break-words">{previewTurn.summary}</div>
      </div>}
    </div>
  );
}
