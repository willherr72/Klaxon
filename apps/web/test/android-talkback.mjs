// Run on Windows with the cached API 36 Google Play image, SDK build tools 36.0.0 and JAVA_HOME (JDK 17+).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { interceptDevelopment, deployment, task } from './development-transport.mjs';
import { assets, entry } from './planner-fixture.mjs';
import { serial, withEmulator } from '../../native/smoke/android-emulator.mjs';
import { withWebViewForward } from '../../../spikes/p0/native/smoke.mjs';

const probeId = 'dev.klaxon.talkbackprobe';
const talkBack = 'com.google.android.marvin.talkback/.TalkBackService';
const title = 'Review the daily checklist';
const close = 'Close task';

async function packageProbe(root, sdk) {
  const build = join(sdk, 'build-tools/36.0.0');
  const android = join(sdk, 'platforms/android-36/android.jar');
  const bin = name => join(process.env.JAVA_HOME, 'bin', name + '.exe');
  const run = (exe, ...args) => execFileSync(exe, args, { cwd: root, windowsHide: true });
  const source = fileURLToPath(new URL('./TalkBackProbe.java', import.meta.url));
  const classes = join(root, 'classes');
  await mkdir(classes, { recursive: true });
  run(bin('javac'), '--release', '17', '-cp', android, '-d', classes, source);
  run(bin('jar'), 'cf', 'probe.jar', '-C', classes, '.');
  run(bin('java'), '-cp', join(build, 'lib/d8.jar'), 'com.android.tools.r8.D8', '--min-api', '36',
    '--lib', android, '--output', root, 'probe.jar');
  await writeFile(join(root, 'AndroidManifest.xml'), `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="${probeId}">
    <uses-sdk android:minSdkVersion="36" android:targetSdkVersion="36"/>
    <application android:testOnly="true" android:debuggable="true"/>
    <instrumentation android:name=".TalkBackProbe" android:targetPackage="${probeId}"/>
  </manifest>`);
  run(join(build, 'aapt2.exe'), 'link', '-I', android, '--manifest', 'AndroidManifest.xml', '-o', 'probe.apk');
  run(bin('jar'), 'uf', 'probe.apk', 'classes.dex');
  run(join(build, 'zipalign.exe'), '-f', '4', 'probe.apk', 'aligned.apk');
  run(bin('keytool'), '-genkeypair', '-keystore', 'fixture.p12', '-storepass', 'fixture-only',
    '-keypass', 'fixture-only', '-alias', 'fixture', '-dname', 'CN=TalkBack fixture', '-keyalg', 'RSA', '-validity', '2');
  run(bin('java'), '-jar', join(build, 'lib/apksigner.jar'), 'sign', '--ks', 'fixture.p12',
    '--ks-pass', 'pass:fixture-only', '--out', 'signed.apk', 'aligned.apk');
  return join(root, 'signed.apk');
}

async function until(check, message, timeout = 40000) {
  const end = Date.now() + timeout;
  do {
    if (await check()) return;
    await delay(250);
  } while (Date.now() < end);
  assert.fail(message);
}

// Keep one console connection for all four transitions so host process startup
// cannot stretch a tap beyond Android's gesture deadline.
async function withTouchscreen(adb, action) {
  const name = adb('emu', 'avd', 'name').split('\n')[0].trim();
  const socket = createConnection({ host: '127.0.0.1', port: Number(serial.slice('emulator-'.length)) });
  socket.setTimeout(30000, () => socket.destroy(new Error('Emulator console timed out')));
  const lines = createInterface({ input: socket, crlfDelay: Infinity });
  const replies = lines[Symbol.asyncIterator]();
  async function reply() {
    const data = [];
    for (;;) {
      const { value, done } = await replies.next();
      assert.ok(!done && !value.startsWith('KO'), 'Emulator console rejected the command');
      if (value.trim() === 'OK') return data;
      data.push(value.trim());
    }
  }
  try {
    await once(socket, 'connect');
    await reply();
    const token = (await readFile(join(homedir(), '.emulator_console_auth_token'), 'utf8')).trim();
    socket.write('auth ' + token + '\n');
    await reply();
    socket.write('avd name\n');
    assert.deepEqual(await reply(), [name]);
    await action(async (x, y, state) => {
      assert.ok(Number.isInteger(x) && Number.isInteger(y));
      socket.write(`event mouse ${x} ${y} 0 ${state}\n`);
      await reply();
    });
  } finally {
    lines.close();
    socket.destroy();
  }
}

