// X Photo 4K — メインロジック
const TARGET_LONG = 3840; // 4K（UHD）の長辺

const $ = (s) => document.querySelector(s);
const form = $('#form');
const urlInput = $('#url');
const goBtn = $('#goBtn');
const results = $('#results');
const engineEl = $('#engine');
const tpl = $('#cardTpl');

const isTouch = matchMedia('(pointer: coarse)').matches;

// ---------- 設定（保存形式） ----------
const FMT_KEY = 'xphoto4k.fmt';
const savedFmt = localStorage.getItem(FMT_KEY);
if (savedFmt) {
  const r = document.querySelector(`input[name=fmt][value=${savedFmt}]`);
  if (r) r.checked = true;
}
document.querySelectorAll('input[name=fmt]').forEach((r) =>
  r.addEventListener('change', () => localStorage.setItem(FMT_KEY, r.value)));
const currentFmt = () => document.querySelector('input[name=fmt]:checked').value;

// ---------- AI ワーカー ----------
let worker = null;
let workerReady = null;
const pending = new Map(); // id -> {onProgress, resolve, reject}
let seq = 0;

function getWorker() {
  if (workerReady) return workerReady;
  engineEl.textContent = 'AIエンジン：準備中…';
  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  workerReady = new Promise((resolve, reject) => {
    worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'ready') {
        engineEl.textContent = 'AIエンジン：' + (m.backend === 'webgpu' ? 'GPU（WebGPU）' : 'CPU（WebAssembly）');
        resolve(worker);
        return;
      }
      const p = pending.get(m.id);
      if (m.type === 'error' && !p) { reject(new Error(m.message)); return; }
      if (!p) return;
      if (m.type === 'progress') p.onProgress(m.done, m.total);
      else if (m.type === 'encoding') p.onEncoding();
      else if (m.type === 'result') { pending.delete(m.id); p.resolve(m.blob); }
      else if (m.type === 'error') { pending.delete(m.id); p.reject(new Error(m.message)); }
    };
    worker.onerror = (e) => reject(new Error(e.message || 'AIエンジンの起動に失敗しました'));
    worker.postMessage({ type: 'init', modelUrl: new URL('./models/realesr-general-x4v3-dn05.onnx', import.meta.url).href });
  }).catch((err) => {
    engineEl.textContent = 'AIエンジン：起動失敗';
    workerReady = null;
    throw err;
  });
  return workerReady;
}

async function aiUpscale(bitmap, targetW, targetH, mime, handlers) {
  const w = await getWorker();
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { ...handlers, resolve, reject });
    w.postMessage({ type: 'upscale', id, bitmap, targetW, targetH, mime, quality: 0.97 }, [bitmap]);
  });
}

