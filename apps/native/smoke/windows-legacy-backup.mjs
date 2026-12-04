// Puts sealed Klaxon 1 backups through a built Windows Planner and compares what its backup commands return
// with the Python exporter's files, byte for byte. It is not part of any workflow.
//
// 1. Build the app:      node apps/native/package-windows-planner.mjs --side-by-side
// 2. Seal the fixtures:  set KLAXON_SEALED_DIR to an empty directory and run
//                        cargo test --manifest-path apps/native/legacy-import/Cargo.toml --test python_parity matches
// 3. Run:                node --test apps/native/smoke/windows-legacy-backup.mjs
//    with KLAXON_SEALED_DIR still set, and KLAXON_PLANNER_EXE if the app is not the side-by-side build for
//    https://offline-proof-v2.convex.cloud.
//
// The planner stays on its sign-in screen. The backup commands answer the main window whether or not anyone is
// signed in, so the test calls them from that page the way Settings does: sizes first, then base64 pieces, then
// the passphrases.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(new URL('../../web/package.json', import.meta.url))('playwright-core');
const executable = process.env.KLAXON_PLANNER_EXE ?? fileURLToPath(new URL(
  '../src-tauri/target/windows-side-by-side/for-offline-proof-v2/cargo/release/klaxon-planner.exe', import.meta.url));
const sealed = process.env.KLAXON_SEALED_DIR;
const pieceBytes = 768 * 1024;

// Runs in the planner page. It mirrors apps/web/src/settings/legacy-backup.ts.
async function convertInPage({ archives, passphrases, pieceBytes }) {
  const invoke = window.__TAURI_INTERNALS__.invoke;
  const started = performance.now();
  try {
    await invoke('legacy_backup_begin', { sizes: archives.map(archive => atob(archive).length) });
    for (const [index, archive] of archives.entries()) {
      const bytes = atob(archive);
      for (let start = 0; start < bytes.length; start += pieceBytes) {
        await invoke('legacy_backup_chunk', { index, chunk: btoa(bytes.slice(start, start + pieceBytes)) });
      }
    }
    const value = await invoke('legacy_backup_convert', { passphrases });
    return { value, milliseconds: Math.round(performance.now() - started) };
  } catch (error) {
    return { error };
  }
}

