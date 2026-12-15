'use strict';
const ext = typeof browser !== 'undefined' ? browser : chrome;
const DEFAULTS = { enabled: true, seconds: 6, curve: 'equal-power', mode: 'blend', debug: false };
const ORIGIN = { origins: ['https://music.youtube.com/*'] };
const $ = (id) => document.getElementById(id);

function render(s) {
  $('enabled').checked = !!s.enabled;
  $('seconds').value = s.seconds;
  $('secondsOut').textContent = s.seconds === 0 ? 'Off' : `${s.seconds} s`;
  $('mode').value = s.mode;
  $('curve').value = s.curve;
  $('debug').checked = !!s.debug;
}

function formatStatus(st) {
  const audio = st.audio === 'graph' ? 'gain node' : st.audio === 'volume' ? 'volume fallback' : 'starting';
  const rem = typeof st.remaining === 'number' ? `, ${st.remaining}s left` : '';
  const track = st.trackId ? `${st.trackId} (${st.trackIdSource})` : `none (${st.trackIdSource})`;
  const tailLabel = st.tail || st.ghost || 'standby';
  const kbNote = st.tailKB ? ` (${st.tailKB} KB)` : '';
  const errText = st.tailError || st.ghostError;
  const errNote = errText ? ` [err: ${errText}]` : '';
  const fallbackNote = st.failedForThisTrack ? ' (fade-through fallback)' : '';
  return [
    `State: ${st.phase} · ${st.reason}${rem}`,
    `Track: ${track} · next: ${st.hasNext ? 'yes' : 'no'}`,
    `MSE tail: ${tailLabel}${kbNote}${errNote}${fallbackNote} · audio: ${audio}`,
  ].join('\n');
}

async function checkPermission() {
  if (!ext.permissions || !ext.permissions.contains) return true;
  try {
    const ok = await ext.permissions.contains(ORIGIN);
    $('permBox').hidden = !!ok;
    return !!ok;
  } catch (_) {
    return true;
  }
}

async function pollStatus() {
  const hasPerm = await checkPermission();
  if (!hasPerm) {
    $('status').textContent = 'Grant site access above, then reload music.youtube.com.';
    return;
  }
  try {
    const tabs = await ext.tabs.query({ url: 'https://music.youtube.com/*' });
    if (!tabs.length) {
      $('status').textContent = 'Open music.youtube.com to see live status.';
      return;
    }
    const tab = tabs.find((t) => t.audible) || tabs.find((t) => t.active) || tabs[0];
    const st = await ext.tabs.sendMessage(tab.id, { type: 'ytmxf-status' });
    if (st) $('status').textContent = formatStatus(st);
  } catch (_) {
    $('status').textContent = 'YouTube Music tab found, but extension is not attached yet — refresh the tab.';
  }
}

async function init() {
  render({ ...DEFAULTS, ...(await ext.storage.local.get(DEFAULTS)) });

  $('enabled').addEventListener('change', (e) => ext.storage.local.set({ enabled: e.target.checked }));
  $('seconds').addEventListener('input', (e) => {
    const seconds = Number(e.target.value);
    $('secondsOut').textContent = seconds === 0 ? 'Off' : `${seconds} s`;
    ext.storage.local.set({ seconds });
  });
  $('mode').addEventListener('change', (e) => ext.storage.local.set({ mode: e.target.value }));
  $('curve').addEventListener('change', (e) => ext.storage.local.set({ curve: e.target.value }));
  $('debug').addEventListener('change', (e) => ext.storage.local.set({ debug: e.target.checked }));

  $('grantPerm').addEventListener('click', async () => {
    try {
      const granted = await ext.permissions.request(ORIGIN);
      if (granted) {
        $('permBox').hidden = true;
        $('status').textContent = 'Permission granted — refresh music.youtube.com.';
      }
    } catch (_) { /* ignore */ }
  });

  $('copyLog').addEventListener('click', async () => {
    const btn = $('copyLog');
    try {
      const tabs = await ext.tabs.query({ url: 'https://music.youtube.com/*' });
      if (!tabs.length) { btn.textContent = 'No YouTube Music tab found'; return; }
      const tab = tabs.find((t) => t.audible) || tabs.find((t) => t.active) || tabs[0];
      const report = await ext.tabs.sendMessage(tab.id, { type: 'ytmxf-log' });
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
      btn.textContent = 'Copied debug log!';
      setTimeout(() => { btn.textContent = 'Copy debug log'; }, 1800);
    } catch (err) {
      btn.textContent = 'Copy failed (refresh YTM tab)';
      setTimeout(() => { btn.textContent = 'Copy debug log'; }, 2000);
    }
  });

  await pollStatus();
  setInterval(pollStatus, 1000);
}
init();
