// AI 超解像ワーカー（Real-ESRGAN realesr-general-x4v3 / onnxruntime-web）
// メインスレッドを止めないよう、推論・タイル合成・エンコードはすべてここで行う。
import * as ort from 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.webgpu.min.mjs';

const SCALE = 4;   // モデルの拡大率
const TILE = 320;  // モデルに入れるタイルの一辺（入力ピクセル）
const PAD = 24;    // タイルの継ぎ目を消すための重なり（入力ピクセル）
const CORE = TILE - PAD * 2;

let session = null;
let backend = null;

async function createSession(modelBuf, ep) {
  const s = await ort.InferenceSession.create(modelBuf, {
    executionProviders: [ep],
    graphOptimizationLevel: 'all',
  });
  // ウォームアップ（ここで失敗するバックエンドは使わない）
  const dummy = new ort.Tensor('float32', new Float32Array(3 * TILE * TILE), [1, 3, TILE, TILE]);
  const out = await s.run({ input: dummy });
  out.output.dispose?.();
  return s;
}

async function init(modelUrl) {
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(navigator.hardwareConcurrency || 4, 8) : 1;
  const res = await fetch(modelUrl);
  if (!res.ok) throw new Error('AIモデルを読み込めませんでした');
  const modelBuf = new Uint8Array(await res.arrayBuffer());

  if (self.navigator.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) {
        session = await createSession(modelBuf, 'webgpu');
        backend = 'webgpu';
        return backend;
      }
    } catch (e) {
      console.warn('WebGPU が使えないため CPU で処理します:', e);
    }
  }
  session = await createSession(modelBuf, 'wasm');
  backend = 'wasm';
  return backend;
}

// 入力画像からタイル（端は複製パディング）を切り出して NCHW float32 にする
function makeTileTensor(src, W, H, ox, oy) {
  const plane = TILE * TILE;
  const data = new Float32Array(3 * plane);
  for (let y = 0; y < TILE; y++) {
    const sy = Math.min(H - 1, Math.max(0, oy + y));
    const rowBase = sy * W;
    for (let x = 0; x < TILE; x++) {
      const sx = Math.min(W - 1, Math.max(0, ox + x));
      const si = (rowBase + sx) * 4;
      const di = y * TILE + x;
      data[di] = src[si] / 255;
      data[plane + di] = src[si + 1] / 255;
      data[2 * plane + di] = src[si + 2] / 255;
    }
  }
  return new ort.Tensor('float32', data, [1, 3, TILE, TILE]);
}

function tensorToImageData(out) {
  const S = TILE * SCALE;
  const plane = S * S;
  const f = out.data;
  const img = new ImageData(S, S);
  const d = img.data;
  for (let i = 0; i < plane; i++) {
    const j = i * 4;
    d[j] = f[i] * 255 + 0.5;            // Uint8ClampedArray が 0〜255 に丸める
    d[j + 1] = f[plane + i] * 255 + 0.5;
    d[j + 2] = f[2 * plane + i] * 255 + 0.5;
    d[j + 3] = 255;
  }
  return img;
}

async function upscale({ id, bitmap, targetW, targetH, mime, quality }) {
  const W = bitmap.width, H = bitmap.height;
  const srcCanvas = new OffscreenCanvas(W, H);
  const sctx = srcCanvas.getContext('2d', { willReadFrequently: true });
  sctx.drawImage(bitmap, 0, 0);
  const src = sctx.getImageData(0, 0, W, H).data;

  let hasAlpha = false;
  for (let i = 3; i < src.length; i += 4) if (src[i] < 255) { hasAlpha = true; break; }

  const out = new OffscreenCanvas(targetW, targetH);
  const octx = out.getContext('2d');
  octx.imageSmoothingEnabled = true;
  octx.imageSmoothingQuality = 'high';

  const tileCanvas = new OffscreenCanvas(TILE * SCALE, TILE * SCALE);
  const tctx = tileCanvas.getContext('2d');

  const sx = targetW / W, sy = targetH / H;   // 入力→最終出力の倍率
  const cols = Math.ceil(W / CORE), rows = Math.ceil(H / CORE);
  const total = cols * rows;
  let done = 0;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x0 = c * CORE, y0 = r * CORE;
      const x1 = Math.min(W, x0 + CORE), y1 = Math.min(H, y0 + CORE);
      const ox = x0 - PAD, oy = y0 - PAD; // タイル原点（入力座標）

      const input = makeTileTensor(src, W, H, ox, oy);
      const result = await session.run({ input });
      tctx.putImageData(tensorToImageData(result.output), 0, 0);
      input.dispose?.();
      result.output.dispose?.();

      // このタイルが担当する最終出力の範囲（整数ピクセルで隙間なく分割）
      const tx0 = Math.round(x0 * sx), tx1 = Math.round(x1 * sx);
      const ty0 = Math.round(y0 * sy), ty1 = Math.round(y1 * sy);
      // それに対応する 4 倍タイル内の範囲（小数OK・周囲は重なり部分なので継ぎ目が出ない）
      const srcX = (tx0 / sx - ox) * SCALE, srcY = (ty0 / sy - oy) * SCALE;
      const srcW = ((tx1 - tx0) / sx) * SCALE, srcH = ((ty1 - ty0) / sy) * SCALE;
      octx.drawImage(tileCanvas, srcX, srcY, srcW, srcH, tx0, ty0, tx1 - tx0, ty1 - ty0);

      done++;
      self.postMessage({ type: 'progress', id, done, total });
    }
  }

  // 透過PNGの場合はアルファを滑らかに拡大して戻す
  if (hasAlpha) {
    const a = new OffscreenCanvas(targetW, targetH);
    const actx = a.getContext('2d', { willReadFrequently: true });
    actx.imageSmoothingQuality = 'high';
    actx.drawImage(bitmap, 0, 0, targetW, targetH);
    const alpha = actx.getImageData(0, 0, targetW, targetH).data;
    const img = octx.getImageData(0, 0, targetW, targetH);
    for (let i = 3; i < img.data.length; i += 4) img.data[i] = alpha[i];
    octx.putImageData(img, 0, 0);
  }
  bitmap.close();

  self.postMessage({ type: 'encoding', id });
  const blob = await out.convertToBlob({ type: hasAlpha ? 'image/png' : mime, quality });
  self.postMessage({ type: 'result', id, blob });
}

self.onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'init') {
      const b = await init(msg.modelUrl);
      self.postMessage({ type: 'ready', backend: b });
    } else if (msg.type === 'upscale') {
      await upscale(msg);
    }
  } catch (err) {
    console.error(err);
    self.postMessage({ type: 'error', id: msg.id, message: String(err?.message || err) });
  }
};
