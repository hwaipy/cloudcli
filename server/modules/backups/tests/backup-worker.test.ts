import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

import Database from 'better-sqlite3';

import { createMessageArchiveStore } from '@/modules/message-sync/index.js';
import type { BackupState, MessageArchiveManifest } from '@/shared/index.js';

import { createHubBackupSnapshot } from '../hub-snapshot.service.js';
import { runBackupWorker } from '../backup-worker.service.js';
import { defaultBackupSettings, readBackupJson } from '../backup-storage.service.js';

function fixture(directory: string) {
  const store=createMessageArchiveStore(directory);
  const body=gzipSync(JSON.stringify({messages:[{role:'assistant',content:'完整回复 中文'}]}));
  const hash=createHash('sha256').update(body).digest('hex');store.put(hash,body);
  const file={chunks:[hash],bytes:body.length};
  const manifest: MessageArchiveManifest={sessionId:'s',ownerId:'owner',revision:createHash('sha256').update('revision').digest('hex'),metadata:{historyRevision:'rev'},missingAttachments:['missing.pdf'],files:{'outline.gz':file,'full.gz':file,'index.gz':file,'details.pack':file}};
  store.commit('offline-backend',manifest);store.status('offline-backend',{total:3,completed:1});
  return {store,hash,body,manifest};
}

test('Hub-only snapshot restores a readable archive with coverage warnings and excludes uncommitted objects',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'hub-snapshot-'));const archive=path.join(root,'archive');const data=fixture(archive);
 try{
  const orphan=createHash('sha256').update('orphan').digest('hex');data.store.put(orphan,Buffer.from('orphan'));
  const target=path.join(root,'snapshot');const snapshot=await createHubBackupSnapshot(archive,target,20*1024**2,{name:'Hub'});
  assert.equal(snapshot.cursor,1);assert.equal(snapshot.objects,1);assert.equal(snapshot.missingAttachmentSessions,1);assert.equal(snapshot.warnings.length,2);
  assert.equal(await fs.access(path.join(target,'message-archive/objects',orphan)).then(()=>true,()=>false),false);
  const restored=createMessageArchiveStore(path.join(target,'message-archive'));
  try{const manifest=restored.manifestFor('offline-backend','s',{id:'owner',isAdmin:false});assert.ok(manifest);assert.deepEqual(restored.read(manifest,'full.gz'),data.body);}finally{restored.close();}
 }finally{data.store.close();await fs.rm(root,{recursive:true,force:true});}
});

test('a missing/corrupt referenced object or insufficient disk budget fails instead of creating a false successful snapshot',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'hub-snapshot-invalid-'));const archive=path.join(root,'archive');const data=fixture(archive);
 try{
  await assert.rejects(createHubBackupSnapshot(archive,path.join(root,'small'),1,{}),/limit/);
  await fs.writeFile(path.join(archive,'objects',data.hash),Buffer.alloc(data.body.length));
  await assert.rejects(createHubBackupSnapshot(archive,path.join(root,'corrupt'),20*1024**2,{}),/SHA-256/);
  await fs.unlink(path.join(archive,'objects',data.hash));
  await assert.rejects(createHubBackupSnapshot(archive,path.join(root,'missing'),20*1024**2,{}),/ENOENT/);
 }finally{data.store.close();await fs.rm(root,{recursive:true,force:true});}
});

