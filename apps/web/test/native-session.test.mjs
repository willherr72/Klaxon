import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { linuxLocation } from './linux-location.mjs';
import { interceptDevelopment, task } from './development-transport.mjs';
// On desktop the Inbox is under More; openRoute opens the menu first when a link is not in the bar.
import { openRoute } from './planner-fixture.mjs';

const entry = 'http://tauri.localhost/';
const loopback = 'http://127.0.0.1:3230';
let browser, assets;
async function buildAssets(mode) {
  const result = await build({ root: fileURLToPath(new URL('..', import.meta.url)),
    mode, plugins: mode === 'native-linux-owner' ? [linuxLocation] : [], logLevel: 'silent', build: { write: false } });
  return new Map(result.output.map(file => [file.fileName, file.source ?? file.code]));
}
async function buildOwnerAssets(platform, origin, sideBySide = false) {
  const previousSideBySide = process.env.KLAXON_PLANNER_SIDE_BY_SIDE;
  const previous = process.env.KLAXON_PLANNER_ORIGIN;
  try {
    process.env.KLAXON_PLANNER_ORIGIN = origin;
    process.env.KLAXON_PLANNER_SIDE_BY_SIDE = sideBySide ? '1' : '0';
    return await buildAssets('native-' + platform + '-owner');
  } finally {
    if (previousSideBySide === undefined) delete process.env.KLAXON_PLANNER_SIDE_BY_SIDE;
    else process.env.KLAXON_PLANNER_SIDE_BY_SIDE = previousSideBySide;
    if (previous === undefined) delete process.env.KLAXON_PLANNER_ORIGIN;
    else process.env.KLAXON_PLANNER_ORIGIN = previous;
  }
}
before(async () => {
  assets = await buildAssets('native-development');
  browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
});
after(() => browser?.close());

/** The native side of reminder alerts with nothing waiting, which is all these tests need of it. */
const alertsReply = args => args.action === 'take' ? { actions: [] }
  : args.action === 'state' ? { enabled: true, sound: 'default', autostart: false } : null;
/** The same on the phone, with everything allowed. */
const androidAlertsReply = args => args.action === 'state' ? { enabled: true, notifications: 'granted', categoryOff: false, exactAlarms: true,
  batteryUnrestricted: true, backgroundRestricted: false } : alertsReply(args);

async function serveBundle(context, url, bundle) {
  await context.route(url + '**', route => {
    const path = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    const body = bundle.get(path);
    if (!body) return route.abort();
    const contentType = path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html';
    return route.fulfill({ body, contentType });
  });
}

async function openPlanner(t, platform, { origin = loopback, bundle = assets, settingsOrigin = origin, owner = false, resumeGate,
  viewport, update, waybar = false, offline = false, hash = '#/inbox', saved = true } = {}) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport });
  t.after(() => context.close());
  const transport = await interceptDevelopment(context, t, entry, origin);
  transport.androidOwner = owner && platform === 'android';
  await serveBundle(context, entry, bundle);

  const slot = { available: true, saved, commands: new Set() };
  const unexpected = [];
  t.after(() => assert.deepEqual(unexpected, []));
  await context.exposeFunction('invokeNative', async (command, args) => {
    slot.commands.add(command);
    switch (command) {
      case 'planner_check_update':
      case 'planner_download_update':
      case 'planner_install_update':
      case 'linux_show_download':
        if (!update) unexpected.push(command);
        return update?.(command, args);
      case 'local_resume':
        if (resumeGate) await resumeGate;
        slot.resumes = (slot.resumes ?? 0) + 1;
        if (slot.resumeError) throw new Error(slot.resumeError);
        if (slot.offlineResumes > 0) {
          slot.offlineResumes--;
          throw new Error('offline');
        }
        if (slot.resumeFailures > 0) {
          slot.resumeFailures--;
          throw new Error('retry-required');
        }
        if (slot.rotateOnResume) {
          slot.rotateOnResume = false;
          slot.access = transport.rotateNativeAccess();
        }
        if (!slot.available) throw new Error('retry-required');
        if (slot.pendingRevoke) {
          slot.saved = false;
          slot.pendingRevoke = false;
        }
        return slot.saved ? 'authenticated' : 'signed-out';
      case platform + '_sign_in':
        return slot.signIn(args);
      case platform + '_session_owner':
        return transport.nativeGrant.userId;
      case 'local_revoke':
        return slot.revoke();
      case 'local_access':
        if (!slot.available) throw new Error('retry-required');
        if (args.forceRefresh && slot.refreshFailures > 0) {
          slot.refreshFailures--;
          throw new Error(slot.refreshFailure ?? 'retry-required');
        }
        return slot.access ?? transport.nativeGrant.accessToken;
      case 't3_resumed':
        if (!slot.checkProject) unexpected.push(command);
        return slot.checkProject?.(args);
      case 't3_answer_captain':
      case 't3_captains':
      case 't3_assignment_target':
      case 't3_assign':
        if (!slot.dispatch) unexpected.push(command);
        return slot.dispatch?.(command, args);
      case 't3_thread_status':
        if (!slot.readThread) unexpected.push(command);
        return slot.readThread?.(args);
      case 'open_external':
        (slot.opened ??= []).push(args);
        if (slot.openFailure) throw new Error(slot.openFailure);
        return null;
      case platform + '_pending_capture_read':
      case platform + '_take_task_link':
      case 'take_android_task_link':
        return null;
      case 'take_android_share':
        return slot.takeShare?.(args) ?? null;
      case 'android_reminder_session': return [];
      case 'android_save_workspace_document': return slot.saveDocument(args);
      case platform + '_capture_ready': return slot.captureRequested ?? false;
      case 'linux_waybar':
        if (!waybar) unexpected.push(command);
        (slot.indicator ??= []).push(args);
        return null;
      case 'linux_window':
        (slot.windowActions ??= []).push(args.action);
        if (args.action === 'maximize') slot.maximized = !slot.maximized;
        return !!slot.maximized;
      case 'windows_window':
        assert.equal(args.action, 'state');
        return false;
      case 'linux_alerts':
      case 'windows_alerts':
      case 'android_alerts':
        if (slot.alerts) return slot.alerts(args);
        if (command === 'android_alerts') return androidAlertsReply(args);
        return args.action === 'set' ? slot.saveAlerts(args) : alertsReply(args);
      default:
        unexpected.push(command);
        throw new Error('Unexpected native command');
    }
  });
  if (offline) await context.addInitScript(() => Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, value: false }));
  await context.addInitScript(({ origin, platform, owner, waybar }) => {
    if (waybar) globalThis.__KLAXON_WAYBAR__ = true;
    if (owner) {
      globalThis.__KLAXON_NATIVE_OWNER_SESSION__ = Object.freeze({ origin, platform });
    } else {
      globalThis.__KLAXON_NATIVE_DEVELOPMENT__ = { origin, platform, interactiveSignIn: true,
        androidLoopback: platform === 'android' && origin === 'http://127.0.0.1:3230' };
    }
    globalThis.__TAURI_INTERNALS__ = { invoke: globalThis.invokeNative,
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } } };
  }, { origin: settingsOrigin, platform, owner, waybar });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(entry + hash);
  return { page, context, transport, slot };
}

