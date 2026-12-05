import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { deployment as fixtureOrigin, interceptDevelopment } from './development-transport.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const mount = '/klaxon/foundation/';

async function scratch(t) {
  const dir = await mkdtemp(join(root, '.verification-pwa-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function bakedApp(dir, mode) {
  const result = spawnSync(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build', '--mode', mode, '--outDir', dir], {
    cwd: root, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, KLAXON_PUBLIC_DEV_ORIGIN: fixtureOrigin },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const assets = new Map();
  for (const file of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const path = join(file.parentPath, file.name);
    assets.set(relative(dir, path).split(sep).join('/'), await readFile(path));
  }
  return assets;
}

test('Development includes mount-relative install assets and the foundation build omits them', { timeout: 120_000 }, async t => {
  const dir = await scratch(t);
  const [development, offline] = await Promise.all([
    bakedApp(join(dir, 'development'), 'development'),
    bakedApp(join(dir, 'offline'), 'production'),
  ]);
  const html = development.get('index.html').toString();
  assert.match(html, /rel="manifest" href="\.\/pwa-manifest\.webmanifest"/);
  const manifest = JSON.parse(development.get('pwa-manifest.webmanifest'));
  assert.equal(manifest.name, 'Klaxon');
  assert.equal(manifest.display, 'standalone');
  const url = 'https://example.test' + mount + 'pwa-manifest.webmanifest';
  assert.equal(new URL(manifest.scope, url).pathname, mount);
  assert.equal(new URL(manifest.start_url, url).pathname, mount);
  for (const size of [192, 512]) {
    const icon = manifest.icons.find(candidate => candidate.sizes === `${size}x${size}`);
    assert.ok(icon);
    const iconUrl = new URL(icon.src, url);
    assert.ok(iconUrl.pathname.startsWith(mount));
    const image = development.get(iconUrl.pathname.slice(mount.length));
    assert.equal(image.readUInt32BE(16), size);
    assert.equal(image.readUInt32BE(20), size);
  }
  assert.ok(development.has('pwa-sw.js'));
  assert.ok(development.has('pwa-notifications.js'));
  assert.doesNotMatch(offline.get('index.html').toString(), /rel="manifest"/);
  assert.deepEqual([...offline.keys()].filter(file => file.startsWith('pwa-')), []);
});

async function bakedFixture(dir, version) {
  const { plannerPwa } = await import('../src/pwa/build.mjs');
  await Promise.all([
    writeFile(join(dir, 'index.html'), '<!doctype html><div id="app"></div><script type="module" src="./main.js"></script>'),
    writeFile(join(dir, 'main.js'), `import { mount } from 'svelte';
      import Fixture from './Fixture.svelte';
      import * as push from '../src/pwa/push-client';
      globalThis.push = push;
      mount(Fixture, { target: document.querySelector('#app') });`),
    writeFile(join(dir, 'Fixture.svelte'), `<script>
        import PwaControls from '../src/pwa/PwaControls.svelte';
        let draft = $state('');
      </script>
      <main><h1>${version}</h1><label>Draft <input bind:value={draft}/></label>
      <PwaControls blocked={Boolean(draft)} /></main>`),
  ]);
  const result = await build({ root: dir, base: './', configFile: false, plugins: [svelte(), plannerPwa()], logLevel: 'silent',
    build: { write: false, modulePreload: false } });
  return new Map(result.output.map(asset => [asset.fileName, asset.source ?? asset.code]));
}

async function serve(t, first) {
  let assets = first;
  const privateRequests = [];
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    if (path === `${mount}api/private`) {
      privateRequests.push(request.headers.authorization);
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end('{"private":"not a shell asset"}');
      return;
    }
    if (!path.startsWith(mount)) { response.writeHead(404).end(); return; }
    const file = path.slice(mount.length) || 'index.html';
    const contents = assets.get(file);
    if (!contents) { response.writeHead(404).end(); return; }
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2' };
    response.writeHead(200, { 'Content-Type': types[extname(file)], 'Cache-Control': 'no-store' }).end(contents);
  });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${server.address().port}${mount}`, privateRequests, publish(next) { assets = next; } };
}

test('the built worker reloads the offline shell and never caches authenticated responses', { timeout: 120_000 }, async t => {
  const deployment = await serve(t, await bakedFixture(await scratch(t), 'Klaxon offline shell'));
  const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  await page.goto(deployment.url + '#/capture');
  await page.waitForFunction(() => globalThis.navigator.serviceWorker.controller !== null);
  const privateData = await page.evaluate(async () => {
    const response = await fetch('./api/private', { headers: { Authorization: 'Bearer inert-pwa' } });
    return response.json();
  });
  assert.deepEqual(privateData, { private: 'not a shell asset' });
  assert.deepEqual(deployment.privateRequests, ['Bearer inert-pwa']);
  assert.equal(await page.evaluate(async () => !!(await globalThis.caches.match('./api/private'))), false);

  await context.setOffline(true);
  await page.reload();
  await page.getByRole('heading', { name: 'Klaxon offline shell' }).waitFor();
  assert.equal(new URL(page.url()).hash, '#/capture');
  assert.equal(await page.evaluate(async () => fetch('./api/private').then(() => true, () => false)), false);
  for (const entry of ['', 'index.html']) {
    const target = deployment.url + entry + '?workspace=copy%26id#/reminders';
    await page.goto(target);
    await page.getByRole('heading', { name: 'Klaxon offline shell' }).waitFor();
    assert.equal(page.url(), target);
  }
  await assert.rejects(page.goto(deployment.url + '?private=1'));
});

test('an explicit update reloads only the asking clean tab and preserves another tab’s draft', { timeout: 120_000 }, async t => {
  const dir = await scratch(t);
  const first = await bakedFixture(dir, 'Klaxon first build');
  const next = await bakedFixture(dir, 'Klaxon next build');
  const deployment = await serve(t, first);
  const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const [asking, peer] = [await context.newPage(), await context.newPage()];
  for (const page of [asking, peer]) {
    page.setDefaultTimeout(8_000);
    await page.goto(deployment.url);
    await page.waitForFunction(() => globalThis.navigator.serviceWorker.controller !== null);
    await page.getByRole('heading', { name: 'Klaxon first build' }).waitFor();
  }
  await asking.getByLabel('Draft').fill('Own draft');
  await peer.getByLabel('Draft').fill('Keep peer draft');
  deployment.publish(next);
  await asking.evaluate(async () => (await globalThis.navigator.serviceWorker.ready).update());
  const update = asking.getByRole('button', { name: 'Reload to update' });
  await update.waitFor();
  assert.ok(await update.isDisabled());
  await asking.getByLabel('Draft').fill('');
  await update.click();
  await asking.getByRole('heading', { name: 'Klaxon next build' }).waitFor();

  await peer.getByRole('heading', { name: 'Klaxon first build' }).waitFor();
  assert.equal(await peer.getByLabel('Draft').inputValue(), 'Keep peer draft');
  const peerUpdate = peer.getByRole('button', { name: 'Reload to update' });
  await peerUpdate.waitFor();
  assert.ok(await peerUpdate.isDisabled());
  await peer.getByLabel('Draft').fill('');
  await peerUpdate.click();
  await peer.getByRole('heading', { name: 'Klaxon next build' }).waitFor();
});

test('synthetic push validates the device, deduplicates delivery, clears receipts and opens only Reminders', { timeout: 120_000 }, async t => {
  const deployment = await serve(t, await bakedFixture(await scratch(t), 'Klaxon reminders'));
  const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(deployment.url);
  await page.waitForFunction(() => globalThis.navigator.serviceWorker.controller !== null);
  const [worker] = context.serviceWorkers();
  await worker.evaluate(() => {
    const notices = [], opened = [], posted = [];
    let offeredClients = [];
    Object.defineProperty(globalThis.registration.pushManager, 'getSubscription', {
      value: async () => ({ endpoint: globalThis.fixture.endpoint }),
    });
    Object.defineProperty(globalThis.registration, 'showNotification', { value: async (title, options) => { notices.push({ title, options }); } });
    Object.defineProperty(globalThis.clients, 'matchAll', { value: async () => offeredClients });
    Object.defineProperty(globalThis.clients, 'openWindow', { value: async url => { opened.push(url); } });
    globalThis.fixture = { notices, opened, posted, endpoint: 'https://push-fixture.example/current-device', offer(windows) {
      offeredClients = windows.map(({ url, workspace }) => ({ url, postMessage(message, ports) {
        if (ports?.length) {
          if (workspace !== undefined) ports[0].postMessage({ workspacePublicId: workspace });
        } else posted.push({ url, message });
      }, focus: async () => posted.push({ focus: url }) }));
    } };
  });
  const send = data => worker.evaluate(async value => {
    const pending = [];
    const event = new globalThis.Event('push');
    Object.defineProperties(event, {
      data: { value: { text: () => JSON.stringify(value) } }, waitUntil: { value: promise => pending.push(promise) },
    });
    globalThis.dispatchEvent(event);
    await Promise.all(pending);
  }, data);
  const grant = { workspacePublicId: 'copy&id#/1', subscriptionPublicId: 'subscription' };
  const reminderPublicId = 'follow/雪🕑?#%&';
  const reminder = { version: 1, kind: 'klaxon.reminder', ...grant, reminderPublicId, occurrencePublicId: 'occurrence',
    reminderRevision: 2, attemptPublicId: 'try-one', dueAt: 1_800_000_000_000, title: 'Klaxon reminder' };
  await send(reminder);
  await page.evaluate(device => globalThis.push.configurePushDevice(device), grant);
  await send({ ...reminder, workspacePublicId: 'wrong-workspace' });
  await send({ ...reminder, url: 'https://unrelated.example' });
  await send({ ...reminder, title: 'Private title' });
  await Promise.all([send(reminder), send(reminder), send({ ...reminder, attemptPublicId: 'try-two' })]);
  const batch = await page.evaluate(() => globalThis.push.readPushReceipts());
  assert.equal(batch.workspacePublicId, grant.workspacePublicId);
  assert.equal(batch.subscriptionPublicId, grant.subscriptionPublicId);
  assert.deepEqual(batch.receipts.map(({ receivedAt, ...receipt }) => {
    assert.ok(Number.isSafeInteger(receivedAt));
    return receipt;
  }), ['try-one', 'try-two'].map(attemptPublicId => ({
    reminderPublicId, occurrencePublicId: 'occurrence', reminderRevision: 2, attemptPublicId,
  })));
  const notices = await worker.evaluate(() => globalThis.fixture.notices);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].title, 'Klaxon reminder');
  assert.equal(notices[0].options.body, undefined);
  const click = data => worker.evaluate(async notificationData => {
    globalThis.fixture.opened.length = globalThis.fixture.posted.length = 0;
    const pending = [];
    const event = new globalThis.Event('notificationclick');
    Object.defineProperties(event, {
      notification: { value: { close() {}, data: notificationData } },
      waitUntil: { value: promise => pending.push(promise) },
    });
    globalThis.dispatchEvent(event);
    await Promise.all(pending);
    return { opened: globalThis.fixture.opened, posted: globalThis.fixture.posted };
  }, data);
  const notice = notices[0].options.data;
  assert.equal(notice.reminderPublicId, reminderPublicId);
  const legacyNotice = { ...notice };
  delete legacyNotice.reminderPublicId;
  const none = { opened: [], posted: [] };
  assert.deepEqual(await click({ kind: 'klaxon.reminder' }), none, 'legacy unbound notification');
  assert.deepEqual(await click({ ...notice, url: 'https://unrelated.example/' }), none);
  assert.deepEqual(await click({ ...notice, workspacePublicId: 'other' }), none);
  assert.deepEqual(await click({ ...notice, subscriptionPublicId: 'old-subscription' }), none);
  for (const invalid of [null, '', 'invalid id', 'a'.repeat(129), String.fromCharCode(0xd800)]) {
    assert.deepEqual(await click({ ...notice, reminderPublicId: invalid }), none);
  }
  const remindersList = deployment.url + '?workspace=copy%26id%23%2F1#/reminders';
  assert.deepEqual(await click(legacyNotice), { opened: [remindersList], posted: [] });
  const scoped = remindersList + '/follow%2F%E9%9B%AA%F0%9F%95%91%3F%23%25%26';
  assert.deepEqual(await click(notice), { opened: [scoped], posted: [] });
  const personalTab = deployment.url + '#/inbox';
  const matchingTab = deployment.url + 'index.html?workspace=copy%26id%23%2F1#/capture';
  const windows = [
    { url: 'https://unrelated.example/', workspace: grant.workspacePublicId },
    { url: personalTab, workspace: 'personal' },
    { url: matchingTab, workspace: grant.workspacePublicId },
  ];
  await worker.evaluate(list => globalThis.fixture.offer(list), windows);
  const listMessage = { type: 'KLAXON_OPEN_REMINDERS', workspacePublicId: grant.workspacePublicId, route: '#/reminders' };
  assert.deepEqual(await click(legacyNotice), {
    opened: [], posted: [{ url: matchingTab, message: listMessage }, { focus: matchingTab }],
  });
  const message = { ...listMessage, reminderPublicId };
  assert.deepEqual(await click(notice), {
    opened: [], posted: [{ url: matchingTab, message }, { focus: matchingTab }],
  });
  await worker.evaluate(list => globalThis.fixture.offer(list), windows.slice(0, 2));
  assert.deepEqual(await click(notice), { opened: [scoped], posted: [] });
  await worker.evaluate(list => globalThis.fixture.offer(list), [{ url: personalTab }]);
  assert.deepEqual(await click(notice), { opened: [scoped], posted: [] }, 'previous build never replies');
  await worker.evaluate(list => globalThis.fixture.offer(list), [{ url: personalTab, workspace: grant.workspacePublicId }]);
  assert.deepEqual(await click(notice), { opened: [], posted: [{ url: personalTab, message }, { focus: personalTab }] });

  await page.evaluate(() => globalThis.push.clearPushReceipts(['try-one']));
  const remaining = await page.evaluate(() => globalThis.push.readPushReceipts());
  assert.deepEqual(remaining.receipts.map(receipt => receipt.attemptPublicId), ['try-two']);
  await send(reminder);
  assert.equal(await worker.evaluate(() => globalThis.fixture.notices.length), 1);
  await worker.evaluate(() => { globalThis.fixture.endpoint += '/rotated'; });
  assert.deepEqual(await click(notice), none);
  await worker.evaluate(() => { globalThis.fixture.endpoint = 'https://push-fixture.example/current-device'; });
  await page.evaluate(device => globalThis.push.configurePushDevice(device), { ...grant, subscriptionPublicId: 'replacement' });
  assert.deepEqual(await click(notice), none);
  await page.evaluate(() => globalThis.push.resetPushDevice());
  assert.equal(await page.evaluate(() => globalThis.push.readPushReceipts()), null);
  assert.deepEqual(await click(notice), none);
});

test('a controlled planner tab confirms its signed-in workspace and protects drafts on reminder clicks', { timeout: 120_000 }, async t => {
  const deployment = await serve(t, await bakedApp(await scratch(t), 'development'));
  const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await interceptDevelopment(context, t, deployment.url);
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  await page.goto(deployment.url + '#/capture');
  await page.waitForFunction(() => globalThis.navigator.serviceWorker.controller !== null);
  const [worker] = context.serviceWorkers();
  const workspaceAfter = message => worker.evaluate(async message => {
    const [client] = await globalThis.clients.matchAll({ type: 'window' });
    if (message) client.postMessage(message);
    const channel = new globalThis.MessageChannel();
    try {
      return await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Missing workspace reply')), 1500);
        channel.port1.onmessage = event => { clearTimeout(timeout); resolve(event.data.workspacePublicId); };
        client.postMessage({ type: 'KLAXON_REMINDER_WORKSPACE' }, [channel.port2]);
      });
    } finally { channel.port1.close(); }
  }, message);
  assert.equal(await workspaceAfter(), null);
  await page.getByLabel('Username').fill('test-owner');
  await page.getByLabel('Password').fill('inert-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const draft = page.getByLabel('New thought');
  await draft.waitFor();
  const workspacePublicId = await workspaceAfter();
  assert.equal(workspacePublicId, 'personal-public');
  const open = { type: 'KLAXON_OPEN_REMINDERS', route: '#/reminders', workspacePublicId };
  const reminderPublicId = 'review#/déjà';
  const linked = { ...open, reminderPublicId };
  await workspaceAfter({ ...open, workspacePublicId: 'another-workspace' });
  await workspaceAfter({ type: open.type, route: open.route });
  await workspaceAfter({ ...open, route: '#/settings' });
  await workspaceAfter({ ...linked, workspacePublicId: 'another-workspace' });
  await workspaceAfter({ ...open, reminderPublicId: null });
  await workspaceAfter({ ...open, reminderPublicId: '\ud800' });
  assert.equal(new URL(page.url()).hash, '#/thoughts');
  await draft.fill('Keep this capture');
  await workspaceAfter(linked);
  await page.getByRole('alert').filter({ hasText: 'Save or discard your draft' }).waitFor();
  assert.equal(await draft.inputValue(), 'Keep this capture');
  await page.getByRole('button', { name: 'Discard thought draft' }).click();
  await workspaceAfter(open);
  await page.waitForURL('**/#/reminders');
  await workspaceAfter(linked);
  await page.waitForURL(url => url.hash === '#/reminders/' + encodeURIComponent(reminderPublicId));
  await page.getByText('This reminder is no longer available.', { exact: true }).waitFor();
});

test('workspace withdrawal clears the matching push enrollment and preserves a different binding at sign-out', { timeout: 120_000 }, async t => {
  const deployment = await serve(t, await bakedApp(await scratch(t), 'development'));
  const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
  t.after(() => browser.close());
  for (const scenario of ['matching', 'other-account', 'unsubscribe-failed']) {
    const matching = scenario !== 'other-account';
    const context = await browser.newContext();
    const transport = await interceptDevelopment(context, t, deployment.url);
    const reads = transport.controlOverviewReads();
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(deployment.url + '#/today');
    await page.waitForFunction(() => globalThis.navigator.serviceWorker.controller !== null);
    const [worker] = context.serviceWorkers();
    await worker.evaluate(() => {
      Object.defineProperty(globalThis.registration.pushManager, 'getSubscription', {
        value: async () => ({ endpoint: 'https://fixture.invalid/reminder' }),
      });
    });
    const bind = { workspacePublicId: 'personal-public', subscriptionPublicId: matching ? 'owner-route' : 'other-route' };
    const device = 'browser-installation';
    const proofKey = 'klaxon:web-push-binding:v1:' + JSON.stringify([device, 'test-user', 'personal-workspace', bind.workspacePublicId]);
    await page.evaluate(({ device, proofKey, scenario }) => {
      globalThis.localStorage.setItem('klaxon:web-push-device:v1', device);
      globalThis.localStorage.setItem(proofKey, 'owner-route');
      globalThis.unsubscribeCalls = 0;
      Object.defineProperty(globalThis.PushManager.prototype, 'getSubscription', {
        value: async () => ({ unsubscribe: async () => {
          globalThis.unsubscribeCalls++;
          return scenario !== 'unsubscribe-failed';
        } }),
      });
    }, { device, proofKey, scenario });
    const send = message => page.evaluate(message => new Promise(resolve => {
      const channel = new globalThis.MessageChannel();
      channel.port1.onmessage = event => { channel.port1.close(); resolve(event.data); };
      globalThis.navigator.serviceWorker.controller.postMessage({ version: 1, ...message }, [channel.port2]);
    }), message);
    assert.deepEqual(await send({ type: 'KLAXON_PUSH_CONFIGURE', ...bind }), { ok: true });
    const readBinding = async () => (await send({ type: 'KLAXON_PUSH_READ_RECEIPTS' })).batch;
    assert.deepEqual(await readBinding(), { ...bind, receipts: [] });
    await page.getByLabel('Username').fill('test-owner');
    await page.getByLabel('Password').fill('inert-password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    (await reads['planning:getPreferences'].next()).respond({ timezone: 'UTC' });
    // The Tasks page on this route reads Upcoming once it knows the time zone.
    (await reads['agenda:upcomingPage'].next()).fail('WORKSPACE_UNAVAILABLE');
    await page.getByText('This workspace is no longer available.', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
    assert.deepEqual(await readBinding(), matching ? null : { ...bind, receipts: [] });
    assert.equal(await page.evaluate(() => globalThis.unsubscribeCalls), matching ? 1 : 0);
    assert.equal(await page.evaluate(key => globalThis.localStorage.getItem(key), proofKey), scenario === 'matching' ? null : 'owner-route');
    assert.equal(await page.getByText(/Signed out\. Reminder delivery cleanup could not be confirmed/).count(), scenario === 'unsubscribe-failed' ? 1 : 0);
    assert.equal(transport.signOuts, 1);
    await context.close();
  }
});
