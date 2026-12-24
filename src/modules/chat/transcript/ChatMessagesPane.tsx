import type { Dispatch, RefObject, SetStateAction } from 'react';
import { memo, useContext, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { WorkspaceStartupContext } from '@/shared/context/WorkspaceStartupContext';
import { SessionHistoryLoading } from '@/modules/chat/transcript/SessionHistoryLoading';
import { TurnNavigator } from '@/modules/chat/transcript/TurnNavigator';
import { MessageSendAnimationProvider } from '@/modules/chat/context/MessageSendAnimationProvider';
import { useLazyRowObserver } from '@/modules/chat/hooks/useLazyRowObserver';
import ActivityIndicator from '@/modules/chat/transcript/ActivityIndicator';
import { BackgroundTasksStrip } from '@/modules/chat/transcript/BackgroundTasksStrip';
import LazyMessageRow from '@/modules/chat/transcript/LazyMessageRow';
import LoadAllMessagesOverlay from '@/modules/chat/transcript/LoadAllMessagesOverlay';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import ProviderSelectionEmptyState from '@/modules/chat/transcript/ProviderSelectionEmptyState';
import QueuedMessagesList from '@/modules/chat/transcript/QueuedMessagesList';
import ToolGroupContainer from '@/modules/chat/transcript/ToolGroupContainer';
import { TranscriptSelectionQuote } from '@/modules/chat/transcript/TranscriptSelectionQuote';
import { foldCodexUpdates } from '@/modules/chat/utils/codexUpdates';
import { getIntrinsicMessageKey } from '@/modules/chat/utils/messageKeys';
import { withRoundForkAnchors } from '@/modules/chat/utils/roundForkAnchors';
import { groupConsecutiveTools, isToolGroupItem } from '@/modules/chat/utils/toolGrouping';
import type { BackgroundTaskSummary, ChatMessage, LLMProvider, Project, ProjectSession, QueuedDraft, SessionActivity, SessionHistoryProgress } from '@/shared/types';

/**
 * How many of the newest rows mount with real content on the first commit,
 * before the lazy-row observer has had a chance to report what is actually
 * near the viewport. Covers a bit more than one screen of typical rows.
 */
const INITIAL_MOUNTED_TAIL_ROWS = 30;
// Keep cold Markdown/tool subtrees bounded even when every round is cached.
const EAGER_TRANSCRIPT_ROW_LIMIT = 200;

type ChatMessagesPaneProps = {
  scrollContainerRef: RefObject<HTMLDivElement>;
  onWheel: () => void;
  onTouchMove: () => void;
  isLoadingSessionMessages: boolean;
  sessionHistoryStatus: 'idle' | 'loading' | 'streaming' | 'error';
  sessionHistoryErrorCode?: string;
  historyProgress?: SessionHistoryProgress;
  /** Complete outlines use real row heights so dragging the scrollbar cannot change its scale. */
  stableLayout?: boolean;
  onRetrySessionHistory: () => void;
  /** Restores the viewport after a deferred transcript has actually committed. */
  onTranscriptReady?: () => void;
  /** The viewed session's current work, shown after its newest message. */
  activity?: SessionActivity | null;
  chatMessages: ChatMessage[];
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  provider: LLMProvider;
  tasksEnabled: boolean;
  isTaskMasterInstalled: boolean | null;
  onShowAllTasks?: (() => void) | null;
  setInput: Dispatch<SetStateAction<string>>;
  isLoadingMoreMessages: boolean;
  hasMoreMessages: boolean;
  totalMessages: number;
  sessionMessagesCount: number;
  visibleMessageCount: number;
  visibleMessages: ChatMessage[];
  queuedDrafts: QueuedDraft[];
  canSteerQueuedDrafts: boolean;
  onEditQueuedDraft: (id: string) => void;
  onDeleteQueuedDraft: (id: string) => void;
  onReorderQueuedDraft: (sourceId: string, targetId: string) => void;
  onSteerQueuedDraft: (id: string) => void;
  loadEarlierMessages: () => void;
  revealMessage: (message: ChatMessage) => void;
  /** The session's running background tasks from the activity map, for the strip to list ones whose rows are not loaded. */
  backgroundTasks?: BackgroundTaskSummary[];
  /** The chat websocket's send, which the background-tasks strip stops a task over. */
  sendMessage: (message: unknown) => void;
  loadAllMessages: () => void;
  allMessagesLoaded: boolean;
  isLoadingAllMessages: boolean;
  loadAllJustFinished: boolean;
  showLoadAllOverlay: boolean;
  createDiff: any;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  showRawParameters?: boolean;
  showThinking?: boolean;
  selectedProject: Project;
  /** Loads an already-sent message back into the composer; absent when the provider cannot re-run from a point. */
  onEditMessage?: (message: ChatMessage) => void;
  /** Branches the conversation into a new session ending at a message. */
  onForkFromMessage?: (message: ChatMessage) => void;
  /** Adds selected transcript text as a composer attachment without sending it. */
  onQuoteSelection?: (text: string) => void;
  /** Opens an independent side conversation with selected context. */
  onSideChatSelection?: (text: string) => void;
  /** Deletes later Codex turns without changing files. */
  onRevertFromMessage?: (message: ChatMessage) => void;
  /** Fetches the whole transcript for an export, which otherwise only sees the loaded page. */
  onLoadFullTranscript?: () => Promise<ChatMessage[]>;
};

/**
 * Keys for the rows inside a collapsed tool group. They only have to be unique
 * among that group's own rows (ToolGroupContainer disambiguates repeats), so
 * they do not depend on the pane's per-render key map — and being a module
 * function, the prop keeps its identity, which is what lets
 * memo(ToolGroupContainer) skip a group on a stream tick that did not touch it.
 */
const getGroupedMessageKey = (message: ChatMessage): string =>
  getIntrinsicMessageKey(message) ?? 'message-generated';

// Remounting stateful questions, diagrams, images or collapsible content can
// change its initial height, so those rows always retain their native layout.
function canReuseProseGeometry(message: ChatMessage): boolean {
  return message.type === 'assistant' && !message.isToolUse && !message.isThinking && !message.isStreaming
    && !message.codexUpdates && !message.codexQuestions && !message.compact && !message.reasoning
    && !message.images?.length && !message.files?.length && !/mermaid|!\[|<img/i.test(message.content || '');
}

/**
 * Rendered by chat's ChatInterface as the scrolling transcript: the message
 * list and tool groups, the export menu, the provider empty state and the
 * load-all-history overlay.
 */
function ChatMessagesPane({
  scrollContainerRef,
  onWheel,
  onTouchMove,
  isLoadingSessionMessages,
  sessionHistoryStatus,
  sessionHistoryErrorCode,
  historyProgress,
  onTranscriptReady,
  stableLayout=false,
  onRetrySessionHistory,
  activity = null,
  chatMessages,
  selectedSession,
  currentSessionId,
  provider,
  tasksEnabled,
  isTaskMasterInstalled,
  onShowAllTasks,
  setInput,
  isLoadingMoreMessages,
  hasMoreMessages,
  totalMessages,
  sessionMessagesCount,
  visibleMessageCount,
  visibleMessages,
  queuedDrafts,
  canSteerQueuedDrafts,
  onEditQueuedDraft,
  onDeleteQueuedDraft,
  onReorderQueuedDraft,
  onSteerQueuedDraft,
  loadEarlierMessages,
  revealMessage,
  backgroundTasks,
  sendMessage,
  loadAllMessages,
  allMessagesLoaded,
  isLoadingAllMessages,
  loadAllJustFinished,
  showLoadAllOverlay,
  createDiff,
  onEditMessage,
  onForkFromMessage,
  onQuoteSelection,
  onSideChatSelection,
  onRevertFromMessage,
  onFileOpen,
  showRawParameters,
  showThinking,
  selectedProject,
}: ChatMessagesPaneProps) {
  const { t } = useTranslation('chat');
  const rowObserver = useLazyRowObserver(scrollContainerRef);
  const lazyRows=rowObserver;
  // Width changes invalidate cached row geometry instead of guessing heights.
  const [rowWidth,setRowWidth]=useState<number>();
  const loadingHistory=isLoadingSessionMessages || sessionHistoryStatus === 'loading';
  useLayoutEffect(()=>{if(!loadingHistory)onTranscriptReady?.();},[loadingHistory,selectedSession?.id,currentSessionId,onTranscriptReady]);
  const hasLiveOutput = Boolean(activity && !activity.background);
  useEffect(() => {
    if (!hasLiveOutput || loadingHistory || !onTranscriptReady || typeof ResizeObserver === 'undefined') return;
    const content = scrollContainerRef.current?.querySelector('[data-transcript-content]');
    if (!content) return;

    // Streaming grows an existing row. Its height can change after React
    // commits, even when the message count stays the same.
    let height = content.getBoundingClientRect().height;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || entry.contentRect.height === height) return;
      height = entry.contentRect.height;
      onTranscriptReady();
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [hasLiveOutput, loadingHistory, onTranscriptReady, scrollContainerRef, selectedSession?.id, currentSessionId]);
  useEffect(()=>{
    if(!stableLayout || loadingHistory || typeof ResizeObserver==='undefined')return;
    const content=scrollContainerRef.current?.querySelector('[data-transcript-content]');
    if(!content)return;
    const observer=new ResizeObserver(entries=>{const width=entries[0]?.contentRect.width;if(width>0)setRowWidth(width);});
    observer.observe(content);return()=>observer.disconnect();
  },[stableLayout,loadingHistory,scrollContainerRef,selectedSession?.id,currentSessionId]);
  const roundRunning = Boolean(activity && !activity.background);
  const displayMessages = useMemo(
    () => loadingHistory ? [] : foldCodexUpdates(withRoundForkAnchors(visibleMessages, provider, roundRunning), provider),
    [visibleMessages, provider, roundRunning, loadingHistory],
  );
  const groupedVisibleMessages = useMemo(
    () => groupConsecutiveTools(displayMessages, Boolean(showThinking)),
    [displayMessages, showThinking],
  );

  const windowColdRows = groupedVisibleMessages.length > EAGER_TRANSCRIPT_ROW_LIMIT;

  // Stable, deterministic keys for the messages rendered this pass.
  //
  // A server refresh can replace source records with equivalent new objects, so
  // object identity is not a durable React key across pagination or hydration.
  // Deriving keys from this render's ordered messages (intrinsic key,
  // disambiguated by occurrence index on collision) preserves existing DOM
  // nodes and component state when older history is prepended.
  const messageKeyMap = useMemo(() => {
    const keys = new WeakMap<ChatMessage, string>();
    const occurrences = new Map<string, number>();
    const assign = (message: ChatMessage) => {
      const intrinsicKey = getIntrinsicMessageKey(message) ?? 'message-generated';
      const seen = occurrences.get(intrinsicKey) ?? 0;
      occurrences.set(intrinsicKey, seen + 1);
      keys.set(message, seen === 0 ? intrinsicKey : `${intrinsicKey}__${seen}`);
    };
    for (const item of groupedVisibleMessages) {
      if (isToolGroupItem(item)) {
        item.messages.forEach(assign);
      } else {
        assign(item);
      }
    }
    return keys;
  }, [groupedVisibleMessages]);

  const getMessageKey = useCallback(
    (message: ChatMessage) =>
      messageKeyMap.get(message) ?? getIntrinsicMessageKey(message) ?? 'message-generated',
    [messageKeyMap],
  );

  return (
    <MessageSendAnimationProvider scope={selectedSession?.id || currentSessionId || null}>
    <div className="relative flex min-h-0 flex-1">
    {onQuoteSelection && <TranscriptSelectionQuote key={selectedSession?.id || currentSessionId || 'new'} containerRef={scrollContainerRef} onQuote={onQuoteSelection} onSideChat={onSideChatSelection} />}
    <div
      ref={scrollContainerRef}
      data-stable-layout={stableLayout?'true':undefined}
      onWheel={onWheel}
      onTouchMove={onTouchMove}
      className="chat-messages-pane relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden pb-3 pt-3 sm:pb-4 sm:pt-4"
    >
      {(isLoadingSessionMessages || sessionHistoryStatus === 'loading') ? (
        <div className="flex h-full min-h-0 items-center justify-center">
          <SessionHistoryLoading progress={historyProgress} />
        </div>
      ) : <>
      {chatMessages.length > 0 && (
        <div className="pointer-events-none sticky right-4 top-3 z-10 mb-2 flex items-start justify-between gap-2 sm:px-4">
          {/* Running background work stays in view while the transcript scrolls under it. */}
          <div className="pointer-events-auto min-w-0 pl-4 sm:pl-0">
            <BackgroundTasksStrip
              messages={chatMessages}
              tasks={backgroundTasks}
              sessionId={selectedSession?.id || currentSessionId}
              sendMessage={sendMessage}
              onReveal={revealMessage}
              onLoadAll={loadAllMessages}
            />
          </div>
        </div>
      )}
      <div data-transcript-content className="mx-auto w-full max-w-[54.25rem] space-y-3 pl-4 pr-8 sm:space-y-4 sm:pl-4 sm:pr-8">
      {sessionHistoryStatus === 'error' && selectedSession && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200">
          <span>
            {sessionHistoryErrorCode === 'CODEX_HISTORY_SOURCE_UNAVAILABLE'
              ? t('session.history.sourceUnavailable')
              : t('session.history.loadFailed')}
          </span>
          <button
            type="button"
            onClick={onRetrySessionHistory}
            className="rounded-md px-2 py-1 font-medium underline underline-offset-2 disabled:opacity-50"
          >
            {t('session.history.retry')}
          </button>
        </div>
      )}
      {chatMessages.length === 0 ? (sessionHistoryStatus === 'error' || activity || queuedDrafts.length > 0 ? null : (
        <ProviderSelectionEmptyState
          selectedSession={selectedSession}
          currentSessionId={currentSessionId}
          tasksEnabled={tasksEnabled}
          isTaskMasterInstalled={isTaskMasterInstalled}
          onShowAllTasks={onShowAllTasks}
          setInput={setInput}
        />
      )) : (
        <>
          {/* Loading indicator for older messages (hide when load-all is active) */}
          {isLoadingMoreMessages && !isLoadingAllMessages && !allMessagesLoaded && (
            <div className="py-3 text-center text-gray-500 dark:text-gray-400">
              <div className="flex items-center justify-center space-x-2">
                <div className="h-4 w-4 animate-spin rounded-full border-b-2 border-gray-400" />
                <p className="text-sm">{t('session.loading.olderMessages')}</p>
              </div>
            </div>
          )}

          {/* Indicator showing there are more messages to load (hide when all loaded) */}
          {hasMoreMessages && !isLoadingMoreMessages && !allMessagesLoaded && (
            <div className="border-b border-gray-200 py-2 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
              {totalMessages > 0 && (
                <span>
                  {t('session.messages.showingOf', { shown: sessionMessagesCount, total: totalMessages })}{' '}
                  <span className="text-xs">{t('session.messages.scrollToLoad')}</span>
                </span>
              )}
            </div>
          )}

          <LoadAllMessagesOverlay
            showLoadAllOverlay={showLoadAllOverlay}
            isLoadingAllMessages={isLoadingAllMessages}
            loadAllJustFinished={loadAllJustFinished}
            totalMessages={totalMessages}
            onLoadAllMessages={loadAllMessages}
          />

          {/* Legacy message count indicator (for non-paginated view) */}
          {!hasMoreMessages && chatMessages.length > visibleMessageCount && (
            <div className="border-b border-gray-200 py-2 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
              {t('session.messages.showingLast', { count: visibleMessageCount, total: chatMessages.length })} |
              <button className="ml-1 text-blue-600 underline hover:text-blue-700" onClick={loadEarlierMessages}>
                {t('session.messages.loadEarlier')}
              </button>
              {' | '}
              <button
                className="text-blue-600 underline hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300"
                onClick={loadAllMessages}
              >
                {t('session.messages.loadAll')}
              </button>
            </div>
          )}

          {(() => {
            let prevMessage: ChatMessage | null = null;
            const rowCount = groupedVisibleMessages.length;

            return groupedVisibleMessages.map((item, index) => {
              // Rows near the tail mount their content on first commit so the
              // initial scroll-to-bottom measures real heights; older rows
              // start as placeholders and mount when scrolled toward.
              const initiallyNearViewport = index >= rowCount - INITIAL_MOUNTED_TAIL_ROWS;

              if (isToolGroupItem(item)) {
                const groupPrevMessage = prevMessage;
                prevMessage = item.messages[item.messages.length - 1] || prevMessage;

                return (
                  <LazyMessageRow
                    key={`tool-group-${getMessageKey(item.messages[0])}`}
                    lazyRows={stableLayout && !windowColdRows ? null : lazyRows}
                    timestamp={item.timestamp}
                    initiallyNearViewport={initiallyNearViewport}
                  >
                    <ToolGroupContainer
                      group={item}
                      prevMessage={groupPrevMessage}
                      createDiff={createDiff}
                      getMessageKey={getGroupedMessageKey}
                      onFileOpen={onFileOpen}
                      showRawParameters={showRawParameters}
                      showThinking={showThinking}
                      selectedProject={selectedProject}
                      provider={provider}
                    />
                  </LazyMessageRow>
                );
              }

              const messagePrevMessage = prevMessage;
              prevMessage = item;

              return (
                <LazyMessageRow
                  key={getMessageKey(item)}
                  stableLayout={stableLayout}
                  allowEstimatedHeight={windowColdRows}
                  rowWidth={rowWidth}
                  geometryKey={canReuseProseGeometry(item) ? item : undefined}
                  navigationKey={item.type === 'user' ? getMessageKey(item) : undefined}
                  lazyRows={lazyRows}
                  timestamp={item.timestamp}
                  initiallyNearViewport={initiallyNearViewport}
                >
                  <MessageComponent
                    message={item}
                    prevMessage={messagePrevMessage}
                    createDiff={createDiff}
                    onFileOpen={onFileOpen}
                    showRawParameters={showRawParameters}
                    showThinking={showThinking}
                    selectedProject={selectedProject}
                    provider={provider}
                    onEditMessage={onEditMessage}
                    onForkFromMessage={onForkFromMessage}
                    onQuoteSelection={onQuoteSelection}
                    onSideChatSelection={onSideChatSelection}
                    onRevertFromMessage={onRevertFromMessage}
                  />
                </LazyMessageRow>
              );
            });
          })()}
        </>
      )}
      <ActivityIndicator
        key={selectedSession?.id || currentSessionId || 'new-session'}
        activity={activity}
        sessionId={selectedSession?.id || currentSessionId || undefined}
      />
      <QueuedMessagesList
        queuedDrafts={queuedDrafts}
        canSteer={canSteerQueuedDrafts}
        onEdit={onEditQueuedDraft}
        onDelete={onDeleteQueuedDraft}
        onReorder={onReorderQueuedDraft}
        onSteer={onSteerQueuedDraft}
      />
      </div>
      </>}
    </div>
      {!loadingHistory && <TurnNavigator key={selectedSession?.id || currentSessionId || 'new-session'} messages={displayMessages} getMessageKey={getMessageKey} scrollContainerRef={scrollContainerRef} onNavigateIntent={onWheel} />}
    </div>
    </MessageSendAnimationProvider>
  );
}

const MemoChatMessagesPane = memo(ChatMessagesPane);

/** ChatInterface defers a new transcript mount so navigation and the loading indicator can paint first. */
function ResponsiveChatMessagesPane(props: ChatMessagesPaneProps) {
  const sessionId=props.selectedSession?.id || props.currentSessionId || null;
  // A running/replayed transcript can paint while its older outline is still
  // downloading. Keep the initial navigation paint barrier, but never hide
  // usable live rows behind a request that may outlast the current turn.
  const hasAvailableLiveContent = props.visibleMessages.length > 0
    && Boolean(props.activity || props.sessionHistoryStatus === 'streaming' || props.visibleMessages.some(message => message.delivery))
    || props.queuedDrafts.some(draft => draft.delivery);
  const loading=(props.isLoadingSessionMessages || props.sessionHistoryStatus==='loading') && !hasAvailableLiveContent;
  // Only session/readiness transitions defer a mount; streaming updates keep their existing rows.
  const target=useMemo(()=>({sessionId,loading}),[sessionId,loading]);
  const prepared=useDeferredValue(target);
  const pending=prepared!==target;
  const reportStartupReady = useContext(WorkspaceStartupContext);
  useLayoutEffect(() => {
    reportStartupReady?.(sessionId, !loading && !pending);
  }, [reportStartupReady, sessionId, loading, pending]);
  return <MemoChatMessagesPane {...props} isLoadingSessionMessages={loading || pending}
    sessionHistoryStatus={hasAvailableLiveContent && props.sessionHistoryStatus === 'loading' ? 'streaming' : props.sessionHistoryStatus}
    historyProgress={pending && !loading ? {stage:'rendering'} : props.historyProgress} />;
}

export default memo(ResponsiveChatMessagesPane);
