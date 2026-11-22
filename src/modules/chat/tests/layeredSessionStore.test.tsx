import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import { registerHubResourceBackend } from '@/shared/utils';
import type { NormalizedMessage } from '@/shared/types';
const mock = vi.hoisted(() => ({ request: vi.fn(), detail: vi.fn(), account: 'one' }));
vi.mock('@/shared/api', () => ({ api: { providers: { sessionMessages: mock.request, historyDetail: mock.detail } } }));
vi.mock('@/modules/auth', () => ({ useOptionalAuth: () => ({ user: { id: mock.account } }) }));
const ref = { sessionId: 'layered', revision: 'r1', groupId: 'g1', count: 3, counts: { '运行脚本': 3 }, endTimestamp: '2026-11-19T00:00:02.000Z' };
const row: NormalizedMessage = { id: 'group', kind: 'tool_use', sessionId: 'layered', provider: 'codex', timestamp: '2026-11-19T00:00:01.000Z', toolId: 'g1', toolName: 'HistoryToolGroup', historyToolGroup: ref };
const response = (messages: NormalizedMessage[], historyRevision?: string) => ({ ok: true, json: async () => ({ data: { messages, total: messages.length, hasMore: false, historyRevision } }) });
beforeEach(() => { mock.account = 'one'; mock.request.mockReset(); mock.detail.mockReset(); registerHubResourceBackend('session', 'layered', 'backend-one'); });
test('loads the entire outline and preserves lazy references through projection', async () => {
    const prose = Array.from({ length: 250 }, (_, i): NormalizedMessage => ({ id: `text${i}`, kind: 'text', role: 'assistant', content: `answer ${i}`, timestamp: '2026-11-19T00:00:00Z', sessionId: 'layered', provider: 'codex' }));
    mock.request.mockResolvedValue(response([...prose, row], 'r1'));
    const { result } = renderHook(() => useSessionStore());
    await act(async () => { await result.current.fetchFromServer('layered', { limit: 100 }); });
    expect(mock.request.mock.calls[0][1].view).toBe('outline');
    expect(result.current.getMessages('layered')).toHaveLength(251);
    expect(result.current.getSessionSlot('layered')?.historyRevision).toBe('r1');
    expect(normalizedToChatMessages(result.current.getMessages('layered')).at(-1)?.historyToolGroup).toEqual(ref);
});
test('refresh replaces realtime tools represented by a group but keeps newer tools', async () => {
    mock.request.mockResolvedValue(response([row], 'r1'));
    const { result } = renderHook(() => useSessionStore());
    act(() => {
        result.current.appendRealtime('layered', { ...row, id: 'old-tool', historyToolGroup: undefined, toolId: 'native-one' });
        result.current.appendRealtime('layered', { ...row, id: 'new-tool', historyToolGroup: undefined, toolId: 'native-new', timestamp: '2026-11-19T00:00:03Z' });
    });
    await act(async () => { await result.current.fetchFromServer('layered'); });
    expect(result.current.getMessages('layered').map(message => message.id)).toEqual(['group', 'new-tool']);
});
test('full export explicitly requests tool payloads without replacing the outline cache', async () => {
    mock.request.mockResolvedValueOnce(response([row], 'r1')).mockResolvedValueOnce(response([{ ...row, historyToolGroup: undefined, id: 'full', toolInput: { command: 'full script' } }]));
    const { result } = renderHook(() => useSessionStore());
    await act(async () => { await result.current.fetchFromServer('layered'); });
    const full = await result.current.fetchFullTranscript('layered');
    expect(full[0].toolInput).toEqual({ command: 'full script' });
    expect(mock.request.mock.calls[1][1]).toEqual({ limit: null, offset: 0 });
    expect(result.current.getMessages('layered')[0].historyToolGroup).toEqual(ref);
});
test('backend and account changes cannot reuse another scope’s cached transcript', async () => {
    mock.request.mockResolvedValue(response([row], 'r1'));
    const { result, rerender } = renderHook(() => useSessionStore());
    await act(async () => { await result.current.fetchFromServer('layered'); });
    registerHubResourceBackend('session', 'layered', 'backend-two');
    expect(result.current.getMessages('layered')).toHaveLength(0);
    registerHubResourceBackend('session', 'layered', 'backend-one');
    expect(result.current.getMessages('layered')).toHaveLength(1);
    mock.account = 'two';
    rerender();
    expect(result.current.getMessages('layered')).toHaveLength(0);
});


test('an acknowledged local sender enriches one bubble without overwriting an authenticated remote author',async()=>{
 mock.request.mockResolvedValue(response([],'r1'));const {result}=renderHook(()=>useSessionStore());
 const user:NormalizedMessage={id:'accepted-local',kind:'text',role:'user',sessionId:'layered',provider:'codex',timestamp:'2026-11-20T00:00:00Z',content:'my input',transcriptAnchorId:'anchor'};
 act(()=>{result.current.appendRealtime('layered',user);result.current.confirmUserSender('layered',user.id,{userId:'me',username:'Alice'});});
 expect(result.current.getMessages('layered')).toHaveLength(1);expect(result.current.getMessages('layered')[0].sender?.username).toBe('Alice');expect(result.current.getMessages('layered')[0].transcriptAnchorId).toBe('anchor');
 act(()=>result.current.appendRealtime('layered',{...user,transcriptAnchorId:'native-enriched'}));
 expect(result.current.getMessages('layered')[0].sender?.username).toBe('Alice');
 act(()=>result.current.confirmUserSender('layered',user.id,{userId:'other',username:'Bob'}));expect(result.current.getMessages('layered')[0].sender?.username).toBe('Alice');
});

 test('export hydrates live tools missing from a stale history without inflating the visible cache',async()=>{
 mock.request.mockResolvedValue(response([],'r1'));
 const {result}=renderHook(()=>useSessionStore());
 const live={...row,id:'live-row',historyToolGroup:undefined,toolName:'Bash',toolId:'live-native',toolInput:{},historyToolDetail:{sessionId:'layered',revision:'live_rev',id:'payload',version:1}};
 act(()=>result.current.appendRealtime('layered',live));
 mock.detail.mockResolvedValue({ok:true,json:async()=>({data:{...live,toolInput:{command:'full live command'},toolResult:{content:'full live output',isError:false}}})});
 const exported=await result.current.fetchFullTranscript('layered');
 expect(mock.detail).toHaveBeenCalledTimes(1);expect(exported[0].toolInput).toEqual({command:'full live command'});
 expect(result.current.getMessages('layered')[0].toolInput).toEqual({});
 });
