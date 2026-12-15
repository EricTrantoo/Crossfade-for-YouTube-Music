'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const FakeTimers = require('@sinonjs/fake-timers');

const SRC = path.join(__dirname, '..', 'src');
const X = require(path.join(SRC, 'fade.js'));
const FADE_JS = fs.readFileSync(path.join(SRC, 'fade.js'), 'utf8');
const CONTENT_JS = fs.readFileSync(path.join(SRC, 'content.js'), 'utf8');

// ----------------------------------------------------------- pure helpers
test('gains: equal power keeps constant power and hits the endpoints', () => {
  for (let p = 0; p <= 1.0001; p += 0.05) {
    const g = X.gains(p, 'equal-power');
    assert.ok(Math.abs(g.out ** 2 + g.in ** 2 - 1) < 1e-9);
  }
  assert.deepStrictEqual(X.gains(0, 'equal-power'), { out: 1, in: 0 });
  assert.ok(Math.abs(X.gains(1, 'equal-power').out) < 1e-9);
  assert.deepStrictEqual(X.gains(0.25, 'linear'), { out: 0.75, in: 0.25 });
  assert.deepStrictEqual(X.gains(-3, 'linear'), { out: 1, in: 0 });
});

test('fadeLength: capped, skips short tracks and zero', () => {
  assert.strictEqual(X.fadeLength(200, 6), 6);
  assert.strictEqual(X.fadeLength(200, 99), 12);
  assert.strictEqual(X.fadeLength(200, 0), 0);
  assert.strictEqual(X.fadeLength(10, 6), 0);
  assert.strictEqual(X.fadeLength(NaN, 6), 0);
  assert.strictEqual(X.fadeLength(18, 12), 6); // never more than a third of the track
});

test('decide: wait -> arm -> blend / dip', () => {
  const base = { duration: 200, seconds: 6, preferBlend: true, tailUsable: false };
  assert.strictEqual(X.decide({ ...base, currentTime: 100 }).action, 'wait');
  assert.strictEqual(X.decide({ ...base, currentTime: 191 }).action, 'arm');        // 9s left (<=9.5)
  assert.strictEqual(X.decide({ ...base, currentTime: 195 }).action, 'arm');        // in window, tail not synced yet
  const b = X.decide({ ...base, currentTime: 194.5, tailUsable: true });
  assert.strictEqual(b.action, 'blend');
  assert.ok(Math.abs(b.fade - 5.5) < 1e-9);
  const dip = X.decide({ ...base, currentTime: 197.2 });                            // 2.8s left <= 3
  assert.strictEqual(dip.action, 'dip');
  assert.ok(Math.abs(dip.outSeconds - 2.6) < 1e-9 && dip.inSeconds === 3);
  assert.strictEqual(X.decide({ ...base, currentTime: 199.7 }).action, 'none');     // too late
  assert.strictEqual(X.decide({ ...base, preferBlend: false, currentTime: 191 }).action, 'wait');
  assert.strictEqual(X.decide({ ...base, seconds: 0, currentTime: 195 }).action, 'none');
});

test('MSE helpers: WebM/MP4 init & cluster detection, range diff, tail slicing, sync rate', () => {
  // WebM EBML header & Cluster ID
  assert.strictEqual(X.isInitChunk(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f])), true);
  assert.strictEqual(X.isClusterBoundary(new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x22])), true);
  assert.strictEqual(X.isClusterBoundary(new Uint8Array([0xe1, 0xb1, 0x6a, 0x5d])), false);
  // MP4 ftyp / moov / moof (including moof preceded by a prft/emsg box)
  assert.strictEqual(X.isInitChunk(new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70])), true);
  assert.strictEqual(X.isClusterBoundary(new Uint8Array([0, 0, 0, 24, 0x6d, 0x6f, 0x6f, 0x66])), true);
  // 12-byte prft box followed by moof box at offset 12
  const prftThenMoof = new Uint8Array([
    0, 0, 0, 12, 0x70, 0x72, 0x66, 0x74, 0, 0, 0, 0,
    0, 0, 0, 16, 0x6d, 0x6f, 0x6f, 0x66, 0, 0, 0, 0,
  ]);
  assert.strictEqual(X.isClusterBoundary(prftThenMoof), true);

  // Buffered range diff
  assert.deepStrictEqual(X.diffBufferedRanges([[0, 10]], [[0, 12.5]]), [10, 12.5]);
  assert.deepStrictEqual(X.diffBufferedRanges([[0, 10]], [[0, 10], [20, 25]]), [20, 25]);

  // Tail index walks back to nearest cluster boundary across streamed sub-chunks
  const chunks = [
    { start: 0, end: 2.5, boundary: true },
    { start: 2.5, end: 10, boundary: false },
    { start: 10, end: 12, boundary: true },
    { start: 12, end: 15, boundary: false },
    { start: 15, end: 20, boundary: false },
  ];
  assert.strictEqual(X.selectTailIndex(chunks, 14), 2);
  assert.strictEqual(X.selectTailIndex(chunks, 1), 0);

  // Micro-sync playbackRate nudges gently and locks within ±15 ms
  assert.strictEqual(X.syncPlaybackRate(0.01), 1);
  assert.ok(X.syncPlaybackRate(0.05) < 1 && X.syncPlaybackRate(0.05) >= 0.94);
  assert.ok(X.syncPlaybackRate(-0.05) > 1 && X.syncPlaybackRate(-0.05) <= 1.06);
  assert.strictEqual(X.syncPlaybackRate(1), 0.94);
  assert.strictEqual(X.syncPlaybackRate(-1), 1.06);
});

