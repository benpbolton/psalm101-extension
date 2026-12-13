// Psalm101 post-install onboarding: warms the local model, reports device capability, and lets users pick a level.
const api = globalThis.browser ?? globalThis.chrome;
const { LEVELS, LEVEL_DETAIL } = globalThis.PsalmRules;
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

let timer = 0, done = false, lastLevel = null, lastBrief = null;

function showLevel(v) {
  const n = Math.max(0, Math.min(3, Number(v) || 0));
  $('level').value = n;
  $('levelName').textContent = LEVELS[n];
  $('levelDetail').textContent = LEVEL_DETAIL[n];
  $('fill').style.width = `${(n / 3) * 100}%`;
  const bars = 4 - n;
  [...$('strength').children].forEach((el, i) => el.classList.toggle('on', i < bars));
  for (const b of $('ticks').children) b.classList.toggle('on', Number(b.dataset.v) === n);
}

function updateVideoNote(b) {
  const on = b.video !== false;
  const speed = b.speedMs ?? b.probeMs;
  const slowForVideo = b.autoVideoOff || b.slow || (speed != null && speed > 120);
  if (on) {
    $('wVideoNote').textContent = slowForVideo
      ? 'On — video filtering checks several frames per second, so we recommend turning it off on slower processors to avoid stutter.'
      : 'Buffers and checks playing video frames (~5 frames/sec).';
  } else {
    $('wVideoNote').textContent = slowForVideo
      ? 'Off — recommended on slower processors because video filtering needs several checks per second and can stall playback. Images are still filtered; turn on anytime.'
      : 'Off — filtering images only; playing videos are not checked.';
  }
}

function syncControls(b) {
  lastBrief = b;
  const managed = b.managed ?? [];
  const levelOff = b.locked || managed.includes('level');
  $('level').disabled = levelOff;
  for (const btn of $('ticks').children) btn.disabled = levelOff;
  if (document.activeElement !== $('level')) {
    lastLevel = b.level;
    showLevel(b.level);
  }
  $('wVideo').checked = b.video !== false;
  $('wVideo').disabled = b.locked || managed.includes('video');
  updateVideoNote(b);
}

async function checkDevice() {
  if (done) return;
  const b = await send({ type: 'brief', tabId: null }).catch(() => null);
  if (!b || done) return;
  syncControls(b);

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

$('level').addEventListener('input', () => {
  const v = Number($('level').value);
  showLevel(v);
  if (v !== lastLevel) {
    lastLevel = v;
    send({ type: 'set', key: 'level', value: v }).catch(() => {});
  }
});
for (const b of $('ticks').children) {
  b.addEventListener('click', () => {
    $('level').value = b.dataset.v;
    $('level').dispatchEvent(new Event('input'));
  });
}
$('wVideo').addEventListener('change', async () => {
  const on = $('wVideo').checked;
  await send({ type: 'set', key: 'video', value: on }).catch(() => {});
  const b = await send({ type: 'brief', tabId: null }).catch(() => null);
  if (b) syncControls(b);
  else if (lastBrief) updateVideoNote({ ...lastBrief, video: on, autoVideoOff: false });
});

$('openSettings').addEventListener('click', () => {
  api.runtime.openOptionsPage();
});
$('startBrowsing').addEventListener('click', () => {
  window.close();
});

showLevel(0);
const onMsg = (msg) => { if (msg?.type === 'popupRefresh') checkDevice(); };
checkDevice();
api.runtime.onMessage.addListener(onMsg);
timer = setInterval(checkDevice, 1000);
