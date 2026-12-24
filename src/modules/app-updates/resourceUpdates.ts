import { api } from '@/shared/api';
import type { DesktopUpdateBridge } from '@/shared/types';

const desktop = () => (window as Window & { cloudcliDesktopUpdates?: DesktopUpdateBridge }).cloudcliDesktopUpdates;
async function applicationWorker(): Promise<ServiceWorker> {
  const base = import.meta.env.BASE_URL;
  const registration = await navigator.serviceWorker.register(`${base}sw.js`, { scope: base, updateViaCache: 'none' });
  const worker = registration.installing ?? registration.waiting ?? registration.active;
  if (!worker) throw Error('应用缓存尚未就绪，请稍后重试');
  if (worker.state !== 'activated') await new Promise<void>((resolve, reject) => {
    const finish = () => { clearTimeout(timeout); worker.removeEventListener('statechange', changed); };
    const changed = () => {
      if (worker.state === 'activated') { finish(); resolve(); }
      if (worker.state === 'redundant') { finish(); reject(Error('缓存更新程序已失效，请刷新后重试')); }
    };
    const timeout = setTimeout(() => { finish(); reject(Error('缓存更新程序启动超时')); }, 30_000);
    worker.addEventListener('statechange', changed); changed();
  });
  return worker;
}

/** Main entry registers only the application worker; notification workers keep their separate scopes. */
export function registerApplicationResources(): void {
  if (desktop() || !('serviceWorker' in navigator) || import.meta.env.DEV) return;
  void applicationWorker().then(worker => worker.postMessage({type:'resources:check'})).catch(error => console.warn('Application resource cache unavailable:', error));
}

/** Settings forces only public resources to refresh. Cookies, pending sends and conversation databases remain untouched. */
export async function forceApplicationResources(): Promise<void> {
  const bridge = desktop();
  if (bridge) {
    if (!bridge.forceResources) { await bridge.check(); throw Error('请先通过顶部更新按钮升级 Electron 客户端，再使用强制更新资源。'); }
    await bridge.forceResources();
    return;
  }
  // Some native WebViews expose Service Workers but deny registration. Their
  // persistent HTTP cache remains usable without changing native permissions.
  const worker = 'serviceWorker' in navigator ? await applicationWorker().catch(() => null) : null;
  if (worker) {
    await new Promise<void>((resolve, reject) => {
      const channel = new MessageChannel();
      const finish = () => { clearTimeout(timeout); channel.port1.close(); channel.port2.close(); };
      const timeout = setTimeout(() => { finish(); reject(Error('资源更新超时，原缓存仍保留，请检查网络后重试')); }, 300_000);
      channel.port1.onmessage = event => { finish(); if (event.data?.success) resolve(); else reject(Error(event.data?.error || '资源更新失败')); };
      worker.postMessage({type:'resources:force'}, [channel.port2]);
    });
  } else {
    // WKWebView configurations without Service Workers still have persistent
    // HTTP caches. Refill those caches explicitly; hashed URLs provide version identity.
    const response = await api.applicationResources.manifest();
    if (!response.ok) throw Error(`资源清单加载失败（${response.status}）`);
    const manifest = await response.json() as {format?:number; assets?:Array<{file:string;bytes:number;sha256:string}>};
    if (manifest.format !== 1 || !Array.isArray(manifest.assets) || manifest.assets.length > 4000) throw Error('资源清单无效');
    let total = 0;
    for (const asset of manifest.assets) {
      if (typeof asset.file !== 'string' || !/^[a-zA-Z0-9_./-]+$/.test(asset.file) || asset.file.startsWith('/') || !/^(assets\/|icons\/|index\.html$|boot-assets\.json$|manifest\.json$|favicon\.[\w]+$|logo[\w.-]*\.(png|svg|ico)$)/.test(asset.file) || asset.file.split('/').some(part => !part || part === '..' || part === '.') || !/^[a-f0-9]{64}$/.test(asset.sha256) || !Number.isSafeInteger(asset.bytes) || asset.bytes < 0) throw Error('资源清单无效');
      total += asset.bytes;
    }
    if (total > 256 * 1024 * 1024) throw Error('资源清单超出大小限制');
    for (const asset of manifest.assets) {
      const result = await api.applicationResources.file(asset.file);
      if (!result.ok) throw Error(`下载资源失败（${result.status}）`);
      const bytes = await result.arrayBuffer();
      const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(value => value.toString(16).padStart(2,'0')).join('');
      if (bytes.byteLength !== asset.bytes || hash !== asset.sha256) throw Error('资源校验失败，请重试');
    }
  }
  window.location.reload();
}