test('URL & thumbnail video ID extraction', () => {
  assert.strictEqual(X.videoIdFromUrl('https://music.youtube.com/watch?v=abc&list=x'), 'abc');
  assert.strictEqual(X.videoIdFromUrl('https://youtu.be/dQw4w9WgXcQ?t=10'), 'dQw4w9WgXcQ');
  assert.strictEqual(X.videoIdFromUrl('https://www.youtube.com/embed/dQw4w9WgXcQ?enablejsapi=1'), 'dQw4w9WgXcQ');
  assert.strictEqual(X.videoIdFromUrl('https://music.youtube.com/playlist?list=PL123'), null);
  assert.strictEqual(X.videoIdFromThumb('https://i.ytimg.com/vi/dQw4w9WgXcQ/sddefault.jpg'), 'dQw4w9WgXcQ');
  assert.strictEqual(X.videoIdFromThumb('https://i.ytimg.com/vi_webp/dQw4w9WgXcQ/maxresdefault.webp'), 'dQw4w9WgXcQ');
  assert.strictEqual(X.videoIdFromThumb('https://lh3.googleusercontent.com/abc123'), null);
  assert.strictEqual(X.parseClockText('2:54'), 174);
  assert.strictEqual(X.parseClockText('1:02:05'), 3725);
  assert.deepStrictEqual(X.parseTimeInfo('2:54 / 3:00'), { time: 174, duration: 180 });
  assert.strictEqual(X.parseTimeInfo('bad'), null);
});