for (const platform of ['windows', 'android']) {
  const origin = 'https://offline-proof-v2.convex.cloud';
  const phone = platform === 'android';
  const viewport = phone ? { width: 360, height: 800 } : undefined;
  const release = { version: '9.1.0', size: 12_500_000 };
  const current = JSON.parse(readFileSync(new URL('../../native/package.json', import.meta.url), 'utf8')).version;
  const versionKey = 'klaxon.planner.lastVersion:' + origin;
  let bundle;
  async function installed(t, update, offline = false) {
    bundle ??= await buildOwnerAssets(platform, origin, true);
    const planner = await openPlanner(t, platform, { origin, bundle, owner: true, viewport, update, offline });
    await planner.transport.queryAdded.next();
    planner.transport.publish([]);
    await planner.page.getByLabel('New task title').waitFor();
    return planner;
  }

  function foreground(page) {
    return page.evaluate(phone => {
      if (phone) globalThis.document.dispatchEvent(new Event('visibilitychange'));
      else globalThis.dispatchEvent(new Event('focus'));
    }, phone);
  }

  test(platform + ' shows the installed changelog once on upgrade and keeps it in App updates', async t => {
    bundle ??= await buildOwnerAssets(platform, origin, true);
    const { page } = await openPlanner(t, platform, { origin, bundle, owner: true, viewport, hash: '', update: () => release });
    const notes = page.getByRole('dialog', { name: 'What’s new' });
    const gotIt = notes.getByRole('button', { name: 'Got it' });
    await gotIt.waitFor();
    assert.ok((await notes.innerText()).includes('Klaxon Planner · ' + current));
    assert.ok((await notes.getByRole('listitem').count()) > 0);
    assert.doesNotMatch(await notes.innerText(), /\*\*|###|9\.1\.0/);
    assert.ok(await notes.evaluate(el => el.scrollWidth === el.clientWidth));
    assert.ok(await gotIt.evaluate(el => el.getBoundingClientRect().bottom <= globalThis.innerHeight));
    await foreground(page);
    if (phone) await page.goBack();
    else await gotIt.click();
    await notes.waitFor({ state: 'detached' });
    await page.waitForFunction(() => !globalThis.history.state?.klaxonLayer);
    await foreground(page);
    await page.reload();
    await page.locator('.board-column').first().waitFor();
    await openRoute(page, 'Settings');
    const settingsLayer = await page.evaluate(() => globalThis.history.state?.klaxonLayer);
    await page.getByRole('button', { name: 'What’s new in ' + current }).click();
    await gotIt.waitFor();
    await page.keyboard.press('Escape');
    await notes.waitFor({ state: 'detached' });
    await page.waitForFunction(layer => globalThis.history.state?.klaxonLayer === layer, settingsLayer);
    await page.getByRole('button', { name: 'Download update' }).waitFor();

    // Simulate a later upgrade, including a multi-digit version comparison.
    await page.evaluate(key => globalThis.localStorage.setItem(key, '2.0.9'), versionKey);
    await page.goto(entry + '?launch=again');
    await gotIt.click();
    assert.equal(await page.evaluate(key => globalThis.localStorage.getItem(key), versionKey), current);
  });

  test(platform + ' gives capture and notification launches priority over the changelog', async t => {
    const { page, slot, transport } = await installed(t, () => null);
    const notes = page.getByRole('dialog', { name: 'What’s new' });
    const lastVersion = () => page.evaluate(key => globalThis.localStorage.getItem(key), versionKey);
    if (phone) slot.takeShare = () => 'Shared thought';
    else slot.captureRequested = true;
    await page.goto(entry + '?launch=capture');
    assert.equal(await page.getByLabel('New thought').inputValue(), phone ? 'Shared thought' : '');
    assert.equal(await notes.count(), 0);
    assert.equal(await lastVersion(), null);

    slot.captureRequested = false;
    slot.takeShare = undefined;
    const action = { key: 'open', kind: 'open', scope: transport.nativeGrant.userId + '/personal-workspace', reminder: 'example' };
    slot.alerts = args => args.action === 'take' ? { actions: [action] } : (phone ? androidAlertsReply : alertsReply)(args);
    await page.goto(entry + '?launch=notification');
    await page.waitForURL(url => url.hash === '#/reminders/example');
    assert.equal(await notes.count(), 0);
    assert.equal(await lastVersion(), null);

    slot.alerts = undefined;
    await page.goto(entry + '?launch=board');
    await notes.waitFor();
    await notes.getByRole('button', { name: 'Got it' }).click();
  });

  test(platform + ' opens the published text in Dot from the daily briefing notification', { timeout: 30_000 }, async t => {
    const { page, slot, transport } = await installed(t, () => null);
    const now = Date.now();
    const briefing = 'Start with the encoder pinout comparison.';
    transport.briefingWindow = { day: new Date(now).toISOString().slice(0, 10), ready: true,
      notBefore: now - 60_000, expiresAt: now + 3_600_000, nextMorning: now + 86_400_000 };
    await page.evaluate(({ key, current, phone }) => globalThis.localStorage.setItem(key, phone ? '2.0.9' : current),
      { key: versionKey, current, phone });
    if (phone) {
      let tap = { key: 'read', scope: transport.nativeGrant.userId + '/personal-workspace', expiresAt: now + 3_600_000 };
      slot.alerts = args => {
        if (args.action === 'take') return { actions: [], openBriefing: tap };
        if (args.action === 'settle' && JSON.parse(args.payload).includes('read')) tap = undefined;
        return androidAlertsReply(args);
      };
    }
    await page.goto(entry + '?launch=briefing#/inbox');
    if (!phone) {
      const read = page.getByRole('button', { name: 'Read in Dot' });
      await read.waitFor();
      assert.ok(await read.evaluate(el => Boolean(globalThis.getComputedStyle(el).getPropertyValue('--planner-surface-raised'))));
      await read.click();
    }
    await page.waitForURL(url => url.hash === '#/dot');
    const request = await transport.agendaRequested.next();
    request.respond({ briefing });
    await page.getByText(briefing, { exact: true }).waitFor();
    assert.equal(await page.getByRole('dialog', { name: 'What’s new' }).count(), 0);
  });

  test(platform + ' skips the changelog on downgrade or when storage is unavailable', async t => {
    const { page } = await installed(t, () => null);
    const notes = page.getByRole('dialog', { name: 'What’s new' });
    await page.evaluate(key => globalThis.localStorage.setItem(key, '10.0.0'), versionKey);
    await page.goto(entry + '?launch=downgrade');
    await page.locator('.board-column').first().waitFor();
    await openRoute(page, 'Settings');
    assert.equal(await page.evaluate(key => globalThis.localStorage.getItem(key), versionKey), '10.0.0');
    await page.addInitScript(key => {
      const read = globalThis.Storage.prototype.getItem;
      globalThis.Storage.prototype.getItem = function (name) {
        if (name === key) throw new Error('Storage blocked');
        return read.call(this, name);
      };
    }, versionKey);
    await page.goto(entry + '?launch=blocked');
    await page.locator('.board-column').first().waitFor();
    await openRoute(page, 'Settings');
    await page.getByRole('button', { name: /^What’s new in / }).click();
    await notes.getByRole('button', { name: 'Got it' }).click();
  });

  test(platform + ' records the first signed-out install silently', async t => {
    bundle ??= await buildOwnerAssets(platform, origin, true);
    const { page, slot } = await openPlanner(t, platform, { origin, bundle, owner: true, viewport, hash: '',
      saved: false, update: () => null });
    // The form is visible but disabled while native session recovery is still in progress.
    await page.locator('#username:enabled').waitFor();
    assert.equal(await page.evaluate(key => globalThis.localStorage.getItem(key), versionKey), current);
    slot.saved = true;
    await page.reload();
    await page.locator('.board-column').first().waitFor();
    assert.equal(await page.getByRole('dialog', { name: 'What’s new' }).count(), 0);
  });

  test(platform + ' Planner quietly discovers updates on launch and foreground, with guarded navigation', async t => {
    const first = Promise.withResolvers();
    const calls = [];
    let reply = first.promise;
    const { page, transport } = await installed(t, command => {
      calls.push(command);
      return reply;
    });
    const offer = page.getByRole('link', { name: 'Planner update available · 9.1.0' });
    const updates = page.getByRole('region', { name: 'App updates' });
    await foreground(page);
    await page.evaluate(() => globalThis.dispatchEvent(new Event('pageshow')));
    assert.deepEqual(calls, ['planner_check_update']);
    assert.equal(await offer.count(), 0);
    await openRoute(page, 'Settings');
    await updates.getByRole('progressbar').waitFor();
    assert.ok(await updates.getByRole('button', { name: 'Check for updates' }).isDisabled());
    first.reject('network');
    await updates.getByRole('progressbar').waitFor({ state: 'detached' });
    assert.doesNotMatch(await updates.innerText(), /internet connection|up to date/);
    await foreground(page);
    assert.equal(calls.length, 1);

    reply = null;
    await page.evaluate(() => {
      Object.defineProperty(globalThis.document, 'visibilityState', { configurable: true, value: 'hidden' });
      globalThis.document.dispatchEvent(new Event('visibilitychange'));
      globalThis.dispatchEvent(new Event('offline'));
      globalThis.dispatchEvent(new Event('online'));
    });
    assert.equal(calls.length, 1);
    await page.evaluate(() => { delete globalThis.document.visibilityState; });
    await foreground(page);
    await updates.getByText(/up to date/).waitFor();
    await foreground(page);
    assert.equal(calls.length, 2);
    await openRoute(page, 'Inbox');
    await transport.queryAdded.next();
    transport.publish([]);
    const draft = page.getByLabel('New task title');
    await draft.fill('Keep my work');
    reply = release;
    await page.clock.setFixedTime(new Date(Date.now() + 5 * 3_600_000));
    await foreground(page);
    await offer.waitFor();
    if (phone) assert.ok((await offer.boundingBox()).height >= 44);
    assert.deepEqual(calls, Array(3).fill('planner_check_update'));
    assert.equal(await draft.evaluate(el => el.ownerDocument.activeElement === el), true);
    await offer.click();
    await page.getByText('Save or discard your draft before leaving this view.').waitFor();
    assert.equal(await draft.inputValue(), 'Keep my work');
    await draft.fill('');
    await offer.click();
    await updates.getByText('Available 9.1.0 · 12.5 MB').waitFor();
    await page.locator('#app-updates:focus').waitFor();
    assert.ok(await updates.evaluate(node => node.getBoundingClientRect().bottom <= globalThis.innerHeight));
    assert.equal(await offer.count(), 0);
    assert.equal(calls.length, 3);

    // Failed background refreshes keep the last known offer, without a warning.
    const refresh = Promise.withResolvers();
    reply = refresh.promise;
    await page.clock.setFixedTime(new Date(Date.now() + 10 * 3_600_000));
    await foreground(page);
    await updates.getByRole('progressbar').waitFor();
    refresh.reject('verify');
    await updates.getByRole('progressbar').waitFor({ state: 'detached' });
    assert.doesNotMatch(await updates.innerText(), /Could not verify/);
    assert.ok(await updates.getByRole('button', { name: 'Download update' }).isEnabled());
    assert.deepEqual(calls, Array(4).fill('planner_check_update'));
  });

  test(platform + ' Planner defers offline startup discovery until online', async t => {
    const calls = [];
    const { page } = await installed(t, command => { calls.push(command); return release; }, true);
    await foreground(page);
    assert.deepEqual(calls, []);
    await page.evaluate(() => {
      delete globalThis.navigator.onLine;
      globalThis.dispatchEvent(new Event('online'));
    });
    await page.getByRole('link', { name: 'Planner update available · 9.1.0' }).waitFor();
    assert.deepEqual(calls, ['planner_check_update']);
  });

  test(platform + ' Planner downloads on request and only installs a verified update on a separate click', async t => {
    const calls = [];
    let reply = null;
    const { page, slot } = await installed(t, (command, args) => {
      calls.push([command, args]);
      return typeof reply === 'string' ? Promise.reject(reply) : reply;
    });
    await openRoute(page, 'Settings');
    const updates = page.getByRole('region', { name: 'App updates' });
    const button = name => updates.getByRole('button', { name, exact: true });
    const check = button('Check for updates');
    const download = button('Download update');
    const install = button(phone ? 'Install update' : 'Install and restart');
    await check.waitFor();
    assert.equal(await page.locator('.settings').getAttribute('data-layout'), phone ? 'phone' : 'desktop');
    assert.ok((await updates.innerText()).includes('Current version ' + current));
    await updates.getByText(/up to date/).waitFor();
    assert.deepEqual(calls, [['planner_check_update', undefined]]);
    reply = release;
    await check.click();
    await updates.getByText('Available 9.1.0 · 12.5 MB').waitFor();
    assert.equal(calls.length, 2);
    const gate = Promise.withResolvers();
    reply = gate.promise;
    await download.click();
    const progress = updates.getByRole('progressbar');
    await progress.waitFor();
    assert.equal(await progress.getAttribute('value'), null);
    assert.equal(await download.isDisabled(), true);
    assert.equal(await install.count(), 0);
    await t.waitFor(() => assert.equal(calls.length, 3));
    gate.reject('verify');
    await updates.getByText(/Could not verify/).waitFor();
    assert.equal(await install.count(), 0);
    reply = undefined;
    await download.click();
    await install.waitFor();
    assert.deepEqual(calls.slice(2), Array(2).fill(['planner_download_update', { version: release.version }]));
    assert.ok(await updates.evaluate(node => node.scrollWidth <= node.clientWidth));
    if (phone) {
      await page.locator('[data-row="tags"]').click();
      const newTag = page.getByRole('textbox', { name: 'New tag', exact: true });
      await newTag.fill('draft');
      await page.getByRole('button', { name: 'Back to Settings' }).click();
      assert.equal(await install.isDisabled(), true);
      await page.locator('[data-row="tags"]').click();
      await newTag.fill('');
      await page.getByRole('button', { name: 'Back to Settings' }).click();
      reply = 'permission';
      await install.click();
      await updates.getByText(/allow installs from this source/).waitFor();
      reply = undefined;
    } else {
      const saving = Promise.withResolvers();
      slot.saveAlerts = () => saving.promise;
      await page.getByRole('switch', { name: 'Alert on this device' }).click();
      assert.equal(await install.isDisabled(), true);
      saving.resolve({ ...alertsReply({ action: 'state' }), enabled: false });
      await updates.getByText(/Save or discard edits/).waitFor({ state: 'hidden' });
      await page.locator('[data-row="agents"]').click();
      await page.getByRole('button', { name: 'Edit planning policy' }).click();
      await page.locator('[data-row="general"]').click();
      await updates.getByText(/Save or discard edits/).waitFor();
      assert.equal(await install.isDisabled(), true);
      await page.locator('[data-row="agents"]').click();
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await page.getByRole('button', { name: 'Create a token', exact: true }).click();
      const label = page.getByLabel('Credential label');
      await label.fill('My app');
      await page.locator('[data-row="general"]').click();
      assert.equal(await install.isDisabled(), true);
      await page.locator('[data-row="agents"]').click();
      await label.fill('');
      await page.locator('[data-row="general"]').click();
    }
    await install.click();
    await updates.getByText(/Installer opened/).waitFor();
    // The user can cancel in the system installer. Return to the verified download and retry.
    await openRoute(page, 'Inbox');
    await updates.waitFor({ state: 'detached' });
    await page.clock.setFixedTime(new Date(Date.now() + 5 * 3_600_000));
    await foreground(page);
    await page.getByRole('link', { name: 'Planner update ready to install · 9.1.0' }).click();
    await install.click();
    await updates.getByText(/Installer opened/).waitFor();
    assert.deepEqual(calls.slice(4), Array(phone ? 3 : 2).fill(['planner_install_update', { version: release.version }]));
    reply = 'install';
    await install.click();
    await updates.getByText(/Could not open the installer/).waitFor();
    reply = 'changed';
    await install.click();
    await updates.getByText(/release changed/).waitFor();
    await check.waitFor();
    assert.equal(await install.count(), 0);
    reply = 'network';
    await check.click();
    await updates.getByText(/internet connection/).waitFor();
    reply = release;
    await check.click();
    await download.waitFor();
    reply = 'storage';
    await download.click();
    await updates.getByText(/Free up space/).waitFor();
    reply = 'busy';
    await download.click();
    await updates.getByText(/Another update is in progress/).waitFor();
    assert.equal(await install.count(), 0);
  });
}

test('Linux uses the planner header for window actions and leaves navigation clickable', async t => {
  const origin = 'https://offline-proof-v2.convex.cloud';
  const bundle = await buildOwnerAssets('linux', origin);
  const { page, slot, transport } = await openPlanner(t, 'linux', { origin, bundle, owner: true });
  await transport.queryAdded.next();
  transport.publish([]);
  const header = page.locator('.planner-header');
  await header.waitFor();
  const controls = page.getByRole('group', { name: 'Window', exact: true });
  await controls.waitFor();
  await header.getByRole('button', { name: 'More', exact: true }).click();
  await page.keyboard.press('Escape');
  const brand = header.locator('.planner-header-brand');
  await brand.click({ button: 'right' });
  await brand.hover();
  await page.mouse.down();
  await page.mouse.move(150, 20, { steps: 3 });
  await page.mouse.up();
  await brand.dblclick();
  await controls.getByRole('button', { name: 'Restore' }).click();
  await controls.getByRole('button', { name: 'Minimize' }).click();
  await controls.getByRole('button', { name: 'Close' }).click();
  await t.waitFor(() => assert.deepEqual(slot.windowActions, ['drag', 'maximize', 'maximize', 'minimize', 'close']));
});

test('Linux task dates release focus after selection and only save an explicitly chosen day', async t => {
  const origin = 'https://offline-proof-v2.convex.cloud';
  const bundle = await buildOwnerAssets('linux', origin, true);
  const { page, transport } = await openPlanner(t, 'linux', { origin, bundle, owner: true, update: () => null });
  const row = { ...task('pump', 'Inspect pump'), plannedDate: '2026-12-01', deadline: { kind: 'date', date: '2027-01-06' } };
  await transport.queryAdded.next();
  transport.publish([row]);
  await page.getByRole('link', { name: row.title, exact: true }).click();
  const read = await transport.taskRequested.next();
  read.respond(row);
  const button = name => page.getByRole('button', { name, exact: true });
  const planned = button('Planned date');
  const calendar = page.getByRole('dialog', { name: 'Planned date' });
  await planned.click();
  await button('Next month').click();
  await calendar.getByText('January 2027').waitFor();
  await page.keyboard.press('Escape');
  await calendar.waitFor({ state: 'hidden' });
  await planned.click();
  await calendar.getByText('December 2026').waitFor();
  await button('Next month').click();
  await button('January 2, 2027').click();
  await calendar.waitFor({ state: 'hidden' });
  assert.ok(await planned.evaluate(el => el.ownerDocument.activeElement === el));
  await button('Due date').click();
  await button('Cancel').click();
  const edit = await transport.writes.next();
  assert.deepEqual(edit.args.command, { kind: 'task.update', publicId: row.publicId, expectedRevision: row.revision,
    patch: { plannedDate: '2027-01-02' } });
  const saved = { ...row, plannedDate: '2027-01-02', revision: row.revision + 1 };
  read.respond(saved);
  edit.succeed([saved]);
  await page.getByText('Saved', { exact: true }).waitFor();
  await planned.click();
  await button('Clear date').click();
  const clear = await transport.writes.next();
  assert.deepEqual(clear.args.command.patch, { plannedDate: null });
  const unplanned = { ...row, revision: saved.revision + 1 };
  delete unplanned.plannedDate;
  read.respond(unplanned);
  clear.succeed([unplanned]);
  await button('Due date').click();
  await button('January 7, 2027').click();
  const due = await transport.writes.next();
  assert.deepEqual(due.args.command.patch, { deadline: { kind: 'date', date: '2027-01-07' } });
  const updated = { ...unplanned, ...due.args.command.patch, revision: unplanned.revision + 1 };
  read.respond(updated);
  due.succeed([updated]);
  await button('Close task').click();
  await planned.waitFor({ state: 'hidden' });
  assert.equal(transport.writes.count, 3);
});

test('Linux offers a guarded pacman install only for Arch and keeps the verified download available', async t => {
  const origin = 'https://offline-proof-v2.convex.cloud';
  const bundle = await buildOwnerAssets('linux', origin, true);
  for (const appImage of [false, true]) {
    const calls = [];
    const version = '9.1.0';
    let installing;
    const { page, transport } = await openPlanner(t, 'linux', { origin, bundle, owner: true, update(command, args) {
      calls.push([command, args]);
      if (command === 'planner_check_update') return { version, size: 12_000_000, appImage };
      if (command === 'planner_install_update') return installing.promise;
    } });
    await transport.queryAdded.next();
    transport.publish([]);
    await page.getByRole('link', { name: 'Planner update available · ' + version }).click();
    const updates = page.getByRole('region', { name: 'App updates' });
    const install = updates.getByRole('button', { name: 'Install and restart' });
    const folder = updates.getByRole('button', { name: 'Show download' });
    assert.equal(await install.count(), 0);
    await updates.getByRole('button', { name: 'Download update' }).click();
    await updates.getByText(appImage ? /AppImage/ : /pacman/).waitFor();
    assert.equal(await install.count(), appImage ? 0 : 1);
    await folder.click();
    await t.waitFor(() => assert.deepEqual(calls, [
      ['planner_check_update', undefined], ['planner_download_update', { version }], ['linux_show_download', { version }],
    ]));
    if (appImage) continue;
    await page.locator('[data-row="agents"]').click();
    await page.getByRole('button', { name: 'Edit planning policy' }).click();
    await page.locator('[data-row="general"]').click();
    assert.equal(await install.isDisabled(), true);
    assert.equal(await folder.isEnabled(), true);
    await page.locator('[data-row="agents"]').click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.locator('[data-row="general"]').click();
    for (const [error, message] of [['cancelled', /canceled/i], ['authorization', /authorize/i],
      ['pacman', /pacman could not/i], ['verify', /Could not verify/]]) {
      const before = calls.length;
      installing = Promise.withResolvers();
      await install.click();
      await page.getByRole('dialog', { name: /Installing/ }).waitFor();
      assert.equal(await install.isDisabled(), true);
      await t.waitFor(() => assert.deepEqual(calls.slice(before), [['planner_install_update', { version }]]));
      installing.reject(error);
      await updates.getByText(message).waitFor();
    }
    assert.equal(await install.count(), 0);
    await updates.getByRole('button', { name: 'Download update' }).click();
    installing = Promise.withResolvers();
    await install.click();
    await t.waitFor(() => assert.deepEqual(calls.slice(7), [
      ['planner_download_update', { version }], ['planner_install_update', { version }],
    ]));
    installing.resolve();
    await updates.getByText(/Restarting Planner/).waitFor();
  }
});

test('Linux only shares upcoming start times with Waybar after opt-in and clears the indicator on sign-out', async t => {
  const origin = 'https://offline-proof-v2.convex.cloud';
  const bundle = await buildOwnerAssets('linux', origin, true);
  for (const waybar of [false, true]) {
    const { page, slot, transport } = await openPlanner(t, 'linux', { origin, bundle, owner: true, waybar, update: () => null });
    await transport.queryAdded.next();
    transport.publish([]);
    const reads = transport.controlOverviewReads(['calendar:list']);
    const now = Date.parse('2026-12-02T10:00:00Z');
    await page.clock.install({ time: now });
    await openRoute(page, 'Board');
    const schedule = await reads['calendar:list'].next();
    assert.equal(schedule.args.localDate, '2026-12-02');
    const meeting = (minutes, fields = {}) => ({
      startAt: now + minutes * 60_000, endAt: now + (minutes + 60) * 60_000,
      allDay: false, availability: 'busy', title: 'Private meeting name', publicId: 'private-' + minutes, ...fields,
    });
    const first = meeting(15), second = meeting(30);
    const events = [meeting(-5), meeting(5, { allDay: true }), meeting(10, { availability: 'free' }), second, first];
    schedule.respond({ ...schedule.args, blocks: [], events });
    await page.locator('.board-column').first().waitFor();
    if (waybar) await t.waitFor(() => assert.deepEqual(slot.indicator, [{ next: null }, { next: first.startAt }]));
    // A title-only change does not write again. The same read handles rescheduling.
    first.title = 'Changed private name';
    schedule.respond({ ...schedule.args, blocks: [], events });
    const sooner = meeting(12);
    schedule.respond({ ...schedule.args, blocks: [], events: [...events, sooner] });
    if (waybar) await t.waitFor(() => assert.equal(slot.indicator.at(-1).next, sooner.startAt));
    await openRoute(page, 'Settings');
    await schedule.removed();
    assert.equal(reads['calendar:list'].count, 1);
    await page.clock.fastForward(16 * 60_000);
    if (waybar) await t.waitFor(() => assert.equal(slot.indicator.at(-1).next, second.startAt));
    slot.revoke = () => { slot.saved = false; };
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.getByLabel('Password').waitFor();
    if (waybar) {
      await t.waitFor(() => assert.deepEqual(slot.indicator, [
        { next: null }, { next: first.startAt }, { next: sooner.startAt }, { next: second.startAt }, { next: null },
      ]));
    } else assert.equal(slot.indicator, undefined);
  }
});

test('Windows explains a slow clock during saved-session recovery and allows retry', async t => {
  const gate = Promise.withResolvers();
  const { page, slot, transport } = await openPlanner(t, 'windows', { resumeGate: gate.promise });
  slot.resumeError = 'clock-behind';
  gate.resolve();
  await page.getByRole('alert').filter({ hasText: /Windows clock.*Sync now/ }).waitFor();
  delete slot.resumeError;
  await page.getByRole('button', { name: 'Retry saved session' }).click();
  assert.equal((await transport.queryAdded.next()).args.workspaceId, 'personal-workspace');
});

test('Android Settings reports a document saved only after the picker confirms the write', async t => {
  const origin = 'https://offline-proof-v2.convex.cloud';
  const bundle = await buildOwnerAssets('android', origin);
  const { page, transport, slot } = await openPlanner(t, 'android', { origin, bundle, owner: true });
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await page.locator('[data-row="backup"]').click();
  const backup = page.getByRole('region', { name: 'Workspace backup' });
  const archive = JSON.stringify({ task: '現場\nrésumé' });
  const writes = [];
  let result;
  slot.saveDocument = args => { writes.push(args); return result.promise; };
  const button = backup.getByRole('button', { name: 'Export workspace' });
  async function prepare() {
    result = Promise.withResolvers();
    const count = writes.length;
    await button.click();
    (await transport.exportReads.next()).respond(archive);
    await t.waitFor(() => assert.equal(writes.length, count + 1), { timeout: 5000 });
  }
  await prepare();
  assert.equal(await backup.getByText('Workspace backup saved.').count(), 0);
  result.resolve(false);
  await backup.getByText('Save canceled.').waitFor();
  assert.equal(await backup.getByText('Download details', { exact: true }).count(), 0);
  await prepare();
  result.resolve(true);
  await backup.getByText('Workspace backup saved.').waitFor();
  const { filename, contents } = writes[1];
  assert.equal(contents, archive);
  assert.match(filename, /^klaxon-workspace-[\dTZ.-]+\.json$/);
  await backup.getByText('Download details', { exact: true }).click();
  const details = backup.getByRole('button', { name: 'Save download details' });
  for (const accepted of [false, true]) {
    result = Promise.withResolvers();
    const count = writes.length;
    await details.click();
    await t.waitFor(() => assert.equal(writes.length, count + 1));
    result.resolve(accepted);
    await backup.getByText(accepted ? 'Download details saved.' : 'Save canceled.').waitFor();
  }
  assert.deepEqual(writes[3], writes[2], 'retry saves the original archive details');
  assert.equal(writes[3].filename, filename.replace(/\.json$/, '.details.json'));
  const record = JSON.parse(writes[3].contents);
  assert.equal(record.workspacePublicId, 'personal-public');
  assert.equal(record.filename, filename);
  assert.equal(record.sha256, createHash('sha256').update(archive).digest('hex'));
  await prepare();
  result.reject(new Error('Synthetic document provider error'));
  await backup.getByRole('alert').filter({ hasText: 'Could not save the workspace backup.' }).waitFor();
  assert.equal(await backup.getByText('Download details', { exact: true }).count(), 0);
  await prepare();
  await openRoute(page, 'Inbox');
  await backup.waitFor({ state: 'detached' });
  result.resolve(true);
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await page.locator('[data-row="backup"]').click();
  await backup.waitFor();
  assert.equal(await backup.getByText('Workspace backup saved.').count(), 0);
  assert.equal(await backup.getByText('Download details', { exact: true }).count(), 0);
});

for (const [platform, name] of [['windows', 'Windows'], ['linux', 'Linux'], ['android', 'Android']]) {
  test(name + ' owner build hands outside https links to the system browser', { timeout: 90_000 }, async t => {
    const origin = 'https://offline-proof-v2.convex.cloud';
    const bundle = await buildOwnerAssets(platform, origin);
    const { page, context, slot } = await openPlanner(t, platform, { origin, bundle, owner: true });
    await t.waitFor(() => assert.ok(slot.commands.has('local_resume')));
    const popups = [];
    context.on('page', popup => popups.push(popup.url()));
    const opened = () => (slot.opened ?? []).map(args => args.url);
    // Links as the pages write them, added outside any page component.
    await page.evaluate(() => {
      const links = globalThis.document.createElement('div');
      links.innerHTML = `
        <a id="pr" href="https://github.com/willherr72/Klaxon/pull/43" target="_blank" rel="noopener noreferrer"><span>PR 43</span></a>
        <a id="plain" href="http://example.com/" target="_blank">Plain</a>
        <a id="script" href="javascript:void 0" target="_BLANK">Script</a>
        <a id="same-tab" href="https://example.com/same">Same tab</a>`;
      globalThis.document.body.append(links);
      globalThis.reachedPage = [];
      // A page-level handler still sees each click; stop the browser's own handling of the ones left alone.
      globalThis.document.addEventListener('click', event => {
        globalThis.reachedPage.push([event.target.closest('a')?.id, event.defaultPrevented]);
        event.preventDefault();
      });
    });
    await page.locator('#pr span').click();
    await t.waitFor(() => assert.deepEqual(opened(), ['https://github.com/willherr72/Klaxon/pull/43']));
    for (const id of ['plain', 'script', 'same-tab']) await page.locator('#' + id).click();
    assert.deepEqual(await page.evaluate(() => globalThis.reachedPage),
      [['pr', true], ['plain', false], ['script', false], ['same-tab', false]]);
    const handles = await page.evaluate(() => [
      globalThis.open('https://linear.app/klaxon/issue/K-1', '_blank', 'noopener,noreferrer'),
      globalThis.open(new URL('https://example.com/report?q=ü')),
    ]);
    assert.deepEqual(handles, [null, null]);
    await t.waitFor(() => assert.deepEqual(opened(), ['https://github.com/willherr72/Klaxon/pull/43',
      'https://linear.app/klaxon/issue/K-1', 'https://example.com/report?q=%C3%BC']));
    // A link the native side declines leaves the page as it was, without an unhandled rejection.
    slot.openFailure = 'invalid-link';
    const errors = [];
    page.on('pageerror', error => errors.push(error));
    await page.locator('#pr').click();
    await t.waitFor(() => assert.equal(opened().length, 4));
    assert.deepEqual(errors, []);
    assert.equal(new URL(page.url()).origin, 'http://tauri.localhost');
    assert.deepEqual(popups, []);
  });

  test(name + ' owner build resumes its pinned session, recovers offline Capture, refreshes and signs out',
    { timeout: 120_000 }, t => checkOwnerBridge(t, platform));
}

async function checkOwnerBridge(t, ownerPlatform) {
  const desktop = ownerPlatform !== 'android';
  const origin = 'https://offline-proof-v2.convex.cloud';
  await assert.rejects(buildOwnerAssets(ownerPlatform, loopback), /KLAXON_PLANNER_ORIGIN/);
  const bundle = await buildOwnerAssets(ownerPlatform, origin);
  async function launch({ url = entry, linuxEntry, embedded = false, markerOrigin = origin, platform = ownerPlatform, frozen = true,
    ownerMarker = true, ipc = true, label = 'main', webview = 'main', developmentMarker = true, source = bundle } = {}) {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    t.after(() => context.close());
    const transport = await interceptDevelopment(context, t, url, origin);
    transport.androidOwner = ownerPlatform === 'android';
    await serveBundle(context, url, source);
    const commands = [];
    const alertPlans = [];
    const openedNotes = [];
    const rotated = Promise.withResolvers();
    let pendingCapture = desktop;
    let pendingTaskLink = 'klaxon-v2-offline-proof-v2://task/personal-public/signed-out-link';
    const androidIntents = {
      take_android_share: 'Shared before sign-in',
      take_android_task_link: pendingTaskLink,
    };
    let taskLinkHandoff;
    let saved = false;
    let access = transport.nativeGrant.accessToken;
    const scope = { userId: transport.nativeGrant.userId, workspaceId: 'personal-workspace', workspacePublicId: 'personal-public' };
    const outbox = { entry: null, membershipReads: 0, accessWithdrawn: false };
    await context.route(origin + '/api/query', async route => {
      const request = route.request();
      assert.equal(request.method(), 'POST');
      assert.equal(request.headers().authorization, 'Bearer ' + access);
      const { args, path } = request.postDataJSON();
      assert.equal(path, 'workspaces:getOwned');
      assert.deepEqual(args, [{ publicId: scope.workspacePublicId }]);
      outbox.membershipReads++;
      if (outbox.hold) {
        outbox.hold.started.resolve();
        await outbox.hold.release.promise;
      }
      if (outbox.accessWithdrawn) {
        return route.fulfill({ status: 560, json: { status: 'error', errorMessage: 'Access withdrawn',
          errorData: { code: 'FORBIDDEN' } } });
      }
      await route.fulfill({ json: { status: 'success', value: { _id: scope.workspaceId,
        publicId: scope.workspacePublicId, ownerId: scope.userId } } });
    });
    await context.exposeFunction('invokeOwner', async (command, args) => {
      commands.push(command);
      switch (command) {
        case ownerPlatform + '_open_obsidian_note':
          openedNotes.push(args);
          if (openedNotes.length === 1) throw new Error('unavailable');
          return;
        case ownerPlatform + '_pending_capture_read':
        case ownerPlatform + '_pending_capture_save':
        case ownerPlatform + '_pending_capture_clear':
          assert.ok(saved);
          assert.deepEqual(args.scope, scope);
          if (command.endsWith('_read')) return outbox.entry;
          if (command.endsWith('_save')) {
            assert.equal(outbox.entry, null);
            outbox.entry = args.entry;
          } else {
            assert.equal(args.operationId, outbox.entry.operationId);
            outbox.entry = null;
          }
          return;
        case 'take_android_share':
        case 'take_android_task_link': {
          assert.equal(ownerPlatform, 'android');
          assert.equal(typeof args.accept, 'boolean');
          if (command === 'take_android_share' && args.accept) {
            assert.equal(args.scope, JSON.stringify([transport.nativeGrant.userId, 'personal-workspace', 'personal-public']));
          }
          const pending = androidIntents[command];
          androidIntents[command] = null;
          return args.accept ? pending : null;
        }
        case ownerPlatform + '_take_task_link': {
          assert.ok(desktop);
          const link = pendingTaskLink;
          pendingTaskLink = null;
          if (taskLinkHandoff) {
            taskLinkHandoff.taken.resolve();
            await taskLinkHandoff.release.promise;
            taskLinkHandoff = undefined;
          }
          return link;
        }
        case ownerPlatform + '_capture_ready': {
          assert.ok(desktop);
          const requested = pendingCapture;
          pendingCapture = false;
          return requested;
        }
        case 'local_resume': return saved ? 'authenticated' : 'signed-out';
        case ownerPlatform + '_sign_in':
          if (args.username !== 'test-owner' || args.password !== 'inert-password') throw new Error('denied');
          saved = true;
          return 'authenticated';
        case ownerPlatform + '_session_owner':
          assert.ok(saved);
          return transport.nativeGrant.userId;
        case 'local_access':
          assert.ok(saved);
          if (args.forceRefresh) {
            access = transport.rotateNativeAccess();
            rotated.resolve();
          }
          return access;
        case 'local_revoke':
          saved = false;
          return 'revoked';
        case ownerPlatform + '_alerts':
          if (args.action === 'sync') alertPlans.push(JSON.parse(args.payload));
          return ownerPlatform === 'android' ? androidAlertsReply(args) : alertsReply(args);
        default: throw new Error('Unexpected native command');
      }
    });
    await context.addInitScript(({ markerOrigin, platform, frozen, ownerMarker, ipc, label, webview, developmentMarker, linuxEntry }) => {
      if (linuxEntry) globalThis.linuxEntry = linuxEntry;
      const marker = { origin: markerOrigin, platform };
      if (ownerMarker) globalThis.__KLAXON_NATIVE_OWNER_SESSION__ = frozen ? Object.freeze(marker) : marker;
      // A Development marker alone must never select the owner build.
      if (developmentMarker) globalThis.__KLAXON_NATIVE_DEVELOPMENT__ = { ...marker, interactiveSignIn: true, androidLoopback: false };
      if (ipc) globalThis.__TAURI_INTERNALS__ = {
        metadata: { currentWindow: { label }, currentWebview: { label: webview } }, invoke: globalThis.invokeOwner,
      };
    }, { markerOrigin, platform, frozen, ownerMarker, ipc, label, webview, developmentMarker, linuxEntry });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    if (embedded) await page.setContent(`<iframe src="${url}#/inbox"></iframe>`);
    else await page.goto(url + '#/inbox');
    return { page, transport, commands, alertPlans, androidIntents, outbox, openedNotes, rotated: rotated.promise, requestStartupCapture: () => { pendingCapture = true; },
      requestStartupTask: (uri, hold) => {
        pendingTaskLink = uri;
        if (hold) taskLinkHandoff = { taken: Promise.withResolvers(), release: Promise.withResolvers() };
        return taskLinkHandoff;
      } };
  }

  const owner = await launch();
  const { page, transport, commands, alertPlans, rotated, requestStartupCapture, requestStartupTask } = owner;
  const password = page.getByLabel('Password');
  await password.waitFor();
  await t.waitFor(() => assert.ok(commands.includes('local_resume')), { timeout: 5000 });
  assert.deepEqual(commands.filter(cmd => !cmd.startsWith('take_android_') && !cmd.endsWith('_alerts')),
    desktop ? [ownerPlatform + '_capture_ready', ownerPlatform + '_take_task_link', 'local_resume'] : ['local_resume']);
  // With no saved session the app tells its native side that no reminder may ring.
  await t.waitFor(() => assert.deepEqual(alertPlans, [{ scope: null }]));
  assert.equal(await page.getByText(/Development account/).count(), 0);
  await page.getByLabel('Username').fill('test-owner');
  await password.fill('inert-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const row = task('owner-session', 'Owner Inbox task');
  const visibleTask = page.getByRole('link', { name: row.title, exact: true });
  for (const coldResume of [false, true]) {
    if (coldResume) await page.reload();
    assert.equal((await transport.queryAdded.next()).args.workspaceId, 'personal-workspace');
    transport.publish([row]);
    await visibleTask.waitFor();
    assert.equal(await page.locator('#android-reminder-availability').count(), 0);
  }
  if (ownerPlatform === 'android') await checkAndroidIntents(t, owner, row);
  if (desktop) {
    const label = ownerPlatform === 'linux' ? 'Linux task link' : 'Windows task link';
    await page.locator('html.k-frameless .window-controls').waitFor();
    const link = 'klaxon-v2-offline-proof-v2://task/personal-public/owner-session';
    const deliverLink = uri => page.evaluate(detail => globalThis.dispatchEvent(
      new globalThis.CustomEvent('klaxon-windows-task-link', { detail })), uri);
    const title = page.getByRole('textbox', { name: 'Title', exact: true });
    for (const invalid of [link.replace('personal-public', 'other-workspace'),
      link.replace('offline-proof-v2', 'other-deployment'), link + '?extra=1']) {
      await deliverLink(invalid);
      assert.equal(new URL(page.url()).hash, '#/inbox');
    }
    for (const delivery of ['warm', 'cold', 'warm-during-resume']) {
      if (delivery !== 'warm') {
        const racing = delivery === 'warm-during-resume';
        const handoff = requestStartupTask(racing ? link.replace(/owner-session$/, 'older-request') : link, racing);
        await page.reload();
        if (handoff) {
          await handoff.taken.promise;
          await deliverLink(link);
          handoff.release.resolve();
        }
        assert.equal((await transport.queryAdded.next()).args.workspaceId, 'personal-workspace');
        transport.publish([row]);
      } else {
        await deliverLink(link);
      }
      await page.waitForURL('**/#/tasks/owner-session');
      const read = await transport.taskRequested.next();
      assert.deepEqual(read.args, { workspaceId: 'personal-workspace', publicId: row.publicId });
      read.respond(row);
      await title.waitFor();
      // The task link sits under More options, which stays open once opened.
      if (!await page.locator('details.task-detail-more').evaluate(element => element.open)) {
        await page.getByText('More options', { exact: true }).click();
      }
      await page.getByText(label, { exact: true }).click();
      assert.equal(await page.getByLabel(label, { exact: true }).inputValue(), link);
      // Task edits save by themselves; a draft that cannot be saved (no title) is what holds an incoming link back.
      await title.fill('');
      await deliverLink(link.replace(/owner-session$/, 'another-task'));
      assert.equal(await title.inputValue(), '');
      assert.equal(new URL(page.url()).hash, '#/tasks/owner-session');
      await page.getByRole('button', { name: 'Close task', exact: true }).click();
      await page.getByRole('button', { name: 'Discard and close', exact: true }).click();
      await page.waitForURL('**/#/inbox');
    }
    const activate = () => page.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('klaxon-windows-quick-capture')));
    await page.getByLabel('New task title').fill('Draft before tray activation');
    await activate();
    assert.equal(await page.getByLabel('New task title').inputValue(), 'Draft before tray activation');
    assert.equal(new URL(page.url()).hash, '#/inbox');
    await page.getByLabel('New task title').fill('');
    await activate();
    const body = page.getByLabel('New thought');
    await body.waitFor();
    await body.fill('Candidate tray draft');
    await activate();
    assert.equal(await body.inputValue(), 'Candidate tray draft');
    assert.equal(await body.evaluate(el => el.ownerDocument.activeElement === el), true);
    await page.getByRole('button', { name: 'Save thought' }).click();
    const write = await transport.captureWrites.next();
    assert.equal(write.args.command.body, 'Candidate tray draft');
    write.succeed();
    await page.getByText('Thought saved.').waitFor();
    await openRoute(page, 'Inbox');
    requestStartupCapture();
    await page.reload();
    await body.waitFor();
    assert.equal(await body.inputValue(), '');
    assert.equal(new URL(page.url()).hash, '#/thoughts');
  }
  await checkOwnerOfflineCapture(owner);
  await checkOwnerNoteHandoff(t, owner, row);
  transport.expire();
  await rotated;
  // The top bar holds search, New task and Settings only; Sign out is on the Settings page.
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await page.getByRole('heading', { name: 'General', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Check for updates' }).count(), 0, 'no updater in the original owner app');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await password.waitFor();
  assert.equal(transport.httpRequests, 0, 'password and refresh flow stay native');
  const expected = [ownerPlatform + '_session_owner', ownerPlatform + '_sign_in', 'local_access', 'local_resume', 'local_revoke'];
  for (const operation of ['read', 'save', 'clear']) expected.push(ownerPlatform + '_pending_capture_' + operation);
  expected.push(ownerPlatform + '_open_obsidian_note');
  expected.push(ownerPlatform + '_alerts');
  if (desktop) expected.push(ownerPlatform + '_capture_ready', ownerPlatform + '_take_task_link');
  else expected.push('take_android_share', 'take_android_task_link');
  assert.deepEqual([...new Set(commands)].sort(), expected.sort());
  // Signed in, the native side had the workspace's reminders; signing out took them away again.
  assert.ok(alertPlans.some(plan => plan.scope === 'test-user/personal-workspace' && plan.workspace === 'personal-public'));
  await t.waitFor(() => assert.deepEqual(alertPlans.at(-1), { scope: null }));
  assert.ok(alertPlans.length >= 3);
  assert.equal(commands.filter(command => command === ownerPlatform + '_sign_in').length, 1);
  await page.context().close();

  const invalidEntries = ownerPlatform === 'linux' ? [
    entry, 'http://localhost/', 'tauri://other/', 'tauri://localhost:9999/', 'tauri://user@localhost/',
    'tauri://:pass@localhost/', 'tauri://localhost/other.html', 'tauri://localhost.example/',
  ].map(linuxEntry => ({ linuxEntry })) : [];
  for (const mismatch of [...invalidEntries, { embedded: true }, { markerOrigin: loopback }, { markerOrigin: 'https://other-offline-proof.convex.cloud' },
    { platform: ownerPlatform === 'android' ? 'windows' : 'android' }, { ownerMarker: false },
    { frozen: false }, { ipc: false }, { label: 'other' }, { webview: 'other' },
    { url: 'https://planner.example.invalid/' }, { source: assets, developmentMarker: false }]) {
    const other = await launch(mismatch);
    const root = mismatch.embedded ? other.page.frameLocator('iframe') : other.page;
    await root.locator('#app > main > h1:only-child').filter({ hasText: /^Klaxon$/ }).waitFor();
    assert.deepEqual(other.commands, []);
    assert.equal(other.transport.httpRequests, 0);
    assert.equal(other.transport.sockets.size, 0);
    await other.page.context().close();
  }
}

async function checkOwnerNoteHandoff(t, { page, transport, openedNotes }, row) {
  const notePath = 'Planning/café #2 100%.md';
  const vault = 'Local planner notes';
  transport.detailPages = { 'links:list': [{ publicId: 'fixture-note', revision: 1,
    provider: 'obsidian', relationship: 'reference', editable: true, label: 'Mapped task note',
    canonicalUrl: 'obsidian://open?vault=logical&file=' + encodeURIComponent(notePath) }] };
  await page.goto(entry + '#/tasks/' + row.publicId);
  (await transport.taskRequested.next()).respond(row);
  const links = page.getByRole('region', { name: 'External links' });
  await links.getByRole('button', { name: 'Map vault on this device' }).click();
  await links.getByLabel('Local vault name or ID').fill(vault);
  await links.getByRole('button', { name: 'Save vault mapping' }).click();
  const open = links.getByRole('button', { name: 'Open in Obsidian' });
  await open.press('Enter');
  const failure = links.getByText(/Could not open Obsidian/);
  await failure.waitFor();
  await open.press('Enter');
  await t.waitFor(() => assert.deepEqual(openedNotes, [{ vault, notePath }, { vault, notePath }]));
  await failure.waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('textbox', { name: 'Title', exact: true }).inputValue(), row.title);
  assert.equal(transport.writes.count, 0);
}

async function checkOwnerOfflineCapture({ page, transport, outbox, commands }) {
  const text = 'Synthetic capture across an owner-session restart';
  const body = page.getByLabel('New thought');
  const sync = page.getByRole('button', { name: 'Sync pending thought' });
  const writesBefore = transport.captureWrites.count;
  await page.goto(entry + '#/capture');
  await body.waitFor();
  await page.evaluate(() => globalThis.dispatchEvent(new Event('offline')));
  await body.fill(text);
  await page.getByRole('button', { name: 'Save on this device' }).click();
  await page.getByText(text, { exact: true }).waitFor();
  const pending = { ...outbox.entry };
  assert.equal(pending.body, text);
  assert.equal(transport.captureWrites.count, writesBefore);

  outbox.hold = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  outbox.accessWithdrawn = true;
  await page.reload();
  await outbox.hold.started.promise;
  assert.equal(await page.getByText(text, { exact: true }).count(), 0);
  outbox.hold.release.resolve();
  await page.getByText('This workspace is no longer available.').waitFor();
  assert.equal(await page.getByText(text, { exact: true }).count(), 0);
  assert.equal(await sync.count(), 0);
  assert.deepEqual(outbox.entry, pending);
  outbox.hold = undefined;
  outbox.accessWithdrawn = false;
  await page.getByRole('button', { name: 'Retry opening workspace' }).click();
  await sync.waitFor();
  assert.equal(transport.captureWrites.count, writesBefore);

  // Consent was given against a visible entry. Ownership can still change before the device clear.
  const clears = () => commands.filter(command => command.endsWith('_pending_capture_clear')).length;
  const clearsBeforeDiscard = clears();
  await page.getByRole('button', { name: 'Discard pending thought', exact: true }).click();
  outbox.hold = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  await page.getByRole('button', { name: 'Confirm discard', exact: true }).click();
  await outbox.hold.started.promise;
  assert.deepEqual(outbox.entry, pending);
  assert.equal(clears(), clearsBeforeDiscard);
  outbox.accessWithdrawn = true;
  outbox.hold.release.resolve();
  await page.getByText('This workspace is no longer available.').waitFor();
  assert.equal(await page.getByText(text, { exact: true }).count(), 0);
  assert.equal(clears(), clearsBeforeDiscard);
  assert.deepEqual(outbox.entry, pending);
  assert.equal(transport.captureWrites.count, writesBefore);

  outbox.hold = undefined;
  outbox.accessWithdrawn = false;
  await page.getByRole('button', { name: 'Retry opening workspace' }).click();
  await sync.waitFor();
  assert.equal(await page.getByRole('button', { name: 'Confirm discard', exact: true }).count(), 0);
  assert.equal(clears(), clearsBeforeDiscard, 'restoring access requires new consent');
  assert.deepEqual(outbox.entry, pending);
  await sync.click();
  const first = await transport.captureWrites.next();
  assert.deepEqual(first.args, { operationId: pending.operationId, workspaceId: 'personal-workspace',
    command: { kind: 'capture.create', publicId: pending.publicId, body: text } });
  // Close the document while its mutation acknowledgment is outstanding.
  await page.reload();
  await sync.waitFor();
  assert.deepEqual(outbox.entry, pending);
  await sync.click();
  const retry = await transport.captureWrites.next();
  assert.deepEqual(retry.args, first.args);
  retry.succeed();
  await page.getByText('Thought synced.').waitFor();
  assert.equal(outbox.entry, null);
  assert.ok(outbox.membershipReads >= 4);
}

async function checkAndroidIntents(t, { page, transport, commands, androidIntents }, row) {
  const signal = () => page.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('klaxon-android-intent-ready')));
  assert.equal(androidIntents.take_android_share, null, 'the signed-out share was discarded before sign-in');
  assert.equal(androidIntents.take_android_task_link, null, 'the signed-out link was discarded before sign-in');
  const body = page.getByLabel('New thought');
  await page.goto('about:blank');
  androidIntents.take_android_share = 'Cold share for the resumed workspace';
  await page.goto(entry + '#/inbox');
  await page.waitForURL('**/#/thoughts');
  assert.equal(await body.inputValue(), 'Cold share for the resumed workspace');
  await page.getByRole('button', { name: 'Discard thought draft', exact: true }).click();
  assert.equal(await body.inputValue(), '');
  assert.equal(transport.captureWrites.count, 0);
  await openRoute(page, 'Inbox');
  androidIntents.take_android_share = 'Share from Android';
  // A foregrounded Activity can recover an intent whose readiness signal was missed.
  await page.evaluate(() => globalThis.document.dispatchEvent(new globalThis.Event('visibilitychange')));
  await page.waitForURL('**/#/thoughts');
  assert.equal(await body.inputValue(), 'Share from Android');
  await body.fill('Edited before saving');
  androidIntents.take_android_share = 'Later share';
  await signal();
  await page.getByText(/Shared text was discarded because another draft is open/).waitFor();
  assert.equal(await body.inputValue(), 'Edited before saving');
  assert.equal(transport.captureWrites.count, 0);
  await page.getByRole('button', { name: 'Save thought' }).click();
  const write = await transport.captureWrites.next();
  assert.equal(write.args.command.body, 'Edited before saving');
  write.succeed();
  await page.getByText('Thought saved.').waitFor();
  const link = 'klaxon-v2-offline-proof-v2://task/personal-public/owner-session';
  // The Activity has the link before the next document mounts.
  await page.goto('about:blank');
  androidIntents.take_android_task_link = link;
  await page.goto(entry + '#/inbox');
  await page.waitForURL('**/#/tasks/owner-session');
  const read = await transport.taskRequested.next();
  assert.deepEqual(read.args, { workspaceId: 'personal-workspace', publicId: row.publicId });
  read.respond(row);
  // The task link sits under More options.
  await page.getByText('More options', { exact: true }).click();
  await page.getByText('Android task link', { exact: true }).click();
  assert.equal(await page.getByLabel('Android task link', { exact: true }).inputValue(), link);
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  const wrongTask = link.replace(/owner-session$/, 'unrequested-task');
  const reads = transport.taskRequested.count;
  for (const invalid of [wrongTask.replace('offline-proof-v2', 'other-deployment'),
    wrongTask.replace('personal-public', 'other-workspace'), wrongTask + '?extra=1']) {
    const before = commands.filter(command => command === 'take_android_task_link').length;
    androidIntents.take_android_task_link = invalid;
    await signal();
    await t.waitFor(() => assert.ok(commands.filter(command => command === 'take_android_task_link').length > before),
      { timeout: 5000 });
    // A subsequent empty read confirms the renderer finished processing the invalid link.
    await signal();
    await t.waitFor(() => assert.ok(commands.filter(command => command === 'take_android_task_link').length >= before + 2),
      { timeout: 5000 });
    assert.equal(new URL(page.url()).hash, '#/tasks/owner-session');
    assert.equal(transport.taskRequested.count, reads);
  }
  // Task edits save by themselves; a draft that cannot be saved (no title) is what holds an incoming link back.
  await title.fill('');
  androidIntents.take_android_task_link = link.replace(/owner-session$/, 'other-task');
  await signal();
  await page.getByText('This task has changes that are not saved yet. Try again in a moment, or close the task first.').waitFor();
  assert.equal(await title.inputValue(), '');
  await page.getByRole('button', { name: 'Close task', exact: true }).click();
  await page.getByRole('button', { name: 'Discard and close', exact: true }).click();
  await page.waitForURL('**/#/inbox');
  androidIntents.take_android_task_link = link;
  await signal();
  await page.waitForURL('**/#/tasks/owner-session');
  (await transport.taskRequested.next()).respond(row);
}

