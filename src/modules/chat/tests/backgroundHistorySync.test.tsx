import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { useBackgroundHistorySync } from '@/modules/chat/hooks/useBackgroundHistorySync';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import type { ServerEvent } from '@/shared/types';
const mock=vi.hoisted(()=>({listener:null as ((event:ServerEvent)=>void)|null}));
vi.mock('@/shared/context/WebSocketContext',()=>({useWebSocket:()=>({subscribe:(listener:(event:ServerEvent)=>void)=>{mock.listener=listener;return()=>{mock.listener=null;};}})}));
afterEach(()=>vi.useRealTimers());
test('closed views ignore streaming events; only opened views cache native text without HTTP scans',async()=>{
  vi.useFakeTimers();
  const appendRealtimeBatch=vi.fn(),fetchFromServer=vi.fn();let opened=false;
  const s={isObserved:()=>opened,appendRealtimeBatch,fetchFromServer};
  const view=renderHook(()=>useBackgroundHistorySync(s as unknown as SessionStore));
  const event={id:'text',kind:'text',sessionId:'session',content:'reply'} as ServerEvent;
  act(()=>mock.listener?.(event));expect(appendRealtimeBatch).not.toHaveBeenCalled();opened=true;
  act(()=>mock.listener?.(event));await act(async()=>{await vi.advanceTimersByTimeAsync(100);});expect(appendRealtimeBatch).toHaveBeenCalledWith('session',[event]);expect(fetchFromServer).not.toHaveBeenCalled();view.unmount();
});
test('streaming batching does not write after the visible session is closed',async()=>{
  vi.useFakeTimers();let opened=true;const updateStreaming=vi.fn();
  const s={isObserved:()=>opened,updateStreaming};
  const view=renderHook(()=>useBackgroundHistorySync(s as unknown as SessionStore));
  act(()=>mock.listener?.({kind:'stream_delta',sessionId:'s',content:'text'}));opened=false;
  await act(async()=>{await vi.advanceTimersByTimeAsync(100);});expect(updateStreaming).not.toHaveBeenCalled();view.unmount();
});


test('native text snapshots replay in one bounded batch and completion flushes the newest item',async()=>{
  vi.useFakeTimers();const appendRealtimeBatch=vi.fn();const store={isObserved:()=>true,appendRealtimeBatch};
  const view=renderHook(()=>useBackgroundHistorySync(store as unknown as SessionStore));
  act(()=>{for(let seq=1;seq<=500;seq++)mock.listener?.({kind:'text',id:'growing',sessionId:'s',role:'assistant',content:`prefix ${seq}`,timestamp:`2026-01-01T00:00:${seq===1?'00':'01'}Z`,...(seq===1?{sender:{userId:'owner',username:'Alice'}}:{}),seq,runId:'run'} as ServerEvent);});
  expect(appendRealtimeBatch).not.toHaveBeenCalled();
  act(()=>mock.listener?.({kind:'complete',sessionId:'s'}));
  expect(appendRealtimeBatch).toHaveBeenCalledOnce();expect(appendRealtimeBatch.mock.calls[0][1]).toHaveLength(1);
  expect(appendRealtimeBatch.mock.calls[0][1][0].content).toBe('prefix 500');
  expect(appendRealtimeBatch.mock.calls[0][1][0].sender?.username).toBe('Alice');
  expect(appendRealtimeBatch.mock.calls[0][1][0].timestamp).toBe('2026-01-01T00:00:00Z');
  await act(async()=>{await vi.advanceTimersByTimeAsync(100);});expect(appendRealtimeBatch).toHaveBeenCalledOnce();view.unmount();
});
