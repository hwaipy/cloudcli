// Only public, manifest-listed application resources enter these caches.
// API responses, credentials, drafts and chat history are never touched.
const BASE = new URL('.', self.location.href);
const PREFIX = `cloudcli-resources-v1:${BASE.pathname}:`;
const STATE = `${PREFIX}state`;
const STATE_URL = new URL('__app_resource_state__', BASE).href;
let updating;
const rootWorker = () => self.registration.scope === BASE.href;
const digest = async bytes => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(value => value.toString(16).padStart(2, '0')).join('');
async function state() {
  try {
    const response = await (await caches.open(STATE)).match(STATE_URL);
    const saved = response ? await response.json() : null;
    return saved && typeof saved.cache === 'string' && saved.cache.startsWith(PREFIX) && /^[a-f0-9]{64}$/.test(saved.manifest?.id) && Array.isArray(saved.manifest?.assets) ? saved : null;
  } catch { return null; }
}
async function validate(manifest) {
  if (manifest?.format !== 1 || !/^[a-f0-9]{64}$/.test(manifest.id) || !Array.isArray(manifest.assets) || manifest.assets.length > 4000) throw Error('资源清单无效');
  const names = new Set(); let total = 0;
  for (const asset of manifest.assets) {
    if (typeof asset.file !== 'string' || !/^[a-zA-Z0-9_./-]+$/.test(asset.file) || asset.file.startsWith('/') || !/^(assets\/|icons\/|index\.html$|boot-assets\.json$|manifest\.json$|favicon\.[\w]+$|logo[\w.-]*\.(png|svg|ico)$)/.test(asset.file) || asset.file.split('/').some(part => !part || part === '.' || part === '..') || names.has(asset.file) || !/^[a-f0-9]{64}$/.test(asset.sha256) || !Number.isSafeInteger(asset.bytes) || asset.bytes < 0) throw Error('资源路径或校验信息无效');
    names.add(asset.file); total += asset.bytes;
  }
  if (total > 256 * 1024 * 1024 || !names.has('index.html') || !names.has('boot-assets.json') || await digest(new TextEncoder().encode(JSON.stringify(manifest.assets))) !== manifest.id) throw Error('资源清单校验失败');
  return manifest;
}
async function refresh(force = false) {
  if (updating) { await updating; if (!force) return state(); }
  const operation = (async () => {
    const previous = await state();
    const response = await fetch(new URL('desktop-assets.json', BASE), {cache:'no-store', signal:AbortSignal.timeout(10000)});
    if (!response.ok) throw Error(`资源更新检查失败（${response.status}）`);
    const manifest = await validate(await response.json());
    if (!force && previous?.manifest.id === manifest.id) {
      const existing = await caches.open(previous.cache);
      if (await existing.match(new URL('index.html', BASE).href)) return previous;
    }
    // A separate staging cache keeps a failed/partial download from replacing a usable release.
    const name = `${PREFIX}${manifest.id}:${crypto.randomUUID()}`;
    const target = await caches.open(name);
    const old = previous ? await caches.open(previous.cache) : null;
    const oldAssets = new Map((previous?.manifest.assets || []).map(asset => [asset.file, asset.sha256]));
    let cursor = 0;
    try {
      const results = await Promise.allSettled(Array.from({length:4}, async () => {
        while (cursor < manifest.assets.length) {
          const asset = manifest.assets[cursor++];
          const url = new URL(asset.file, BASE).href;
          const cached = !force && oldAssets.get(asset.file) === asset.sha256 ? await old?.match(url) : null;
          const result = cached || await fetch(url, {cache:force ? 'reload' : 'default', signal:AbortSignal.timeout(60000)});
          if (!result?.ok) throw Error(`资源下载失败（${asset.file}）`);
          const bytes = await result.clone().arrayBuffer();
          if (bytes.byteLength !== asset.bytes || await digest(bytes) !== asset.sha256) throw Error(`资源校验失败（${asset.file}）`);
          await target.put(url, result);
        }
      }));
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
      const next = {cache:name, manifest, previous:previous?.cache};
      await (await caches.open(STATE)).put(STATE_URL, new Response(JSON.stringify(next), {headers:{'content-type':'application/json'}}));
      // Keep the immediately previous release for already-open tabs and rollback.
      for (const key of await caches.keys()) if (key.startsWith(PREFIX) && ![STATE,name,previous?.cache].includes(key)) await caches.delete(key);
      return next;
    } catch (error) { await caches.delete(name); throw error; }
  })();
  updating = operation;
  try { return await operation; } finally { if (updating === operation) updating = null; }
}
self.addEventListener('install', event => { event.waitUntil(self.skipWaiting()); });
self.addEventListener('activate', event => { event.waitUntil(self.clients.claim()); });
self.addEventListener('message', event => {
  if (!rootWorker() || !['resources:check','resources:force'].includes(event.data?.type)) return;
  try { const source = new URL(event.source.url); if (source.origin !== BASE.origin || !source.pathname.startsWith(BASE.pathname)) return; } catch { return; }
  event.waitUntil(refresh(event.data.type === 'resources:force').then(next => event.ports[0]?.postMessage({success:true, version:next.manifest.id}), error => event.ports[0]?.postMessage({success:false, error:String(error.message || error)})));
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (!rootWorker() || event.request.method !== 'GET' || url.origin !== BASE.origin || !url.pathname.startsWith(BASE.pathname)) return;
  const relative = url.pathname.slice(BASE.pathname.length);
  const navigation = event.request.mode === 'navigate' && (!relative || !relative.includes('.') || relative === 'index.html');
  const staticAsset = /^(assets\/|icons\/|logo[\w.-]*\.(png|svg|ico)$|favicon\.[\w]+$|manifest\.json$|boot-assets\.json$)/.test(relative);
  if (!navigation && !staticAsset) return;
  if (navigation) {
    event.respondWith((async () => {
      const saved = await state();
      if (!saved) { event.waitUntil(refresh().catch(() => {})); return fetch(event.request); }
      let next = saved;
      try { next = await refresh(); } catch { /* Offline or failed update retains the verified local release. */ }
      return await (await caches.open(next.cache)).match(new URL('index.html', BASE).href) || fetch(event.request);
    })());
  } else event.respondWith((async () => {
    const saved = await state();
    for (const name of [saved?.cache,saved?.previous]) if (name) { const hit = await (await caches.open(name)).match(url.href); if (hit) return hit; }
    return fetch(event.request);
  })());
});

