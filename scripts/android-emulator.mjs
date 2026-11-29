#!/usr/bin/env node

/**
 * Test the local dev server in Chrome on an Android emulator.
 *
 * Usage: npm run dev:android [-- --avd <name>] [--webgl] [--no-open]
 *
 * Run `npm run dev` in another terminal first. This script then:
 *   1. finds a running emulator, or starts one (newest virtual device by default);
 *   2. forwards the dev server ports into it, so http://localhost:3000 and the
 *      API at http://localhost:3001 work inside the emulator unchanged;
 *   3. opens the game in the emulator's Chrome;
 *   4. stays attached to that Chrome and hides WebGL from the game's pages, so
 *      Phaser falls back to its Canvas renderer.
 *
 * Step 4 exists because Chrome on recent emulator images shows every WebGL
 * canvas as black. It only lasts while this script is running: stop it and the
 * next page load uses WebGL again. Pass --webgl to skip it.
 *
 * The emulator therefore exercises layout and touch, but not the WebGL
 * rendering path that real phones use.
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const CLIENT_PORT = 3000;
const API_PORT = 3001;
const DEVTOOLS_PORT = 9222;
const APP_ORIGIN = `http://localhost:${CLIENT_PORT}`;
const DEVTOOLS_URL = `http://localhost:${DEVTOOLS_PORT}`;
const BOOT_TIMEOUT_MS = 180_000;
const POLL_INTERVAL_MS = 1_000;

/** Runs before any page script: every request for a WebGL context returns null. */
const HIDE_WEBGL_SOURCE = `(() => {
  const original = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
    if (/webgl/i.test(String(type))) return null;
    return original.call(this, type, ...rest);
  };
})();`;