// ------------------------------------------------- page simulation harness
function makeWorld({
  duration = 200,
  startAt = 190,
  mseMode = 'ok', // 'ok' | 'drm' | 'no-buffer' | 'silent'
  audioContext = true, // true | false | 'suspended'
  settings = {},
  ads = false,
} = {}) {
  const dom = new JSDOM(
    `<!doctype html><body>
       <ytmusic-player><video></video></ytmusic-player>
       <ytmusic-player-bar repeat-mode="NONE">
         <div id="right-controls"><div class="right-controls-buttons"></div></div>
         <button class="next-button"></button>
       </ytmusic-player-bar>
     </body>`,
    { url: 'https://music.youtube.com/watch?v=AAA', runScripts: 'outside-only', pretendToBeVisual: false }
  );
  const w = dom.window;
  const clock = FakeTimers.withGlobal(w).install({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'],
  });

  // ---- fake <video>
  const v = w.document.querySelector('video');
  const vs = { t: startAt, d: duration, paused: false, vol: 0.8, src: 'blob:https://music.youtube.com/track-aaa' };
  Object.defineProperties(v, {
    currentTime: { get: () => vs.t, set: (x) => { vs.t = x; }, configurable: true },
    duration: { get: () => vs.d, configurable: true },
    paused: { get: () => vs.paused, configurable: true },
    ended: { get: () => false, configurable: true },
    currentSrc: { get: () => vs.src, configurable: true },
    volume: { get: () => vs.vol, set: (x) => { vs.vol = x; vs.volumeWrites = (vs.volumeWrites || 0) + 1; }, configurable: true },
  });

  // ---- web audio stub (tracks separate mainGain and tailGain nodes!)
  const makeGain = () => ({
    gain: { value: 1, setTargetAtTime(x) { this.value = x; }, cancelScheduledValues() {}, setValueAtTime(x) { this.value = x; } },
    connect() {},
    disconnect() { this.disconnected = true; },
  });
  const mainGain = makeGain();
  const tailGain = makeGain();
  const audioLog = { closed: 0, gainsCreated: 0 };
  if (audioContext === 'suspended') {
    w.AudioContext = class {
      constructor() { this.state = 'suspended'; this.currentTime = 0; this.destination = {}; }
      resume() { return new Promise(() => {}); }
      close() { audioLog.closed++; return Promise.resolve(); }
      createMediaElementSource() { throw new Error('must not attach while suspended'); }
      createGain() { throw new Error('must not create gain while suspended'); }
    };
  } else if (audioContext) {
    w.AudioContext = class {
      constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; }
      resume() { return Promise.resolve(); }
      close() { audioLog.closed++; return Promise.resolve(); }
      createMediaElementSource() { return { connect() {}, disconnect() {} }; }
      createGain() { return audioLog.gainsCreated++ === 0 ? mainGain : tailGain; }
    };
  }

  // ---- browser.* stub
  w.browser = {
    storage: {
      local: { get: () => Promise.resolve({ enabled: true, seconds: 6, curve: 'equal-power', mode: 'blend', debug: false, ...settings }), set() {} },
      onChanged: { addListener() {} },
    },
    runtime: { onMessage: { addListener() {} } },
  };

  // ---- skip button: advances to track BBB after a load delay
  const log = { clicks: [], mseCmds: [], tailCreated: 0, tailCleaned: 0, tailSealed: 0 };
  const btn = w.document.querySelector('.next-button');
  btn.addEventListener('click', () => {
    log.clicks.push(clock.now);
    w.history.pushState({}, '', '/watch?v=BBB');
    vs.t = 0; vs.d = 180;
    vs.src = 'blob:https://music.youtube.com/track-bbb';
    vs.paused = true;
    w.setTimeout(() => { vs.paused = false; v.dispatchEvent(new w.Event('playing')); }, 400);
  });
  if (ads) w.document.body.classList.add('ad-showing');

  // ---- fake MAIN-world MSE hook responding to mse-req messages
  const tailState = { el: null, t: 0, paused: true, vol: 0, rate: 1, bufStart: 0, bufEnd: 0 };
  w.addEventListener('message', (e) => {
    const m = e.data;
    if (!m || m.__ytmxf !== 'mse-req') return;
    log.mseCmds.push({ at: clock.now, cmd: m.cmd, fromTime: m.fromTime });
    if (mseMode === 'silent') return;
    const reply = (res) => {
      w.setTimeout(() => {
        w.dispatchEvent(new w.MessageEvent('message', {
          origin: w.location.origin,
          data: { __ytmxf: 'mse-res', reqId: m.reqId, res },
        }));
      }, 20);
    };
    if (m.cmd === 'prepare') {
      if (mseMode === 'drm') { reply({ ok: false, reason: 'drm' }); return; }
      if (mseMode === 'no-buffer') { reply({ ok: false, reason: 'no-mse-entry' }); return; }
      log.tailCreated++;
      const el = w.document.createElement('audio');
      el.id = 'ytmxf-tail-audio';
      tailState.el = el;
      tailState.bufStart = Math.max(0, m.fromTime - 2);
      tailState.bufEnd = vs.d;
      tailState.t = m.fromTime;
      tailState.paused = true;
      tailState.vol = 0;
      tailState.rate = 1;
      Object.defineProperties(el, {
        currentTime: { get: () => tailState.t, set: (x) => { tailState.t = x; }, configurable: true },
        paused: { get: () => tailState.paused, configurable: true },
        volume: { get: () => tailState.vol, set: (x) => { tailState.vol = x; }, configurable: true },
        playbackRate: { get: () => tailState.rate, set: (x) => { tailState.rate = x; }, configurable: true },
        buffered: {
          get: () => ({ length: 1, start: () => tailState.bufStart, end: () => tailState.bufEnd }),
          configurable: true,
        },
      });
      el.play = () => { tailState.paused = false; return Promise.resolve(); };
      el.pause = () => { tailState.paused = true; };
      w.document.body.appendChild(el);
      reply({ ok: true, id: 'ytmxf-tail-audio', mime: 'audio/webm; codecs="opus"', buffered: [[tailState.bufStart, tailState.bufEnd]], tailKB: 180 });
    } else if (m.cmd === 'seal') {
      log.tailSealed++;
      reply({ ok: true, buffered: [[tailState.bufStart, tailState.bufEnd]] });
    } else if (m.cmd === 'cleanup') {
      if (tailState.el) {
        log.tailCleaned++;
        tailState.paused = true;
        tailState.el.remove();
        tailState.el = null;
      }
      reply({ ok: true });
    }
  });

  let hook = null;
  w.__ytmxfTestHook = (h) => { hook = h; };
  w.eval(FADE_JS);
  w.eval(CONTENT_JS);

  // ---- timeline driver
  const samples = [];
  function advance(ms) {
    for (let i = 0; i < ms / 20; i++) {
      clock.tick(20);
      if (!vs.paused) vs.t += 0.02;
      if (tailState.el && !tailState.paused) {
        tailState.t = Math.min(tailState.bufEnd, tailState.t + 0.02 * tailState.rate);
      }
      const mainLevel = audioContext === true ? mainGain.gain.value : vs.vol / 0.8;
      const tailLevel = tailState.el && !tailState.paused
        ? (audioContext === true ? tailGain.gain.value * (tailState.vol / 0.8) : tailState.vol / 0.8)
        : 0;
      samples.push({
        at: clock.now,
        id: new w.URL(w.location.href).searchParams.get('v'),
        main: mainLevel,
        tail: tailLevel,
      });
    }
  }
  return { w, v, vs, clock, log, advance, samples, mainGain, tailGain, audioLog, tailState, btn, dom, getHook: () => hook };
}

