# Crossfade for YouTube Music (Firefox / Zen)

Spotify-style overlapping crossfade for `music.youtube.com`. The end of each
track blends smoothly into the start of the next—even on major-label tracks
that block YouTube embedding (Error 150).

## Install (temporary, Firefox / Zen)
1. Open `about:debugging#/runtime/this-firefox`
2. Click **Load Temporary Add-on...** and select `manifest.json`
3. Open `music.youtube.com` and play a playlist. A crossfade toggle button
   appears to the right of the volume icon; the toolbar icon opens settings and
   live status.

Temporary add-ons are removed when the browser closes. To keep it permanently
on Zen / Firefox release builds, set a unique Gecko ID in `manifest.json` and
sign it as an unlisted add-on (`npm run sign`).

## Settings
- Length 0–12 s (0 = off, like Spotify)
- Mode: **Blend** (true overlapping crossfade) or **Fade through** (fade out, skip, fade in)
- Curve: **Equal power** (default) or **Linear**
- Debug logging (console logs under `[YTM Crossfade]`)

## How it works
YouTube Music only has one `<video>` element, so two tracks can't overlap
natively. In Blend mode:
1. A lightweight `document_start` hook (`src/mse-hook.js`) passively captures
   the unencrypted audio MediaSource chunks (Opus/AAC) that YouTube Music
   already buffers ahead of playback.
2. ~3.5 s before the fade window, the captured tail (~150–250 KB in RAM) is
   cloned into an independent local `<audio>` element mixed inside the **same
   Web Audio `AudioContext`** as the main player, with identical loudness and
   <15 ms micro-sync.
3. At the fade window, outgoing audio hands off smoothly to the in-memory tail,
   YouTube Music skips to the next track, and both tracks crossfade with an
   equal-power (or linear) curve.

No iframes, no extra network requests, no Error 150 blocks, and no listening
history duplicates. If MSE capture isn't available for a track, it falls back
automatically to Fade through.
