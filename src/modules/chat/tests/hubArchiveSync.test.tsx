import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { useHubArchiveSync } from '@/modules/chat/hooks/useHubArchiveSync';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
const harness=vi.hoisted(()=>({changes:vi.fn(),inventory:vi.fn()}));
vi.mock('@/shared/api',()=>({api:{hub:{messageChanges:harness.changes,activeMessageVersions:harness.inventory}}}));
vi.mock('@/shared/utils',async()=>({...await vi.importActual('@/shared/utils'),isHubRuntime:()=>true}));
beforeEach(()=>vi.useFakeTimers());
afterEach(()=>{vi.useRealTimers();harness.changes.mockReset();harness.inventory.mockReset();});
const row=(id='active',cursor=2,revision:string|null='snapshot')=>({backendId:'backend',sessionId:id,cursor,updatedAt:cursor,snapshotRevision:revision,snapshotCursor:revision?cursor-1:null});
const inventory=(rows:unknown[],version='v1')=>new Response(JSON.stringify({version,sessions:rows}));
const page=(session:ReturnType<typeof row>,changes:unknown[]=[],hasMore=false)=>new Response(JSON.stringify({cursor:session.cursor,session:{...session,active:1},changes,hasMore}));
function store() {return {readHubCheckpoint:vi.fn().mockResolvedValue(undefined),hydrateHubCache:vi.fn(),commitHubCheckpoint:vi.fn(),appendRealtimeBatch:vi.fn(),resetHistory:vi.fn(),fetchFromServer:vi.fn().mockResolvedValue({status:'idle'})};}
const advance=async(ms=100)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms);});
test('one Active inventory drives scoped light events and snapshots; unchanged versions download nothing',async()=>{
  const s=store(),session=row(),text={id:'reply',kind:'text',role:'assistant',content:'reply'};
  harness.inventory.mockResolvedValueOnce(inventory([session])).mockImplementation(()=>Promise.resolve(new Response(null,{status:304})));
  harness.changes.mockImplementation(()=>Promise.resolve(page(session,[{revision:'event',metadata:{live:true},event:text}])));
  const view=renderHook(()=>useHubArchiveSync(s as unknown as SessionStore));await advance(2100);
  expect(s.appendRealtimeBatch).toHaveBeenCalledWith('active',[text],{durable:true});expect(s.fetchFromServer).toHaveBeenCalledOnce();
  expect(harness.changes).toHaveBeenCalledOnce();expect(harness.changes.mock.calls[0]).toEqual([1,expect.objectContaining({hubBackendId:'backend'}),'active']);
  expect(harness.inventory.mock.calls[1][0]).toBe('v1');expect(s.commitHubCheckpoint).toHaveBeenCalledWith('active',{cursor:2,updatedAt:2,snapshotRevision:'snapshot'});view.unmount();
});
test('persisted unchanged checkpoint skips both transcript hydration and network download',async()=>{
  const s=store();s.readHubCheckpoint.mockResolvedValue({cursor:2,updatedAt:2,snapshotRevision:'snapshot'});
  harness.inventory.mockImplementation(()=>Promise.resolve(inventory([row()])));
  const view=renderHook(()=>useHubArchiveSync(s as unknown as SessionStore));await advance(2100);
  expect(harness.changes).not.toHaveBeenCalled();expect(s.hydrateHubCache).not.toHaveBeenCalled();view.unmount();
});
test('inactive sessions are never scheduled; a filing transition cancels an outstanding download',async()=>{
  const s=store();let finish!:(value:Response)=>void;
  harness.inventory.mockResolvedValueOnce(inventory([row('active',2,null)])).mockImplementation(()=>Promise.resolve(inventory([],'v2')));
  harness.changes.mockImplementation(()=>new Promise<Response>(resolve=>{finish=resolve;}));
  const view=renderHook(()=>useHubArchiveSync(s as unknown as SessionStore));await advance(1100);
  await act(async()=>finish(page(row(),[{revision:'late',metadata:{live:true},event:{id:'late',kind:'text',content:'late'}}])));
  expect(s.appendRealtimeBatch).not.toHaveBeenCalled();expect(s.fetchFromServer).not.toHaveBeenCalled();expect(s.commitHubCheckpoint).not.toHaveBeenCalled();view.unmount();
});
test('one failed snapshot does not advance its cursor or block other sessions, reset retries only once',async()=>{
  const s=store();s.readHubCheckpoint.mockResolvedValue({cursor:0,updatedAt:0,snapshotRevision:'snapshot'});s.fetchFromServer.mockResolvedValueOnce({status:'error'}).mockResolvedValue({status:'idle'});
  harness.inventory.mockImplementation(()=>Promise.resolve(inventory([row()])));
  harness.changes.mockImplementation(()=>Promise.resolve(page(row(),[{revision:'reset',event:{kind:'history_reverted'}}])));
  const view=renderHook(()=>useHubArchiveSync(s as unknown as SessionStore));await advance(1100);
  expect(harness.changes.mock.calls.slice(0,2).map(call=>call[0])).toEqual([0,0]);expect(s.resetHistory).toHaveBeenCalledOnce();expect(s.commitHubCheckpoint).toHaveBeenCalledOnce();view.unmount();
});
test('two bounded workers let another session complete while the first download waits',async()=>{
  const s=store();let finish!:(value:Response)=>void;
  harness.inventory.mockImplementation(()=>Promise.resolve(inventory([row('slow'),row('fast'),row('next')])));
  harness.changes.mockImplementation((_cursor:number,_options:unknown,id:string)=>id==='slow'?new Promise<Response>(resolve=>{finish=resolve;}):Promise.resolve(page(row(id))));
  const view=renderHook(()=>useHubArchiveSync(s as unknown as SessionStore));await advance();
  expect(s.commitHubCheckpoint.mock.calls.map(call=>call[0])).toEqual(['fast','next']);
  view.unmount();await act(async()=>finish(page(row('slow'))));expect(s.commitHubCheckpoint).toHaveBeenCalledTimes(2);
});

