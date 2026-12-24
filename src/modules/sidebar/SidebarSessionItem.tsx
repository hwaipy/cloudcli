import type { TFunction } from 'i18next';
import { CheckSquare, Square } from 'lucide-react';
import type { KeyboardEvent } from 'react';
import { memo, useEffect, useState } from 'react';

import { SessionActivitySpinner } from '@/modules/sidebar/SessionActivitySpinner';
import { useObservedGoalStatus, useObservedGoalPresence } from '@/modules/chat';
import { useOptionalAuth } from '@/modules/auth';
import { useCompactSidebar } from '@/modules/sidebar/hooks/useCompactSidebar';
import { useSessionMenuActions } from '@/modules/sidebar/hooks/useSessionMenuActions';
import SessionNameEditor from '@/modules/sidebar/SessionNameEditor';
import SessionOptions from '@/modules/sidebar/SessionOptions';
import SidebarRowOptions from '@/modules/sidebar/SidebarRowOptions';
import { createSessionViewModel } from '@/modules/sidebar/utils/sidebarProjectFormatting';
import { PROVIDER_LABELS } from '@/shared/constants';
import { useSessionNeedsInput } from '@/shared/context/SessionInputStatus';
import type { LLMProvider, Project, ProjectSession, SessionWithProvider } from '@/shared/types';
import { Tooltip, buttonVariants, useAppContextMenu } from '@/shared/ui';
import { cn, formatCompactAge } from '@/shared/utils';

type SidebarSessionItemProps = {
  project: Project;
  session: SessionWithProvider;
  selectedSession: ProjectSession | null;
  isProcessing: boolean;
  /** The session's turn has ended but the agents, workflows or commands it launched still run. */
  hasBackgroundWork: boolean;
  currentTime: Date;
  /** Resolved for this row, so a keystroke elsewhere does not invalidate it. */
  isEditing: boolean;
  renameDraft: string;
  onRenameDraftChange: (draft: string) => void;
  onStartEditingSession: (projectId: string, sessionId: string, initialName: string) => void;
  onCancelEditingSession: () => void;
  onSaveEditingSession: (projectName: string, sessionId: string, summary: string, provider: LLMProvider) => void;
  onProjectSelect: (project: Project) => void;
  onSessionSelect: (session: SessionWithProvider, projectName: string) => void;
  onDeleteSession: (sessionId: string, sessionTitle: string) => void;
  /** Branches this session into an independent one; absent when its provider cannot. */
  onForkSession?: (session: SessionWithProvider) => void;
  /** This project's list is in bulk-selection mode: the row acts as a checkbox and hides its options. */
  isSelecting: boolean;
  /** Ticked for the pending bulk delete. Resolved by the list, which never ticks a running row. */
  isChecked: boolean;
  /** Takes the owning projectId so this memoized row binds itself without the list making a closure per row. */
  onToggleSessionSelected: (projectId: string, sessionId: string) => void;
  t: TFunction;
};

