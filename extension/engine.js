// Psalm101 built-in engine: runs the on-device classifier inside Chrome's offscreen document via ONNX Runtime Web.
// Uses SigLIP2-B/16 (fp16) on WebNN / FP16-capable WebGPU, and TinyViT-5M (fp32) on non-FP16 WebGPU and CPU WASM.
// 100% local — nothing leaves the device.
import * as ort from './vendor/ort.webgpu.min.mjs';
import { blocks, slider, ruleFor, tilesFor } from './policy.js';

const api = globalThis.browser ?? globalThis.chrome;
const problems = [];
const record = (level, args) => {
  problems.push(`${level}: ${args.map(String).join(' ').slice(0, 300)}`);
  if (problems.length > 20) problems.shift();
};
for (const level of ['error', 'warn']) {
  const orig = console[level].bind(console);
  console[level] = (...a) => { record(level, a); orig(...a); };
}
addEventListener('error', (e) => record('error', [e.message]));
addEventListener('unhandledrejection', (e) => record('error', [e.reason]));

ort.env.wasm.wasmPaths = api.runtime.getURL('vendor/');
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;
ort.env.logLevel = 'error';
ort.env.debug = false;

const MODELS = {
  accurate: { file: 'models/accurate.fp16.onnx', size: 256 },
  fast: { file: 'models/fast.fp32.onnx', size: 224 },
};
let modelSession = null;
const stats = { checks: 0, ms: 0, last: [], prep: [], run: [], batch: [], ep: null, model: null, probeMs: null, benchMs: null, failed: [] };

async function plan() {
  const attempts = [];
  const hasWebNN = !!navigator.ml;
  if (hasWebNN) {
    attempts.push({ model: 'accurate', ep: { name: 'webnn', deviceType: 'npu' } });
    attempts.push({ model: 'accurate', ep: { name: 'webnn', deviceType: 'gpu' } });
  }
  let hasGpu = false;
  if (navigator.gpu) {
    const a = await navigator.gpu.requestAdapter().catch(() => null);
    if (a) {
      hasGpu = true;
      if (a.features?.has('shader-f16')) attempts.push({ model: 'accurate', ep: 'webgpu' });
      else stats.failed.push('webgpu (accurate): GPU lacks shader-f16; using fast FP32 model');
      attempts.push({ model: 'fast', ep: 'webgpu' });
    }
  }
  // Probe GPU support before ORT initializes; on CPU-only devices, use the proxy worker so inference doesn't block the popup.
  ort.env.wasm.proxy = !hasWebNN && !hasGpu;
  attempts.push({ model: 'fast', ep: 'wasm' });
  attempts.push({ model: 'accurate', ep: 'wasm' });
  return attempts;
}

// ONNX Runtime's WebAssembly runtime can't take a second call while one is in progress: creating a session while
// another runs corrupts it.  Session creation, warm-up and inference all go through one queue.
function session() {
  modelSession ??= schedule(-1, async () => {
    stats.failed = [];
    for (const { model: modelKey, ep } of await plan()) {
      const cfg = MODELS[modelKey];
      const url = api.runtime.getURL(cfg.file);
      const label = typeof ep === 'string' ? ep : `${ep.name}-${ep.deviceType}`;
      try {
        const webnn = typeof ep !== 'string';
        const s = await ort.InferenceSession.create(url, {
          executionProviders: [ep], graphOptimizationLevel: 'all', logSeverityLevel: 3,
          ...(webnn ? { freeDimensionOverrides: { n: 1 } } : {}),
        });
        // Precompile WebGPU shader variants (1, 2, 4, 8); CPU/WebNN only need a single warm-up run.
        const sizes = ep === 'webgpu' ? [1, 2, 4, 8] : [1];
        for (const n of sizes) {
          const out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', new Float32Array(n * 3 * cfg.size * cfg.size), [n, 3, cfg.size, cfg.size]) });
          out[s.outputNames[0]]?.dispose?.();
        }
        // Single post-warmup timing run so background.js knows device speed right away.
        const probeX = new ort.Tensor('float32', new Float32Array(3 * cfg.size * cfg.size).fill(0.5), [1, 3, cfg.size, cfg.size]);
        const tProbe = performance.now();
        const probeOut = await s.run({ [s.inputNames[0]]: probeX });
        const probeMs = performance.now() - tProbe;
        probeOut[s.outputNames[0]]?.dispose?.();
        probeX.dispose?.();
        stats.ep = label;
        stats.model = modelKey;
        stats.probeMs = probeMs;
        return { session: s, ep: label, model: modelKey, size: cfg.size, input: s.inputNames[0], output: s.outputNames[0], maxBatch: webnn ? 1 : 8 };
      } catch (e) {
        stats.failed.push(`${label} (${modelKey}): ${String(e?.message ?? e).slice(0, 160)}`);
        console.info(`psalm101: ${modelKey} can't run on ${label}:`, String(e).slice(0, 300));
      }
    }
    throw new Error('no backend could run the classifier');
  });
  modelSession.catch(() => { modelSession = null; });
  return modelSession;
}

