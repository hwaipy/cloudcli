import { useEffect, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';

import { HistoryContext } from '@/modules/chat/context/GlobalMessageContext';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { useHubArchiveSync } from '@/modules/chat/hooks/useHubArchiveSync';
import { useBackgroundHistorySync } from '@/modules/chat/hooks/useBackgroundHistorySync';
import { uploadAttachmentFiles, updateOutgoingSyncQueue } from '@/shared/utils';
import { bindOutgoingTransport, outgoingAccount, outgoingMessages } from '@/modules/chat/utils/outgoingMessages';
import { useWebSocket } from '@/shared/context/WebSocketContext';

/** App owns authenticated message transport, history and outbox independently of chat views. */
export function GlobalMessageProvider({ children }: { children: ReactNode }) {
  const store = useSessionStore();
  const { sendMessage, subscribe } = useWebSocket();
  useBackgroundHistorySync(store);
  useHubArchiveSync(store);
  useEffect(() => () => { outgoingMessages.dispose(); updateOutgoingSyncQueue(0, 0); }, []);
  const jobs = useSyncExternalStore(outgoingMessages.subscribe, outgoingMessages.snapshot, outgoingMessages.snapshot);
  useEffect(() => {
    const own = jobs.filter(job => job.account === outgoingAccount());
    updateOutgoingSyncQueue(own.filter(job => job.delivery.status !== 'blocked').length, own.filter(job => job.delivery.status === 'blocked').length);
  }, [jobs, store]);
  useEffect(() => {
    bindOutgoingTransport({ account: outgoingAccount(), send: sendMessage, subscribe }, { upload: uploadAttachmentFiles });
  }, [sendMessage, subscribe, store]);
  return <HistoryContext.Provider value={store}>{children}</HistoryContext.Provider>;
}
