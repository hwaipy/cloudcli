import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { gzipSync, gunzipSync } from 'node:zlib';

import { closeConnection, getConnection, initializeDatabase, userDb, sessionsDb } from '@/modules/database/index.js';
import { sessionsService } from '@/modules/providers/index.js';
import { createMessageArchiveStore } from '@/modules/message-sync/archive-store.service.js';
import { handleMessageArchiveRequest } from '@/modules/message-sync/archive-http.service.js';
import { startMessagePublisher } from '@/modules/message-sync/backend-publisher.service.js';
import { recordMessageReplication, messageReplicationOutbox } from '@/modules/message-sync/event-outbox.service.js';
import type { NormalizedMessage } from '@/shared/types.js';

async function until(predicate:()=>boolean,timeout=6000) {const end=Date.now()+timeout;while(!predicate()){if(Date.now()>end)throw new Error('Replication did not converge');await delay(20);}}
test('backend publishes full events with zero clients, retries a lost ACK and backfills all layers',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'backend-publisher-'));
  const oldDb=process.env.DATABASE_PATH,oldKey=process.env.CLOUDCLI_HUB_REGISTRATION_KEY,oldHome=os.homedir;
  closeConnection();process.env.DATABASE_PATH=path.join(root,'auth.db');process.env.CLOUDCLI_HUB_REGISTRATION_KEY='test-key';os.homedir=()=>root;
  fs.writeFileSync(process.env.DATABASE_PATH,''); // Never migrate a developer's legacy DB into the test.
  await initializeDatabase();
  const owner=userDb.getOrCreateHubUser('owner','test-owner');
  const source=path.join(root,'session.jsonl');fs.writeFileSync(source,'{"raw":"NOT_IN_UI"}\n');
  sessionsDb.createSession('session','codex',root,'test',undefined,undefined,source);
  getConnection().prepare('UPDATE sessions SET owner_user_id=? WHERE session_id=?').run(owner.id,'session');
  const archive=path.join(root,'native-revision');fs.mkdirSync(archive);
  fs.writeFileSync(path.join(archive,'outline.gz'),gzipSync(Buffer.from(JSON.stringify({messages:[],historyRevision:'native-revision'}))));
  fs.writeFileSync(path.join(archive,'full.gz'),gzipSync(Buffer.from(JSON.stringify({messages:[{kind:'tool_use',toolInput:{command:'PRIVATE_TOOL_BODY'}}]}))));
  fs.writeFileSync(path.join(archive,'index.gz'),gzipSync(Buffer.from(JSON.stringify({groups:{},pointers:{},stamps:[{path:source,size:fs.statSync(source).size,inode:fs.statSync(source).ino}]}))));
  fs.writeFileSync(path.join(archive,'details.pack'),Buffer.from('TOOL_PACK'));
  const originalDetail=sessionsService.fetchHistoryDetail;
  const originalExport=sessionsService.exportMessageArchive;sessionsService.exportMessageArchive=async()=>archive;
  const store=createMessageArchiveStore(path.join(root,'hub'));
  let lostAck=true,loseToolAck=false;
  const server=http.createServer((request,response)=>{
    if(request.url==='/hub/message-sync/commit'&&(lostAck||loseToolAck)) {
      lostAck=false;loseToolAck=false;const original=response.writeHead.bind(response);
      Object.defineProperty(response,'writeHead',{value:(_status:number,headers:http.OutgoingHttpHeaders)=>original(503,headers)});
    }
    void handleMessageArchiveRequest(request,response,store,()=>request.headers.authorization==='Bearer test-key',()=>null).then(handled=>{if(!handled)response.writeHead(404).end();});
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=new URL(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
  let stop=()=>{};
  try {
    const full={id:'reply',sessionId:'session',kind:'text',provider:'codex',role:'assistant',content:'reply without any clients',timestamp:'2026-12-12T00:00:00Z'} as NormalizedMessage;
    recordMessageReplication({...full,content:'growing prefix'},{...full,content:'growing prefix'});
    recordMessageReplication(full,full);
    assert.equal(JSON.parse(messageReplicationOutbox().next()!.full).content,full.content);
    assert.ok(messageReplicationOutbox().next());
    stop=startMessagePublisher({hubUrl:address,key:'test-key',id:'backend'});
    await until(()=>!lostAck);await delay(100);stop();await delay(100);
    assert.ok(messageReplicationOutbox().next(),'failure must retain the durable event');
    stop=startMessagePublisher({hubUrl:address,key:'test-key',id:'backend'});
    await until(()=>!messageReplicationOutbox().next());
    await until(()=>Boolean(store.manifestFor('backend','session',{id:'owner',isAdmin:false})));
    assert.equal(store.changes(0,{id:'owner',isAdmin:false}).changes[0].event?.content,full.content);
    const saved=store.manifestFor('backend','session',{id:'owner',isAdmin:false})!;
    assert.ok(saved.files['full.gz']);assert.ok(saved.files['details.pack']);
    const native=Object.keys(saved.files).find(name=>name.startsWith('native/'))!;
    assert.equal(gunzipSync(store.read(saved,native)).toString(),fs.readFileSync(source,'utf8'));
    assert.equal(store.changes(0,{id:'stranger',isAdmin:false}).changes.length,0);
    stop();await delay(150);
    let detailReads=0;
    sessionsService.fetchHistoryDetail=async()=>({id:'tool',sessionId:'session',kind:'tool_use',provider:'codex',timestamp:full.timestamp,toolName:'Bash',toolInput:{command:`mutable-${++detailReads}`}});
    const projected={...full,id:'tool',kind:'tool_use' as const,toolInput:{},historyToolDetail:{sessionId:'session',revision:'live_run',id:'detail',version:1}};
    recordMessageReplication({...projected,toolInput:{command:'original'}},projected);
    loseToolAck=true;stop=startMessagePublisher({hubUrl:address,key:'test-key',id:'backend'});
    await until(()=>!loseToolAck);await delay(100);stop();await delay(100);
    assert.ok(messageReplicationOutbox().next()?.canonical,'enrichment must be durable before the first upload ACK');
    stop=startMessagePublisher({hubUrl:address,key:'test-key',id:'backend'});
    await until(()=>!messageReplicationOutbox().next());
    assert.equal(detailReads,1,'retry must not reread a growing live tool and change its immutable manifest');
    assert.deepEqual(store.live('backend','session','live_run','detail',{id:'owner',isAdmin:false})?.toolInput,{command:'mutable-1'});
    sessionsDb.createAppSession('live-only','codex',root,'not started yet');
    getConnection().prepare('UPDATE sessions SET owner_user_id=? WHERE session_id=?').run(owner.id,'live-only');
    recordMessageReplication({...full,id:'live-only-reply',sessionId:'live-only'},{...full,id:'live-only-reply',sessionId:'live-only'});
    await until(()=>!messageReplicationOutbox().next());
    const oldRun={...full,id:'old-run-item',sessionId:'live-only',runId:'before-reset'};
    recordMessageReplication(oldRun,oldRun);await until(()=>!messageReplicationOutbox().next());
    const reset={id:'reset-live-only',sessionId:'live-only',kind:'history_reverted' as const,provider:'codex' as const,timestamp:full.timestamp};
    recordMessageReplication(reset,reset);
    await until(()=>!messageReplicationOutbox().next());
    assert.equal(messageReplicationOutbox().generation('live-only'),1);
    recordMessageReplication({...oldRun,content:'late background output'},{...oldRun,content:'late background output'});
    assert.equal(messageReplicationOutbox().next()!.generation,0,'old runs retain their original generation after Revert');
    await until(()=>!messageReplicationOutbox().next());
    assert.ok(!JSON.stringify(store.changes(0,{id:'owner',isAdmin:false})).includes('late background output'));
    getConnection().prepare('DELETE FROM sessions WHERE session_id=?').run('live-only');
    await until(()=>store.changes(0,{id:'owner',isAdmin:false}).changes.some(change=>change.sessionId==='live-only'&&change.deleted));
    assert.ok(!store.changes(0,{id:'owner',isAdmin:false}).changes.some(change=>change.sessionId==='live-only'&&change.event));
  }finally {
    stop();await delay(150);await new Promise<void>(resolve=>server.close(()=>resolve()));store.close();sessionsService.fetchHistoryDetail=originalDetail;sessionsService.exportMessageArchive=originalExport;closeConnection();
    if(oldDb===undefined)delete process.env.DATABASE_PATH;else process.env.DATABASE_PATH=oldDb;
    if(oldKey===undefined)delete process.env.CLOUDCLI_HUB_REGISTRATION_KEY;else process.env.CLOUDCLI_HUB_REGISTRATION_KEY=oldKey;
    os.homedir=oldHome;fs.rmSync(root,{recursive:true,force:true});
  }
});