// One model run at a time; video frames go first, alternating with waiting images so neither starves.
const queue = [];
let running = false;
function schedule(prio, fn) {
  return new Promise((resolve, reject) => {
    queue.push({ prio, fn, resolve, reject });
    queue.sort((a, b) => a.prio - b.prio);
    pump();
  });
}

let lastWasFrame = false;
let lastFrameAt = 0;
async function pump() {
  if (running || !queue.length) return;
  running = true;
  let i = 0;
  if (lastWasFrame) {
    const k = queue.findIndex((q) => q.prio > 0);
    if (k >= 0) i = k;
  }
  const j = queue.splice(i, 1)[0];
  const isFrame = j.prio === 0;
  lastWasFrame = isFrame;
  if (isFrame) lastFrameAt = performance.now();
  if (j.run) {
    const batch = [j];
    // Video frames run solo (~30 ms) so they never wait on an image batch; while video is active,
    // keep image batches small (<= 2) so a thumbnail burst never stalls video playback.
    const videoActive = performance.now() - lastFrameAt < 2000;
    const cap = isFrame ? 1 : videoActive ? Math.min(2, j.run.m.maxBatch) : j.run.m.maxBatch;
    for (let k = 0; k < queue.length && batch.length < cap; ) {
      if (queue[k].run && queue[k].prio > 0) batch.push(queue.splice(k, 1)[0]); else k++;
    }
    try {
      const rows = await runBatch(j.run.m, batch.map((b) => b.run.input));
      batch.forEach((b, n) => b.resolve(rows[n]));
    } catch (e) { batch.forEach((b) => b.reject(e)); }
  } else {
    try { j.resolve(await j.fn()); } catch (e) { j.reject(e); }
  }
  running = false;
  pump();
}

function enqueueRun(prio, m, input) {
  return new Promise((resolve, reject) => {
    queue.push({ prio, run: { m, input }, resolve, reject });
    queue.sort((a, b) => a.prio - b.prio);
    pump();
  });
}

async function runBatch(m, inputs) {
  const size = m.size, per = 3 * size * size, n = inputs.length;
  const padded = m.ep === 'webgpu' ? (n === 1 ? 1 : n <= 2 ? 2 : n <= 4 ? 4 : 8) : n;
  let feed;
  if (n === 1) {
    feed = inputs[0];
  } else {
    const data = new Float32Array(per * padded);
    inputs.forEach((t, i) => data.set(t.data, i * per));
    feed = new ort.Tensor('float32', data, [padded, 3, size, size]);
  }
  const t1 = performance.now();
  let outTensor;
  try {
    const out = await m.session.run({ [m.input]: feed });
    const ms = performance.now() - t1;
    stats.checks += n; stats.ms += ms; keep(stats.last, ms / n); keep(stats.run, ms / n);
    if (n > 1) keep(stats.batch, n);
    outTensor = out[m.output];
    const v = outTensor.data, rows = [];
    for (let i = 0; i < n; i++) {
      const p = Array.from(v.slice(4 * i, 4 * i + 4));
      const total = p.reduce((a, b) => a + b, 0) || 1;
      rows.push(p.map((x) => x / total));
    }
    return rows;
  } finally {
    outTensor?.dispose?.();
    if (n > 1) feed.dispose?.();
    inputs.forEach((t) => t.dispose?.());
  }
}

