import { useTranslation } from 'react-i18next';
import { ChevronRight, Loader2, RotateCw } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useTranscriptHistoryReload, useTranscriptSearchTimestamp } from '@/modules/chat/context/TranscriptSessionContext';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { api, readApiJson } from '@/shared/api';
import type { ChatMessage, HistoryToolDetail, HistoryToolGroup, HistoryToolHeader, NormalizedMessage } from '@/shared/types';
import { getHubResourceBackend } from '@/shared/utils';
type RenderProps = Omit<React.ComponentProps<typeof MessageComponent>, 'message' | 'prevMessage'>;
function Loading() {
    const { t } = useTranslation('chat');
    return <div role="status" className="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground"><Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin"/>{t('historyTools.loading', '正在加载…')}<div className="h-2 flex-1 animate-pulse rounded bg-muted"/></div>;
}
function Failure({ error, retry }: {
    error: string;
    retry: () => void;
}) {
    const { t } = useTranslation('chat');
    return <div role="alert" className="flex items-center gap-2 px-3 py-2 text-xs text-destructive"><span>{error}</span><button type="button" onClick={retry} className="inline-flex items-center gap-1 rounded px-2 py-1 hover:bg-muted"><RotateCw className="h-3 w-3"/>{t('historyTools.retry', '重试')}</button></div>;
}
function Expand({ open, children }: {
    open: boolean;
    children: React.ReactNode;
}) {
    const contentRef = useRef<HTMLDivElement>(null);
    // Measure natural content height so replacing a spinner with a long result
    // animates too; a grid transition alone only animates open/close.
    const [height, setHeight] = useState(0);
    const canMeasure = typeof ResizeObserver !== 'undefined';
    useLayoutEffect(() => {
        const node = contentRef.current;
        if (!node || !canMeasure)
            return;
        const observer = new ResizeObserver(() => setHeight(node.getBoundingClientRect().height));
        observer.observe(node);
        return () => observer.disconnect();
    }, [canMeasure]);
    return <div style={{ height: canMeasure ? (open ? height : 0) : open ? undefined : 0 }} className={`overflow-hidden transition-[height,opacity] duration-200 ease-out motion-reduce:transition-none ${open ? 'opacity-100' : 'opacity-0'}`} aria-hidden={!open} ref={node => {
            if (node) {
                if (open)
                    node.removeAttribute('inert');
                else
                    node.setAttribute('inert', '');
            }
        }}>
    <div ref={contentRef} className="flow-root min-h-0">{children}</div>
  </div>;
}
function ToolDetail({ header, source, renderProps, onReload, taskStatus, active }: {
    active: boolean;
    header: HistoryToolHeader;
    source: HistoryToolGroup;
    renderProps: RenderProps;
    onReload: () => void;
    taskStatus?: ChatMessage['taskStatus'];
}) {
    const { t } = useTranslation('chat');
    const target = useTranscriptSearchTimestamp();
    const {sessionId,revision,live}=source;
    // Only an explicit body expansion (or search navigation) permits payload reads.
    const [open, setOpen] = useState(Boolean(target && Date.parse(target) === Date.parse(header.timestamp)));
    // Retain fetched content across collapses; live versions refresh only while open.
    const [messages, setMessages] = useState<ChatMessage[] | null>(null);
    // A failed request stays visible until the user retries.
    const [error, setError] = useState<{
        message: string;
        expired: boolean;
    } | null>(null);
    // Retrying must re-arm the request even if its resource identity is unchanged.
    const [attempt, setAttempt] = useState(0);
    const currentHeader = useRef(header);
    useLayoutEffect(()=>{currentHeader.current=header;},[header]);
    const cached = useRef<{
        messages: ChatMessage[] | null;
        version: number;
    }>({ messages: null, version: -1 });
    useEffect(() => {
        if (!open || !active)
            return;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const load = async () => {
            try {
                if (!cached.current.messages || (live && (currentHeader.current.version ?? 0) > cached.current.version)) {
                    setError(null);
                    const response = await api.providers.historyDetail({sessionId,revision}, header.id, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]), hubBackendId: getHubResourceBackend('session', sessionId) ?? undefined });
                    const body = await readApiJson<{
                        data: NormalizedMessage;
                    }>(response);
                    if (controller.signal.aborted)
                        return;
                    // The fetched row must render as detail, not recursively open another lazy row.
                    const { historyToolDetail: ref, ...detail } = body.data;
                    const converted = normalizedToChatMessages([detail]);
                    cached.current = { messages: converted, version: ref?.version ?? currentHeader.current.version ?? 0 };
                    setMessages(converted);
                }
                if (live && !controller.signal.aborted)
                    timer = setTimeout(() => void load(), 700);
            }
            catch (reason) {
                if (!controller.signal.aborted)
                    setError({ message: reason instanceof Error ? reason.message : t('historyTools.failed'), expired: (reason as {
                            code?: string;
                        })?.code === 'HISTORY_SNAPSHOT_EXPIRED' });
            }
        };
        void load();
        return () => { controller.abort(); if (timer)
            clearTimeout(timer); };
    }, [open, active, sessionId, revision, live, header.id, attempt, t]);
    return <div className="min-w-0">
    <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)} className="flex w-full min-w-0 items-center gap-2 rounded px-3 py-1.5 text-left text-xs hover:bg-muted/40">
      <ChevronRight aria-hidden className={`h-3.5 w-3.5 shrink-0 transition-transform duration-200 ${open ? 'rotate-90' : ''}`}/>
      <span className="shrink-0 font-medium">{header.name}</span><span className="min-w-0 truncate font-mono text-muted-foreground">{header.preview}</span>
      {header.status === 'in_progress' && <Loader2 aria-label={t('historyTools.loading')} className="ml-auto h-3 w-3 shrink-0 animate-spin"/>}
      {header.isError && <span className="ml-auto shrink-0 text-destructive">{t('historyTools.error', '错误')}</span>}
    </button>
    <Expand open={open}>{open && !messages && !error && <Loading />}{error && <Failure error={error.message} retry={() => error.expired ? onReload() : setAttempt(value => value + 1)}/>}
      {messages?.map((message, index) => <MessageComponent key={index} {...renderProps} message={taskStatus ? { ...message, taskStatus } : message} prevMessage={null} expandToolDetails/>)}
    </Expand>
  </div>;
}
/** Chat renders historical aggregates here; liveRefs supplies compact deltas from an active run. */
export function LazyHistoryToolGroup({ group, liveRefs, liveMessages, ...renderProps }: RenderProps & {
    group: HistoryToolGroup;
    liveRefs?: HistoryToolDetail[];
    liveMessages?: ChatMessage[];
}) {
    const { t } = useTranslation('chat');
    const target = useTranscriptSearchTimestamp();
    const reloadHistory = useTranscriptHistoryReload();
    const containsTarget = Boolean(target && Date.parse(target) >= Date.parse(group.startTimestamp ?? '') && Date.parse(target) <= Date.parse(group.endTimestamp));
    // Each level remains independently collapsed until explicitly requested.
    const [open, setOpen] = useState(containsTarget);
    // Preserve fetched headers across collapses without downloading their payloads.
    const [loaded, setLoaded] = useState<{
        source: HistoryToolGroup;
        headers: HistoryToolHeader[];
        hasMore: boolean;
        offset: number;
    } | null>(null);
    // Serialize explicit pagination while retaining existing rows.
    const [loadingMore, setLoadingMore] = useState(false);
    // A failed request stays visible until the user retries.
    const [error, setError] = useState<string | null>(null);
    // Retrying must re-arm the request even if its resource identity is unchanged.
    const [attempt, setAttempt] = useState(0);
    const refs = useRef(liveRefs);
    refs.current = liveRefs;
    const loadedRef = useRef(loaded);
    loadedRef.current = loaded;
    const key = `${group.sessionId}:${group.revision}:${group.groupId}`;
    const reload = () => { void (async () => { await reloadHistory?.(); setLoaded(null); setAttempt(value => value + 1); })(); };
    async function page(source: HistoryToolGroup, offset: number, signal?: AbortSignal) {
        const options = { signal, hubBackendId: getHubResourceBackend('session', source.sessionId) ?? undefined };
        if (source.live) {
            const ids = (refs.current ?? []).slice(offset, offset + 100).map(ref => ref.id);
            const body = await readApiJson<{
                data: {
                    calls: HistoryToolHeader[];
                };
            }>(await api.providers.liveHistoryCalls(source, ids, options));
            return { calls: body.data.calls, offset, hasMore: offset + ids.length < (refs.current?.length ?? 0) };
        }
        const body = await readApiJson<{
            data: {
                calls: HistoryToolHeader[];
                offset?: number;
                hasMore: boolean;
            };
        }>(await api.providers.historyCalls(source, offset, options, containsTarget ? target : undefined));
        return { ...body.data, offset: body.data.offset ?? offset };
    }
    useEffect(() => {
        if (!open || loaded)
            return;
        const controller = new AbortController();
        setError(null);
        void page(group, 0, AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]))
            .then(data => { if (!controller.signal.aborted)
            setLoaded({ source: group, headers: data.calls, offset: data.offset, hasMore: data.hasMore }); })
            .catch(reason => { if (!controller.signal.aborted)
            setError(reason instanceof Error ? reason.message : t('historyTools.failed')); });
        return () => controller.abort();
        // Live version deltas must not abort a header request already in flight.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, Boolean(loaded), key, attempt, containsTarget, target]);
    useEffect(() => {
        if (!open || !group.live || !loaded)
            return;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const poll = async () => {
            const current = loadedRef.current;
            if (!current)
                return;
            const byId = new Map(current.headers.map(header => [header.id, header.version ?? 0]));
            const dirty = (refs.current ?? []).filter(ref => byId.has(ref.id) && ref.version > (byId.get(ref.id) ?? -1));
            try {
                if (dirty.length) {
                    const fresh = new Map<string, HistoryToolHeader>();
                    for (let offset = 0; offset < dirty.length; offset += 100) {
                        const response = await api.providers.liveHistoryCalls(current.source, dirty.slice(offset, offset + 100).map(ref => ref.id), { signal: controller.signal, hubBackendId: getHubResourceBackend('session', current.source.sessionId) ?? undefined });
                        const body = await readApiJson<{
                            data: {
                                calls: HistoryToolHeader[];
                            };
                        }>(response);
                        if (controller.signal.aborted)
                            return;
                        for (const header of body.data.calls)
                            fresh.set(header.id, header);
                    }
                    setLoaded(previous => previous ? { ...previous, headers: previous.headers.map(header => fresh.get(header.id) ?? header) } : previous);
                }
            }
            catch (reason) {
                if (!controller.signal.aborted)
                    setError(reason instanceof Error ? reason.message : t('historyTools.failed'));
            }
            if (!controller.signal.aborted)
                timer = setTimeout(() => void poll(), 700);
        };
        void poll();
        return () => { controller.abort(); if (timer)
            clearTimeout(timer); };
        // The loop reads current refs; opening a group never prefetches its bodies.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, group.live, Boolean(loaded), key]);
    const more = async (earlier = false) => {
        if (!loaded || loadingMore)
            return;
        setLoadingMore(true);
        setError(null);
        try {
            const data = await page(loaded.source, earlier ? Math.max(0, loaded.offset - 100) : loaded.offset + loaded.headers.length);
            setLoaded(previous => previous ? { ...previous, headers: earlier ? [...data.calls, ...previous.headers] : [...previous.headers, ...data.calls], offset: earlier ? data.offset : previous.offset, hasMore: earlier ? previous.hasMore : data.hasMore } : previous);
        }
        catch (reason) {
            setError(reason instanceof Error ? reason.message : t('historyTools.failed'));
        }
        finally {
            setLoadingMore(false);
        }
    };
    const hasMore = loaded && (group.live ? loaded.offset + loaded.headers.length < (liveRefs?.length ?? 0) : loaded.hasMore);
    const summary = Object.entries(group.counts).map(([name, count]) => t('historyTools.summaryItem', { name: t(`historyTools.categories.${name}`, { defaultValue: name }), count, defaultValue: '{{name}} {{count}} 次' })).join(t('historyTools.separator', '，'));
    return <div className="my-1 min-w-0 rounded-lg" data-history-group={group.groupId}>
    <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)} className="flex w-full min-w-0 items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-muted-foreground hover:bg-muted/40"><ChevronRight aria-hidden className={`h-3.5 w-3.5 shrink-0 transition-transform duration-200 ${open ? 'rotate-90' : ''}`}/><span>{summary}</span></button>
    <Expand open={open}>
      {open && !loaded ? (error ? <Failure error={error} retry={() => setAttempt(value => value + 1)}/> : <Loading />) : null}
      {loaded && loaded.offset > 0 && <button type="button" disabled={loadingMore} onClick={() => void more(true)} className="px-4 py-2 text-xs text-muted-foreground">{t('historyTools.earlier')}</button>}
      {loaded?.headers.map(header => <ToolDetail active={open} key={`${loaded.source.revision}:${header.id}`} header={header} source={loaded.source} renderProps={renderProps} onReload={reload} taskStatus={liveMessages?.find(message => message.historyToolDetail?.id === header.id)?.taskStatus}/>)}
      {loaded && error && <Failure error={error} retry={reload}/>}
      {hasMore && <button type="button" disabled={loadingMore} onClick={() => void more()} className="flex items-center gap-2 px-4 py-2 text-xs text-muted-foreground">{loadingMore && <Loader2 className="h-3 w-3 animate-spin"/>}{t('historyTools.more')}</button>}
    </Expand>
  </div>;
}
/** MessageComponent and ToolGroupContainer render compact live tools using the same three-level UI as history. */
export function LiveHistoryToolGroup({ messages, ...props }: RenderProps & {
    messages: ChatMessage[];
}) {
    const refs = messages.flatMap(message => message.historyToolDetail ? [message.historyToolDetail] : []);
    const first = refs[0];
    if (!first)
        return null;
    const counts: Record<string, number> = {};
    for (const message of messages) {
        const key = message.toolName === 'Bash' ? 'script' : message.toolName === 'Edit' || message.toolName === 'Write' ? 'file_edit' : message.toolName === 'Read' ? 'file_read' : message.toolName === 'Grep' ? 'file_search' : message.toolName === 'WebSearch' ? 'web' : 'other';
        counts[key] = (counts[key] ?? 0) + 1;
    }
    const group: HistoryToolGroup = { sessionId: first.sessionId, revision: first.revision, groupId: first.id, count: messages.length, counts, startTimestamp: new Date(messages[0].timestamp).toISOString(), endTimestamp: new Date(messages.at(-1)!.timestamp).toISOString(), live: true };
    return <LazyHistoryToolGroup {...props} group={group} liveRefs={refs} liveMessages={messages}/>;
}
