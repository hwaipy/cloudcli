import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { expect, test, vi } from 'vitest';

const base = 'https://fixture.test/cloudcli/';
const hash = (body: string) => createHash('sha256').update(body).digest('hex');
function release(version: string) {
  const bodies: Record<string,string> = {'index.html':`<h1>${version}</h1>`, 'boot-assets.json':'{}', 'assets/app.js':`app:${version}`, 'assets/vendor.js':'unchanged'};
  const assets = Object.entries(bodies).map(([file, body]) => ({file,bytes:Buffer.byteLength(body),sha256:hash(body)}));
  return {bodies, manifest:{format:1,id:hash(JSON.stringify(assets)),assets}};
}
function setup() {
  let current = release('first'); let fail = '';
  const stores = new Map<string,Map<string,Response>>();
  const key = (input: Request | string | URL) => typeof input === 'object' && 'url' in input ? input.url : String(input);
  const caches = {keys:async () => [...stores.keys()], delete:async (name:string) => stores.delete(name), open:async (name:string) => {
    if (!stores.has(name)) stores.set(name,new Map());
    const rows = stores.get(name)!;
    return {match:async (url:Request|string|URL) => rows.get(key(url))?.clone(), put:async (url:Request|string|URL,response:Response) => { rows.set(key(url),response.clone()); }};
  }};
  const fetch = vi.fn(async (url:Request|string|URL) => {
    const file = key(url).replace(base,'');
    if (file === fail) return new Response('failed',{status:503});
    return new Response(file === 'desktop-assets.json' ? JSON.stringify(current.manifest) : current.bodies[file],{status:200});
  });
  const handlers = new Map<string,(event:unknown) => void>();
  const self = {location:{href:base+'sw.js'}, registration:{scope:base}, addEventListener:(type:string,handler:(event:unknown)=>void) => handlers.set(type,handler),skipWaiting:async()=>{},clients:{claim:async()=>{}}};
  const context = vm.createContext({self,caches,fetch,crypto:webcrypto,Response,URL,TextEncoder,AbortSignal,console});
  vm.runInContext(readFileSync('public/sw.js','utf8')+'\nglobalThis.testResources = {refresh,state};',context);
  const control = context.testResources as {refresh(force?:boolean):Promise<{cache:string;manifest:{id:string}}> ;state():Promise<{cache:string;manifest:{id:string}}>};
  return {control,fetch,caches,handlers,self,setRelease:(version:string) => {current=release(version);},fail:(file:string) => {fail=file;}};
}

test('unchanged releases check only metadata; updates reuse unchanged hashed resources',async () => {
  const view=setup(); await view.control.refresh(); view.fetch.mockClear();
  await view.control.refresh(); expect(view.fetch.mock.calls.map(([url])=>String(url))).toEqual([base+'desktop-assets.json']);
  view.setRelease('second'); view.fetch.mockClear(); await view.control.refresh();
  expect(view.fetch.mock.calls.some(([url])=>String(url).endsWith('vendor.js'))).toBe(false);
  const saved=await view.control.state(); expect(await (await view.caches.open(saved.cache)).match(base+'index.html').then(row=>row?.text())).toContain('second');
});

test('force refresh redownloads unchanged resources; failed downloads keep the previous release intact',async () => {
  const view=setup(); const first=await view.control.refresh(); view.fetch.mockClear();
  await view.control.refresh(true); expect(view.fetch.mock.calls).toHaveLength(5);
  const valid=await view.control.state(); expect(valid.cache).not.toBe(first.cache);
  view.setRelease('broken'); view.fail('assets/app.js'); await expect(view.control.refresh()).rejects.toThrow('资源下载失败');
  expect((await view.control.state()).cache).toBe(valid.cache);
  expect(await (await view.caches.open(valid.cache)).match(base+'index.html').then(row=>row?.text())).toContain('first');
});

test('worker never intercepts API/auth/attachments, never removes unrelated data, and ignores push-only scopes',async () => {
  const view=setup(); await view.caches.open('unrelated-user-storage'); await view.control.refresh();
  expect(await view.caches.keys()).toContain('unrelated-user-storage');
  const respondWith=vi.fn();
  for (const path of ['api/messages','hub/auth/login','user-files/secret.pdf']) view.handlers.get('fetch')!({request:{url:base+path,method:'GET',mode:'cors'},respondWith});
  expect(respondWith).not.toHaveBeenCalled();
  view.self.registration.scope=base+'push/backend/';
  view.handlers.get('fetch')!({request:{url:base,method:'GET',mode:'navigate'},respondWith});
  expect(respondWith).not.toHaveBeenCalled();
});

test('cached navigation uses local HTML after checking the release; offline checks keep that HTML',async () => {
  const view=setup(); await view.control.refresh(); view.fetch.mockClear();
  let response!:Promise<Response>;
  view.handlers.get('fetch')!({request:{url:base+'session/example',method:'GET',mode:'navigate'},respondWith:(value:Promise<Response>)=>{response=value;},waitUntil:()=>{}});
  expect(await (await response).text()).toContain('first'); expect(view.fetch.mock.calls).toHaveLength(1);
  view.fail('desktop-assets.json');
  view.handlers.get('fetch')!({request:{url:base+'session/example',method:'GET',mode:'navigate'},respondWith:(value:Promise<Response>)=>{response=value;},waitUntil:()=>{}});
  expect(await (await response).text()).toContain('first');
});