async function flush(world, ms = 0) {
  await new Promise((r) => setImmediate(r));
  if (ms) world.advance(ms);
  await new Promise((r) => setImmediate(r));
}

test('MSE blend: tail prepared, synced, sealed, next track fades in with equal power, cleaned up', async () => {
  const world = makeWorld();
  await flush(world, 400);
  for (let i = 0; i < 65; i++) await flush(world, 250); // ~16s of playback
  const { log, samples, w } = world;

  assert.strictEqual(log.tailCreated, 1, 'exactly one in-memory tail created');
  assert.strictEqual(log.tailSealed, 1, 'tail sealed before clickNext');
  assert.strictEqual(log.clicks.length, 1, 'next clicked exactly once');
  assert.strictEqual(log.tailCleaned, 1, 'tail cleaned up afterwards');
  assert.strictEqual(w.document.getElementById('ytmxf-tail-audio'), null);

  // Overlap: BOTH tail (old track) and main (new track BBB) are simultaneously audible
  const overlap = samples.filter((s) => s.id === 'BBB' && s.main > 0.3 && s.tail > 0.3);
  assert.ok(overlap.length > 40, `overlap samples: ${overlap.length}`);
  // Equal-power sanity: combined power stays close to 1.0
  const cross = samples.filter((s) => s.id === 'BBB' && s.main > 0.05 && s.tail > 0.05);
  for (const s of cross) {
    const power = s.main ** 2 + s.tail ** 2;
    assert.ok(power > 0.7 && power < 1.25, `power ${power.toFixed(2)} at ${s.at}`);
  }
  // Incoming track silent until playing
  const gap = samples.filter((s) => s.id === 'BBB' && s.at > log.clicks[0] && s.at < log.clicks[0] + 350);
  assert.ok(gap.every((s) => s.main < 0.05), 'incoming track silent until it is playing');
  // End state: full level, tail silent
  const last = samples[samples.length - 1];
  assert.ok(Math.abs(last.main - 1) < 0.01 && last.tail === 0);
});

test('MSE blend works in volume fallback mode (no AudioContext) and restores volume', async () => {
  const world = makeWorld({ audioContext: false });
  await flush(world, 400);
  for (let i = 0; i < 65; i++) await flush(world, 250);
  const overlap = world.samples.filter((s) => s.id === 'BBB' && s.main > 0.3 && s.tail > 0.3);
  assert.ok(overlap.length > 40, 'true overlap still happens in volume fallback mode');
  assert.strictEqual(world.log.clicks.length, 1);
  assert.ok(Math.abs(world.vs.vol - 0.8) < 1e-9, `volume restored to ${world.vs.vol}`);
});

