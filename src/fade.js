/*
 * Pure helpers for the crossfade engine: fade curves, scheduling decisions,
 * URL/thumbnail track ID extraction, and MSE audio tail selection/sync math.
 * No DOM access here, so the same file is loaded by the content script and
 * by the Node tests.
 */
(function (root) {
  'use strict';

  const MAX_SECONDS = 12;       // same ceiling as Spotify's slider
  const MIN_TRACK_SECONDS = 15; // don't crossfade very short tracks / ads
  const PREARM_SECONDS = 3.5;   // how long before the fade the in-memory tail is prepared

  const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

  /** Gains for the outgoing / incoming signal at progress p (0..1). */
  function gains(p, curve) {
    p = clamp01(p);
    if (curve === 'linear') return { out: 1 - p, in: p };
    // equal-power keeps perceived loudness constant through the blend
    return { out: Math.cos((p * Math.PI) / 2), in: Math.sin((p * Math.PI) / 2) };
  }

  /** Effective fade length for a track (0 = don't crossfade this track). */
  function fadeLength(duration, seconds) {
    if (!(seconds > 0) || !Number.isFinite(duration) || duration < MIN_TRACK_SECONDS) return 0;
    return Math.min(seconds, MAX_SECONDS, duration / 3);
  }

  /**
   * Decide what the engine should do on this tick.
   *   o = { duration, currentTime, seconds, preferBlend, tailUsable }
   * (Also accepts legacy `ghostUsable` alias for `tailUsable`.)
   * Returns one of:
   *   { action: 'none' }                       - nothing to do (let the track end)
   *   { action: 'wait' }                       - not in the window yet
   *   { action: 'arm' }                        - prepare / keep syncing the tail player
   *   { action: 'blend', fade }                - true overlap using the captured tail
   *   { action: 'dip', outSeconds, inSeconds } - fade out, skip, fade in (no overlap)
   */
  function decide(o) {
    const fade = fadeLength(o.duration, o.seconds);
    if (!fade) return { action: 'none' };
    const remaining = o.duration - o.currentTime;
    if (remaining < 0.6) return { action: 'none' };

    const usable = Boolean(o.tailUsable !== undefined ? o.tailUsable : o.ghostUsable);
    if (remaining <= fade) {
      if (o.preferBlend && usable) return { action: 'blend', fade: remaining };
      if (remaining <= fade / 2) {
        const outSeconds = remaining - 0.2;
        return outSeconds >= 0.3
          ? { action: 'dip', outSeconds, inSeconds: fade / 2 }
          : { action: 'none' };
      }
    }
    if (o.preferBlend && remaining <= fade + PREARM_SECONDS) return { action: 'arm' };
    return { action: 'wait' };
  }

  /**
   * Compute a gentle playbackRate nudge for the tail audio so it locks onto
   * mainTime within ~15 ms without audible clicks or repeated seeks.
   * err = tailTime - mainTime (positive = tail is ahead -> slow down slightly).
   */
  function syncPlaybackRate(err) {
    if (!Number.isFinite(err) || Math.abs(err) <= 0.015) return 1;
    const rate = 1 - err * 1.5;
    return rate < 0.94 ? 0.94 : rate > 1.06 ? 1.06 : rate;
  }

  /** Walk up to 8 top-level ISO-BMFF (MP4) boxes and check if any matches `targets`. */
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

  /** Parse "m:ss" or "h:mm:ss" time text into seconds (or null). */
  function parseClockText(s) {
    if (!s || typeof s !== 'string') return null;
    const parts = s.trim().split(':').map((p) => Number(p));
    if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
    return parts.reduce((acc, n) => acc * 60 + n, 0);
  }

  /** Parse YTM player-bar ".time-info" text like "2:54 / 3:00" into { time, duration } or null. */
  function parseTimeInfo(text) {
    if (!text || typeof text !== 'string') return null;
    const parts = text.split('/');
    if (parts.length !== 2) return null;
    const time = parseClockText(parts[0]);
    const duration = parseClockText(parts[1]);
    if (time === null || duration === null || !(duration > 0)) return null;
    return { time, duration };
  }

  /** True if `b` (Uint8Array) starts with a WebM EBML header or MP4 ftyp/moov box. */
  function isInitChunk(b) {
    if (!b || b.length < 4) return false;
    // WebM EBML magic: 0x1A 0x45 0xDF 0xA3
    if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return true;
    // MP4 ftyp (0x66747970) or moov (0x6d6f6f76)
    return hasMp4Box(b, [0x66747970, 0x6d6f6f76]);
  }

  /** True if `b` (Uint8Array) starts a self-contained WebM Cluster or MP4 fragment. */
  function isClusterBoundary(b) {
    if (!b || b.length < 4) return false;
    // WebM Cluster ID: 0x1F 0x43 0xB6 0x75
    if (b[0] === 0x1f && b[1] === 0x43 && b[2] === 0xb6 && b[3] === 0x75) return true;
    // MP4 moof (0x6d6f6f66), styp (0x73747970), sidx (0x73696478) - even after prft/emsg/free
    return hasMp4Box(b, [0x6d6f6f66, 0x73747970, 0x73696478]);
  }

  /** Infer the newly added [start, end] time span between two buffered snapshots. */
  function diffBufferedRanges(before, after) {
    if (!after || !after.length) return [null, null];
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

  /**
   * Pick the starting chunk index covering `targetStart` (seconds), walking
   * backward to the nearest cluster/fragment boundary so MSE always gets a
   * valid decodable stream even when YouTube streams sub-cluster pieces.
   */
  function selectTailIndex(chunks, targetStart) {
    if (!chunks || !chunks.length) return -1;
    let idx = chunks.findIndex((c) => typeof c.end === 'number' && c.end >= targetStart);
    if (idx < 0) idx = chunks.length - 1;
    while (idx > 0 && !chunks[idx].boundary) idx--;
    return idx;
  }

  function videoIdFromUrl(href) {
    if (!href || typeof href !== 'string') return null;
    try {
      const u = new URL(href);
      const v = u.searchParams.get('v');
      if (v) return v;
      if (u.hostname === 'youtu.be') {
        const seg = u.pathname.replace(/^\/+/, '').split('/')[0];
        if (seg) return seg;
      }
      const m = u.pathname.match(/^\/embed\/([^/?#]+)/);
      if (m) return m[1];
      return null;
    } catch (_) {
      return null;
    }
  }

  function videoIdFromThumb(src) {
    if (!src || typeof src !== 'string') return null;
    const m = src.match(/\/vi(?:_webp)?\/([A-Za-z0-9_-]{11})(?:\/|\?|$)/);
    return m ? m[1] : null;
  }

  const api = {
    MAX_SECONDS, MIN_TRACK_SECONDS, PREARM_SECONDS,
    gains, fadeLength, decide, syncPlaybackRate,
    isInitChunk, isClusterBoundary, diffBufferedRanges, selectTailIndex,
    parseClockText, parseTimeInfo, videoIdFromUrl, videoIdFromThumb,
  };
  root.YTMXFade = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
