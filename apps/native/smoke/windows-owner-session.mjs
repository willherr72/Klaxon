import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { withWindowsHost } from '../../../spikes/p0/native/smoke.mjs';
import { hostedProviderConnections } from '../../../spikes/p0/build-policy.mjs';
import { verifyAssets } from '../asset-manifest.mjs';

const { values: { 'installer-payload': installerPayload, 'side-by-side': sideBySide } } = parseArgs({
  options: { 'installer-payload': { type: 'boolean', default: false }, 'side-by-side': { type: 'boolean', default: false } },
});

async function checkStartupCalls(page) {
  await page.waitForFunction(() => performance.getEntriesByName('http://ipc.localhost/local_resume').length > 0);
  const calls = await page.evaluate(() => performance.getEntriesByType('resource')
    .map(entry => new URL(entry.name))
    .filter(url => url.origin === 'http://ipc.localhost' && ['/windows_capture_ready', '/windows_take_task_link', '/local_resume'].includes(url.pathname))
    .map(url => url.pathname));
  assert.deepEqual(calls.slice(0, 3), ['/windows_capture_ready', '/windows_take_task_link', '/local_resume']);
}

test('packaged Windows planner restores its signed-out window and consumes cold and warm activation', { timeout: 180_000 }, async t => {
  const origin = 'https://offline-proof-v2.convex.cloud';
  const identifier = sideBySide ? 'com.klaxon.planner' : 'dev.klaxon.v2.candidate.offline-proof-v2';
  const schemePrefix = sideBySide ? 'klaxon-planner-' : 'klaxon-v2-';
  const taskLink = schemePrefix + 'offline-proof-v2://task/' + encodeURIComponent("workspace/'old") + '/' + encodeURIComponent("task'()é/?#");
  const flavor = sideBySide ? 'windows-side-by-side' : 'windows-owner-session';
  const build = fileURLToPath(new URL('../src-tauri/target/' + flavor + '/for-offline-proof-v2/', import.meta.url));
  const config = JSON.parse(await readFile(join(build, installerPayload ? 'tauri.installer.conf.json' : 'tauri.conf.json'), 'utf8'));
  const binaryName = sideBySide ? 'klaxon-planner' : installerPayload ? 'klaxon-planner-candidate-offline-proof-v2' : 'klaxon-planner-candidate';
  assert.equal(config.identifier, identifier);
  assert.equal(config.mainBinaryName, binaryName);
  const policy = 'connect-src ' + hostedProviderConnections(origin);
  assert.ok(config.app.security.csp.split('; ').includes(policy));
  const manifestPath = join(build, installerPayload ? 'installer-asset-manifest.json' : 'asset-manifest.json');
  await verifyAssets(join(build, installerPayload ? 'installer-dist' : 'dist'), manifestPath);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const modules = manifest.files.filter(file => /^assets\/Development-[\w-]+\.js$/.test(file.path));
  assert.equal(modules.length, 1);

  // Windows known folders can differ from APPDATA/LOCALAPPDATA inherited by the test.
  const known = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "ConvertTo-Json -Compress -InputObject @([Environment]::GetFolderPath('LocalApplicationData'),[Environment]::GetFolderPath('ApplicationData'))"],
  { encoding: 'utf8', windowsHide: true });
  const roots = new Set([...JSON.parse(known), process.env.LOCALAPPDATA, process.env.APPDATA]);
  const candidateDirs = [];
  for (const base of roots) {
    assert.ok(base);
    const directory = join(base, identifier);
    assert.ok(!existsSync(directory), 'Use a fresh synthetic candidate profile');
    candidateDirs.push(directory);
  }
  const base = await realpath(tmpdir());
  const scratch = await mkdtemp(join(base, 'klaxon-owner-window-'));
  try {
    const profile = join(scratch, 'WebView2');
    const local = join(scratch, 'Local');
    const roaming = join(scratch, 'Roaming');
    for (const dir of [profile, local, roaming]) await mkdir(dir);
    const env = { TEMP: scratch, TMP: scratch, LOCALAPPDATA: local, APPDATA: roaming,
      KLAXON_PLANNER_ORIGIN: 'https://different-offline-proof.convex.cloud' };
    const release = join(build, 'cargo', 'release');
    const binary = binaryName + '.exe';
    let executable = join(release, binary);
    if (installerPayload) {
      const { version } = JSON.parse(await readFile(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
      const product = sideBySide ? 'Klaxon Planner' : 'Klaxon Planner Candidate - offline-proof-v2';
      const installer = join(release, 'bundle', 'nsis', `${product}_${version}_x64-setup.exe`);
      executable = join(scratch, binary);
      const contents = execFileSync('7z', ['x', '-so', installer, binary], { maxBuffer: 64 * 1024 * 1024, windowsHide: true });
      await writeFile(executable, contents, { flag: 'wx' });
    }
    const bytes = await readFile(executable);
    const pe = bytes.readUInt32LE(0x3c);
    assert.equal(bytes.readUInt32LE(pe), 0x4550);
    assert.equal(bytes.readUInt16LE(pe + 4), 0x8664, 'Expected a Windows x64 candidate');
    assert.equal(bytes.readUInt16LE(pe + 24), 0x20b, 'Expected a PE32+ header');
    assert.equal(bytes.readBigUInt64LE(pe + 24 + 112 + 4 * 8), 0n, 'Expected an unsigned fixture');
    for (const label of ['tray-toggle-capture-shortcut', 'Enable Ctrl+Alt+T for quick capture', 'Disable Ctrl+Alt+T for quick capture', 'Ctrl+Alt+T is already in use (retry)']) {
      assert.ok(bytes.includes(Buffer.from(label)), 'Missing candidate tray action text: ' + label);
    }
    const capture = { hosts: new Set(), browsers: new Set() };
    await withWindowsHost(executable, profile, async page => {
      page.setDefaultTimeout(10_000);
      const signIn = page.getByRole('button', { name: 'Sign in', exact: true });
      const captureEditor = page.getByRole('textbox', { name: 'Capture text', exact: true });
      await signIn.waitFor();
      const signedOutUrl = page.url();
      assert.equal(new URL(signedOutUrl).hash, '#/today');
      assert.equal(await captureEditor.count(), 0);
      // Read Chromium's completed IPC fetches before making any test IPC calls.
      await checkStartupCalls(page);
      assert.ok(await page.getByLabel('Username').isEnabled());
      assert.ok(await page.getByLabel('Password').isEnabled());
      const observed = await page.evaluate(async () => {
        const bridge = window.__KLAXON_NATIVE_OWNER_SESSION__;
        const invoke = window.__TAURI_INTERNALS__.invoke;
        const scope = { userId: 'synthetic-owner', workspaceId: 'synthetic-workspace', workspacePublicId: 'synthetic-public' };
        const entry = { operationId: crypto.randomUUID(), publicId: crypto.randomUUID(), body: 'Synthetic unsent capture' };
        return {
          origin: bridge.origin, platform: bridge.platform, frozen: Object.isFrozen(bridge),
          development: '__KLAXON_NATIVE_DEVELOPMENT__' in window,
          resume: await invoke('local_resume').catch(error => String(error)),
          owner: await invoke('windows_session_owner').catch(error => String(error)),
          pendingLink: await invoke('windows_take_task_link').catch(error => String(error)),
          access: await invoke('local_access', { forceRefresh: false }).catch(error => String(error)),
          revoke: await invoke('local_revoke').catch(error => String(error)),
          missingCredentials: await invoke('windows_sign_in', {}).catch(error => String(error)),
          fixtureCommand: await invoke('local_provider_origin').catch(error => String(error)),
          pendingRead: await invoke('windows_pending_capture_read', { scope }).catch(error => String(error)),
          pendingSave: await invoke('windows_pending_capture_save', { scope, entry }).catch(error => String(error)),
          pendingClear: await invoke('windows_pending_capture_clear', { scope, operationId: entry.operationId }).catch(error => String(error)),
          // The missing required arguments stop this registration check before any OS handoff.
          noteMissingArgs: await invoke('windows_open_obsidian_note', {}).catch(error => String(error)),
        };
      });
      const { missingCredentials, noteMissingArgs, ...session } = observed;
      assert.match(missingCredentials, /invalid args.*windows_sign_in.*username/i);
      assert.match(noteMissingArgs, /invalid args.*windows_open_obsidian_note.*vault/i);
      assert.deepEqual(session, { origin, platform: 'windows', frozen: true, development: false,
        resume: 'signed-out', owner: 'signed-out', pendingLink: null, access: 'signed-out', revoke: 'signed-out',
        fixtureCommand: 'Command local_provider_origin not found',
        pendingRead: 'signed-out', pendingSave: 'signed-out', pendingClear: 'signed-out' });

      // Leave a synthetic, unsubmitted edit and retain a handle to the original DOM node.
      const username = page.getByLabel('Username');
      await username.fill('unsaved-owner-smoke');
      const input = await username.elementHandle();
      const delivery = await page.evaluateHandle(() => {
        const events = { captures: [], links: [] };
        window.addEventListener('klaxon-windows-quick-capture', event => events.captures.push(event.detail ?? null));
        window.addEventListener('klaxon-windows-task-link', event => events.links.push(event.detail));
        return events;
      });
      try {
        assert.equal(capture.hosts.size, 1);
        const [pid, created] = [...capture.hosts][0].split(':');
        const probe = fileURLToPath(new URL('./windows-owner-window.ps1', import.meta.url));
        function restoreWindow(extraArgs) {
          const result = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', probe,
            '-HostProcessId', pid, '-CreatedTicks', created, '-Executable', executable,
            '-WindowTitle', sideBySide ? 'Klaxon Planner' : 'Klaxon', ...extraArgs], {
            env: { ...process.env, ...env, WEBVIEW2_USER_DATA_FOLDER: profile },
            windowsHide: true, timeout: 45_000, encoding: 'utf8',
          }));
          assert.equal(result.host, Number(pid));
          assert.notEqual(result.second, result.host);
          assert.equal(result.exitCode, 0);
          assert.ok(result.trayHwnd > 0 && result.trayHwnd !== result.hwnd);
          return result;
        }
        const normal = restoreWindow([]);
        assert.deepEqual(await delivery.jsonValue(), { captures: [], links: [] });
        const result = restoreWindow(['-QuickCapture']);
        assert.equal(result.hwnd, normal.hwnd);
        assert.equal(result.trayHwnd, normal.trayHwnd);
        // Do not mark the renderer ready here. The actual mounted planner must have done it.
        await page.waitForFunction(events => events.captures.length > 0, delivery);
        assert.deepEqual(await delivery.jsonValue(), { captures: [null], links: [] });
        for (const extra of [
          ['-TaskLink', taskLink.replace(schemePrefix, sideBySide ? 'klaxon-v2-' : 'klaxon-planner-')],
          ['-TaskLink', taskLink.replace('offline-proof-v2', 'other-offline-proof')],
          ['-TaskLink', taskLink.replace('%2F', '%2f')],
          ['-TaskLink', taskLink, '-QuickCapture'],
        ]) {
          assert.equal(restoreWindow(extra).hwnd, normal.hwnd);
        }
        const linked = restoreWindow(['-TaskLink', taskLink]);
        assert.equal(linked.hwnd, normal.hwnd);
        assert.equal(linked.trayHwnd, normal.trayHwnd);
        await page.waitForFunction(events => events.links.length > 0, delivery);
        assert.deepEqual(await delivery.jsonValue(), { captures: [null], links: [taskLink] });
        assert.equal(await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('windows_take_task_link')), null);
        t.diagnostic('Canonical link reached the original window once from PID ' + linked.second + '. Foreign, noncanonical and extra arguments produced no activation event.');
        assert.equal(page.url(), signedOutUrl);
        assert.ok(await signIn.isVisible());
        assert.equal(await captureEditor.count(), 0);
        assert.equal(await input.evaluate(node => node.isConnected && node === document.querySelector('#username')), true);
        assert.equal(await username.inputValue(), 'unsaved-owner-smoke');
        assert.equal(await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('windows_capture_ready')), false);
        for (const label of ['tray-show', 'Open Klaxon', 'tray-quit', 'Quit', 'Quick capture']) assert.ok(bytes.includes(Buffer.from(label)));
        t.diagnostic(`Host PID ${pid} restored HWND ${result.hwnd} with its unsaved edit. Ordinary PID ${normal.second} and quick-capture PID ${result.second} exited 0. Foreground match ${result.foreground}. Owned tray HWND ${result.trayHwnd}.`);
      } finally {
        await delivery.dispose();
        await input.dispose();
      }
      const [moduleResponse, response] = await Promise.all([
        page.waitForResponse('http://tauri.localhost/' + modules[0].path),
        page.reload(),
      ]);
      assert.equal(createHash('sha256').update(await moduleResponse.body()).digest('hex'), modules[0].sha256);
      const csp = await response.headerValue('content-security-policy');
      assert.ok(csp.split(';').some(part => part.trim() === policy));
      await signIn.waitFor();
      assert.equal(await captureEditor.count(), 0);
      assert.equal(await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('windows_take_task_link')), null);
    }, capture, env, ['--quick-capture']);
    await withWindowsHost(executable, profile, async page => {
      await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
      await checkStartupCalls(page);
      assert.equal(new URL(page.url()).hash, '#/today');
      assert.equal(await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('windows_take_task_link')), null);
      assert.equal(capture.hosts.size, 2);
      t.diagnostic('A fresh process launched with the canonical link reached the signed-out Today route and left no pending link.');
    }, capture, env, [taskLink]);
    if (sideBySide) {
      assert.ok(candidateDirs.some(dir => existsSync(join(dir, 'for-offline-proof-v2'))),
        'Expected Tauri to create the deployment-specific WebView directory inside the Planner data root');
    }
  } finally {
    assert.equal(dirname(await realpath(scratch)), base);
    assert.match(basename(scratch), /^klaxon-owner-window-[a-z0-9]+$/i);
    await rm(scratch, { recursive: true, maxRetries: 12, retryDelay: 250 });
    // A first launch may create an empty application directory. Any persistent data
    // outside the disposable WebView profile requires inspection.
    for (const directory of candidateDirs) {
      const webview = join(directory, 'for-offline-proof-v2');
      if (sideBySide && existsSync(webview)) await rmdir(webview);
      if (existsSync(directory)) await rmdir(directory);
    }
  }
});