/** The read marker is scoped to the signed-in account and this session. */
function readSeenActivity(storageKey: string | null): string | null {
  if (!storageKey) return null;
  try {
    return localStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

/** Rendered by SidebarProjectSessions for one session row, including its rename, copy and delete controls. */
function SidebarSessionItem({
  project,
  session,
  selectedSession,
  isProcessing,
  hasBackgroundWork,
  currentTime,
  isEditing,
  renameDraft,
  onRenameDraftChange,
  onStartEditingSession,
  onCancelEditingSession,
  onSaveEditingSession,
  onProjectSelect,
  onSessionSelect,
  onDeleteSession,
  onForkSession,
  isSelecting,
  isChecked,
  onToggleSessionSelected,
  t,
}: SidebarSessionItemProps) {
  const openContextMenu = useAppContextMenu();
  const needsInput = useSessionNeedsInput(session.id);
  const goalStatus = useObservedGoalStatus(session.id);
  const isGoalWork = useObservedGoalPresence(session.id);
  const goalNotice = ({blocked:'Blocked',paused:'Paused',budgetLimited:'Budget limit',usageLimited:'Usage limit'} as Record<string,string>)[goalStatus || ''];
  const isCompact = useCompactSidebar();
  const sessionView = createSessionViewModel(session, currentTime, t);
  const isSelected = selectedSession?.id === session.id;
  const account = useOptionalAuth()?.user;
  const seenStorageKey = account
    ? `cloudcli-seen-session:${String(account.id ?? account.username)}:${session.id}`
    : null;
  // Keep the last viewed activity across row remounts and page refreshes.
  const [seenActivity, setSeenActivity] = useState(() => ({
    key: seenStorageKey,
    timestamp: readSeenActivity(seenStorageKey),
  }));
  const seenTimestamp = seenActivity.key === seenStorageKey
    ? seenActivity.timestamp
    : readSeenActivity(seenStorageKey);
  if (isSelected && !isProcessing && !hasBackgroundWork && sessionView.sessionTime && seenTimestamp !== sessionView.sessionTime) {
    setSeenActivity({ key: seenStorageKey, timestamp: sessionView.sessionTime });
  }
  useEffect(() => {
    // A response that finishes while this session is open has already been
    // viewed; one finishing after the user leaves should light the dot.
    if (!isSelected || isProcessing || hasBackgroundWork || !sessionView.sessionTime) return;
    if (seenStorageKey) {
      try {
        localStorage.setItem(seenStorageKey, sessionView.sessionTime);
      } catch { /* A full or disabled storage only loses read state across reloads. */ }
    }
  }, [hasBackgroundWork, isProcessing, isSelected, seenStorageKey, seenTimestamp, sessionView.sessionTime]);
  const compactSessionAge = formatCompactAge(sessionView.sessionTime, currentTime);
  // Background work takes the recent-activity dot's place: the session is
  // still doing something, which says more than that it was touched lately.
  const showBackgroundIndicator = hasBackgroundWork;
  const showRecentIndicator = !showBackgroundIndicator && !isProcessing && !isSelected
    && sessionView.isActive && seenTimestamp !== sessionView.sessionTime;
  const indicatorLabel = showBackgroundIndicator
    ? t('tooltips.backgroundWorkIndicator', { defaultValue: 'Background work running' })
    : t('tooltips.activeSessionIndicator');
  const providerLabel = PROVIDER_LABELS[session.__provider];

  const selectMobileSession = () => {
    onProjectSelect(project);
    onSessionSelect(session, project.projectId);
  };

  const saveEditedSession = () => {
    onSaveEditingSession(project.projectId, session.id, renameDraft, session.__provider);
  };

  const requestDeleteSession = () => {
    onDeleteSession(session.id, sessionView.sessionName);
  };

  // A running session cannot be deleted, so it cannot be ticked either; the row
  // still renders, locked, instead of disappearing from the list mid-selection.
  const isSelectable = isSelecting && !isProcessing;
  const toggleSelected = () => {
    onToggleSessionSelected(project.projectId, session.id);
  };
  // Space activates neither the desktop anchor nor the compact div, and Enter
  // only the anchor, so both keys are handled here and tick either row alike.
  const handleSelectionKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!isSelectable || (event.key !== ' ' && event.key !== 'Enter')) {
      return;
    }
    event.preventDefault();
    toggleSelected();
  };
  const SelectionIcon = isChecked ? CheckSquare : Square;
  const selectionIcon = isSelecting ? (
    <SelectionIcon
      className={cn(
        'h-4 w-4 flex-shrink-0',
        isChecked ? 'text-primary' : 'text-muted-foreground',
        !isSelectable && 'opacity-40',
      )}
      aria-hidden="true"
    />
  ) : null;

  const startMobileRename = () => {
    onStartEditingSession(project.projectId, session.id, sessionView.sessionName);
  };

  const menuItems = useSessionMenuActions({
    sessionId: session.id, provider: session.__provider, isProcessing,
    onRename: startMobileRename,
    onFork: onForkSession ? () => onForkSession(session) : undefined,
    onDelete: requestDeleteSession,
  });

  const DesktopRow = isEditing ? 'div' : 'a';

  return (
    <div className="group relative" onContextMenu={(event) => {
      if (isSelecting || (event.target instanceof Element && event.target.closest('input,textarea,[contenteditable="true"]'))) return;
      openContextMenu(event, menuItems, { includeGeneric: false });
    }}>
      {(showBackgroundIndicator || showRecentIndicator) && (
        <div className="absolute left-0 top-1/2 flex h-2 w-2 -translate-x-1 -translate-y-1/2 items-center justify-center leading-none">
          <Tooltip content={indicatorLabel} position="right">
            <div
              role="status"
              aria-label={indicatorLabel}
              className={cn(
                'h-2 w-2 rounded-full',
                showBackgroundIndicator
                  ? 'bg-purple-500 dark:bg-purple-400'
                  : 'bg-green-500',
              )}
            />
          </Tooltip>
        </div>
      )}

      {isCompact && (
      <div>
        <div
          role={isSelecting ? 'checkbox' : undefined}
          aria-checked={isSelecting ? isChecked : undefined}
          aria-disabled={isSelecting && !isSelectable ? true : undefined}
          tabIndex={isSelecting ? 0 : undefined}
          className={cn(
            'relative mx-1 my-[0.1rem] flex h-[1.8rem] items-center rounded-lg px-2 transition-colors duration-150 active:scale-[0.98] hover:bg-accent/60',
            isSelected && 'bg-accent/80',
            isChecked && 'bg-primary/10',
          )}
          onClick={isEditing ? undefined : isSelecting ? (isSelectable ? toggleSelected : undefined) : selectMobileSession}
          onKeyDown={isSelecting ? handleSelectionKeyDown : undefined}
        >
          <div className="flex w-full min-w-0 items-center gap-2">
            {selectionIcon}

            <div className="flex min-w-0 flex-1 items-center gap-2">
                {isEditing ? (
                  <SessionNameEditor value={renameDraft} onChange={onRenameDraftChange}
                    onSave={saveEditedSession} onCancel={onCancelEditingSession} />
                ) : (
                  <div className="min-w-0 flex-1 truncate text-sm font-normal text-foreground" title={sessionView.sessionName}>
                    {sessionView.sessionName}
                  </div>
                )}
                {goalNotice ? <span role="status" title="Goal 状态；打开会话查看详情" className="ml-auto shrink-0 text-[11px] font-medium text-amber-600 dark:text-amber-400">{goalNotice}</span> : needsInput ? <span role="status" className="ml-auto shrink-0 text-[11px] font-medium text-amber-600 dark:text-amber-400">Need input</span> : isProcessing ? (
                  <span className="ml-auto flex-shrink-0">
                    <Tooltip content={isGoalWork ? 'Goal 会话运行中' : t('tooltips.processingSessionIndicator', 'Processing session')} position="top">
                      <span className="flex h-5 w-5 items-center justify-center rounded-md text-muted-foreground">
                        <SessionActivitySpinner goal={isGoalWork} />
                      </span>
                    </Tooltip>
                  </span>
                ) : compactSessionAge && (
                  <span className="ml-auto flex-shrink-0 text-[11px] text-muted-foreground">{compactSessionAge}</span>
                )}
            </div>

            {!isSelecting && !isEditing && (
              <SidebarRowOptions
                label="Session options"
                ariaLabel={`Session options for ${sessionView.sessionName}`}
                items={menuItems}
                sheet={{ name: sessionView.sessionName, description: `${providerLabel} session`, groupLabel: '会话操作' }}
              />
            )}
          </div>
        </div>
      </div>
      )}

      {!isCompact && (
      <div>
        <DesktopRow
          href={isEditing ? undefined : `/session/${session.id}`}
          role={isSelecting ? 'checkbox' : undefined}
          aria-checked={isSelecting ? isChecked : undefined}
          aria-disabled={isSelecting && !isSelectable ? true : undefined}
          className={cn(
            buttonVariants({ variant: 'ghost' }),
            'h-[1.8rem] min-w-0 w-full justify-start rounded-lg bg-transparent px-2 py-1 text-left font-normal transition-colors duration-150',
            isSelecting ? 'pr-2' : 'pr-11',
            isSelected ? 'bg-accent/80' : 'hover:bg-accent/60',
            isChecked && 'bg-primary/10',
          )}
          // Left-click keeps in-app navigation; Ctrl/Cmd-click and
          // middle-click use the href to open another tab/window; the context
          // menu shares SessionOptions actions. Selection mode ticks the row instead.
          onClick={(event) => {
            if (isEditing) return;
            if (isSelecting) {
              event.preventDefault();
              if (isSelectable) {
                toggleSelected();
              }
              return;
            }
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            onSessionSelect(session, project.projectId);
          }}
          onKeyDown={isSelecting ? handleSelectionKeyDown : undefined}
        >
          <div className="flex w-full min-w-0 items-center gap-2">
            {selectionIcon}
            <div className="flex min-w-0 flex-1 items-center gap-2">
                {isEditing ? (
                  <SessionNameEditor value={renameDraft} onChange={onRenameDraftChange}
                    onSave={saveEditedSession} onCancel={onCancelEditingSession} />
                ) : (
                  <div className="min-w-0 flex-1 truncate text-sm font-normal text-foreground" title={sessionView.sessionName}>
                    {sessionView.sessionName}
                  </div>
                )}
                {goalNotice ? <span role="status" title="Goal 状态；打开会话查看详情" className="ml-auto shrink-0 text-[11px] font-medium text-amber-600 dark:text-amber-400">{goalNotice}</span> : needsInput ? <span role="status" className="ml-auto shrink-0 text-[11px] font-medium text-amber-600 dark:text-amber-400">Need input</span> : isProcessing ? (
                  <span
                    className={cn(
                      'ml-auto flex-shrink-0 transition-opacity duration-200',
                      isEditing && 'opacity-0',
                    )}
                  >
                    <Tooltip content={isGoalWork ? 'Goal 会话运行中' : t('tooltips.processingSessionIndicator', 'Processing session')} position="top">
                      <span className="flex h-5 w-5 items-center justify-center rounded-md text-muted-foreground">
                        <SessionActivitySpinner goal={isGoalWork} />
                      </span>
                    </Tooltip>
                  </span>
                ) : compactSessionAge && (
                  <span
                    className={cn(
                      'ml-auto flex-shrink-0 text-[11px] text-muted-foreground transition-opacity duration-200',
                      isEditing && 'opacity-0',
                    )}
                  >
                    {compactSessionAge}
                  </span>
                )}
            </div>
          </div>
        </DesktopRow>

        {!isSelecting && !isEditing && (
          <SessionOptions
            items={menuItems}
            className="absolute right-2 top-1/2 -translate-y-1/2 transform transition-all duration-200"
            sessionId={session.id}
            sessionName={sessionView.sessionName}
            provider={session.__provider}
            projectId={project.projectId}
            isProcessing={isProcessing}
            isEditing={isEditing}
            renameDraft={renameDraft}
            onRenameDraftChange={onRenameDraftChange}
            onStartEditingSession={onStartEditingSession}
            onCancelEditingSession={onCancelEditingSession}
            onSaveEditingSession={onSaveEditingSession}
            onDeleteSession={onDeleteSession}
            onFork={onForkSession ? () => onForkSession(session) : undefined}
            t={t}
          />
        )}
      </div>
      )}
    </div>
  );
}

/**
 * Memoized: a websocket session delta re-renders the sidebar roughly every
 * 0.5-2s during a run, and a rename keystroke re-renders it per character.
 *
 * SidebarProjectSessions hands every row but the one being renamed a constant
 * draft, and the session objects come from a per-project cache, so the compare
 * succeeds for the rest. See sidebarRowProps.test.tsx.
 */
export default memo(SidebarSessionItem);
