import { render } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { GlobalMessageProvider } from '@/modules/chat/GlobalMessageProvider';
import { BusySessionIdsContext } from '@/shared/context/SessionProtectionContext';
const mock=vi.hoisted(()=>({store:{getRevision:()=>0},background:vi.fn(),hub:vi.fn(),bind:vi.fn(),send:vi.fn(),subscribe:vi.fn(),dispose:vi.fn(),jobs:[]}));
vi.mock('@/modules/chat/hooks/useSessionStore',()=>({useSessionStore:()=>mock.store}));
vi.mock('@/modules/chat/hooks/useBackgroundHistorySync',()=>({useBackgroundHistorySync:mock.background}));
vi.mock('@/modules/chat/hooks/useHubArchiveSync',()=>({useHubArchiveSync:mock.hub}));
vi.mock('@/shared/context/WebSocketContext',()=>({useWebSocket:()=>({sendMessage:mock.send,subscribe:mock.subscribe})}));
vi.mock('@/modules/chat/utils/outgoingMessages',()=>({outgoingAccount:()=>'account',bindOutgoingTransport:mock.bind,outgoingMessages:{snapshot:()=>mock.jobs,subscribe:()=>()=>{},dispose:mock.dispose}}));
test('app owns outgoing transport and Active Hub sync without automatically subscribing every busy session',()=>{
  const view=render(<BusySessionIdsContext.Provider value={new Set(['unopened'])}><GlobalMessageProvider><span>workspace</span></GlobalMessageProvider></BusySessionIdsContext.Provider>);
  expect(mock.bind).toHaveBeenCalled();expect(mock.background).toHaveBeenCalledWith(mock.store);expect(mock.hub).toHaveBeenCalledWith(mock.store);expect(mock.send).not.toHaveBeenCalled();
  view.unmount();expect(mock.dispose).toHaveBeenCalled();
});
