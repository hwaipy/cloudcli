import assert from 'node:assert/strict';
import test from 'node:test';

import {codexRuntime} from '@/modules/providers/list/codex/codex-runtime.provider.js';
import {codexAppServerRuntime} from '@/modules/providers/list/codex/codex-app-server-runtime.provider.js';
import {providerRuntimeService} from '@/modules/providers/index.js';

test('passive Goal metadata crosses the real provider adapter without native reads',()=>{
 const peek=codexAppServerRuntime.goals.peek,read=codexAppServerRuntime.goals.read;
 let reads=0,peeks=0;
 const observation={state:'active' as const,checkedAt:Date.now()-3600000,stale:false as const};
 try {
  codexAppServerRuntime.goals.peek=(id:string)=>{assert.equal(id,'running-goal');peeks++;return observation;};
  codexAppServerRuntime.goals.read=async()=>{reads++;throw Error('metadata may not read native state');};
  assert.deepEqual(codexRuntime.goals.peek('running-goal'),observation);
  assert.deepEqual(providerRuntimeService.peekGoal('running-goal'),observation);
  assert.equal(peeks,2);assert.equal(reads,0);
 }finally{codexAppServerRuntime.goals.peek=peek;codexAppServerRuntime.goals.read=read;}
});
