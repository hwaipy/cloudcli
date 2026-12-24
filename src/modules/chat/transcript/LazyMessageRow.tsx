import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import type { ChatMessage } from '@/shared/types';
import type { LazyRowObserver } from '@/modules/chat/hooks/useLazyRowObserver';

/**
 * Mounts a transcript row's real content only while the row is near the
 * viewport, and swaps it for a fixed-height placeholder otherwise.
 *
 * The transcript renders every loaded message into the DOM, so "Load all" on a
 * long session used to commit tens of thousands of markdown/tool subtrees at
 * once — a gigabyte-scale tab. The wrapper element here always stays in the
 * DOM (carrying the row's `data-message-timestamp`, so search jumps and scroll
 * anchors keep working against unmounted rows), while the expensive subtree
 * exists only inside a band around the viewport.
 *
 * The placeholder reuses the row's last measured height, so scrolling back
 * through previously seen content changes no scroll geometry at all; rows
 * never yet measured use an estimate and rely on browser scroll anchoring
 * while they settle.
 */

/** Placeholder height for rows that have never been measured. */
const ESTIMATED_ROW_HEIGHT_PX = 100;

// Weak keys follow immutable message projections in the session cache. Only
// measured geometry can replace text rows in a stable transcript; no estimates.
const rowGeometry = new WeakMap<object, { width: number; height: number }>();
const observedSources = new WeakMap<Element, object>();
let geometryObserver: ResizeObserver | undefined;
function observeGeometry(node: Element, source: object): () => void {
  if (typeof ResizeObserver === 'undefined') return () => {};
  geometryObserver ??= new ResizeObserver(entries => {
    for (const entry of entries) {
      const key = observedSources.get(entry.target);
      if (key && entry.contentRect.width > 0 && (!document.fonts || document.fonts.status === 'loaded')) rowGeometry.set(key, { width: entry.contentRect.width, height: entry.contentRect.height });
    }
  });
  observedSources.set(node, source);geometryObserver.observe(node);
  return () => { geometryObserver?.unobserve(node);observedSources.delete(node); };
}

type LazyMessageRowProps = {
  lazyRows: LazyRowObserver | null;
  /** Stable user-message identity for the turn navigation rail. */
  navigationKey?: string;
  /** Only immutable, completed, non-collapsible prose may reuse geometry. */
  geometryKey?: object;
  /** Current content-box width, measured by the owning pane. */
  rowWidth?: number;
  /** Prefer exact geometry; large cold outlines may explicitly opt into windowing. */
  stableLayout?: boolean;
  /** Large outlines must bound cold Markdown mounts before exact heights exist. */
  allowEstimatedHeight?: boolean;
  /** Mirrors the row's own `data-message-timestamp`, present even while unmounted. */
  timestamp: ChatMessage['timestamp'] | undefined;
  /**
   * Rows near the tail render their content on first commit so the initial
   * scroll-to-bottom measures real heights; everything older starts as a
   * placeholder and mounts when scrolled toward.
   */
  initiallyNearViewport: boolean;
  children: ReactNode;
};

export default function LazyMessageRow({
  lazyRows,
  navigationKey,
  geometryKey,
  rowWidth,
  stableLayout = false,
  allowEstimatedHeight = false,
  timestamp,
  initiallyNearViewport,
  children,
}: LazyMessageRowProps) {
  const [isNearViewport, setIsNearViewport] = useState(initiallyNearViewport);
  // Keep prior-visit geometry separate from measurements made during this
  // mount: a cold transcript must not immediately unmount after measuring it.
  const [priorGeometry] = useState(() => ({ source: geometryKey, size: geometryKey ? rowGeometry.get(geometryKey) : undefined }));
  // A row leaving the viewport retains its exact local dimensions.
  const [measuredGeometry, setMeasuredGeometry] = useState<{ width: number; height: number } | null>(null);
  const exact = priorGeometry.source === geometryKey && priorGeometry.size && rowWidth !== undefined && Math.abs(priorGeometry.size.width - rowWidth) < 0.01;
  const canVirtualize = lazyRows !== null && (!stableLayout || allowEstimatedHeight || Boolean(exact));
  const elementRef = useRef<HTMLDivElement | null>(null);

  const handleNearViewportChange = useCallback((nextIsNearViewport: boolean) => {
    if (!nextIsNearViewport) {
      // Measured now, while the content is still in the DOM, so the
      // placeholder that replaces it occupies exactly the same space. That
      // includes 0px (a hidden thinking row renders nothing) and fractions of
      // a pixel, which offsetHeight would round: a placeholder taller than the
      // content, on a row just past the band's top edge, reaches back into the
      // band, remounts the content, drops out again, and repeats forever where
      // no scroll anchoring absorbs the shift (Safari).
      const rect = elementRef.current?.getBoundingClientRect();
      // A 0x0 box means the row is not rendered at all (hidden tab), which
      // says nothing about its height, so the last measurement is kept.
      if (rect && (rect.width > 0 || rect.height > 0)) {
        setMeasuredGeometry({width:rect.width,height:rect.height});
      }
    }
    setIsNearViewport(nextIsNearViewport);
  }, []);

  useEffect(() => {
    const element = elementRef.current;
    if (!lazyRows || !element || !canVirtualize) return undefined;
    return lazyRows.observe(element, handleNearViewportChange);
  }, [lazyRows, handleNearViewportChange, canVirtualize]);

  const isMounted = !canVirtualize || isNearViewport;
  useEffect(() => {
    if (!isMounted || !geometryKey || !elementRef.current) return;
    return observeGeometry(elementRef.current, geometryKey);
  }, [isMounted, geometryKey]);
  const currentGeometry = geometryKey ? rowGeometry.get(geometryKey) : undefined;
  const knownHeight = measuredGeometry && measuredGeometry.width === rowWidth ? measuredGeometry.height
    : exact ? priorGeometry.size?.height
      : currentGeometry?.width === rowWidth ? currentGeometry?.height : undefined;
  const height = stableLayout
    ? knownHeight ?? (allowEstimatedHeight ? measuredGeometry?.height ?? currentGeometry?.height ?? ESTIMATED_ROW_HEIGHT_PX : undefined)
    : measuredGeometry?.height ?? ESTIMATED_ROW_HEIGHT_PX;

  return (
    <div
      ref={elementRef}
      data-turn-key={navigationKey}
      data-message-timestamp={timestamp || undefined}
      style={isMounted ? undefined : { height }}
    >
      {isMounted ? children : null}
    </div>
  );
}
