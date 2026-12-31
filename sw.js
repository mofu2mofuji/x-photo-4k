// 1) アプリ本体をキャッシュしてオフラインでも起動（ネットワーク優先）
// 2) COOP/COEP ヘッダーを付与して crossOriginIsolated を有効化
//    → GPU が使えない端末でも AI 処理をマルチスレッド（WebAssembly threads）で高速化
const CACHE = 'xphoto4k-v3';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'worker.js', 'icon.svg', 'manifest.webmanifest',
  'models/realesr-general-x4v3-dn05.onnx'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

function isolate(res) {
  if (!res || res.status === 0) return res;
  const h = new Headers(res.headers);
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // 外部（API・画像）は素通し
  e.respondWith(
    fetch(e.request).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
      }
      return isolate(res);
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(isolate))
  );
});
