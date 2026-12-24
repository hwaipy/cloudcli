import { ArrowDownIcon } from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useGlobalMessageStore } from '@/modules/chat/context/GlobalMessageContext';
import { SideChatPanel } from '@/modules/chat/SideChatPanel';
import { useSideChat } from '@/modules/chat/hooks/useSideChat';
import { DeferredSessionView } from '@/modules/chat/transcript/DeferredSessionView';
import ChatComposer from '@/modules/chat/composer/ChatComposer';
import { useScheduledMessages } from '@/modules/chat/composer/useScheduledMessages';
import { MarkdownWorkspaceContext } from '@/modules/chat/context/MarkdownWorkspaceContext';
import PermissionContext from '@/modules/chat/context/PermissionContext';
import { QuestionAnswerContext } from '@/modules/chat/context/QuestionAnswerContext';
import { TranscriptSessionContext } from '@/modules/chat/context/TranscriptSessionContext';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { useChatProviderState } from '@/modules/chat/hooks/useChatProviderState';
import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useChatSessionState } from '@/modules/chat/hooks/useChatSessionState';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { useSessionConversationState } from '@/modules/chat/hooks/useSessionConversationState';
import { useSessionHistoryRecovery } from '@/modules/chat/hooks/useSessionHistoryRecovery';
import CommandResultModal from '@/modules/chat/modals/CommandResultModal';
import { GoalStatusBanner } from '@/modules/chat/GoalStatusBanner';
import ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import { SESSION_MESSAGES_PAGE_SIZE } from '@/modules/chat/utils/sessionMessagePagination';
import { usePaletteOpsRegister } from '@/modules/command-palette';
import { useTasksSettings } from '@/modules/task-master';
import { getHubResourceBackend, isHubRuntime } from '@/shared/utils';
import { api, readApiJson } from '@/shared/api';
import { useProcessingSessions, useSessionProtectionActions } from '@/shared/context/SessionProtectionContext';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { ChatMessage, Project, ProjectSession, SessionEstablishedContext, SessionNavigationOptions, SideChatQuoteRequest } from '@/shared/types';

type ChatInterfaceProps = {
  /** Side chats reuse the transcript pipeline with a minimal composer and scoped realtime ownership. */
  compact?: boolean;
  compactModel?: string;
  quotedSelections?: SideChatQuoteRequest[];
  onQuotesConsumed?: () => void;
  /** Workspace-owned history survives keyed chat/composer remounts. */
  historyStore?: ReturnType<typeof useSessionStore>;
  /** Invalidates React.memo when the workspace-owned cache is updated. */
  historyRevision?: number;
  isActive: boolean;
  /** Exactly one mounted chat owns the workspace-wide realtime listener. */
  ownsRealtime?: boolean;
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  onFileOpen?: (filePath: string, diffInfo?: any) => void;
  onNavigateToSession?: (targetSessionId: string, options?: SessionNavigationOptions) => void;
  onSessionEstablished?: (sessionId: string, context: SessionEstablishedContext) => void;
  onShowSettings?: () => void;
  showRawParameters?: boolean;
  showThinking?: boolean;
  sendByCtrlEnter?: boolean;
  codexEnterQueues?: boolean;
  externalMessageUpdate?: number;
  newSessionTrigger?: number;
  onTaskClick?: (...args: unknown[]) => void;
  onShowAllTasks?: (() => void) | null;
};

/**
 * Used by the project-workspace module (via the chat barrel) to render a
 * project session's chat tab; it owns the session, provider, realtime and
 * composer state that ChatMessagesPane and ChatComposer render.
 */
