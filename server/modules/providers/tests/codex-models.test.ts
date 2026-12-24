import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CODEX_PREDEFINED_MODELS, CodexProviderModels } from '@/modules/providers/list/codex/codex-models.provider.js';

const require = createRequire(import.meta.url);

const findCodexModel = (value: string) =>
  CODEX_PREDEFINED_MODELS.OPTIONS.find((option) => option.value === value);

test('lists GPT-6 Sol and GPT-6 Luna with the effort levels the Codex CLI accepts', () => {
  const sol = findCodexModel('gpt-6-sol');
  assert.equal(sol?.label, 'GPT-6 Sol');
  assert.equal(sol?.effort?.default, 'medium');
  assert.deepEqual(
    sol?.effort?.values.map((effort) => effort.value),
    ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  );

  const luna = findCodexModel('gpt-6-luna');
  assert.equal(luna?.label, 'GPT-6 Luna');
  assert.equal(luna?.effort?.default, 'medium');
  assert.deepEqual(
    luna?.effort?.values.map((effort) => effort.value),
    ['low', 'medium', 'high', 'xhigh', 'max'],
  );
});

test('bundles a Codex CLI new enough to know the GPT-6 Sol and Luna models', () => {
  // Codex only ships metadata for gpt-6-sol / gpt-6-luna from 0.155.0 on. An
  // older CLI still sends the request, but on fallback metadata: it warns
  // "Model metadata ... not found" and quietly drops `ultra` to `medium`.
  const { version } = require('@openai/codex/package.json') as { version: string };
  const [major, minor] = version.split('.').map(Number);
  assert.ok(major > 0 || minor >= 155, `bundled @openai/codex ${version} predates 0.155.0`);
});

test('Codex fallback catalog excludes models the installed CLI no longer lists', () => {
  assert.equal(CODEX_PREDEFINED_MODELS.DEFAULT, 'gpt-6-luna');
  assert.deepEqual(CODEX_PREDEFINED_MODELS.OPTIONS.map((option) => option.value), [
    'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna',
    'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna',
  ]);
});

const liveModel=(model='gpt-6.3-astra')=>({id:model,model,displayName:'GPT-6.3-Astra',hidden:false,isDefault:true,defaultReasoningEffort:'medium',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'medium'},{reasoningEffort:'persistent'}]});
const missingConfig='/missing/cloudcli-native-model-config.toml';

test('discovers visible native models and reasoning levels, including models absent from the static catalog',async()=>{
  const service=new CodexProviderModels({configPath:missingConfig,fingerprint:async()=>'runtime',loadModels:async()=>({data:[liveModel(),liveModel(),{...liveModel('hidden'),hidden:true}]})});
  const catalog=await service.getSupportedModels();
  assert.equal(catalog.DEFAULT,'gpt-6.3-astra');assert.equal(catalog.OPTIONS.length,1);
  assert.equal(catalog.OPTIONS[0].label,'GPT-6.3-Astra');
  assert.deepEqual(catalog.OPTIONS[0].effort,{default:'medium',values:[{value:'low'},{value:'medium'},{value:'persistent'}]});
});

test('foreign disk caches cannot replace the native catalog; configured defaults remain selected',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'cloudcli-native-models-'));
  try {
    const configPath=path.join(dir,'config.toml');await writeFile(configPath,'model="gpt-6-luna"');
    await writeFile(path.join(dir,'models_cache.json'),JSON.stringify({client_version:'old',models:[{slug:'foreign-model',visibility:'list'}]}));
    let calls=0;
    const service=new CodexProviderModels({configPath,fingerprint:async()=>'current-cli',loadModels:async()=>{calls++;return {data:[liveModel(),liveModel('gpt-6-luna')]};}});
    const first=await service.getSupportedModels();assert.equal(first.DEFAULT,'gpt-6-luna');
    await writeFile(path.join(dir,'models_cache.json'),'{}');
    assert.deepEqual(await service.getSupportedModels(),first);assert.equal(calls,1);
    assert.equal(first.OPTIONS.some(row=>row.value==='foreign-model'),false);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('simultaneous callers share one discovery and TTL refreshes from the CLI',async()=>{
  let clock=0,calls=0;let complete!:(value:unknown)=>void;
  const service=new CodexProviderModels({configPath:missingConfig,fingerprint:async()=>'cli',now:()=>clock,loadModels:()=>{calls++;return new Promise(resolve=>{complete=resolve;});}});
  const a=service.getSupportedModels(),b=service.getSupportedModels();
  await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,1);
  complete({data:[liveModel()]});assert.deepEqual(await a,await b);
  await service.getSupportedModels();assert.equal(calls,1);
  clock=60001;const refreshed=service.getSupportedModels();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,2);complete({data:[liveModel('future-native-model')]});assert.equal((await refreshed).DEFAULT,'future-native-model');
});

test('a CLI/account change cannot reuse the preceding catalog, including on discovery failure',async()=>{
  let identity='old-account',failure=false;
  const service=new CodexProviderModels({configPath:missingConfig,fingerprint:async()=>identity,loadModels:async()=>{if(failure)throw new Error('offline');return {data:[liveModel()]};}});
  assert.equal((await service.getSupportedModels()).OPTIONS.length,1);
  identity='new-account';failure=true;
  assert.deepEqual(await service.getSupportedModels(),{OPTIONS:[],DEFAULT:''});
});

test('transient failures retain only a known-good same-runtime catalog and retry with a cooldown',async()=>{
  let clock=0,calls=0;
  const service=new CodexProviderModels({configPath:missingConfig,fingerprint:async()=>'same-account',now:()=>clock,loadModels:async()=>{calls++;if(calls===2)throw new Error('offline');return {data:[liveModel()]};}});
  const original=await service.getSupportedModels();clock=60001;
  assert.deepEqual(await service.getSupportedModels(),original);assert.equal(calls,2);
  assert.deepEqual(await service.getSupportedModels(),original);assert.equal(calls,2);
  clock+=5001;await service.getSupportedModels();assert.equal(calls,3);
});

test('empty and malformed native catalogs never advertise a static or shared fallback list',async()=>{
  for(const response of [{data:[]},{invalid:true}]){
    const service=new CodexProviderModels({configPath:missingConfig,fingerprint:async()=>'cli',loadModels:async()=>response});
    assert.deepEqual(await service.getSupportedModels(),{OPTIONS:[],DEFAULT:''});
  }
});

test('a custom API provider with no native discovery keeps only its explicitly configured model',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'cloudcli-api-models-'));
  try {
    const configPath=path.join(dir,'config.toml');await writeFile(configPath,'model_provider="gateway"\nmodel="configured-api-model"\n[model_providers.gateway]\nbase_url="https://example.test/v1"');
    const service=new CodexProviderModels({configPath,fingerprint:async()=>'api-cli',loadModels:async()=>({data:[]})});
    assert.deepEqual(await service.getSupportedModels(),{OPTIONS:[{value:'configured-api-model',label:'configured-api-model'}],DEFAULT:'configured-api-model'});
  }finally{await rm(dir,{recursive:true,force:true});}
});