let canvas = new OffscreenCanvas(256, 256);
let g = canvas.getContext('2d', { willReadFrequently: true });
g.imageSmoothingQuality = 'high';

const BYTE_TO_UNIT = Float32Array.from({ length: 256 }, (_, i) => i / 255);

// RGB planes in 0..1 (normalization is inside the model).  The crop is stretched to the input, as in training.
function tensor(src, [sx, sy, sw, sh], size) {
  if (canvas.width !== size || canvas.height !== size) {
    canvas = new OffscreenCanvas(size, size);
    g = canvas.getContext('2d', { willReadFrequently: true });
    g.imageSmoothingQuality = 'high';
  }
  g.fillStyle = '#727272';
  g.fillRect(0, 0, size, size);
  g.drawImage(src, sx, sy, sw, sh, 0, 0, size, size);
  const d = g.getImageData(0, 0, size, size).data;
  const n = size * size, f = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    f[i] = BYTE_TO_UNIT[d[4 * i]];
    f[n + i] = BYTE_TO_UNIT[d[4 * i + 1]];
    f[2 * n + i] = BYTE_TO_UNIT[d[4 * i + 2]];
  }
  return new ort.Tensor('float32', f, [1, 3, size, size]);
}

// Shrink the region to model input size while decoding (outside the model queue, so prep overlaps inference).
async function prepare(src, [sx, sy, sw, sh], size) {
  const W = src.width, H = src.height;
  const x0 = Math.max(0, Math.floor(sx)), y0 = Math.max(0, Math.floor(sy));
  const x1 = Math.min(W, Math.ceil(sx + sw)), y1 = Math.min(H, Math.ceil(sy + sh));
  const small = await createImageBitmap(src, x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0),
                                        { resizeWidth: size, resizeHeight: size, resizeQuality: 'high' });
  const t = tensor(small, [0, 0, size, size], size);
  small.close();
  return t;
}

const keep = (arr, v) => { arr.push(v); if (arr.length > 50) arr.shift(); };
const median = (arr) => { const l = [...arr].sort((a, b) => a - b); return l.length ? l[l.length >> 1] : null; };
const currentSpeedMs = () => (stats.run.length >= 3 ? median(stats.run) : (stats.benchMs ?? stats.probeMs));

async function probs(src, rect, prio) {
  const m = await session();
  const t0 = performance.now();
  const input = await prepare(src, rect, m.size);
  keep(stats.prep, performance.now() - t0);
  return enqueueRun(prio, m, input);
}

// Speed test: 12 runs on a blank input (no image preparation), median ms.
async function bench() {
  const m = await session();
  const times = [];
  for (let i = 0; i < 12; i++) {
    const t = await schedule(1, async () => {
      // Fresh input each run: the WASM proxy transfers the buffer.
      const x = new ort.Tensor('float32', new Float32Array(3 * m.size * m.size).fill(0.5), [1, 3, m.size, m.size]);
      const t0 = performance.now();
      const out = await m.session.run({ [m.input]: x });
      const ms = performance.now() - t0;
      out[m.output]?.dispose?.();
      x.dispose?.();
      return ms;
    });
    times.push(t);
  }
  const med = median(times);
  if (med != null) {
    stats.benchMs = med;
    stats.probeMs = med;
    stats.run.length = 0;
    stats.run.push(med);
  }
  return { ms: med, on: m.ep, model: m.model };
}

function b64Blob(b64) {
  const s = atob(b64), u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return new Blob([u]);
}

const decide = (p, rule) => ({ block: blocks(rule, p), p, m: stats.model ?? 'accurate' });

// An image file (URL or bytes): whole image, or overlapping square tiles for very tall/wide images.
async function image(msg) {
  let blob;
  if (msg.data) blob = b64Blob(msg.data);
  else {
    try {
      const r = await fetch(msg.url, { credentials: 'include' });
      if (!r.ok) return { block: false, unverified: true, reason: `image fetch ${r.status}` };
      blob = await r.blob();
    } catch (e) { return { block: false, unverified: true, reason: 'image fetch failed' }; }
  }
  let bmp;
  try { bmp = await createImageBitmap(blob); } catch (e) { return { block: false, unverified: true, reason: 'not an image we can read' }; }
  if (bmp.width < 40 && bmp.height < 40) { bmp.close(); return { block: false, reason: 'small' }; }
  const rule = ruleFor(msg.level);
  let worst = null;
  for (const t of tilesFor(bmp.width, bmp.height)) {
    const p = await probs(bmp, t, 2 + Math.min(msg.priority ?? 0, 5000) / 5000);
    if (!worst || (blocks(rule, p) && !blocks(rule, worst)) || slider(p) > slider(worst)) worst = p;
  }
  bmp.close();
  return decide(worst, rule);
}