test('dip fallback: DRM / no MSE buffer -> fade out, skip, fade in; no tail audio', async () => {
  const world = makeWorld({ mseMode: 'drm' });
  await flush(world, 400);
  for (let i = 0; i < 65; i++) await flush(world, 250);
  const { log, samples } = world;
  assert.strictEqual(log.clicks.length, 1);
  assert.ok(samples.every((s) => s.tail === 0), 'tail never audible');
  assert.strictEqual(world.getHook().getState().lastTailError, null); // cleared after track switch
  const mid = samples.find((s) => s.at >= log.clicks[0] - 1500);
  assert.ok(mid.main < 0.75 && mid.main > 0.2, `mid-fade level ${mid.main}`);
  assert.ok(Math.abs(samples[samples.length - 1].main - 1) < 0.01);
});

test('MSE hook silent (timeout) -> falls back cleanly to dip, no stuck state', async () => {
  const world = makeWorld({ mseMode: 'silent' });
  await flush(world, 400);
  for (let i = 0; i < 75; i++) await flush(world, 250);
  assert.strictEqual(world.log.clicks.length, 1);
  assert.ok(Math.abs(world.samples[world.samples.length - 1].main - 1) < 0.01);
});

test('suspended AudioContext whose resume() hangs falls back cleanly to volume mode', async () => {
  const world = makeWorld({ audioContext: 'suspended', mseMode: 'no-buffer' });
  await flush(world, 600);
  assert.ok(world.audioLog.closed >= 1, 'suspended AudioContext closed after timeout');
  for (let i = 0; i < 65; i++) await flush(world, 250);
  assert.strictEqual(world.log.clicks.length, 1);
  assert.ok(Math.abs(world.vs.vol - 0.8) < 1e-9);
});

test('disabled: nothing happens', async () => {
  const world = makeWorld({ settings: { enabled: false } });
  await flush(world, 400);
  for (let i = 0; i < 60; i++) await flush(world, 250);
  assert.strictEqual(world.log.clicks.length, 0);
  assert.strictEqual(world.log.tailCreated, 0);
});

test('seconds = 0 behaves like Spotify "off": no crossfade, no tail', async () => {
  const world = makeWorld({ settings: { seconds: 0 } });
  await flush(world, 400);
  for (let i = 0; i < 60; i++) await flush(world, 250);
  assert.strictEqual(world.log.clicks.length, 0);
  assert.strictEqual(world.log.tailCreated, 0);
});

test('ads showing: no crossfade', async () => {
  const world = makeWorld({ ads: true });
  await flush(world, 400);
  for (let i = 0; i < 60; i++) await flush(world, 250);
  assert.strictEqual(world.log.clicks.length, 0);
  assert.strictEqual(world.log.tailCreated, 0);
});

test('pausing mid-fade aborts cleanly and restores full level', async () => {
  const world = makeWorld();
  await flush(world, 400);
  let guard = 0;
  while (world.log.clicks.length === 0 && guard++ < 200) await flush(world, 250);
  await flush(world, 1200);
  world.vs.paused = true;
  await flush(world, 2000);
  assert.strictEqual(world.log.tailCleaned, 1);
  assert.ok(Math.abs(world.mainGain.gain.value - 1) < 0.01, 'level restored');
  world.vs.paused = false;
  await flush(world, 2500);
  assert.strictEqual(world.log.clicks.length, 1);
});

test('manual seek into the last seconds still crossfades without double-skipping', async () => {
  const world = makeWorld({ startAt: 100 });
  await flush(world, 400);
  world.vs.t = 197.5;
  for (let i = 0; i < 50; i++) await flush(world, 250);
  assert.strictEqual(world.log.clicks.length, 1);
  assert.ok(Math.abs(world.samples[world.samples.length - 1].main - 1) < 0.01);
});

test('short tracks are left alone', async () => {
  const world = makeWorld({ duration: 12, startAt: 0 });
  await flush(world, 400);
  for (let i = 0; i < 50; i++) await flush(world, 250);
  assert.strictEqual(world.log.clicks.length, 0);
});

