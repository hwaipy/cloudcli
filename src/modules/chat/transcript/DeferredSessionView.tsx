import { startTransition, useDeferredValue, useEffect, useLayoutEffect, useMemo, useState, useRef, cloneElement, isValidElement } from 'react';
import type { ReactNode, ReactElement } from 'react';

import { SessionHistoryLoading } from '@/modules/chat/transcript/SessionHistoryLoading';
/** ChatInterface gives navigation a paint before changing its entire session/composer tree. */
export function DeferredSessionView({ viewKey, children }: {
    viewKey: string;
    children: ReactNode;
}) {
    // A different session must wait until navigation feedback has painted once.
    const [admittedKey, setAdmittedKey] = useState(viewKey);
    const target = useMemo(() => ({ key: viewKey, content: children }), [viewKey, children]);
    // Preserve the last committed tree during the paint barrier. Removing it in
    // the urgent click commit would synchronously unmount thousands of rows.
    const [committed, setCommitted] = useState(target);
    // Two mounted views preserve DOM, component state and scroll position. All
    // older sessions retain only their existing lightweight data cache.
    const [cachedViews, setCachedViews] = useState([target]);
    const cachedTarget = cachedViews.find(view => view.key === viewKey);
    const deferred = useDeferredValue(admittedKey === viewKey || cachedTarget ? target : committed);
    const prepared = cachedTarget ? target : deferred;
    const pending = prepared.key !== viewKey;
    const hostRef = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const host = hostRef.current;
        const pane = host?.querySelector('.chat-messages-pane');
        if (!host || !pane || typeof ResizeObserver === 'undefined')
            return;
        const observer = new ResizeObserver(() => { const height = pane.getBoundingClientRect().height; if (height > 0)
            host.style.setProperty('--session-pane-height', `${height}px`); });
        observer.observe(pane);
        return () => observer.disconnect();
    }, [prepared.key]);
    useEffect(() => {
        if (admittedKey === viewKey || cachedTarget)
            return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const frame = requestAnimationFrame(() => {
            // An rAF alone runs before paint; a task after it lets the browser paint
            // the new header and overlay before expensive session hooks run.
            timer = setTimeout(() => startTransition(() => setAdmittedKey(viewKey)), 0);
        });
        return () => { cancelAnimationFrame(frame); if (timer)
            clearTimeout(timer); };
    }, [viewKey, admittedKey, cachedTarget]);
    // Admit a prepared view atomically; a passive update would paint stale cache ownership.
    if (prepared.key === viewKey && committed !== prepared) {
        setCommitted(prepared);
        setCachedViews(previous => [prepared, ...previous.filter(view => view.key !== prepared.key)].slice(0, 2));
    }
    const views = [prepared, ...cachedViews.filter(view => view.key !== prepared.key)].slice(0, 2);
    return <div ref={hostRef} className="relative h-full min-h-0" aria-busy={pending || undefined} onKeyDownCapture={event => { if (pending) {
        event.preventDefault();
        event.stopPropagation();
    } }}>
    {views.map(view => {
            const selected = view.key === prepared.key;
            const child = view.content;
            const content = isValidElement(child) && typeof child.type !== 'string'
                ? cloneElement(child as ReactElement<{
                    isActive?: boolean;
                    ownsRealtime?: boolean;
                }>, { isActive: selected && (child.props as {
                        isActive?: boolean;
                    }).isActive !== false, ownsRealtime: selected })
                : child;
            return <div key={view.key} data-session-view={view.key} data-active-view={selected ? 'true' : undefined} className="h-full min-h-0" style={selected ? undefined : { display: 'none' }} aria-hidden={!selected || undefined}>{content}</div>;
        })}
    {pending && <div className="absolute inset-0 z-40 bg-background"><div className="flex items-center justify-center" style={{ height: 'var(--session-pane-height, 100%)' }}><SessionHistoryLoading progress={{ stage: 'rendering' }}/></div></div>}
  </div>;
}
