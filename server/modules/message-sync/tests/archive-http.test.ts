import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';

import { createMessageArchiveStore } from '@/modules/message-sync/archive-store.service.js';
import { handleMessageArchiveRequest } from '@/modules/message-sync/archive-http.service.js';
import type { MessageArchiveManifest } from '@/shared/types.js';

test('key-authenticated uploads survive no clients; later account cursor and all layers are served locally',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hub-sync-http-'));
  const store=createMessageArchiveStore(root);
  const server=http.createServer((request,response)=>{
    void handleMessageArchiveRequest(request,response,store,
      backend=>backend==='backend'&&request.headers.authorization==='Bearer backend-key',
      ()=>request.headers.authorization==='Bearer owner-token'?{id:'owner',isAdmin:false}:request.headers.authorization==='Bearer stranger-token'?{id:'stranger',isAdmin:false}:null)
      .then(handled=>{if(Buffer.isBuffer(handled)){response.writeHead(200,{'Content-Type':'application/json'});response.end(handled);}else if(!handled)response.writeHead(404).end();});
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const backendHeaders={Authorization:'Bearer backend-key','X-CloudCLI-Backend':'backend','Content-Type':'application/json'};
  const ownerHeaders={Authorization:'Bearer owner-token','X-CloudCLI-Backend':'backend'};
  async function post(endpoint:string,input:unknown,headers:Record<string,string>=backendHeaders){return fetch(`${base}/hub/message-sync/${endpoint}`,{method:'POST',headers,body:JSON.stringify(input)});}
  async function file(data:Buffer) {
    const hash=createHash('sha256').update(data).digest('hex');
    assert.equal((await post('chunk',{hash,data:data.toString('base64')})).status,200);
    return {chunks:[hash],bytes:data.length};
  }
  try {
    const layerRevision=createHash('sha256').update('native').digest('hex');
    const tools=gzipSync(Buffer.from(JSON.stringify({kind:'tool_use',toolInput:{command:'PRIVATE_SCRIPT'},toolResult:{content:'FULL_OUTPUT'}})));
    const manifest:MessageArchiveManifest={sessionId:'session',ownerId:'owner',revision:createHash('sha256').update('snapshot').digest('hex'),metadata:{historyRevision:layerRevision},missingAttachments:[],files:{
      'outline.gz':await file(gzipSync(Buffer.from(JSON.stringify({messages:[{kind:'text',content:'reply'}],historyRevision:layerRevision})))),
      'full.gz':await file(gzipSync(Buffer.from(JSON.stringify({messages:[{kind:'text',content:'reply'},{kind:'tool_use',toolInput:{command:'PRIVATE_SCRIPT'}}]})))),
      'index.gz':await file(gzipSync(Buffer.from(JSON.stringify({groups:{group:[{id:'detail',name:'Bash',preview:'PRIVATE_SCRIPT'}]},pointers:{detail:{offset:0,length:tools.length}}})))),
      'details.pack':await file(tools),
    }};
    const denied=await post('commit',manifest,{...backendHeaders,Authorization:'Bearer wrong'});assert.equal(denied.status,401);
    const committed=await post('commit',manifest);assert.equal(committed.status,200);
    const cursor=(await committed.json() as {cursor:number}).cursor;
    assert.equal((await post('commit',manifest)).status,200);
    const page=await fetch(`${base}/hub/message-sync/changes?after=0`,{headers:ownerHeaders});
    assert.equal((await page.json() as {cursor:number}).cursor,cursor);
    const empty=await fetch(`${base}/hub/message-sync/changes?after=${cursor}`,{headers:ownerHeaders});
    assert.deepEqual((await empty.json() as {changes:unknown[]}).changes,[]);
    const outline=await fetch(`${base}/api/providers/sessions/session/messages?view=outline`,{headers:ownerHeaders});
    assert.equal(outline.headers.get('x-cloudcli-history-source'),'hub');
    assert.ok(!(await outline.text()).includes('PRIVATE_SCRIPT'));
    const unchanged=await fetch(`${base}/api/providers/sessions/session/messages?view=outline&revision=${layerRevision}`,{headers:ownerHeaders});assert.equal(unchanged.status,304);assert.equal((await unchanged.text()).length,0);
    const headers=await fetch(`${base}/api/providers/sessions/session/history/${layerRevision}/groups/group`,{headers:ownerHeaders});
    const toolHeaders=await headers.text();assert.ok(toolHeaders.includes('PRIVATE_SCRIPT'));assert.ok(!toolHeaders.includes('FULL_OUTPUT'));
    const detail=await fetch(`${base}/api/providers/sessions/session/history/${layerRevision}/tools/detail`,{headers:ownerHeaders});assert.ok((await detail.text()).includes('FULL_OUTPUT'));
    const unauthorized=await fetch(`${base}/api/providers/sessions/session/history/${layerRevision}/tools/detail`,{headers:{...ownerHeaders,Authorization:'Bearer stranger-token'}});assert.equal(unauthorized.status,404);
    const live={id:'tool',kind:'tool_use',sessionId:'session',historyToolDetail:{revision:'live_run',id:'known',version:1}};
    const liveManifest:MessageArchiveManifest={sessionId:'session',ownerId:'owner',revision:createHash('sha256').update('live').digest('hex'),metadata:{live:true,detailRevision:'live_run',detailId:'known'},missingAttachments:[],files:{'event.json':await file(Buffer.from(JSON.stringify(live))),'projected.json':await file(Buffer.from(JSON.stringify(live)))}};
    assert.equal((await post('commit',liveManifest)).status,200);
    const raw=' { "ids" : ["known", "not-yet-mirrored"] } ';
    const fallback=await fetch(`${base}/api/providers/sessions/session/history/live_run/live-calls`,{method:'POST',headers:{...ownerHeaders,'Content-Type':'application/json'},body:raw,signal:AbortSignal.timeout(3000)});
    assert.equal(fallback.status,200);
    assert.equal(await fallback.text(),raw,'consumed POST bytes must reach proxy fallback unchanged');
    const unauthenticated=await fetch(`${base}/hub/message-sync/changes`);assert.equal(unauthenticated.status,401);
    assert.equal((await post('states',{version:1,sessions:[{sessionId:'session',ownerId:'owner',state:'active'}]})).status,200);
    const receipts=await post('notification-state',{targets:[{backendId:'backend',sessionId:'session'}]},ownerHeaders);
    assert.equal(receipts.status,200);assert.equal((await receipts.json() as {sessions:Array<{known:boolean}>}).sessions[0].known,true);
    assert.equal((await post('notification-state',{targets:[]},{...ownerHeaders,Authorization:''})).status,401);
    assert.equal((await post('notification-state',{targets:[{backendId:'backend',sessionId:'session',cursor:-1}]},ownerHeaders)).status,400);
    const foreign=await post('notification-state',{targets:[{backendId:'backend',sessionId:'session',cursor:1}],markRead:true},{...ownerHeaders,Authorization:'Bearer stranger-token'});
    assert.equal((await foreign.json() as {sessions:Array<{known:boolean}>}).sessions[0].known,false);
    const active=await fetch(`${base}/hub/message-sync/active`,{headers:ownerHeaders});
    assert.equal(active.status,200);const catalog=await active.json() as {version:string;sessions:unknown[]};assert.equal(catalog.sessions.length,1);
    assert.equal((await fetch(`${base}/hub/message-sync/active?version=${catalog.version}`,{headers:ownerHeaders})).status,304);
    assert.equal((await fetch(`${base}/hub/message-sync/active`)).status,401);
    assert.equal((await post('states',{version:2,sessions:[{sessionId:'session',ownerId:'owner',state:'archived'}]})).status,200);
    const inactive=await fetch(`${base}/hub/message-sync/changes?session_id=session&scope=active`,{headers:ownerHeaders});
    assert.equal((await inactive.json() as {changes:unknown[]}).changes.length,0);
    assert.equal((await post('states',{version:3,sessions:Array.from({length:80},(_,i)=>({sessionId:`catalog-${i}`,ownerId:'owner',state:'active'}))})).status,200);
    const compressed=await fetch(`${base}/hub/message-sync/active`,{headers:{...ownerHeaders,'Accept-Encoding':'gzip'}});
    assert.equal(compressed.headers.get('Content-Encoding'),'gzip');
    const compressedLength=Number(compressed.headers.get('Content-Length'));
    const decoded=await compressed.text();assert.ok(compressedLength>0&&compressedLength<Buffer.byteLength(decoded));
    assert.equal((JSON.parse(decoded) as {sessions:unknown[]}).sessions.length,80);


  } finally {await new Promise<void>(resolve=>server.close(()=>resolve()));store.close();fs.rmSync(root,{recursive:true,force:true});}
});

test('Active metadata uses source health rather than Goal change age, without native queries',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'goal-health-http-'));const store=createMessageArchiveStore(root);let online=true;
 const server=http.createServer((req,res)=>{void handleMessageArchiveRequest(req,res,store,
  id=>id==='backend'&&req.headers.authorization==='Bearer backend-key',
  ()=>req.headers.authorization==='Bearer owner-token'?{id:'owner',isAdmin:false}:null,
  ()=>[{id:'backend',online}]).then(handled=>{if(!handled)res.writeHead(404).end();});});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const base=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
 const headers={Authorization:'Bearer backend-key','X-CloudCLI-Backend':'backend','Content-Type':'application/json'};
 const read=async()=>{const r=await fetch(`${base}/hub/message-sync/active`,{headers:{Authorization:'Bearer owner-token'}});return r.json() as Promise<{version:string;sessions:Array<{goal:{state:string;checkedAt:number}}>}>;};
 const post=(operation:string,value:unknown)=>fetch(`${base}/hub/message-sync/${operation}`,{method:'POST',headers,body:JSON.stringify(value)});
 const nativeTime=Date.now()-3600000;
 try {
  store.applyStates('backend',1,[{sessionId:'running-goal',ownerId:'owner',state:'active',goal:{state:'active',checkedAt:nativeTime,stale:false}}]);
  assert.equal((await read()).sessions[0].goal.state,'unknown');
  await post('status',{total:0,completed:0});
  const active=await read();assert.equal(active.sessions[0].goal.state,'active');assert.equal(active.sessions[0].goal.checkedAt,nativeTime);
  await post('heartbeat',{});assert.equal((await read()).version,active.version,'heartbeats do not churn the client catalog');
  const now=Date.now;
  try {
   Date.now=()=>now()+100000;
   assert.equal((await read()).sessions[0].goal.state,'unknown');
   await post('heartbeat',{});assert.equal((await read()).sessions[0].goal.state,'active');
  } finally {Date.now=now;}
  online=false;assert.equal((await read()).sessions[0].goal.state,'unknown');
  online=true;store.applyStates('backend',2,[{sessionId:'running-goal',ownerId:'owner',state:'active',goal:{state:'unknown',checkedAt:null,stale:true}}]);
  assert.equal((await read()).sessions[0].goal.state,'unknown');
 }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));store.close();fs.rmSync(root,{recursive:true,force:true});}
});