test('non-watch URL (playlist page) resolves track from #movie_player API and blends', async () => {
  const world = makeWorld();
  const { w, btn, vs } = world;
  w.history.pushState({}, '', '/playlist?list=PL_TEST');
  let activeId = 'KaEoNo1oE3A';
  const mp = w.document.createElement('div');
  mp.id = 'movie_player';
  mp.getVideoData = () => ({ video_id: activeId });
  w.document.querySelector('ytmusic-player').appendChild(mp);
  btn.addEventListener('click', () => {
    activeId = 'NQl0-daQNhg';
    w.history.pushState({}, '', '/playlist?list=PL_TEST');
  });

  await flush(world, 400);
  for (let i = 0; i < 65; i++) await flush(world, 250);

  assert.strictEqual(world.log.tailCreated, 1, 'MSE tail created on playlist URL (even for Error-150 track)');
  assert.strictEqual(world.log.clicks.length, 1, 'clicked next once');
  assert.strictEqual(world.log.tailCleaned, 1, 'tail cleaned up');
  assert.strictEqual(vs.d, 180, 'advanced to next track');
});

test('non-watch URL with thumbnail /vi/<id>/ resolves track when #movie_player unavailable', async () => {
  const world = makeWorld();
  const { w } = world;
  w.history.pushState({}, '', '/');
  const img = w.document.createElement('img');
  img.className = 'image';
  img.src = 'https://i.ytimg.com/vi/AbCdEfGhIjK/sddefault.jpg';
  w.document.querySelector('ytmusic-player-bar').appendChild(img);

  await flush(world, 200);
  assert.deepStrictEqual({ ...world.getHook().resolveTrack() }, {
    id: 'AbCdEfGhIjK',
    source: 'thumbnail',
    key: 'AbCdEfGhIjK',
  });
});

test('non-watch URL with title-only fallback still completes MSE blend', async () => {
  const world = makeWorld();
  const { w, btn } = world;
  w.history.pushState({}, '', '/library/music');
  const title = w.document.createElement('div');
  title.className = 'title';
  title.textContent = 'Song One';
  w.document.querySelector('ytmusic-player-bar').appendChild(title);
  btn.addEventListener('click', () => {
    title.textContent = 'Song Two';
    w.history.pushState({}, '', '/library/music');
  });

  await flush(world, 400);
  for (let i = 0; i < 65; i++) await flush(world, 250);

  assert.strictEqual(world.log.tailCreated, 1, 'MSE tail works even with title-only track key');
  assert.strictEqual(world.log.clicks.length, 1);
  assert.ok(Math.abs(world.samples[world.samples.length - 1].main - 1) < 0.01);
});

test('player-bar crossfade button is placed immediately after .volume button', async () => {
  const world = makeWorld();
  const host = world.w.document.querySelector('.right-controls-buttons');
  const vol = world.w.document.createElement('button');
  vol.className = 'volume';
  const rep = world.w.document.createElement('button');
  rep.className = 'repeat';
  host.appendChild(vol);
  host.appendChild(rep);
  await flush(world, 1200);
  const children = [...host.children];
  assert.strictEqual(children[0], vol, 'volume stays first (next to volume slider)');
  assert.strictEqual(children[1].id, 'ytmxf-btn', 'crossfade button immediately right of volume');
  assert.strictEqual(children[2], rep, 'repeat follows after crossfade button');
});

test('scrubbing straight into fade window waits for seek buffer and still blends', async () => {
  const world = makeWorld({ startAt: 10 });
  const { v, vs, w } = world;
  // Simulate YTM initially only having [0..25] buffered, then downloading [188..200] 500ms after scrub
  let mainRanges = [[0, 25]];
  let seeking = false;
  Object.defineProperties(v, {
    seeking: { get: () => seeking, configurable: true },
    buffered: {
      get: () => ({
        length: mainRanges.length,
        start: (i) => mainRanges[i][0],
        end: (i) => mainRanges[i][1],
      }),
      configurable: true,
    },
  });

  await flush(world, 400);
  // User scrubs directly to 192s (8s left, inside arm window) while only [0..25] is buffered
  seeking = true;
  vs.t = 192;
  await flush(world, 300); // seeking -> must NOT fail or blacklist
  seeking = false;
  await flush(world, 300); // still waiting for seek buffer ([0..25] doesn't cover 192) -> must NOT blacklist
  assert.strictEqual(world.log.tailCreated, 0, 'waits until seek range is buffered');

  // Seek range arrives!
  mainRanges = [[0, 25], [188, 200]];
  for (let i = 0; i < 65; i++) await flush(world, 250);

  assert.strictEqual(world.log.tailCreated, 1, 'tail created once seek buffer arrived');
  assert.strictEqual(world.log.clicks.length, 1, 'blended after scrub');
  const overlap = world.samples.filter((s) => s.id === 'BBB' && s.main > 0.3 && s.tail > 0.3);
  assert.ok(overlap.length > 20, `true overlap after scrub: ${overlap.length} samples`);
  assert.ok(Math.abs(world.samples[world.samples.length - 1].main - 1) < 0.01);
});