// A video frame: checked directly with the on-device classifier at highest priority.
async function frame(msg) {
  const bmp = await createImageBitmap(b64Blob(msg.data));
  const p = await probs(bmp, [0, 0, bmp.width, bmp.height], 0);
  bmp.close();
  return decide(p, ruleFor(msg.level));
}

// The tab-capture backstop: checks only the explicit DOM candidates the page script couldn't read
// (canvas, cross-origin video, unverified CSS backgrounds).
async function sweep(msg) {
  const candidates = msg.candidates ?? [];
  if (!candidates.length) return { flagged: [], found: [] };
  const bmp = await createImageBitmap(b64Blob(msg.image));
  const k = bmp.width / msg.viewport[0];
  const rule = ruleFor(msg.level);
  const flagged = [];
  for (const [i, r] of candidates.entries()) {
    const [x, y, w, h] = [r[0] * k, r[1] * k, r[2] * k, r[3] * k];
    if (w < 24 || h < 24) continue;
    if (blocks(rule, await probs(bmp, [x, y, w, h], 3))) flagged.push(i);
  }
  bmp.close();
  return { flagged, found: [] };
}

const ops = {
  image, frame, sweep,
  async warm() {
    await session();
    return { ok: true, ep: stats.ep, model: stats.model, probeMs: stats.probeMs, speedMs: currentSpeedMs() };
  },
  async bench() { return { bench: await bench() }; },
  async stats() {
    let gpu = null;
    if (navigator.gpu) {
      const a = await navigator.gpu.requestAdapter().catch(() => null);
      gpu = a ? { vendor: a.info?.vendor ?? '', arch: a.info?.architecture ?? '', f16: a.features.has('shader-f16') } : 'no adapter';
    } else gpu = 'WebGPU not available in this browser';
    return {
      checks: stats.checks,
      msMedian: median(stats.last),
      prepMs: median(stats.prep),
      runMs: median(stats.run),
      probeMs: stats.probeMs,
      speedMs: currentSpeedMs(),
      batchAvg: stats.batch.length ? stats.batch.reduce((a, b) => a + b, 0) / stats.batch.length : 1,
      ep: stats.ep,
      model: stats.model,
      failed: stats.failed,
      problems,
      gpu,
      threads: ort.env.wasm.numThreads,
      webnn: !!navigator.ml,
    };
  },
};

// A crashed WebAssembly runtime can't recover: reload the engine page (callers retry; images stay hidden meanwhile).
let restarting = false;
function crashed(e) {
  const m = String(e?.message ?? e);
  if (restarting || !/memory access out of bounds|Aborted|unreachable|RuntimeError/.test(m)) return;
  restarting = true;
  record('error', [`runtime crashed, restarting the engine: ${m}`]);
  setTimeout(() => location.reload(), 50);
}

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target !== 'engine' || !ops[msg.op]) return false;
  if (restarting) { sendResponse({ error: 'engine restarting', offline: true }); return false; }
  const t0 = performance.now();
  ops[msg.op](msg).then(
    (r) => {
      const sp = currentSpeedMs();
      sendResponse({
        ...r,
        ...(stats.ep ? { ep: r?.ep ?? stats.ep } : {}),
        ...(stats.model ? { model: r?.model ?? stats.model } : {}),
        ...(stats.probeMs != null ? { probeMs: r?.probeMs ?? stats.probeMs } : {}),
        ...(sp != null ? { speedMs: r?.speedMs ?? sp } : {}),
        policy: `${msg.level}-builtin`,
        ms: performance.now() - t0,
        engine: 'builtin',
      });
    },
    (e) => { crashed(e); sendResponse({ error: String(e), offline: true }); },
  );
  return true;
});
