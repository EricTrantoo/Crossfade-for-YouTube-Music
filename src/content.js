/*
 * Crossfade for YouTube Music - content script.
 *
 * YouTube Music only has ONE <video> element, so two tracks can never overlap
 * natively. How true overlapping Blend works here:
 *
 *   1. `src/mse-hook.js` (MAIN world, document_start) passively captures the
 *      unencrypted audio MediaSource chunks (Opus/AAC) as YouTube Music buffers
 *      the current track ahead of playback.
 *   2. A few seconds before the fade window, the captured tail chunks are
 *      cloned into a local in-memory <audio> element (#ytmxf-tail-audio), routed
 *      through the SAME Web Audio AudioContext as the main <video>, matched to
 *      the exact same loudness, and micro-synced to within ~15 ms.
 *   3. At the fade window, outgoing audio hands off to the tail player (100 ms
 *      equal-power), the real player skips to the next track, and both tracks
 *      crossfade smoothly with an equal-power (or linear) curve.
 *
 * Zero iframes, zero extra network requests, zero YouTube Error 150 blocks,
 * zero listening-history duplicates. If MSE capture isn't available for a track
 * (e.g. DRM or unbuffered seek), the engine falls back smoothly to "dip" mode.
 */
(() => {
  'use strict';
  if (globalThis.__ytmCrossfadeLoaded) return;
  globalThis.__ytmCrossfadeLoaded = true;

  const X = globalThis.YTMXFade;
  const ext = typeof browser !== 'undefined' ? browser : chrome;
  const DEFAULTS = { enabled: true, seconds: 6, curve: 'equal-power', mode: 'blend', debug: false };

  let settings = { ...DEFAULTS };
  const eventLog = [];
  const MAX_LOG = 60;
  function recordEvent(...a) {
    const ts = new Date().toISOString().slice(11, 23);
    const line = a.map((x) => {
      if (typeof x === 'string') return x;
      try { return JSON.stringify(x); } catch (_) { return String(x); }
    }).join(' ');
    eventLog.push(`${ts} ${line}`);
    if (eventLog.length > MAX_LOG) eventLog.shift();
  }
  const log = (...a) => {
    recordEvent(...a);
    if (settings.debug) console.log('[YTM Crossfade]', ...a);
  };

  // ---------------------------------------------------------------- settings
  function applySettings(v) {
    const wasDebug = settings.debug;
    settings = { ...DEFAULTS, ...settings, ...v };
    refreshButton();
    if (settings.debug && !wasDebug) logSnapshot('debug enabled');
  }
  try {
    const p = ext.storage.local.get(DEFAULTS);
    if (p && p.then) p.then(applySettings, () => {});
  } catch (_) { /* keep defaults */ }
  try {
    ext.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      const next = {};
      for (const k of Object.keys(changes)) next[k] = changes[k].newValue;
      applySettings(next);
    });
  } catch (_) { /* ignore */ }

  // ------------------------------------------------------------ MSE bridge
  let nextReqId = 1;
  const pendingMse = new Map();
  window.addEventListener('message', (e) => {
    if (e.origin && e.origin !== location.origin) return;
    const m = e.data;
    if (!m || m.__ytmxf !== 'mse-res') return;
    const fn = pendingMse.get(m.reqId);
    if (fn) {
      pendingMse.delete(m.reqId);
      fn(m.res);
    }
  });

  function mseCall(cmd, payload = {}, timeoutMs = 3000) {
    const reqId = nextReqId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingMse.delete(reqId);
        resolve({ ok: false, reason: 'mse-timeout' });
      }, timeoutMs);
      pendingMse.set(reqId, (res) => {
        clearTimeout(timer);
        resolve(res || { ok: false, reason: 'empty-response' });
      });
      try {
        window.postMessage({ __ytmxf: 'mse-req', reqId, cmd, ...payload }, location.origin);
      } catch (err) {
        clearTimeout(timer);
        pendingMse.delete(reqId);
        resolve({ ok: false, reason: String(err) });
      }
    });
  }

  // ------------------------------------------------------------ page helpers
  function unwrap(el) {
    if (!el) return null;
    try { return el.wrappedJSObject || el; } catch (_) { return el; }
  }

  /**
   * Resolve the currently playing track from multiple sources.
   * On music.youtube.com, location.href rarely has ?v= (Home, Playlists,
   * Albums, Library keep their own URLs while the bottom player plays).
   */
  function resolveTrack() {
    try {
      const mp = unwrap(document.getElementById('movie_player'));
      if (mp) {
        if (typeof mp.getVideoData === 'function') {
          const d = mp.getVideoData();
          if (d && typeof d.video_id === 'string' && d.video_id) {
            return { id: d.video_id, source: 'movie_player', key: d.video_id };
          }
        }
        if (typeof mp.getVideoUrl === 'function') {
          const fromApiUrl = X.videoIdFromUrl(mp.getVideoUrl());
          if (fromApiUrl) return { id: fromApiUrl, source: 'movie_player_url', key: fromApiUrl };
        }
      }
    } catch (_) { /* ignore */ }

    try {
      const ytmp = document.querySelector('ytmusic-player');
      if (ytmp) {
        const attrId = ytmp.getAttribute('video-id');
        if (attrId) return { id: attrId, source: 'ytmusic-player-attr', key: attrId };
        const raw = unwrap(ytmp);
        const api = raw && raw.playerApi;
        if (api && typeof api.getVideoData === 'function') {
          const d = api.getVideoData();
          if (d && typeof d.video_id === 'string' && d.video_id) {
            return { id: d.video_id, source: 'ytmusic-player-api', key: d.video_id };
          }
        }
      }
    } catch (_) { /* ignore */ }

    const link = document.querySelector(
      '#movie_player a.ytp-title-link[href], ytmusic-player-bar a[href*="watch?v="], ytmusic-player a[href*="watch?v="]'
    );
    if (link) {
      const fromLink = X.videoIdFromUrl(link.href || link.getAttribute('href'));
      if (fromLink) return { id: fromLink, source: 'dom-link', key: fromLink };
    }

    const img = document.querySelector(
      'ytmusic-player-bar img.image[src], ytmusic-player-bar .thumbnail-image-wrapper img[src]'
    );
    if (img) {
      const fromThumb = X.videoIdFromThumb(img.src || img.getAttribute('src'));
      if (fromThumb) return { id: fromThumb, source: 'thumbnail', key: fromThumb };
    }

    const fromUrl = X.videoIdFromUrl(location.href);
    if (fromUrl) return { id: fromUrl, source: 'url', key: fromUrl };

    const titleEl = document.querySelector('ytmusic-player-bar .title');
    const title = titleEl && titleEl.textContent ? titleEl.textContent.trim() : '';
    if (title) {
      const byEl = document.querySelector('ytmusic-player-bar .byline');
      const by = byEl && byEl.textContent ? byEl.textContent.trim() : '';
      return { id: null, source: 'title-only', key: `title:${title}|${by}` };
    }

    return { id: null, source: 'none', key: null };
  }

  const currentKey = () => resolveTrack().key;

  function readMpClock() {
    try {
      const mp = unwrap(document.getElementById('movie_player'));
      if (mp && typeof mp.getCurrentTime === 'function' && typeof mp.getDuration === 'function') {
        const time = mp.getCurrentTime();
        const duration = mp.getDuration();
        if (Number.isFinite(time) && time >= 0 && Number.isFinite(duration) && duration > 0) {
          return { time, duration, source: 'movie_player' };
        }
      }
    } catch (_) { /* ignore */ }
    return null;
  }

  function readUiClock() {
    try {
      const pb = document.querySelector('ytmusic-player-bar #progress-bar');
      if (pb) {
        const rawMax = pb.getAttribute('aria-valuemax') ?? pb.max;
        const rawVal = pb.getAttribute('aria-valuenow') ?? pb.value;
        const duration = Number(rawMax);
        const time = Number(rawVal);
        if (Number.isFinite(duration) && duration > 0 && Number.isFinite(time) && time >= 0 && time <= duration + 1) {
          return { time, duration, source: 'progress-bar' };
        }
      }
      const ti = document.querySelector('ytmusic-player-bar .time-info');
      if (ti && ti.textContent) {
        const parsed = X.parseTimeInfo(ti.textContent);
        if (parsed) return { ...parsed, source: 'time-info' };
      }
    } catch (_) { /* ignore */ }
    return null;
  }

  let uiAnchor = { key: null, uiTime: -1, uiDur: -1, rawT: 0 };

  /**
   * Track-relative { time, duration, source }.
   * On YouTube Music Premium gapless playback, <video>.currentTime & duration
   * can run on a cumulative stitched MSE timeline across multiple tracks (plus
   * pre-buffered seconds of the next track!). Always use this clock for track
   * scheduling, remaining time, and waitForNext — while using raw
   * video.currentTime only for MSE buffer coordinates and tail sync.
   */
  function getTrackClock(key) {
    const mp = readMpClock();
    const ui = readUiClock();
    if (mp && (!ui || Math.abs(mp.duration - ui.duration) <= 3)) {
      return mp;
    }
    if (ui) {
      const rawT = video ? video.currentTime : 0;
      const k = key || currentKey();
      if (
        uiAnchor.key !== k ||
        uiAnchor.uiTime !== ui.time ||
        Math.abs(uiAnchor.uiDur - ui.duration) > 1 ||
        rawT < uiAnchor.rawT
      ) {
        uiAnchor = { key: k, uiTime: ui.time, uiDur: ui.duration, rawT };
      }
      const delta = video && !video.paused ? Math.max(0, Math.min(1.1, rawT - uiAnchor.rawT)) : 0;
      return {
        time: Math.min(ui.duration, uiAnchor.uiTime + delta),
        duration: ui.duration,
        source: ui.source,
      };
    }
    if (video && Number.isFinite(video.duration) && video.duration > 0) {
      return { time: video.currentTime, duration: video.duration, source: 'video' };
    }
    return null;
  }

  const nextButton = () =>
    document.querySelector(
      'ytmusic-player-bar .next-button, ytmusic-player-bar [aria-label="Next"], ytmusic-player-bar [aria-label="Next song"]'
    );
  function hasNext() {
    const b = nextButton();
    if (!b) return false;
    if (b.disabled || b.hasAttribute('disabled') || b.getAttribute('aria-disabled') === 'true') return false;
    const inner = b.querySelector && b.querySelector('button');
    if (inner && (inner.disabled || inner.hasAttribute('disabled') || inner.getAttribute('aria-disabled') === 'true')) {
      return false;
    }
    return true;
  }
  function repeatOne() {
    const bar = document.querySelector('ytmusic-player-bar');
    if (!bar) return false;
    const mode = bar.getAttribute('repeat-mode_') || bar.getAttribute('repeat-mode') || '';
    return /^ONE$/i.test(mode);
  }
  const adShowing = () => !!document.querySelector('.ad-showing, .ad-interrupting');
  function clickNext() {
    const b = nextButton();
    if (!b) { log('clickNext: next button not found'); return; }
    const target = (b.querySelector && b.querySelector('button')) || b;
    log('clickNext:', target.tagName, b.className || '');
    target.click();
  }

  // ------------------------------------------------------------- main player
  let video = null;
  let graph = null;        // { mode: 'graph', ctx, gain } | { mode: 'volume' } | null (deferred)
  let graphBusy = false;
  let graphTried = false;
  let baseVolume = null;   // volume mode: the user's volume while we override it

  /**
   * Route the video through a GainNode so fades never touch YouTube Music's
   * own volume slider. Only done when the AudioContext is really running -
   * otherwise we'd silence the player - and falls back to video.volume.
   */
  async function ensureGraph(el) {
    if (graph || graphBusy || el !== video || busy) return;
    const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Ctx) {
      graph = { mode: 'volume' };
      graphTried = true;
      log('audio mode: volume (AudioContext unavailable)');
      return;
    }
    graphBusy = true;
    graphTried = true;
    let g = null;
    try {
      const ctx = new Ctx();
      if (ctx.state !== 'running') {
        await Promise.race([
          ctx.resume().catch(() => {}),
          new Promise((r) => setTimeout(r, 400)),
        ]);
      }
      if (ctx.state === 'running' && el === video && !busy) {
        const src = ctx.createMediaElementSource(el);
        const gain = ctx.createGain();
        src.connect(gain);
        gain.connect(ctx.destination);
        g = { mode: 'graph', ctx, gain };
        log('audio mode: gain node');
      } else {
        try { ctx.close(); } catch (_) { /* ignore */ }
        log('AudioContext not running yet (state:', ctx.state, ') - using volume fallback until user interaction');
      }
    } catch (e) {
      g = { mode: 'volume' };
      log('audio graph unavailable, using volume mode', e);
    }
    if (el === video && g) graph = g;
    graphBusy = false;
  }

  function onUserGesture() {
    if (video && !graph && !graphBusy && !busy) ensureGraph(video);
  }
  window.addEventListener('pointerdown', onUserGesture, { passive: true });
  window.addEventListener('keydown', onUserGesture, { passive: true });

  /** Scale the main player's loudness (0..1) on top of the user's volume. */
  function setMain(level) {
    if (!video) return;
    level = Math.max(0, Math.min(1, level));
    if (graph && graph.mode === 'graph') {
      graph.gain.gain.setTargetAtTime(level, graph.ctx.currentTime, 0.012);
    } else {
      if (baseVolume === null) baseVolume = video.volume;
      video.volume = Math.max(0, Math.min(1, baseVolume * level));
    }
  }
  function restoreMain() {
    if (!video) return;
    if (graph && graph.mode === 'graph') {
      const t = graph.ctx.currentTime;
      graph.gain.gain.cancelScheduledValues(t);
      graph.gain.gain.setValueAtTime(1, t);
    } else if (baseVolume !== null) {
      video.volume = baseVolume;
    }
    baseVolume = null;
  }
  const userVolume = () => (baseVolume !== null ? baseVolume : video ? video.volume : 1);

  /** End time of the contiguous buffered range covering `t` (0 if unbuffered). */
  function bufferedEndAt(media, t) {
    if (!media || !media.buffered) return 0;
    try {
      for (let i = 0; i < media.buffered.length; i++) {
        const s = media.buffered.start(i);
        const e = media.buffered.end(i);
        if (t >= s - 0.25 && t <= e + 0.05) return e;
      }
    } catch (_) { /* ignore */ }
    return 0;
  }

  function attachVideo() {
    const el = document.querySelector('ytmusic-player video, video.video-stream, video');
    if (el === video) return;
    if (busy) abortRun('video element replaced');
    video = el || null;
    graph = null;
    graphBusy = false;
    graphTried = false;
    baseVolume = null;
    if (!el) return;
    log('attached video element', { duration: el.duration, paused: el.paused, volume: el.volume });
    el.addEventListener('playing', () => ensureGraph(el));
    if (!el.paused) ensureGraph(el);
  }

  // --------------------------------------------------- in-memory tail player
  class TailPlayer {
    constructor(key, src, startAt) {
      this.key = key;
      this.src = src;
      this.createdAt = performance.now();
      this.ready = false;
      this.failed = false;
      this.error = null;
      this.destroyed = false;
      this.audio = null;
      this.node = null; // { srcNode, gainNode } when mixed in graph.ctx
      this.mime = null;
      this.tailKB = 0;

      log('preparing MSE tail', key, 'from=', startAt.toFixed(1));
      this._init(src, startAt);
    }

    async _init(src, startAt) {
      const res = await mseCall('prepare', { src, fromTime: startAt }, 3000);
      if (this.destroyed) { mseCall('cleanup', {}, 500); return; }
      if (!res || !res.ok) {
        this.failed = true;
        this.error = (res && res.reason) || 'prepare-failed';
        log('MSE tail unavailable:', this.error);
        return;
      }
      const el = document.getElementById(res.id);
      if (!el) {
        this.failed = true;
        this.error = 'tail-element-missing';
        return;
      }
      this.audio = el;
      this.mime = res.mime || null;
      this.tailKB = res.tailKB || 0;

      // Hook into the same AudioContext as mainVideo when available for
      // sample-accurate mixing and exact loudness parity.
      if (graph && graph.mode === 'graph') {
        try {
          el.volume = Math.max(0, Math.min(1, userVolume()));
          const srcNode = graph.ctx.createMediaElementSource(el);
          const gainNode = graph.ctx.createGain();
          gainNode.gain.setValueAtTime(0, graph.ctx.currentTime);
          srcNode.connect(gainNode);
          gainNode.connect(graph.ctx.destination);
          this.node = { srcNode, gainNode };
        } catch (e) {
          log('tail AudioContext hook failed, using volume mode:', e);
          el.volume = 0;
        }
      } else {
        el.volume = 0;
      }

      const nowTime = video ? video.currentTime : startAt;
      const end = this.bufferedEndAt(nowTime);
      if (!(end > nowTime + 0.5)) {
        this.failed = true;
        this.error = `buffer-not-ready(${end.toFixed(1)}s<${nowTime.toFixed(1)}s)`;
        log('MSE tail buffer not ready yet:', this.error);
        return;
      }

      try {
        el.muted = true; // guarantees muted autoplay succeeds even without fresh user gesture
        el.currentTime = Math.min(end - 0.1, nowTime + 0.04);
      } catch (_) { /* ignore */ }
      try {
        const p = el.play();
        if (p && p.catch) p.catch((err) => {
          if (!this.destroyed) {
            this.failed = true;
            this.error = 'play-blocked:' + String(err && err.name ? err.name : err);
            log('MSE tail play failed:', this.error);
          }
        });
      } catch (_) { /* ignore */ }

      this.ready = true;
      log('MSE tail ready:', {
        mime: this.mime,
        tailKB: this.tailKB,
        chunks: res.tailChunks ? `${res.tailChunks}/${res.totalChunks}@${res.firstIdx}` : undefined,
        bufferedEnd: +end.toFixed(2),
        mixed: !!this.node,
      });
    }

    bufferedEndAt(t) {
      return bufferedEndAt(this.audio, t);
    }

    bufferedEnd() {
      if (!this.audio || !this.audio.buffered) return 0;
      let max = 0;
      try {
        for (let i = 0; i < this.audio.buffered.length; i++) {
          const e = this.audio.buffered.end(i);
          if (e > max) max = e;
        }
      } catch (_) { /* ignore */ }
      return max;
    }

    bufferedContains(t) {
      return this.bufferedEndAt(t) > t + 0.05;
    }

    setLevel(level) {
      if (!this.audio || this.destroyed) return;
      level = Math.max(0, Math.min(1, level));
      if (this.node && graph && graph.mode === 'graph') {
        this.node.gainNode.gain.setTargetAtTime(level, graph.ctx.currentTime, 0.012);
      } else {
        this.audio.volume = Math.max(0, Math.min(1, userVolume() * level));
      }
    }

    setPlaying(on) {
      if (!this.audio || this.destroyed) return;
      if (on) {
        if (this.audio.paused) {
          try { const p = this.audio.play(); if (p && p.catch) p.catch(() => {}); } catch (_) { /* ignore */ }
        }
      } else if (!this.audio.paused) {
        try { this.audio.pause(); } catch (_) { /* ignore */ }
      }
    }

    usableAt(mainTime) {
      if (!this.ready || this.failed || this.destroyed || !this.audio || this.audio.paused) return false;
      if (this.bufferedEndAt(mainTime) - mainTime < 1.0) return false;
      return Math.abs(this.audio.currentTime - mainTime) <= 0.15;
    }

    /** Keep the silent in-memory tail tightly locked to mainVideo (<15 ms). */
    sync(mainTime, mainPlaying) {
      if (!this.ready || this.destroyed || !this.audio) return;
      if (!mainPlaying) { this.setPlaying(false); return; }
      if (this.node) {
        // Keep loudness parity if the user adjusts YTM's volume slider before the fade.
        const uv = Math.max(0, Math.min(1, userVolume()));
        if (Math.abs(this.audio.volume - uv) > 0.01) this.audio.volume = uv;
      }
      if (this.audio.paused) {
        if (this.bufferedContains(mainTime + 0.03)) {
          try { this.audio.currentTime = mainTime + 0.03; } catch (_) { /* ignore */ }
        }
        this.setPlaying(true);
        return;
      }
      const err = this.audio.currentTime - mainTime;
      if (Math.abs(err) > 0.25) {
        if (this.bufferedContains(mainTime + 0.03)) {
          try {
            this.audio.currentTime = mainTime + 0.03;
            this.audio.playbackRate = 1;
          } catch (_) { /* ignore */ }
        }
      } else {
        this.audio.playbackRate = X.syncPlaybackRate(err);
      }
    }

    async seal() {
      if (this.destroyed || !this.audio) return;
      this.audio.playbackRate = 1;
      await mseCall('seal', {}, 1500);
    }

    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      if (this.node) {
        try { this.node.srcNode.disconnect(); } catch (_) { /* ignore */ }
        try { this.node.gainNode.disconnect(); } catch (_) { /* ignore */ }
        this.node = null;
      }
      if (this.audio) {
        try { this.audio.pause(); this.audio.remove(); } catch (_) { /* ignore */ }
        this.audio = null;
      }
      mseCall('cleanup', {}, 1000);
    }
  }

  let tail = null;
  let lastTailError = null;
  function destroyTail() {
    if (tail) { tail.destroy(); tail = null; }
  }

  // --------------------------------------------------------------- the fade
  let busy = false;
  let runToken = 0;
  let doneFor = null;     // track key we've already crossfaded out of
  let failedFor = null;   // track key for which MSE tail permanently failed
  let retryState = { key: null, count: 0, afterMs: 0 };
  let phase = 'idle';
  let lastReason = 'starting';
  const setPhase = (p) => { phase = p; };
  function setReason(r) {
    if (r === lastReason) return;
    lastReason = r;
    log('status:', r);
  }

  /** Run fn(progress 0..1) every 30ms for ms milliseconds. Resolves false if cancelled. */
  function ramp(ms, fn, token, activeTailPlayer = null) {
    return new Promise((resolve) => {
      if (!(ms > 0)) { fn(1); resolve(true); return; }
      const t0 = performance.now();
      let pausedSince = null;
      const h = setInterval(() => {
        if (token !== runToken) { clearInterval(h); resolve(false); return; }
        const now = performance.now();
        if (video && video.paused) {
          if (activeTailPlayer) activeTailPlayer.setPlaying(false);
          if (pausedSince === null) pausedSince = now;
          if (now - pausedSince > 800) { clearInterval(h); abortRun('paused'); resolve(false); return; }
        } else {
          if (pausedSince !== null && activeTailPlayer) activeTailPlayer.setPlaying(true);
          pausedSince = null;
        }
        const p = Math.min(1, (now - t0) / ms);
        fn(p);
        if (p >= 1) { clearInterval(h); resolve(true); }
      }, 30);
    });
  }

  /** Wait until the player is on the next track and playing. Resolves false if cancelled. */
  function waitForNext(oldKey, oldTrackTime, token, timeoutMs) {
    return new Promise((resolve) => {
      const t0 = performance.now();
      const h = setInterval(() => {
        if (token !== runToken) { clearInterval(h); resolve(false); return; }
        setMain(0); // keep the incoming track silent until its fade-in starts
        const tc = getTrackClock();
        const t = tc ? tc.time : video.currentTime;
        const moved = currentKey() !== oldKey || t < oldTrackTime - 2;
        if (moved && !video.paused && t > 0.05 && t < 8) {
          log('next track playing in', Math.round(performance.now() - t0), 'ms');
          clearInterval(h); resolve(true);
        } else if (performance.now() - t0 > timeoutMs) {
          log('waitForNext timed out after', timeoutMs, 'ms');
          clearInterval(h); resolve(true); // carry on; fade-in still restores the level
        }
      }, 25);
    });
  }

  async function doBlend(token, key, d) {
    const tp = tail;
    const tc0 = getTrackClock(key);
    const oldTrackTime = tc0 ? tc0.time : video.currentTime;
    const trackRemSec = tc0
      ? Math.max(0, tc0.duration - tc0.time)
      : Math.max(0, video.duration - video.currentTime);
    const tailEnd = performance.now() + trackRemSec * 1000;

    if (tp.node) tp.audio.volume = Math.max(0, Math.min(1, userVolume()));
    tp.audio.playbackRate = 1;
    tp.audio.muted = false;

    // 1. Seamless 100 ms equal-power handoff from mainVideo to the synced in-memory tail.
    if (!(await ramp(100, (p) => {
      const k = X.gains(p, 'equal-power');
      setMain(k.out);
      tp.setLevel(k.in);
    }, token, tp))) return;
    setMain(0);
    tp.setLevel(1);

    // 2. Seal the in-memory tail and advance YTM to the next track.
    await tp.seal();
    if (token !== runToken) return;
    if (currentKey() === key) clickNext();
    if (!(await waitForNext(key, oldTrackTime, token, 4500))) return;

    // 3. Crossfade: outgoing in-memory tail fades out while incoming main track fades in.
    //    Capped at trackRemSec (tailEnd) so a stitched gapless MSE buffer never bleeds
    //    into a pre-appended next track!
    const curBufEnd = tp.bufferedEndAt(tp.audio.currentTime) || tp.bufferedEnd();
    const bufLeftMs = Math.max(0, (curBufEnd - tp.audio.currentTime - 0.08) * 1000);
    const estLeftMs = Math.max(0, tailEnd - performance.now());
    const limitMs = bufLeftMs > 400 ? Math.min(bufLeftMs, estLeftMs) : estLeftMs;
    const fadeMs = Math.max(600, Math.min(d.fade * 1000, limitMs));
    if (!(await ramp(fadeMs, (p) => {
      const k = X.gains(p, settings.curve);
      setMain(k.in);
      tp.setLevel(k.out);
    }, token, tp))) return;
    tp.setLevel(0);
    restoreMain();
  }

  async function doDip(token, key, d) {
    const tc0 = getTrackClock(key);
    const oldTrackTime = tc0 ? tc0.time : video.currentTime;
    if (!(await ramp(d.outSeconds * 1000, (p) => setMain(X.gains(p, settings.curve).out), token))) return;
    setMain(0);
    if (currentKey() === key) clickNext(); // otherwise it already advanced on its own
    if (!(await waitForNext(key, oldTrackTime, token, 4500))) return;
    if (!(await ramp(d.inSeconds * 1000, (p) => setMain(X.gains(p, settings.curve).in), token))) return;
    restoreMain();
  }

  async function run(kind, key, d) {
    busy = true;
    doneFor = key;
    const token = ++runToken;
    setPhase(kind);
    setReason(kind === 'blend' ? 'blending' : 'fading through');
    log(kind, key, d);
    // If the browser suspended AudioContext while idle, resume it before ramping.
    if (graph && graph.mode === 'graph' && graph.ctx.state !== 'running') {
      try { await Promise.race([graph.ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, 200))]); } catch (_) {}
    }
    try {
      if (kind === 'blend') await doBlend(token, key, d);
      else await doDip(token, key, d);
    } catch (err) {
      log('crossfade error', err);
    }
    if (token === runToken) finish();
  }
  function finish() {
    restoreMain();
    destroyTail();
    busy = false;
    setPhase('idle');
  }
  function abortRun(reason) {
    runToken++;
    log('abort:', reason);
    setReason('aborted: ' + reason);
    finish();
  }

  // ------------------------------------------------------------------- tick
  function tick() {
    attachVideo();
    if (!video) { setReason('no video element'); return; }
    if (busy) return;

    const track = resolveTrack();
    const key = track.key;
    const tc = getTrackClock(key);

    if (doneFor && (key !== doneFor || (tc && tc.time < tc.duration / 2))) {
      doneFor = null;
    }
    if (failedFor && key !== failedFor) {
      failedFor = null;
      lastTailError = null;
    }
    if (retryState.key && key !== retryState.key) {
      retryState = { key: null, count: 0, afterMs: 0 };
    }
    if (tail && (tail.key !== key || !settings.enabled)) destroyTail();
    if (!settings.enabled) { setReason('disabled'); return; }
    if (!key) { setReason('no track id'); return; }
    if (doneFor === key) { setReason('already faded this track'); return; }

    if (!tc || !Number.isFinite(tc.duration) || tc.duration <= 0 || video.ended) {
      setReason('no track duration');
      return;
    }
    if (video.paused) {
      if (tail) tail.setPlaying(false);
      setReason('paused');
      return;
    }
    if (video.seeking) {
      if (tail) tail.setPlaying(false);
      setReason('seeking');
      return;
    }
    if (adShowing()) { destroyTail(); setReason('ad showing'); return; }
    if (repeatOne()) { destroyTail(); setReason('repeat-one active'); return; }
    if (!hasNext()) { destroyTail(); setReason('no next track'); return; }

    const now = performance.now();
    if (tail) {
      const ageMs = now - tail.createdAt;
      const timedOut = !tail.ready && ageMs > 3500;
      if (tail.failed || timedOut) {
        const err = tail.error || 'prepare-timeout';
        lastTailError = err;
        destroyTail();
        const isTransient = /^(buffer-not-ready|empty-buffered|prepare-timeout)/.test(err);
        if (isTransient && (retryState.key !== key || retryState.count < 4)) {
          retryState = {
            key,
            count: retryState.key === key ? retryState.count + 1 : 1,
            afterMs: now + 400,
          };
          log('MSE tail transient error, will retry:', err, 'attempt', retryState.count);
        } else {
          log('MSE tail unusable:', err);
          failedFor = key;
        }
      }
    }

    const rawT = video.currentTime;
    const hasMainBuf = !video.buffered || video.buffered.length === 0 || bufferedEndAt(video, rawT) > rawT + 0.8;
    const preferBlend = settings.mode === 'blend' && failedFor !== key;
    const d = X.decide({
      duration: tc.duration,
      currentTime: tc.time,
      seconds: settings.seconds,
      preferBlend,
      tailUsable: !!tail && tail.usableAt(rawT),
    });

    switch (d.action) {
      case 'arm':
        if (!tail) {
          if (!hasMainBuf || now < retryState.afterMs) {
            setReason('waiting for seek buffer');
            break;
          }
          tail = new TailPlayer(key, video.currentSrc || video.src, rawT);
          setPhase('armed');
        } else {
          tail.sync(rawT, true);
        }
        setReason(tail && tail.usableAt(rawT) ? 'tail synced' : 'arming MSE tail');
        break;
      case 'blend': run('blend', key, d); break;
      case 'dip': run('dip', key, d); break;
      case 'none':
        if (tail) { destroyTail(); setPhase('idle'); }
        setReason(settings.seconds === 0 ? 'length is 0s' : tc.duration < X.MIN_TRACK_SECONDS ? 'track too short' : 'too close to end');
        break;
      default:
        if (tail) { destroyTail(); setPhase('idle'); }
        setReason('waiting for fade window');
    }
  }
  setInterval(tick, 100);
  window.addEventListener('pagehide', () => { destroyTail(); });

  // ----------------------------------------------------- player-bar button
  const BTN_ID = 'ytmxf-btn';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  function buildIcon() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '20');
    svg.setAttribute('height', '20');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of ['M2 18 C8 18 9 6 15 6 L22 6', 'M2 6 C8 6 9 18 15 18 L22 18']) {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      svg.appendChild(path);
    }
    return svg;
  }

  function ensureButton() {
    if (document.getElementById(BTN_ID)) return;
    const host = document.querySelector('ytmusic-player-bar #right-controls .right-controls-buttons');
    if (!host) return;
    const b = document.createElement('button');
    b.id = BTN_ID;
    b.type = 'button';
    b.appendChild(buildIcon());
    // Match the native player-bar icon buttons' exact size & horizontal margins
    // so spacing between volume, crossfade, repeat, and shuffle is uniform.
    const refBtn = host.querySelector('.repeat, .shuffle, .volume');
    const cs = refBtn && globalThis.getComputedStyle ? globalThis.getComputedStyle(refBtn) : null;
    const w = (cs && parseFloat(cs.width) > 0) ? cs.width : '36px';
    const h = (cs && parseFloat(cs.height) > 0) ? cs.height : '36px';
    const ml = (cs && cs.marginLeft) ? cs.marginLeft : '4px';
    const mr = (cs && cs.marginRight) ? cs.marginRight : '8px';
    b.style.cssText =
      `background:none;border:0;width:${w};height:${h};padding:0;margin:0 ${mr} 0 ${ml};cursor:pointer;` +
      'display:inline-flex;align-items:center;justify-content:center;' +
      'color:var(--ytmusic-text-primary,#fff);box-sizing:border-box;';
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      try { ext.storage.local.set({ enabled: !settings.enabled }); } catch (_) { /* ignore */ }
    });
    // Place immediately to the right of the volume/mute button so #volume-slider stays put.
    const volBtn = host.querySelector('.volume');
    if (volBtn) host.insertBefore(b, volBtn.nextSibling);
    else host.appendChild(b);
    refreshButton();
  }
  function refreshButton() {
    const b = document.getElementById(BTN_ID);
    if (!b) return;
    b.style.opacity = settings.enabled ? '1' : '0.4';
    b.title = settings.enabled
      ? `Crossfade: ${settings.seconds}s (click to turn off)`
      : 'Crossfade: off (click to turn on)';
    b.setAttribute('aria-pressed', String(!!settings.enabled));
  }
  setInterval(ensureButton, 1000);

  // ----------------------------------------------------------- popup status
  function getStatus() {
    const track = resolveTrack();
    const tc = getTrackClock(track.key);
    const rem = tc ? Math.max(0, tc.duration - tc.time) : null;
    const tailState = tail
      ? (tail.failed
        ? 'failed'
        : tail.ready
          ? (video && tail.usableAt(video.currentTime) ? 'in sync' : 'syncing')
          : 'preparing')
      : 'standby';
    return {
      phase,
      reason: lastReason,
      audio: graph ? graph.mode : graphTried ? 'volume' : 'pending',
      tail: tailState,
      tailError: tail && tail.error != null ? String(tail.error) : lastTailError,
      tailKB: tail ? tail.tailKB : 0,
      failedForThisTrack: !!failedFor && failedFor === track.key,
      trackId: track.id,
      trackIdSource: track.source,
      clockSource: tc ? tc.source : 'none',
      remaining: rem !== null ? +rem.toFixed(1) : null,
      hasNext: hasNext(),
      repeatOne: repeatOne(),
      adShowing: adShowing(),
    };
  }

  function logSnapshot(label) {
    log(label, JSON.stringify({ url: location.href, settings, status: getStatus() }));
  }

  async function buildDebugReport() {
    const src = video ? (video.currentSrc || video.src || '') : '';
    const vBuf = [];
    if (video && video.buffered) {
      try {
        for (let i = 0; i < video.buffered.length; i++) {
          vBuf.push([+video.buffered.start(i).toFixed(1), +video.buffered.end(i).toFixed(1)]);
        }
      } catch (_) { /* ignore */ }
    }
    const mseProbe = src ? await mseCall('probe', { src }, 1000) : { ok: false, reason: 'no-video-src' };
    return {
      url: location.href,
      settings,
      status: getStatus(),
      clocks: {
        track: getTrackClock(),
        mp: readMpClock(),
        ui: readUiClock(),
      },
      video: video ? {
        t: +video.currentTime.toFixed(2),
        d: Number.isFinite(video.duration) ? +video.duration.toFixed(2) : null,
        paused: video.paused,
        seeking: !!video.seeking,
        vol: +video.volume.toFixed(3),
        srcPrefix: src.slice(0, 32),
        buffered: vBuf,
      } : null,
      ctxState: graph && graph.ctx ? graph.ctx.state : null,
      mseProbe,
      events: eventLog.slice(-40),
    };
  }

  try {
    ext.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === 'ytmxf-status') {
        return Promise.resolve(getStatus());
      }
      if (msg && msg.type === 'ytmxf-log') {
        return buildDebugReport();
      }
      return undefined;
    });
  } catch (_) { /* ignore */ }

  // Test hook (no effect in the browser unless a test sets it up).
  if (globalThis.__ytmxfTestHook) {
    globalThis.__ytmxfTestHook({
      tick,
      resolveTrack,
      getState: () => ({ phase, busy, tail, graph, lastReason, lastTailError }),
    });
  }
})();
