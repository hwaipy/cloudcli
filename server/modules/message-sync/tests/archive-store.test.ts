import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gzipSync, gunzipSync } from 'node:zlib';

import { createMessageArchiveStore } from '@/modules/message-sync/archive-store.service.js';
import type { MessageArchiveManifest } from '@/shared/types.js';

const hash=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex');
const owner={id:'owner',isAdmin:false}, stranger={id:'other',isAdmin:false};
const admin={id:'admin',isAdmin:true};
function fixture() {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hub-messages-'));
  let store=createMessageArchiveStore(root);
  const tool={id:'tool',kind:'tool_use',sessionId:'session',toolName:'Bash',toolInput:{command:'PRIVATE_COMMAND'},toolResult:{content:'FULL_TOOL_OUTPUT'},timestamp:'2026-12-12T00:00:00Z'};
  const pack=gzipSync(Buffer.from(JSON.stringify(tool)));
  function file(bytes:Buffer) {const id=hash(bytes);store.put(id,bytes);return {chunks:[id],bytes:bytes.length};}
  function snapshot(label='first'):MessageArchiveManifest {
    return {sessionId:'session',ownerId:'owner',revision:hash(label),metadata:{historyRevision:hash('native'),label},missingAttachments:[],files:{
      'outline.gz':file(gzipSync(Buffer.from(JSON.stringify({messages:[{id:'answer',kind:'text',content:label}],historyRevision:hash('native')})))),
      'full.gz':file(gzipSync(Buffer.from(JSON.stringify({messages:[tool,{id:'nested',parentToolUseId:'tool',content:'NESTED_CONTENT'}]})))),
      'index.gz':file(gzipSync(Buffer.from(JSON.stringify({groups:{group:[{id:'detail',name:'Bash',preview:'PRIVATE_COMMAND'}]},pointers:{detail:{offset:0,length:pack.length}}})))),
      'details.pack':file(pack),
      [`assets/${hash('upload-path')}/attachment.pdf`]:file(Buffer.from('ATTACHMENT_BYTES')),
    }};
  }
  return {root,get store(){return store;},file,snapshot,restart(){store.close();store=createMessageArchiveStore(root);},close(){store.close();fs.rmSync(root,{recursive:true,force:true});}};
}
test('all history layers and attachments survive Hub restart without a backend',()=>{
  const f=fixture();try {
    const manifest=f.snapshot();const cursor=f.store.commit('backend',manifest);f.restart();
    const saved=f.store.manifestFor('backend','session',owner)!;
    assert.equal(saved.revision,manifest.revision);assert.equal(f.store.changes(0,owner).cursor,cursor);
    assert.equal(f.store.changes(0,stranger).changes.length,0);
    assert.equal(f.store.manifestFor('backend','session',stranger),null);
    assert.ok(gunzipSync(f.store.read(saved,'full.gz')).toString().includes('NESTED_CONTENT'));
    assert.equal((f.store.detail(saved,'detail') as {toolResult:{content:string}}).toolResult.content,'FULL_TOOL_OUTPUT');
    assert.equal(f.store.calls(saved,'group',0).calls.length,1);
    const asset=f.store.asset('backend','attachment.pdf',owner)!;
    assert.equal(f.store.read(asset.manifest,asset.name).toString(),'ATTACHMENT_BYTES');
    assert.equal(f.store.asset('backend','attachment.pdf',stranger),null);
  } finally {f.close();}
});
test('lost acknowledgements are idempotent and cannot roll a newer revision back',()=>{
  const f=fixture();try {
    const a=f.snapshot('a'),b=f.snapshot('b');
    const first=f.store.commit('backend',a),second=f.store.commit('backend',b);
    assert.equal(f.store.commit('backend',a),first);assert.ok(second>first);
    assert.equal(f.store.manifestFor('backend','session',owner)!.revision,b.revision);
    assert.throws(()=>f.store.commit('backend',{...a,metadata:{tampered:true}}),/conflict/);
    assert.equal(f.store.changes(first,owner).changes[0].revision,b.revision);
  }finally{f.close();}
});
test('missing or tampered chunks never publish a cursor; file reads can span chunks',()=>{
  const f=fixture();try {
    const manifest=f.snapshot();
    manifest.files['details.pack']={chunks:[hash('missing')],bytes:10};
    assert.throws(()=>f.store.commit('backend',manifest));assert.equal(f.store.changes(0,owner).changes.length,0);
    assert.throws(()=>f.store.put(hash('wrong'),Buffer.from('other')),/Invalid/);
    assert.throws(()=>f.store.put('../escape',Buffer.alloc(0)),/Invalid/);
    const a=f.file(Buffer.from('abcdef')),b=f.file(Buffer.from('ghijkl'));
    manifest.files['details.pack']={chunks:[...a.chunks,...b.chunks],bytes:12};
    assert.equal(f.store.read(manifest,'details.pack',4,5).toString(),'efghi');
  }finally{f.close();}
});
test('deletion revokes every old history layer, tool and attachment while retaining a tombstone',()=>{
  const f=fixture();try {
    const first=f.snapshot();f.store.commit('backend',first);
    f.store.commit('backend',{sessionId:'session',ownerId:'owner',revision:hash('deleted'),metadata:{deleted:true},files:{},missingAttachments:[]});
    assert.equal(f.store.manifestFor('backend','session',owner,first.revision),null);
    assert.equal(f.store.manifestFor('backend','session',admin,first.revision),null);
    assert.equal(f.store.asset('backend','attachment.pdf',owner),null);
    assert.deepEqual(f.store.changes(0,owner).changes.map(row=>row.deleted),[true]);
  }finally{f.close();}
});
test('full live event survives separately from the client lightweight tool reference',()=>{
  const f=fixture();try {
    const projected={id:'tool',kind:'tool_use',sessionId:'session',historyToolDetail:{sessionId:'session',revision:'live_run',id:'detail',version:1},toolInput:{}};
    const full={...projected,toolInput:{command:'PRIVATE_FULL_SCRIPT'},toolResult:{content:'PRIVATE_OUTPUT'}};
    const manifest:MessageArchiveManifest={sessionId:'session',ownerId:'owner',revision:hash('event'),metadata:{live:true,detailRevision:'live_run',detailId:'detail'},missingAttachments:[],files:{'event.json':f.file(Buffer.from(JSON.stringify(full))),'projected.json':f.file(Buffer.from(JSON.stringify(projected)))}};
    f.store.commit('backend',manifest);f.restart();
    const page=f.store.changes(0,owner);
    assert.ok(!JSON.stringify(page).includes('PRIVATE_FULL_SCRIPT'));
    assert.equal(f.store.live('backend','session','live_run','detail',owner)?.toolResult?.content,'PRIVATE_OUTPUT');
    assert.equal(f.store.live('backend','session','live_run','detail',stranger),null);
  }finally{f.close();}
});

