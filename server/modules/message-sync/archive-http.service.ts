import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { gzip, gunzipSync } from 'node:zlib';

import mime from 'mime-types';

import type { MessageArchiveManifest, NotificationReadTarget } from '@/shared/types.js';
import type { createMessageArchiveStore } from '@/modules/message-sync/archive-store.service.js';

type Identity={id:string;isAdmin:boolean};
type Store=ReturnType<typeof createMessageArchiveStore>;
function json(response:ServerResponse,status:number,data:unknown) {
  const bytes=Buffer.from(JSON.stringify(data));
  const send=(body:Buffer,compressed=false)=>{
    if(response.destroyed)return;
    response.writeHead(status,{'Content-Type':'application/json','Content-Length':body.length,
      'Cache-Control':'private, no-store','Vary':'Accept-Encoding',...(compressed?{'Content-Encoding':'gzip'}:{})});
    response.end(body);
  };
  const acceptsGzip=String(response.req?.headers['accept-encoding']??'').split(',').some(value=>{
    const match=value.trim().match(/^gzip(?:\s*;\s*q=([0-9.]+))?$/i);return match&&(!match[1]||Number(match[1])>0);
  });
  // Compress off the event loop and publish an exact encoded length. Electron's
  // protocol forwarding otherwise cannot measure a chunked, decoded JSON body.
  if(bytes.length>=1024&&acceptsGzip)gzip(bytes,(error,compressed)=>send(error?bytes:compressed,!error));
  else send(bytes);
}
async function body(request:IncomingMessage) {
  const chunks:Buffer[]=[];let bytes=0;
  for await(const chunk of request) {
    bytes+=chunk.length;if(bytes>2*1024*1024)throw new Error('Archive request too large');chunks.push(Buffer.from(chunk));
  }
  const raw=Buffer.concat(chunks);
  return {data:JSON.parse(raw.toString()) as Record<string,unknown>,raw};
}
function integer(value:string|null) { const n=Number(value??0);if(!Number.isSafeInteger(n)||n<0)throw new Error('Invalid cursor or offset');return n; }

/** Hub routes call this before backend availability checks. A mirrored session
 * remains readable when its source is offline; uploads use the backend's key,
 * reads use the Hub account and owner scope on every layer and attachment.
 * A Buffer result delegates a partially mirrored POST to the backend with its
 * original body; false delegates an untouched request. */