test('a queued Android share survives a transient bridge failure, with bounded retries during an outage', async t => {
  const { page, slot, transport } = await openPlanner(t, 'android');
  await transport.queryAdded.next();
  transport.publish([]);
  await page.getByLabel('New task title').waitFor();
  await t.waitFor(() => assert.ok(slot.commands.has('take_android_task_link')), { timeout: 5000 });

  let attempts = 0, failures = 1, pending = 'Shared during a transient outage';
  slot.takeShare = args => {
    assert.equal(args.accept, true);
    attempts++;
    if (failures > 0) {
      failures--;
      throw new Error('Activity temporarily unavailable');
    }
    const text = pending;
    pending = null;
    return text;
  };
  const signal = () => page.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('klaxon-android-intent-ready')));
  const body = page.getByLabel('New thought');
  await signal();
  await t.waitFor(() => assert.equal(attempts, 2, 'the bridge retries the queued share once'), { timeout: 5000 });
  assert.equal(await body.inputValue(), 'Shared during a transient outage');
  assert.equal(transport.captureWrites.count, 0);
  await page.getByRole('button', { name: 'Discard thought draft', exact: true }).click();
  await openRoute(page, 'Inbox');

  attempts = 0;
  failures = Infinity;
  pending = 'Shared during a longer outage';
  await signal();
  await t.waitFor(() => assert.ok(attempts >= 2), { timeout: 5000 });
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(attempts, 2, 'a persistent failure comes to rest after one retry');
  assert.equal(new URL(page.url()).hash, '#/inbox');
  failures = 0;
  await signal();
  assert.equal(await body.inputValue(), 'Shared during a longer outage');
  assert.equal(transport.captureWrites.count, 0);
});

