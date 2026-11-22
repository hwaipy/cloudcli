import { Edit2, ExternalLink, GitBranch, Trash2 } from 'lucide-react';

import { useSessionFilingMenu } from '@/modules/sidebar/context/SessionFilingContext';
import { useSessionForkingProviders } from '@/shared/hooks/useProviderCapabilities';
import type { ActionMenuItem, LLMProvider } from '@/shared/types';
import { getSessionPageUrl } from '@/shared/utils';

type SessionMenuOptions = {
  sessionId: string;
  provider: LLMProvider;
  isProcessing: boolean;
  onRename?: () => void;
  onFork?: () => void;
  onDelete?: () => void;
};

/** Sidebar rows and SessionOptions share every action, ordering and availability rule. */
export function useSessionMenuActions({ sessionId, provider, isProcessing, onRename, onFork, onDelete }: SessionMenuOptions): ActionMenuItem[] {
  const filingItems = useSessionFilingMenu(sessionId);
  const forkableProviders = useSessionForkingProviders();
  return [
    ...(onRename ? [{ key: 'rename', label: '重命名', icon: Edit2, onSelect: onRename }] : []),
    // Electron delegates new windows to the system browser; web/PWA opens a separate browser tab.
    { key: 'open-browser', label: '在浏览器打开', icon: ExternalLink, onSelect: () => { window.open(getSessionPageUrl(sessionId), '_blank', 'noopener,noreferrer'); } },
    ...(onFork && forkableProviders.has(provider) ? [{ key: 'fork', label: '分叉会话', icon: GitBranch, disabled: isProcessing, onSelect: onFork }] : []),
    ...filingItems,
    ...(onDelete ? [{ key: 'delete', label: '删除', icon: Trash2, disabled: isProcessing, isDanger: true, showDividerBefore: true, onSelect: onDelete }] : []),
  ];
}
