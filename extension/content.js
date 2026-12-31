// Psalm101 content script: images stay invisible (content.css) until the local on-device model approves them, so a
// filtered image never paints.  Playing videos are buffered (or sampled) and hidden while a frame is flagged.
// Anything the extension can't read directly (cross-origin video without CORS, canvas, unverified CSS backgrounds)
// is checked via the tab-capture backstop.
(() => {
  'use strict';
  if (window.__psalm101) return;
  window.__psalm101 = true;
  const api = globalThis.browser ?? globalThis.chrome;
  const R = globalThis.PsalmRules;       // rules.js (loaded before this script)
  const scores = new WeakMap();          // element -> {p, m}: its check's probabilities (re-decided on a new level)
  // Every image URL already decided on this page.  Pages re-insert, clone and re-render the same images all the time
  // (carousels, lazy loaders); a known URL is decided on the spot, before the browser paints, so it never blinks.
  const known = new Map();               // absolute URL -> {block, p, m, unverified}
  let level = null;                      // the current level, once the background has announced one
  let videoEnabled = true;               // can be toggled off for slower devices
  const videoAudio = new WeakMap();      // video -> {delay, gain} (reused cleanly across toggles / fullscreen)
  const knownBlock = (v) => (v.unverified ? true : v.p && level != null ? R.decide(v.p, v.m, level) : !!v.block);
  function learn(url, res) {
    if (!url || url.startsWith('blob:') || res.offline || res.timeout) return;
    known.set(url, { block: !!res.block, p: res.p, m: res.m, unverified: !!res.unverified });
    if (known.size > 3000) known.delete(known.keys().next().value);
  }
  // Already decided: apply the known verdict now.  Returns false if the URL isn't known.
  function fromMemory(img, src) {
    const v = known.get(src);
    if (!v) return false;
    if (v.p) scores.set(img, { p: v.p, m: v.m });
    decide(img, src, knownBlock(v), v.unverified);
    return true;
  }
  // Diagnostics for the popup's "Copy page diagnostics": what happened to images on this page, most recent last.
  const t0 = performance.now(), diag = [];
  // Holding the old picture relies on content: url() replacing what an <img> paints (Chromium, Safari); elsewhere a
  // changing image is hidden until checked.
  const CAN_HOLD = !/Firefox\//.test(navigator.userAgent);
  function note(event, url, detail) {
    diag.push([Math.round(performance.now() - t0), event, String(url ?? '').slice(0, 160), detail ?? '']);
    if (diag.length > 400) diag.shift();
  }

  // Ahead-of-time checks: lazy loaders park the real address in attributes and swap it in later; checking those
  // early means the image is already known when it appears (no wait, no blink).
  const LAZY = ['data-src', 'data-lazy-src', 'data-original', 'data-old-hires', 'data-a-hires', 'data-hires', 'data-srcset', 'data-lazy-srcset'];
  const prechecked = new Set();
  function precheck(img) {
    if (prechecked.size > 400) return;
    const urls = [];
    for (const a of LAZY) {
      const v = img.getAttribute(a);
      if (v) for (const part of v.split(',')) urls.push(part.trim().split(/\s+/)[0]);
    }
    const dyn = img.getAttribute('data-a-dynamic-image');                 // {"url": [w, h], ...}
    if (dyn) { try { urls.push(...Object.keys(JSON.parse(dyn))); } catch (e) { /* not JSON */ } }
    for (const u of urls) {
      let abs;
      try { abs = new URL(u, document.baseURI).href; } catch (e) { continue; }
      if (!/^https?:/.test(abs) || known.has(abs) || prechecked.has(abs)) continue;
      prechecked.add(abs);
      send({ type: 'classify', url: abs, priority: 8000 }).then((res) => {
        if (res && !res.offline) { learn(abs, res); note('prechecked', abs, res.block ? 'flagged' : 'ok'); }
      });
    }
  }

  // The URLs a srcset could pick (resolved).
  const candidates = (img) => (img.srcset || '').split(',').map((c) => c.trim().split(/\s+/)[0]).filter(Boolean)
    .map((u) => { try { return new URL(u, document.baseURI).href; } catch (e) { return ''; } });
  const ATTR = 'data-psalm';            // images: "ok" | "blocked" | absent = hidden while being checked
  const VATTR = 'data-psalm-video';     // videos: "ok" | "blocked" | "overlay" | absent = hidden until first check
  const FRAME_GAP_MS = 100;             // at most ~10 frame checks per second per video
  const FRAME_SIZE = 256;
  const CLEAN_TO_SHOW = 2;              // a hidden video needs this many clean frames in a row to come back

  const send = async (msg) => {
    try { return await api.runtime.sendMessage(msg); } catch (e) { return null; }
  };

  // ---------- images ----------
  const inflight = new WeakMap();        // img -> source being checked
  const seenImg = new WeakSet();
  let blockedCount = 0;

  // After a src/srcset change, currentSrc keeps the *old* URL until the new request starts; that stale value must
  // never be judged in place of the new one.
  const stale = new WeakMap();
  const chosenLater = (img) => !!img.srcset || img.parentElement?.tagName === 'PICTURE';
  function srcOf(img) {
    if (!chosenLater(img)) return img.src || '';      // the src attribute is always current
    const s = img.currentSrc || '';
    return s && s === stale.get(img) ? '' : s;        // wait for the browser to pick the new source (load event)
  }

  function priority(el) {   // distance from the viewport (checked first when on screen)
    const r = el.getBoundingClientRect();
    if (r.bottom >= 0 && r.top <= innerHeight) return 0;
    return Math.min(Math.abs(r.top - innerHeight), Math.abs(r.bottom));
  }

  function decide(img, src, block, unverified = false) {
    const was = img.getAttribute(ATTR);
    img.dataset.psalmSrc = src;
    if (unverified) img.setAttribute('data-psalm-unverified', '');   // couldn't be checked: kept hidden
    else img.removeAttribute('data-psalm-unverified');
    if (!block && was !== 'ok' && was !== 'hold') {                 // it was hidden: fade in
      img.setAttribute('data-psalm-reveal', '');
      setTimeout(() => img.removeAttribute('data-psalm-reveal'), 150);
    }
    img.setAttribute(ATTR, block ? 'blocked' : 'ok');
    img.style.removeProperty('--psalm-hold');
    note(block ? 'hidden' : 'shown', src, was ?? 'new');
    if (block && was !== 'blocked') { blockedCount++; report(); }
    if (!block && was === 'blocked') { blockedCount--; report(); }
  }

  async function readBlob(url) {
    const b = await (await fetch(url)).blob();
    const buf = new Uint8Array(await b.arrayBuffer());
    let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return btoa(s);
  }

  // Can the page's own pixels be read?  Same-origin, data:/blob:, and CORS (crossorigin) images: yes.
  function pixelsReadable(img, src) {
    if (src.startsWith('data:') || src.startsWith('blob:')) return true;
    if (img.crossOrigin === 'anonymous' || img.crossOrigin === 'use-credentials') return true;
    try { return new URL(src, location.href).origin === location.origin; } catch (e) { return false; }
  }

  // Resolves when the image has loaded (true) or failed (false).
  function loaded(img) {
    return new Promise((resolve) => {
      if (img.complete) { resolve(img.naturalWidth > 0); return; }
      const done = (ok) => { img.removeEventListener('load', onLoad); img.removeEventListener('error', onError); resolve(ok); };
      const onLoad = () => done(true), onError = () => done(false);
      img.addEventListener('load', onLoad);
      img.addEventListener('error', onError);
    });
  }

  // A JPEG of exactly what the page decoded, or null if the browser won't let us read it (cross-origin, no CORS).
  function readPixels(img) {
    const w = img.naturalWidth, h = img.naturalHeight;
    if (!w || !h) return null;
    const s = Math.min(1, 1024 / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * s));
    c.height = Math.max(1, Math.round(h * s));
    try {
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      return c.toDataURL('image/jpeg', 0.9).split(',')[1];
    } catch (e) { return null; }
  }

  // A cross-origin <img> can display an SVG while its canvas pixels remain unreadable, even when the server
  // permits CORS. Retry as a detached CORS image so the browser can rasterize it before the normal image check.
  // No verdict is bypassed: failed CORS/decoding stays unverified, and these pixels still go to the classifier.
  function readCorsPixels(src, referrerPolicy) {
    if (!/^https?:/.test(src)) return Promise.resolve(null);
    return new Promise((resolve) => {
      const copy = new Image();
      copy.crossOrigin = 'anonymous';
      if (referrerPolicy) copy.referrerPolicy = referrerPolicy;
      const finish = (data) => {
        clearTimeout(timer);
        copy.onload = copy.onerror = null;
        copy.removeAttribute('src');
        resolve(data);
      };
      const timer = setTimeout(() => finish(null), 8000);
      copy.onload = () => finish(readPixels(copy));
      copy.onerror = () => finish(null);
      copy.src = src;
    });
  }

  // Decide one image.  Preferred: judge the pixels the page already has (no second download, which proxies and
  // CDNs may refuse or answer with something else).  Otherwise download it again in the extension.  If neither
  // works, the image stays hidden: an image that can't be checked isn't shown.
  async function check(img, attempt = 0) {
    const src = srcOf(img);
    if (!src) return;                                                        // nothing to show yet
    if (img.getAttribute(ATTR) && img.dataset.psalmSrc === src) return;      // already decided for this source
    if (inflight.get(img) === src) return;
    if (fromMemory(img, src)) { note('known', src); return; }               // seen on this page before
    note('checking', src);
    inflight.set(img, src);
    const current = () => inflight.get(img) === src && srcOf(img) === src;
    const pri = priority(img);
    let res = null, triedPixels = false;
    if (pixelsReadable(img, src)) {
      const ok = await loaded(img);
      if (!current()) return;
      if (!ok) { inflight.delete(img); decide(img, src, false); return; }   // broken image: nothing to show
      if (img.naturalWidth < 40 && img.naturalHeight < 40) { inflight.delete(img); decide(img, src, false); return; }
      const data = readPixels(img);
      triedPixels = true;
      if (data) res = await send({ type: 'classify', data, key: src, priority: pri });
    }
    if (!res || res.unverified) {
      if (src.startsWith('blob:')) {
        try { res = await send({ type: 'classify', data: await readBlob(src), key: src, priority: 0 }); } catch (e) { res = null; }
      } else if (!src.startsWith('data:')) {
        res = await send({ type: 'classify', url: src, priority: pri });
      }
    }
    if (res && res.unverified && !triedPixels) {          // the download failed: maybe the pixels are readable after all
      const ok = await loaded(img);
      if (!current()) { if (inflight.get(img) === src) { inflight.delete(img); check(img); } return; }
      if (!ok || (img.naturalWidth < 40 && img.naturalHeight < 40)) { inflight.delete(img); decide(img, src, false); return; }
      let data = readPixels(img);
      if (!data && current()) data = await readCorsPixels(src, img.referrerPolicy);
      if (data && current()) res = await send({ type: 'classify', data, key: src, priority: pri });
    }
    if (!current()) { if (inflight.get(img) === src) { inflight.delete(img); check(img); } return; }
    inflight.delete(img);
    if (!res || res.offline) {                             // the app isn't answering: stay hidden, try again
      setTimeout(() => check(img, attempt + 1), Math.min(30000, 2000 * 2 ** attempt));
      return;
    }
    if (res.p) scores.set(img, { p: res.p, m: res.m });
    learn(src, res);
    decide(img, src, !!res.block || !!res.unverified, !!res.unverified);
  }

  function watchImage(img) {
    if (!seenImg.has(img)) {
      seenImg.add(img);
      precheck(img);
      img.addEventListener('load', () => { stale.delete(img); check(img); });   // source known / changed (srcset, lazy)
    }
    check(img);
  }

  // ---------- video ----------
  const videos = new Map();              // video -> state
  let grabCanvas = document.createElement('canvas');
  let grabCtx = grabCanvas.getContext('2d', { willReadFrequently: false });

  function grab(v) {
    const w = v.videoWidth, h = v.videoHeight;
    if (!w || !h || v.readyState < 2) return null;
    const s = FRAME_SIZE / Math.max(w, h);
    grabCanvas.width = Math.max(1, Math.round(w * s));
    grabCanvas.height = Math.max(1, Math.round(h * s));
    grabCtx.drawImage(v, 0, 0, grabCanvas.width, grabCanvas.height);
    try {
      return grabCanvas.toDataURL('image/jpeg', 0.85).split(',')[1];   // throws on cross-origin (tainted) video
    } catch (e) {
      // A tainted canvas stays permanently tainted; replace it so same-origin videos on the same page still work.
      grabCanvas = document.createElement('canvas');
      grabCtx = grabCanvas.getContext('2d', { willReadFrequently: false });
      throw e;
    }
  }

  // ---------- buffered video: nothing is shown before it has been checked ----------
  // The page's <video> keeps playing underneath an opaque canvas.  Every frame it presents is copied into a short
  // pre-buffer and shown `buffer` ms late.  Frames are checked at a steady pace (~5/s, plus immediately after seeks
  // and quickly on confirmation) so the GPU isn't pegged on long videos.  A single borderline flag triggers a prompt
  // second check (holding the frame back meanwhile) so isolated false-positive blips don't black out playback, while
  // high-confidence nudity/explicit blocks immediately.  Blocked video shows a subtle lower-left closed-eye shield
  // and softly muffles audio (or mutes completely on high-confidence explicit).
  const BUFFER_MS = 400, CHECK_INTERVAL_MS = 200, CONFIRM_GAP_MS = 100, HOLD_MS = 1000, MAX_WAIT_MS = 800, MAX_SIDE = 1600;
  const MUFFLE_GAIN = 0.25, MUFFLE_HZ = 1600;
  const isHardExplicit = (p) => Array.isArray(p) && p[3] >= 0.50;
  const isInstantBlock = (p) => Array.isArray(p) && (p[3] >= 0.50 || p[2] + p[3] >= 0.60);
  let audioCtx = null;
  let audioPausedByUs = false;
  let small = document.createElement('canvas');

  function syncAudioContext() {
    if (!audioCtx || audioCtx.state === 'closed') return;
    let hasPlaying = false, hasPaused = false;
    for (const [v, st] of videos) {
      const b = st.mode === 'buffered' ? st.buffer : null;
      if (b && !b.dead && b.gain) {
        if (b.pausedAt != null && (v.paused || b.isAtEnd())) hasPaused = true;
        else hasPlaying = true;
      } else if (v.isConnected && videoAudio.has(v) && !v.paused && !v.ended) {
        hasPlaying = true;
      }
    }
    if (hasPaused && !hasPlaying) {
      if (audioCtx.state === 'running') {
        audioPausedByUs = true;
        audioCtx.suspend().catch(() => {});
      }
    } else if (audioPausedByUs || (hasPlaying && audioCtx.state === 'suspended')) {
      audioPausedByUs = false;
      for (const [, st] of videos) {
        const b = st.mode === 'buffered' ? st.buffer : null;
        if (b && !b.dead && b.gain && b.pausedAt != null) b.silenceGain(true);
      }
      if (audioCtx.state !== 'running') {
        audioCtx.resume().then(() => {
          if (audioCtx && audioCtx.state === 'running') syncAudioContext();
        }).catch(() => {});
      }
    }
  }

  function audioRunning(fromGesture = false) {
    try {
      if (!audioCtx) {
        if (!fromGesture && navigator.userActivation && !navigator.userActivation.hasBeenActive) return false;
        audioCtx = new AudioContext();
      }
      if (audioPausedByUs) return true;   // already unlocked; suspended intentionally while all videos are paused
      if (audioCtx.state !== 'running' && (fromGesture || !navigator.userActivation || navigator.userActivation.hasBeenActive)) {
        audioCtx.resume().then(() => upgradeVideos()).catch(() => {});
      }
      return audioCtx.state === 'running';
    } catch (e) { return false; }
  }
  // Sound can only be delayed once the browser lets audio start (after a click or key press on the page).
  for (const ev of ['pointerdown', 'keydown']) addEventListener(ev, () => { audioRunning(true); upgradeVideos(); }, true);

  const hasAudio = (v) => v.srcObject instanceof MediaStream ? v.srcObject.getAudioTracks().length > 0
    : (v.mozHasAudio ?? (v.webkitAudioDecodedByteCount === undefined || v.webkitAudioDecodedByteCount > 0 || v.readyState < 3));

  class Buffered {
    constructor(v) {
      this.v = v;
      this.frames = [];          // {bmp, wall, verdict: undefined | 'ok' | 'tentative' | 'block', p, m, pending, pruned, closed}
      this.checks = [];          // recent {wall, p, m, rawBlock} retained so level changes re-decide active video cleanly
      this.blackouts = [];       // [fromWall, toWall, hardMute]
      this.confirming = false;   // true while a single borderline flag awaits its confirming check
      this.busy = false;
      this.gen = 0;              // bumped on every seek
      this.buffer = BUFFER_MS;   // adapts smoothly up to 1.4 s on slower devices
      this.lastCheck = 0;        // 0 = check immediately (startup / post-seek)
      this.paceTimer = 0;
      this.samples = [];         // recent check times (ms)
      this.checksDone = 0;
      this.dark = null;          // what the canvas shows: true = black, false = a frame, null = nothing yet
      this.darkBadge = false;    // whether the current black canvas has the closed-eye shield drawn
      this.audioMode = null;     // 'on' | 'muffle' | 'off' | null
      this.counted = false;      // whether this video currently contributes +1 to blockedCount
      this.shownFrame = null;    // frame currently drawn on the canvas (kept alive across resizes until replaced)
      this.lastBox = null;       // cached layout/style values to avoid per-rAF DOM writes
      this.objectFit = 'contain';
      this.dead = false;
      this.mutedByUs = false;
      this.savedVol = null;
      this.pausedAt = null;      // wall time when playback froze on user pause (null while playing)
      this.awaitPausedFrame = false; // true after a paused seek until the new frame is checked and drawn
      this.frozenFrame = null;   // frame hidden while paused (so relaxing strictness can reveal it)
      const wasOk = v.getAttribute(VATTR) === 'ok' && v.videoWidth > 0 && v.videoHeight > 0 && v.readyState >= 2;
      this.canvas = document.createElement('canvas');
      this.canvas.setAttribute('data-psalm-buffer', '');
      Object.assign(this.canvas.style, { position: 'absolute', pointerEvents: 'none', background: '#000',
                                          margin: '0', padding: '0', border: '0', boxSizing: 'border-box' });
      this.g = this.canvas.getContext('2d');
      this.place();
      // If upgrading an already-approved video from sampling mode, hold its current approved frame while
      // the pre-buffer fills instead of flashing black for 400 ms.
      let held = false;
      if (wasOk && this.canvas.width >= 2 && this.canvas.height >= 2) {
        try {
          const [dx, dy, dw, dh] = this.fitSize(v.videoWidth, v.videoHeight);
          this.black(false);
          this.g.drawImage(v, dx, dy, dw, dh);
          held = true;
        } catch (e) { /* SecurityError: fall through to black */ }
      }
      if (held) {
        this.dark = false;
        this.audioMode = 'on';
        v.dataset.psalmReason = 'ok';
        v.dataset.psalmSound = 'on';
      } else {
        this.black(false);
      }
      if (v.paused && !v.ended) {
        this.pausedAt = performance.now();
        this.awaitPausedFrame = !held;
        v.dataset.psalmPaused = '1';
      }
      const st = videos.get(v);
      if (st) st.buffer = this;   // visible to syncAudioContext() before routeAudio() runs
      this.routeAudio();
      v.dataset.psalmBuffer = String(this.buffer);
      v.setAttribute(VATTR, 'buffered');   // the video shows again, but only under the canvas
      this.onFrame = this.onFrame.bind(this);
      this.tick = this.tick.bind(this);
      v.requestVideoFrameCallback(this.onFrame);
      requestAnimationFrame(this.tick);
      this.onSeek = () => this.reset();
      this.onPause = () => this.pauseNow();
      this.onPlay = () => { if (this.v.readyState >= 3) this.resumeNow(); else syncAudioContext(); };
      this.onPlaying = () => this.resumeNow();
      this.onVolume = () => { if (!this.v.muted && !this.gain && audioRunning()) this.routeAudio(); };
      v.addEventListener('seeking', this.onSeek);
      v.addEventListener('emptied', this.onSeek);
      v.addEventListener('pause', this.onPause);
      v.addEventListener('play', this.onPlay);
      v.addEventListener('playing', this.onPlaying);
      v.addEventListener('volumechange', this.onVolume);
    }

    isAtEnd() {
      return this.v.ended || (Number.isFinite(this.v.duration) && this.v.duration > 0 && this.v.currentTime >= this.v.duration - 0.05);
    }

    silenceGain(immediate = false) {
      if (this.gain && audioCtx) {
        const now = audioCtx.currentTime;
        this.gain.gain.cancelScheduledValues(now);
        if (immediate) this.gain.gain.setValueAtTime(0, now);
        else this.gain.gain.setTargetAtTime(0, now, 0.004);
      }
    }

    flushDelay() {
      if (!this.delay || !this.filter || !audioCtx) return;
      const node = videoAudio.get(this.v);
      if (!node || !node.src) return;
      try {
        const fresh = audioCtx.createDelay(2);
        fresh.delayTime.value = this.buffer / 1000;
        node.src.disconnect(node.delay);
        node.delay.disconnect();
        node.src.connect(fresh).connect(node.filter);
        node.delay = this.delay = fresh;
      } catch (e) { /* keep existing delay node */ }
    }

    pauseNow() {
      if (this.dead || this.isAtEnd() || this.pausedAt != null) return;
      this.pausedAt = performance.now();
      this.awaitPausedFrame = this.dark === null || (this.dark === true && this.v.dataset.psalmReason !== 'blocked');
      this.v.dataset.psalmPaused = '1';
      this.silenceGain();
      syncAudioContext();
    }

    resumeNow() {
      if (this.dead || this.pausedAt == null || this.v.paused) return;
      const now = performance.now();
      const pauseDur = Math.max(0, now - this.pausedAt);
      this.pausedAt = null;
      this.awaitPausedFrame = false;
      this.frozenFrame = null;
      delete this.v.dataset.psalmPaused;
      if (pauseDur > 0) {
        for (const f of this.frames) f.wall += pauseDur;
        for (const c of this.checks) c.wall += pauseDur;
        for (const b of this.blackouts) { b[0] += pauseDur; b[1] += pauseDur; }
      }
      syncAudioContext();
      this.applyAudio(this.audioMode || 'on');
    }

    closeFrame(f) {
      if (f && !f.closed) { f.closed = true; f.bmp.close(); }
    }

    setShown(f) {
      const prev = this.shownFrame;
      this.shownFrame = f;
      if (prev && prev !== f && prev.pruned && !prev.pending) this.closeFrame(prev);
    }

    setCounted(on) {
      if (on === this.counted) return;
      this.counted = on;
      blockedCount = Math.max(0, blockedCount + (on ? 1 : -1));
      report();
    }

    showBlack(reason, countAsBlocked, audioMode = 'off') {
      const wantBadge = reason === 'blocked';
      this.v.dataset.psalmReason = reason;
      if (this.dark !== true || this.darkBadge !== wantBadge) {
        this.setShown(null);
        this.black(wantBadge);
      }
      this.sound(audioMode);
      this.setCounted(countAsBlocked);
      this.dark = true;
    }

    restoreFallbackAudio() {
      if (this.mutedByUs) { this.v.muted = false; this.mutedByUs = false; }
      if (this.savedVol != null) { this.v.volume = this.savedVol; this.savedVol = null; }
    }

    routeAudio() {
      if (this.gain) return;
      this.gain = null;
      this.filter = null;
      this.delay = null;
      if (!hasAudio(this.v) || !audioCtx || (audioCtx.state !== 'running' && !audioPausedByUs)) return;
      try {
        this.restoreFallbackAudio();
        let node = videoAudio.get(this.v);
        if (!node) {
          const src = this.v.srcObject instanceof MediaStream ? audioCtx.createMediaStreamSource(this.v.srcObject)
                                                               : audioCtx.createMediaElementSource(this.v);
          const delay = audioCtx.createDelay(2);
          const filter = audioCtx.createBiquadFilter();
          filter.type = 'lowpass';
          filter.frequency.value = 20000;
          filter.Q.value = 0.7;
          const gain = audioCtx.createGain();
          src.connect(delay).connect(filter).connect(gain).connect(audioCtx.destination);
          node = { src, delay, filter, gain };
          videoAudio.set(this.v, node);
        }
        node.delay.delayTime.setTargetAtTime(this.buffer / 1000, audioCtx.currentTime, 0.01);
        this.delay = node.delay;
        this.filter = node.filter;
        this.gain = node.gain;
        if (this.v.srcObject instanceof MediaStream) this.v.muted = true;   // the graph plays it instead
        if (this.pausedAt != null) this.silenceGain();
        else if (this.audioMode) this.applyAudio(this.audioMode);
        syncAudioContext();
      } catch (e) { this.gain = null; this.filter = null; this.delay = null; }    // the page already routes its audio: fall back to volume/muting
    }

    applyAudio(mode) {
      this.v.dataset.psalmSound = mode;
      if (this.pausedAt != null) {
        this.silenceGain();
        return;
      }
      if (this.gain && this.filter && audioCtx) {
        const now = audioCtx.currentTime;
        this.gain.gain.cancelScheduledValues(now);
        this.filter.frequency.cancelScheduledValues(now);
        if (mode === 'on') {
          this.gain.gain.setTargetAtTime(1, now, 0.025);
          this.filter.frequency.setTargetAtTime(20000, now, 0.025);
        } else if (mode === 'muffle') {
          this.gain.gain.setTargetAtTime(MUFFLE_GAIN, now, 0.04);
          this.filter.frequency.setTargetAtTime(MUFFLE_HZ, now, 0.04);
        } else {
          this.gain.gain.setTargetAtTime(0, now, 0.015);
          this.filter.frequency.setTargetAtTime(800, now, 0.02);
        }
        return;
      }
      if (mode === 'on') {
        this.restoreFallbackAudio();
      } else if (mode === 'muffle') {
        if (this.mutedByUs) { this.v.muted = false; this.mutedByUs = false; }
        if (!this.v.muted && this.savedVol == null) {
          this.savedVol = this.v.volume;
          this.v.volume = Math.max(0, Math.min(1, this.savedVol * MUFFLE_GAIN));
        }
      } else {
        if (this.savedVol != null) { this.v.volume = this.savedVol; this.savedVol = null; }
        if (!this.v.muted) { this.v.muted = true; this.mutedByUs = true; }
      }
    }

    sound(mode) {
      const m = mode === true ? 'on' : mode === false ? 'off' : mode;
      if (m === this.audioMode) return;
      this.audioMode = m;
      this.applyAudio(m);
    }

    place() {
      const v = this.v, c = this.canvas;
      if (c.parentNode !== v.parentNode || c.previousSibling !== v) v.after(c);
      const cs = getComputedStyle(v);
      this.objectFit = cs.objectFit || 'contain';
      const left = v.offsetLeft, top = v.offsetTop, ow = v.offsetWidth, oh = v.offsetHeight;
      const z = cs.zIndex, disp = cs.display === 'none' || cs.visibility === 'hidden' ? 'none' : 'block';
      const b = this.lastBox;
      if (!b || b[0] !== left || b[1] !== top || b[2] !== ow || b[3] !== oh || b[4] !== z || b[5] !== disp) {
        c.style.left = left + 'px';
        c.style.top = top + 'px';
        c.style.width = ow + 'px';
        c.style.height = oh + 'px';
        c.style.zIndex = z;
        c.style.display = disp;
        this.lastBox = [left, top, ow, oh, z, disp];
      }
      const dpr = Math.min(devicePixelRatio || 1, 1.5), s = Math.min(1, MAX_SIDE / Math.max(1, ow * dpr));
      const w = Math.max(1, Math.round(ow * dpr * s)), h = Math.max(1, Math.round(oh * dpr * s));
      if (c.width !== w || c.height !== h) {
        c.width = w;
        c.height = h;
        // Re-render current state immediately so player/window resizes never flash black or lose the shield badge.
        if (this.dark === false && this.shownFrame && !this.shownFrame.closed) {
          const [dx, dy, dw, dh] = this.fitSize(this.shownFrame.bmp.width, this.shownFrame.bmp.height);
          this.black(false);
          this.g.drawImage(this.shownFrame.bmp, dx, dy, dw, dh);
        } else if (this.dark === true) {
          this.black(this.v.dataset.psalmReason === 'blocked');
        }
      }
    }

    // Small, low-contrast Psalm101 closed-eye shield in the lower-left corner of blocked video frames.
    drawShield() {
      const c = this.canvas, ow = this.v.offsetWidth, oh = this.v.offsetHeight;
      if (!ow || !oh) return;
      const dprScale = c.width / ow;
      const cssSize = Math.max(18, Math.min(26, Math.round(Math.min(ow, oh) * 0.08)));
      const px = cssSize * dprScale;
      const pad = Math.round(14 * dprScale);
      if (c.width < px + pad * 2 || c.height < px + pad * 2) return;
      const g = this.g;
      g.save();
      g.translate(pad, c.height - pad - px);
      g.scale(px / 24, px / 24);
      // Left half of shield (lighter slate-ice, matching the Psalm101 icon)
      g.beginPath();
      g.moveTo(12, 2.2);
      g.lineTo(4.0, 5.4);
      g.lineTo(4.0, 11.4);
      g.bezierCurveTo(4.0, 16.5, 7.3, 20.1, 12, 21.8);
      g.closePath();
      g.fillStyle = 'rgba(226, 234, 242, 0.54)';
      g.fill();
      // Right half of shield (slightly cooler shade)
      g.beginPath();
      g.moveTo(12, 2.2);
      g.lineTo(20.0, 5.4);
      g.lineTo(20.0, 11.4);
      g.bezierCurveTo(20.0, 16.5, 16.7, 20.1, 12, 21.8);
      g.closePath();
      g.fillStyle = 'rgba(192, 208, 224, 0.48)';
      g.fill();
      // Closed eyelid arc and three downward eyelashes
      g.strokeStyle = 'rgba(14, 22, 32, 0.92)';
      g.lineWidth = 1.9;
      g.lineCap = 'round';
      g.beginPath();
      g.moveTo(7.0, 10.7);
      g.quadraticCurveTo(12, 15.2, 17.0, 10.7);
      g.moveTo(12.0, 13.0); g.lineTo(12.0, 15.8);
      g.moveTo(9.1, 12.4);  g.lineTo(7.8, 14.8);
      g.moveTo(14.9, 12.4); g.lineTo(16.2, 14.8);
      g.stroke();
      g.restore();
    }

    black(withBadge = false) {
      this.g.fillStyle = '#000';
      this.g.fillRect(0, 0, this.canvas.width, this.canvas.height);
      this.darkBadge = !!withBadge;
      if (withBadge) this.drawShield();
    }

    // Where a picture of size (sw, sh) sits in the current canvas (object-fit contain / cover / fill).
    fitSize(sw, sh) {
      const cw = this.canvas.width, ch = this.canvas.height;
      if (!sw || !sh || !cw || !ch) return [0, 0, cw, ch];
      if (this.objectFit === 'fill') return [0, 0, cw, ch];
      const s = this.objectFit === 'cover' ? Math.max(cw / sw, ch / sh) : Math.min(cw / sw, ch / sh);
      const dw = Math.round(sw * s), dh = Math.round(sh * s);
      return [Math.round((cw - dw) / 2), Math.round((ch - dh) / 2), dw, dh];
    }

    evalBlock(c, lvl) {
      if (c.p && lvl != null) return R.decide(c.p, c.m, lvl);
      return !!c.rawBlock;
    }

    // Recompute all buffered verdicts and blackout windows from stored probabilities using 2-frame confirmation
    // (or instant block on high-confidence nudity/explicit).  Also runs whenever the user moves the level slider.
    rebuildVerdicts(lvl = level) {
      const byWall = new Map();
      const blackouts = [];
      let pending = null;    // single unconfirmed flagged check awaiting a confirming follow-up
      let inStreak = false;  // true once a block streak has been confirmed
      let lastOkWall = null;
      for (const c of this.checks) {
        const flagged = this.evalBlock(c, lvl);
        if (!flagged) {
          if (pending) { byWall.set(pending.wall, 'ok'); pending = null; }
          inStreak = false;
          byWall.set(c.wall, 'ok');
          lastOkWall = c.wall;
        } else if (isInstantBlock(c.p)) {
          if (pending) { byWall.set(pending.wall, 'block'); pending = null; }
          inStreak = true;
          byWall.set(c.wall, 'block');
          blackouts.push([lastOkWall ?? (c.wall - this.buffer), c.wall + HOLD_MS, isHardExplicit(c.p)]);
        } else if (inStreak) {
          byWall.set(c.wall, 'block');
          blackouts.push([lastOkWall ?? (c.wall - this.buffer), c.wall + HOLD_MS, isHardExplicit(c.p)]);
        } else if (pending) {
          byWall.set(pending.wall, 'block');
          byWall.set(c.wall, 'block');
          const hard = isHardExplicit(pending.p) || isHardExplicit(c.p);
          blackouts.push([lastOkWall ?? (pending.wall - this.buffer), c.wall + HOLD_MS, hard]);
          pending = null;
          inStreak = true;
        } else {
          byWall.set(c.wall, 'tentative');
          pending = c;
        }
      }
      this.blackouts = blackouts;
      this.confirming = !!pending;
      for (const f of this.frames) {
        if (byWall.has(f.wall)) f.verdict = byWall.get(f.wall);
      }
    }

    redecide(newLevel) {
      if (this.dead) return;
      this.rebuildVerdicts(newLevel);
    }

    onFrame(now) {
      if (this.dead) return;
      const v = this.v;
      if (v.videoWidth && v.videoHeight && this.canvas.width >= 2 && this.canvas.height >= 2) {
        const [, , dw, dh] = this.fitSize(v.videoWidth, v.videoHeight);
        if (dw >= 2 && dh >= 2) {
          const gen = this.gen;
          createImageBitmap(v, { resizeWidth: dw, resizeHeight: dh, resizeQuality: 'medium' })
            .then((bmp) => {
              if (this.dead || gen !== this.gen) { bmp.close(); return; }
              const wall = this.pausedAt != null && !this.awaitPausedFrame ? Math.min(now, this.pausedAt) : now;
              const f = { bmp, wall, verdict: undefined, p: null, m: 'accurate', pending: false, pruned: false, closed: false };
              let i = this.frames.length;
              while (i > 0 && this.frames[i - 1].wall > wall) i--;
              this.frames.splice(i, 0, f);
              this.checkNewest();
            })
            .catch((e) => {
              if (e?.name === 'SecurityError') this.fallbackToOverlay();
            });
        }
      }
      v.requestVideoFrameCallback(this.onFrame);
    }

    // Check the newest unchecked frame at a steady pace (~5/s; faster while confirming a tentative flag, immediately
    // on start/seek) so long videos don't peg the GPU while still checking the last frame before pauses/stalls.
    async checkNewest() {
      if (this.dead || this.busy) return;
      const f = this.frames[this.frames.length - 1];
      if (!f || f.verdict !== undefined) return;
      const gap = this.confirming ? CONFIRM_GAP_MS : CHECK_INTERVAL_MS;
      const wait = this.lastCheck ? gap - (performance.now() - this.lastCheck) : 0;
      if (wait > 5) {
        if (!this.paceTimer) {
          this.paceTimer = setTimeout(() => { this.paceTimer = 0; this.checkNewest(); }, wait);
        }
        return;
      }
      clearTimeout(this.paceTimer);
      this.paceTimer = 0;
      this.busy = true;
      this.lastCheck = performance.now();
      f.pending = true;
      const gen = this.gen;
      let data;
      try {
        const s = FRAME_SIZE / Math.max(f.bmp.width, f.bmp.height);
        small.width = Math.max(1, Math.round(f.bmp.width * s));
        small.height = Math.max(1, Math.round(f.bmp.height * s));
        small.getContext('2d').drawImage(f.bmp, 0, 0, small.width, small.height);
        data = small.toDataURL('image/jpeg', 0.85).split(',')[1];
      } catch (e) {
        small = document.createElement('canvas');
        f.pending = false;
        if (f.pruned && f !== this.shownFrame) this.closeFrame(f);
        this.busy = false;
        if (e?.name === 'SecurityError') this.fallbackToOverlay();
        return;
      }
      const t0 = performance.now();
      const res = await send({ type: 'frame', data });
      f.pending = false;
      const elapsed = performance.now() - t0;
      if (res && !res.offline && !res.timeout) this.adapt(elapsed);
      if (f.pruned && f !== this.shownFrame) this.closeFrame(f);
      if (gen !== this.gen) return;            // a seek happened meanwhile: this answer is about the old position
      this.busy = false;
      if (!res || res.timeout || res.offline) {
        // Transient timeout or service-worker wake-up: retry promptly without injecting a 1 s content blackout.
        this.lastCheck = 0;
        if (!this.dead) {
          this.paceTimer = setTimeout(() => { this.paceTimer = 0; this.checkNewest(); }, res?.timeout ? 20 : 150);
        }
        return;
      }
      f.p = res.p ?? null;
      f.m = res.m ?? 'accurate';
      this.checks.push({ wall: f.wall, p: f.p, m: f.m, rawBlock: !!res.block });
      const oldestKeep = Math.min(this.frames[0]?.wall ?? f.wall, f.wall - 8000);
      while (this.checks.length > 4 && this.checks[0].wall < oldestKeep) this.checks.shift();
      this.rebuildVerdicts();
      if (f.verdict === 'block') {
        note('video-blocked', location.href, f.p ? `p=${f.p.map((x) => x.toFixed(2)).join(',')}` : '');
        // If we are still holding the pre-upgrade snapshot before the first buffered frame matures, hide right away.
        if (this.dark === false && !this.shownFrame) {
          this.showBlack('blocked', true, isHardExplicit(f.p) ? 'off' : 'muffle');
        }
      }
      if (!this.dead) this.checkNewest();
    }

    // Keep the pre-buffer deep enough to absorb latency spikes (p90 check time + check interval + margin, up to 1.4 s)
    // so playback stays smooth without blanking out; re-tuned (also down) on seek.
    wanted() {
      if (this.samples.length < 4) return null;
      const s = [...this.samples].sort((a, b) => a - b);
      const p90 = s[Math.min(s.length - 1, Math.floor(s.length * 0.9))];
      return Math.max(BUFFER_MS, Math.min(1400, Math.round(CHECK_INTERVAL_MS + 2 * p90 + 100)));
    }
    setBuffer(ms) {
      this.buffer = ms;
      if (this.delay) this.delay.delayTime.setTargetAtTime(ms / 1000, audioCtx.currentTime, 0.02);
      this.v.dataset.psalmBuffer = String(ms);
    }
    adapt(ms) {
      if (++this.checksDone <= 2) return;
      this.samples.push(ms);
      if (this.samples.length > 20) this.samples.shift();
      const want = this.wanted();
      if (want && want > this.buffer + 40) this.setBuffer(want);
    }

    decide(i) {
      const f = this.frames[i];
      let blocked = false, hardMute = false;
      for (const [a, b, hard] of this.blackouts) {
        if (f.wall > a && f.wall <= b) { blocked = true; if (hard) hardMute = true; }
      }
      if (blocked) return hardMute ? 'mute' : 'muffle';
      let prev = null, next = null;
      for (let k = i; k >= 0; k--) if (this.frames[k].verdict !== undefined) { prev = this.frames[k]; break; }
      if (prev && prev.verdict === 'block') return isHardExplicit(prev.p) ? 'mute' : 'muffle';
      for (let k = i; k < this.frames.length; k++) if (this.frames[k].verdict !== undefined) { next = this.frames[k]; break; }
      if (!next) return 'wait';
      if (next.verdict === 'tentative' || prev?.verdict === 'tentative') return 'wait';
      if (next.verdict === 'block') return isHardExplicit(next.p) ? 'mute' : 'muffle';
      return 'show';
    }

    pruneBefore(i, now) {
      // Keep the displayed frame, the last checked frame before it, and any in-flight pending frame.
      let keep = i;
      for (let k = i; k >= 0; k--) if (this.frames[k].verdict !== undefined) { keep = k; break; }
      const pendingIdx = this.frames.findIndex((x) => x.pending);
      if (pendingIdx >= 0 && pendingIdx < keep) keep = pendingIdx;
      const old = this.frames.splice(0, keep);
      for (const o of old) {
        o.pruned = true;
        if (!o.pending && o !== this.shownFrame) this.closeFrame(o);
      }
      const oldestWall = this.frames[0]?.wall ?? now;
      this.blackouts = this.blackouts.filter(([, b]) => b > oldestWall - 5000);
    }

    tick() {
      if (this.dead) return;
      if (!this.v.isConnected) { this.stop(); return; }
      this.place();
      const now = performance.now();
      if (this.pausedAt == null && this.v.paused && !this.isAtEnd()) this.pauseNow();
      if (this.pausedAt != null) {
        if (!this.v.paused && this.v.readyState >= 3) {
          this.resumeNow();
        } else {
          if (this.awaitPausedFrame) {
            const idx = this.frames.length - 1;
            if (idx >= 0) {
              const f = this.frames[idx];
              const d = this.decide(idx);
              if (d === 'show') {
                this.v.dataset.psalmReason = 'ok';
                const [dx, dy, dw, dh] = this.fitSize(f.bmp.width, f.bmp.height);
                this.black(false);
                this.g.drawImage(f.bmp, dx, dy, dw, dh);
                this.setShown(f);
                this.sound('on');
                this.setCounted(false);
                this.dark = false;
                this.awaitPausedFrame = false;
                this.pausedAt = now;
                this.pruneBefore(idx, now);
              } else if (d === 'muffle' || d === 'mute') {
                this.frozenFrame = f;
                this.showBlack('blocked', true, d === 'muffle' ? 'muffle' : 'off');
                this.awaitPausedFrame = false;
                this.pausedAt = now;
              }
            }
          } else {
            // Frozen on current display: never advance through queued future frames, but still react if a strictness
            // change (or newly arrived verdict) flips the frozen frame between safe and blocked.
            const cur = this.shownFrame || this.frozenFrame;
            const idx = cur ? this.frames.indexOf(cur) : -1;
            if (idx >= 0) {
              const d = this.decide(idx);
              if (d === 'muffle' || d === 'mute') {
                this.frozenFrame = cur;
                this.showBlack('blocked', true, d === 'muffle' ? 'muffle' : 'off');
              } else if (d === 'show' && this.dark === true && this.v.dataset.psalmReason === 'blocked') {
                this.v.dataset.psalmReason = 'ok';
                const [dx, dy, dw, dh] = this.fitSize(cur.bmp.width, cur.bmp.height);
                this.black(false);
                this.g.drawImage(cur.bmp, dx, dy, dw, dh);
                this.setShown(cur);
                this.sound('on');
                this.setCounted(false);
                this.dark = false;
              }
            }
          }
          requestAnimationFrame(this.tick);
          return;
        }
      }
      let i = -1;
      for (let k = this.frames.length - 1; k >= 0; k--) if (now - this.frames[k].wall >= this.buffer) { i = k; break; }
      if (i >= 0) {
        const f = this.frames[i];
        let d = this.decide(i);
        let isLate = false;
        // When the video itself is paused, ended or network-buffering, hold the last clean frame rather than blacking out.
        const stalling = this.v.paused || this.v.ended || this.v.readyState < 3;
        if (d === 'wait' && !stalling && now - f.wall > this.buffer + MAX_WAIT_MS) {
          d = 'late';
          isLate = true;
          note('video-black', location.href, `late verdict (${Math.round(now - f.wall)} ms, buf ${this.buffer})`);
        }
        if (d === 'show') {
          this.v.dataset.psalmReason = 'ok';
          // Never step backwards when adaptive buffer depth increases: hold the newer clean frame until time catches up.
          const stepBack = this.dark === false && this.shownFrame && f.wall < this.shownFrame.wall;
          if (!stepBack && (this.dark !== false || this.shownFrame !== f)) {
            const [dx, dy, dw, dh] = this.fitSize(f.bmp.width, f.bmp.height);
            this.black(false);
            this.g.drawImage(f.bmp, dx, dy, dw, dh);
            this.setShown(f);
          }
          this.sound('on');
          this.setCounted(false);
          this.dark = false;
        } else if (d === 'muffle' || d === 'mute' || d === 'late') {
          this.showBlack(isLate ? 'late' : 'blocked', !isLate, d === 'muffle' ? 'muffle' : 'off');
        }
        this.pruneBefore(i, now);
      }
      requestAnimationFrame(this.tick);
    }

    reset() {   // seek or new source: start over, black until new frames are checked
      const want = this.wanted();
      if (want && want !== this.buffer) this.setBuffer(want);
      clearTimeout(this.paceTimer);
      this.paceTimer = 0;
      this.lastCheck = 0;        // check the first frame at the new position immediately
      this.gen++;                // answers about the old position are ignored
      this.busy = false;
      this.confirming = false;
      this.frozenFrame = null;
      this.setShown(null);
      for (const f of this.frames) { f.pruned = true; if (!f.pending) this.closeFrame(f); }
      this.frames = [];
      this.checks = [];
      this.blackouts = [];
      this.flushDelay();
      if (this.v.paused && !this.v.ended) {
        this.pausedAt = performance.now();
        this.awaitPausedFrame = true;
        this.v.dataset.psalmPaused = '1';
      } else {
        this.pausedAt = null;
        this.awaitPausedFrame = false;
        delete this.v.dataset.psalmPaused;
      }
      this.showBlack('seek', false, 'off');
      syncAudioContext();
    }

    // Cross-origin video whose pixels became unreadable (e.g. src switched to a cross-origin CDN):
    // release the opaque buffer canvas and let the tab-capture backstop monitor it.
    fallbackToOverlay() {
      if (this.dead) return;
      const v = this.v, st = videos.get(v);
      this.stop(false);
      if (st) { st.buffer = null; st.mode = 'overlay'; st.readable = false; }
      v.setAttribute(VATTR, 'overlay');
      scheduleSweep(100);
    }

    // Stop buffering this video (removed, video filtering turned off, or entered native fullscreen).
    stop(forget = true) {
      this.dead = true;
      clearTimeout(this.paceTimer);
      this.paceTimer = 0;
      this.gen++;
      this.pausedAt = null;
      this.awaitPausedFrame = false;
      this.frozenFrame = null;
      delete this.v.dataset.psalmPaused;
      this.setShown(null);
      for (const f of this.frames) { f.pruned = true; if (!f.pending) this.closeFrame(f); }
      this.frames = [];
      this.checks = [];
      this.blackouts = [];
      if (this.delay && audioCtx) this.delay.delayTime.setTargetAtTime(0, audioCtx.currentTime, 0.01);
      this.sound('on');
      this.setCounted(false);
      this.dark = null;
      this.canvas.remove();
      this.v.removeEventListener('seeking', this.onSeek);
      this.v.removeEventListener('emptied', this.onSeek);
      this.v.removeEventListener('pause', this.onPause);
      this.v.removeEventListener('play', this.onPlay);
      this.v.removeEventListener('playing', this.onPlaying);
      this.v.removeEventListener('volumechange', this.onVolume);
      if (forget) videos.delete(this.v);
      syncAudioContext();
    }
  }

  // Switch a readable, visible video to buffered playback when possible (pixels proven readable, frame callbacks
  // available, and its sound is either muted, absent, or can be delayed).  Otherwise it stays in sampling mode.
  function tryBuffer(v) {
    const st = videos.get(v);
    if (!st || st.mode !== 'sample' || !st.readable || !v.requestVideoFrameCallback || !window.createImageBitmap) return false;
    if (v.offsetWidth < 120 || v.offsetHeight < 68) return false;
    if (document.fullscreenElement === v) return false;      // nothing can be drawn over a video that is itself fullscreen
    if (!v.muted && hasAudio(v) && !audioRunning()) return false;   // can't delay audible sound yet; retried after a click
    st.mode = 'buffered';
    st.buffer = new Buffered(v);
    return true;
  }
  // A <video> that goes fullscreen itself can't be drawn over: sample it (hide + muffle/mute on a finding) until it's back.
  document.addEventListener('fullscreenchange', () => {
    for (const [v, st] of videos) {
      if (st.mode === 'buffered' && document.fullscreenElement === v) {
        st.buffer.stop(false);
        st.buffer = null;
        st.mode = 'sample';
        st.last = -1e9;
        st.flagged = 0;
        v.removeAttribute(VATTR);          // hidden until the sampler's first verdict
        videoLoop(v);
      }
    }
    if (!document.fullscreenElement) upgradeVideos();
  });

  function upgradeVideos() {
    for (const [v, st] of videos) {
      if (st.mode === 'sample' && v.getAttribute(VATTR) !== 'overlay') tryBuffer(v);
      else if (st.mode === 'buffered' && st.buffer && !st.buffer.gain && audioRunning()) st.buffer.routeAudio();
    }
  }

  function restoreSampleAudio(v, st) {
    if (st.mutedByUs) { v.muted = false; st.mutedByUs = false; }
    if (st.savedVol != null) { v.volume = st.savedVol; st.savedVol = null; }
  }

  function subdueSampleAudio(v, st, p) {
    if (isHardExplicit(p)) {
      if (st.savedVol != null) { v.volume = st.savedVol; st.savedVol = null; }
      if (!v.muted) { v.muted = true; st.mutedByUs = true; }
    } else {
      if (st.mutedByUs) { v.muted = false; st.mutedByUs = false; }
      if (!v.muted && st.savedVol == null) {
        st.savedVol = v.volume;
        v.volume = Math.max(0, Math.min(1, st.savedVol * MUFFLE_GAIN));
      }
    }
  }

  // ---------- sampling (fallback): small videos, audible autoplay before a click, fullscreen video ----------
  async function sampleVideo(v) {
    const st = videos.get(v);
    if (!st || st.busy || st.mode !== 'sample') return;
    const now = performance.now();
    if (now - st.last < FRAME_GAP_MS) return;
    let data;
    try { data = grab(v); } catch (e) {
      // Can't read its pixels: the backstop (tab capture) handles this video.
      st.mode = 'overlay';
      st.readable = false;
      v.setAttribute(VATTR, 'overlay');
      scheduleSweep(100);
      return;
    }
    if (data) {
      st.readable = true;
      if (tryBuffer(v)) return;
    }
    if (!data) {
      if (v.poster && !v.getAttribute(VATTR)) {           // not playing yet: judge the poster image
        st.busy = true;
        const res = await send({ type: 'classify', url: v.poster, priority: 0 });
        st.busy = false;
        if (res && !res.offline && !v.getAttribute(VATTR)) {
          if (res.p) { st.lastP = res.p; st.lastM = res.m ?? 'accurate'; }
          const blk = res.p && level != null ? R.decide(res.p, res.m, level) : !!res.block;
          v.setAttribute(VATTR, blk ? 'blocked' : 'ok');
          if (blk) { blockedCount++; report(); }
        }
      }
      return;
    }
    st.busy = true;
    st.last = now;
    const res = await send({ type: 'frame', data });
    st.busy = false;
    if (st.mode !== 'sample' || !res || res.offline || res.timeout) return;   // stays as is (hidden until a first verdict)
    if (res.p) { st.lastP = res.p; st.lastM = res.m ?? 'accurate'; }
    const blk = res.p && level != null ? R.decide(res.p, res.m, level) : !!res.block;
    if (blk) {
      st.clean = 0;
      st.flagged = (st.flagged || 0) + 1;
      // Two-frame confirmation for borderline hits; instant block for high-confidence nudity/explicit.
      if (st.flagged >= 2 || isInstantBlock(res.p)) {
        if (v.getAttribute(VATTR) !== 'blocked') { v.setAttribute(VATTR, 'blocked'); blockedCount++; report(); }
        subdueSampleAudio(v, st, res.p);
      }
    } else {
      st.flagged = 0;
      st.clean++;
      const cur = v.getAttribute(VATTR);
      if (!cur) v.setAttribute(VATTR, 'ok');
      else if (cur === 'blocked' && st.clean >= CLEAN_TO_SHOW) {
        v.setAttribute(VATTR, 'ok');
        blockedCount = Math.max(0, blockedCount - 1);
        report();
        restoreSampleAudio(v, st);
      }
    }
  }

  function videoLoop(v) {
    const st = videos.get(v);
    if (!st || !v.isConnected) { if (st?.buffer) st.buffer.stop(); videos.delete(v); return; }
    if (st.mode !== 'sample') return;
    sampleVideo(v);
    if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(() => videoLoop(v));
    else setTimeout(() => videoLoop(v), FRAME_GAP_MS);
  }

  function watchVideo(v) {
    if (!videoEnabled || videos.has(v)) return;
    videos.set(v, { busy: false, last: -1e9, clean: 0, flagged: 0, mode: 'sample', readable: false });
    const kick = () => {
      const st = videos.get(v);
      if (st && st.mode === 'sample') {
        if (videoAudio.has(v)) syncAudioContext();
        st.last = -1e9;
        sampleVideo(v);
      }
    };
    v.addEventListener('loadeddata', kick);
    v.addEventListener('canplay', kick);
    v.addEventListener('seeked', kick);
    v.addEventListener('play', kick);
    // A src change starts over: hidden until its first frame is checked (buffered videos handle this themselves).
    v.addEventListener('emptied', () => {
      const st = videos.get(v);
      if (st && st.mode === 'sample') {
        if (v.getAttribute(VATTR) === 'blocked') { blockedCount = Math.max(0, blockedCount - 1); report(); }
        restoreSampleAudio(v, st);
        st.readable = false; st.flagged = 0; st.lastP = null;
        v.removeAttribute(VATTR);
      }
    });
    videoLoop(v);
    kick();
    // Watchdog: frame callbacks pause in some cases (e.g. off screen); keep sampling a playing video regardless.
    const timer = setInterval(() => {
      const st = videos.get(v);
      if (!videoEnabled || !st || !v.isConnected || st.mode !== 'sample') { clearInterval(timer); return; }
      if (!v.paused && performance.now() - st.last > 300) sampleVideo(v);
    }, 300);
  }

  function setVideoEnabled(on) {
    const next = on !== false;
    if (next === videoEnabled) return;
    videoEnabled = next;
    if (!next) {
      document.documentElement.setAttribute('data-psalm-no-video', '');
      for (const [v, st] of [...videos.entries()]) {
        if (st.buffer) st.buffer.stop(true);
        else {
          if (v.getAttribute(VATTR) === 'blocked') blockedCount = Math.max(0, blockedCount - 1);
          restoreSampleAudio(v, st);
          videos.delete(v);
        }
        if (v.getAttribute('data-psalm-sweep') === 'blocked') {
          v.removeAttribute('data-psalm-sweep');
          blockedCount = Math.max(0, blockedCount - 1);
        }
        v.removeAttribute(VATTR);
        delete v.dataset.psalmBuffer;
        delete v.dataset.psalmSound;
        delete v.dataset.psalmReason;
        delete v.dataset.psalmPaused;
      }
      report(true);
    } else {
      document.documentElement.removeAttribute('data-psalm-no-video');
      document.querySelectorAll('video').forEach(watchVideo);
    }
  }

  // ---------- discovery ----------
  function scan(node) {
    if (!node || (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11)) return;
    if (node.tagName === 'IMG' || (node.tagName === 'INPUT' && node.type === 'image')) watchImage(node);
    else if (node.tagName === 'VIDEO') watchVideo(node);
    if (node.querySelectorAll) {
      node.querySelectorAll('img, input[type="image"]').forEach(watchImage);
      node.querySelectorAll('video').forEach(watchVideo);
    }
  }

  new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === 'attributes') {
        const el = m.target;
        if (el.tagName === 'IMG' || el.tagName === 'INPUT') {
          if (el.getAttribute(m.attributeName) === m.oldValue) continue;      // written with the same value
          // Insertion + initial src can arrive in one batch; scan() already started checking the final URL.
          if (m.attributeName === 'src' && m.oldValue == null && !chosenLater(el)
              && !el.hasAttribute(ATTR) && inflight.get(el) === el.src) continue;
          if (el.getAttribute(ATTR)) {
            // A new src that's already decided (or the same image again): no need to hide it at all.
            if (m.attributeName === 'src' && !chosenLater(el) && (el.src === el.dataset.psalmSrc || fromMemory(el, el.src))) continue;
            // A new srcset whose every possible pick is already known safe: whichever the browser picks is fine.
            if (m.attributeName !== 'src') {
              const c = candidates(el);
              if (c.length && c.every((u) => known.has(u) && !knownBlock(known.get(u)))) continue;
            }
          }
          const oldCurrent = el.currentSrc;
          if (oldCurrent) stale.set(el, oldCurrent);
          const prev = el.dataset.psalmSrc, state = el.getAttribute(ATTR);
          if (CAN_HOLD && ((state === 'ok' && prev) || state === 'hold')) {
            // Shown and approved: keep drawing the approved picture until the newest one is checked (no blink).
            // Already holding (several changes in a row): keep the same approved picture.
            if (state === 'ok') {
              el.style.setProperty('--psalm-hold', `url("${prev.replace(/["\\\n]/g, encodeURIComponent)}")`);
              el.setAttribute(ATTR, 'hold');
            }
            note('holding', el.getAttribute('src'), `${m.attributeName} changed; approved picture kept`);
          } else {
            el.removeAttribute(ATTR);                       // new source: hidden again before it can paint
            note('hiding', el.getAttribute('src'), `${m.attributeName} changed`);
          }
          delete el.dataset.psalmSrc;
          inflight.delete(el);
          check(el);
          // Inside <picture> / srcset, changing an attribute may still resolve to the exact same currentSrc,
          // so no new `load` event ever fires.  If it stays settled on that URL, clear `stale` and re-check.
          if (oldCurrent && chosenLater(el)) {
            requestAnimationFrame(() => {
              if (stale.get(el) === oldCurrent && el.complete && el.naturalWidth > 0 && el.currentSrc === oldCurrent) {
                stale.delete(el);
                check(el);
              }
            });
          }
        }
        continue;
      }
      m.addedNodes.forEach(scan);
      if (m.addedNodes.length) scheduleSweep(500);
    }
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ['src', 'srcset', 'sizes'] });
  scan(document);

  // ---------- a new filtering level: re-decide everything already checked, at once ----------
  // (Images that couldn't be checked stay hidden; things the tab-capture backstop hid stay hidden until reload.)
  function redecide(newLevel) {
    let changed = 0;
    for (const el of document.querySelectorAll('img[data-psalm], input[type="image"][data-psalm], [data-psalm-bg]')) {
      const v = scores.get(el);
      if (!v || el.hasAttribute('data-psalm-unverified') || el.getAttribute(ATTR) === 'hold') continue;
      const block = R.decide(v.p, v.m, newLevel);
      const attr = el.hasAttribute('data-psalm-bg') ? 'data-psalm-bg' : ATTR;
      const was = el.getAttribute(attr) === 'blocked';
      if (block === was) continue;
      el.setAttribute(attr, block ? 'blocked' : 'ok');
      blockedCount = Math.max(0, blockedCount + (block ? 1 : -1));
      changed++;
    }
    for (const [v, st] of videos) {
      if (st.mode === 'buffered' && st.buffer) {
        st.buffer.redecide(newLevel);
      } else if (st.mode === 'sample' && st.lastP) {
        const block = R.decide(st.lastP, st.lastM, newLevel);
        const cur = v.getAttribute(VATTR);
        if (block && cur !== 'blocked') {
          v.setAttribute(VATTR, 'blocked');
          subdueSampleAudio(v, st, st.lastP);
          blockedCount++;
          changed++;
        } else if (!block && cur === 'blocked') {
          v.setAttribute(VATTR, 'ok');
          restoreSampleAudio(v, st);
          st.flagged = 0;
          blockedCount = Math.max(0, blockedCount - 1);
          changed++;
        }
      }
    }
    if (changed) report(true);
  }
  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type === 'policy') {
      if (msg.level != null) { level = msg.level; redecide(msg.level); }
      if ('video' in msg) setVideoEnabled(msg.video);
      if (window === window.top) sendResponse({ blocked: Math.max(0, blockedCount) });
    }
    if (msg?.type === 'diag' && window === window.top) { sendResponse({ page: location.href, events: diag }); }
    return false;
  });
  send({ type: 'policy' }).then((p) => {
    if (!p) return;
    if (p.level != null) level = p.level;
    if (p.video === false) setVideoEnabled(false);
  });

  // ---------- reporting ----------
  let reportTimer = 0;
  function report(immediate = false) {
    clearTimeout(reportTimer);
    if (immediate) { send({ type: 'count', blocked: Math.max(0, blockedCount) }); return; }
    reportTimer = setTimeout(() => send({ type: 'count', blocked: Math.max(0, blockedCount) }), 200);
  }

  // ---------- CSS background images ----------
  // These can't be held back before they paint (CSS can't select by computed background), so they're found as they
  // come into view and checked by URL like images; a flagged one loses its background image (text on it stays).
  const bgSeen = new WeakMap();          // element -> background URL decided or being checked
  function bgUrl(el) {
    const b = getComputedStyle(el).backgroundImage;
    if (!b || b === 'none' || !b.includes('url(')) return null;
    const m = b.match(/url\(["']?(.*?)["']?\)/);
    return m && m[1] ? new URL(m[1], document.baseURI).href : null;
  }
  async function checkBg(el, url) {
    bgSeen.set(el, url);
    const res = await send({ type: 'classify', url, priority: priority(el) });
    if (bgSeen.get(el) !== url) return;
    if (!res || res.offline) { bgSeen.delete(el); return; }      // try again on the next scan
    if (res.p) scores.set(el, { p: res.p, m: res.m });
    if (res.block) { el.setAttribute('data-psalm-bg', 'blocked'); blockedCount++; report(); }
    else el.setAttribute('data-psalm-bg', res.unverified ? 'unverified' : 'ok');
  }
  function scanBackgrounds() {
    if (!document.body) return;
    const below = innerHeight * 2;     // what's on screen and the next screenful
    for (const el of document.body.getElementsByTagName('*')) {
      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 40 || r.bottom < 0 || r.top > below || r.right < 0 || r.left > innerWidth) continue;
      const u = bgUrl(el);
      if (u && bgSeen.get(el) !== u) checkBg(el, u);
    }
  }

  // ---------- backstop: what the extension can't read ----------
  // About once a second after the page changes, the visible tab is captured and the app checks what the extension
  // couldn't (canvas, video it can't read, images it couldn't download) plus anything else that looks like media
  // there.  Flagged things are hidden as page elements, so they scroll with the page.
  let lastSweep = -1e9, sweepTimer = 0;
  function scheduleSweep(delay = 300) {
    if (window !== window.top) return;
    clearTimeout(sweepTimer);
    sweepTimer = setTimeout(sweep, delay);
  }
  const onScreen = (r) => r.width >= 40 && r.height >= 40 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  const box = (r) => [r.left, r.top, r.width, r.height];

  async function sweep() {
    if (document.visibilityState !== 'visible') return;
    const wait = 1200 - (performance.now() - lastSweep);
    if (wait > 0) { sweepTimer = setTimeout(sweep, wait); return; }
    lastSweep = performance.now();
    scanBackgrounds();
    const masks = [], cands = [], els = [];
    const add = (el, candidate) => {
      const r = el.getBoundingClientRect();
      if (!onScreen(r)) return;
      if (candidate) { cands.push(box(r)); els.push(el); } else masks.push(box(r));
    };
    for (const img of document.querySelectorAll('img[data-psalm="ok"]')) add(img, img.hasAttribute('data-psalm-unverified'));
    if (videoEnabled) {
      for (const v of document.querySelectorAll('video')) {
        const a = v.getAttribute(VATTR);
        if (a === 'ok') add(v, false); else if (a === 'overlay') add(v, true);
      }
    }
    for (const c of document.querySelectorAll('canvas:not([data-psalm-sweep]):not([data-psalm-buffer])')) add(c, true);
    for (const el of document.querySelectorAll('[data-psalm-bg="ok"]')) add(el, false);
    for (const el of document.querySelectorAll('[data-psalm-bg="unverified"]')) add(el, true);
    const res = await send({ type: 'sweep', viewport: [innerWidth, innerHeight], masks, candidates: cands });
    if (!res || res.offline) return;
    for (const i of res.flagged ?? []) hideElement(els[i]);
    for (const [x, y, w, h] of res.found ?? []) {
      // Media the page doesn't expose as an image: hide the element that best matches the flagged area.
      let best = null, bestIoU = 0.3;
      for (const el of document.elementsFromPoint(x + w / 2, y + h / 2)) {
        if (el === document.documentElement || el === document.body) continue;
        const r = el.getBoundingClientRect();
        const ix = Math.max(0, Math.min(r.right, x + w) - Math.max(r.left, x)), iy = Math.max(0, Math.min(r.bottom, y + h) - Math.max(r.top, y));
        const iou = (ix * iy) / (r.width * r.height + w * h - ix * iy);
        if (iou > bestIoU) { best = el; bestIoU = iou; }
      }
      if (best) hideElement(best);
    }
    // Video the extension can't read is only covered by this backstop: keep looking while it plays.
    if (videoEnabled && [...document.querySelectorAll('video[data-psalm-video="overlay"]')].some((v) => !v.paused)) scheduleSweep(1200);
  }

  function hideElement(el) {
    if (!el || el.getAttribute('data-psalm-sweep') === 'blocked') return;
    el.setAttribute('data-psalm-sweep', 'blocked');
    blockedCount++;
    report();
  }

  // Reset this tab's hidden count on each new top-level document and schedule backstop sweeps on page changes.
  if (window === window.top) {
    send({ type: 'count', blocked: 0, reset: true });
    document.addEventListener('visibilitychange', () => scheduleSweep(300));
    addEventListener('scroll', () => scheduleSweep(300), { passive: true });
    addEventListener('resize', () => scheduleSweep(300), { passive: true });
    addEventListener('load', () => scheduleSweep(100));
    document.addEventListener('DOMContentLoaded', () => scheduleSweep(100));
  } else {
    // Frames scan their own background images (the top frame's backstop sees frames only as a whole).
    const bg = () => setTimeout(scanBackgrounds, 300);
    addEventListener('load', bg);
    addEventListener('scroll', bg, { passive: true });
  }
})();