test('the pinned Windows SDK selects only the compiled WSS destination', { timeout: 90_000 }, async t => {
  const origin = 'https://offline-proof-v2.convex.cloud';
  const previous = process.env.KLAXON_WINDOWS_DEVELOPMENT_ORIGIN;
  let bundle;
  try {
    process.env.KLAXON_WINDOWS_DEVELOPMENT_ORIGIN = origin;
    bundle = await buildAssets('native-development-pinned');
  } finally {
    if (previous === undefined) delete process.env.KLAXON_WINDOWS_DEVELOPMENT_ORIGIN;
    else process.env.KLAXON_WINDOWS_DEVELOPMENT_ORIGIN = previous;
  }
  // interceptDevelopment fulfills all HTTP and WebSocket traffic in the browser process.
  const { transport } = await openPlanner(t, 'windows', { origin, bundle });
  assert.equal((await transport.queryAdded.next()).args.workspaceId, 'personal-workspace');
  for (const [platform, options] of [
    ['windows', { origin, bundle, settingsOrigin: 'https://other-offline-proof.convex.cloud' }],
    ['windows', { origin, bundle, settingsOrigin: loopback }],
    ['android', { origin, bundle }],
    ['android', { origin }], // ordinary Android/loopback assets with a forged hosted setting
  ]) {
    const { page, transport } = await openPlanner(t, platform, options);
    await page.locator('#app > main > h1:only-child').filter({ hasText: /^Klaxon$/ }).waitFor();
    assert.equal(transport.sockets.size, 0);
  }
});

