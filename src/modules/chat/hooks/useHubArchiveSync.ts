import { useEffect } from 'react';

import type { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { api } from '@/shared/api';
import { isHubRuntime, registerHubResourceBackend, updateHubArchiveSync } from '@/shared/utils';
import { updateObservedGoalMetadata } from '@/modules/chat/hooks/useObservedGoalStatus';
import type { GoalSyncMetadata, NormalizedMessage } from '@/shared/types';

type SessionVersion = { backendId:string;sessionId:string;cursor:number;updatedAt:number;snapshotRevision:string|null;snapshotCursor:number|null;goal?:GoalSyncMetadata };
type Change = { revision:string;deleted:boolean;event?:NormalizedMessage;metadata?:{live?:boolean};missingAttachments?:string[] };

/** One compact Active inventory replaces backend scans and global event replay.
 * Only changed Active sessions download data; opened inactive chats refresh themselves. */
export function useHubArchiveSync(store:ReturnType<typeof useSessionStore>) {
  useEffect(()=>{
    if(!isHubRuntime()||typeof api.hub.activeMessageVersions!=='function')return;
    // Catalog polling must continue while slow transcripts download, so filing
    // transitions can cancel queued work without waiting behind a large history.
    let stopped=false,version='',waiting=0,timer:ReturnType<typeof setTimeout>|undefined;
    let inventory=new Map<string,SessionVersion>();
    const pending=new Set<string>(),running=new Set<string>(),failures=new Set<string>();
    const checkpoints=new Map<string,{cursor:number;updatedAt:number;snapshotRevision:string|null}>();
    const appliedResets=new Set<string>(),unresolvedResets=new Set<string>(),incomplete=new Set<string>();
    const controller=new AbortController();
    const keyOf=(row:SessionVersion)=>JSON.stringify([row.backendId,row.sessionId]);
    const report=()=>updateHubArchiveSync(running.size,pending.size,failures.size+incomplete.size+unresolvedResets.size,waiting);
    async function download(key:string) {
      const row=inventory.get(key); if(!row)return;
      const alive=()=>!stopped&&inventory.has(key);
      const saved=await store.readHubCheckpoint(row.sessionId);
      if(saved&&saved.cursor>=row.cursor&&saved.updatedAt>=row.updatedAt){checkpoints.set(key,saved);return;}
      await store.hydrateHubCache(row.sessionId);
      let cursor=saved?.cursor??0,snapshot=saved?.snapshotRevision??null,latest=row;
      // A snapshot already owns all events through snapshotCursor. Replaying
      // those thousands of old items first wastes CPU and renders obsolete rows.
      if(row.snapshotRevision && snapshot!==row.snapshotRevision) {
        const slot=await store.fetchFromServer(row.sessionId,{background:true,canRequest:alive});
        if(!alive())return;
        if(!slot||slot.status==='error')throw new Error('Hub bootstrap history download failed');
        snapshot=row.snapshotRevision;
        if(Number.isSafeInteger(row.snapshotCursor)&&row.snapshotCursor!==null)cursor=Math.max(cursor,row.snapshotCursor);
      }
      while(alive()) {
        const response=await api.hub.messageChanges(cursor,{hubBackendId:row.backendId,signal:AbortSignal.any([controller.signal,AbortSignal.timeout(30000)])},row.sessionId);
        if(!response.ok)throw new Error(`HTTP ${response.status}`);
        const page=await response.json() as {cursor:number;hasMore:boolean;changes:Change[];session?:SessionVersion&{active:number}};
        if(!alive()||!page.session?.active)return;
        if(!Number.isSafeInteger(page.cursor)||page.cursor<cursor||!Array.isArray(page.changes))throw new Error('Invalid Hub cursor');
        latest={...row,...page.session};
        let events: NormalizedMessage[] = [];
        const flush = () => { if(events.length){store.appendRealtimeBatch(row.sessionId,events,{durable:true});events=[];} };
        for(const change of page.changes) {
          if(!alive())return;
          if(change.deleted||change.event?.kind==='history_reverted') {
            flush();
            const reset=key+change.revision;
            if(!appliedResets.has(reset)){store.resetHistory(row.sessionId);appliedResets.add(reset);}
            snapshot=null;unresolvedResets.add(key);
          }
          if(!change.metadata?.live){if(change.missingAttachments?.length)incomplete.add(key);else incomplete.delete(key);}
          const event=change.event;
          if(event&&['text','thinking','tool_use'].includes(event.kind)&&typeof event.id==='string')events.push(event);
        }
        flush();
        cursor=page.cursor;
        if(!page.hasMore)break;
        // Let input and paint run between replay pages even when responses are cached.
        await new Promise<void>(resolve=>setTimeout(resolve,0));
      }
      if(!alive())return;
      if(latest.snapshotRevision&&snapshot!==latest.snapshotRevision) {
        const slot=await store.fetchFromServer(row.sessionId,{background:true,canRequest:alive});
        if(!alive())return;
        if(!slot||slot.status==='error')throw new Error('Hub history download failed');
        snapshot=latest.snapshotRevision;unresolvedResets.delete(key);
      }
      const checkpoint={cursor,updatedAt:latest.updatedAt,snapshotRevision:snapshot};
      if(alive()){await store.commitHubCheckpoint(row.sessionId,checkpoint);checkpoints.set(key,checkpoint);failures.delete(key);}
    }
    function drain() {
      for(const key of pending) {
        if(stopped||running.size>=2)break;
        if(running.has(key))continue;
        pending.delete(key);running.add(key);report();
        void download(key).catch(()=>{if(inventory.has(key))failures.add(key);}).finally(()=>{
          running.delete(key);if(!stopped){report();drain();}
        });
      }
    }
    async function poll() {
      try {
        const response=await api.hub.activeMessageVersions(version,{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(30000)])});
        if(response.status!==304) {
          if(!response.ok)throw new Error(`HTTP ${response.status}`);
          const data=await response.json() as {version:string;sessions:SessionVersion[];backends?:Array<{replication:string}>};
          if(typeof data.version!=='string'||!Array.isArray(data.sessions))throw new Error('Invalid Active inventory');
          inventory=new Map(data.sessions.map(row=>[keyOf(row),row]));version=data.version;
          waiting=data.backends?.filter(row=>row.replication!=='ready').length??0;
          for(const row of data.sessions){registerHubResourceBackend('session',row.sessionId,row.backendId);if(row.goal)updateObservedGoalMetadata(row.sessionId,row.goal);}
          for(const key of pending)if(!inventory.has(key))pending.delete(key);
          for(const key of failures)if(!inventory.has(key))failures.delete(key);
          for(const key of incomplete)if(!inventory.has(key))incomplete.delete(key);
          for(const key of unresolvedResets)if(!inventory.has(key))unresolvedResets.delete(key);
        }
        failures.delete('inventory');
        // Checkpoints are loaded lazily from tiny IDB metadata, never full bodies.
        for(const [key,row] of inventory) {
          if(running.has(key)||pending.has(key))continue;
          const checkpoint=checkpoints.get(key);
          if(!checkpoint||checkpoint.cursor<row.cursor||checkpoint.updatedAt<row.updatedAt)pending.add(key);
        }
        drain();report();
      } catch {if(!stopped){failures.add('inventory');report();}}
      if(!stopped)timer=setTimeout(()=>{void poll();},failures.has('inventory')?5000:1000);
    }
    void poll();
    return()=>{stopped=true;controller.abort();clearTimeout(timer);updateHubArchiveSync(0,0);};
  },[store]);
}