function ChatInterface({
  compact = false, compactModel, quotedSelections, onQuotesConsumed,
  historyStore,
  isActive,
  ownsRealtime = true,
  selectedProject,
  selectedSession,
  ws,
  sendMessage,
  onFileOpen,
  onNavigateToSession,
  onSessionEstablished,
  onShowSettings,
  showRawParameters,
  showThinking,
  sendByCtrlEnter,
  codexEnterQueues,
  externalMessageUpdate,
  newSessionTrigger,
  onShowAllTasks,
}: ChatInterfaceProps) {
  const { tasksEnabled, isTaskMasterInstalled } = useTasksSettings();
  const { subscribe } = useWebSocket();
  const { t } = useTranslation('chat');
  const conversation = useSessionConversationState(selectedSession?.id ?? null, selectedProject?.projectId ?? null, subscribe);
  const [codexAppServerEnabled, setCodexAppServerEnabled] = useState(false);
  const processingSessions = useProcessingSessions();
  const {
    markSessionProcessing: onSessionProcessing,
    markSessionIdle: onSessionIdle,
    markSessionBackground: onSessionBackground,
    getSessionActivity,
  } = useSessionProtectionActions();

  const appHistoryStore = useGlobalMessageStore();
  const localSessionStore = useSessionStore();
  const sessionStore = historyStore ?? appHistoryStore ?? localSessionStore;
  const streamTimerRef = useRef<number | null>(null);
  const accumulatedStreamRef = useRef('');
  // When each session's `chat.subscribe` was last sent; idle acks older than
  // a later local request are discarded as stale.
  const statusCheckSentAtRef = useRef(new Map<string, number>());
  // Highest live `seq` observed per session. Written by the realtime handler
  // on every sequenced frame, read whenever a `chat.subscribe` is sent so the
  // server replays only the events this client actually missed.
  const lastSeqRef = useRef(new Map<string, number>());

  const resetStreamingState = useCallback(() => {
    if (streamTimerRef.current) {
      clearTimeout(streamTimerRef.current);
      streamTimerRef.current = null;
    }
    accumulatedStreamRef.current = '';
  }, []);

  const {
    provider,
    currentProviderEffort,
    currentProviderEffortOptions,
    currentProviderModel,
    currentProviderModelOptions,
    permissionMode,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    availablePermissionModes,
    selectPermissionMode,
    providerModelCatalog,
    providerModelsLoading,
    providerModelActions,
    selectProviderModel,
    selectProviderEffort,
    resolvePermissionModeForProvider,
    supportsMessageEditing,
    supportsSessionForking,
  } = useChatProviderState({
    isActive,
    selectedSession,
    selectedProject,
  });

  useEffect(() => {
    if (provider !== 'codex') return;
    let cancelled = false;
    void api.providers.codexTransport()
      .then((response) => readApiJson<{ data: { transport: string } }>(response))
      .then((payload) => { if (!cancelled) setCodexAppServerEnabled(payload.data.transport === 'app-server'); })
      .catch(() => { if (!cancelled) setCodexAppServerEnabled(false); });
    return () => { cancelled = true; };
  }, [provider]);

  const {
    chatMessages,
    addMessage,
    sessionActivity,
    isProcessing,
    canAbortSession,
    currentSessionId,
    setCurrentSessionId,
    isLoadingSessionMessages,
    sessionHistoryStatus,
    sessionHistoryErrorCode,
    sessionHistoryProgress,
    hasFullHistoryOutline,
    isLoadingMoreMessages,
    hasMoreMessages,
    totalMessages,
    isUserScrolledUp,
    setIsUserScrolledUp,
    tokenBudget,
    setTokenBudget,
    visibleMessageCount,
    visibleMessages,
    loadEarlierMessages,
    revealMessage,
    loadAllMessages,
    loadFullTranscript,
    allMessagesLoaded,
    isLoadingAllMessages,
    loadAllJustFinished,
    showLoadAllOverlay,
    createDiff,
    scrollContainerRef,
    scrollToBottom,
    scrollToBottomAndReset,
    handleTranscriptReady,
    handleScrollIntent,
    requestLatestMessages,
  } = useChatSessionState({
    isActive,
    backgroundSynced: sessionStore === appHistoryStore && isHubRuntime(),
    refreshOnOpen: conversation.state === 'stashed' || conversation.state === 'archived',
    selectedProject,
    selectedSession,
    ws,
    sendMessage,
    externalMessageUpdate,
    newSessionTrigger,
    processingSessions,
    onSessionIdle,
    resetStreamingState,
    statusCheckSentAtRef,
    lastSeqRef,
    sessionStore,
  });

  const sideChat = useSideChat(selectedProject, selectedSession?.id ?? currentSessionId ?? null, provider, currentProviderModel, selectedSession?.title || selectedSession?.summary || selectedSession?.name || '主会话', { enabled: !compact, subscribe });

  const recoverSessionHistory = useCallback(async () => {
    if (!selectedSession) return false;
    const slot = await sessionStore.fetchFromServer(selectedSession.id, {
      limit: SESSION_MESSAGES_PAGE_SIZE,
      offset: 0,
      background: true,
      canRequest: () => isActive,
    });
    return Boolean(slot && slot.status !== 'error');
  }, [isActive, selectedSession, sessionStore]);
  const retrySessionHistory = useCallback(() => { void recoverSessionHistory(); }, [recoverSessionHistory]);
  useSessionHistoryRecovery({ sessionId: selectedSession?.id ?? null, active: isActive,
    status: sessionHistoryStatus, errorCode: sessionHistoryErrorCode, retry: recoverSessionHistory });

  // Brand-new conversation: the composer allocated a stable session id via
  // the session gateway before the first send. Record it locally and put it
  // in the URL — this id never changes again, so there is no later handoff.
  const handleSessionEstablished = useCallback<NonNullable<ChatInterfaceProps['onSessionEstablished']>>((sessionId, context) => {
    setCurrentSessionId(sessionId);
    onSessionEstablished?.(sessionId, context);
    onNavigateToSession?.(sessionId);
  }, [setCurrentSessionId, onSessionEstablished, onNavigateToSession]);

  const {
    pendingOutgoingMessages,
    pendingOutgoingQueuedDrafts,
    input,
    setInput,
    textareaRef,
    inputHighlightRef,
    isTextareaExpanded,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    showFileDropdown,
    filteredFiles,
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    attachedFiles,
    addQuotedText,
    setAttachedFiles,
    fileErrors,
    isUploadingAttachments,
    isSubmittingGoal,
    clearAttachmentErrors,
    getRootProps,
    getInputProps,
    isDragActive,
    openAttachmentPicker,
    handleSubmit,
    backgroundSendPrompt,
    resolveBackgroundSendPrompt,
    queuedDrafts,
    editQueuedDraft,
    deleteQueuedDraft,
    reorderQueuedDraft,
    steerQueuedDraft,
    answerQuestion,
    handleVoiceTranscript,
    handleInputChange,
    handleKeyDown,
    handlePaste,
    handleTextareaClick,
    handleTextareaInput,
    syncInputOverlayScroll,
    handleAbortSession,
    handlePermissionDecision,
    handleGrantToolPermission,
    commandModalPayload,
    closeCommandModal,
    showCostModal,
    editingAnchorId,
    beginEditMessage,
    cancelEditMessage,
  } = useChatComposerState({
    selectedProject,
    selectedSession,
    currentSessionId,
    provider,
    permissionMode: compact ? 'plan' : permissionMode,
    currentProviderModel: compactModel || currentProviderModel,
    currentProviderEffort,
    canStartNewSession: currentProviderModelOptions.some((option) => option.value === currentProviderModel),
    canSendMessages: !conversation.readOnly,
    isLoading: isProcessing,
    processingSessions,
    canAbortSession,
    tokenBudget,
    sendMessage,
    subscribe,
    sendByCtrlEnter,
    codexEnterQueues,
    canSteer: provider === 'codex' && codexAppServerEnabled,
    onSessionProcessing,
    onSessionEstablished: handleSessionEstablished,
    onFileOpen,
    onShowSettings,
    scrollToBottom,
    addMessage,
    setIsUserScrolledUp,
    setPendingPermissionRequests,
    resolvePermissionModeForProvider: compact ? () => 'plan' : resolvePermissionModeForProvider,
  });

  // A newly queued turn is part of the transcript tail. Keep it visible when
  // already following the conversation, without pulling readers off older rows.
  const previousQueuedCountRef = useRef(queuedDrafts.length);
  useEffect(() => {
    const previousCount = previousQueuedCountRef.current;
    previousQueuedCountRef.current = queuedDrafts.length;
    if (!isActive || isUserScrolledUp || queuedDrafts.length <= previousCount) return;
    const frame = requestAnimationFrame(scrollToBottom);
    return () => cancelAnimationFrame(frame);
  }, [isActive, isUserScrolledUp, queuedDrafts.length, scrollToBottom]);

  // Attach each requested passage once; a rerender or collapse must never duplicate context.
  const consumedSideQuotes = useRef(new Set<string>());
  useEffect(() => {
    if (!compact || !quotedSelections?.length) return;
    for (const quote of quotedSelections) {
      if (consumedSideQuotes.current.has(quote.id)) continue;
      consumedSideQuotes.current.add(quote.id);
      addQuotedText(quote.text, quote.source);
    }
    onQuotesConsumed?.();
  }, [compact, quotedSelections, onQuotesConsumed, addQuotedText]);

  // On WebSocket reconnect, request a bounded persisted-tail sync (deferred
  // while Chat is hidden), then re-subscribe — the
  // `chat_subscribed` ack restores or clears the activity indicator, replays
  // missed live events, and re-attaches a still-running stream to this socket.
  const handleWebSocketReconnect = useCallback(async () => {
    if (!isActive || !selectedProject || !selectedSession) return;
    if (sessionStore !== appHistoryStore || !isHubRuntime() || conversation.state === 'stashed' || conversation.state === 'archived') {
      await requestLatestMessages(selectedSession.id, isActive);
    }
    statusCheckSentAtRef.current.set(selectedSession.id, Date.now());
    sendMessage({
      type: 'chat.subscribe',
      sessions: [{
        sessionId: selectedSession.id,
        lastSeq: lastSeqRef.current.get(selectedSession.id) ?? 0,
      }],
    });
  }, [isActive, requestLatestMessages, selectedProject, selectedSession, sendMessage, sessionStore, appHistoryStore, conversation.state]);

  useChatRealtimeHandlers({
    globalStreaming: sessionStore === appHistoryStore,
    enabled: ownsRealtime,
    onlySessionId: compact ? selectedSession?.id : undefined,
    excludedSessionId: compact ? undefined : sideChat.session?.id,
    isActive,
    subscribe,
    provider,
    selectedSession,
    currentSessionId,
    setTokenBudget,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    streamTimerRef,
    accumulatedStreamRef,
    lastSeqRef,
    statusCheckSentAtRef,
    onSessionProcessing,
    onSessionIdle,
    onSessionBackground,
    getSessionActivity,
    onWebSocketReconnect: handleWebSocketReconnect,
    requestLatestMessages,
    sessionStore,
  });

  // Lets other modules (the quick settings Commands tab) hand text to the
  // composer: append it after a separating space, then focus the textarea with
  // the caret at the end once React has rendered the new value.
  // An explicit new-session command should be ready for typing after its composer mounts.
  useEffect(() => {
    if (!isActive || !newSessionTrigger || selectedSession) return;
    const frame=requestAnimationFrame(()=>textareaRef.current?.focus());
    return()=>cancelAnimationFrame(frame);
  }, [isActive,newSessionTrigger,selectedSession,textareaRef]);

  const insertComposerText = useCallback((text: string) => {
    setInput((previous) => {
      const separator = previous && !/\s$/.test(previous) ? ' ' : '';
      return `${previous}${separator}${text}`;
    });
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) {
        return;
      }
      textarea.focus();
      const caretPosition = textarea.value.length;
      textarea.setSelectionRange(caretPosition, caretPosition);
    });
  }, [setInput, textareaRef]);

  usePaletteOpsRegister({ insertComposerText: isActive ? insertComposerText : undefined });

  useEffect(() => {
    return () => {
      resetStreamingState();
    };
  }, [resetStreamingState]);

  /**
   * Branches the conversation into a new session that ends at this message,
   * then opens it. The session being viewed is left exactly as it was.
   */
  // Prevent repeated clicks from submitting concurrent destructive history operations.
  const revertingSessionRef = useRef<string | null>(null);
  const handleRevertFromMessage = useCallback(async (message: ChatMessage) => {
    const sessionId = selectedSession?.id;
    const anchor = message.revertAnchorId;
    if (!sessionId || !anchor || revertingSessionRef.current) return;
    if (!window.confirm('Revert 到这一轮结束？后续对话将从会话中删除，项目文件保持不变。')) return;
    revertingSessionRef.current = sessionId;
    const cacheEpoch = sessionStore.getSessionSlot(sessionId)?._cacheEpoch;
    try {
      const response = await api.revertSession(sessionId, anchor);
      const payload = await response.json();
      if (!response.ok) throw new Error(payload?.message || payload?.error?.message || `HTTP ${response.status}`);
      // The WebSocket notification usually arrived first; never clear a newer run a second time.
      if (sessionStore.getSessionSlot(sessionId)?._cacheEpoch === cacheEpoch) sessionStore.resetHistory(sessionId);
      await sessionStore.fetchFromServer(sessionId);
    } catch (error) {
      window.alert(`Revert 失败：${error instanceof Error ? error.message : String(error)}`);
    } finally { revertingSessionRef.current = null; }
  }, [selectedSession?.id, sessionStore]);

  const handleForkFromMessage = useCallback(async (message: ChatMessage) => {
    const anchorId = message.forkAnchorId;
    const sourceSessionId = selectedSession?.id;
    if (!anchorId || !sourceSessionId) return;

    try {
      const response = await api.forkSession(sourceSessionId, { upToAnchorId: anchorId });
      const payload = await response.json();
      const forkedSessionId = payload?.data?.sessionId;
      if (!response.ok || typeof forkedSessionId !== 'string') {
        throw new Error(payload?.message || `HTTP ${response.status}`);
      }
      onNavigateToSession?.(forkedSessionId);
    } catch (error) {
      console.error('Error forking session:', error);
    }
  }, [onNavigateToSession, selectedSession?.id]);

  const { scheduledMessages, cancel: cancelScheduledMessage } =
    useScheduledMessages(currentSessionId || selectedSession?.id || null, subscribe);

  const permissionContextValue = useMemo(() => ({
    pendingPermissionRequests,
    handlePermissionDecision,
  }), [pendingPermissionRequests, handlePermissionDecision]);

  // Lets markdown image paths in the transcript resolve against this project.
  const markdownWorkspaceValue = useMemo(() => ({
    projectId: selectedProject?.projectId ?? null,
  }), [selectedProject?.projectId]);

  // Lets a workflow card fetch its agents' timelines for this session.
  const transcriptSessionValue = useMemo(() => ({ sessionId: currentSessionId, searchTimestamp: typeof selectedSession?.__searchTargetTimestamp === 'string' ? selectedSession.__searchTargetTimestamp : undefined, reloadHistory: async () => { if(currentSessionId) await sessionStore.refreshLatestFromServer(currentSessionId); } }), [currentSessionId, selectedSession?.__searchTargetTimestamp, sessionStore]);

  // A composer pick becomes the default for new chats and, when a session is
  // open, is recorded against that session so reopening it restores this model.
  const handleSelectComposerModel = useCallback(async (model: string) => {
    try {
      await selectProviderModel(provider, model, currentSessionId || selectedSession?.id || null);
    } catch (error) {
      console.error('Error changing the active session model:', error);
    }
  }, [currentSessionId, provider, selectProviderModel, selectedSession]);

  const handleSelectComposerEffort = useCallback(async (effort: string) => {
    try {
      await selectProviderEffort(provider, effort, currentSessionId || selectedSession?.id || null);
    } catch (error) {
      console.error('Error changing the active session reasoning effort:', error);
    }
  }, [currentSessionId, provider, selectProviderEffort, selectedSession]);

  // A permission prompt takes precedence over the transcript's work status.
  const projectOutgoing = useCallback((rows: typeof chatMessages) => {
    if (!pendingOutgoingMessages.length) return rows;
    const pending = new Map(pendingOutgoingMessages.map(message => [message.realtimeMessageId, message]));
    const projected = rows.map(message => {
      const optimistic = pending.get(message.realtimeMessageId);
      if (!optimistic) return message;
      pending.delete(message.realtimeMessageId);
      return { ...message, delivery: optimistic.delivery };
    });
    return [...projected, ...pending.values()];
  }, [pendingOutgoingMessages]);
  const displayedMessages = useMemo(() => projectOutgoing(chatMessages), [chatMessages, projectOutgoing]);
  const displayedVisibleMessages = useMemo(() => projectOutgoing(visibleMessages), [visibleMessages, projectOutgoing]);
  const displayedQueuedDrafts = useMemo(() => {
    if (!pendingOutgoingQueuedDrafts.length) return queuedDrafts;
    const waiting = new Map(pendingOutgoingQueuedDrafts.map(draft => [draft.id, draft]));
    const confirmed = queuedDrafts.map(draft => { const local = waiting.get(draft.id); waiting.delete(draft.id); return local ? { ...draft, delivery: local.delivery } : draft; });
    return [...confirmed, ...waiting.values()];
  }, [queuedDrafts, pendingOutgoingQueuedDrafts]);
  const latestGoalReply = useMemo(() => {
    for (let index = displayedMessages.length - 1; index >= 0; index--) {
      const message = displayedMessages[index];
      if (message.type === 'assistant' && !message.isTaskNotification && message.content) return message.content;
    }
    return '';
  }, [displayedMessages]);
  const goalInterrupted = useMemo(() => {
    for (let index = displayedMessages.length - 1; index >= 0; index--) {
      const message = displayedMessages[index];
      if (message.delivery) continue;
      if (message.isTaskNotification && /^Turn (interrupted|aborted\b)/.test(message.content || '')) return true;
      // A later real input/output supersedes an older interrupted turn.
      if (!message.isTaskNotification && (message.type === 'user' || message.type === 'assistant')) return false;
    }
    return false;
  }, [displayedMessages]);
  const goalRunning = Boolean(sessionActivity);
  const goalStatusContent = useMemo(() => <GoalStatusBanner sessionId={currentSessionId || selectedSession?.id || null} enabled={isActive && provider === 'codex' && !compact} running={goalRunning} interrupted={goalInterrupted} latestReply={latestGoalReply} readOnly={conversation.readOnly} onStop={handleAbortSession} onExplain={() => textareaRef.current?.focus()} />, [currentSessionId, selectedSession?.id, isActive, provider, compact, goalRunning, goalInterrupted, latestGoalReply, conversation.readOnly, handleAbortSession, textareaRef]);
  const hasActivityIndicator = Boolean(sessionActivity && pendingPermissionRequests.length === 0);

  const selectedProviderLabel =
    provider === 'cursor'
      ? t('messageTypes.cursor')
      : provider === 'codex'
        ? t('messageTypes.codex')
        : provider === 'opencode'
            ? t('messageTypes.opencode', { defaultValue: 'OpenCode' })
          : t('messageTypes.claude');

  const renderedHistoryRevision = sessionStore.getSessionSlot(selectedSession?.id || currentSessionId || '')?.historyRevision;
  const renderedHubCursor = sessionStore.getSessionSlot(selectedSession?.id || currentSessionId || '')?.hubSync?.cursor ?? 0;
  useEffect(() => {
    const id=selectedSession?.id||currentSessionId;
    if(id&&(!isActive||isUserScrolledUp))window.dispatchEvent(new CustomEvent('cloudcli:transcript-visible',{detail:{sessionId:id,ready:false}}));
  },[selectedSession?.id,currentSessionId,isActive,isUserScrolledUp]);
  const reportTranscriptReady = useCallback(() => {
    handleTranscriptReady();
    const id = selectedSession?.id || currentSessionId;
    if (!id || !isActive || compact || isUserScrolledUp) return;
    window.dispatchEvent(new CustomEvent('cloudcli:transcript-visible', { detail: {
      sessionId:id, backendId:getHubResourceBackend('session',id) ?? selectedProject?.__hubBackendId ?? '', cursor:renderedHubCursor, historyRevision:renderedHistoryRevision,
    } }));
  }, [handleTranscriptReady, selectedSession?.id, currentSessionId, isActive, compact, isUserScrolledUp, renderedHubCursor, renderedHistoryRevision, selectedProject?.__hubBackendId]);

  if (!selectedProject) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-center text-muted-foreground">
          <p className="text-sm">
            {t('projectSelection.startChatWithProvider', {
              provider: selectedProviderLabel,
              defaultValue: 'Select a project to start chatting with {{provider}}',
            })}
          </p>
        </div>
      </div>
    );
  }



  return (
    <QuestionAnswerContext.Provider value={conversation.readOnly ? null : answerQuestion}>
    <PermissionContext.Provider value={permissionContextValue}>
      <div className="relative flex h-full min-h-0 min-w-0">
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
        <MarkdownWorkspaceContext.Provider value={markdownWorkspaceValue}>
          <TranscriptSessionContext.Provider value={transcriptSessionValue}>
            <ChatMessagesPane
              onTranscriptReady={reportTranscriptReady}
              onQuoteSelection={isActive && !compact && !conversation.readOnly ? addQuotedText : undefined}
              onSideChatSelection={isActive && !compact && selectedSession && !sideChat.closing && (provider === 'codex' || provider === 'claude') ? sideChat.addSelection : undefined}
              scrollContainerRef={scrollContainerRef}
              // Not redundant with the `scroll` listener. A first page is 100 rows,
              // tool results fold into their calls, and the "load earlier" link is
              // hidden while more pages exist — so a short transcript is often not
              // scrollable at all and never emits `scroll`. Wheel and touch are
              // then the only way to reach the top pager or the "load all" overlay.
              onWheel={handleScrollIntent}
              onTouchMove={handleScrollIntent}
              isLoadingSessionMessages={isLoadingSessionMessages}
              sessionHistoryStatus={sessionHistoryStatus}
              sessionHistoryErrorCode={sessionHistoryErrorCode}
              historyProgress={sessionHistoryProgress}
              stableLayout={hasFullHistoryOutline}
              onRetrySessionHistory={retrySessionHistory}
              activity={isActive && hasActivityIndicator ? sessionActivity : null}
              chatMessages={displayedMessages}
              selectedSession={selectedSession}
              currentSessionId={currentSessionId}
              provider={provider}
              tasksEnabled={tasksEnabled}
              isTaskMasterInstalled={isTaskMasterInstalled}
              onShowAllTasks={onShowAllTasks}
              setInput={setInput}
              isLoadingMoreMessages={isLoadingMoreMessages}
              hasMoreMessages={hasMoreMessages}
              totalMessages={totalMessages}
              sessionMessagesCount={chatMessages.length}
              visibleMessageCount={visibleMessageCount}
              visibleMessages={displayedVisibleMessages}
              queuedDrafts={displayedQueuedDrafts}
              canSteerQueuedDrafts={provider === 'codex' && codexAppServerEnabled && isProcessing}
              onEditQueuedDraft={editQueuedDraft}
              onDeleteQueuedDraft={deleteQueuedDraft}
              onReorderQueuedDraft={reorderQueuedDraft}
              onSteerQueuedDraft={steerQueuedDraft}
              loadEarlierMessages={loadEarlierMessages}
              revealMessage={revealMessage}
              backgroundTasks={sessionActivity?.tasks}
              sendMessage={sendMessage}
              loadAllMessages={loadAllMessages}
              allMessagesLoaded={allMessagesLoaded}
              isLoadingAllMessages={isLoadingAllMessages}
              loadAllJustFinished={loadAllJustFinished}
              showLoadAllOverlay={showLoadAllOverlay}
              createDiff={createDiff}
              onFileOpen={onFileOpen}
              showRawParameters={showRawParameters}
              showThinking={showThinking}
              selectedProject={selectedProject}
              // Editing replaces the turn and everything after it, so it is only
              // offered when the session is idle — a half-truncated transcript with
              // a live stream writing into it is not recoverable.
              onEditMessage={!compact && supportsMessageEditing && !isProcessing && !conversation.readOnly ? beginEditMessage : undefined}
              onForkFromMessage={!compact && supportsSessionForking ? handleForkFromMessage : undefined}
              onRevertFromMessage={!compact && provider === 'codex' ? handleRevertFromMessage : undefined}
              onLoadFullTranscript={loadFullTranscript}
            />
          </TranscriptSessionContext.Provider>
        </MarkdownWorkspaceContext.Provider>

        <div className="mx-auto w-full max-w-[54.25rem] shrink-0 pl-4 pr-8">{goalStatusContent}</div>
        <div className="relative flex-shrink-0">
          {isUserScrolledUp && chatMessages.length > 0 && (
            <div className="pointer-events-none absolute -top-11 left-0 right-0 z-20 flex justify-center">
              <button
                type="button"
                onClick={scrollToBottomAndReset}
                aria-label={t('input.scrollToBottom', { defaultValue: 'Scroll to bottom' })}
                className="pointer-events-auto flex h-8 w-8 items-center justify-center rounded-full border border-border/50 bg-card text-muted-foreground shadow-sm transition-all duration-200 hover:bg-accent hover:text-foreground"
                title={t('input.scrollToBottom', { defaultValue: 'Scroll to bottom' })}
              >
                <ArrowDownIcon className="h-4 w-4" aria-hidden />
              </button>
            </div>
          )}

          {conversation.state === 'archived' ? (
            <div role="status" className="px-4 py-3 text-center text-sm text-muted-foreground">
              {t('input.archivedReadOnly', { defaultValue: '此会话已归档，移至 Active 后可继续对话。' })}
            </div>
          ) : <ChatComposer
          compact={compact}
          sendDisabled={conversation.readOnly}
          pendingPermissionRequests={pendingPermissionRequests}
          handlePermissionDecision={handlePermissionDecision}
          handleGrantToolPermission={handleGrantToolPermission}
          isLoading={isProcessing}
          canSteer={provider === 'codex' && codexAppServerEnabled}
          codexEnterQueues={codexEnterQueues}
          onAbortSession={handleAbortSession}
          permissionMode={permissionMode}
          availablePermissionModes={availablePermissionModes}
          onSelectPermissionMode={selectPermissionMode}
          providerLabel={selectedProviderLabel}
          effort={currentProviderEffort}
          availableEffortOptions={currentProviderEffortOptions}
          onSelectEffort={handleSelectComposerEffort}
          model={currentProviderModel}
          availableModelOptions={currentProviderModelOptions}
          modelAvailable={Boolean(selectedSession?.id || currentSessionId || currentProviderModelOptions.some((option) => option.value === currentProviderModel))}
          onSelectModel={handleSelectComposerModel}
          modelsLoading={providerModelsLoading}
          tokenBudget={tokenBudget}
          onShowTokenUsage={showCostModal}
          isEditingSentMessage={Boolean(editingAnchorId)}
          onCancelEditMessage={cancelEditMessage}
          scheduledMessages={scheduledMessages}
          onCancelScheduledMessage={cancelScheduledMessage}
          onToggleCommandMenu={handleToggleCommandMenu}
          onSubmit={handleSubmit}
          isDragActive={isDragActive}
          backgroundSendPrompt={backgroundSendPrompt}
          onResolveBackgroundSendPrompt={resolveBackgroundSendPrompt}
          attachedFiles={attachedFiles}
          onRemoveAttachment={(index) =>
            setAttachedFiles((previous) =>
              previous.filter((_, currentIndex) => currentIndex !== index),
            )
          }
          fileErrors={fileErrors}
          isUploadingAttachments={isUploadingAttachments}
          isSubmittingGoal={isSubmittingGoal}
          onDismissAttachmentErrors={clearAttachmentErrors}
          showFileDropdown={showFileDropdown}
          filteredFiles={filteredFiles}
          selectedFileIndex={selectedFileIndex}
          onSelectFile={selectFile}
          filteredCommands={filteredCommands}
          selectedCommandIndex={selectedCommandIndex}
          onCommandSelect={handleCommandSelect}
          onCloseCommandMenu={resetCommandMenuState}
          isCommandMenuOpen={showCommandMenu}
          frequentCommands={commandQuery ? [] : frequentCommands}
          getRootProps={getRootProps as (...args: unknown[]) => Record<string, unknown>}
          getInputProps={getInputProps as (...args: unknown[]) => Record<string, unknown>}
          openAttachmentPicker={openAttachmentPicker}
          inputHighlightRef={inputHighlightRef}
          renderInputWithMentions={renderInputWithMentions}
          textareaRef={textareaRef}
          input={input}
          onVoiceTranscript={handleVoiceTranscript}
          onInputChange={handleInputChange}
          onTextareaClick={handleTextareaClick}
          onTextareaKeyDown={handleKeyDown}
          onTextareaPaste={handlePaste}
          onTextareaScrollSync={syncInputOverlayScroll}
          onTextareaInput={handleTextareaInput}
          placeholder={t('input.placeholder', { provider: selectedProviderLabel })}
          isTextareaExpanded={isTextareaExpanded}
        />}
        </div>
      </div>

      {!compact && (sideChat.session || sideChat.creating || sideChat.error) && <SideChatPanel open={sideChat.open && isActive} onOpenChange={sideChat.setOpen} creating={sideChat.creating} closing={sideChat.closing} onClose={sideChat.close} error={sideChat.error} onRetry={() => { void sideChat.addSelection(''); }}>
        {sideChat.session && <MemoChatInterface key={sideChat.session.id} compact compactModel={sideChat.model} isActive={isActive && sideChat.open}
          ownsRealtime={ownsRealtime} selectedProject={selectedProject} selectedSession={sideChat.session} ws={ws} sendMessage={sendMessage}
          showRawParameters={showRawParameters} showThinking={showThinking} sendByCtrlEnter={sendByCtrlEnter}
          quotedSelections={sideChat.quotes} onQuotesConsumed={sideChat.consumeQuotes} />}
      </SideChatPanel>}
      </div>
      <CommandResultModal
        payload={commandModalPayload}
        onClose={closeCommandModal}
        providerModelCatalog={providerModelCatalog}
        providerModelActions={providerModelActions}
        activeProvider={provider}
        activeProviderModel={currentProviderModel}
        currentSessionId={currentSessionId || selectedSession?.id || null}
        onSelectProviderModel={selectProviderModel}
      />
    </PermissionContext.Provider>
    </QuestionAnswerContext.Provider>
  );
}

const MemoChatInterface = React.memo(ChatInterface);

/** Workspace keeps the old chat mounted until the next session is ready to commit. */
function ResponsiveChatInterface(props: ChatInterfaceProps) {
  const scope = `${props.selectedProject?.projectId ?? ''}:${props.selectedSession?.id ?? ''}:${props.newSessionTrigger ?? 0}`;
  return <DeferredSessionView viewKey={scope}>
    <MemoChatInterface {...props} key={`${props.selectedProject?.projectId ?? ''}:new-${props.newSessionTrigger ?? 0}`} />
  </DeferredSessionView>;
}

export default React.memo(ResponsiveChatInterface);