test('pinned Android subscribes with Android IPC and its foreground reminder controls stay hidden', { timeout: 90_000 }, async t => {
  const origin = 'https://offline-proof-v2.convex.cloud';
  const previous = process.env.KLAXON_ANDROID_DEVELOPMENT_ORIGIN;
  let bundle;
  try {
    process.env.KLAXON_ANDROID_DEVELOPMENT_ORIGIN = origin;
    bundle = await buildAssets('native-android-development-pinned');
  } finally {
    if (previous === undefined) delete process.env.KLAXON_ANDROID_DEVELOPMENT_ORIGIN;
    else process.env.KLAXON_ANDROID_DEVELOPMENT_ORIGIN = previous;
  }
  const { page, transport, slot } = await openPlanner(t, 'android', { origin, bundle });
  assert.equal((await transport.queryAdded.next()).args.workspaceId, 'personal-workspace');
  // Sign out is on the Settings page.
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).waitFor();
  assert.equal(await page.locator('#android-reminder-availability').count(), 0);
  assert.ok(slot.commands.has('android_session_owner'));
  assert.equal(slot.commands.has('android_reminder_session'), false);
  await page.evaluate(() => {
    Object.defineProperty(globalThis.navigator, 'onLine', { get: () => false });
    globalThis.dispatchEvent(new Event('offline'));
  });
  await page.waitForFunction(() => Array.from(globalThis.document.querySelectorAll('button')).some(button =>
    button.textContent.trim() === 'Sign out' && button.disabled));
  for (const [platform, settingsOrigin] of [['windows', origin], ['android', loopback], ['android', 'https://other-offline-proof.convex.cloud']]) {
    const other = await openPlanner(t, platform, { origin, settingsOrigin, bundle });
    await other.page.locator('#app > main > h1:only-child').filter({ hasText: /^Klaxon$/ }).waitFor();
    assert.equal(other.transport.sockets.size, 0);
  }
});

