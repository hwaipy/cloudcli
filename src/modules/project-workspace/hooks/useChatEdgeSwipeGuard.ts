import { useEffect } from 'react';
import type { RefObject } from 'react';

/** WorkspaceMain suppresses inward edge swipes that the browser lets the mobile chat cancel. */
export function useChatEdgeSwipeGuard(workspaceRef: RefObject<HTMLDivElement>, enabled: boolean) {
  useEffect(() => {
    const workspace = workspaceRef.current;
    if (!enabled || !workspace) return;

    const edgeWidth = 20;
    const directionThreshold = 8;
    let start: { x: number; y: number; id: number; inward: number } | null = null;
    let blocked = false;

    const reset = () => {
      start = null;
      blocked = false;
    };

    const onTouchStart = (event: TouchEvent) => {
      reset();
      if (event.touches.length !== 1) return;
      const target = event.target;
      if (target instanceof Element && target.closest('input, textarea, select, pre, table, [contenteditable], [role="dialog"]')) return;

      const touch = event.touches[0];
      const { left, right } = workspace.getBoundingClientRect();
      // Track only workspace edges that coincide with the viewport.
      const fromLeft = left <= 1 && touch.clientX <= left + edgeWidth;
      const fromRight = right >= document.documentElement.clientWidth - 1 && touch.clientX >= right - edgeWidth;
      if (!fromLeft && !fromRight) return;
      start = { x: touch.clientX, y: touch.clientY, id: touch.identifier, inward: fromLeft ? 1 : -1 };
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!start || event.touches.length !== 1 || event.touches[0].identifier !== start.id) {
        reset();
        return;
      }

      const touch = event.touches[0];
      const dx = (touch.clientX - start.x) * start.inward;
      const dy = Math.abs(touch.clientY - start.y);
      if (!blocked) {
        if (Math.max(Math.abs(dx), dy) < directionThreshold) return;
        if (dx <= dy || !event.cancelable) {
          reset();
          return;
        }
        blocked = true;
      }
      if (event.cancelable) event.preventDefault();
    };

    workspace.addEventListener('touchstart', onTouchStart, { passive: true });
    workspace.addEventListener('touchmove', onTouchMove, { passive: false });
    workspace.addEventListener('touchend', reset);
    workspace.addEventListener('touchcancel', reset);
    return () => {
      workspace.removeEventListener('touchstart', onTouchStart);
      workspace.removeEventListener('touchmove', onTouchMove);
      workspace.removeEventListener('touchend', reset);
      workspace.removeEventListener('touchcancel', reset);
    };
  }, [enabled, workspaceRef]);
}
