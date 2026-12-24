import { useLayoutEffect, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, ClipboardEvent, Dispatch, FormEvent, KeyboardEvent, MouseEvent, SetStateAction, TouchEvent } from 'react';
import { useDropzone } from 'react-dropzone';
import type { FileRejection } from 'react-dropzone';
import { useTranslation } from 'react-i18next';

import { useOutgoingMessages } from '@/modules/chat/hooks/useOutgoingMessages';
import { bindOutgoingTransport, enqueueOutgoingMessage, outgoingAccount, outgoingMessages } from '@/modules/chat/utils/outgoingMessages';
import { uploadAttachmentFiles, claimChatSendResult, getHubResourceBackend } from '@/shared/utils';
import { useOptionalAuth } from '@/modules/auth';
import { rememberMessageSendOrigin } from '@/modules/chat/context/MessageSendAnimationContext';
import { useFileMentions } from '@/modules/chat/hooks/useFileMentions';
import { useInputHistory } from '@/modules/chat/hooks/useInputHistory';
import { useSlashCommands } from '@/modules/chat/hooks/useSlashCommands';
import { describeBackgroundTask, ownBackgroundTasks } from '@/modules/chat/utils/backgroundTasks';
import { executeCodexGoalCommand } from '@/modules/chat/utils/codexGoalCommand';
import { escapeRegExp } from '@/modules/chat/utils/chatFormatting';
import { grantClaudeToolPermission } from '@/modules/chat/utils/chatPermissions';
import { api, ApiRequestError, readApiErrorMessage } from '@/shared/api';
import { appendQueuedMessage, clearQueuedMessage, hydrateChatDrafts, readDraftText, readQueuedMessages, reorderQueuedMessages, subscribeToChatDrafts, writeDraftText } from '@/shared/chatDrafts';
import { PROVIDER_PERMISSION_PREFERENCE_KEYS } from '@/shared/constants';
import { useDeviceSettings } from '@/shared/hooks/useDeviceSettings';
import type { OutgoingMessage, BackgroundSendChoice, BackgroundSendPrompt, ChatAttachment, ChatMessage, CommandModalPayload, CostCommandData, HelpCommandData, LLMProvider, MarkSessionProcessing, ModelCommandData, PendingPermissionRequest, PermissionMode, Project, ProjectSession, QueuedDraft, QueuedSendOptions, ServerEvent, SessionActivityMap, SessionEstablishedContext, SlashCommand, StatusCommandData } from '@/shared/types';
import { readUserPreference } from '@/shared/userSettings';

type UseChatComposerStateArgs = {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  provider: LLMProvider;
  permissionMode: PermissionMode | string;
  resolvePermissionModeForProvider: (provider: LLMProvider, requestedMode: PermissionMode | string) => PermissionMode;
  /**
   * Model every send and command carries: the open session's model when there
   * is one, otherwise the user's per-provider selection.
   */
  currentProviderModel: string;
  /** Blocks a new conversation until its host has confirmed the selected model. */
  canStartNewSession?: boolean;
  /** Metadata loading/error keeps editing available but blocks every send entry point. */
  canSendMessages?: boolean;
  currentProviderEffort: string;
  isLoading: boolean;
  processingSessions?: SessionActivityMap;
  canAbortSession: boolean;
  tokenBudget: Record<string, unknown> | null;
  /** False means the local socket refused the frame; void preserves older call sites and test doubles. */
  sendMessage: (message: unknown) => boolean | void;
  subscribe?: (listener: (event: ServerEvent) => void) => () => void;
  sendByCtrlEnter?: boolean;
  codexEnterQueues?: boolean;
  canSteer?: boolean;
  onSessionProcessing?: MarkSessionProcessing;
  /**
   * Invoked with the freshly allocated session id when the user sends the
   * first message of a brand-new conversation. The backend allocates the id
   * via POST /api/providers/sessions BEFORE the websocket send, so the id is
   * stable for the conversation's whole lifetime — the consumer navigates to
   * /session/:id and records it as the current session.
   */
  onSessionEstablished?: (sessionId: string, context: SessionEstablishedContext) => void;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  onShowSettings?: () => void;
  scrollToBottom: () => void;
  addMessage: (msg: ChatMessage) => void;
  setIsUserScrolledUp: (isScrolledUp: boolean) => void;
  setPendingPermissionRequests: Dispatch<SetStateAction<PendingPermissionRequest[]>>;
};

type MentionableFile = {
  name: string;
  path: string;
};

type CommandExecutionResult = {
  type: 'builtin' | 'custom';
  action?: string;
  data?: any;
  content?: string;
  hasBashCommands?: boolean;
  hasFileIncludes?: boolean;
};





type SubmitOptions = {
  /** Card replies bypass the composer and must preserve its draft and attachments. */
  questionAnswer?: string;
  onQuestionFailure?: (error: Error) => void;
  /**
   * Send the text as a chat message even when it starts with "/" (or is
   * "help"). Set only for the re-submit of a custom command's expanded body:
   * like the Claude Code CLI, that body is never read as a command again, so a
   * body that opens with its own or another command's name cannot loop or
   * run that command instead of being sent.
   */
  skipCommandInterception?: boolean;
};

/** One owner for receipt filtering, timeout and subscription cleanup across all composer sends. */
function observeChatReceipt(options: {
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  sessionId: string;
  clientMessageId: string;
  acceptedKind: 'chat_send_accepted' | 'chat_steer_accepted';
  timeoutMs: number;
}, onResult: (event: ServerEvent | null) => void): () => void {
  let settled = false;
  let unsubscribe = () => {};
  const cancel = () => { if (settled) return; settled = true; window.clearTimeout(timer); unsubscribe(); };
  const finish = (event: ServerEvent | null) => {
    if (settled) return;
    cancel();
    onResult(event);
  };
  const timer = window.setTimeout(() => finish(null), options.timeoutMs);
  try {
    unsubscribe = options.subscribe((event) => {
      if (event.sessionId === options.sessionId && event.clientMessageId === options.clientMessageId
        && (event.kind === options.acceptedKind || event.kind === 'protocol_error')) finish(event);
    });
    // A synchronous replay can settle before subscribe returns its disposer.
    if (settled) unsubscribe();
  } catch (error) { cancel(); throw error; }
  return cancel;
}

const createFakeSubmitEvent = () => {
  return { preventDefault: () => undefined } as unknown as FormEvent<HTMLFormElement>;
};

const MAX_ATTACHMENT_COUNT = 10;
const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024;

const isImageAttachment = (attachment: ChatAttachment) => {
  if (attachment.mimeType?.startsWith('image/')) return true;
  return /\.(gif|jpe?g|png|svg|webp)$/i.test(attachment.path || attachment.name || '');
};



const restoreQueuedDrafts = (sessionKey: string): QueuedDraft[] => (
  readQueuedMessages(sessionKey).map((saved) => ({
    id: saved.id ?? 'legacy',
    content: saved.content,
    attachments: [],
    uploadedAttachments: saved.attachments ?? saved.images,
    options: saved.options,
  }))
);

const getNotificationSessionSummary = (
  selectedSession: ProjectSession | null,
  fallbackInput: string,
): string | null => {
  const sessionSummary = selectedSession?.summary || selectedSession?.name || selectedSession?.title;
  if (typeof sessionSummary === 'string' && sessionSummary.trim()) {
    const normalized = sessionSummary.replace(/\s+/g, ' ').trim();
    return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
  }

  const normalizedFallback = fallbackInput.replace(/\s+/g, ' ').trim();
  if (!normalizedFallback) {
    return null;
  }

  return normalizedFallback.length > 80 ? `${normalizedFallback.slice(0, 77)}...` : normalizedFallback;
};

/**
 * Enter that CONFIRMS an IME candidate must not also submit.
 *
 * `event.isComposing` alone is not enough: Safari fires `compositionend` BEFORE the confirming
 * Enter's `keydown`, so the flag is already `false` by the time the handler runs. Chrome and
 * Firefox fire it after, which is why the naive guard looks correct on those two and the bug
 * reads as Safari-only. A tight window after `compositionend` covers it — that sequence is
 * synchronous (microseconds), while a human pressing Enter a second time takes >= 100ms and
 * never lands inside it.
 */
const SAFARI_IME_RACE_WINDOW_MS = 30;