// ---------- ツイート解析 ----------
function parseTweet(text) {
  const s = (text || '').trim();
  const m = s.match(/(?:twitter\.com|x\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com|fixvx\.com|nitter\.[^/]+)\/(?:[^/?#]+|i(?:\/web)?)\/status(?:es)?\/(\d+)(?:\/(?:photo|video)\/(\d))?/i);
  if (m) return { id: m[1], index: m[2] ? Number(m[2]) : null };
  if (/^\d{5,25}$/.test(s)) return { id: s, index: null };
  return null;
}

function toOrigUrl(u) {
  const url = new URL(u);
  const m = url.pathname.match(/^\/media\/([^./]+)(?:\.(\w+))?/);
  if (!m) return { url: u, ext: 'jpg', key: 'image' };
  const ext = (url.searchParams.get('format') || m[2] || 'jpg').toLowerCase();
  return { url: `https://pbs.twimg.com/media/${m[1]}?format=${ext}&name=orig`, ext, key: m[1] };
}

async function fetchJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

// 動画は MP4 の中で最もビットレートが高いもの（＝Xにある最高画質）を選ぶ
function bestMp4(variants, fallback) {
  const mp4 = (variants || []).filter((v) => (v.content_type || v.type) === 'video/mp4' && v.url);
  mp4.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  return mp4[0]?.url || (fallback && !/\.m3u8/.test(fallback) ? fallback : null);
}

// 写真・動画・GIF をツイート内の順番どおりに返す
async function getTweetMedia(id) {
  // 1) FxTwitter API
  try {
    const j = await fetchJson(`https://api.fxtwitter.com/status/${id}`);
    const t = j.tweet;
    if (t) {
      const m = t.media || {};
      const all = m.all || [...(m.photos || []), ...(m.videos || [])];
      const items = all.map((x) => x.type === 'photo'
        ? { kind: 'photo', url: x.url }
        : { kind: x.type === 'gif' ? 'gif' : 'video', url: bestMp4(x.variants, x.url),
            width: x.width, height: x.height, thumb: x.thumbnail_url });
      return { author: t.author?.screen_name || 'x', items };
    }
  } catch (e) { console.warn('fxtwitter failed', e); }
  // 2) vxTwitter API（予備）
  const j = await fetchJson(`https://api.vxtwitter.com/Twitter/status/${id}`);
  const items = (j.media_extended || []).map((x) => x.type === 'image'
    ? { kind: 'photo', url: x.url }
    : { kind: x.type === 'gif' ? 'gif' : 'video', url: /\.m3u8/.test(x.url) ? null : x.url,
        width: x.size?.width, height: x.size?.height, thumb: x.thumbnail_url });
  return { author: j.user_screen_name || 'x', items };
}

// 進捗つきダウンロード
async function fetchWithProgress(url, onProgress) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('ダウンロードに失敗しました（HTTP ' + r.status + '）');
  const total = Number(r.headers.get('content-length')) || 0;
  if (!r.body || !total) return r.blob();
  const reader = r.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    onProgress(got, total);
  }
  return new Blob(chunks, { type: r.headers.get('content-type') || 'video/mp4' });
}

// ---------- 保存 ----------
function downloadBlob(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

async function saveFiles(items) {
  // スマホは共有シート（「画像を保存」で写真アプリへ）、PCは通常ダウンロード
  const files = items.map((it) => new File([it.blob], it.filename, { type: it.blob.type }));
  if (isTouch && navigator.canShare && navigator.canShare({ files })) {
    try { await navigator.share({ files }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  items.forEach((it, i) => setTimeout(() => downloadBlob(it.blob, it.filename), i * 300));
}

// ---------- UI ヘルパー ----------
function msg(text, isErr = false) {
  const d = document.createElement('div');
  d.className = 'card msg' + (isErr ? ' err' : '');
  d.textContent = text;
  results.prepend(d);
  return d;
}

function fmtTime(sec) {
  if (!isFinite(sec)) return '';
  if (sec < 60) return `約${Math.max(1, Math.round(sec))}秒`;
  return `約${Math.floor(sec / 60)}分${Math.round(sec % 60)}秒`;
}

function makeCard(container, name) {
  const node = tpl.content.firstElementChild.cloneNode(true);
  const el = {
    root: node,
    img: node.querySelector('.thumb img'),
    name: node.querySelector('.name'),
    badge: node.querySelector('.badge'),
    dims: node.querySelector('.dims'),
    bar: node.querySelector('.bar'),
    fill: node.querySelector('.bar i'),
    status: node.querySelector('.status'),
    save: node.querySelector('.save'),
  };
  el.name.textContent = name;
  el.bar.classList.add('indeterminate');
  el.status.textContent = '元画像（最高画質）を取得中…';
  container.appendChild(node);
  return el;
}

function setProgress(el, ratio) {
  el.bar.classList.remove('indeterminate');
  el.fill.style.width = (ratio * 100).toFixed(1) + '%';
}

// ---------- 1枚の処理 ----------
async function processImage(el, srcBlob, baseName, ext) {
  el.img.src = URL.createObjectURL(srcBlob);
  const bitmap = await createImageBitmap(srcBlob);
  const W = bitmap.width, H = bitmap.height;
  const long = Math.max(W, H);

  if (long >= TARGET_LONG) {
    bitmap.close();
    el.badge.textContent = '4K原寸';
    el.badge.classList.add('orig');
    el.dims.textContent = `${W}×${H}（元画像のまま無劣化）`;
    setProgress(el, 1);
    return { blob: srcBlob, filename: `${baseName}.${ext === 'jpeg' ? 'jpg' : ext}` };
  }

  const s = TARGET_LONG / long;
  const tw = Math.round(W * s), th = Math.round(H * s);
  const fmt = currentFmt();
  const mime = fmt === 'png' ? 'image/png' : 'image/jpeg';
  el.badge.textContent = 'AIで4K化';
  el.badge.classList.add('ai');
  el.dims.textContent = `${W}×${H} → ${tw}×${th}`;
  el.status.textContent = 'AIエンジンを準備中…（初回のみ少し時間がかかります）';

  const t0 = performance.now();
  const blob = await aiUpscale(bitmap, tw, th, mime, {
    onProgress(done, total) {
      setProgress(el, done / total * 0.97);
      const elapsed = (performance.now() - t0) / 1000;
      const remain = elapsed / done * (total - done);
      el.status.textContent = `AIで高画質化中… ${Math.round(done / total * 100)}%` + (done < total ? `（残り${fmtTime(remain)}）` : '');
    },
    onEncoding() { el.status.textContent = '画像を書き出し中…'; },
  });
  const outExt = blob.type === 'image/png' ? 'png' : 'jpg';
  return { blob, filename: `${baseName}_4K.${outExt}` };
}

function finishCard(el, out) {
  window.__lastOut = out; // デバッグ用
  el.root.classList.add('done');
  setProgress(el, 1);
  const mb = (out.blob.size / 1024 / 1024).toFixed(1);
  el.status.textContent = `完了（${mb}MB）` + (isTouch ? '' : ' — ダウンロードしました');
  el.save.disabled = false;
  const isVideo = out.filename.endsWith('.mp4');
  el.save.textContent = isTouch ? (isVideo ? '動画を保存' : '写真に保存') : '再保存';
  el.save.onclick = () => saveFiles([out]);
}

function failCard(el, err) {
  el.root.classList.add('failed');
  el.status.textContent = 'エラー：' + (err?.message || err);
}

// ---------- ジョブ（順番に処理） ----------
let chain = Promise.resolve();
const enqueue = (fn) => (chain = chain.then(fn, fn));

function groupBox(title, count) {
  const box = document.createElement('div');
  box.className = 'results';
  box.style.marginTop = '0';
  const head = document.createElement('div');
  head.className = 'group-head';
  head.innerHTML = `<span class="author"></span>`;
  head.querySelector('.author').textContent = title;
  box.appendChild(head);
  results.prepend(box);
  let allBtn = null;
  if (count > 1) {
    allBtn = document.createElement('button');
    allBtn.className = 'ghost small';
    allBtn.textContent = 'すべて保存';
    allBtn.disabled = true;
    head.appendChild(allBtn);
  }
  return { box, allBtn };
}

const KIND_LABEL = { photo: '写真', video: '動画', gif: 'GIF' };

// 動画・GIF：Xにある最高画質のMP4をそのまま保存（アップスケールはしない）
async function processVideo(el, item, baseName) {
  if (item.thumb) { el.img.crossOrigin = 'anonymous'; el.img.src = item.thumb; }
  el.badge.textContent = item.kind === 'gif' ? 'GIF・最高画質' : '動画・最高画質';
  el.badge.classList.add('orig');
  el.dims.textContent = item.width ? `${item.width}×${item.height}（Xにある最高画質）` : 'Xにある最高画質';
  if (!item.url) throw new Error('この動画は保存に対応していない形式です');
  el.status.textContent = '動画をダウンロード中…';
  const blob = await fetchWithProgress(item.url, (got, total) => {
    setProgress(el, got / total);
    el.status.textContent = `動画をダウンロード中… ${Math.round(got / total * 100)}%（${(got / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)}MB）`;
  });
  return { blob, filename: `${baseName}.mp4` };
}

async function runTweet(input) {
  const t = parseTweet(input);
  if (!t) { msg('ツイートのURLを認識できませんでした。x.com/ユーザー名/status/数字 の形式のURLを貼ってください。', true); return; }

  const loading = msg('ツイートを読み込み中…');
  let info;
  try { info = await getTweetMedia(t.id); }
  catch (e) { loading.remove(); msg('ツイートを取得できませんでした（削除済み・鍵アカウント・センシティブ設定などの可能性があります）。', true); return; }
  loading.remove();

  // 番号つきで保持（…/photo/2 や …/video/1 のURLならその1つだけ）
  let items = info.items.map((it, i) => ({ ...it, n: i + 1 }));
  if (t.index && items[t.index - 1]) items = [items[t.index - 1]];
  if (!items.length) { msg('このツイートには写真・動画がありません。', true); return; }

  const counts = { photo: 0, video: 0, gif: 0 };
  items.forEach((it) => counts[it.kind]++);
  const summary = [counts.photo && `写真${counts.photo}枚`, counts.video && `動画${counts.video}本`, counts.gif && `GIF${counts.gif}本`]
    .filter(Boolean).join('・');
  const { box, allBtn } = groupBox(`@${info.author} のツイート（${summary}）`, items.length);
  const cards = items.map((it) => makeCard(box, `${it.n}. ${KIND_LABEL[it.kind]}`));
  const outs = [];

  for (let i = 0; i < items.length; i++) {
    const el = cards[i];
    const it = items[i];
    const base = `${info.author}_${t.id}_${it.n}`;
    try {
      let out;
      if (it.kind === 'photo') {
        const o = toOrigUrl(it.url);
        const r = await fetch(o.url);
        if (!r.ok) throw new Error('画像を取得できませんでした（HTTP ' + r.status + '）');
        out = await processImage(el, await r.blob(), base, o.ext);
      } else {
        out = await processVideo(el, it, base);
      }
      outs.push(out);
      finishCard(el, out);
      if (!isTouch) saveFiles([out]);
    } catch (e) {
      console.error(e);
      failCard(el, e);
    }
  }
  if (allBtn && outs.length) { allBtn.disabled = false; allBtn.onclick = () => saveFiles(outs); }
}

async function runFiles(files) {
  const list = [...files].filter((f) => f.type.startsWith('image/'));
  if (!list.length) return;
  const { box, allBtn } = groupBox(`端末の画像（${list.length}枚）`, list.length);
  const cards = list.map((f) => makeCard(box, f.name));
  const outs = [];
  for (let i = 0; i < list.length; i++) {
    const el = cards[i];
    try {
      const f = list[i];
      const base = f.name.replace(/\.[^.]+$/, '');
      const ext = (f.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
      const out = await processImage(el, f, base, ext);
      outs.push(out);
      finishCard(el, out);
      if (!isTouch) saveFiles([out]);
    } catch (e) { console.error(e); failCard(el, e); }
  }
  if (allBtn && outs.length) { allBtn.disabled = false; allBtn.onclick = () => saveFiles(outs); }
}

// ---------- イベント ----------
function start(value) {
  const v = (value ?? urlInput.value).trim();
  if (!v) { urlInput.focus(); return; }
  urlInput.value = '';
  getWorker().catch(() => {}); // AIエンジンを先読み
  enqueue(() => runTweet(v));
}

form.addEventListener('submit', (e) => { e.preventDefault(); start(); });

// URLを貼り付けたら自動で開始（操作を最小限に）
urlInput.addEventListener('paste', (e) => {
  const text = e.clipboardData?.getData('text') || '';
  if (parseTweet(text)) { e.preventDefault(); start(text); }
});

$('#pasteBtn').addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (parseTweet(text)) start(text);
    else { urlInput.value = text; urlInput.focus(); }
  } catch {
    urlInput.focus();
    msg('クリップボードを読めませんでした。入力欄に長押し（右クリック）で貼り付けてください。', true);
  }
});

$('#fileInput').addEventListener('change', (e) => {
  const files = e.target.files;
  if (files?.length) enqueue(() => runFiles(files));
  e.target.value = '';
});

// 画像のドラッグ＆ドロップ
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  e.preventDefault();
  const files = e.dataTransfer?.files;
  if (files?.length) { enqueue(() => runFiles(files)); return; }
  const text = e.dataTransfer?.getData('text');
  if (text) start(text);
});

// 共有メニュー（PWA share_target）や ?url= で開かれた場合は自動開始
const qp = new URLSearchParams(location.search);
const shared = qp.get('url') || qp.get('text') || '';
if (shared) {
  const m = shared.match(/https?:\/\/\S+/);
  start(m ? m[0] : shared);
  history.replaceState(null, '', location.pathname);
}

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js').then(() => {
    // 初回はService Workerが有効になった時点で1度だけ再読み込みし、マルチスレッド処理を有効にする
    if (!window.crossOriginIsolated && !sessionStorage.getItem('xphoto4k.reloaded')) {
      const reload = () => {
        if (shared || results.children.length) return; // 作業中は再読み込みしない
        sessionStorage.setItem('xphoto4k.reloaded', '1');
        location.reload();
      };
      if (navigator.serviceWorker.controller) reload();
      else navigator.serviceWorker.addEventListener('controllerchange', reload, { once: true });
    }
  }).catch(() => {});
}
