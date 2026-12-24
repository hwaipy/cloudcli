import { createHash, webcrypto } from 'node:crypto';

import { afterEach, expect, test, vi } from 'vitest';

import { forceApplicationResources } from '@/modules/app-updates/resourceUpdates';
import { api } from '@/shared/api';

const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();localStorage.clear();});
function nativeFixture() {
  const reload=vi.fn(); vi.stubGlobal('window',{location:{reload}});vi.stubGlobal('crypto',webcrypto);
  vi.stubGlobal('navigator',{serviceWorker:{register:vi.fn(async()=>{throw new DOMException('Not permitted','SecurityError');})}});
  const bodies:Record<string,string>={'index.html':'<h1>new</h1>','assets/app.js':'new-app'};
  const assets=Object.entries(bodies).map(([file,body])=>({file,bytes:Buffer.byteLength(body),sha256:hash(body)}));
  vi.spyOn(api.applicationResources,'manifest').mockImplementation(async()=>new Response(JSON.stringify({format:1,assets})));
  const file=vi.spyOn(api.applicationResources,'file').mockImplementation(async file=>new Response(bodies[file]));
  return {reload,file,assets};
}
test('native WebViews denying worker registration refresh the persistent HTTP resources while preserving user data',async()=>{
  const {reload,file}=nativeFixture();localStorage.setItem('auth-token:hub','keep-token');localStorage.setItem('draft','keep-draft');
  await forceApplicationResources();expect(file.mock.calls.map(([file])=>file)).toEqual(['index.html','assets/app.js']);expect(reload).toHaveBeenCalledOnce();
  expect(localStorage.getItem('auth-token:hub')).toBe('keep-token');expect(localStorage.getItem('draft')).toBe('keep-draft');
});
test('resource integrity errors leave the current view usable rather than reloading a partial download',async()=>{
  const {reload,file}=nativeFixture();file.mockResolvedValue(new Response('corrupt'));
  await expect(forceApplicationResources()).rejects.toThrow('校验失败');expect(reload).not.toHaveBeenCalled();
});
test('Electron uses the narrow resource-only bridge and tells older shells to upgrade',async()=>{
  const forceResources=vi.fn(async()=>{});const check=vi.fn(async()=>({}));
  vi.stubGlobal('window',{cloudcliDesktopUpdates:{forceResources,check}});
  await forceApplicationResources();expect(forceResources).toHaveBeenCalledOnce();expect(check).not.toHaveBeenCalled();
  vi.stubGlobal('window',{cloudcliDesktopUpdates:{check}});
  await expect(forceApplicationResources()).rejects.toThrow('升级 Electron');expect(check).toHaveBeenCalledOnce();
});
