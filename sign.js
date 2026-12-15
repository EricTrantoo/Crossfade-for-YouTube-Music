'use strict';
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

// Stored OUTSIDE the extension folder so credentials can never be zipped into
// the .xpi or accidentally committed to git.
const CREDS_DIR = path.join(process.env.LOCALAPPDATA || os.homedir(), 'ytm-crossfade');
const CREDS_FILE = path.join(CREDS_DIR, 'amo-creds.json');

function prompt(question, hidden = false) {
  return new Promise((resolve) => {
    if (!hidden || !process.stdin.isTTY || !process.stdin.setRawMode) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      rl.question(question, (ans) => { rl.close(); resolve(ans.trim()); });
      return;
    }
    process.stdout.write(question);
    let value = '';
    const onData = (chunk) => {
      const s = chunk.toString('utf8');
      for (const ch of s) {
        if (ch === '\r' || ch === '\n') {
          process.stdin.setRawMode(false);
          process.stdin.removeListener('data', onData);
          process.stdin.pause();
          process.stdout.write('\n');
          resolve(value.trim());
          return;
        } else if (ch === '\u0003') {
          process.exit(130);
        } else if (ch === '\u0008' || ch === '\u007f') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            process.stdout.write('\b \b');
          }
        } else {
          value += ch;
          process.stdout.write('*');
        }
      }
    };
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', onData);
  });
}

function loadSavedCreds() {
  try {
    const data = JSON.parse(fs.readFileSync(CREDS_FILE, 'utf8'));
    if (data && data.apiKey && data.apiSecret) return data;
  } catch (_) { /* not saved yet */ }
  return null;
}

function saveCreds(apiKey, apiSecret) {
  fs.mkdirSync(CREDS_DIR, { recursive: true });
  fs.writeFileSync(CREDS_FILE, JSON.stringify({ apiKey, apiSecret }, null, 2), { mode: 0o600 });
}

async function main() {
  const reset = process.argv.includes('--reset');
  console.log('=== Crossfade for YouTube Music — Unlisted AMO Signer ===\n');

  let creds = reset ? null : loadSavedCreds();
  if (creds) {
    console.log(`Using saved AMO credentials (${creds.apiKey}) from:\n  ${CREDS_FILE}`);
    console.log('  (Run "sign.cmd --reset" anytime to change or clear them.)\n');
  } else {
    console.log('Get keys at: https://addons.mozilla.org/developers/addon/api/key/\n');
    const apiKey = await prompt('JWT issuer (API key, e.g. user:12345678:123): ', false);
    const apiSecret = await prompt('JWT secret (hidden while typing/pasting): ', true);
    if (!apiKey || !apiSecret) {
      console.error('\nMissing API key or secret. Aborted.');
      process.exit(1);
    }
    const saveAns = await prompt('Save credentials locally for future runs? [Y/n]: ', false);
    if (!saveAns || /^y(es)?$/i.test(saveAns)) {
      saveCreds(apiKey, apiSecret);
      console.log(`Saved locally to ${CREDS_FILE} (outside extension folder).\n`);
    }
    creds = { apiKey, apiSecret };
  }

  console.log('Submitting to Mozilla AMO for private unlisted signing...\n');
  const webExtJs = path.join(__dirname, 'node_modules', 'web-ext', 'bin', 'web-ext.js');
  const res = spawnSync(
    process.execPath,
    [
      webExtJs,
      'sign',
      '--channel=unlisted',
      '--ignore-files',
      'test', 'package.json', 'package-lock.json', 'HANDOFF.md', 'AMO_SUBMISSION.md',
      'node_modules', 'web-ext-artifacts', 'sign.js', 'sign.cmd',
    ],
    {
      cwd: __dirname,
      stdio: 'inherit',
      env: {
        ...process.env,
        WEB_EXT_API_KEY: creds.apiKey,
        WEB_EXT_API_SECRET: creds.apiSecret,
      },
    }
  );

  if (res.status === 0) {
    console.log('\nDone! Your signed .xpi is in:');
    console.log(path.join(__dirname, 'web-ext-artifacts'));
    console.log('\nIn Zen Browser: about:addons -> gear icon -> Install Add-on From File...');
  } else {
    console.error('\nSigning exited with code', res.status);
  }
  process.exit(res.status || 0);
}

main();