export function useChatComposerState({
  selectedProject,
  selectedSession,
  currentSessionId,
  provider,
  permissionMode,
  resolvePermissionModeForProvider,
  currentProviderModel,
  canStartNewSession = true,
  canSendMessages = true,
  currentProviderEffort,
  isLoading,
  processingSessions,
  canAbortSession,
  tokenBudget,
  sendMessage,
  subscribe,
  sendByCtrlEnter,
  codexEnterQueues = false,
  canSteer = false,
  onSessionProcessing,
  onSessionEstablished,
  onFileOpen,
  onShowSettings,
  scrollToBottom,
  addMessage,
  setIsUserScrolledUp,
  setPendingPermissionRequests,
}: UseChatComposerStateArgs) {
  const { t } = useTranslation('chat');
  const { isMobile, hasTouchInput } = useDeviceSettings({ trackPWA: false, trackTouch: true });
  const account = useOptionalAuth()?.user;
  const accountId = account?.id;
  const accountName = account?.username;
  const pendingSteerRef = useRef(false);
  // Async/keyboard callbacks must read the latest metadata gate, not an old render.
  const canSendMessagesRef = useRef(canSendMessages);
  useLayoutEffect(() => { canSendMessagesRef.current = canSendMessages; }, [canSendMessages]);
  // Scope-aware feedback keeps slow Goal RPCs visible without marking a model run as started.
  const [pendingGoalScopes, setPendingGoalScopes] = useState<Set<string>>(() => new Set());
  // The synchronous guard blocks a second Enter before React commits the pending state.
  const pendingGoalScopesRef = useRef(new Set<string>());
  // A send may wait on uploads, session creation, or a server receipt; newer
  // edits during that wait must remain in the composer when the send settles.
  const inputRevisionRef = useRef(0);
  // Reused when the same unacknowledged text is retried, so the server can
  // replay its receipt instead of starting the turn a second time.
  const pendingSendRef = useRef<{ sessionId: string; content: string; clientMessageId: string } | null>(null);
  // The composer text together with the chat scope it belongs to. They are one
  // state rather than a value plus a ref because they have to move in lockstep:
  // on a session switch there is one commit where the scope has already changed
  // while the text has not, and anything that persisted the text in that commit
  // would write the previous session's message into the new session's draft.
  // A ref cannot express this — React evaluates a state updater eagerly, so a
  // ref set inside one is already ahead by the time the effects run.
  //
  // Restored synchronously from the draft mirror so a reload shows what was
  // being typed on the first paint rather than after the drafts request lands.
  /**
   * The already-sent message the composer is currently replacing, or null.
   *
   * Holds the anchor rather than the message, because that is all the send
   * needs and it keeps a stale message object from being captured while the
   * transcript refreshes underneath the composer.
   */
  const [editingAnchorId, setEditingAnchorId] = useState<string | null>(null);

  const [inputState, setInputState] = useState<{ scope: string | null; value: string }>(() => {
    if (typeof window === 'undefined') {
      return { scope: null, value: '' };
    }
    const initialScope = selectedSession?.id || currentSessionId
      || (selectedProject ? `project:${selectedProject.projectId}` : null);
    return {
      scope: initialScope,
      value: initialScope ? readDraftText(initialScope) : '',
    };
  });
  const input = inputState.value;
  const [attachedFiles, setAttachedFiles] = useState<File[]>([]);
  // Synchronous clearing prevents a duplicate submit event from reusing attachment-only payloads before React commits.
  const attachedFilesRef = useRef(attachedFiles);
  useLayoutEffect(() => { attachedFilesRef.current = attachedFiles; }, [attachedFiles]);
  const [fileErrors, setFileErrors] = useState<Map<string, string>>(new Map());
  // Uploads can finish after navigation; show progress only in the originating composer.
  const [uploadingScopes, setUploadingScopes] = useState<ReadonlySet<string>>(() => new Set());
  const [isTextareaExpanded, setIsTextareaExpanded] = useState(false);
  const [commandModalPayload, setCommandModalPayload] = useState<CommandModalPayload | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const inputHighlightRef = useRef<HTMLDivElement>(null);
  const textareaLineHeightRef = useRef<number | null>(null);
  const lastAutosizedInputRef = useRef<string | null>(null);
  const handleSubmitRef = useRef<
    ((
      event: FormEvent<HTMLFormElement> | MouseEvent | TouchEvent | KeyboardEvent<HTMLTextAreaElement>,
      queuedSubmission?: QueuedDraft,
      submitOptions?: SubmitOptions,
    ) => Promise<void>) | null
  >(null);
  const inputValueRef = useRef(input);
  const selectedProjectId = selectedProject?.projectId;
  // Prefer the stable backend-allocated id (selectedSession.id) but fall back
  // to currentSessionId for a just-established session that hasn't been
  // handed back to the parent's `selectedSession` prop yet.
  const sessionKey = selectedSession?.id || currentSessionId || null;
  // The chat scope a draft belongs to: the open session, or the project for a
  // chat that has not been sent yet and so has no session id. Drafts used to be
  // keyed by project alone, so every session in a project shared one draft.
  const draftScope = sessionKey ?? (selectedProjectId ? `project:${selectedProjectId}` : null);
  const draftScopeRef = useRef(draftScope);
  useLayoutEffect(() => { draftScopeRef.current = draftScope; }, [draftScope]);
  const uploadFilesWithStatus = useCallback(async (files: File[], backendId?: string): Promise<unknown[]> => {
    if (!files.length) return [];
    const scope = draftScopeRef.current ?? '';
    setUploadingScopes(previous => new Set(previous).add(scope));
    setFileErrors(previous => { const next = new Map(previous); for (const file of files) next.delete(file.name); return next; });
    try {
      return await uploadAttachmentFiles(files, backendId);
    } catch (error) {
      // Fetch may reject with a DOMException from another browser realm.
      const detail = error && typeof error === 'object' ? error as { name?: unknown; message?: unknown } : null;
      const message = detail?.name === 'TimeoutError'
        ? '上传超时（2 分钟），文件已保留，请重试。'
        : typeof detail?.message === 'string' ? detail.message : '上传失败，请重试。';
      if (draftScopeRef.current === scope) setFileErrors(previous => {
        const next = new Map(previous);
        for (const file of files) next.set(file.name, message);
        return next;
      });
      if (error instanceof ApiRequestError) throw error;
      throw new Error(message);
    } finally {
      setUploadingScopes(previous => { const next = new Set(previous); next.delete(scope); return next; });
    }
  }, []);
  // Composition is tracked on `window` in the capture phase rather than on the textarea, so a
  // composition that starts in one field and ends after focus moves still closes cleanly.
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);

  useEffect(() => {
    const onStart = () => {
      isComposingRef.current = true;
    };
    const onEnd = () => {
      isComposingRef.current = false;
      lastCompositionEndAtRef.current = performance.now();
    };
    // `blur` does not bubble, but a capture-phase listener on `window` still sees it on the way
    // down — otherwise a composition abandoned by clicking away would stay open forever.
    const onBlur = () => {
      isComposingRef.current = false;
    };
    window.addEventListener('compositionstart', onStart, true);
    window.addEventListener('compositionend', onEnd, true);
    window.addEventListener('blur', onBlur, true);
    return () => {
      window.removeEventListener('compositionstart', onStart, true);
      window.removeEventListener('compositionend', onEnd, true);
      window.removeEventListener('blur', onBlur, true);
    };
  }, []);

  const setInput = useCallback<Dispatch<SetStateAction<string>>>((next) => {
    inputRevisionRef.current += 1;
    setInputState((previous) => ({
      scope: draftScopeRef.current,
      value: typeof next === 'function' ? next(previous.value) : next,
    }));
  }, []);
  const sessionKeyRef = useRef(sessionKey);
  useLayoutEffect(() => { sessionKeyRef.current = sessionKey; }, [sessionKey]);

  // Recall writes go through the same pair of stores a send reads: the state
  // (for the render) and inputValueRef (so an immediate Enter submits the
  // recalled text, not a stale value).
  const setInputFromHistory = useCallback((value: string) => {
    setInput(value);
    inputValueRef.current = value;
  }, [setInput]);
  const { recordSentMessage, handleHistoryKeyDown } = useInputHistory({
    setInput: setInputFromHistory,
    textareaRef,
    scope: draftScope,
  });

  const [queuedDrafts, setQueuedDrafts] = useState<QueuedDraft[]>(() =>
    typeof window !== 'undefined' && sessionKey ? restoreQueuedDrafts(sessionKey) : []);
  const queuedDraftSessionRef = useRef<string | null>(sessionKey);

  const handleBuiltInCommand = useCallback(
    (result: CommandExecutionResult) => {
      const { action, data } = result;
      switch (action) {
        case 'help':
          setCommandModalPayload({
            kind: 'help',
            data: (data || {}) as HelpCommandData,
          });
          break;

        case 'models':
          setCommandModalPayload({
            kind: 'models',
            data: (data || {}) as ModelCommandData,
          });
          break;

        case 'cost': {
          setCommandModalPayload({
            kind: 'cost',
            data: (data || {}) as CostCommandData,
          });
          break;
        }

        case 'status': {
          setCommandModalPayload({
            kind: 'status',
            data: (data || {}) as StatusCommandData,
          });
          break;
        }

        case 'memory':
          if (data.error) {
            addMessage({
              type: 'assistant',
              content: `Warning: ${data.message}`,
              timestamp: Date.now(),
            });
          } else {
            addMessage({
              type: 'assistant',
              content: `${data.message}\n\nPath: \`${data.path}\``,
              timestamp: Date.now(),
            });
            if (data.exists && onFileOpen) {
              onFileOpen(data.path);
            }
          }
          break;

        case 'config':
          onShowSettings?.();
          break;

        default:
          console.warn('Unknown built-in command action:', action);
      }
    },
    [onFileOpen, onShowSettings, addMessage],
  );

  const closeCommandModal = useCallback(() => {
    setCommandModalPayload(null);
  }, []);

  const handleCustomCommand = useCallback(async (result: CommandExecutionResult) => {
    const { content, hasBashCommands } = result;

    if (hasBashCommands) {
      const confirmed = window.confirm(
        'This command contains bash commands that will be executed. Do you want to proceed?',
      );
      if (!confirmed) {
        addMessage({
          type: 'assistant',
          content: 'Command execution cancelled',
          timestamp: Date.now(),
        });
        return;
      }
    }

    const commandContent = content || '';
    setInput(commandContent);
    inputValueRef.current = commandContent;

    // Defer submit to next tick so the command text is reflected in UI before dispatching.
    // The expanded body is the message itself: it skips slash-command interception.
    setTimeout(() => {
      if (handleSubmitRef.current) {
        handleSubmitRef.current(createFakeSubmitEvent(), undefined, { skipCommandInterception: true });
      }
    }, 0);
  }, [addMessage, setInput]);

  const handleGoalCommand = useCallback(async (raw: string) => {
    if (!canSendMessagesRef.current) return;
    let target = currentSessionId || selectedSession?.id || null;
    const scope = draftScopeRef.current;
    const revision = inputRevisionRef.current;
    let created = false;
    const lockedScopes = [scope ?? ''];
    if (pendingGoalScopesRef.current.has(lockedScopes[0])) return;
    pendingGoalScopesRef.current.add(lockedScopes[0]);
    setPendingGoalScopes(new Set(pendingGoalScopesRef.current));
    try {
      if (attachedFiles.length || editingAnchorId) throw new Error('/goal 是控制命令，请先移除附件或退出消息编辑。');
      const args = raw.trim().replace(/^\/goal(?:\s|$)/, '').trim();
      if (!target && args && !['pause', 'resume', 'clear'].includes(args) && selectedProject && canStartNewSession) {
        const response = await api.providers.createSession({ provider: 'codex', projectPath: selectedProject.fullPath || selectedProject.path || '', initialMessage: args, model: currentProviderModel, permissionMode: resolvePermissionModeForProvider('codex', permissionMode) }, selectedProject.__hubBackendId ?? getHubResourceBackend('project', selectedProject.projectId) ?? undefined);
        const payload = await response.json();
        if (!response.ok || typeof payload?.data?.sessionId !== 'string') throw new Error(payload?.message || '无法为 Goal 创建会话。');
        target = payload.data.sessionId;
        created = true;
        lockedScopes.push(target!);
        pendingGoalScopesRef.current.add(target!);
        setPendingGoalScopes(new Set(pendingGoalScopesRef.current));
        writeDraftText(target!, raw);
        if (draftScopeRef.current === scope && inputRevisionRef.current === revision) setInput('');
        onSessionEstablished?.(target!, { provider: 'codex', project: selectedProject, summary: payload.data.sessionName || args.slice(0, 60) });
      }
      const content = await executeCodexGoalCommand(raw, target);
      addMessage({ type: 'assistant', content, sessionId: target ?? undefined, timestamp: new Date() });
      recordSentMessage(raw, target ?? undefined);
      if (created && target && (draftScopeRef.current !== target || !inputValueRef.current || inputValueRef.current === raw) && readDraftText(target) === raw) writeDraftText(target, '');
      if ((created && draftScopeRef.current === target && inputValueRef.current === raw) || (draftScopeRef.current === scope && inputRevisionRef.current === revision)) setInput('');
    } catch (error) {
      addMessage({ type: 'error', content: error instanceof Error ? error.message : 'Goal 操作失败。', sessionId: target ?? undefined, timestamp: new Date() });
    } finally {
      for (const key of lockedScopes) pendingGoalScopesRef.current.delete(key);
      setPendingGoalScopes(new Set(pendingGoalScopesRef.current));
    }
  }, [addMessage, attachedFiles.length, canStartNewSession, currentProviderModel, currentSessionId, editingAnchorId, onSessionEstablished, permissionMode, recordSentMessage, resolvePermissionModeForProvider, selectedProject, selectedSession?.id, setInput]);

  const executeCommand = useCallback(
    async (command: SlashCommand, rawInput?: string, options?: { preserveInput?: boolean }) => {
      if (!canSendMessagesRef.current || !command || !selectedProject) {
        return;
      }

      if (provider === 'codex' && command.name === '/goal') { await handleGoalCommand(rawInput ?? (/^\/goal(?:\s|$)/.test(input.trim()) ? input : '/goal')); return; }
      try {
        const effectiveInput = rawInput ?? input;
        // Everything typed after the command name is its argument text, line
        // breaks included (`[\s\S]`, unlike `.`), trimmed as the Claude Code CLI
        // does. `$ARGUMENTS` gets it verbatim; `$1`, `$2`, … get its tokens.
        // The name must open the input and end at whitespace or the end: a pick
        // from the slash menu passes the whole composer, where the name may
        // appear later or inside a longer word ("see /echo2 …" has no arguments).
        const commandMatch = effectiveInput
          .trimStart()
          .match(new RegExp(`^${escapeRegExp(command.name)}(?=\\s|$)([\\s\\S]*)`));
        const rawArgs = commandMatch ? commandMatch[1].trim() : '';
        const args = rawArgs ? rawArgs.split(/\s+/) : [];

        // The `/api/commands/execute` context sends `projectId` now instead of
        // a folder-derived project name; the path is still included verbatim.
        const context = {
          projectPath: selectedProject.fullPath || selectedProject.path,
          projectId: selectedProject.projectId,
          sessionId: currentSessionId || selectedSession?.id || null,
          provider,
          model: currentProviderModel,
          tokenUsage: tokenBudget,
        };

        const response = await api.commands.execute({
          commandName: command.name,
          commandPath: command.path,
          args,
          rawArgs,
          context,
        }, getHubResourceBackend('session', context.sessionId) ?? selectedProject.__hubBackendId ?? getHubResourceBackend('project', selectedProject.projectId) ?? undefined);

        if (!response.ok) {
          let errorMessage = `Failed to execute command (${response.status})`;
          try {
            const errorData = await response.json();
            errorMessage = readApiErrorMessage(errorData) || errorMessage;
          } catch {
            // Ignore JSON parse failures and use fallback message.
          }
          throw new Error(errorMessage);
        }

        const result = (await response.json()) as CommandExecutionResult;
        if (result.type === 'builtin') {
          handleBuiltInCommand(result);
          if (!options?.preserveInput) {
            setInput('');
            inputValueRef.current = '';
          }
        } else if (result.type === 'custom') {
          await handleCustomCommand(result);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.error('Error executing command:', error);
        addMessage({
          type: 'assistant',
          content: `Error executing command: ${message}`,
          timestamp: Date.now(),
        });
      }
    },
    [currentProviderModel, currentSessionId, handleBuiltInCommand, handleCustomCommand, handleGoalCommand, input, provider, selectedProject, selectedSession, addMessage, tokenBudget, setInput],
  );

  const showCostModal = useCallback(() => {
    executeCommand(
      {
        name: '/cost',
        description: 'Display token usage information',
        namespace: 'builtin',
        metadata: { type: 'builtin' },
      } as SlashCommand,
      '/cost',
      { preserveInput: true },
    );
  }, [executeCommand]);

  const {
    slashCommands,
    slashCommandsCount,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    handleCommandInputChange,
    handleCommandMenuKeyDown,
  } = useSlashCommands({
    selectedProject,
    provider,
    input,
    setInput,
    textareaRef,
    onExecuteCommand: executeCommand,
  });

  const {
    showFileDropdown,
    filteredFiles,
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    setCursorPosition,
    handleFileMentionsKeyDown,
  } = useFileMentions({
    selectedProject,
    input,
    setInput,
    textareaRef,
  });

  const syncInputOverlayScroll = useCallback((target: HTMLTextAreaElement) => {
    if (!inputHighlightRef.current || !target) {
      return;
    }
    inputHighlightRef.current.scrollTop = target.scrollTop;
    inputHighlightRef.current.scrollLeft = target.scrollLeft;
  }, []);

  const resizeTextarea = useCallback((target: HTMLTextAreaElement) => {
    target.style.height = 'auto';
    const nextHeight = Math.max(22, target.scrollHeight);
    target.style.height = `${nextHeight}px`;

    let lineHeight = textareaLineHeightRef.current;
    if (!lineHeight) {
      lineHeight = parseInt(window.getComputedStyle(target).lineHeight);
      textareaLineHeightRef.current = Number.isFinite(lineHeight) ? lineHeight : 24;
    }

    const expanded = nextHeight > (textareaLineHeightRef.current || 24) * 2;
    setIsTextareaExpanded((previous) => previous === expanded ? previous : expanded);
    lastAutosizedInputRef.current = target.value;
  }, []);

  const handleAttachmentFiles = useCallback((files: File[]) => {
    const validFiles = files.filter((file) => {
      try {
        if (!file || typeof file !== 'object') {
          console.warn('Invalid file object:', file);
          return false;
        }

        if (file.size > MAX_ATTACHMENT_SIZE) {
          const fileName = file.name || 'Unknown file';
          setFileErrors((previous) => {
            const next = new Map(previous);
            next.set(fileName, `文件过大：${(file.size / 1024 / 1024).toFixed(1)} MiB，单个文件上限 10 MiB。`);
            return next;
          });
          return false;
        }

        return true;
      } catch (error) {
        console.error('Error validating file:', error, file);
        return false;
      }
    });

    if (validFiles.length > 0) {
      const available = Math.max(0, MAX_ATTACHMENT_COUNT - attachedFiles.length);
      const selected = validFiles.slice(0, available);
      setFileErrors(previous => {
        const next = new Map(previous);
        for (const file of selected) next.delete(file.name);
        for (const file of validFiles.slice(available)) next.set(file.name, '附件总数已达上限（10 个），请先移除部分附件。');
        return next;
      });
      setAttachedFiles((previous) => [...previous, ...selected].slice(0, MAX_ATTACHMENT_COUNT));
    }
  }, [attachedFiles.length]);

  const addQuotedText = useCallback((text: string, sourceTitle?: string) => {
    if (!text.trim()) return;
    const source = sourceTitle || selectedSession?.title || selectedSession?.summary || selectedSession?.name || '当前会话';
    const content = `# 聊天引用\n\n来源会话：${source}\n\n${text.split('\n').map(line => `> ${line}`).join('\n')}\n`;
    const attachment = new File([content], `cloudcli-quote-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.md`, { type: 'text/markdown' });
    handleAttachmentFiles([attachment]);
  }, [handleAttachmentFiles, selectedSession]);

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const items = Array.from(event.clipboardData.items);

      const pastedImages = items.filter(item => item.type.startsWith('image/'))
        .map(item => item.getAsFile()).filter((file): file is File => file !== null);
      if (pastedImages.length) handleAttachmentFiles(pastedImages);

      if (items.length === 0 && event.clipboardData.files.length > 0) {
        const files = Array.from(event.clipboardData.files);
        const imageFiles = files.filter((file) => file.type.startsWith('image/'));
        if (imageFiles.length > 0) {
          handleAttachmentFiles(imageFiles);
        }
      }
    },
    [handleAttachmentFiles],
  );

  const { getRootProps, getInputProps, isDragActive, open } = useDropzone({
    maxSize: MAX_ATTACHMENT_SIZE,
    maxFiles: MAX_ATTACHMENT_COUNT,
    onDrop: handleAttachmentFiles,
    onDropRejected: (rejections: FileRejection[]) => setFileErrors(previous => {
      const next = new Map(previous);
      for (const { file, errors } of rejections) {
        next.set(file.name, errors.map(error => error.code === 'file-too-large'
          ? `文件过大：${(file.size / 1024 / 1024).toFixed(1)} MiB，单个文件上限 10 MiB。`
          : error.code === 'too-many-files' ? '一次最多添加 10 个附件。' : error.message).join(' '));
      }
      return next;
    }),
    noClick: true,
    noKeyboard: true,
  });

  // Snapshot of everything `chat.send` needs beyond the text itself. Built at
  // send time for immediate sends and at queue time for queued ones, so a
  // queued message keeps the provider settings it was composed under even if
  // it is later dispatched outside this composer (app-level auto-send).
  const buildSendOptions = useCallback((currentInput: string): QueuedSendOptions => {
    const getToolsSettings = () => readUserPreference(
      PROVIDER_PERMISSION_PREFERENCE_KEYS[provider],
      {
        allowedTools: [],
        disallowedTools: [],
        skipPermissions: false,
      },
    );

    const legacy = getToolsSettings();
    const ui = readUserPreference<Record<string, unknown>>('uiPreferences', {});
    const byBackend = (ui.backendProviderSettings ?? {}) as Record<string, Record<string, unknown>>;
    const toolsSettings = (byBackend[selectedProject?.__hubBackendId ?? '']?.[PROVIDER_PERMISSION_PREFERENCE_KEYS[provider]] as typeof legacy | undefined) ?? legacy;

    return {
      model: currentProviderModel,
      effort: currentProviderEffort,
      permissionMode: resolvePermissionModeForProvider(provider, permissionMode),
      toolsSettings,
      skipPermissions: toolsSettings?.skipPermissions || false,
      sessionSummary: getNotificationSessionSummary(selectedSession, currentInput),
    };
  }, [
    currentProviderEffort,
    currentProviderModel,
    permissionMode,
    provider,
    resolvePermissionModeForProvider,
    selectedSession,
    selectedProject?.__hubBackendId,
  ]);

  // Read at send time through a ref: the map changes on every poll, and a
  // submit handler rebuilt that often would re-render the whole composer.
  const processingSessionsRef = useRef(processingSessions);
  useEffect(() => {
    processingSessionsRef.current = processingSessions;
  }, [processingSessions]);

  // Sending over background work asks first. The dialog is rendered by the
  // composer; the submit awaits the user's choice through this resolver.
  const [backgroundSendPrompt, setBackgroundSendPrompt] = useState<BackgroundSendPrompt | null>(null);
  const backgroundSendResolverRef = useRef<((choice: BackgroundSendChoice) => void) | null>(null);

  const askBeforeSendingOverBackgroundWork = useCallback(
    (work: string[]) => new Promise<BackgroundSendChoice>((resolve) => {
      // Only one prompt at a time: a stale one is answered "cancel".
      backgroundSendResolverRef.current?.('cancel');
      backgroundSendResolverRef.current = resolve;
      setBackgroundSendPrompt({ work });
    }),
    [],
  );

  const resolveBackgroundSendPrompt = useCallback((choice: BackgroundSendChoice) => {
    const resolve = backgroundSendResolverRef.current;
    backgroundSendResolverRef.current = null;
    setBackgroundSendPrompt(null);
    resolve?.(choice);
  }, []);

  // An unmounted composer cannot answer; let the pending submit finish.
  useEffect(() => () => {
    backgroundSendResolverRef.current?.('cancel');
    backgroundSendResolverRef.current = null;
  }, []);

  // Persist a separate turn to send when this session is next idle.
  // Attachments are uploaded first so the dispatcher can send it without
  // this browser tab, and the server preserves queue order.
  //
  // The composer empties when the message is taken, as it does for a direct
  // send, not when the server answers: what the user types during that round
  // trip is the next follow-up and must not be erased with this one. If the
  // server refuses the message, it goes back into the composer, in front of
  // anything typed since, and the composer says so, rather than showing a card
  // nothing will send.
  const queueMessage = useCallback(
    async (durableDraft: QueuedDraft, queuedSessionKey: string | null, clearComposer = true) => {
      const queuedFromOpenComposer = !queuedSessionKey || sessionKeyRef.current === queuedSessionKey;
      const cancelSendAnimation = clearComposer && queuedFromOpenComposer
        ? rememberMessageSendOrigin(queuedSessionKey, durableDraft.content, textareaRef.current)
        : () => {};
      if (clearComposer && queuedFromOpenComposer) {
        setInput('');
        inputValueRef.current = '';
        setAttachedFiles([]);
        setFileErrors(new Map());
        resetCommandMenuState();
        setIsTextareaExpanded(false);
        if (textareaRef.current) {
          textareaRef.current.style.height = 'auto';
        }
        if (draftScopeRef.current) {
          writeDraftText(draftScopeRef.current, '');
        }
      } else if (clearComposer && queuedSessionKey && readDraftText(queuedSessionKey) === durableDraft.content) {
        // The user changed sessions during the upload. The composer they left
        // still holds the text as its draft: clear it, or going back and
        // pressing Enter would queue the same message a second time.
        writeDraftText(queuedSessionKey, '');
      }

      let queuedCard = durableDraft;
      let latestQueuedDrafts: QueuedDraft[] = [];
      if (queuedSessionKey) {
        try {
          const { queuedMessage, queuedMessages } = await appendQueuedMessage(queuedSessionKey, {
            ...(durableDraft.id ? { id: durableDraft.id } : {}),
            content: durableDraft.content,
            options: durableDraft.options,
            attachments: durableDraft.uploadedAttachments,
          });
          latestQueuedDrafts = queuedMessages.map((saved) => ({
            id: saved.id ?? 'legacy', content: saved.content, attachments: [],
            uploadedAttachments: saved.attachments ?? saved.images, options: saved.options,
          }));
          queuedCard = {
            id: queuedMessage.id,
            content: queuedMessage.content,
            attachments: durableDraft.attachments,
            uploadedAttachments: queuedMessage.attachments,
            options: queuedMessage.options,
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          cancelSendAnimation();
          console.error('Failed to queue message:', error);
          addMessage({
            type: 'error',
            content: `Failed to queue message: ${message}`,
            timestamp: new Date(),
          });
          const withTypedSince = (typedSince: string) => (
            !clearComposer && typedSince === durableDraft.content ? typedSince
              : [durableDraft.content, typedSince].filter((part) => part.trim()).join('\n\n')
          );
          if (sessionKeyRef.current === queuedSessionKey) {
            const restored = withTypedSince(inputValueRef.current);
            setInput(restored);
            inputValueRef.current = restored;
            if (queuedFromOpenComposer) {
              setAttachedFiles((current) => [...new Set([...durableDraft.attachments, ...current])]);
            }
            if (draftScopeRef.current) {
              writeDraftText(draftScopeRef.current, restored);
            }
          } else {
            // Browser files cannot follow it into a composer that is not open.
            writeDraftText(queuedSessionKey, withTypedSince(readDraftText(queuedSessionKey)));
          }
          return false;
        }
      }

      // Recorded under the session the message was queued FOR, and before
      // the session-switch return below — the queued text must be
      // recallable even when it dispatches without this composer.
      recordSentMessage(durableDraft.content, queuedSessionKey);

      // The server owns dispatch after persistence. If the user changed
      // sessions meanwhile, the durable record is already enough; do not
      // attach its UI card to the newly opened composer.
      if (queuedSessionKey && sessionKeyRef.current !== queuedSessionKey) {
        return true;
      }

      queuedDraftSessionRef.current = queuedSessionKey;
      setQueuedDrafts((previous) => latestQueuedDrafts.map((draft) =>
        draft.id === queuedCard.id
          ? queuedCard
          : { ...draft, attachments: previous.find((item) => item.id === draft.id)?.attachments ?? [] },
      ));
      return true;
    },
    [addMessage, recordSentMessage, resetCommandMenuState, setInput],
  );

  const submitMessage = useCallback(
    async (
      event: FormEvent<HTMLFormElement> | MouseEvent | TouchEvent | KeyboardEvent<HTMLTextAreaElement>,
      queuedSubmission?: QueuedDraft,
      submitOptions?: SubmitOptions,
    ) => {
      event.preventDefault();
      if (!canSendMessagesRef.current) return;
      if (!currentSessionId && !selectedSession?.id && !canStartNewSession) return;
      const activeEditAnchorId = submitOptions?.questionAnswer !== undefined ? null : editingAnchorId;
      const currentInput = submitOptions?.questionAnswer ?? queuedSubmission?.content ?? inputValueRef.current;
      const inputRevisionAtSubmit = inputRevisionRef.current;
      const currentAttachments = submitOptions?.questionAnswer !== undefined ? [] : queuedSubmission?.attachments ?? attachedFiles;
      const previouslyUploadedAttachments = queuedSubmission?.uploadedAttachments ?? [];
      if (
        (
          !currentInput.trim()
          && currentAttachments.length === 0
          && previouslyUploadedAttachments.length === 0
        )
        || !selectedProject
      ) {
        return;
      }

      // Native controls must execute even while a Goal is running, before ordinary queue handling.
      if (provider === 'codex' && !queuedSubmission && !submitOptions?.skipCommandInterception && /^\/goal(?:\s|$)/.test(currentInput.trim())) {
        await handleGoalCommand(currentInput); resetCommandMenuState(); return;
      }

      // A turn is already in flight: stash this message instead of sending it.
      // Upload attached files now so the queued record contains durable image
      // descriptors that can be sent even if another session is open later.
      if (isLoading && submitOptions?.questionAnswer === undefined) {
        // A run can restart in the tiny gap between scheduling and flushing a
        // queued submission. Put the same durable draft back without uploading
        // its files again.
        if (queuedSubmission) {
          queuedDraftSessionRef.current = sessionKey;
          setQueuedDrafts((current) => [...current, queuedSubmission]);
          return;
        }

        const queuedOptions = buildSendOptions(currentInput);
        const queuedSessionKey = sessionKey;
        let uploadedAttachments: unknown[] = [];
        try {
          uploadedAttachments = await uploadFilesWithStatus(currentAttachments, selectedProject?.__hubBackendId ?? getHubResourceBackend('project', selectedProject?.projectId) ?? undefined);
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error('Queued file upload failed:', error);
          addMessage({
            type: 'error',
            content: `Failed to upload files: ${message}`,
            timestamp: new Date(),
          });
          return;
        }

        await queueMessage({
          content: currentInput,
          attachments: currentAttachments,
          uploadedAttachments,
          options: queuedOptions,
        }, queuedSessionKey, submitOptions?.questionAnswer === undefined);
        return;
      }

      // Intercept slash commands only when "/" is the first input character.
      // Also accept exact "help" as a convenience alias for users who expect CLI-style help.
      const commandInput = currentInput.trimEnd();
      const isHelpAlias = commandInput.trim().toLowerCase() === 'help';
      if (!submitOptions?.skipCommandInterception && (commandInput.startsWith('/') || isHelpAlias)) {
        // The name ends at the first whitespace of any kind, so "/cmd" followed
        // by a line break still runs /cmd (the Claude Code CLI splits the same way).
        const firstWhitespace = commandInput.search(/\s/);
        const commandName = isHelpAlias
          ? '/help'
          : firstWhitespace > 0 ? commandInput.slice(0, firstWhitespace) : commandInput;
        const matchedCommand =
          slashCommands.find((cmd: SlashCommand) => cmd.name === commandName) ||
          (commandName === '/help'
            ? ({
                name: '/help',
                description: 'Show help documentation for Claude Code',
                namespace: 'builtin',
                metadata: { type: 'builtin' },
              } as SlashCommand)
            : undefined);
        if (matchedCommand && matchedCommand.type !== 'skill') {
          executeCommand(matchedCommand, isHelpAlias ? '/help' : commandInput);
          recordSentMessage(currentInput);
          setInput('');
          inputValueRef.current = '';
          setAttachedFiles([]);
          setFileErrors(new Map());
          resetCommandMenuState();
          setIsTextareaExpanded(false);
          if (textareaRef.current) {
            textareaRef.current.style.height = 'auto';
          }
          return;
        }
      }

      const messageContent = currentInput;

      let uploadedAttachments = previouslyUploadedAttachments;
      if (uploadedAttachments.length === 0 && currentAttachments.length > 0) {
        try {
          uploadedAttachments = await uploadFilesWithStatus(currentAttachments, selectedProject?.__hubBackendId ?? getHubResourceBackend('project', selectedProject?.projectId) ?? undefined);
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error('File upload failed:', error);
          addMessage({
            type: 'error',
            content: `Failed to upload files: ${message}`,
            timestamp: new Date(),
          });
          return;
        }
      }

      const resolvedProjectPath = selectedProject.fullPath || selectedProject.path || '';
      const sessionSummary = getNotificationSessionSummary(selectedSession, currentInput);

      // The conversation always has a stable backend-allocated session id
      // BEFORE the first websocket send: brand-new chats allocate one here
      // via the session gateway. There is no client-visible session-id
      // handoff later — this id stays valid for the conversation's lifetime.
      let targetSessionId = selectedSession?.id || currentSessionId || null;
      if (!targetSessionId) {
        let createdSessionName = sessionSummary;
        try {
          const response = await api.providers.createSession({
            provider,
            projectPath: resolvedProjectPath,
            initialMessage: messageContent,
            model: currentProviderModel,
            permissionMode: resolvePermissionModeForProvider(provider, permissionMode),
          }, selectedProject?.__hubBackendId ?? getHubResourceBackend('project', selectedProject?.projectId) ?? undefined);
          if (!response.ok) {
            throw new Error(`Failed to create session (${response.status})`);
          }
          const body = await response.json();
          targetSessionId = body?.data?.sessionId || null;
          // A blank server name would leave the session unlabeled, so the local
          // summary stays the fallback unless a real name comes back.
          const returnedSessionName = typeof body?.data?.sessionName === 'string'
            ? body.data.sessionName.trim()
            : '';
          if (returnedSessionName) {
            createdSessionName = returnedSessionName;
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error('Session creation failed:', error);
          addMessage({
            type: 'error',
            content: `Failed to start a new session: ${message}`,
            timestamp: new Date(),
          });
          return;
        }

        if (!targetSessionId) {
          addMessage({
            type: 'error',
            content: 'Failed to start a new session: no session id returned.',
            timestamp: new Date(),
          });
          return;
        }

        onSessionEstablished?.(targetSessionId, {
          provider,
          project: selectedProject,
          summary: createdSessionName,
        });
      }

      // A new turn replaces the CLI process a session's background work runs
      // under: the agents, workflows and commands it still has going are
      // stopped, or finish where nothing is listening. Sending is the user's
      // call, but not one to make for them — and queueing behind the work,
      // which the server holds until it finishes, is the safe alternative.
      const backgroundActivity = processingSessionsRef.current?.get(targetSessionId);
      if (backgroundActivity?.background) {
        const work = ownBackgroundTasks(backgroundActivity.tasks ?? [])
          .map((task) => describeBackgroundTask(task, t));
        const choice = await askBeforeSendingOverBackgroundWork(work);
        if (choice === 'cancel') {
          return;
        }
        if (choice === 'queue') {
          if (queuedSubmission) {
            queuedDraftSessionRef.current = sessionKey;
            setQueuedDrafts((current) => [...current, queuedSubmission]);
            return;
          }
          // Attachments were uploaded above; queue the same descriptors.
          await queueMessage({
            content: currentInput,
            attachments: currentAttachments,
            uploadedAttachments,
            options: buildSendOptions(currentInput),
          }, targetSessionId, submitOptions?.questionAnswer === undefined);
          return;
        }
      }

      const attachmentRecords = uploadedAttachments as ChatAttachment[];
      const userMessage: ChatMessage = {
        type: 'user',
        sender: accountId !== undefined && accountName ? { userId: String(accountId), username: accountName } : undefined,
        content: currentInput,
        images: attachmentRecords.filter(isImageAttachment),
        files: attachmentRecords.filter((attachment) => !isImageAttachment(attachment)),
        timestamp: new Date(),
        // Tags this echo as the replacement, so the truncation the server
        // broadcasts a moment later cuts the turns being replaced without
        // taking the message the user just sent with them.
        ...(activeEditAnchorId ? { replacesAnchorId: activeEditAnchorId } : {}),
      };

      // One message shape for every provider. The backend resolves the
      // provider, project path, and provider-native resume id from the
      // session row; `options` only carries composer-level preferences.
      const priorPendingSend = pendingSendRef.current;
      const clientMessageId = priorPendingSend?.sessionId === targetSessionId && priorPendingSend.content === messageContent
        ? priorPendingSend.clientMessageId
        : `send-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      pendingSendRef.current = { sessionId: targetSessionId, content: messageContent, clientMessageId };
      const releaseSendResult = claimChatSendResult(clientMessageId);
      let cancelReceipt = () => {};
      const receipt = new Promise<{ accepted: boolean; userMessageId?: string; error?: string; retryable?: boolean; code?: string }>((resolve) => {
        // Only legacy callers omit the event stream; application sends always await ACK.
        if (!subscribe) { resolve({ accepted: true }); return; }
        cancelReceipt = observeChatReceipt({ subscribe, sessionId: targetSessionId, clientMessageId, acceptedKind: 'chat_send_accepted', timeoutMs: 20_000 }, (event) => {
          if (event?.kind === 'chat_send_accepted') {
            resolve({ accepted: true, userMessageId: typeof event.userMessageId === 'string' ? event.userMessageId : undefined });
          } else resolve({ accepted: false,
            error: event ? String(event.error || 'The server refused this message.') : 'The server did not confirm receipt. Your message remains in the input; retry the same text while this page stays open to reuse its request ID.',
            retryable: event ? event.code === 'RUN_IN_PROGRESS' : undefined,
            code: typeof event?.code === 'string' ? event.code : undefined });
        });
      });
      const cancelSendAnimation = !queuedSubmission && submitOptions?.questionAnswer === undefined
        ? rememberMessageSendOrigin(targetSessionId, currentInput, textareaRef.current)
        : () => {};
      const wasSent = sendMessage({
        // Replacing an already-sent message is its own frame: it changes the
        // shape of the conversation, so it gets validated separately and can
        // report why it was refused.
        type: activeEditAnchorId ? 'chat.edit-send' : 'chat.send',
        sessionId: targetSessionId,
        clientMessageId,
        ...(activeEditAnchorId ? { anchorId: activeEditAnchorId } : {}),
        content: messageContent,
        options: {
          ...(queuedSubmission?.options ?? buildSendOptions(messageContent)),
          attachments: uploadedAttachments,
        },
      });
      if (wasSent === false) {
        releaseSendResult();
        submitOptions?.onQuestionFailure?.(new Error('Connection unavailable.'));
        cancelSendAnimation();
        cancelReceipt();
        addMessage({
          type: 'error',
          content: 'Connection unavailable. Message was not sent; it remains in the input.',
          timestamp: new Date(),
        });
        return;
      }

      const sendReceipt = await receipt;
      releaseSendResult();
      if (!sendReceipt.accepted) {
        cancelSendAnimation();
        if (sendReceipt.retryable === false) pendingSendRef.current = null;
        if (!queuedSubmission && !activeEditAnchorId
          && (sendReceipt.code === 'RUN_IN_PROGRESS' || sendReceipt.code === 'QUEUED_MESSAGES_PENDING')) {
          const preserveComposer = inputRevisionRef.current !== inputRevisionAtSubmit
            || inputValueRef.current !== currentInput
            || attachedFiles !== currentAttachments;
          const queued = await queueMessage({
            id: clientMessageId,
            content: currentInput,
            attachments: currentAttachments,
            uploadedAttachments,
            options: buildSendOptions(currentInput),
          }, targetSessionId, submitOptions?.questionAnswer === undefined && !preserveComposer);
          if (queued) pendingSendRef.current = null;
          console.info('[ChatAdmission]', { timestamp: new Date().toISOString(), sessionId: targetSessionId, clientMessageId, queuedMessageId: queued ? clientMessageId : undefined, result: queued ? 'queued' : 'rejected', errorCode: sendReceipt.code });
          return;
        }
        submitOptions?.onQuestionFailure?.(new Error(sendReceipt.error || 'Answer was not confirmed.'));
        addMessage({ type: 'error', content: sendReceipt.error || 'The server did not confirm receipt. Your message remains in the input.', timestamp: new Date() });
        return;
      }
      pendingSendRef.current = null;

      // The ACK proves this input was sent by this client. Enrich a matching
      // authoritative row without appending a second bubble or losing its anchor.
      if(!sendReceipt.userMessageId || userMessage.sender) addMessage({ ...userMessage, sessionId: targetSessionId, realtimeMessageId: sendReceipt.userMessageId ?? `local_${clientMessageId}` });
      // Mark this request as processing only after the socket accepted the
      // frame. A failed local send must leave the composer ready to retry.
      onSessionProcessing?.(targetSessionId, {
        statusText: null,
        canInterrupt: true,
      });

      setIsUserScrolledUp(false);
      setTimeout(() => scrollToBottom(), 100);
      if (submitOptions?.questionAnswer === undefined) setEditingAnchorId(null);

      // Recorded under the (possibly just-allocated) session id, so the first
      // message of a new chat lands in the history of the session the user is
      // navigated to. Queued drafts were recorded when they were queued; the
      // consecutive-duplicate check keeps this second call a no-op.
      recordSentMessage(currentInput, targetSessionId);
      // The receipt can arrive after the user has started their next message.
      // A queued row also is not the text currently being composed.
      if (submitOptions?.questionAnswer === undefined && !queuedSubmission && inputRevisionRef.current === inputRevisionAtSubmit) {
        setInput('');
        inputValueRef.current = '';
        resetCommandMenuState();
        setAttachedFiles([]);
        setFileErrors(new Map());
        setIsTextareaExpanded(false);

        if (textareaRef.current) {
          textareaRef.current.style.height = 'auto';
        }

        if (draftScopeRef.current) {
          writeDraftText(draftScopeRef.current, '');
        }
      }
    },
    [
      selectedSession,
      accountId,
      accountName,
      askBeforeSendingOverBackgroundWork,
      canStartNewSession,
      attachedFiles,
      buildSendOptions,
      currentSessionId,
      currentProviderModel,
      editingAnchorId,
      executeCommand,
      isLoading,
      onSessionProcessing,
      onSessionEstablished,
      permissionMode,
      provider,
      queueMessage,
      recordSentMessage,
      resetCommandMenuState,
      resolvePermissionModeForProvider,
      scrollToBottom,
      selectedProject,
      sendMessage,
      subscribe,
      setInput,
      sessionKey,
      addMessage,
      setIsUserScrolledUp,
      slashCommands,
      handleGoalCommand,
      t,
      uploadFilesWithStatus,
    ],
  );

  // A new draft intent owns its own send chain even before a server session exists.
  const [outboxDraftId] = useState(() => crypto.randomUUID());
  const outboxAccount = outgoingAccount();
  const outboxScope = sessionKey ?? `${draftScope}:outbox:${outboxDraftId}`;
  const outboxScopeRef = useRef(outboxScope);
  const composerMountedRef = useRef(true);
  useLayoutEffect(() => { outboxScopeRef.current = outboxScope; }, [outboxScope]);
  useLayoutEffect(() => { composerMountedRef.current = true; return () => { composerMountedRef.current = false; }; }, []);
  const outgoing = useOutgoingMessages(outboxAccount, outboxScope, sessionKey, selectedProjectId);
  const outgoingCallbacks = useMemo(() => ({
    // Upload progress belongs to the pending bubble, not the freshly cleared composer.
    upload: uploadAttachmentFiles,
    created(job: OutgoingMessage, name: string) {
      if (composerMountedRef.current && outboxScopeRef.current === job.scope) onSessionEstablished?.(job.sessionId!, { provider: job.provider, project: job.project, summary: name });
    },
    accepted(job: OutgoingMessage, messageId: string) {
      recordSentMessage(job.content, job.sessionId!);
      if (job.delivery.mode === 'queue') {
        if (queuedDraftSessionRef.current === job.sessionId) setQueuedDrafts(previous => restoreQueuedDrafts(job.sessionId!).map(draft => ({ ...draft, attachments: draft.id === (job.queuedMessageId ?? job.id) ? job.attachments : previous.find(item => item.id === draft.id)?.attachments ?? [] })));
        return;
      }
      if (job.queuedMessageId && queuedDraftSessionRef.current === job.sessionId) {
        clearQueuedMessage(job.sessionId!, job.queuedMessageId);
        setQueuedDrafts(current => current.filter(draft => draft.id !== job.queuedMessageId));
      }
      const files = job.uploadedAttachments ?? [];
      addMessage({ type: 'user', provider: job.provider, content: job.content, timestamp: job.createdAt, sessionId: job.sessionId!, realtimeMessageId: messageId,
        sender: job.sender, images: files.filter(isImageAttachment), files: files.filter(file => !isImageAttachment(file)), ...(job.anchorId ? { replacesAnchorId: job.anchorId } : {}) });
      if (job.delivery.mode === 'send') onSessionProcessing?.(job.sessionId!, { statusText: null, canInterrupt: true });
    },
  }), [onSessionEstablished, recordSentMessage, addMessage, onSessionProcessing]);
  useEffect(() => { bindOutgoingTransport({ account: outboxAccount, send: sendMessage, subscribe }, outgoingCallbacks); }, [outboxAccount, sendMessage, subscribe, outgoingCallbacks]);

  const sendOptimistically = useCallback(async (requestedMode: 'send' | 'queue' | 'steer') => {
    if (!canSendMessagesRef.current || !selectedProject) return;
    const content = inputValueRef.current;
    const files = [...attachedFilesRef.current];
    const scope = draftScopeRef.current;
    const revision = inputRevisionRef.current;
    const target = selectedSession?.id || currentSessionId || null;
    if ((!content.trim() && !files.length) || (!target && !canStartNewSession)) return;
    let mode = requestedMode;
    const options = buildSendOptions(content);
    const background = target ? processingSessionsRef.current?.get(target) : undefined;
    if (mode === 'send' && background?.background) {
      if (backgroundSendResolverRef.current) return;
      const choice = await askBeforeSendingOverBackgroundWork(ownBackgroundTasks(background.tasks ?? []).map(task => describeBackgroundTask(task, t)));
      if (choice === 'cancel') return;
      if (choice === 'queue') mode = 'queue';
    }
    if (mode === 'send' && !editingAnchorId && outgoingMessages.snapshot().some(job => job.account === outboxAccount && (target ? job.sessionId === target : job.scope === outboxScope) && job.delivery.status !== 'blocked' && job.delivery.mode === 'send')) mode = 'queue';
    rememberMessageSendOrigin(target, content, textareaRef.current);
    const id = `send-${crypto.randomUUID()}`;
    const pending = enqueueOutgoingMessage({ id, account: outboxAccount, scope: outboxScope, sessionId: target, clientSessionId: crypto.randomUUID(), backendId: selectedProject.__hubBackendId ?? getHubResourceBackend('project', selectedProject.projectId) ?? undefined,
      project: selectedProject, provider, content, attachments: files, options, anchorId: editingAnchorId ?? undefined,
      sender: accountId !== undefined && accountName ? { userId: String(accountId), username: accountName } : undefined,
      createdAt: Date.now(), delivery: { id, mode, status: 'pending', slow: false } }, outgoingCallbacks);
    if (scope === draftScopeRef.current && revision === inputRevisionRef.current) {
      setInput(''); inputValueRef.current = ''; attachedFilesRef.current = attachedFilesRef.current.filter(file => !files.includes(file)); setAttachedFiles(current => current.filter(file => !files.includes(file)));
      setFileErrors(new Map()); resetCommandMenuState(); setEditingAnchorId(null); setIsTextareaExpanded(false);
      if (scope) writeDraftText(scope, '');
      if (textareaRef.current) textareaRef.current.style.height = 'auto';
      setIsUserScrolledUp(false); setTimeout(scrollToBottom, 0);
    }
    await pending;
  }, [selectedProject, selectedSession?.id, currentSessionId, canStartNewSession, buildSendOptions, editingAnchorId, outboxAccount, outboxScope, outgoingCallbacks, accountId, accountName, provider, askBeforeSendingOverBackgroundWork, t, resetCommandMenuState, setInput, setIsUserScrolledUp, scrollToBottom]);

  // Chat scopes with a submit still awaiting its upload or, for a brand-new
  // chat, its session id. The composer does not change until that returns (the
  // text stays, send stays enabled), so on a slow server the user submits
  // again — and each extra submit of a new chat allocated its own session and
  // sent it the same first message.
  const submittingScopesRef = useRef(new Set<string>());

  const handleSubmit = useCallback(
    async (
      event: FormEvent<HTMLFormElement> | MouseEvent | TouchEvent | KeyboardEvent<HTMLTextAreaElement>,
      queuedSubmission?: QueuedDraft,
      submitOptions?: SubmitOptions,
    ) => {
      const text = inputValueRef.current;
      const command = text.split(/\s/, 1)[0];
      const isControl = !submitOptions?.skipCommandInterception && (
        (provider === 'codex' && /^\/goal(?:\s|$)/.test(text.trim()))
        || text.trim().toLowerCase() === 'help'
        || (text.startsWith('/') && (command === '/help' || slashCommands.some(item => item.name === command && item.type !== 'skill')))
      );
      if (!queuedSubmission && submitOptions?.questionAnswer === undefined && !isControl) {
        event.preventDefault();
        await sendOptimistically(isLoading ? 'queue' : 'send');
        return;
      }
      const scope = draftScopeRef.current ?? '';
      if (submittingScopesRef.current.has(scope)) {
        // Still cancel the event: an ignored form submit must not reload the page.
        event.preventDefault();
        return;
      }
      submittingScopesRef.current.add(scope);
      try {
        await submitMessage(event, queuedSubmission, submitOptions);
      } finally {
        submittingScopesRef.current.delete(scope);
      }
    },
    [submitMessage, sendOptimistically, isLoading, provider, slashCommands],
  );

  /** Sends the current text into an active App Server turn, leaving normal submit as a queued follow-up. */
  const handleSteer = useCallback(() => {
    if (!canSendMessagesRef.current) return;
    const inputAtSend = inputValueRef.current;
    const content = inputAtSend.trim();
    if (provider === 'codex' && /^\/goal(?:\s|$)/.test(content)) { void handleSubmit(createFakeSubmitEvent()); return; }
    const targetSessionId = currentSessionId || selectedSession?.id;
    if (!canSteer || provider !== 'codex' || !isLoading || !targetSessionId || !content || attachedFiles.length || editingAnchorId || pendingSteerRef.current) return;
    void sendOptimistically('steer');
    return;

  }, [attachedFiles.length, canSteer, currentSessionId, editingAnchorId, handleSubmit, isLoading, provider, selectedSession?.id, sendOptimistically]);

  // Card replies preserve the main draft and wait for backend acknowledgement.
  const answerQuestion = useCallback(async (text: string) => {
    if (!canSendMessagesRef.current) return;
    const sendIdleAnswer = () => new Promise<void>((resolve, reject) => {
      void handleSubmit(createFakeSubmitEvent(), undefined, { questionAnswer: text, skipCommandInterception: true, onQuestionFailure: reject }).then(resolve, reject);
    });
    const sessionId = currentSessionId || selectedSession?.id;
    if (!isLoading || !canSteer) { await sendIdleAnswer(); return; }
    if (!sessionId || !subscribe) throw new Error('Question session is unavailable.');
    await new Promise<void>((resolve, reject) => {
      const clientMessageId = `question-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const cancelReceipt = observeChatReceipt({ subscribe, sessionId, clientMessageId, acceptedKind: 'chat_steer_accepted', timeoutMs: 30_000 }, (event) => {
        if (!event) { reject(new Error('Answer was not confirmed.')); return; }
        if (event.kind === 'chat_steer_accepted') { recordSentMessage(text, sessionId); resolve(); }
        else if (event.code === 'NO_ACTIVE_CODEX_TURN' || event.code === 'STEER_UNAVAILABLE') {
          void sendIdleAnswer().then(resolve, reject);
        } else reject(new Error(String(event.error || 'Answer rejected.')));
      });
      if (sendMessage({ type: 'chat.steer', sessionId, clientMessageId, content: text }) === false) {
        cancelReceipt(); reject(new Error('Connection unavailable.'));
      }
    });
  }, [isLoading, canSteer, currentSessionId, selectedSession?.id, subscribe, sendMessage, recordSentMessage, handleSubmit]);

  /** Moves one persisted queued turn into the active App Server turn after acknowledgement. */
  const steerQueuedDraft = useCallback((id: string) => {
    if (!canSendMessagesRef.current) return;
    const targetSessionId = currentSessionId || selectedSession?.id;
    const scope = queuedDraftSessionRef.current;
    const draft = queuedDrafts.find((item) => item.id === id);
    if (!selectedProject || !canSteer || provider !== 'codex' || !isLoading || !targetSessionId || !scope || scope !== targetSessionId
      || !draft?.content.trim() || draft.uploadedAttachments?.length || draft.attachments.length
      || pendingSteerRef.current || !subscribe) return;
    if (outgoing.jobs.some(job => job.queuedMessageId === id)) return;
    const clientMessageId = `queued-steer-${crypto.randomUUID()}`;
    void enqueueOutgoingMessage({ id: clientMessageId, account: outboxAccount, scope: outboxScope,
      sessionId: targetSessionId, clientSessionId: crypto.randomUUID(), backendId: selectedProject?.__hubBackendId ?? getHubResourceBackend('session', targetSessionId) ?? undefined,
      project: selectedProject!, provider, content: draft.content, attachments: [], uploadedAttachments: [], queuedMessageId: id,
      options: draft.options ?? {}, createdAt: Date.now(), delivery: { id: clientMessageId, mode: 'steer', status: 'pending', slow: false },
      sender: accountId !== undefined && accountName ? { userId: String(accountId), username: accountName } : undefined,
    }, outgoingCallbacks);
  }, [canSteer, currentSessionId, isLoading, provider, queuedDrafts, selectedSession?.id, subscribe, outgoing.jobs, outboxAccount, outboxScope, selectedProject, accountId, accountName, outgoingCallbacks]);

  useEffect(() => {
    handleSubmitRef.current = handleSubmit;
  }, [handleSubmit]);

  // Reconcile claimed turns and updates made in other tabs.
  useEffect(() => {
    if (!sessionKey) return;
    let cancelled = false;
    const reconcile = async () => {
      await hydrateChatDrafts();
      if (cancelled) return;
      const stored = restoreQueuedDrafts(sessionKey);
      setQueuedDrafts((previous) => stored.map((draft) => ({
        ...draft,
        attachments: previous.find((item) => item.id === draft.id)?.attachments ?? [],
      })));
    };
    const timer = setInterval(() => void reconcile(), 5_000);
    const reconcileWhenShown = () => {
      if (document.visibilityState === 'visible') void reconcile();
    };
    document.addEventListener('visibilitychange', reconcileWhenShown);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', reconcileWhenShown);
    };
  }, [sessionKey]);

  const editQueuedDraft = useCallback((id: string) => {
    const draft = queuedDrafts.find((item) => item.id === id);
    if (!draft) return;
    if (queuedDraftSessionRef.current) clearQueuedMessage(queuedDraftSessionRef.current, id);
    setQueuedDrafts((current) => current.filter((item) => item.id !== id));
    setInput(draft.content);
    inputValueRef.current = draft.content;
    setAttachedFiles(draft.attachments);
    textareaRef.current?.focus();
  }, [queuedDrafts, setInput]);

  const deleteQueuedDraft = useCallback((id: string) => {
    if (queuedDraftSessionRef.current) clearQueuedMessage(queuedDraftSessionRef.current, id);
    setQueuedDrafts((current) => current.filter((item) => item.id !== id));
  }, []);

  const reorderQueuedDraft = useCallback(async (sourceId: string, targetId: string) => {
    const scope = queuedDraftSessionRef.current;
    const sourceIndex = queuedDrafts.findIndex((draft) => draft.id === sourceId);
    const targetIndex = queuedDrafts.findIndex((draft) => draft.id === targetId);
    if (!scope || sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return;
    const reordered = [...queuedDrafts];
    const [moved] = reordered.splice(sourceIndex, 1);
    reordered.splice(targetIndex, 0, moved);
    setQueuedDrafts(reordered);
    try {
      await reorderQueuedMessages(scope, reordered.map((draft) => draft.id ?? ''));
    } catch (error) {
      console.error('Failed to reorder queued messages:', error);
      if (queuedDraftSessionRef.current === scope) {
        const stored = restoreQueuedDrafts(scope);
        setQueuedDrafts((previous) => stored.map((draft) => ({
          ...draft,
          attachments: previous.find((item) => item.id === draft.id)?.attachments ?? [],
        })));
      }
    }
  }, [queuedDrafts]);

  // A voice transcript either fills the input (to edit before sending) or, when the
  // user tapped "stop and send", is submitted straight away. Mirror the value into
  // inputValueRef synchronously so handleSubmit reads the new text, not the stale state.
  const handleVoiceTranscript = useCallback((text: string, send?: boolean) => {
    const base = inputValueRef.current.trim();
    const next = base ? `${base} ${text}` : text;
    setInput(next);
    inputValueRef.current = next;
    if (send) handleSubmitRef.current?.(createFakeSubmitEvent());
  }, [setInput]);

  useEffect(() => {
    inputValueRef.current = input;
  }, [input]);

  // Swap in the open scope's draft, and pick up one that arrives from another
  // device with the hydrated drafts.
  useEffect(() => {
    if (!draftScope) {
      return;
    }

    const restoreDraft = () => {
      const savedInput = readDraftText(draftScope);
      setInputState((previous) => {
        if (previous.scope === draftScope && previous.value === savedInput) {
          return previous;
        }
        inputRevisionRef.current += 1;
        inputValueRef.current = savedInput;
        return { scope: draftScope, value: savedInput };
      });
    };

    restoreDraft();
    return subscribeToChatDrafts(restoreDraft);
  }, [draftScope]);

  // Only persist text that was typed for the scope it is about to be written
  // to; see the inputState declaration for why the scope travels with the text.
  useEffect(() => {
    if (!draftScope || inputState.scope !== draftScope) {
      return;
    }
    writeDraftText(draftScope, inputState.value);
  }, [inputState, draftScope]);

  // The card is never written back to storage: the server owns the queued
  // message, and this page's copy of it may already be out of date (sent, or
  // added to from another tab). Queueing appends on the server; editing and
  // deleting clear it there.

  // Switching sessions swaps in that session's queued draft. Browser File
  // objects are local to the mounted composer, while their already-uploaded
  // descriptors restore from storage and remain sendable.
  useEffect(() => {
    queuedDraftSessionRef.current = sessionKey;
    if (!sessionKey) {
      // eslint-disable-next-line react/set-state-in-effect -- Synchronize textarea expansion state after the committed DOM height is reset.
      setQueuedDrafts([]);
      return;
    }
    setQueuedDrafts(restoreQueuedDrafts(sessionKey));
  }, [sessionKey]);

  useEffect(() => {
    if (!textareaRef.current) {
      return;
    }
    if (lastAutosizedInputRef.current === input) {
      return;
    }
    // Re-run for restored drafts and programmatic input changes. User typing is
    // already resized in onInput, so this avoids doing the same forced layout twice.
    resizeTextarea(textareaRef.current);
  }, [input, resizeTextarea]);

  useEffect(() => {
    if (!textareaRef.current || input.trim()) {
      return;
    }
    textareaRef.current.style.height = 'auto';
    setIsTextareaExpanded(false);
  }, [input]);

  const handleInputChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      const newValue = event.target.value;
      const cursorPos = event.target.selectionStart;

      setInput(newValue);
      inputValueRef.current = newValue;
      setCursorPosition(cursorPos);

      if (!newValue.trim()) {
        event.target.style.height = 'auto';
        setIsTextareaExpanded(false);
        resetCommandMenuState();
        return;
      }

      handleCommandInputChange(newValue, cursorPos);
    },
    [handleCommandInputChange, resetCommandMenuState, setCursorPosition, setInput],
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key === 'Enter') {
        const endedJustNow =
          performance.now() - lastCompositionEndAtRef.current < SAFARI_IME_RACE_WINDOW_MS;
        if (event.nativeEvent.isComposing || isComposingRef.current || endedJustNow) {
          return;
        }

        // Phone/tablet keyboards use Enter for multiline drafts. Leave it to
        // the textarea before menus, steering or queue shortcuts consume it.
        if ((isMobile || hasTouchInput) && !event.ctrlKey && !event.metaKey) {
          return;
        }

        // In an active App Server turn, the platform's command modifier takes
        // the alternate action even when a slash/file menu is open. Plain
        // Enter still lets those menus accept their highlighted item first.
        if (canSteer && isLoading && !event.shiftKey) {
          const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
          if (isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) {
            event.preventDefault();
            if (codexEnterQueues && !attachedFiles.length && !editingAnchorId) {
              handleSteer();
            } else {
              void handleSubmit(event);
            }
            return;
          }
        }
      }

      if (handleCommandMenuKeyDown(event)) {
        return;
      }

      if (handleFileMentionsKeyDown(event)) {
        return;
      }

      if (handleHistoryKeyDown(event)) {
        return;
      }

      if (event.key === 'Enter') {
        if (canSteer && isLoading && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
          event.preventDefault();
          if (codexEnterQueues || attachedFiles.length || editingAnchorId) {
            void handleSubmit(event);
          } else {
            handleSteer();
          }
        } else if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !(canSteer && isLoading)) {
          event.preventDefault();
          void handleSubmit(event);
        } else if (!event.shiftKey && !event.ctrlKey && !event.metaKey && !sendByCtrlEnter) {
          event.preventDefault();
          void handleSubmit(event);
        }
      }
    },
    [
      attachedFiles.length,
      canSteer,
      codexEnterQueues,
      editingAnchorId,
      handleCommandMenuKeyDown,
      handleFileMentionsKeyDown,
      handleHistoryKeyDown,
      handleSteer,
      handleSubmit,
      hasTouchInput,
      isLoading,
      isMobile,
      sendByCtrlEnter,
    ],
  );

  const handleTextareaClick = useCallback(
    (event: MouseEvent<HTMLTextAreaElement>) => {
      setCursorPosition(event.currentTarget.selectionStart);
    },
    [setCursorPosition],
  );

  const handleTextareaInput = useCallback(
    (event: FormEvent<HTMLTextAreaElement>) => {
      const target = event.currentTarget;
      resizeTextarea(target);
      setCursorPosition(target.selectionStart);
      syncInputOverlayScroll(target);
    },
    [resizeTextarea, setCursorPosition, syncInputOverlayScroll],
  );

  const handleAbortSession = useCallback(() => {
    if (!canAbortSession) {
      return;
    }

    const targetSessionId = selectedSession?.id || currentSessionId || null;
    if (!targetSessionId) {
      console.warn('Abort requested but no session ID is available.');
      return;
    }

    // The backend resolves the provider from the session row, so no provider
    // field is needed here.
    sendMessage({
      type: 'chat.abort',
      sessionId: targetSessionId,
    });
  }, [canAbortSession, currentSessionId, selectedSession?.id, sendMessage]);

  const handleGrantToolPermission = useCallback(
    (suggestion: { entry: string; toolName: string }) => {
      if (!suggestion || provider !== 'claude') {
        return { success: false };
      }
      return grantClaudeToolPermission(suggestion.entry);
    },
    [provider],
  );

  const handlePermissionDecision = useCallback(
    (
      requestIds: string | string[],
      decision: { allow?: boolean; message?: string; rememberEntry?: string | null; updatedInput?: unknown },
    ) => {
      const ids = Array.isArray(requestIds) ? requestIds : [requestIds];
      const validIds = ids.filter(Boolean);
      if (validIds.length === 0) {
        return;
      }

      validIds.forEach((requestId) => {
        sendMessage({
          type: 'chat.permission-response',
          sessionId: currentSessionId || selectedSession?.id,
          requestId,
          allow: Boolean(decision?.allow),
          updatedInput: decision?.updatedInput,
          message: decision?.message,
          rememberEntry: decision?.rememberEntry,
        });
      });

      setPendingPermissionRequests((previous) =>
        previous.filter((request) => !validIds.includes(request.requestId)),
      );
    },
    [sendMessage, setPendingPermissionRequests, currentSessionId, selectedSession?.id],
  );

  /** Loads an already-sent message back into the composer to be replaced. */
  const beginEditMessage = useCallback((message: ChatMessage) => {
    if (!message.transcriptAnchorId) return;
    setEditingAnchorId(message.transcriptAnchorId);
    setInput(message.content || '');
    inputValueRef.current = message.content || '';
    textareaRef.current?.focus();
  }, [setInput]);

  const cancelEditMessage = useCallback(() => {
    setEditingAnchorId(null);
    setInput('');
    inputValueRef.current = '';
  }, [setInput]);

  return {
    pendingOutgoingMessages: outgoing.messages,
    pendingOutgoingQueuedDrafts: outgoing.queued,
    input,
    setInput,
    editingAnchorId,
    beginEditMessage,
    cancelEditMessage,
    textareaRef,
    inputHighlightRef,
    isTextareaExpanded,
    slashCommandsCount,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    showFileDropdown,
    filteredFiles: filteredFiles as MentionableFile[],
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    attachedFiles,
    addQuotedText,
    setAttachedFiles,
    fileErrors,
    clearAttachmentErrors: () => setFileErrors(new Map()),
    isSubmittingGoal: pendingGoalScopes.has(draftScope ?? ''),
    isUploadingAttachments: uploadingScopes.has(draftScope ?? ''),
    getRootProps,
    getInputProps,
    isDragActive,
    openAttachmentPicker: open,
    handleSubmit,
    handleSteer,
    answerQuestion,
    steerQueuedDraft,
    backgroundSendPrompt,
    resolveBackgroundSendPrompt,
    queuedDrafts: outgoing.jobs.some(job => job.queuedMessageId && job.delivery.mode === 'steer')
      ? queuedDrafts.filter(draft => !outgoing.jobs.some(job => job.queuedMessageId === draft.id && job.delivery.mode === 'steer'))
      : queuedDrafts,
    editQueuedDraft,
    deleteQueuedDraft,
    reorderQueuedDraft,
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
  };
}