async function exercise(t, adb, site, apk) {
  const shell = (...args) => adb('shell', ...args);
  // First boot can finish before System UI draws the status bar. Its arrival resizes
  // and can recreate foreground activities. Start Chrome only after that transition.
  await until(() => shell('dumpsys', 'window', 'windows').split(/(?=Window #\d+ Window\{)/)
    .some(window => /Window #\d+ Window\{[^}]+ StatusBar\}/.test(window)
      && window.includes('mDrawState=HAS_DRAWN')), 'Waiting for Android StatusBar to finish drawing', 150000);
  assert.ok(shell('pm', 'path', 'com.google.android.marvin.talkback').includes('/talkback.apk'));
  const version = shell('dumpsys', 'package', 'com.google.android.marvin.talkback').match(/versionName=(\S+)/)[1];
  assert.match(adb('install', '-r', '-t', apk), /Success/);
  // Grant the two first-run notification prompts before they can cover the planner.
  shell('settings', 'put', 'global', 'hide_error_dialogs', '1');
  for (const pkg of ['com.android.chrome', 'com.google.android.marvin.talkback']) {
    shell('pm', 'grant', pkg, 'android.permission.POST_NOTIFICATIONS');
  }
  shell('settings', 'put', 'secure', 'enabled_accessibility_services', talkBack);
  shell('settings', 'put', 'secure', 'accessibility_enabled', '1');
  const bound = () => {
    const state = shell('dumpsys', 'accessibility');
    return state.includes('Bound services:{Service[label=TalkBack,') &&
      state.includes('touchExplorationEnabled=true') && state.includes('serviceHandlesDoubleTap=true');
  };
  await until(bound, 'TalkBack did not bind with touch exploration and double-tap handling', 90000);
  console.log('Bound TalkBack', version, 'with touch exploration and double-tap handling');
  shell('am', 'set-debug-app', '--persistent', 'com.android.chrome');
  shell("echo 'chrome --disable-fre --no-first-run --disable-default-browser-promo --disable-search-engine-choice-screen' > /data/local/tmp/chrome-command-line");
  shell('am', 'start', '-W', '-n', 'com.android.chrome/com.google.android.apps.chrome.Main', '-d', 'about:blank');
  await withWebViewForward(adb, serial, 'localabstract:chrome_devtools_remote', async port => {
    const endpoint = 'http://127.0.0.1:' + port;
    await until(async () => {
      const response = await fetch(endpoint + '/json/version', { signal: AbortSignal.timeout(1500) }).catch(() => null);
      await response?.body?.cancel();
      return response?.ok;
    }, 'Chrome debugging socket did not open');
    const browser = await chromium.connectOverCDP(endpoint, { noDefaults: true });
    try {
      console.log('Chrome', browser.version(), 'on', shell('getprop', 'ro.build.fingerprint'));
      const context = browser.contexts()[0];
      const transport = await interceptDevelopment(context, t, entry);
      await context.route(entry + '**', route => {
        const url = route.request().url();
        if (!site.has(url)) return route.fulfill({ status: 404, body: '' });
        const contentType = url.endsWith('.js') ? 'text/javascript' : url.endsWith('.css') ? 'text/css' : 'text/html';
        return route.fulfill({ contentType, body: site.get(url) });
      });
      const page = context.pages()[0] ?? await context.newPage();
      await context.addInitScript(() => Object.defineProperty(navigator, 'onLine', { get: () => true }));
      await page.goto(entry + '#/today');
      await page.bringToFront();
      await page.getByLabel('Username').fill('test-owner');
      await page.getByLabel('Password').fill('inert-password');
      await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
      const agenda = await transport.agendaRequested.next();
      const item = { ...task('talkback-today', title), plannedDate: agenda.args.localDate };
      agenda.respond({ planned: [item] });
      const button = name => page.getByRole('button', { name, exact: true });
      const logs = () => shell('logcat', '-d', '-s', 'KlaxonTalkBack:I', '*:S');
      async function phase(name, label) {
        await button(label).scrollIntoViewIfNeeded();
        assert.ok(bound());
        // Keep the observer alive while the host supplies the synthetic task response.
        shell('am instrument -w -e phase ' + name + ' ' + probeId + '/.TalkBackProbe </dev/null >/dev/null 2>&1 &');
        async function waitForLog(marker) {
          let match;
          await until(() => {
            const output = logs();
            assert.ok(!output.includes('FAIL '), output);
            match = output.split(/\r?\n/).find(line => line.includes(marker));
            return match;
          }, 'Missing Android observation: ' + marker);
          return match;
        }
        const center = await waitForLog('CENTER ' + label);
        const [x, y] = center.trim().split(/\s+/).slice(-2).map(Number);
        // Explore by touch, allowing Chrome to update its native hit test on a cold boot.
        // Double-tap the Chrome toolbar, away from the target, to activate TalkBack's focused node.
        await withTouchscreen(adb, async contact => {
          await contact(60, 90, 1);
          await delay(400);
          await contact(60, 90, 0);
          await delay(600);
          await until(async () => {
            const output = logs();
            assert.ok(!output.includes('FAIL '), output);
            if (output.includes(': FOCUSED ' + label)) return true;
            await contact(x, y, 1);
            await delay(400);
            await contact(x + 3, y, 1);
            await delay(450);
            await contact(x + 3, y, 0);
            await delay(850);
            return false;
          }, 'Missing native accessibility focus on ' + label, 55000);
          for (const state of [1, 0, 1, 0]) {
            await contact(60, 90, state);
            await delay(45);
          }
        });
      }
      shell('logcat', '-c');
      await phase('open', title);
      const detail = await transport.taskRequested.next();
      assert.equal(detail.args.publicId, item.publicId);
      detail.respond(item);
      const detailRegion = page.getByRole('region', { name: 'Task details' });
      const titleInput = detailRegion.getByLabel('Title', { exact: true });
      await until(async () => await titleInput.count() === 1 && await titleInput.inputValue() === title,
        'The selected task did not load');
      await until(() => logs().includes('PASS ' + title), 'Task details were not observed by Android');
      await phase('close', close);
      await page.waitForURL('**/#/today');
      await button(title).waitFor();
      await until(() => {
        const output = logs();
        assert.ok(!output.includes('FAIL '), output);
        return output.includes('PASS ' + close);
      }, 'Missing close result');
      assert.ok(bound());
      assert.match(logs(), /RETURN_FOCUS opener=true/);
      console.log(logs());
    } finally { await browser.close(); }
  });
  assert.ok(!adb('forward', '--list').split(/\r?\n/).some(row => row.startsWith(serial + ' ')));
}

test('Android TalkBack opens and closes the Today task using accessibility focus', { timeout: 600000 }, async t => {
  assert.ok(process.env.JAVA_HOME, 'Set JAVA_HOME to a cached JDK 17 or newer');
  const sdk = join(process.env.LOCALAPPDATA, 'Android/Sdk');
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'klaxon-talkback-'));
  try {
    const site = await assets(join(root, 'site'), deployment);
    const apk = await packageProbe(root, sdk);
    await withEmulator(root, sdk, adb => exercise(t, adb, site, apk));
  } finally {
    const resolved = await realpath(root);
    assert.equal(dirname(resolved), temp);
    assert.match(basename(resolved), /^klaxon-talkback-[a-z0-9]+$/i);
    await rm(resolved, { recursive: true, force: true, maxRetries: 15, retryDelay: 300 });
  }
});