test('late tool results retain earlier input even after backend live detail cache expires',()=>{
  const f=fixture();try {
    const projected={id:'tool',kind:'tool_use',sessionId:'session',historyToolDetail:{sessionId:'session',revision:'live_run',id:'detail',version:1},toolInput:{}};
    for(const [sequence,raw] of [{kind:'tool_use',toolInput:{command:'ORIGINAL_INPUT'}},{kind:'tool_result',content:'LATE_OUTPUT'}].entries()) {
      const manifest:MessageArchiveManifest={sessionId:'session',ownerId:'owner',revision:hash(`progress-${sequence}`),metadata:{live:true,itemKey:'same-tool',detailRevision:'live_run',detailId:'detail'},missingAttachments:[],files:{'event.json':f.file(Buffer.from(JSON.stringify({...raw,id:'tool',sessionId:'session'}))),'projected.json':f.file(Buffer.from(JSON.stringify({...projected,historyToolDetail:{...projected.historyToolDetail,version:sequence+1}})))}};
      f.store.commit('backend',manifest);
    }
    const detail=f.store.live('backend','session','live_run','detail',owner)!;
    assert.deepEqual(detail.toolInput,{command:'ORIGINAL_INPUT'});assert.equal(detail.toolResult?.content,'LATE_OUTPUT');
    assert.equal(detail.historyToolDetail?.version,2);
    assert.equal(f.store.changes(0,owner).changes.length,1);
    assert.equal(f.store.changes(0,owner).changes[0].event.historyToolDetail.version,2);
  }finally{f.close();}
});

