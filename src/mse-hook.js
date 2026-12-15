/*
 * MAIN-world document_start hook for YouTube Music MSE audio tail capture.
 *
 * Intercepts audio MediaSource buffers (Opus/AAC, unencrypted) as YouTube Music
 * downloads them ahead of playback, keeping a small rolling window in RAM.
 * Handles repeated/ABR init segments, combined init+media chunks, discontinuous
 * seek buffers, and live forwarding of newly arriving tail chunks.
 */
(() => {
  'use strict';
  if (globalThis.__ytmxfMseHooked) return;
  globalThis.__ytmxfMseHooked = true;

  const TAIL_ID = 'ytmxf-tail-audio';
  const MAX_BYTES = 12 * 1024 * 1024; // 12 MB rolling cap (~10 min of 160 kbps Opus)
  const MAX_URLS = 64;

  const origCreateObjectURL = URL.createObjectURL.bind(URL);
  const origRevokeObjectURL = URL.revokeObjectURL.bind(URL);
  const origAddSourceBuffer = typeof MediaSource !== 'undefined' ? MediaSource.prototype.addSourceBuffer : null;
  const origProtoAppend = typeof SourceBuffer !== 'undefined' ? SourceBuffer.prototype.appendBuffer : null;
  if (!origAddSourceBuffer || !origProtoAppend) return;

  const msByUrl = new Map();       // blobUrl -> MediaSource
  const audioByMs = new WeakMap(); // MediaSource -> entry
  const entryBySb = new WeakMap(); // SourceBuffer -> entry
  let activeTail = null;

  function bytesEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function hasMp4Box(b, targets) {
    if (!b || b.length < 8) return false;
    let off = 0;
    for (let step = 0; step < 8 && off + 8 <= b.length; step++) {
      let size = ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0;
      const type = ((b[off + 4] << 24) | (b[off + 5] << 16) | (b[off + 6] << 8) | b[off + 7]) >>> 0;
      if (targets.indexOf(type) !== -1) return true;
      if (size === 1 && off + 16 <= b.length) {
        const hi = ((b[off + 8] << 24) | (b[off + 9] << 16) | (b[off + 10] << 8) | b[off + 11]) >>> 0;
        const lo = ((b[off + 12] << 24) | (b[off + 13] << 16) | (b[off + 14] << 8) | b[off + 15]) >>> 0;
        size = hi * 4294967296 + lo;
      }
      if (size < 8) break;
      off += size;
    }
    return false;
  }

  function isInitChunk(b) {
    if (!b || b.length < 4) return false;
    if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return true; // WebM EBML
    return hasMp4Box(b, [0x66747970, 0x6d6f6f76]); // MP4 ftyp / moov
  }

  function isClusterBoundary(b) {
    if (!b || b.length < 4) return false;
    if (b[0] === 0x1f && b[1] === 0x43 && b[2] === 0xb6 && b[3] === 0x75) return true; // WebM Cluster
    return hasMp4Box(b, [0x6d6f6f66, 0x73747970, 0x73696478]); // MP4 moof / styp / sidx
  }

  function snapshotBuffered(mediaOrSb) {
    const out = [];
    try {
      const b = mediaOrSb.buffered;
      for (let i = 0; i < b.length; i++) out.push([b.start(i), b.end(i)]);
    } catch (_) { /* ignore */ }
    return out;
  }

  function rangeGrew(before, after) {
    if (after.length > before.length) return true;
    for (let i = 0; i < after.length; i++) {
      const [as, ae] = after[i];
      const match = before.find(([bs]) => Math.abs(bs - as) < 0.05);
      if (!match || ae > match[1] + 0.01) return true;
    }
    return false;
  }

  function diffRange(before, after) {
    if (!after.length) return [null, null];
    for (let i = 0; i < after.length; i++) {
      const [as, ae] = after[i];
      const match = before.find(([bs]) => Math.abs(bs - as) < 0.05);
      if (!match) return [as, ae];
      if (ae > match[1] + 0.01) return [match[1], ae];
    }
    for (let i = 0; i < after.length; i++) {
      const [as, ae] = after[i];
      const match = before.find(([, be]) => Math.abs(be - ae) < 0.05);
      if (match && as < match[0] - 0.01) return [as, match[0]];
    }
    return after[after.length - 1];
  }

  function selectTailIndex(chunks, targetStart) {
    if (!chunks.length) return -1;
    let idx = chunks.findIndex((c) => typeof c.end === 'number' && c.end >= targetStart);
    if (idx < 0) idx = chunks.length - 1;
    while (idx > 0 && !chunks[idx].boundary) idx--;
    return idx;
  }

  function pruneEntry(entry) {
    if (entry.totalBytes <= MAX_BYTES) return;
    const dropTarget = entry.totalBytes - (MAX_BYTES - 3 * 1024 * 1024);
    let dropped = 0;
    let cut = 0;
    for (let i = 0; i < entry.chunks.length; i++) {
      if (dropped >= dropTarget && entry.chunks[i].boundary) { cut = i; break; }
      dropped += entry.chunks[i].bytes.byteLength;
    }
    if (cut > 0) {
      entry.chunks.splice(0, cut);
      entry.totalBytes = entry.chunks.reduce((s, c) => s + c.bytes.byteLength, 0);
    }
  }

  URL.createObjectURL = function (obj) {
    const u = origCreateObjectURL(obj);
    try {
      if (obj instanceof MediaSource) {
        msByUrl.set(u, obj);
        while (msByUrl.size > MAX_URLS) {
          const oldest = msByUrl.keys().next().value;
          msByUrl.delete(oldest);
        }
      }
    } catch (_) { /* ignore */ }
    return u;
  };

  const origSetMediaKeys = typeof HTMLMediaElement !== 'undefined' && HTMLMediaElement.prototype.setMediaKeys;
  if (origSetMediaKeys) {
    HTMLMediaElement.prototype.setMediaKeys = function (keys) {
      try {
        if (keys) {
          const ms = msByUrl.get(this.currentSrc || this.src);
          const entry = ms && audioByMs.get(ms);
          if (entry) entry.drm = true;
        }
      } catch (_) { /* ignore */ }
      return origSetMediaKeys.apply(this, arguments);
    };
  }

  // Hook SourceBuffer.prototype.appendBuffer once so both sb.appendBuffer(...)
  // and SourceBuffer.prototype.appendBuffer.call(sb, ...) are captured cleanly.
  SourceBuffer.prototype.appendBuffer = function (data) {
    const entry = entryBySb.get(this);
    if (!entry) return origProtoAppend.call(this, data);

    let copy = null;
    let before = [];
    let offset = 0;
    let initFlag = false;
    let bndFlag = false;
    try {
      const view = data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : null;
      if (view && view.byteLength > 0) {
        copy = new Uint8Array(view.byteLength);
        copy.set(view);
        before = snapshotBuffered(this);
        offset = this.timestampOffset || 0;
        initFlag = isInitChunk(copy);
        bndFlag = isClusterBoundary(copy);
      }
    } catch (_) { copy = null; }

    // Call original append first; if it throws synchronously (e.g. QuotaExceededError),
    // we won't leak a stale updateend listener onto the next sb.remove().
    const ret = origProtoAppend.call(this, data);

    if (copy) {
      const sb = this;
      const onEnd = () => {
        sb.removeEventListener('updateend', onEnd);
        sb.removeEventListener('error', onErr);
        try {
          const after = snapshotBuffered(sb);
          const grew = rangeGrew(before, after);
          const [s, e] = diffRange(before, after);

          const isSpecFirstInit = !entry.initChunk && before.length === 0 && !grew;
          if ((initFlag && !grew) || isSpecFirstInit) {
            if (!bytesEqual(copy, entry.initChunk)) {
              entry.initChunk = copy;
              entry.initCount++;
            }
          } else {
            const selfInit = initFlag && grew;
            if (selfInit && !entry.initChunk) {
              entry.initChunk = copy;
              entry.initCount++;
            }
            const chunk = {
              bytes: copy,
              init: selfInit ? null : entry.initChunk,
              start: s,
              end: e,
              offset,
              boundary: bndFlag || selfInit,
            };
            entry.chunks.push(chunk);
            entry.totalBytes += copy.byteLength;
            pruneEntry(entry);
            if (activeTail && !activeTail.sealed && activeTail.entry === entry) {
              if (chunk.init && chunk.init !== activeTail.lastInit) {
                activeTail.lastInit = chunk.init;
                activeTail.push(chunk.init, 0);
              }
              activeTail.push(chunk.bytes, chunk.offset);
            }
          }
        } catch (_) { /* ignore */ }
      };
      const onErr = () => {
        sb.removeEventListener('updateend', onEnd);
        sb.removeEventListener('error', onErr);
      };
      sb.addEventListener('updateend', onEnd);
      sb.addEventListener('error', onErr);
    }

    return ret;
  };

  MediaSource.prototype.addSourceBuffer = function (mime) {
    const sb = origAddSourceBuffer.call(this, mime);
    try {
      if (typeof mime === 'string' && /^audio\//i.test(mime)) {
        const entry = {
          mime,
          ms: this,
          sb,
          initChunk: null,
          initCount: 0,
          chunks: [],
          totalBytes: 0,
          drm: false,
        };
        audioByMs.set(this, entry);
        entryBySb.set(sb, entry);
      }
    } catch (_) { /* never interfere with YTM playback */ }
    return sb;
  };

  // --------------------------------------------------- in-memory tail player
  function destroyActiveTail() {
    const t = activeTail;
    activeTail = null;
    if (!t) return;
    t.sealed = true;
    t.destroyed = true;
    try { t.audio.pause(); } catch (_) { /* ignore */ }
    try { t.audio.removeAttribute('src'); t.audio.load(); } catch (_) { /* ignore */ }
    try { t.audio.remove(); } catch (_) { /* ignore */ }
    try { origRevokeObjectURL(t.url); } catch (_) { /* ignore */ }
  }

  function findEntryForSrc(src) {
    if (!src) return null;
    const ms = msByUrl.get(src);
    return ms ? audioByMs.get(ms) || null : null;
  }

  async function prepareTail(src, fromTime) {
    destroyActiveTail();
    const entry = findEntryForSrc(src);
    if (!entry) return { ok: false, reason: 'no-mse-entry' };
    if (entry.drm) return { ok: false, reason: 'drm' };
    if (!entry.chunks.length) return { ok: false, reason: 'buffer-not-ready' };

    // Check across ALL captured chunks (survives ABR / repeated init segments).
    const maxEnd = entry.chunks.reduce((m, c) => (typeof c.end === 'number' && c.end > m ? c.end : m), -1);
    if (maxEnd < fromTime + 0.5) {
      const sbRanges = snapshotBuffered(entry.sb);
      const sbMax = sbRanges.length ? sbRanges[sbRanges.length - 1][1] : -1;
      return {
        ok: false,
        reason: `buffer-not-ready(max=${maxEnd.toFixed(1)},sb=${sbMax.toFixed(1)},n=${entry.chunks.length})`,
      };
    }

    const firstIdx = selectTailIndex(entry.chunks, Math.max(0, fromTime - 1.5));
    if (firstIdx < 0) return { ok: false, reason: 'buffer-not-ready' };
    const tailChunks = entry.chunks.slice(firstIdx);

    const ms = new MediaSource();
    const url = origCreateObjectURL(ms); // bypass hook so we don't capture ourselves
    const audio = document.createElement('audio');
    audio.id = TAIL_ID;
    audio.preload = 'auto';
    audio.volume = 0;
    audio.style.display = 'none';
    audio.src = url;
    (document.body || document.documentElement).appendChild(audio);

    try {
      await new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error('sourceopen-timeout')), 2500);
        ms.addEventListener('sourceopen', () => { clearTimeout(timer); res(); }, { once: true });
      });
    } catch (err) {
      try { audio.remove(); origRevokeObjectURL(url); } catch (_) { /* ignore */ }
      return { ok: false, reason: String(err.message || err) };
    }

    const sb = origAddSourceBuffer.call(ms, entry.mime);
    const tail = {
      entry,
      lastInit: null,
      ms,
      sb,
      audio,
      url,
      queue: [],
      pumping: false,
      sealed: false,
      destroyed: false,
      appendError: null,
      idleResolvers: [],
      push(bytes, offset) {
        if (this.destroyed || this.sealed) return;
        this.queue.push({ bytes, offset });
        this.pump();
      },
      pump() {
        if (this.pumping || this.destroyed) return;
        if (!this.queue.length) {
          const rs = this.idleResolvers.splice(0);
          for (const r of rs) r();
          return;
        }
        if (this.ms.readyState !== 'open' || this.sb.updating) return;
        this.pumping = true;
        const item = this.queue.shift();
        const done = () => {
          this.sb.removeEventListener('updateend', onEnd);
          this.sb.removeEventListener('error', onErr);
          this.pumping = false;
          this.pump();
        };
        const onEnd = () => done();
        const onErr = () => {
          this.appendError = 'sb-append-error';
          done();
        };
        this.sb.addEventListener('updateend', onEnd, { once: true });
        this.sb.addEventListener('error', onErr, { once: true });
        try {
          if (typeof item.offset === 'number' && this.sb.timestampOffset !== item.offset) {
            this.sb.timestampOffset = item.offset;
          }
          origProtoAppend.call(this.sb, item.bytes);
        } catch (err) {
          this.appendError = String(err && err.name ? err.name : err);
          done();
        }
      },
      waitIdle(timeoutMs = 2500) {
        if (!this.pumping && !this.queue.length && !this.sb.updating) return Promise.resolve();
        return new Promise((resolve) => {
          const timer = setTimeout(resolve, timeoutMs);
          this.idleResolvers.push(() => { clearTimeout(timer); resolve(); });
        });
      },
    };
    activeTail = tail;

    // Append each chunk's matching init segment before it (supports mid-stream ABR).
    for (const c of tailChunks) {
      const neededInit = c.init || (tail.lastInit ? null : entry.initChunk);
      if (neededInit && neededInit !== tail.lastInit) {
        tail.lastInit = neededInit;
        tail.push(neededInit, 0);
      }
      tail.push(c.bytes, c.offset);
    }
    await tail.waitIdle(3000);

    if (tail.destroyed) return { ok: false, reason: 'destroyed' };
    const buffered = snapshotBuffered(audio);
    if (!buffered.length) {
      const errReason = tail.appendError || 'empty-buffered';
      destroyActiveTail();
      return { ok: false, reason: errReason };
    }
    const tailKB = Math.round(tailChunks.reduce((s, c) => s + c.bytes.byteLength, 0) / 1024);
    return {
      ok: true,
      id: TAIL_ID,
      mime: entry.mime,
      buffered,
      tailKB,
      tailChunks: tailChunks.length,
      totalChunks: entry.chunks.length,
      firstIdx,
      appendError: tail.appendError,
    };
  }

  async function sealTail() {
    const t = activeTail;
    if (!t || t.destroyed) return { ok: false, reason: 'no-active-tail' };
    t.sealed = true;
    await t.waitIdle(1500);
    try {
      if (t.ms.readyState === 'open' && !t.sb.updating) t.ms.endOfStream();
    } catch (_) { /* ignore */ }
    return { ok: true, buffered: snapshotBuffered(t.audio) };
  }

  function probeSrc(src) {
    const entry = findEntryForSrc(src);
    if (!entry) return { ok: false, reason: 'no-mse-entry', trackedUrls: msByUrl.size };
    const ends = entry.chunks.map((c) => c.end).filter((x) => typeof x === 'number');
    return {
      ok: true,
      drm: entry.drm,
      mime: entry.mime,
      hasInit: !!entry.initChunk,
      initCount: entry.initCount,
      chunkCount: entry.chunks.length,
      totalKB: Math.round(entry.totalBytes / 1024),
      bufferedEnd: ends.length ? +Math.max(...ends).toFixed(2) : null,
      sbBuffered: snapshotBuffered(entry.sb).map(([s, e]) => [+s.toFixed(1), +e.toFixed(1)]),
    };
  }

  window.addEventListener('message', async (e) => {
    if (e.source !== window || e.origin !== location.origin) return;
    const m = e.data;
    if (!m || m.__ytmxf !== 'mse-req') return;
    let res;
    try {
      if (m.cmd === 'probe') res = probeSrc(m.src);
      else if (m.cmd === 'prepare') res = await prepareTail(m.src, m.fromTime);
      else if (m.cmd === 'seal') res = await sealTail();
      else if (m.cmd === 'cleanup') { destroyActiveTail(); res = { ok: true }; }
      else res = { ok: false, reason: 'unknown-cmd' };
    } catch (err) {
      res = { ok: false, reason: String(err && err.message ? err.message : err) };
    }
    try {
      window.postMessage({ __ytmxf: 'mse-res', reqId: m.reqId, res }, location.origin);
    } catch (_) { /* ignore */ }
  });
})();
