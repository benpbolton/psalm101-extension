// Psalm101 post-install onboarding: warms the local model and reports real device capability & limitations.
const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);
const send = (m) => api.runtime.sendMessage(m);

const BACKEND = {
  webgpu: 'GPU (WebGPU)',
  wasm: 'CPU (WASM)',
  'webnn-npu': 'Neural Engine',
  'webnn-gpu': 'GPU (WebNN)',
};
const MODEL = {
  accurate: 'SigLIP2-B/16',
  fast: 'TinyViT-5M (fast)',
};
const fmtMs = (v) => (v == null ? '—' : `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`);

let timer = 0, done = false;

async function checkDevice() {
  if (done) return;
  const b = await send({ type: 'brief', tabId: null }).catch(() => null);
  if (!b || done) return;

  const badge = $('statusBadge');
  const summary = $('wSummary');
  const warn = $('wWarn');

  if (b.mode === 'offline') {
    done = true;
    clearInterval(timer);
    api.runtime.onMessage.removeListener(onMsg);
    badge.className = 'pill warn';
    badge.textContent = 'Unavailable';
    $('wBackend').textContent = 'Offline';
    $('wModel').textContent = '—';
    $('wSpeed').textContent = '—';
    summary.textContent = 'Psalm101 could not start its local filtering engine in this browser.';
    warn.hidden = true;
    return;
  }

  if (!b.ready) {
    badge.className = 'pill';
    badge.textContent = 'Loading model…';
    $('wBackend').textContent = 'Starting…';
    return;
  }

  done = true;
  clearInterval(timer);
  api.runtime.onMessage.removeListener(onMsg);
  const s = await send({ type: 'status' }).catch(() => null);
  const speed = s?.speedMs ?? b.speedMs ?? b.probeMs;
  const backendLabel = BACKEND[b.backend] ?? b.backend ?? 'On device';
  const modelLabel = MODEL[b.model] ?? MODEL.accurate;

  $('wBackend').textContent = backendLabel;
  $('wModel').textContent = modelLabel;
  $('wSpeed').textContent = fmtMs(speed);
  if (s?.version) {
    const credit = b.model === 'fast' ? 'TinyViT-5M (MIT / Apache-2.0)' : 'SigLIP2-B/16 (Apache-2.0)';
    $('wAbout').textContent = `Psalm101 v${s.version} · On-device ${credit} · ONNX Runtime Web (MIT)`;
  }

  if (b.slow) {
    badge.className = 'pill warn';
    badge.textContent = 'Slow device';
    summary.textContent = `Psalm101 is running its lightweight ${modelLabel} model on ${backendLabel}.`;
    warn.hidden = false;
    warn.textContent = `Heads up: this browser does not have fast GPU acceleration available (${fmtMs(speed)} per image). Video filtering has been turned off automatically, and images may take a few seconds to appear. For smooth real-time filtering, a device with WebGPU acceleration is recommended.`;
  } else if (b.autoVideoOff) {
    badge.className = 'pill good';
    badge.textContent = 'Ready (images)';
    summary.textContent = `Running ${modelLabel} on ${backendLabel} (${fmtMs(speed)} per image). Video filtering was turned off automatically to keep browsing smooth — images are filtered, and you can toggle video filtering anytime.`;
    warn.hidden = true;
  } else if (b.model === 'fast') {
    badge.className = 'pill good';
    badge.textContent = 'Ready (fast model)';
    summary.textContent = `Your GPU doesn't expose FP16 shaders (or isn't available), so Psalm101 automatically switched to its lightweight ${modelLabel} model on ${backendLabel} (${fmtMs(speed)} per image). Both image and video filtering are ready.`;
    warn.hidden = true;
  } else {
    badge.className = 'pill good';
    badge.textContent = 'Ready';
    summary.textContent = `Fast hardware acceleration detected (${backendLabel}, ${fmtMs(speed)} per image). Both image and video filtering are enabled.`;
    warn.hidden = true;
  }
}

$('openSettings').addEventListener('click', () => {
  api.runtime.openOptionsPage();
});
$('startBrowsing').addEventListener('click', () => {
  window.close();
});

const onMsg = (msg) => { if (msg?.type === 'popupRefresh') checkDevice(); };
checkDevice();
api.runtime.onMessage.addListener(onMsg);
timer = setInterval(checkDevice, 1000);
