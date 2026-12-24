import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import { initializeDatabase, closeConnection, getConnection, sessionsDb, userDb } from '@/modules/database/index.js';
import { providerRuntimeService } from '@/modules/providers/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

import { continuousTasksRoutes } from '../continuous-tasks.routes.js';
import { continuousTasks, initializeContinuousTasks, peekGoalMetadata } from '../continuous-tasks.service.js';

test('native Goal validation, lifecycle RPC, admission and retired-loop migration', async () => {
  const old = process.env.DATABASE_PATH;
  const dir = await mkdtemp(path.join(tmpdir(), 'native-goal-service-'));
  const original = { assertGoalSupport: providerRuntimeService.assertGoalSupport, readGoal: providerRuntimeService.readGoal, controlGoal: providerRuntimeService.controlGoal, run: providerRuntimeService.run, hasRuntime: providerRuntimeService.hasRuntime, hasBackgroundWork: providerRuntimeService.hasBackgroundWork };
  closeConnection(); process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  try {
    await initializeDatabase(); const user = userDb.createUser('goal-user', 'hash');
    sessionsDb.createAppSession('goal', 'codex', dir, 'Fixture');
    const db = getConnection();
    db.exec('CREATE TABLE continuous_tasks (session_id TEXT PRIMARY KEY,user_id INTEGER,record TEXT)');
    db.prepare('INSERT INTO continuous_tasks VALUES (?,?,?)').run('goal', Number(user.id), JSON.stringify({ objective: 'old', criteria: 'proof', status: 'active', pending: true }));
    initializeContinuousTasks();
    assert.equal(JSON.parse((db.prepare('SELECT record FROM continuous_tasks').get() as { record: string }).record).status, 'paused');
    providerRuntimeService.assertGoalSupport = () => {};
    let control: string | null = null;
    providerRuntimeService.readGoal = async () => ({ threadId: 'native', objective: 'Finish with proof', status: 'paused', tokenBudget: 1000, tokensUsed: 50, timeUsedSeconds: 1, createdAt: 0, updatedAt: 0 });
    providerRuntimeService.controlGoal = async (_id, action) => { control = action; return null; };
    providerRuntimeService.hasRuntime = () => true;
    providerRuntimeService.hasBackgroundWork = () => false;
    let resolveRun!: () => void;
    providerRuntimeService.run = async (_provider, _command, options, writer) => {
      assert.deepEqual(options.nativeGoal, { objective: 'Finish with proof', tokenBudget: 1000 });
      await new Promise<void>(resolve => { resolveRun = resolve; });
      writer.send({ kind: 'complete', provider: 'codex', sessionId: 'goal', exitCode: 0 });
    };
    await assert.rejects(continuousTasks.start('goal', Number(user.id), { objective: 'x', tokenBudget: 0 }));
    await assert.rejects(continuousTasks.start('goal', Number(user.id), { objective: 'x'.repeat(4001) }));
    assert.deepEqual(peekGoalMetadata('goal'), {state:'unknown',checkedAt:null,stale:true});
    const state = await continuousTasks.get('goal'); assert.equal(state.goal?.tokensUsed, 50); assert.ok(state.legacyObjective?.includes('old'));
    const readBeforePeek=providerRuntimeService.readGoal;
    providerRuntimeService.readGoal=()=>{throw new Error('metadata must not query native');};
    assert.equal(peekGoalMetadata('goal').state,'paused');
    assert.deepEqual(peekGoalMetadata('never-queried'),{state:'unknown',checkedAt:null,stale:true});
    providerRuntimeService.readGoal=readBeforePeek;
    // Idle state queries use confirmed snapshots and revalidate without blocking.
    providerRuntimeService.hasRuntime = () => false;
    let reads = 0;
    const cached = await continuousTasks.get('goal');
    providerRuntimeService.readGoal = async () => { reads++; throw new Error('temporary refresh failure'); };
    assert.equal((await continuousTasks.get('goal')).goal?.tokensUsed, 50);
    assert.equal(reads, 0);
    const now = Date.now;
    try {
      Date.now = () => now() + 6000;
      const stale = await continuousTasks.get('goal');
      assert.equal(stale.goal?.tokensUsed, cached.goal?.tokensUsed);
      assert.equal('stale' in stale && stale.stale, true);
      assert.equal(peekGoalMetadata('goal').state,'unknown');
      await new Promise(resolve => setTimeout(resolve, 0));
      const failed = await continuousTasks.get('goal');
      assert.equal(failed.goal?.tokensUsed, 50);
      assert.ok('refreshError' in failed && failed.refreshError);
    } finally { Date.now = now; }
    providerRuntimeService.hasRuntime = () => true;
    // A delayed/failed native read must not hold admission or trigger a duplicate startup.
    let preflightReads = 0;
    providerRuntimeService.readGoal = async () => { preflightReads++; throw new Error('unexpected preflight'); };
    await continuousTasks.action('goal', 'pause', Number(user.id)); assert.equal(control, 'pause');
    providerRuntimeService.hasRuntime = () => false;
    assert.equal((await continuousTasks.get('goal')).goal, null);
    assert.equal(preflightReads, 0);
    providerRuntimeService.hasRuntime = () => true;
    await continuousTasks.action('goal', 'clear', Number(user.id)); assert.equal(control, 'clear');
    providerRuntimeService.assertGoalSupport = () => { throw new Error('unsupported transport'); };
    await assert.rejects(continuousTasks.start('goal', Number(user.id), { objective: 'Finish with proof' }), /unsupported transport/);
    assert.equal(chatRunRegistry.isProcessing('goal'), false);
    providerRuntimeService.assertGoalSupport = () => {};
    assert.deepEqual(await continuousTasks.start('goal', Number(user.id), { objective: 'Finish with proof', tokenBudget: 1000 }), { accepted: true });
    assert.equal(preflightReads, 0);
    assert.equal(chatRunRegistry.isProcessing('goal'), true, 'HTTP acknowledges admission without awaiting native Goal completion');
    await assert.rejects(continuousTasks.start('goal', Number(user.id), { objective: 'Do not overlap' }));
    resolveRun(); await new Promise(resolve => setTimeout(resolve, 10));
  } finally {
    Object.assign(providerRuntimeService, original); chatRunRegistry.clearAll(); closeConnection();
    if (old === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = old;
    await rm(dir, { recursive: true, force: true });
  }
});

test('Goal editing validates, serializes changes and reports save success separately from resume failure',async()=>{
 const old=process.env.DATABASE_PATH,dir=await mkdtemp(path.join(tmpdir(),'goal-edit-service-'));
 const original={updateGoal:providerRuntimeService.updateGoal,readGoal:providerRuntimeService.readGoal};
 closeConnection();process.env.DATABASE_PATH=path.join(dir,'auth.db');
 try{
  await initializeDatabase();const user=userDb.createUser('edit-goal-user','hash');sessionsDb.createAppSession('edit','codex',dir,'Edit');
  const goal={threadId:'native',objective:'new',status:'paused' as const,tokenBudget:1000,tokensUsed:50,timeUsedSeconds:1,createdAt:0,updatedAt:0};
  let release!:()=>void;const barrier=new Promise<void>(resolve=>{release=resolve;});let writes=0;
  providerRuntimeService.updateGoal=async()=>{writes++;await barrier;return goal;};
  await assert.rejects(continuousTasks.update('edit',Number(user.id),{objective:'',expectedObjective:'old'}));
  await assert.rejects(continuousTasks.update('edit',Number(user.id),{objective:'new',expectedObjective:'old',resume:'yes'}));
  const pending=continuousTasks.update('edit',Number(user.id),{objective:'new',expectedObjective:'old',resume:false});
  await assert.rejects(continuousTasks.update('edit',Number(user.id),{objective:'other',expectedObjective:'old'}),/正在保存/);
  await assert.rejects(continuousTasks.action('edit','clear',Number(user.id)),/正在保存/);release();
  const result=await pending;assert.equal(result.goal.objective,'new');assert.equal(result.busy,false);assert.equal(writes,1);
  providerRuntimeService.readGoal=async()=>{throw new Error('temporary native failure');};
  const saved=await continuousTasks.update('edit',Number(user.id),{objective:'new',expectedObjective:'old',resume:true});
  assert.equal(saved.goal.objective,'new');assert.match(saved.resumeError??'',/目标已保存.*未能继续/);
  getConnection().prepare('UPDATE sessions SET isArchived=1 WHERE session_id=?').run('edit');
  await assert.rejects(continuousTasks.update('edit',Number(user.id),{objective:'new',expectedObjective:'old'}),/Active/);
 }finally{Object.assign(providerRuntimeService,original);closeConnection();if(old===undefined)delete process.env.DATABASE_PATH;else process.env.DATABASE_PATH=old;await rm(dir,{recursive:true,force:true});}
});

test('authenticated PATCH dispatches objective editing separately from lifecycle controls',async()=>{
 const old=process.env.DATABASE_PATH,dir=await mkdtemp(path.join(tmpdir(),'goal-edit-route-'));
 const original={update:continuousTasks.update,action:continuousTasks.action};
 closeConnection();process.env.DATABASE_PATH=path.join(dir,'auth.db');let server:ReturnType<ReturnType<typeof express>['listen']>|undefined;
 try{
  await initializeDatabase();const user=userDb.createUser('route-user','hash');sessionsDb.createAppSession('route-goal','codex',dir,'Route');
  getConnection().prepare('UPDATE sessions SET owner_user_id=? WHERE session_id=?').run(Number(user.id),'route-goal');
  const calls:unknown[]=[];continuousTasks.update=async(id,userId,body)=>{calls.push([id,userId,body]);return {supported:true,goal:null as never,busy:false,checkedAt:1,stale:false};};
  continuousTasks.action=async(id,action)=>{calls.push([id,action]);return {accepted:true};};
  const app=express();app.use(express.json());app.use((req,_res,next)=>{(req as unknown as {user:{id:number}}).user={id:Number(user.id)};next();});app.use('/goals',continuousTasksRoutes);
  server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server!.once('listening',resolve));const port=(server.address() as {port:number}).port;
  const body={action:'update',objective:'new',expectedObjective:'old',resume:true};
  const response=await fetch(`http://127.0.0.1:${port}/goals/route-goal`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.equal(response.status,200);assert.deepEqual(calls[0],['route-goal',Number(user.id),body]);
  await fetch(`http://127.0.0.1:${port}/goals/route-goal`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'pause'})});
  assert.deepEqual(calls[1],['route-goal','pause']);
 }finally{if(server)await new Promise<void>(resolve=>server!.close(()=>resolve()));Object.assign(continuousTasks,original);closeConnection();if(old===undefined)delete process.env.DATABASE_PATH;else process.env.DATABASE_PATH=old;await rm(dir,{recursive:true,force:true});}
});
