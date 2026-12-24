import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import os from 'node:os';
import path from 'node:path';
import { createGzip, gunzipSync } from 'node:zlib';

import { getGlobalImageAssetsDir } from '@/shared/image-attachments.js';
import { messageReplicationOutbox } from '@/modules/message-sync/event-outbox.service.js';
import type { MessageArchiveManifest, NormalizedMessage } from '@/shared/types.js';

const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
// The native transcript and immutable layer cache are the durable retry source.
// Checkpoints advance only after Hub confirms the complete manifest commit.
let wakePublisher: ((sessionId: string) => void) | undefined;

/** WebSocket writers/watcher notifications wake replication independently of
 * client subscriptions. Transcript snapshots preserve all tool and nested rows. */
export function requestMessageReplication(sessionId: string): void { wakePublisher?.(sessionId); }

/** Backend registration starts one outbound, bounded publisher. A lost request
 * is retried from its immutable local snapshot and content hashes are deduped
 * on Hub. No browser connection or backend account token participates. */
export function startMessagePublisher(settings: {hubUrl: URL; key: string; id: string}): () => void {
  const hub = new URL(settings.hubUrl); hub.protocol = ['wss:','https:'].includes(hub.protocol) ? 'https:' : 'http:'; hub.pathname = '/'; hub.search = '';
  const statePath = path.join(os.homedir(), '.cloudcli', `message-sync-${settings.id}.json`);
  const checkpoints = new Map<string, {fingerprint:string;ownerId:string|null;revision?:string;generation?:number}>();
  const dirty = new Set<string>();
  const sourceFailures = new Map<string,number>();
  const needsRepair = new Set<string>();
  const lastSnapshots = new Map<string,number>();
  let reportedIncomplete=false;
  let wakeTimer:ReturnType<typeof setTimeout>|undefined;
  let drainLive:(()=>Promise<void>)|undefined;
  let publishingStates=false,lastStateVersion=0,remoteStateVersion=0;
  let heartbeatPending=false;
  let stopped = false, working = false, retryAt = 0, loaded = false, lastStatus = 0;
  const controller = new AbortController();
  const wake = (id: string) => { dirty.add(id); if(!wakeTimer)wakeTimer=setTimeout(()=>{wakeTimer=undefined;void tick();},100); };
  wakePublisher = wake;
  async function request(operation: string, body: unknown) {
    const response = await fetch(new URL(`/hub/message-sync/${operation}`, hub), { method:'POST',headers:{Authorization:`Bearer ${settings.key}`,'X-CloudCLI-Backend':settings.id,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.any([controller.signal,AbortSignal.timeout(30000)]) });
    if (!response.ok) throw new Error(`Hub message sync HTTP ${response.status}`);
    return response.json() as Promise<{missing?:string[];cursor?:number;epoch?:string;stateVersion?:number;heads?:Record<string,string>}>;
  }
  async function syncStates() {
    if(stopped||publishingStates)return;
    publishingStates=true;
    try {
      const {getConnection}=await import('@/modules/database/index.js');const db=getConnection();
      const hasMappings=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='hub_user_mappings'").get());
      const sessions=db.prepare(`SELECT s.session_id AS sessionId,s.provider,${hasMappings?'h.hub_user_id':'NULL'} AS ownerId,
        CASE WHEN s.side_chat_parent_id IS NOT NULL THEN 'side' WHEN s.isArchived=1 OR p.isArchived=1 THEN 'archived'
        WHEN s.isStashed=1 OR p.isStashed=1 THEN 'stashed' ELSE 'active' END AS state
        FROM sessions s LEFT JOIN projects p ON p.project_path=s.project_path
        ${hasMappings?'LEFT JOIN hub_user_mappings h ON h.user_id=s.owner_user_id':''} ORDER BY s.session_id`).all() as Array<{sessionId:string;provider:string;ownerId:string|null;state:string}>;
      const {peekGoalMetadata}=await import('@/modules/continuous-tasks/index.js');
      const metadata=sessions.map(({provider,...row})=>({...row,goal:row.state==='active'&&provider==='codex'?peekGoalMetadata(row.sessionId):{state:provider==='codex'?'unknown':'none',checkedAt:null,stale:provider==='codex'}}));
      const outbox=messageReplicationOutbox();
      const version=outbox.filingInventory(JSON.stringify(metadata),remoteStateVersion);
      if(version!==lastStateVersion){await request('states',{version,sessions:metadata});lastStateVersion=version;}
    }catch(error){if(!stopped)console.warn('[Message sync] Filing inventory deferred:',(error as Error).message);}
    finally{publishingStates=false;}
  }
  async function bytesManifest(data:Buffer) {
    const chunks:string[]=[];
    for(let start=0;start<data.length;start+=256*1024) {
      const chunk=data.subarray(start,start+256*1024),hash=digest(chunk);
      if((await request('missing',{hashes:[hash]})).missing?.includes(hash))await request('chunk',{hash,data:chunk.toString('base64')});
      chunks.push(hash);
    }
    return {chunks,bytes:data.length};
  }
  async function fileManifest(file: string, limit?:number) {
    const chunks: string[] = [];
    const handle = await fs.open(file,'r');
    let bytes=0;
    try {
      while (!stopped) {
        if(limit!==undefined&&bytes>=limit)break;
        const buffer=Buffer.allocUnsafe(limit===undefined?256*1024:Math.min(256*1024,limit-bytes));
        const {bytesRead}=await handle.read(buffer,0,buffer.length,null);
        if (!bytesRead) break;
        const data=buffer.subarray(0,bytesRead), hash=digest(data);
        const missing=(await request('missing',{hashes:[hash]})).missing;
        if (missing?.includes(hash)) await request('chunk',{hash,data:data.toString('base64')});
        chunks.push(hash); bytes+=bytesRead;
        // Large historical files yield to newly accepted live messages.
        await drainLive?.();
      }
    } finally { await handle.close(); }
    if (stopped) throw new Error('Publisher stopped');
    if(limit!==undefined&&bytes!==limit)throw new Error('Native history changed during upload');
    return {chunks,bytes};
  }
  async function save() {
    await fs.mkdir(path.dirname(statePath),{recursive:true,mode:0o700});
    const temporary=`${statePath}.${process.pid}.tmp`;
    await fs.writeFile(temporary,JSON.stringify([...checkpoints]),{mode:0o600}); await fs.rename(temporary,statePath);
  }
  async function tick() {
    if (stopped || working || Date.now()<retryAt) return;
    working=true;
    try {
      if (!loaded) {
        try { for (const [id,value] of JSON.parse(await fs.readFile(statePath,'utf8'))) checkpoints.set(id,value); } catch { /* First run or disposable checkpoint corruption: safely backfill again. */ }
        loaded=true;
      }
      const [{getConnection},{sessionsService}]=await Promise.all([import('@/modules/database/index.js'),import('@/modules/providers/index.js')]);
      const db=getConnection();
      const hasMappings=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='hub_user_mappings'").get());
      const rows=db.prepare(`SELECT s.session_id,s.jsonl_path,s.updated_at,s.custom_name,s.isArchived,s.isStashed,s.side_chat_parent_id,s.project_path,s.owner_user_id,
        ${hasMappings?'h.hub_user_id':'NULL'} AS hub_user_id FROM sessions s ${hasMappings?'LEFT JOIN hub_user_mappings h ON h.user_id=s.owner_user_id':''}`)
        .all() as Array<{session_id:string;jsonl_path:string|null;updated_at:string;custom_name:string;isArchived:number;isStashed:number;side_chat_parent_id:string|null;project_path:string;owner_user_id:number|null;hub_user_id:string|null}>;
      if(Date.now()-lastStatus>60000) {
        const status=await request('status',{total:rows.filter(row=>row.jsonl_path).length,completed:[...checkpoints.values()].filter(value=>value.fingerprint).length});
        for(const [id,checkpoint] of checkpoints)if(status.heads?.[id]!==checkpoint.revision){dirty.add(id);needsRepair.add(id);}
        if(typeof status.stateVersion==='number'&&status.stateVersion!==lastStateVersion) {
          // A restored Hub may have lost states; republish even when its version is lower.
          remoteStateVersion=Math.max(remoteStateVersion,status.stateVersion);lastStateVersion=0;
        }
        reportedIncomplete=rows.filter(row=>row.jsonl_path).length>checkpoints.size;
        lastStatus=Date.now();
      }
      const outbox=messageReplicationOutbox();
      drainLive=async()=>{for(let count=0;count<30&&!stopped;count++) {
        const event=outbox.next(); if(!event)break;
        const row=db.prepare(`SELECT s.session_id,${hasMappings?'h.hub_user_id':'NULL'} AS hub_user_id FROM sessions s ${hasMappings?'LEFT JOIN hub_user_mappings h ON h.user_id=s.owner_user_id':''} WHERE s.session_id=?`).get(event.session) as {session_id:string;hub_user_id:string|null}|undefined;
        // A deleted conversation must not be resurrected by a delayed upload.
        if(!row){outbox.acknowledge(event.id);continue;}
        const projected=JSON.parse(event.projected) as NormalizedMessage|null;
        const detailRef=projected?.historyToolDetail;
        let captured=event.canonical;
        if(!captured) {
          let detail:string|undefined;
          if(detailRef) {
            try {detail=JSON.stringify(await sessionsService.fetchHistoryDetail(event.session,detailRef.revision,detailRef.id));}
            catch { /* Original input/results remain durable even after the live detail cache expires. */ }
          }
          // Freeze enrichment and attribution before uploading. A lost ACK must
          // retry byte-identical manifests even while the live tool keeps growing.
          captured=outbox.capture(event.id,JSON.stringify({ownerId:row.hub_user_id,detail}));
        }
        const canonical=JSON.parse(captured) as {ownerId:string|null;detail?:string};
        const files:MessageArchiveManifest['files']={'event.json':await bytesManifest(Buffer.from(event.full)),'projected.json':await bytesManifest(Buffer.from(event.projected))};
        if(canonical.detail)files['detail.json']=await bytesManifest(Buffer.from(canonical.detail));
        const images=(Array.isArray(projected?.images)?projected.images:[]) as Array<{historyAsset?:{id:string;revision:string}}>;
        const manifest:MessageArchiveManifest={sessionId:event.session,ownerId:canonical.ownerId,revision:event.id,
          metadata:{live:true,generation:event.generation,controlKind:projected?.kind,hidden:!projected,itemKey:projected?.id?JSON.stringify([event.session,projected.runId,projected.kind,projected.id]):undefined,detailRevision:detailRef?.revision,detailId:detailRef?.id,assetRevision:images.find(image=>image.historyAsset)?.historyAsset?.revision,assetIds:images.flatMap(image=>image.historyAsset?[image.historyAsset.id]:[])},
          files,missingAttachments:[]};
        await request('commit',manifest);
        // Remember live-only sessions before ACK so deletion before their first
        // native snapshot still produces a Hub tombstone after restart.
        if(!checkpoints.has(event.session)){checkpoints.set(event.session,{fingerprint:'',ownerId:canonical.ownerId,generation:event.generation});await save();}
        outbox.acknowledge(event.id);
      }};
      await drainLive();
      if(outbox.next()) { if(!wakeTimer)wakeTimer=setTimeout(()=>{wakeTimer=undefined;void tick();},100); return; }
      const existing=new Set(rows.map(row=>row.session_id));
      for (const [id,previous] of checkpoints) if (!existing.has(id)) {
        const manifest:MessageArchiveManifest={sessionId:id,ownerId:previous.ownerId,revision:digest(`deleted:${id}:${previous.fingerprint}:${outbox.generation(id)}`),metadata:{deleted:true,generation:outbox.generation(id)},files:{},missingAttachments:[]};
        await request('commit',manifest); checkpoints.delete(id); await save();
      }
      // Recent sessions first; the remaining old/archived/side-chat sessions are
      // backfilled once and checked by cheap source metadata on later scans.
      rows.sort((a,b)=>(dirty.has(b.session_id)?1:0)-(dirty.has(a.session_id)?1:0)||String(b.updated_at).localeCompare(String(a.updated_at)));
      for (const row of rows) {
        if (stopped) break;
        if ((sourceFailures.get(row.session_id)??0)>Date.now()) continue;
        if (!row.jsonl_path) continue; // No accepted native history yet; never replace it with a fake empty archive.
        const source=await fs.stat(row.jsonl_path).catch(()=>null);
        if (!source) continue;
        const generation=outbox.generation(row.session_id);
        const fingerprint=digest(JSON.stringify([row,source.ino,source.size,source.mtimeMs,generation]));
        const previous=checkpoints.get(row.session_id);
        if (previous?.fingerprint===fingerprint && !needsRepair.has(row.session_id)) {dirty.delete(row.session_id);continue;}
        if(previous&&(previous.generation??0)===generation&&Date.now()-(lastSnapshots.get(row.session_id)??0)<15000)continue;
        let directory:string;
        try { directory=await sessionsService.exportMessageArchive(row.session_id); }
        catch(error) {
          sourceFailures.set(row.session_id,Date.now()+60000);
          console.warn('[Message sync] History backfill deferred for session',row.session_id,(error as Error).message);
          continue;
        }
        const files:MessageArchiveManifest['files']={};
        for (const name of ['outline.gz','index.gz','details.pack','full.gz']) files[name]=await fileManifest(path.join(directory,name));
        // Keep the native record too: normalized UI histories may deliberately
        // cap large outputs or omit protocol records. Exact source prefixes
        // preserve those bytes and inherited/subagent rollouts on Hub.
        const sourceIndex=JSON.parse(gunzipSync(await fs.readFile(path.join(directory,'index.gz'))).toString()) as {stamps?:Array<{path:string;size:number;inode:number}>};
        const nativeSources:Array<{path:string;file:string;sourceBytes:number}>=[];
        for(const stamp of sourceIndex.stamps??[]) {
          if(!/\.jsonl(?:\.zst)?$/.test(stamp.path)||!Number.isSafeInteger(stamp.size)||stamp.size<0)continue;
          const current=await fs.stat(stamp.path);
          if(current.ino!==stamp.inode||current.size<stamp.size)throw new Error('Native history was replaced before upload');
          const name=`native/${digest(stamp.path)}/${path.basename(stamp.path)}${stamp.path.endsWith('.zst')?'':'.gz'}`;
          if(stamp.path.endsWith('.zst'))files[name]=await fileManifest(stamp.path,stamp.size);
          else {
            const temporary=path.join(os.homedir(),'.cloudcli','message-sync',`source-${digest(stamp.path)}.gz`);
            await fs.mkdir(path.dirname(temporary),{recursive:true,mode:0o700});
            try {
              if(stamp.size)await pipeline(createReadStream(stamp.path,{start:0,end:stamp.size-1}),createGzip(),createWriteStream(temporary,{mode:0o600}));
              else await fs.writeFile(temporary,Buffer.from([31,139,8,0,0,0,0,0,0,3,3,0,0,0,0,0,0,0,0,0]),{mode:0o600});
              files[name]=await fileManifest(temporary);
            }finally{await fs.rm(temporary,{force:true});}
          }
          const after=await fs.stat(stamp.path);
          if(after.ino!==stamp.inode||after.size<stamp.size)throw new Error('Native history changed during upload');
          nativeSources.push({path:stamp.path,file:name,sourceBytes:stamp.size});
        }
        const missingAttachments:string[]=[];
        const full=JSON.parse(gunzipSync(await fs.readFile(path.join(directory,'outline.gz'))).toString()) as {messages:Array<{images?:Array<{path?:string}>;files?:Array<{path?:string}>}>};
        const references=new Set(full.messages.flatMap(message=>[...(message.images??[]),...(message.files??[])].map(asset=>asset.path).filter((file):file is string=>typeof file==='string'&&Boolean(file))));
        const assetsRoot=await fs.realpath(getGlobalImageAssetsDir()).catch(()=>getGlobalImageAssetsDir());
        for (const file of references) {
          const canonical=await fs.realpath(file).catch(()=>null);
          // Only explicit uploaded attachments, never arbitrary project/citation
          // paths or symlinks escaping the upload directory, are read as blobs.
          if (!canonical || !canonical.startsWith(`${assetsRoot}${path.sep}`) || !(await fs.stat(canonical)).isFile()) { missingAttachments.push(file); continue; }
          files[`assets/${digest(file)}/${path.basename(file)}`]=await fileManifest(canonical);
        }
        const current=db.prepare('SELECT owner_user_id FROM sessions WHERE session_id=?').get(row.session_id) as {owner_user_id:number|null}|undefined;
        if(!current||current.owner_user_id!==row.owner_user_id||outbox.generation(row.session_id)!==generation) {
          wake(row.session_id);return; // A reset/delete during chunk upload invalidates this snapshot.
        }
        const metadata={...row,historyRevision:path.basename(directory),nativeSources,generation};
        const revision=digest(JSON.stringify({files,metadata,missingAttachments}));
        const manifest:MessageArchiveManifest={sessionId:row.session_id,ownerId:row.hub_user_id,revision,metadata,files,missingAttachments};
        if(previous&&previous.ownerId!==row.hub_user_id)await request('commit',{sessionId:row.session_id,ownerId:previous.ownerId,revision:digest(`reowned:${previous.revision}:${row.hub_user_id}:${generation}`),metadata:{deleted:true,generation},files:{},missingAttachments:[]});
        await request('commit',manifest);lastSnapshots.set(row.session_id,Date.now());needsRepair.delete(row.session_id);
        checkpoints.set(row.session_id,{fingerprint,ownerId:row.hub_user_id,revision,generation}); dirty.delete(row.session_id); await save();
        if(reportedIncomplete&&!rows.some(other=>other.jsonl_path&&!checkpoints.has(other.session_id))){lastStatus=0;reportedIncomplete=false;}
        // Bound old-history work so interactive runs retain event-loop time.
        await new Promise<void>(resolve=>setImmediate(resolve));
        if(!wakeTimer)wakeTimer=setTimeout(()=>{wakeTimer=undefined;void tick();},100);
        break; // Re-evaluate dirty/new sessions before continuing historical backfill.
      }
      retryAt=0;
    } catch (error) {
      if (!stopped) { retryAt=Date.now()+15000; console.warn('[Message sync] Upload deferred; local history retained:', (error as Error).message); }
    } finally { working=false;drainLive=undefined; }
  }
  // Independent of history uploads and native RPCs, so long tasks stay known.
  const heartbeat=setInterval(()=>{
    if(stopped||heartbeatPending)return;heartbeatPending=true;
    void request('heartbeat',{}).catch(()=>{}).finally(()=>{heartbeatPending=false;});
  },15000);heartbeat.unref();
  const timer=setInterval(()=>{void tick();void syncStates();},3000); timer.unref(); void syncStates();void tick();
  return () => { stopped=true;controller.abort();clearInterval(timer);clearInterval(heartbeat);clearTimeout(wakeTimer);if(wakePublisher===wake)wakePublisher=undefined; };
}