test('confirmed discard survives pending native revocation while involuntary expiry preserves the exact retry', { timeout: 60_000 }, async t => {
  const { page, transport, slot } = await openPlanner(t, 'windows');
  // A narrow window keeps Sign out in the More sheet, over any page. A wide one has it in Settings, which a page
  // holding a retry cannot be left for.
  await page.setViewportSize({ width: 390, height: 844 });
  const more = page.getByRole('region', { name: 'More' });
  const retrySession = page.getByRole('button', { name: 'Retry saved session', exact: true });
  const retryChange = page.getByRole('button', { name: 'Retry change', exact: true });
  const title = page.getByLabel('New task title');
  async function openInbox() {
    assert.equal((await transport.queryAdded.next()).args.workspaceId, 'personal-workspace');
    transport.publish([]);
    await title.waitFor();
  }
  await openInbox();
  await title.fill('Unconfirmed owner task');
  await page.getByRole('button', { name: 'Add task' }).click();
  const first = await transport.writes.next();
  first.fail();
  await retryChange.waitFor();

  slot.available = false;
  transport.expire();
  await retrySession.waitFor();
  slot.available = true;
  await retrySession.click();
  await openInbox();
  await retryChange.click();
  const retried = await transport.writes.next();
  assert.deepEqual(retried.args, first.args);
  retried.fail();
  await retryChange.waitFor();

  slot.revoke = () => {
    slot.pendingRevoke = true;
    throw new Error('retry-required');
  };
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await more.getByRole('button', { name: 'Sign out', exact: true }).click();
  await more.getByRole('button', { name: 'Sign out and discard', exact: true }).click();
  await retrySession.click();
  await page.getByLabel('Username').fill('test-owner');
  await page.getByLabel('Password').fill('inert-password');
  slot.signIn = credentials => {
    assert.equal(slot.saved, false);
    assert.equal(slot.pendingRevoke, false);
    assert.deepEqual(credentials, { username: 'test-owner', password: 'inert-password' });
    slot.saved = true;
    return 'authenticated';
  };
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await openInbox();
  assert.equal(await retryChange.count(), 0);
  assert.equal(await title.inputValue(), '');
  assert.equal(transport.writes.count, 2);
});