function parseArgs(argv) {
  const options = { avd: process.env.ANDROID_AVD || null, hideWebGL: true, open: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--avd') {
      options.avd = argv[++i] || null;
      if (!options.avd) fail('--avd needs a virtual device name.');
    } else if (arg === '--webgl') {
      options.hideWebGL = false;
    } else if (arg === '--no-open') {
      options.open = false;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: npm run dev:android [-- --avd <name>] [--webgl] [--no-open]');
      process.exit(0);
    } else {
      fail(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function log(message) {
  console.log(`[dev:android] ${message}`);
}

function fail(message) {
  console.error(`[dev:android] ${message}`);
  process.exit(1);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findSdk() {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(homedir(), 'Library', 'Android', 'sdk'),
    path.join(homedir(), 'Android', 'Sdk'),
  ].filter(Boolean);
  const sdk = candidates.find((dir) => existsSync(path.join(dir, 'platform-tools')));
  if (!sdk) {
    fail('Android SDK not found. Install Android Studio, or set ANDROID_HOME to the SDK folder.');
  }
  return sdk;
}

async function run(file, args) {
  const { stdout } = await execFileAsync(file, args);
  return stdout.trim();
}

/** Serial of the first emulator adb reports, with its state ("device" once usable). */
async function findEmulator(adb) {
  const output = await run(adb, ['devices']);
  for (const line of output.split('\n').slice(1)) {
    const [serial, state] = line.trim().split(/\s+/);
    if (serial && serial.startsWith('emulator-')) return { serial, state };
  }
  return null;
}

/** Android API level of a virtual device, read from its system image path. */
function avdApiLevel(name) {
  try {
    const config = readFileSync(path.join(homedir(), '.android', 'avd', `${name}.avd`, 'config.ini'), 'utf8');
    const match = config.match(/^image\.sysdir\.1\s*=.*android-(\d+(?:\.\d+)?)/m);
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}

function listAvds() {
  const avdDir = path.join(homedir(), '.android', 'avd');
  if (!existsSync(avdDir)) return [];
  return readdirSync(avdDir)
    .filter((entry) => entry.endsWith('.ini'))
    .map((entry) => entry.slice(0, -'.ini'.length));
}

function chooseAvd(requested) {
  const avds = listAvds();
  if (avds.length === 0) {
    fail('No Android virtual devices found. Create one in Android Studio (Device Manager).');
  }
  if (requested) {
    if (!avds.includes(requested)) fail(`No virtual device named "${requested}". Available: ${avds.join(', ')}`);
    return requested;
  }
  // Newest Android wins: older images ship a Chrome too old to be representative.
  const [newest] = [...avds].sort((a, b) => avdApiLevel(b) - avdApiLevel(a));
  if (avds.length > 1) log(`Virtual devices: ${avds.join(', ')}. Using ${newest}; choose another with --avd <name>.`);
  return newest;
}

async function startEmulator(sdk, adb, avd) {
  const emulator = path.join(sdk, 'emulator', 'emulator');
  if (!existsSync(emulator)) fail(`Emulator not found at ${emulator}. Install it from Android Studio's SDK Manager.`);

  log(`Starting emulator ${avd} (it keeps running after this script exits)...`);
  const child = spawn(emulator, ['-avd', avd, '-gpu', 'host'], { detached: true, stdio: 'ignore' });
  child.on('error', (error) => fail(`Could not start the emulator: ${error.message}`));
  child.unref();

  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(2_000);
    const found = await findEmulator(adb);
    if (found && found.state === 'device') {
      const booted = await run(adb, ['-s', found.serial, 'shell', 'getprop', 'sys.boot_completed']).catch(() => '');
      if (booted === '1') return found.serial;
    }
  }
  return fail(`The emulator did not finish booting within ${BOOT_TIMEOUT_MS / 1000}s.`);
}

async function isDevServerUp() {
  try {
    await fetch(APP_ORIGIN, { signal: AbortSignal.timeout(2_000) });
    return true;
  } catch {
    return false;
  }
}

/** Attach to one Chrome tab, hide WebGL from it, and reload it. Resolves when the tab goes away. */
function hideWebGLInTab(target) {
  return new Promise((resolve) => {
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    let nextId = 0;
    const send = (method, params = {}) => socket.send(JSON.stringify({ id: ++nextId, method, params }));

    socket.addEventListener('open', () => {
      send('Page.enable');
      send('Page.addScriptToEvaluateOnNewDocument', { source: HIDE_WEBGL_SOURCE });
      send('Page.reload');
      log(`Canvas renderer forced for tab: ${target.url}`);
    });
    socket.addEventListener('close', resolve);
    socket.addEventListener('error', resolve);
  });
}

/** Keep every game tab in the emulator's Chrome on the Canvas renderer. Runs until interrupted. */
async function keepWebGLHidden() {
  const attached = new Set();
  let waitingLogged = false;

  for (;;) {
    let targets = [];
    try {
      const response = await fetch(`${DEVTOOLS_URL}/json`, { signal: AbortSignal.timeout(2_000) });
      targets = await response.json();
    } catch {
      // Chrome is not running in the emulator yet (or was closed); keep waiting.
      if (!waitingLogged) {
        log('Waiting for Chrome in the emulator...');
        waitingLogged = true;
      }
    }

    for (const target of targets) {
      const isGameTab = target.type === 'page' && String(target.url).startsWith(APP_ORIGIN);
      if (!isGameTab || !target.webSocketDebuggerUrl || attached.has(target.id)) continue;
      attached.add(target.id);
      waitingLogged = false;
      void hideWebGLInTab(target).then(() => attached.delete(target.id));
    }

    await sleep(POLL_INTERVAL_MS);
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const sdk = findSdk();
  const adb = path.join(sdk, 'platform-tools', 'adb');

  const emulator = await findEmulator(adb);
  let serial;
  if (emulator && emulator.state === 'device') {
    serial = emulator.serial;
    log(`Using running emulator ${serial}.`);
  } else {
    serial = await startEmulator(sdk, adb, chooseAvd(options.avd));
    log(`Emulator ${serial} is ready.`);
  }

  const device = (...args) => run(adb, ['-s', serial, ...args]);

  await device('reverse', `tcp:${CLIENT_PORT}`, `tcp:${CLIENT_PORT}`);
  await device('reverse', `tcp:${API_PORT}`, `tcp:${API_PORT}`);
  log(`Forwarded ports ${CLIENT_PORT} and ${API_PORT} into the emulator.`);

  if (!(await isDevServerUp())) {
    log(`Nothing is answering on ${APP_ORIGIN}. Start it with "npm run dev" in another terminal.`);
  }

  if (options.open) {
    await device('shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', APP_ORIGIN, 'com.android.chrome');
    log(`Opened ${APP_ORIGIN} in the emulator's Chrome.`);
  }

  if (!options.hideWebGL) {
    log('Leaving WebGL on (--webgl). Port forwards stay in place until the emulator restarts.');
    return;
  }

  await device('forward', `tcp:${DEVTOOLS_PORT}`, 'localabstract:chrome_devtools_remote');

  const cleanUp = async () => {
    await device('forward', '--remove', `tcp:${DEVTOOLS_PORT}`).catch(() => undefined);
    log('Stopped. The emulator and its dev-server port forwards are still up; reloaded pages use WebGL again.');
    process.exit(0);
  };
  process.on('SIGINT', cleanUp);
  process.on('SIGTERM', cleanUp);

  log('Keeping game tabs on the Canvas renderer. Press Ctrl-C to stop.');
  await keepWebGLHidden();
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
