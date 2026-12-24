import { MessagesSquare, Quote, Copy, Pencil, Undo2, GitBranch, ListCollapse, ChevronRightIcon, GitBranchIcon, PencilIcon, Undo2Icon } from 'lucide-react';
import { memo, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { MessageDeliveryStatus } from '@/modules/chat/transcript/MessageDeliveryStatus';
import { AsyncQuestions } from '@/modules/chat/transcript/AsyncQuestions';
import { LazyHistoryToolGroup, LiveHistoryToolGroup } from '@/modules/chat/transcript/LazyHistoryToolGroup';
import ToolGroupContainer from '@/modules/chat/transcript/ToolGroupContainer';
import { groupConsecutiveTools, isToolGroupItem } from '@/modules/chat/utils/toolGrouping';
import { PROVIDER_LABELS } from '@/shared/constants';
import { copyTextToClipboard, formatDateTime24, formatDuration, readChatSelectionText } from '@/shared/utils';
import { useOptionalAuth } from '@/modules/auth';
import { useMessageSendAnimation } from '@/modules/chat/context/MessageSendAnimationContext';
import { useIsExportingTranscript } from '@/modules/chat/context/TranscriptRenderContext';
import { SubagentPanel, ToolErrorDisplay, ToolRenderer, WorkflowPanel, shouldHideToolResult } from '@/modules/chat/tools';
import ChatMessageFiles from '@/modules/chat/transcript/ChatMessageFiles';
import ChatMessageImages from '@/modules/chat/transcript/ChatMessageImages';
import { LongUserMessage } from '@/modules/chat/transcript/LongUserMessage';
import { Markdown } from '@/modules/chat/transcript/Markdown';
import { MemoryCitations } from '@/modules/chat/transcript/MemoryCitations';
import MessageCopyControl from '@/modules/chat/transcript/MessageCopyControl';
import MessageModelLabel from '@/modules/chat/transcript/MessageModelLabel';
import MessageSpeakControl from '@/modules/chat/transcript/MessageSpeakControl';
import { Reasoning, ReasoningContent, ReasoningTrigger } from '@/modules/chat/transcript/Reasoning';
import StreamingMarkdown from '@/modules/chat/transcript/StreamingMarkdown';
import { formatUsageLimitText, stripProposedPlanEnvelope } from '@/modules/chat/utils/chatFormatting';
import type { ChatMessage, DiffLine, LLMProvider, Project } from '@/shared/types';
import { AccountAvatar, useAppContextMenu } from '@/shared/ui';

type MessageComponentProps = {
  expandToolDetails?: boolean;
  message: ChatMessage;
  prevMessage: ChatMessage | null;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  showRawParameters?: boolean;
  showThinking?: boolean;
  selectedProject?: Project | null;
  provider: LLMProvider | string;
  /**
   * Loads this message back into the composer to be replaced. Absent when the
   * provider cannot re-run a conversation from a chosen point, which is what
   * hides the affordance rather than showing one that would fail.
   */
  onEditMessage?: (message: ChatMessage) => void;
  /**
   * Branches the conversation into a new session ending at this message.
   * Absent when the provider cannot copy a transcript prefix.
   */
  onForkFromMessage?: (message: ChatMessage) => void;
  /** Turns the current text selection into an attachment for the composer. */
  onQuoteSelection?: (text: string) => void;
  /** Opens an independent side conversation with selected context. */
  onSideChatSelection?: (text: string) => void;
  /** Deletes later Codex turns without changing files. */
  onRevertFromMessage?: (message: ChatMessage) => void;
};

function getUpdateToolKey(message: ChatMessage): string {
  return String(message.toolId || message.timestamp || message.toolName);
}

const COPY_HIDDEN_TOOL_NAMES = new Set(['Bash', 'Edit', 'Write', 'ApplyPatch']);

/**
 * Rendered by chat's ChatMessagesPane and ToolGroupContainer to draw one
 * transcript entry — user turn, assistant turn, or a tool call and its result.
 */
const MessageComponent = memo(({ expandToolDetails, message, prevMessage, createDiff, onFileOpen, showRawParameters, showThinking, selectedProject, provider, onEditMessage, onForkFromMessage, onRevertFromMessage, onQuoteSelection, onSideChatSelection }: MessageComponentProps) => {
  const openContextMenu = useAppContextMenu();
  const { t } = useTranslation('chat');
  const account = useOptionalAuth()?.user;
  const senderName = message.sender?.username?.trim() || null;
  const senderAvatar = message.sender && message.sender.userId === String(account?.id) ? account?.avatar : undefined;
  const providerName = PROVIDER_LABELS[provider as LLMProvider] ?? t('message.assistantSender', 'Assistant');
  const isGrouped = prevMessage && prevMessage.type === message.type &&
    ((prevMessage.type === 'assistant') ||
      (prevMessage.type === 'user') ||
      (prevMessage.type === 'tool') ||
      (prevMessage.type === 'error'));
  const messageRef = useRef<HTMLDivElement | null>(null);
  const userCopyContent = String(message.content || '');
  // Compact the gateway's legacy Goal preamble without rewriting stored text or copy/edit payloads.
  const userDisplayContent = provider === 'codex' && message.type === 'user'
    ? userCopyContent.replace(/^启动 Codex 原生 Goal：[ \t]*\r?\n/, '/goal ')
    : userCopyContent;
  const formattedMessageContent = useMemo(
    () => {
      const content = formatUsageLimitText(String(message.content || ''));
      return provider === 'codex' && message.type === 'assistant' && !message.isThinking
        ? stripProposedPlanEnvelope(content)
        : content;
    },
    [message.content, message.isThinking, message.type, provider]
  );
  const assistantCopyContent = message.isToolUse
    ? String(message.displayText || message.content || '')
    : formattedMessageContent;
  const isCommandOrFileEditToolResponse = Boolean(
    message.isToolUse && COPY_HIDDEN_TOOL_NAMES.has(String(message.toolName || ''))
  );
  // Copy and speak are affordances for a live conversation. In an exported
  // document there is nothing to click, and rendering them statically would
  // also pull in browser-only voice state that a document render has no
  // provider for.
  const isExporting = useIsExportingTranscript();
  const sendAnimationRef = useMessageSendAnimation(userCopyContent, message.type === 'user' && !isExporting, message.timestamp);
  // Once opened, retain completed work so both collapse directions can animate.
  const [isCodexWorkExpanded, setIsCodexWorkExpanded] = useState(false);
  // Closed historical updates need no initial Markdown DOM; retain it once
  // opened so collapse animations and nested tool expansion state survive.
  const [hasMountedCodexWork,setHasMountedCodexWork]=useState(false);
  const codexWorkId = useId();
  const showCodexWork = isExporting || isCodexWorkExpanded;
  const shouldShowUserCopyControl = !isExporting && message.type === 'user' && userCopyContent.trim().length > 0;
  const shouldShowAssistantCopyControl = !isExporting &&
    message.type === 'assistant' &&
    assistantCopyContent.trim().length > 0 &&
    !isCommandOrFileEditToolResponse &&
    !message.isThinking;


  const formattedTime = useMemo(() => formatDateTime24(new Date(message.timestamp), { hour: '2-digit', minute: '2-digit', second: '2-digit' }), [message.timestamp]);
  const shouldHideThinkingMessage = Boolean(message.isThinking && !showThinking);

  if(message.historyToolDetail){
    return <LiveHistoryToolGroup messages={[message]} createDiff={createDiff} onFileOpen={onFileOpen} showRawParameters={showRawParameters} showThinking={showThinking} selectedProject={selectedProject} provider={provider} />;
  }
  if (message.historyToolGroup) {
    return <LazyHistoryToolGroup group={message.historyToolGroup} createDiff={createDiff} onFileOpen={onFileOpen} showRawParameters={showRawParameters} showThinking={showThinking} selectedProject={selectedProject} provider={provider} />;
  }

  if (shouldHideThinkingMessage) {
    return null;
  }

  return (
    <div
      ref={messageRef}
      onContextMenu={isExporting ? undefined : (event) => {
        const selectedText = readChatSelectionText();
        openContextMenu(event, [
        ...(onSideChatSelection && selectedText.trim() ? [{ icon: MessagesSquare, key: 'side-chat-selection', label: '添加到侧聊', onSelect: () => onSideChatSelection(selectedText) }] : []),
        ...(onQuoteSelection && selectedText.trim() ? [{ icon: Quote, key: 'quote-selection', label: '添加到问题', onSelect: () => onQuoteSelection(selectedText) }] : []),
        { icon: Copy, key: 'copy-message', label: message.isToolUse ? '复制工具内容' : '复制消息', onSelect: async () => { if (!await copyTextToClipboard(message.type === 'user' ? userCopyContent : assistantCopyContent)) throw new Error('复制失败'); } },
        ...(message.type === 'user' && onEditMessage && message.transcriptAnchorId ? [{ icon: Pencil, key: 'edit', label: '编辑并重新发送…', onSelect: () => onEditMessage(message) }] : []),
        ...(shouldShowAssistantCopyControl && onRevertFromMessage && message.revertAnchorId ? [{ icon: Undo2, key: 'revert', label: 'Revert 至本轮结束…', onSelect: () => onRevertFromMessage(message) }] : []),
        ...(shouldShowAssistantCopyControl && onForkFromMessage && message.forkAnchorId ? [{ icon: GitBranch, key: 'fork', label: '分叉至本轮结束…', onSelect: () => onForkFromMessage(message) }] : []),
        ...(message.codexUpdates ? [{ icon: ListCollapse, key: 'updates', label: showCodexWork ? '收起更新内容' : '展开更新内容', onSelect: () => setIsCodexWorkExpanded(!showCodexWork) }] : []),
      ]);
      }}
      data-message-timestamp={message.timestamp || undefined}
      className={`chat-message ${message.type} ${isGrouped ? 'grouped' : ''} ${message.type === 'user' ? 'flex justify-end px-3 sm:px-0' : 'px-3 sm:px-0'}`}
    >
      {message.codexUpdates ? (
        <div className="w-full text-sm">
          <button
            type="button"
            aria-expanded={showCodexWork}
            aria-controls={codexWorkId}
            onClick={() => {setHasMountedCodexWork(true);setIsCodexWorkExpanded((expanded) => !expanded);}}
            className="flex w-full cursor-pointer items-center gap-2 border-b border-border/70 pb-2 text-left text-muted-foreground hover:text-foreground"
          >
            <span>{t('codex.workedFor', {
              duration: message.codexWorkDurationMs === undefined ? '—' : formatDuration(message.codexWorkDurationMs),
              defaultValue: 'Worked for {{duration}}',
            })}</span>
            <ChevronRightIcon className={`h-4 w-4 transition-transform duration-300 motion-reduce:transition-none ${showCodexWork ? 'rotate-90' : ''}`} />
          </button>
          <div
            id={codexWorkId}
            aria-hidden={!showCodexWork}
            {...(!showCodexWork ? { inert: '' } : {})}
            className={`grid transition-[grid-template-rows,opacity] duration-300 ease-in-out motion-reduce:transition-none ${showCodexWork ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'}`}
          >
            <div className="min-h-0 overflow-hidden">
              <div className="space-y-4 py-4">
                {(isExporting||hasMountedCodexWork) && groupConsecutiveTools(message.codexUpdates, Boolean(showThinking)).map((update, index) => isToolGroupItem(update) ? (
                  <ToolGroupContainer key={`group-${index}`} group={update} prevMessage={null} createDiff={createDiff}
                    getMessageKey={getUpdateToolKey} onFileOpen={onFileOpen} showRawParameters={showRawParameters}
                    showThinking={showThinking} selectedProject={selectedProject} provider={provider} />
                ) : (
                  <div key={`${String(update.timestamp)}-${index}`}>
                    {update.isToolUse ? (
                      <MessageComponent
                        message={update}
                        prevMessage={update}
                        createDiff={createDiff}
                        onFileOpen={onFileOpen}
                        showRawParameters={showRawParameters}
                        showThinking={showThinking}
                        selectedProject={selectedProject}
                        provider={provider}
                      />
                    ) : update.isThinking ? (
                      showThinking && <Markdown className="prose prose-sm max-w-none font-serif text-muted-foreground dark:prose-invert">{update.content || ''}</Markdown>
                    ) : (
                      <Markdown className="prose prose-sm max-w-none font-serif dark:prose-invert">{update.content || ''}</Markdown>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      ) : message.type === 'user' ? (
        /* User turn on the right: claude.ai-style attachment cards above the bubble */
        <div className="flex w-full items-start gap-2 sm:w-auto sm:max-w-[85%] md:max-w-md lg:max-w-lg xl:max-w-xl">
          <div ref={sendAnimationRef} className="flex min-w-0 flex-1 flex-col items-end gap-2 sm:flex-initial">
            {message.images && message.images.length > 0 && (
              <ChatMessageImages
                images={message.images}
                projectId={selectedProject?.projectId}
              />
            )}
            {message.files && message.files.length > 0 && (
              <ChatMessageFiles files={message.files} projectId={selectedProject?.projectId} />
            )}
            {userCopyContent.trim().length > 0 || (!message.images?.length && !message.files?.length) ? (
              <div className="group max-w-full rounded-2xl rounded-br-md border border-border/60 bg-muted/60 px-3 py-2 text-foreground shadow-sm dark:bg-gray-800/60 sm:px-4">
                <LongUserMessage content={userDisplayContent} />
                <div className="mt-1 flex items-center justify-end gap-1 text-xs text-muted-foreground">
                  {onEditMessage && message.transcriptAnchorId && (
                    <button
                      type="button"
                      onClick={() => onEditMessage(message)}
                      title={t('message.editAndResend')}
                      aria-label={t('message.editAndResend')}
                      className="rounded p-1 opacity-0 transition-opacity hover:bg-muted focus-visible:opacity-100 group-hover:opacity-100"
                    >
                      <PencilIcon className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {shouldShowUserCopyControl && (
                    <MessageCopyControl content={userCopyContent} messageType="user" />
                  )}
                  <MessageDeliveryStatus delivery={message.delivery} />
                  <span>{formattedTime}</span>
                </div>
              </div>
            ) : (
              /* Attachment-only turn: no text bubble, but the timestamp still shows */
              <div className="flex items-center justify-end gap-1 text-xs text-muted-foreground">
                <MessageDeliveryStatus delivery={message.delivery} />
                <span>{formattedTime}</span>
              </div>
            )}
          </div>
          {senderName && <div data-message-send-identity className="flex max-w-20 shrink-0 flex-col items-center gap-1 pt-0.5">
            <AccountAvatar username={senderName} avatar={senderAvatar} className="h-8 w-8 text-sm" />
            <span className="max-w-20 truncate text-center text-[11px] text-muted-foreground" title={senderName}>{senderName}</span>
          </div>}
        </div>
      ) : message.compact ? (
        /* A compaction: one row, its numbers, and its summary folded into it */
        <div className="w-full">
          <div className="flex items-center gap-2 py-0.5">
            <span
              className={`inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full ${
                message.compact.phase === 'running'
                  ? 'animate-pulse bg-amber-400 dark:bg-amber-500'
                  : message.compact.phase === 'failed'
                    ? 'bg-red-400 dark:bg-red-500'
                    : 'bg-gray-400 dark:bg-gray-500'
              }`}
            />
            <span className="text-xs text-gray-500 dark:text-gray-400">
              {message.content || t('chat:misc.compacted', 'Compacted')}
            </span>
          </div>
          {message.compactSummary && (
            <details className="ml-3.5 mt-0.5">
              <summary className="cursor-pointer text-xs text-gray-500 hover:text-foreground dark:text-gray-400">
                {t('chat:misc.compactionSummary', 'full summary')}
              </summary>
              <div className="mt-1">
                <Markdown className="prose prose-sm prose-gray max-w-none font-serif dark:prose-invert">
                  {message.compactSummary}
                </Markdown>
              </div>
            </details>
          )}
        </div>
      ) : message.isTaskNotification ? (
        /* Compact task notification on the left */
        <div className="w-full">
          <div className="flex items-center gap-2 py-0.5">
            <span className={`inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full ${message.taskNotificationStatus === 'completed' ? 'bg-green-400 dark:bg-green-500' : 'bg-amber-400 dark:bg-amber-500'}`} />
            <span className="text-xs text-gray-500 dark:text-gray-400">{message.content}</span>
          </div>
        </div>
      ) : (
        /* Claude/Error/Tool messages on the left */
        <div className="w-full">
          {!isGrouped && (message.type === 'error' || message.type === 'tool') && (
            <div className="mb-2 flex items-center space-x-3">
              <div className={`flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full text-sm text-white ${message.type === 'error' ? 'bg-red-600' : 'bg-gray-600 dark:bg-gray-700'}`}>
                {message.type === 'error' ? '!' : '🔧'}
              </div>
              <div className="text-sm font-medium text-gray-900 dark:text-white">{message.type === 'error' ? t('messageTypes.error') : t('messageTypes.tool')}</div>
            </div>
          )}

          <div className="w-full">
            {message.isToolUse && message.toolName === 'Workflow' ? (
              /* A workflow launch owns its whole card too. The anchor is what
                 the background-tasks strip scrolls to. */
              <div id={`tool-result-${message.toolId}`} className="scroll-mt-4">
                <WorkflowPanel
                  toolInput={message.toolInput}
                  toolResult={message.toolResult}
                  workflow={message.workflow}
                  taskStatus={message.taskStatus}
                  onFileOpen={onFileOpen}
                  createDiff={createDiff}
                  selectedProject={selectedProject}
                />
              </div>
            ) : message.isSubagentContainer ? (
              /* A spawned agent owns its whole card — header, timeline and
                 result — so it never goes through the tool input/result pair. */
              <div id={`tool-result-${message.toolId}`} className="scroll-mt-4">
                <SubagentPanel
                  toolInput={message.toolInput}
                  toolResult={message.toolResult}
                  subagent={message.subagent}
                  taskStatus={message.taskStatus}
                  activity={message.subagentActivity}
                  onFileOpen={onFileOpen}
                  createDiff={createDiff}
                  selectedProject={selectedProject}
                />
              </div>
            ) : message.isToolUse ? (
              <>
                <div className="flex flex-col">
                  <div className="flex flex-col">
                    <Markdown className="prose prose-sm max-w-none font-serif dark:prose-invert">
                      {String(message.displayText || '')}
                    </Markdown>
                  </div>
                </div>

                {message.toolInput && (
                  // Bash draws its output inside this row rather than in the
                  // result section below, so for a backgrounded command this is
                  // the row the background-tasks strip scrolls to.
                  <div id={message.toolName === 'Bash' ? `tool-result-${message.toolId}` : undefined} className="scroll-mt-4">
                    <ToolRenderer
                      defaultOpenOverride={expandToolDetails}
                      toolName={message.toolName || 'UnknownTool'}
                      toolInput={message.toolInput}
                      toolResult={message.toolResult}
                      toolId={message.toolId}
                      mode="input"
                      onFileOpen={onFileOpen}
                      createDiff={createDiff}
                      selectedProject={selectedProject}
                      showRawParameters={showRawParameters}
                      rawToolInput={typeof message.toolInput === 'string' ? message.toolInput : undefined}
                      toolStatus={message.toolStatus}
                    />
                  </div>
                )}

                {/* Tool Result Section — Bash renders its output inside the command row above. */}
                {message.toolResult && message.toolName !== 'Bash' && !shouldHideToolResult(message.toolName || 'UnknownTool', message.toolResult) && (
                  message.toolResult.isError ? (
                    // Error results — collapsed red row that expands to the content
                    <div id={`tool-result-${message.toolId}`} className="scroll-mt-4">
                      <ToolErrorDisplay
                        defaultOpen={expandToolDetails}
                        label={t('messageTypes.error')}
                        content={String(message.toolResult.content || '')}
                      />
                    </div>
                  ) : (
                    // Non-error results - route through ToolRenderer (single source of truth)
                    <div id={`tool-result-${message.toolId}`} className="scroll-mt-4">
                      <ToolRenderer
                      defaultOpenOverride={expandToolDetails}
                        toolName={message.toolName || 'UnknownTool'}
                        toolInput={message.toolInput}
                        toolResult={message.toolResult}
                        toolId={message.toolId}
                        mode="result"
                        onFileOpen={onFileOpen}
                        createDiff={createDiff}
                        selectedProject={selectedProject}
                      />
                    </div>
                  )
                )}
              </>
            ) : message.isThinking ? (
              /* Thinking messages — Reasoning component (ai-elements pattern) */
              <Reasoning defaultOpen={isExporting}>
                <ReasoningTrigger />
                <ReasoningContent>
                  <Markdown className="prose prose-sm prose-gray max-w-none font-serif dark:prose-invert">
                    {message.content}
                  </Markdown>
                  {!isExporting && (
                    <div className="mt-3 flex items-center text-[11px]">
                      <MessageCopyControl content={String(message.content || '')} messageType="assistant" />
                    </div>
                  )}
                </ReasoningContent>
              </Reasoning>
            ) : (
              <div dir="auto" className="text-sm text-gray-700 dark:text-gray-300">
                {/* Reasoning accordion */}
                {showThinking && message.reasoning && (
                  <Reasoning className="mb-3" defaultOpen={false}>
                    <ReasoningTrigger />
                    <ReasoningContent>
                      <div className="whitespace-pre-wrap">
                        {message.reasoning}
                      </div>
                    </ReasoningContent>
                  </Reasoning>
                )}

                {(() => {
                  const content = formattedMessageContent;

                  // Detect if content is pure JSON (starts with { or [)
                  const trimmedContent = content.trim();
                  if ((trimmedContent.startsWith('{') || trimmedContent.startsWith('[')) &&
                    (trimmedContent.endsWith('}') || trimmedContent.endsWith(']'))) {
                    try {
                      const parsed = JSON.parse(trimmedContent);
                      const formatted = JSON.stringify(parsed, null, 2);

                      return (
                        <div className="my-2">
                          <div className="mb-2 flex items-center gap-2 text-sm text-muted-foreground">
                            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
                            </svg>
                            <span className="font-medium">{t('json.response')}</span>
                          </div>
                          <div className="overflow-hidden rounded-lg border border-border bg-muted">
                            <pre className="overflow-x-auto p-4">
                              <code className="block whitespace-pre font-mono text-sm text-foreground">
                                {formatted}
                              </code>
                            </pre>
                          </div>
                        </div>
                      );
                    } catch {
                      // Not valid JSON, fall through to normal rendering
                    }
                  }

                  // Normal rendering for non-JSON content
                  // One component for both states on purpose: swapping element
                  // types here remounted the whole reply the instant it finished.
                  return message.type === 'assistant' && Array.isArray(message.codexQuestions) && message.codexQuestions.length > 0 ? (
                    <AsyncQuestions questions={message.codexQuestions} />
                  ) : message.type === 'assistant' ? (
                    <StreamingMarkdown
                      content={content}
                      isStreaming={Boolean(message.isStreaming)}
                      className="prose prose-sm prose-gray max-w-none font-serif dark:prose-invert"
                    />
                  ) : (
                    <div className="whitespace-pre-wrap">
                      {content}
                    </div>
                  );
                })()}
              </div>
            )}

            {/* Outside the branches on purpose: a provider can cite memory on a
                plain reply or on the plan card it turned that reply into. */}
            {Array.isArray(message.memoryCitations) && message.memoryCitations.length > 0 && (
              <MemoryCitations citations={message.memoryCitations} />
            )}

            {(shouldShowAssistantCopyControl || !isGrouped || message.type === 'assistant') && (
              <div className="mt-1 flex w-full items-center gap-2 text-[11px] text-gray-400 dark:text-gray-500">
                {shouldShowAssistantCopyControl && (
                  <MessageCopyControl content={assistantCopyContent} messageType="assistant" />
                )}
                {shouldShowAssistantCopyControl && (
                  <MessageSpeakControl content={assistantCopyContent} />
                )}
                {shouldShowAssistantCopyControl && onForkFromMessage && message.forkAnchorId && (
                  <button
                    type="button"
                    onClick={() => onForkFromMessage(message)}
                    title={t('message.forkFromHere')}
                    aria-label={t('message.forkFromHere')}
                    className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <GitBranchIcon className="h-3.5 w-3.5" />
                  </button>
                )}
                {shouldShowAssistantCopyControl && onRevertFromMessage && message.revertAnchorId && (
                  <button type="button" onClick={() => onRevertFromMessage(message)} title="Revert：保留本轮，删除后续对话，不恢复文件" aria-label="Revert 至本轮结束" className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
                    <Undo2Icon className="h-3.5 w-3.5" />
                  </button>
                )}
                {/* Which model actually answered, as the provider recorded it
                    on this row. Provenance rather than an affordance, so unlike
                    copy and speak it is not gated on the copy control, and an
                    exported transcript keeps it wherever the footer renders. */}
                <MessageModelLabel model={message.model} />
                {message.type === 'assistant' && <span>{providerName}</span>}
                {!isGrouped && <span>{formattedTime}</span>}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
});

export default MessageComponent;