test('Revert fences obsolete snapshots, live events, tool bodies and late retry commits',()=>{
  const f=fixture();try {
    const before=f.snapshot('before-revert');const beforeCursor=f.store.commit('backend',before);
    const live={id:'old-answer',kind:'text',sessionId:'session',content:'deleted answer'};
    const old:MessageArchiveManifest={sessionId:'session',ownerId:'owner',revision:hash('old-live'),metadata:{live:true,itemKey:'old-answer',generation:0},missingAttachments:[],files:{'event.json':f.file(Buffer.from(JSON.stringify(live))),'projected.json':f.file(Buffer.from(JSON.stringify(live)))}};
    f.store.commit('backend',old);
    const event={id:'reset',kind:'history_reverted',sessionId:'session'};
    const reset:MessageArchiveManifest={sessionId:'session',ownerId:'owner',revision:hash('reset'),metadata:{live:true,generation:1,controlKind:'history_reverted'},missingAttachments:[],files:{'event.json':f.file(Buffer.from(JSON.stringify(event))),'projected.json':f.file(Buffer.from(JSON.stringify(event)))}};
    const resetCursor=f.store.commit('backend',reset);f.restart();
    assert.equal(f.store.manifestFor('backend','session',owner),null);
    assert.equal(f.store.manifestFor('backend','session',owner,before.revision),null);
    assert.equal(f.store.asset('backend','attachment.pdf',owner),null);
    const stale=f.snapshot('stale-in-flight');
    assert.equal(f.store.commit('backend',stale),resetCursor);
    assert.deepEqual(f.store.changes(beforeCursor,owner).changes.map(change=>change.revision),[reset.revision]);
    const after=f.snapshot('after-revert');after.metadata.generation=1;
    f.store.commit('backend',after);
    assert.equal(f.store.manifestFor('backend','session',owner)!.revision,after.revision);
    // A retry from before Revert must not bring the old reply back after the new snapshot.
    assert.equal(f.store.commit('backend',old),resetCursor);
    assert.ok(!JSON.stringify(f.store.changes(0,owner)).includes('deleted answer'));
  }finally{f.close();}
});

test('Active catalog uses receipt cursors, isolates owners and respects authoritative filing states',()=>{
  const f=fixture();try {
    const a=f.snapshot('active');a.metadata.isArchived=false;a.metadata.isStashed=false;
    const cursor=f.store.commit('backend',a);
    const first=f.store.activeInventory(owner) as Array<{cursor:number;updatedAt:number;sessionId:string}>;
    assert.equal(first.length,1);assert.equal(first[0].cursor,cursor);assert.ok(first[0].updatedAt>0);
    assert.equal(f.store.activeInventory(stranger).length,0);
    f.store.commit('backend',a);assert.deepEqual(f.store.activeInventory(owner),first,'retry ACK must not change receive time');
    f.store.applyStates('backend',1,[{sessionId:'session',ownerId:'owner',state:'stashed'}]);
    assert.equal(f.store.activeInventory(owner).length,0);
    const b=f.snapshot('stale-snapshot');b.metadata.isArchived=false;b.metadata.isStashed=false;
    f.store.commit('backend',b);
    assert.equal(f.store.activeInventory(owner).length,0,'stale snapshot cannot reactivate a stashed session');
    assert.equal(f.store.changes(0,owner,{backend:'backend',session:'session',activeOnly:true}).changes.length,0);
    f.store.applyStates('backend',2,[{sessionId:'session',ownerId:'owner',state:'active'}]);
    assert.equal(f.store.activeInventory(owner).length,1);
    f.store.applyStates('backend',1,[{sessionId:'session',ownerId:'owner',state:'archived'}]);
    assert.equal(f.store.activeInventory(owner).length,1,'old state version ignored');
    f.restart();assert.equal(f.store.status('backend',{total:1,completed:1}).stateVersion,2);
    f.store.applyStates('backend',3,[]);assert.equal(f.store.activeInventory(owner).length,0);
    assert.throws(()=>f.store.applyStates('backend',3,[{sessionId:'session',ownerId:'owner',state:'active'}]),/conflict/);
  }finally{f.close();}
});

test('targeted changes never include another session and hidden-only updates still advance its watermark',()=>{
  const f=fixture();try {
    const a=f.snapshot();a.metadata.isArchived=false;
    f.store.commit('backend',a);
    const other={...f.snapshot('other'),sessionId:'other'};other.metadata.isArchived=false;
    f.store.commit('backend',other);
    const hidden:MessageArchiveManifest={sessionId:'session',ownerId:'owner',revision:hash('hidden-catalog'),metadata:{live:true,hidden:true,itemKey:'hidden'},missingAttachments:[],files:{'event.json':f.file(Buffer.from('{}')),'projected.json':f.file(Buffer.from('{}'))}};
    const cursor=f.store.commit('backend',hidden);
    const page=f.store.changes(0,owner,{backend:'backend',session:'session',activeOnly:true});
    assert.ok(page.changes.every(row=>row.sessionId==='session'));assert.equal(page.cursor,cursor);assert.equal(page.session?.cursor,cursor);
    assert.equal(page.hasMore,false);
  }finally{f.close();}
});