// Push notification event
self.addEventListener('push', event => {
  if (!event.data) return;

  let payload;
  try {
    payload = event.data.json();
  } catch {
    payload = { title: 'CloudCLI', body: event.data.text() };
  }

  const workerBase = new URL('.', self.location.href);
  const backendId = /\/push\/([^/]+)\/$/.exec(self.registration.scope)?.[1];
  const options = {
    body: payload.body || '',
    icon: new URL('logo-256.png', workerBase).href,
    badge: new URL('logo-128.png', workerBase).href,
    data: { ...payload.data, ...(backendId ? { backendId: decodeURIComponent(backendId) } : {}) },
    tag: payload.data?.tag || `${payload.data?.sessionId || 'global'}:${payload.data?.code || 'default'}`,
    renotify: true
  };

  event.waitUntil(
    self.registration.showNotification(payload.title || 'CloudCLI', options)
  );
});

// Notification click event
self.addEventListener('notificationclick', event => {
  event.notification.close();

  const sessionId = event.notification.data?.sessionId;
  const provider = event.notification.data?.provider || null;
  const base = new URL('.', self.location.href);
  const target = new URL(sessionId ? `session/${encodeURIComponent(sessionId)}` : '.', base);
  const backendId = event.notification.data?.backendId;
  if (backendId) target.searchParams.set('hub_backend', backendId);
  const urlPath = target.pathname + target.search;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async clientList => {
      for (const client of clientList) {
        if (client.url.startsWith(base.href)) {
          await client.focus();
          client.postMessage({
            type: 'notification:navigate',
            sessionId: sessionId || null,
            provider,
            backendId,
            urlPath
          });
          return;
        }
      }
      return self.clients.openWindow(urlPath);
    })
  );
});