export async function handleMessageArchiveRequest(request:IncomingMessage,response:ServerResponse,store:Store,
  authenticateBackend:(backend:string)=>boolean,authenticateUser:()=>Identity|null,knownBackends:()=>Array<{id:string;online?:boolean}>=()=>[]):Promise<boolean|Buffer> {
  const url=new URL(request.url??'/','http://hub.local');
  const backend=request.headers['x-cloudcli-backend']??url.searchParams.get('hub_backend');
  const upload=url.pathname.match(/^\/hub\/message-sync\/(status|heartbeat|states|missing|chunk|commit)$/);
  if(upload) {
    if(request.method!=='POST'||typeof backend!=='string'||!authenticateBackend(backend)){json(response,401,{error:'Backend key required'});return true;}
    try {
      const {data:input}=await body(request);
      if(upload[1]==='status')json(response,200,store.status(backend,{total:Number(input.total??0),completed:Number(input.completed??0)}));
      else if(upload[1]==='heartbeat'){store.publisherHeartbeat(backend);json(response,200,{ok:true});}
      else if(upload[1]==='states'){store.applyStates(backend,Number(input.version),input.sessions);json(response,200,{ok:true});}
      else if(upload[1]==='missing') {
        if(!Array.isArray(input.hashes)||input.hashes.length>256||input.hashes.some(hash=>typeof hash!=='string'||!/^[a-f0-9]{64}$/.test(hash)))throw new Error('Invalid object list');
        json(response,200,{missing:(input.hashes as string[]).filter(hash=>!store.has(hash))});
      } else if(upload[1]==='chunk') {
        if(typeof input.hash!=='string'||typeof input.data!=='string')throw new Error('Invalid chunk');
        store.put(input.hash,Buffer.from(input.data,'base64'));json(response,200,{ok:true});
      } else json(response,200,{cursor:store.commit(backend,input as MessageArchiveManifest)});
    } catch { if(!response.headersSent)json(response,400,{error:'Archive upload rejected; retain local data and retry'}); }
    return true;
  }
  if(url.pathname==='/hub/message-sync/notification-state') {
    const identity=authenticateUser();
    if(!identity||!String(request.headers.authorization??'').startsWith('Bearer ')){json(response,401,{error:'Hub bearer login required'});return true;}
    if(request.method!=='POST'){json(response,405,{error:'POST required'});return true;}
    try {
      const {data:input}=await body(request);
      if(!Array.isArray(input.targets)||input.targets.length>500||input.targets.some(t=>!t||typeof t.backendId!=='string'||!t.backendId||typeof t.sessionId!=='string'||!t.sessionId||t.backendId.length>200||t.sessionId.length>200||(t.historyRevision!==undefined&&(typeof t.historyRevision!=='string'||t.historyRevision.length>200))||(t.cursor!==undefined&&(!Number.isSafeInteger(t.cursor)||t.cursor<0))))throw Error('Invalid targets');
      json(response,200,{sessions:store.notificationStates(identity,input.targets as NotificationReadTarget[],input.markRead===true)});
    }catch{json(response,400,{error:'Invalid notification state request'});}
    return true;
  }
  const changes=url.pathname==='/hub/message-sync/changes';
  const active=url.pathname==='/hub/message-sync/active';
  const history=url.pathname.match(/^\/api\/providers\/sessions\/([^/]+)\/(messages|history-progress|history\/([^/]+)\/(groups|tools|assets)\/([^/]+))$/);
  const attachment=url.pathname.match(/^\/api\/assets\/(?:images|files)\/([^/]+)$/);
  const liveCalls=url.pathname.match(/^\/api\/providers\/sessions\/([^/]+)\/history\/(live_[^/]+)\/live-calls$/);
  if(!active&&!changes&&!history&&!attachment&&!liveCalls)return false;
  if(request.method!=='GET'&&!(liveCalls&&request.method==='POST'))return false;
  const identity=authenticateUser();
  if(!identity){json(response,401,{error:'Hub login required',code:'HUB_AUTH_REQUIRED'});return true;}
  try {
    if(changes||active){
      const reports=store.publishers();
      const sources=knownBackends();
      const backends=sources.map(backend=>{
        const report=reports.find(report=>report.backend===backend.id);
        return {id:backend.id,replication:!report?'unavailable':report.completed<report.total?'backfilling':'ready'};
      });
      if(active) {
        // State-change age is not liveness. A healthy publisher confirms its
        // unchanged observations; unknown/stale observations remain unknown.
        const healthy=new Set(sources.filter(source=>source.online===true&&reports.some(report=>report.backend===source.id&&Date.now()-report.seen<90000)).map(source=>source.id));
        const sessions=store.activeInventory(identity,healthy);
        const version=createHash('sha256').update(JSON.stringify({sessions,backends})).digest('hex');
        if(url.searchParams.get('version')===version){response.writeHead(304,{'Cache-Control':'private, no-store'}).end();return true;}
        json(response,200,{version,sessions,backends});return true;
      }
      const session=url.searchParams.get('session_id');
      if(session&&typeof backend!=='string')throw new Error('Explicit backend required');
      json(response,200,{...store.changes(integer(url.searchParams.get('after')),identity,session?{backend:backend as string,session,activeOnly:url.searchParams.get('scope')==='active'}:undefined),backends});return true;
    }
    if(typeof backend!=='string')return false;
    if(liveCalls) {
      if(!store.hasLiveRevision(backend,decodeURIComponent(liveCalls[1]),decodeURIComponent(liveCalls[2]),identity))return false;
      const {data:input,raw}=await body(request);
      if(!Array.isArray(input.ids)||input.ids.length>200||!input.ids.every(id=>typeof id==='string'))throw new Error('Invalid live tool IDs');
      const calls=input.ids.map(id=>{
        const row=store.live(backend,decodeURIComponent(liveCalls[1]),decodeURIComponent(liveCalls[2]),id,identity);
        return row?{id,name:row.toolName??'Tool',preview:JSON.stringify(row.toolInput??{}).slice(0,200),timestamp:row.timestamp,status:row.status,version:row.historyToolDetail?.version??0,isError:Boolean(row.toolResult?.isError)}:null;
      });
      if(calls.some(row=>!row))return raw; // Proxy fallback must replay the exact consumed request body.
      json(response,200,{success:true,data:{calls,total:calls.length,hasMore:false}});return true;
    }
    if(attachment) {
      const asset=store.asset(backend,decodeURIComponent(attachment[1]),identity);if(!asset)return false;
      response.writeHead(200,{'Content-Type':mime.lookup(attachment[1])||'application/octet-stream','Cache-Control':'private, no-store','Content-Length':asset.manifest.files[asset.name].bytes,'X-Content-Type-Options':'nosniff'});
      Readable.from(store.fileChunks(asset.manifest,asset.name)).pipe(response);return true;
    }
    const session=decodeURIComponent(history![1]),revision=history![3]?decodeURIComponent(history![3]):undefined;
    if(history![4]==='tools'&&revision?.startsWith('live_')) {
      const detail=store.live(backend,session,revision,decodeURIComponent(history![5]),identity);
      if(!detail)return false;json(response,200,{success:true,data:detail});return true;
    }
    if(history![4]==='assets'&&revision?.startsWith('live_')) {
      const data=store.liveImage(backend,session,revision,decodeURIComponent(history![5]),identity);
      const match=data?.match(/^data:(image\/[\w.+-]+);base64,([\s\S]+)$/);
      if(!match)return false;
      response.writeHead(200,{'Content-Type':match[1],'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});response.end(Buffer.from(match[2],'base64'));return true;
    }
    const manifest=store.manifestFor(backend,session,identity,revision);if(!manifest)return false;
    if(history![2]==='history-progress'){json(response,200,{success:true,data:{stage:'ready'}});return true;}
    if(history![2]==='messages') {
      const outline=url.searchParams.get('view')==='outline';
      if(outline&&url.searchParams.get('revision')===manifest.metadata.historyRevision){response.writeHead(304,{'Cache-Control':'private, no-store'}).end();return true;}
      const name=outline?'outline.gz':'full.gz';
      if(!outline&&(url.searchParams.has('limit')||url.searchParams.has('offset'))) {
        const full=JSON.parse(gunzipSync(store.read(manifest,name)).toString()) as {messages:unknown[]};
        const offset=integer(url.searchParams.get('offset')),limit=url.searchParams.has('limit')?integer(url.searchParams.get('limit')):full.messages.length;
        json(response,200,{success:true,data:{...full,messages:full.messages.slice(offset,offset+limit),offset,limit,total:full.messages.length,hasMore:offset+limit<full.messages.length}});return true;
      }
      response.writeHead(200,{'Content-Type':'application/json','Content-Encoding':'gzip','Content-Length':manifest.files[name].bytes,'Cache-Control':'private, no-store','Vary':'Accept-Encoding','X-CloudCLI-History-Source':'hub'});
      Readable.from(store.fileChunks(manifest,name)).pipe(response);return true;
    }
    const id=decodeURIComponent(history![5]);
    if(history![4]==='groups')json(response,200,{success:true,data:store.calls(manifest,id,integer(url.searchParams.get('offset')),url.searchParams.get('at')??undefined)});
    else {
      const detail=store.detail(manifest,id);
      if(history![4]==='assets') {
        if(typeof detail!=='string')throw new Error('Invalid image');
        const match=detail.match(/^data:(image\/[\w.+-]+);base64,([\s\S]+)$/);if(!match)throw new Error('Invalid image');
        response.writeHead(200,{'Content-Type':match[1],'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});response.end(Buffer.from(match[2],'base64'));
      } else json(response,200,{success:true,data:detail});
    }
    return true;
  } catch {
    if(!response.headersSent)json(response,400,{error:'Invalid archive request'});else response.destroy();return true;
  }
}