test('Goal metadata changes Active inventory independently of history cursors and persists across Hub restart',()=>{
 const f=fixture();try {
  f.store.applyStates('backend',1,[{sessionId:'session',ownerId:'owner',state:'active'}]);
  const unknown=f.store.activeInventory(owner)[0];assert.equal(unknown.goal.state,'unknown');
  const checkedAt=Date.now();
  f.store.applyStates('backend',2,[{sessionId:'session',ownerId:'owner',state:'active',goal:{state:'paused',checkedAt,stale:false}}]);
  const known=f.store.activeInventory(owner)[0];assert.equal(known.goal.state,'paused');
  assert.equal(known.cursor,unknown.cursor);assert.equal(known.updatedAt,unknown.updatedAt);
  assert.equal(f.store.activeInventory(stranger).length,0);
  f.restart();assert.equal(f.store.activeInventory(owner)[0].goal.state,'paused');
  f.store.applyStates('backend',3,[{sessionId:'session',ownerId:'owner',state:'active',goal:{state:'paused',checkedAt:Date.now()-61000,stale:false}}]);
  assert.equal(f.store.activeInventory(owner)[0].goal.state,'unknown');
  f.store.applyStates('backend',4,[{sessionId:'session',ownerId:'owner',state:'active',goal:{state:'unknown',checkedAt:null,stale:true}}]);
  assert.equal(f.store.activeInventory(owner)[0].goal.state,'unknown');
 }finally{f.close();}
});

test('notification reads are account-scoped monotonic rendered cursors and retire archived sessions',()=>{
 const f=fixture();try{
  const first=f.store.commit('backend',f.snapshot());
  const target={backendId:'backend',sessionId:'session'};
  let state=f.store.notificationStates(owner,[{...target,cursor:first}],true)[0];
  assert.equal(state.readCursor,first);
  assert.equal(f.store.notificationStates(stranger,[target])[0].known,false);
  assert.equal(f.store.notificationStates(admin,[target])[0].readCursor,0);
  const second=f.store.commit('backend',f.snapshot('second'));
  state=f.store.notificationStates(owner,[{...target,cursor:first}],true)[0];
  assert.equal(state.cursor,second);assert.equal(state.readCursor,first);
  f.store.notificationStates(owner,[{...target,cursor:second+100}],true);
  assert.equal(f.store.notificationStates(owner,[target])[0].readCursor,first,'cannot acknowledge unseen future data');
  f.store.commit('backend',{...f.snapshot('archived'),metadata:{isArchived:true}});
  assert.equal(f.store.notificationStates(owner,[target])[0].retired,true);
  f.restart();assert.equal(f.store.notificationStates(owner,[target])[0].readCursor,first);
 }finally{f.close();}
});

test('hidden side-chat sessions are excluded from notification badges',()=>{
 const f=fixture();try{
  f.store.commit('backend',{...f.snapshot(),metadata:{side_chat_parent_id:'parent'}});
  assert.equal(f.store.notificationStates(owner,[{backendId:'backend',sessionId:'session'}])[0].retired,true);
 }finally{f.close();}
});

test('a healthy source preserves an unchanged Goal; missing health and explicit unknown stay uncertain',()=>{
 const f=fixture();try {
  f.store.applyStates('backend',1,[{sessionId:'session',ownerId:'owner',state:'active',goal:{state:'active',checkedAt:Date.now()-3600000,stale:false}}]);
  assert.equal(f.store.activeInventory(owner)[0].goal.state,'unknown');
  const healthy=f.store.activeInventory(owner,new Set(['backend']));
  assert.equal(healthy[0].goal.state,'active');
  assert.equal(Number(healthy[0].goal.checkedAt) < Date.now()-60000,true,'native observation time is not fabricated');
  f.store.applyStates('backend',2,[{sessionId:'session',ownerId:'owner',state:'active',goal:{state:'unknown',checkedAt:null,stale:true}}]);
  assert.equal(f.store.activeInventory(owner,new Set(['backend']))[0].goal.state,'unknown');
 }finally{f.close();}
});