for (const retryRevoke of [false, true]) {
  test('Android sign-out ' + (retryRevoke ? 'can retry an unconfirmed revoke' : 'returns to blank credentials')
    + ' after the open task query loses authentication', { timeout: 90_000 }, async t => {
    const { page, transport, slot } = await openPlanner(t, 'android');
    // A phone has Sign out in the More sheet, which opens over the page and leaves its task query subscribed.
    await page.setViewportSize({ width: 390, height: 844 });
    await transport.queryAdded.next();
    const row = task('sign-out', 'Task before sign-out');
    transport.publish([row]);
    const visibleTask = page.getByRole('link', { name: row.title, exact: true });
    await visibleTask.waitFor();
    const signOut = page.getByRole('region', { name: 'More' }).getByRole('button', { name: 'Sign out', exact: true });
    const savedSession = page.getByRole('button', { name: 'Retry saved session', exact: true });
    const password = page.getByLabel('Password', { exact: true });
    const requested = Promise.withResolvers();
    const ack = Promise.withResolvers();
    slot.revoke = () => { requested.resolve(); return ack.promise; };
    await page.getByRole('button', { name: 'More', exact: true }).click();
    await signOut.click();
    await requested.promise;
    // Observe the SDK decoding the routed frame so the native reply cannot overtake it.
    await page.evaluate(() => {
      const parse = JSON.parse;
      JSON.parse = (...args) => {
        const value = parse(...args);
        if (value?.modifications?.some?.(change => change.type === 'QueryFailed')) {
          JSON.parse = parse;
          globalThis.setTimeout(() => { globalThis.queryFailureDelivered = true; }, 0);
        }
        return value;
      };
    });
    transport.failRead('UNAUTHENTICATED');
    await page.waitForFunction(() => globalThis.queryFailureDelivered);
    assert.equal(await savedSession.count(), 0, 'The pending revoke owns the account transition');
    if (retryRevoke) {
      slot.available = false;
      slot.pendingRevoke = true;
      ack.reject(new Error('retry-required'));
      await savedSession.waitFor();
      assert.equal(await visibleTask.isVisible(), false);
      assert.equal(await password.count(), 0);
      await savedSession.click();
      await page.getByRole('alert').waitFor();
      assert.equal(await password.count(), 0);
      slot.available = true;
      await savedSession.click();
    } else {
      slot.saved = false;
      ack.resolve('revoked');
    }
    await password.waitFor();
    assert.equal(await page.getByLabel('Username', { exact: true }).inputValue(), '');
    assert.equal(await password.inputValue(), '');
    assert.equal(await savedSession.count(), 0);
    assert.equal(await visibleTask.count(), 0);
  });
}

for (const platform of ['android', 'windows']) {
  test(platform + ' retries a saved native session after a warm refresh outage', { timeout: 60_000 }, async t => {
    const { page, transport, slot } = await openPlanner(t, platform);
    const row = task('warm-session', 'Saved account task');
    const visibleTask = page.getByRole('link', { name: row.title, exact: true });
    const retry = page.getByRole('button', { name: 'Retry saved session', exact: true });
    const password = page.getByLabel('Password', { exact: true });
    async function confirmWorkspace() {
      const { args } = await transport.queryAdded.next();
      assert.equal(args.workspaceId, 'personal-workspace');
      transport.publish([row]);
      await visibleTask.waitFor();
    }
    async function loseRefresh() {
      slot.available = false;
      transport.expire();
      await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
      assert.equal(await visibleTask.count(), 0);
      assert.equal(await password.count(), 0, 'The protected account must be checked before offering new credentials');
      await retry.waitFor();
    }
    await confirmWorkspace();
    await loseRefresh();
    await retry.click();
    await page.getByRole('alert').waitFor();
    assert.equal(await password.count(), 0);
    slot.available = true;
    await retry.click();
    await confirmWorkspace();

    await loseRefresh();
    slot.available = true;
    slot.saved = false;
    await retry.click();
    await password.waitFor();
    assert.equal(await page.getByLabel('Username', { exact: true }).inputValue(), '');
    assert.equal(await password.inputValue(), '');
    assert.equal(await visibleTask.count(), 0);
    assert.equal(await retry.count(), 0);
  });
}

for (const platform of ['android', 'windows']) {
  test(platform + ' keeps a saved native session through a transient refresh failure', { timeout: 60_000 }, async t => {
    const { page, transport, slot } = await openPlanner(t, platform);
    const row = task('transient-refresh', 'Still signed in');
    const visibleTask = page.getByRole('link', { name: row.title, exact: true });
    assert.equal((await transport.queryAdded.next()).args.workspaceId, 'personal-workspace');
    transport.publish([row]);
    await visibleTask.waitFor();
    const resumes = slot.resumes;
    // A phone returning from the background can refresh before its network is ready.
    slot.refreshFailures = 1;
    slot.resumeFailures = 1;
    slot.rotateOnResume = true;
    transport.expire();
    assert.equal((await transport.queryAdded.next()).args.workspaceId, 'personal-workspace');
    transport.publish([row]);
    await visibleTask.waitFor();
    assert.equal(slot.resumes, resumes + 2);
    assert.equal(slot.refreshFailures, 0);
    assert.equal(await page.getByRole('button', { name: 'Retry saved session', exact: true }).count(), 0);
    assert.equal(await page.getByLabel('Password', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('heading', { name: 'Sign in', exact: true }).count(), 0);
  });

  test(platform + ' waits for the network when a refresh never reached the server', { timeout: 60_000 }, async t => {
    const { page, transport, slot } = await openPlanner(t, platform);
    const row = task('offline-refresh', 'Still signed in after waking');
    const visibleTask = page.getByRole('link', { name: row.title, exact: true });
    assert.equal((await transport.queryAdded.next()).args.workspaceId, 'personal-workspace');
    transport.publish([row]);
    await visibleTask.waitFor();
    const resumes = slot.resumes;
    // A phone that has just woken has no network yet. Nothing reached the server, so no token was spent:
    // more failures than the two-retry budget allows must not expire the session.
    slot.refreshFailures = 1;
    slot.refreshFailure = 'offline';
    slot.offlineResumes = 3;
    slot.rotateOnResume = true;
    const started = Date.now();
    transport.expire();
    await t.waitFor(() => assert.equal(slot.resumes, resumes + 2), { timeout: 10_000 });
    // The network returns: each 'online' event ends the current wait at once.
    await page.evaluate(() => { globalThis.onlineSignal = setInterval(() => globalThis.dispatchEvent(new Event('online')), 100); });
    assert.equal((await transport.queryAdded.next()).args.workspaceId, 'personal-workspace');
    await page.evaluate(() => clearInterval(globalThis.onlineSignal));
    transport.publish([row]);
    await visibleTask.waitFor();
    assert.equal(slot.resumes, resumes + 4);
    assert.equal(slot.offlineResumes, 0);
    assert.ok(Date.now() - started < 7_000, 'online ends the backoff early');
    assert.equal(await page.getByRole('button', { name: 'Retry saved session', exact: true }).count(), 0);
    assert.equal(await page.getByRole('heading', { name: 'Sign in', exact: true }).count(), 0);
  });

  test(platform + ' opens a saved native session after a transient startup failure', { timeout: 60_000 }, async t => {
    const resume = Promise.withResolvers();
    const { page, transport, slot } = await openPlanner(t, platform, { resumeGate: resume.promise });
    slot.resumeFailures = 2;
    resume.resolve();
    assert.equal((await transport.queryAdded.next()).args.workspaceId, 'personal-workspace');
    transport.publish([]);
    await page.getByLabel('New task title').waitFor();
    assert.equal(slot.resumes, 3);
    assert.equal(await page.getByRole('button', { name: 'Retry saved session', exact: true }).count(), 0);
  });
}

for (const platform of ['android', 'windows']) {
  test(platform + ' owner protects pending resume and revocation before public account registration', { timeout: 90_000 }, async t => {
    const origin = 'https://offline-proof-v2.convex.cloud';
    const bundle = await buildOwnerAssets(platform, origin);
    const resume = Promise.withResolvers();
    const { page, context, transport, slot } = await openPlanner(t, platform, { origin, bundle, owner: true, resumeGate: resume.promise });
    const create = page.getByRole('button', { name: 'Create account', exact: true });
    const recover = page.getByRole('button', { name: 'Recover account', exact: true });
    const signIn = page.getByRole('button', { name: 'Sign in', exact: true });
    await t.waitFor(() => assert.ok(slot.commands.has('local_resume')));
    assert.equal(await create.count(), 0);
    assert.equal(await recover.count(), 0);
    slot.available = false;
    slot.pendingRevoke = true;
    resume.resolve();
    const retry = page.getByRole('button', { name: 'Retry saved session', exact: true });
    await retry.waitFor();
    assert.equal(await create.count(), 0);
    assert.equal(await recover.count(), 0);
    slot.available = true;
    await retry.click();
    await signIn.waitFor();
    assert.equal(slot.saved, false);
    assert.equal(slot.pendingRevoke, false);
    assert.equal(await create.count(), 1);
    assert.equal(await recover.count(), 1);
    let request;
    await context.route(origin + '/api/mutation', route => {
      request = route.request().postDataJSON();
      assert.equal(route.request().headers().authorization, undefined);
      return route.fulfill({ json: { status: 'success', value: { status: 'ok' }, logLines: [] } });
    });
    await create.click();
    await page.getByLabel('Username', { exact: true }).fill('test-owner');
    await page.getByLabel('New password', { exact: true }).fill('inert-password');
    const recoveryCode = await page.getByLabel('New recovery code', { exact: true }).inputValue();
    await page.getByRole('checkbox', { name: /saved/i }).check();
    await create.click();
    await signIn.waitFor();
    assert.equal(request.path, 'auth:registerAccount');
    assert.deepEqual(request.args, [{ username: 'test-owner', password: 'inert-password', recoveryCode }]);
    assert.equal(slot.saved, false);
    slot.signIn = args => {
      assert.deepEqual(args, { username: 'test-owner', password: 'inert-password' });
      slot.saved = true;
      return 'authenticated';
    };
    await page.getByLabel('Password', { exact: true }).fill('inert-password');
    await signIn.click();
    assert.equal((await transport.queryAdded.next()).args.workspaceId, 'personal-workspace');
    assert.ok(slot.commands.has(platform + '_sign_in'));
  });
}

for (const platform of ['windows', 'linux', 'android']) {
  test(platform + ' Reminders shows native notification settings and never enrolls the webview for Web Push', async t => {
    const origin = 'https://offline-proof-v2.convex.cloud';
    const bundle = await buildOwnerAssets(platform, origin, true);
    const phone = platform === 'android';
    const viewport = phone ? { width: 360, height: 780 } : { width: 1280, height: 900 };
    const { page, slot, transport } = await openPlanner(t, platform, {
      origin, bundle, owner: true, viewport, update: () => null,
    });
    await transport.queryAdded.next();
    transport.publish([]);
    const state = (phone ? androidAlertsReply : alertsReply)({ action: 'state' });
    const changes = [];
    const delivery = [];
    const tests = [];
    let unavailable = false;
    slot.alerts = request => {
      if (request.action === 'test') tests.push(JSON.parse(request.payload));
      if (request.action === 'state' && unavailable) throw new Error('Device unavailable');
      if (request.action === 'set') {
        changes.push(JSON.parse(request.payload));
        Object.assign(state, changes.at(-1));
      }
      if (request.action === 'state' || request.action === 'set') return state;
      return alertsReply(request);
    };
    transport.answer = path => { if (path.startsWith('delivery:')) delivery.push(path); };
    await openRoute(page, 'Reminders');
    const title = 'Notifications on this ' + (phone ? 'phone' : 'computer');
    const row = page.getByRole('button', { name: new RegExp('^' + title) });
    const dialog = page.getByRole('dialog', { name: title });
    const status = text => row.getByText(text, { exact: true }).waitFor();
    const wake = () => page.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('klaxon-native-alerts')));
    const close = () => dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await status('On');
    await row.click();
    const toggle = dialog.getByRole('switch', { name: 'Alert on this device' });
    assert.ok(await toggle.isChecked());
    assert.doesNotMatch(await dialog.innerText(), /Web Push|This browser|Not requested yet/);
    await dialog.getByRole('button', { name: 'Test alert', exact: true }).waitFor();
    if (phone) await dialog.getByText('Android lets Klaxon notify you at the exact time.').waitFor();
    else if (platform === 'linux') {
      await dialog.getByRole('switch', { name: 'Start Klaxon when I sign in to Linux' }).waitFor();
      assert.doesNotMatch(await dialog.innerText(), /Windows|Android|phone/);
      await dialog.getByRole('combobox', { name: 'Sound', exact: true }).waitFor();
      await dialog.getByRole('combobox', { name: 'Test alert priority' }).selectOption('urgent');
      await dialog.getByRole('button', { name: 'Test alert', exact: true }).click();
      await t.waitFor(() => assert.deepEqual(tests, ['urgent']));
    } else await dialog.getByRole('switch', { name: 'Start Klaxon when I sign in to Windows' }).waitFor();
    assert.ok(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth));
    if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: process.env.KLAXON_SCREENSHOT_DIR + '/notifications-' + platform + '.png' });
    assert.deepEqual(changes, []);
    await toggle.uncheck();
    await t.waitFor(() => assert.deepEqual(changes, [{ enabled: false }]));
    await close();
    await status('Off');
    if (phone) {
      Object.assign(state, { enabled: true, notifications: 'denied' });
      await wake();
      await status('Blocked by Android');
      await row.click();
      await dialog.getByRole('button', { name: 'Open notification settings' }).waitFor();
      state.notifications = 'granted';
      await page.evaluate(() => globalThis.document.dispatchEvent(new globalThis.Event('visibilitychange')));
      await dialog.getByText('Android lets Klaxon notify you at the exact time.').waitFor();
      await close();
      await status('On');
      for (const [fields, expected] of [
        [{ notifications: 'unasked' }, 'Needs permission'],
        [{ notifications: 'granted', categoryOff: true }, 'Some categories are off'],
        [{ categoryOff: false, backgroundRestricted: true }, 'Restricted in background'],
        [{ backgroundRestricted: false, exactAlarms: false }, 'On · May be delayed'],
      ]) {
        Object.assign(state, fields);
        await wake();
        await status(expected);
      }
    } else {
      await page.setViewportSize({ width: 420, height: 760 });
      await status('Off');
      unavailable = true;
      await wake();
      await status('Could not check alerts');
      await row.click();
      await dialog.getByText('Alert settings could not be read from this device.').waitFor();
      unavailable = false;
      await dialog.getByRole('button', { name: 'Retry' }).click();
      await toggle.waitFor();
      assert.equal(await toggle.isChecked(), false);
    }
    assert.deepEqual(delivery, []);
    assert.equal(await page.evaluate(() => Object.keys(globalThis.localStorage).some(key => key.startsWith('klaxon:web-push-device:'))), false);
  });
}