test('a built Windows Planner converts sealed Klaxon 1 backups to the exporter\'s files', { timeout: 300_000 }, async t => {
  assert.equal(process.platform, 'win32', 'Run this on Windows');
  assert.ok(sealed, 'Set KLAXON_SEALED_DIR to the directory the parity test filled');
  const cases = (await readdir(sealed, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  assert.ok(cases.includes('single-fields') && cases.includes('single-v16-wal') && cases.includes('app-two-backups'),
    'Expected the sealed fixture cases, found ' + cases.join(', '));

  const scratch = await mkdtemp(join(tmpdir(), 'klaxon-legacy-backup-'));
  const [profile, local, roaming] = ['WebView2', 'Local', 'Roaming'].map(name => join(scratch, name));
  for (const directory of [profile, local, roaming]) await mkdir(directory);
  // A scratch profile and data root: an installed Planner on the same machine is left alone.
  const host = spawn(executable, [], { windowsHide: true, stdio: 'ignore', env: { ...process.env, TEMP: scratch, TMP: scratch,
    LOCALAPPDATA: local, APPDATA: roaming, WEBVIEW2_USER_DATA_FOLDER: profile,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=0 --remote-debugging-address=127.0.0.1' } });
  const exited = new Promise(resolve => host.once('close', resolve));
  let browser;
  t.after(async () => {
    await browser?.close().catch(() => undefined);
    host.kill();
    await exited;
    await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  });

  let port;
  for (const deadline = Date.now() + 60_000; !port; await delay(250)) {
    assert.ok(host.exitCode === null, 'The planner exited before its window opened');
    assert.ok(Date.now() < deadline, 'The planner did not start its WebView');
    for (const file of ['EBWebView/DevToolsActivePort', 'DevToolsActivePort']) {
      port ??= await readFile(join(profile, file), 'utf8').then(text => Number(text.split('\n')[0]) || undefined, () => undefined);
    }
  }
  browser = await chromium.connectOverCDP('http://127.0.0.1:' + port);
  let page;
  for (const deadline = Date.now() + 60_000; !page; await delay(250)) {
    assert.ok(Date.now() < deadline, 'The planner window did not load');
    page = browser.contexts().flatMap(context => context.pages()).find(candidate => candidate.url().startsWith('http://tauri.localhost/'));
  }
  page.setDefaultTimeout(30_000);
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.__KLAXON_NATIVE_OWNER_SESSION__.platform), 'windows');

  const read = async name => {
    const directory = join(sealed, name);
    const count = (await readdir(directory)).filter(file => file.endsWith('.klaxonbak')).length;
    const numbers = Array.from({ length: count }, (_, index) => index + 1);
    return {
      archives: await Promise.all(numbers.map(async number => (await readFile(join(directory, number + '.klaxonbak'))).toString('base64'))),
      passphrases: await Promise.all(numbers.map(number => readFile(join(directory, number + '.passphrase'), 'utf8'))),
      expected: Object.fromEntries(await Promise.all(['manifest', 'projection', 'report']
        .map(async key => [key, await readFile(join(directory, key + '.json'), 'utf8')]))),
    };
  };
  for (const name of cases) {
    const { archives, passphrases, expected } = await read(name);
    const result = await page.evaluate(convertInPage, { archives, passphrases, pieceBytes });
    const bytes = archives.reduce((total, archive) => total + Buffer.from(archive, 'base64').length, 0);
    const size = Object.values(expected).reduce((total, text) => total + Buffer.byteLength(text), 0);
    if (size > 1024 * 1024) {
      assert.deepEqual(result.error, { code: 'over_limit', bytes: size }, name);
      t.diagnostic(`${name}: ${archives.length} backup(s), ${bytes} bytes, refused as ${size} bytes of import data`);
      continue;
    }
    assert.equal(result.error, undefined, name + ': ' + JSON.stringify(result.error));
    for (const key of ['manifest', 'projection', 'report']) {
      assert.ok(result.value[key] === expected[key], `${name}: ${key}.json differs from the Python exporter`);
    }
    assert.deepEqual(Object.keys(result.value).sort(), ['manifest', 'projection', 'report']);
    t.diagnostic(`${name}: ${archives.length} backup(s), ${bytes} bytes in, ${size} bytes out, ${result.milliseconds} ms`);
  }

  // Refusals come back as a short code and the position of the backup, and leave nothing staged.
  const { archives, passphrases } = await read('app-two-backups');
  const attempt = input => page.evaluate(convertInPage, { pieceBytes, ...input });
  assert.deepEqual((await attempt({ archives, passphrases: [passphrases[0], passphrases[0]] })).error, { code: 'wrong_passphrase', backup: 1 });
  assert.deepEqual((await attempt({ archives, passphrases: ['', passphrases[1]] })).error, { code: 'wrong_passphrase', backup: 0 });
  assert.deepEqual((await attempt({ archives: [Buffer.alloc(4096, 7).toString('base64')], passphrases: ['x'] })).error,
    { code: 'not_a_backup', backup: 0 });
  const damaged = Buffer.from(archives[0], 'base64');
  damaged[damaged.length - 1] ^= 1;
  assert.deepEqual((await attempt({ archives: [damaged.toString('base64')], passphrases: [passphrases[0]] })).error,
    { code: 'wrong_passphrase', backup: 0 });
  assert.deepEqual(await page.evaluate(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const refusal = command => command.then(() => 'accepted', error => error);
    return [
      await refusal(invoke('legacy_backup_convert', { passphrases: ['x'] })),
      await refusal(invoke('legacy_backup_begin', { sizes: [1] })),
      await refusal(invoke('legacy_backup_begin', { sizes: Array(9).fill(4096) })),
      await refusal(invoke('legacy_backup_chunk', { index: 0, chunk: btoa('nothing was begun') })),
    ];
  }), [{ code: 'unavailable' }, 'unavailable', 'unavailable', 'unavailable']);
  // The sign-in screen is still there: the commands changed nothing in the page.
  assert.ok(await page.getByRole('button', { name: 'Sign in', exact: true }).isVisible());
});