test('failed upload retries the same Hub cursor, never accesses a backend, and ignores legacy backend staging',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'hub-only-worker-')),bin=path.join(root,'bin'),directory=path.join(root,'backups'),archive=path.join(root,'archive');const data=fixture(archive);
 const originalPath=process.env.PATH,originalFetch=globalThis.fetch;
 try{
  await fs.mkdir(bin);await fs.mkdir(directory);await fs.writeFile(path.join(directory,'repository-password'),'fixture-only',{mode:0o600});
  await fs.mkdir(path.join(directory,'staged/legacy'),{recursive:true});await fs.writeFile(path.join(directory,'staged/legacy/keep'),'old pending data');
  await fs.writeFile(path.join(directory,'state.json'),JSON.stringify({phase:'error',pending:true,transferredBytes:0,backends:{legacy:{collectedAt:'old'}}}));
  const fail=path.join(root,'fail'),argumentsFile=path.join(root,'args');await fs.writeFile(fail,'1');
  await fs.writeFile(path.join(bin,'restic'),`#!/bin/sh\nprintf '%s\\n' "$*" >> '${argumentsFile}'\ncase "$*" in *backup*) test ! -f '${fail}' || exit 1;; esac\nexit 0\n`,{mode:0o700});
  process.env.PATH=bin+path.delimiter+originalPath;globalThis.fetch=()=>{throw new Error('Backup must not call a backend');};
  const input={directory,archiveDirectory:archive,settings:{...defaultBackupSettings,remote:'fixture:backup'}};
  await assert.rejects(runBackupWorker(input),/restic failed/);
  let state=await readBackupJson<BackupState>(path.join(directory,'state.json'),null!);
  assert.equal(state.pending,true);assert.equal(state.lastCloudSuccess,undefined);assert.equal(state.snapshot?.cursor,1);
  const body=Buffer.from('later');const hash=createHash('sha256').update(body).digest('hex');data.store.put(hash,body);
  data.store.commit('offline-backend',{...data.manifest,revision:createHash('sha256').update('later').digest('hex')});
  await fs.unlink(fail);await runBackupWorker(input);
  state=await readBackupJson<BackupState>(path.join(directory,'state.json'),null!);
  assert.equal(state.phase,'idle');assert.equal(state.cloudCursor,1);assert.ok(state.lastCloudSuccess);assert.equal(state.pending,false);
  const frozen=new Database(path.join(directory,'staged-hub/message-archive/messages.sqlite'),{readonly:true});assert.equal((frozen.prepare('select max(cursor) as n from changes').get() as {n:number}).n,1);frozen.close();
  const args=await fs.readFile(argumentsFile,'utf8');assert.ok(args.includes('staged-hub'));assert.ok(!args.includes('staged/legacy'));
  await fs.access(path.join(directory,'staged/legacy/keep'));
 }finally{globalThis.fetch=originalFetch;process.env.PATH=originalPath;data.store.close();await fs.rm(root,{recursive:true,force:true});}
});


test('concurrent live commits cannot enter a frozen Hub backup cursor',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'hub-snapshot-race-'));const archive=path.join(root,'archive');const data=fixture(archive);const target=path.join(root,'snapshot');
 const originalOpen=fs.open;let laterHash='';
 const hook=mock.method(fs,'open',async(file:Parameters<typeof fs.open>[0],flags:Parameters<typeof fs.open>[1],mode?:Parameters<typeof fs.open>[2])=>{
   const handle=await originalOpen(file,flags,mode);
   if(String(file)===path.join(archive,'objects',data.hash)&&!laterHash){
     const newer=gzipSync(Buffer.from('new live content'));laterHash=createHash('sha256').update(newer).digest('hex');data.store.put(laterHash,newer);
     data.store.commit('offline-backend',{...data.manifest,revision:createHash('sha256').update('concurrent').digest('hex'),files:Object.fromEntries(Object.keys(data.manifest.files).map(name=>[name,{chunks:[laterHash],bytes:newer.length}]))});
   }
   return handle;
 });
 try{
  const snapshot=await createHubBackupSnapshot(archive,target,20*1024**2,{});assert.equal(snapshot.cursor,1);assert.ok(laterHash);
  const frozen=new Database(path.join(target,'message-archive/messages.sqlite'),{readonly:true});assert.equal((frozen.prepare('select max(cursor) as n from changes').get() as {n:number}).n,1);frozen.close();
  assert.equal(await fs.access(path.join(target,'message-archive/objects',laterHash)).then(()=>true,()=>false),false);
 }finally{hook.mock.restore();data.store.close();await fs.rm(root,{recursive:true,force:true});}
});

test('an empty Hub archive can be protected without any backend report or connection',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'hub-snapshot-empty-'));const archive=path.join(root,'archive');const store=createMessageArchiveStore(archive);
 try{const snapshot=await createHubBackupSnapshot(archive,path.join(root,'snapshot'),20*1024**2,{configuration:{backends:[{id:'offline'}]}});assert.equal(snapshot.cursor,0);assert.equal(snapshot.objects,0);assert.match(snapshot.warnings[0],/no synchronization report/);}
 finally{store.close();await fs.rm(root,{recursive:true,force:true});}
});