test('the signed-in desktop syncs only metadata for an opted-in thread while the Inbox is open', async t => {
  const origin = 'https://offline-proof-v2.convex.cloud';
  const bundle = await buildOwnerAssets('linux', origin);
  const gate = Promise.withResolvers();
  const { slot, transport } = await openPlanner(t, 'linux', { origin, bundle, owner: true, resumeGate: gate.promise });
  const url = 'https://app.t3.codes/threads/local/test';
  transport.detailPages = { 'links:tracked': [{ publicId: 'test-link', revision: 4, canonicalUrl: url }] };
  const reports = [];
  transport.onObservation = args => reports.push(args);
  slot.readThread = args => {
    assert.deepEqual(args, { url });
    return { state: 'completed', updatedAt: '2026-01-01T00:00:00.000Z', projectId: 'private', title: 'Do not forward' };
  };
  gate.resolve();
  await transport.queryAdded.next();
  transport.publish([]);
  await t.waitFor(() => assert.deepEqual(reports, [{
    workspaceId: 'personal-workspace', publicId: 'test-link', expectedRevision: 4, previousAttempt: null,
    observation: { state: 'completed', sourceUpdatedAt: 1767225600000 },
  }]));
});

test('the desktop keeps a completed thread quiet until the local project signals resumed work', async t => {
  const origin = 'https://offline-proof-v2.convex.cloud';
  const bundle = await buildOwnerAssets('linux', origin);
  const gate = Promise.withResolvers();
  const { page, slot, transport } = await openPlanner(t, 'linux', { origin, bundle, owner: true, resumeGate: gate.promise });
  const url = 'https://app.t3.codes/threads/local/test';
  const reports = [], reads = [], projects = [];
  await page.clock.install();
  transport.detailPages = { 'links:tracked': [{ publicId: 'test-link', revision: 4, canonicalUrl: url }] };
  transport.work = () => ({ state: 'completed', checkedAt: 42, sourceUpdatedAt: 1767225600000 });
  transport.onObservation = args => reports.push(args);
  slot.readThread = args => {
    reads.push(args);
    return projects.length ? { state: 'running', updatedAt: '2026-01-01T00:04:00Z' }
      : { state: 'completed', projectId: 'bench', runId: 'local', updatedAt: '2026-01-01T00:00:00Z' };
  };
  slot.checkProject = args => { projects.push(args); return [url]; };
  gate.resolve();
  await transport.queryAdded.next();
  transport.publish([]);
  await t.waitFor(() => assert.deepEqual(reads, [{ url }]));
  // The Convex client closes a socket after a minute without server
  // traffic. Keep this connection alive while advancing the desktop clock.
  const advance = async () => {
    for (let i = 0; i < 5; i++) {
      for (const socket of transport.sockets) socket.ping();
      await page.clock.fastForward(30_100);
    }
  };
  await advance();
  assert.deepEqual(reports, []);
  assert.deepEqual(reads, [{ url }]);
  await advance();
  await t.waitFor(() => assert.deepEqual(reports, [{
    workspaceId: 'personal-workspace', publicId: 'test-link', expectedRevision: 4, previousAttempt: 42,
    observation: { state: 'running', sourceUpdatedAt: 1767225840000 },
  }]));
  assert.deepEqual(projects, [{ projectId: 'bench', sessions: [{ url, runId: 'local' }] }]);
  assert.deepEqual(reads, [{ url }, { url }]);
});

for (const captain of [false, true]) test(`automatic assignment previews ${captain ? 'a Captain' : 'a thread'} without sending, then dispatches off the Dot page and pauses`, { timeout: 35_000 }, async t => {
  const origin = 'https://offline-proof-v2.convex.cloud';
  const bundle = await buildOwnerAssets('linux', origin);
  const gate = Promise.withResolvers();
  const { page, slot, transport } = await openPlanner(t, 'linux', { origin, bundle, owner: true, resumeGate: gate.promise });
  page.setDefaultTimeout(5500);
  const url = 'https://app.t3.codes/threads/local/worker';
  const next = { key: 'snapshot', project: 'Controls', title: 'Check the encoder', priority: 'urgent',
    publicId: 'HW', description: 'Review the wiring', reasons: ['P1'], checks: ['Verify pins'] };
  transport.detailPages = { 'projects:list': [{ name: 'Controls', _id: 'controls', publicId: 'controls' }] };
  const sends = [], writes = [], queries = [], checks = [];
  transport.canSend = args => { checks.push(args); return true; };
  let publish;
  transport.assignmentQueue = (args, update) => {
    queries.push(args);
    publish = update;
    return queries.length === 1 ? { next, eligible: 1 } : { eligible: 0 };
  };
  slot.dispatch = (command, args) => {
    if (command === 't3_captains') return [{ title: 'Design desk', url }];
    if (command === 't3_assignment_target') return { captain, binding: 'local-only', runtimeMode: 'auto', title: 'Design desk' };
    sends.push(args);
    return 'a'.repeat(64);
  };
  transport.dispatch = (name, args) => {
    writes.push({ name, args });
    return name === 'dispatch:claim' ? { publicId: 'assigned', taskRevision: 1, brief: next } : null;
  };
  gate.resolve();
  await transport.queryAdded.next();
  transport.publish([]);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.locator('a[href="#/dot"]').first().click();
  const panel = page.getByRole('region', { name: 'Automatic assignment' });
  await panel.getByRole('button', { name: /Automatic assignment/ }).click();
  assert.deepEqual(queries, []);
  await panel.getByLabel('Klaxon project').selectOption('controls');
  if (captain) {
    await panel.getByRole('button', { name: 'Find local Captains' }).click();
    await panel.getByRole('button', { name: 'Design desk' }).click();
    assert.equal(await panel.getByLabel('T3 thread link').inputValue(), url);
    assert.deepEqual(queries, []);
  } else await panel.getByLabel('T3 thread link').fill(url);
  await panel.getByLabel('Project guidance').fill('Use the Rev A schematic');
  await panel.getByRole('button', { name: 'Preview assignment' }).click();
  await panel.getByText('View exact brief').click();
  const share = panel.getByRole('checkbox', { name: 'Answer Captain questions in Dot' });
  assert.equal(await share.count(), captain ? 1 : 0);
  assert.doesNotMatch(await panel.locator('pre').innerText(), /\[Klaxon\]/);
  if (captain) {
    assert.equal(await share.isChecked(), false);
    await share.check();
  }
  const expected = await panel.locator('pre').innerText();
  assert.match(expected, /Verify pins/);
  assert.match(expected, /Rev A schematic/);
  if (captain) {
    await panel.getByText('T3 Captain · auto').waitFor();
    assert.match(expected, /\[Klaxon\]/);
    assert.match(expected, /independent read-only reviewer/);
    assert.match(expected, /t3_submit_output/);
  } else assert.doesNotMatch(expected, /delegate_task/);
  assert.deepEqual(writes, []);
  assert.deepEqual(sends, []);
  await panel.getByRole('button', { name: 'Enable on this computer' }).click();
  await t.waitFor(() => assert.equal(queries.length, 2));
  await openRoute(page, 'Inbox');
  await transport.queryAdded.next();
  transport.publish([]);
  publish({ next, eligible: 1 });
  await t.waitFor(() => assert.equal(writes.length, 2));
  assert.deepEqual(sends, [{ url, message: expected, binding: 'local-only' }]);
  assert.deepEqual(checks, [{ workspaceId: 'personal-workspace', projectId: 'controls', url, publicId: 'assigned', key: 'snapshot' }]);
  assert.equal(writes[0].args.key, 'snapshot');
  assert.deepEqual(writes[1].args, { workspaceId: 'personal-workspace', publicId: 'assigned', runKey: 'a'.repeat(64),
    ...(captain && { captainQuestions: true }) });
  if (captain) {
    const question = { id: 'c'.repeat(64), text: 'Choose a board', choices: ['A', 'B'] };
    const link = { publicId: 'assigned', revision: 2, canonicalUrl: url, runKey: 'a'.repeat(64), captainQuestions: true };
    transport.detailPages['links:tracked'] = [link];
    transport.work = args => args.publicId === link.publicId ? {
      state: 'needs_input', checkedAt: 10, sourceUpdatedAt: 7, question, reply: { state: 'queued', choice: 'B' },
    } : {};
    const delivery = [];
    transport.dispatch = (name, args) => {
      delivery.push({ name, args });
      return name === 'captainReplies:claim' ? { choice: 'B' } : null;
    };
    slot.readThread = () => ({ state: 'running', updatedAt: '2026-01-01T00:00:00.000Z' });
    transport.onObservation = args => delivery.push({ name: 'observed', args });
    await page.reload();
    await t.waitFor(() => assert.equal(delivery.length, 3));
    assert.deepEqual(delivery.map(d => d.name), ['captainReplies:claim', 'captainReplies:finish', 'observed']);
    assert.equal(delivery[1].args.sent, true);
    assert.deepEqual(sends[1], { url, runKey: link.runKey, questionId: question.id, choice: 'B' });
    transport.detailPages['links:tracked'] = [];
    transport.work = undefined;
  }
  assert.doesNotMatch(JSON.stringify([queries, writes]), /Rev A schematic|local-only/);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.locator('a[href="#/dot"]').first().click();
  await panel.getByRole('button', { name: 'Pause', exact: true }).click();
  await panel.getByText('Paused', { exact: true }).waitFor();
  await page.reload();
  await panel.getByText('Paused', { exact: true }).waitFor();
  await panel.getByRole('button', { name: /Automatic assignment/ }).click();
  assert.equal(await panel.getByLabel('Project guidance').inputValue(), 'Use the Rev A schematic');
  assert.equal(queries.length, captain ? 3 : 2, 'a paused desktop never subscribes on startup');
  assert.equal(sends.length, captain ? 2 : 1);
});