test('two consecutive songs (AAA -> BBB -> CCC) both complete full MSE blends', async () => {
  const world = makeWorld({ duration: 200, startAt: 191 });
  const { w, vs, btn } = world;
  // Override click handler so click 1 -> BBB (180s) and click 2 -> CCC (180s)
  let trackIdx = 0;
  const ids = ['AAA', 'BBB', 'CCC'];
  const cloneBtn = btn.cloneNode(true);
  btn.replaceWith(cloneBtn);
  cloneBtn.addEventListener('click', () => {
    world.log.clicks.push(world.clock.now);
    trackIdx++;
    w.history.pushState({}, '', '/watch?v=' + ids[trackIdx]);
    vs.t = 0;
    vs.d = 180;
    vs.src = 'blob:https://music.youtube.com/track-' + ids[trackIdx];
    vs.paused = true;
    w.setTimeout(() => { vs.paused = false; world.v.dispatchEvent(new w.Event('playing')); }, 350);
  });

  // Song 1 (AAA -> BBB)
  await flush(world, 400);
  for (let i = 0; i < 60; i++) await flush(world, 250);
  assert.strictEqual(world.log.clicks.length, 1, 'song 1 blended into BBB');
  assert.strictEqual(world.log.tailCreated, 1);

  // User skips near the end of Song 2 (BBB -> CCC)
  vs.t = 171;
  for (let i = 0; i < 60; i++) await flush(world, 250);
  assert.strictEqual(world.log.clicks.length, 2, 'song 2 blended into CCC');
  assert.strictEqual(world.log.tailCreated, 2, 'second MSE tail created cleanly');
  assert.strictEqual(world.log.tailCleaned, 2, 'second MSE tail cleaned up');
  const overlap2 = world.samples.filter((s) => s.id === 'CCC' && s.main > 0.3 && s.tail > 0.3);
  assert.ok(overlap2.length > 30, `song 2 true overlap samples: ${overlap2.length}`);
});

test('transient buffer-not-ready error retries after cooldown instead of blacklisting track', async () => {
  const world = makeWorld({ startAt: 191 });
  let prepareAttempts = 0;
  // Intercept first prepare call and make it return transient buffer-not-ready
  const origPost = world.w.postMessage.bind(world.w);
  world.w.postMessage = function (msg, origin) {
    if (msg && msg.__ytmxf === 'mse-req' && msg.cmd === 'prepare' && ++prepareAttempts === 1) {
      world.w.setTimeout(() => {
        world.w.dispatchEvent(new world.w.MessageEvent('message', {
          origin: world.w.location.origin,
          data: { __ytmxf: 'mse-res', reqId: msg.reqId, res: { ok: false, reason: 'buffer-not-ready' } },
        }));
      }, 20);
      return;
    }
    return origPost(msg, origin);
  };

  await flush(world, 400);
  for (let i = 0; i < 65; i++) await flush(world, 250);

  assert.strictEqual(prepareAttempts, 2, 'retried prepare after transient buffer-not-ready');
  assert.strictEqual(world.log.tailCreated, 1, 'second attempt succeeded');
  assert.strictEqual(world.log.clicks.length, 1, 'completed blend after retry');
  const overlap = world.samples.filter((s) => s.id === 'BBB' && s.main > 0.3 && s.tail > 0.3);
  assert.ok(overlap.length > 30, `overlap after retry: ${overlap.length}`);
});

