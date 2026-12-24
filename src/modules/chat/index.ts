export { default as ChatInterface } from '@/modules/chat/ChatInterface';
export { getClaudeSettings } from '@/modules/chat/utils/chatStorage';

// Workspace retains history while resetting project-specific composer state.
export { useSessionStore } from '@/modules/chat/hooks/useSessionStore';

export { useObservedGoalStatus, useObservedGoalPresence } from '@/modules/chat/hooks/useObservedGoalStatus';

export { useBackgroundHistorySync } from '@/modules/chat/hooks/useBackgroundHistorySync';

export { countSessionOutlines, clearSessionOutlines } from '@/modules/chat/utils/sessionOutlineCache';
export { failedOutgoingIds, discardFailedOutgoing } from '@/modules/chat/utils/outgoingMessages';

export { GlobalMessageProvider } from '@/modules/chat/GlobalMessageProvider';
export { useGlobalMessageStore } from '@/modules/chat/context/GlobalMessageContext';