test('a replay page is applied in one batch rather than remerging every historical event',async()=>{
  const s=store(),session=row();
  const events=Array.from({length:500},(_,i)=>({id:`reply-${i}`,kind:'text',role:'assistant',content:`reply ${i}`}));
  harness.inventory.mockImplementation(()=>Promise.resolve(inventory([session])));
  harness.changes.mockImplementation(()=>Promise.resolve(page(session,events.map(event=>({revision:event.id,metadata:{live:true},event})))));
  const view=renderHook(()=>useHubArchiveSync(s as unknown as SessionStore));await advance();
  expect(s.appendRealtimeBatch).toHaveBeenCalledExactlyOnceWith('active',events,{durable:true});
  view.unmount();
});


test('a cold large session loads its snapshot first and skips the replay prefix it already owns',async()=>{
  const s=store();let ready!:(slot:{status:string})=>void;
  s.fetchFromServer.mockImplementation(()=>new Promise(resolve=>{ready=resolve;}));
  const session={...row('large',6000),snapshotCursor:5990};
  harness.inventory.mockImplementation(()=>Promise.resolve(inventory([session])));
  harness.changes.mockImplementation(()=>Promise.resolve(page(session,[{revision:'new',event:{id:'new',kind:'text',content:'after snapshot'}}])));
  const view=renderHook(()=>useHubArchiveSync(s as unknown as SessionStore));await advance();
  expect(harness.changes).not.toHaveBeenCalled();expect(s.commitHubCheckpoint).not.toHaveBeenCalled();
  await act(async()=>ready({status:'idle'}));
  expect(harness.changes.mock.calls[0][0]).toBe(5990);
  expect(s.fetchFromServer).toHaveBeenCalledOnce();expect(s.appendRealtimeBatch).toHaveBeenCalledOnce();
  expect(s.commitHubCheckpoint).toHaveBeenCalledWith('large',expect.objectContaining({cursor:6000}));view.unmount();
});

test('Goal-only metadata updates do not download transcripts',async()=>{
 const {useObservedGoalMetadata}=await import('@/modules/chat/hooks/useObservedGoalStatus');
 const s=store();s.readHubCheckpoint.mockResolvedValue({cursor:2,updatedAt:2,snapshotRevision:'snapshot'});
 harness.inventory.mockImplementation(()=>Promise.resolve(inventory([{...row('goal-meta'),goal:{state:'paused',checkedAt:123,stale:true}}])));
 const view=renderHook(()=>{useHubArchiveSync(s as unknown as SessionStore);return useObservedGoalMetadata('goal-meta');});
 await advance(2100);
 expect(view.result.current?.state).toBe('paused');
 expect(harness.changes).not.toHaveBeenCalled();expect(s.fetchFromServer).not.toHaveBeenCalled();
 view.unmount();
});