test('YouTube Premium stitched gapless MSE timeline (cumulative video.t/d > track duration) blends at true track end', async () => {
  // Exact reproduction of R-hYM3BqTbA: raw MSE timeline is at 783..807.9 (with 13.2s of
  // next track pre-stitched!), while the current 180s track starts at offset 614.7 and ends at 794.7!
  const world = makeWorld({ duration: 807.9, startAt: 783.0 });
  const { w, vs, btn } = world;
  let trackOffset = 614.7;
  let trackDur = 180.0;
  let activeId = 'R-hYM3BqTbA';

  const mp = w.document.createElement('div');
  mp.id = 'movie_player';
  mp.getVideoData = () => ({ video_id: activeId });
  mp.getCurrentTime = () => Math.max(0, vs.t - trackOffset);
  mp.getDuration = () => trackDur;
  w.document.querySelector('ytmusic-player').appendChild(mp);

  // Override next button to keep raw video.currentTime on the stitched timeline (795s, NOT reset to 0!)
  const cloneBtn = btn.cloneNode(true);
  btn.replaceWith(cloneBtn);
  cloneBtn.addEventListener('click', () => {
    world.log.clicks.push(world.clock.now);
    activeId = 'NEXT_STITCHED';
    trackOffset = 795.0;
    trackDur = 210.0;
    vs.t = 795.0; // stays high on stitched MSE timeline!
    vs.d = 1005.0;
    vs.paused = true;
    w.setTimeout(() => { vs.paused = false; world.v.dispatchEvent(new w.Event('playing')); }, 300);
  });

  await flush(world, 400);
  for (let i = 0; i < 80; i++) await flush(world, 250);

  assert.strictEqual(world.log.tailCreated, 1, 'armed MSE tail at true track window (not 19s late)');
  assert.strictEqual(world.log.clicks.length, 1, 'clicked next at true 6s track remaining');
  // Click should happen around raw 788.7s (~5.7s after startAt 783.0), NOT at 801.9s!
  const clickElapsedSec = (world.log.clicks[0] - world.samples[0].at) / 1000;
  assert.ok(clickElapsedSec > 5.0 && clickElapsedSec < 7.0, `click happened at +${clickElapsedSec.toFixed(2)}s`);
  assert.strictEqual(world.log.tailCleaned, 1, 'cleaned up tail after blend');
  assert.ok(Math.abs(world.samples[world.samples.length - 1].main - 1) < 0.01, 'main level restored');
});

test('stitched timeline falls back to #progress-bar when #movie_player duration is also cumulative', async () => {
  const world = makeWorld({ duration: 807.9, startAt: 783.0 });
  const { w, vs, btn } = world;
  let trackOffset = 614.7;
  let trackDur = 180;
  let activeId = 'R-hYM3BqTbA';

  // #movie_player reports cumulative duration (807.9), while #progress-bar shows true 180s track!
  const mp = w.document.createElement('div');
  mp.id = 'movie_player';
  mp.getVideoData = () => ({ video_id: activeId });
  mp.getCurrentTime = () => vs.t;
  mp.getDuration = () => vs.d;
  w.document.querySelector('ytmusic-player').appendChild(mp);

  const pb = w.document.createElement('div');
  pb.id = 'progress-bar';
  pb.getAttribute = (name) => {
    if (name === 'aria-valuemax') return String(trackDur);
    if (name === 'aria-valuenow') return String(Math.floor(Math.max(0, vs.t - trackOffset)));
    return null;
  };
  w.document.querySelector('ytmusic-player-bar').appendChild(pb);

  const cloneBtn = btn.cloneNode(true);
  btn.replaceWith(cloneBtn);
  cloneBtn.addEventListener('click', () => {
    world.log.clicks.push(world.clock.now);
    activeId = 'NEXT_UI_CLOCK';
    trackOffset = 795.0;
    trackDur = 210;
    vs.t = 795.0;
    vs.d = 1005.0;
    vs.paused = true;
    w.setTimeout(() => { vs.paused = false; world.v.dispatchEvent(new w.Event('playing')); }, 300);
  });

  await flush(world, 400);
  for (let i = 0; i < 80; i++) await flush(world, 250);

  assert.strictEqual(world.log.tailCreated, 1, 'armed via #progress-bar anchored clock');
  assert.strictEqual(world.log.clicks.length, 1, 'clicked next at true track end');
  const clickElapsedSec = (world.log.clicks[0] - world.samples[0].at) / 1000;
  assert.ok(clickElapsedSec > 5.0 && clickElapsedSec < 7.0, `click happened at +${clickElapsedSec.toFixed(2)}s`);
  assert.strictEqual(world.log.tailCleaned, 1);
  assert.ok(Math.abs(world.samples[world.samples.length - 1].main - 1) < 0.01);
});
