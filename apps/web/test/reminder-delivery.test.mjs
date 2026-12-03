import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';

// Reminder delivery outside the Reminders page: the Android app's own reminders, and Web Push enrollment with its
// cleanup at sign-out. Each is mounted alone with a scripted client.
const origin = 'https://reminders.test';
const root = '/klaxon/';
let browser;
let assets;

before(async () => {
  const scratch = await mkdtemp(join(fileURLToPath(new URL('..', import.meta.url)), '.verification-reminders-'));
  try {
    await Promise.all([
      writeFile(join(scratch, 'index.html'), '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="manifest" data-klaxon-pwa href="manifest.webmanifest"><title>Reminder delivery fixture</title></head><body><div id="app"></div><script type="module" src="./main.js"></script></body></html>'),
      writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
        import Fixture from './Fixture.svelte';
        mount(Fixture, { target: document.querySelector('#app') });`),
      writeFile(join(scratch, 'Fixture.svelte'), `<script>
        import { getFunctionName } from 'convex/server';
        import DeliverySettings from '../src/reminders/DeliverySettings.svelte';
        import '../src/reminders/reminders.css';
        import AndroidReminders from '../src/reminders/AndroidReminders.svelte';
        import { clearReminderPushDevice, reconcileReminderPushBinding } from '../src/reminders/push-device';
        import { configurePushDevice } from '../src/pwa/push-client';
        const params = new URLSearchParams(location.search);
        const mode = params.get('mode');
        let connected = $state(true);
        let connectionCount = $state(1);
        let androidLease = 0;
        globalThis.android = { calls: [], result: ['checking'], subscription: null, paused: false,
          disconnect() { connected = false; },
          async invoke(_command, args) {
            this.calls.push(args);
            if (args.action === 'inspect') {
              if (this.paused) return ['paused'];
              this.candidate = 'lease-' + ++androidLease;
              return [this.candidate, 'device', 'subscription'];
            }
            if (args.action === 'enable' && args.lease !== this.candidate) return [];
            if (args.action === 'close') return [];
            if (args.action === 'heartbeat') return ['off'];
            return this.result;
          } };
        const androidSession = { client: { connectionState: () => ({ isWebSocketConnected: connected }),
          onUpdate(_, args, receive) { globalThis.android.subscription = receive; return () => globalThis.android.subscription = null; } } };
        const userId = params.get('account') === 'b' ? 'user-b' : 'user-a';
        const subscriptionPublicId = userId === 'user-b' ? 'sub-2' : 'sub-1';
        const resumeKey = 'fixture:reload:' + userId;
        const resumed = sessionStorage.getItem(resumeKey) === 'true';
        const legacyFixture = mode === 'push-reload-legacy';
        const newReloadFixture = mode === 'push-reload-failed' || mode === 'push-reload-delayed';
        const subscriptionKey = 'fixture:browser-subscription';
        const at = Date.parse('2026-02-12T16:00:00Z');
        const seedWorker = ['push-cold', 'push-mismatch', 'push-cleanup-error', 'push-hung'].includes(mode) || legacyFixture && !resumed;
        const registered = seedWorker || resumed && (legacyFixture || newReloadFixture);
        let grant = { available: mode?.startsWith('push'), enabled: mode?.startsWith('push'), grantRevision: 3,
          publicKey: 'BA', device: registered ? { publicId: subscriptionPublicId, revision: 1, active: true, permission: 'granted' } : null };
        let attempt = { publicId: 'attempt-1', deviceId: 'fixture-device', channel: 'web_push', occurrencePublicId: 'occ-1',
          status: 'accepted_by_provider', createdAt: at, acceptedAt: at };
        const reads = [], writes = [], push = [], subscriptions = [];
        const workspaceId = 'ws-1';
        let showReminders = $state(!registered);
        let permission = registered ? 'granted' : 'default';
        const simulatedSubscription = { toJSON: () => ({ endpoint: 'https://push.fixture/device', keys: { p256dh: 'public', auth: 'test' } }),
          async unsubscribe() { push.push('unsubscribe'); localStorage.removeItem(subscriptionKey); return true; } };
        if (seedWorker) localStorage.setItem(subscriptionKey, 'true');
        const receipt = { reminderPublicId: 'rem-1', occurrencePublicId: 'occ-1', reminderRevision: 4,
          attemptPublicId: 'attempt-1', receivedAt: at };
        const results = (name, args) => {
          if (name === 'delivery:history') return { page: [attempt, { publicId: 'android-attempt', channel: 'native',
            status: 'acknowledged', createdAt: at, acknowledgedAt: at, androidPostedAt: at }], isDone: true };
          if (name === 'delivery:status') return grant;
          throw new Error('Unexpected query ' + name);
        };
        const publish = () => subscriptions.slice().forEach(({ name, args, receive }) => receive(results(name, args)));
        let lateStatus;
        const client = {
          connectionState: () => ({ isWebSocketConnected: connected, connectionCount }),
          onUpdate(reference, args, receive, fail) {
            const name = getFunctionName(reference);
            const entry = { name, args, receive, fail };
            reads.push([name, args]);
            subscriptions.push(entry);
            receive(results(name, args));
            const stop = () => subscriptions.splice(subscriptions.indexOf(entry), 1);
            stop.getCurrentValue = () => undefined;
            return stop;
          },
          async query(reference, args) {
            const name = getFunctionName(reference);
            reads.push([name, args]);
            if (name === 'delivery:status' && (mode === 'push-hung' || resumed && mode === 'push-reload-delayed')) {
              return new Promise(resolve => lateStatus = () => resolve(results(name, args)));
            }
            if (name === 'delivery:status' && resumed && (mode === 'push-reload-failed' || legacyFixture)) {
              throw new Error('Fixture status unavailable');
            }
            return results(name, args);
          },
          async mutation(reference, args) {
            const name = getFunctionName(reference);
            writes.push([name, args]);
            if (name === 'delivery:register') grant = { ...grant, device: { publicId: subscriptionPublicId, revision: 1, active: true, permission } };
            if (name === 'delivery:revoke') grant = { ...grant, device: { ...grant.device, revision: 2, active: false } };
            if (name === 'delivery:acknowledge') {
              if (mode === 'push-retry' && writes.filter(([method]) => method === name).length === 1) throw Error('Unavailable');
              attempt = { ...attempt, status: 'acknowledged', acknowledgedAt: at };
              publish();
              return { acknowledgedAt: at };
            }
            publish();
            return { targetPublicId: subscriptionPublicId, revision: 1 };
          },
        };
        if (mode?.startsWith('push')) {
          Object.defineProperty(window, 'Notification', { configurable: true, value: {
            get permission() { return permission; },
            async requestPermission() { push.push('prompt'); permission = mode === 'push-denied' ? 'denied' : 'granted'; return permission; },
          } });
          const registration = { scope: location.origin + '/klaxon/', active: { scriptURL: location.origin + '/klaxon/pwa-sw.js' }, pushManager: {
            async getSubscription() { return localStorage.getItem(subscriptionKey) ? simulatedSubscription : null; },
            async subscribe(args) {
              push.push(['subscribe', args.userVisibleOnly, Array.from(new Uint8Array(args.applicationServerKey))]);
              localStorage.setItem(subscriptionKey, 'true');
              return simulatedSubscription;
            },
          } };
          Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
            ready: Promise.resolve(registration), getRegistration: async () => registration,
            addEventListener() {}, removeEventListener() {},
          } });
        }
        const pushScope = () => ({ userId, workspaceId, workspacePublicId: 'personal' });
        globalThis.fixture = { reads, writes, push,
          signOut: (authenticated = true) => clearReminderPushDevice(client, pushScope(), authenticated),
          resumeWorkspace: () => reconcileReminderPushBinding(client, pushScope()), showReminders: () => showReminders = true,
          statusWaiting: () => Boolean(lateStatus), releaseLateStatus: () => lateStatus(),
          renewWorkerBinding: () => configurePushDevice({ workspacePublicId: 'personal', subscriptionPublicId: 'sub-1' }),
          resetFailure: mode === 'push-cleanup-error', workerReceipts: [],
          workerSubscription: () => localStorage.getItem(subscriptionKey) === 'true',
          nextLoadStartsOutsideReminders: () => sessionStorage.setItem(resumeKey, 'true') };
        globalThis.fixture.injectReceipt = () => globalThis.fixture.workerReceipts.push(receipt);
        if (seedWorker) void configurePushDevice({ workspacePublicId: 'personal', subscriptionPublicId: mode === 'push-mismatch' ? 'other-account' : 'sub-1' });
      </script>
      {#if mode === 'android'}
        <AndroidReminders session={androidSession} workspace="workspace" current={() => true} />
      {:else if showReminders}
        <!-- The Reminders page shows these settings inside its sheet, in this wrapper. -->
        <div class="reminders-view">
          <DeliverySettings {client} {userId} {workspaceId} workspacePublicId="personal" onUnauthenticated={() => {}} onDirtyChange={() => {}} />
        </div>
      {/if}`),
    ]);
    const pushFixture = `const key = 'fixture:worker-binding';
      export const configurePushDevice = async config => { localStorage.setItem(key, JSON.stringify(config)); globalThis.fixture.push.push(['configure', config]); };
      export const readPushReceipts = async () => {
        const binding = JSON.parse(localStorage.getItem(key) ?? 'null');
        return binding ? { ...binding, receipts: [...globalThis.fixture.workerReceipts] } : null;
      };
      export const clearPushReceipts = async ids => {
        globalThis.fixture.push.push(['clear', ids]);
        globalThis.fixture.workerReceipts = globalThis.fixture.workerReceipts.filter(item => !ids.includes(item.attemptPublicId));
      };
      export const resetPushDevice = async () => {
        globalThis.fixture.push.push('reset');
        if (globalThis.fixture.resetFailure) throw Error('Worker reset failed');
        localStorage.removeItem(key);
        globalThis.fixture.workerReceipts = [];
      };`;
    const result = await build({ root: scratch, base: './', configFile: false, logLevel: 'silent', plugins: [svelte(), {
      name: 'synthetic-push-transport',
      enforce: 'pre',
      resolveId: id => id.endsWith('/pwa/push-client') ? '\0push-fixture'
        : id.endsWith('/native-development') ? '\0android-fixture' : undefined,
      load: id => id === '\0push-fixture' ? pushFixture : id === '\0android-fixture'
        ? 'export const nativeDevelopment = undefined; export const nativeInvoke = (...args) => globalThis.android.invoke(...args);' : undefined,
    }], build: { write: false, modulePreload: false } });
    assets = new Map(result.output.map(file => [posix.join(root, file.fileName), file.source ?? file.code]));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
});

after(() => browser?.close());

async function open(t, mode = '') {
  const context = await browser.newContext({ viewport: { width: 320, height: 800 }, timezoneId: 'America/Los_Angeles' });
  t.after(() => context.close());
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname === root ? `${root}index.html` : url.pathname;
    const body = assets.get(path);
    if (url.origin !== origin || body === undefined) return route.abort();
    await route.fulfill({ body, contentType: path.endsWith('.css') ? 'text/css' : path.endsWith('.js') ? 'text/javascript' : 'text/html' });
  });
  const page = await context.newPage();
  if (['push-cold', 'push-mismatch', 'push-cleanup-error', 'push-hung', 'push-reload-legacy'].includes(mode)) {
    await page.addInitScript(() => globalThis.localStorage.setItem('klaxon:web-push-device:v1', 'fixture-device'));
  }
  page.setDefaultTimeout(3000);
  const now = new Date('2026-03-08T15:00:00Z');
  if (['push-hung', 'android'].includes(mode)) await page.clock.install({ time: now });
  else await page.clock.setFixedTime(now);
  if (mode === 'android') await page.clock.pauseAt(new Date(now.getTime() + 60_000));
  await page.goto(`${origin}${root}?mode=${mode}`);
  return page;
}

const button = (page, name) => page.getByRole('button', { name, exact: true });
const writes = page => page.evaluate(() => globalThis.fixture.writes);
const pushEvents = page => page.evaluate(() => globalThis.fixture.push);

test('Android reminders make no recurring calls before enabling or after the user stops them', async t => {
  const page = await open(t, 'android');
  const enable = button(page, 'Enable Android reminders');
  const actions = () => page.evaluate(() => globalThis.android.calls.map(call => [call.action, call.lease ?? null]));
  await enable.waitFor();
  const off = await actions();
  assert.equal(off.at(-1)[0], 'inspect');
  await page.clock.runFor(5100);
  assert.deepEqual(await actions(), off, 'an available candidate stays quiet until explicitly enabled');
  await enable.click();
  await page.getByText(/checking Android reminder access/i).waitFor();
  const lease = (await actions()).at(-1)[1];
  assert.ok(lease);
  assert.deepEqual((await actions()).slice(off.length), [['enable', lease]]);
  await page.evaluate(() => { globalThis.android.result = ['enabled', 'current-proof']; });
  await page.clock.runFor(1100);
  await button(page, 'Stop Android reminders').click();
  await enable.waitFor();
  assert.equal(await page.evaluate(() => globalThis.android.subscription), null);
  assert.deepEqual((await actions()).slice(-2), [['close', lease], ['inspect', null]]);
  const stopped = await actions();
  await page.clock.runFor(5100);
  assert.deepEqual(await actions(), stopped, 'stopping reminders also stops native polling');
  await page.evaluate(() => { globalThis.android.result = ['pairing']; });
  await enable.click();
  await page.getByRole('status').filter({ hasText: /owner.*pair/i }).waitFor();
  assert.equal(await page.evaluate(() => globalThis.android.subscription), null);
});

test('Android resumes a paused Activity and ignores confirmation and schedule callbacks for a closed lease', async t => {
  const page = await open(t, 'android');
  const enable = button(page, 'Enable Android reminders');
  await enable.click();
  await page.getByText(/checking Android reminder access/i).waitFor();
  await page.evaluate(() => {
    const android = globalThis.android;
    android.oldSchedule = android.subscription;
    android.result = new Promise(resolve => { android.finishConfirmation = resolve; });
  });
  await page.clock.runFor(1100);
  assert.equal(await page.evaluate(() => globalThis.android.calls.at(-1).action), 'confirm');
  await page.evaluate(() => {
    globalThis.dispatchEvent(new Event('pagehide'));
    globalThis.android.paused = true;
    globalThis.dispatchEvent(new Event('pageshow'));
  });
  assert.equal(await enable.count(), 0);
  assert.equal(await page.evaluate(() => globalThis.android.subscription), null);
  await page.evaluate(() => { globalThis.android.paused = false; });
  await page.clock.runFor(600);
  await enable.waitFor();
  const calls = await page.evaluate(() => globalThis.android.calls);
  assert.deepEqual(calls.slice(-3).map(call => call.action), ['close', 'inspect', 'inspect']);
  assert.equal(calls.at(-3).lease, calls.find(call => call.action === 'enable').lease);
  await page.evaluate(() => {
    globalThis.android.oldSchedule({ scheduleVersion: 2, rows: [] });
    globalThis.android.finishConfirmation(['enabled', 'expired-proof']);
  });
  await page.clock.runFor(2100);
  assert.deepEqual(await page.evaluate(() => globalThis.android.calls), calls);
  assert.equal(await enable.count(), 1);
});

test('Android refreshes a lost off-state candidate on focus and preserves an enable already in progress', async t => {
  const page = await open(t, 'android');
  const enable = button(page, 'Enable Android reminders');
  const focus = () => page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
  const calls = () => page.evaluate(() => globalThis.android.calls);
  await enable.waitFor();
  const original = await page.evaluate(() => {
    const lastCandidate = globalThis.android.candidate;
    globalThis.android.candidate = null;
    return lastCandidate;
  });
  const initial = await calls();
  await focus();
  assert.deepEqual((await calls()).slice(initial.length).map(call => call.action), ['close', 'inspect']);
  const fresh = await page.evaluate(() => globalThis.android.candidate);
  assert.ok(fresh && fresh !== original);
  const refreshed = await calls();
  await page.clock.runFor(3100);
  assert.deepEqual(await calls(), refreshed);
  await page.evaluate(() => {
    globalThis.android.result = new Promise(resolve => { globalThis.android.finishEnable = resolve; });
  });
  await enable.click();
  const enabling = await calls();
  assert.deepEqual(enabling.slice(refreshed.length), [{ action: 'enable', lease: fresh, workspace: 'workspace' }]);
  await focus();
  assert.deepEqual(await calls(), enabling);
  await page.evaluate(() => {
    globalThis.android.finishEnable(['checking']);
    globalThis.android.result = ['enabled'];
  });
  await button(page, 'Cancel reminder check').waitFor();
  await focus();
  assert.deepEqual(await calls(), enabling);
  await page.clock.runFor(1100);
  await button(page, 'Stop Android reminders').waitFor();
  const active = await calls();
  await focus();
  assert.deepEqual(await calls(), active);
});

test('Android waits for native validation and echoes only an observed callback challenge', async t => {
  const page = await open(t, 'android');
  await button(page, 'Enable Android reminders').click();
  await page.getByText(/checking Android reminder access/i).waitFor();
  assert.equal(await button(page, 'Stop Android reminders').count(), 0);
  await page.evaluate(() => {
    globalThis.android.subscription({ scheduleVersion: 2, rows: [] });
    globalThis.android.result = ['enabled', 'after-alarm'];
  });
  await page.clock.runFor(1100);
  await button(page, 'Stop Android reminders').waitFor();
  await page.clock.runFor(1100);
  const calls = await page.evaluate(() => globalThis.android.calls);
  assert.deepEqual(calls.filter(c => c.action === 'confirm').map(c => c.challenge ?? null), [null, 'after-alarm']);
  assert.deepEqual(JSON.parse(calls.find(c => c.action === 'changed').observation), { scheduleVersion: 2, rows: [] });
  await page.evaluate(() => { globalThis.android.result = ['pairing']; });
  await page.clock.runFor(1100);
  await page.getByRole('status').filter({ hasText: /owner.*pair/i }).waitFor();
  assert.equal(await button(page, 'Stop Android reminders').count(), 0);
});

test('Android reports a lost connection separately from withdrawn pairing', async t => {
  const page = await open(t, 'android');
  await button(page, 'Enable Android reminders').click();
  await page.getByText(/checking Android reminder access/i).waitFor();
  await page.evaluate(() => globalThis.android.disconnect());
  await page.clock.runFor(1100);
  await page.getByRole('status').filter({ hasText: /reconnect/i }).waitFor();
  assert.equal(await page.getByText(/owner.*pair/i).count(), 0);
});

test('Android asks for notification permission before reporting an enabled session', async t => {
  const page = await open(t, 'android');
  await page.evaluate(() => { globalThis.android.result = ['permission']; });
  await button(page, 'Enable Android reminders').click();
  await page.getByRole('status').filter({ hasText: /allow Android reminder notifications/i }).waitFor();
  assert.equal(await button(page, 'Stop Android reminders').count(), 0);
  assert.equal(await page.evaluate(() => globalThis.android.subscription), null);
});

test('push registration requests permission on click, retries worker receipts, and revokes only this device at sign-out', async t => {
  const page = await open(t, 'push-retry');
  await button(page, 'Delivery settings').click();
  const enroll = button(page, 'Enable on this browser');
  await enroll.waitFor();
  await button(page, 'Delivery history').click();
  await page.getByText('Accepted by push provider', { exact: true }).waitFor();
  await page.getByText('Android reported a posted notification', { exact: true }).waitFor();
  assert.equal(await page.getByText('Browser reported display', { exact: true }).count(), 0);
  assert.deepEqual(await pushEvents(page), []);
  await enroll.click();
  try { await page.getByText('This browser is enrolled.', { exact: true }).waitFor(); }
  catch (error) {
    t.diagnostic(await page.locator('body').innerText());
    t.diagnostic(JSON.stringify({ writes: await writes(page), push: await pushEvents(page) }));
    throw error;
  }
  assert.deepEqual(await pushEvents(page), ['prompt', ['subscribe', true, [4]], ['configure', { workspacePublicId: 'personal', subscriptionPublicId: 'sub-1' }]]);
  await page.evaluate(() => { globalThis.fixture.injectReceipt(); globalThis.dispatchEvent(new Event('focus')); });
  await page.waitForFunction(() => globalThis.fixture.writes.some(([name]) => name === 'delivery:acknowledge'));
  assert.ok(!(await pushEvents(page)).some(event => event[0] === 'clear'));
  await page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
  await page.waitForFunction(() => globalThis.fixture.push.some(event => event[0] === 'clear'));
  await page.getByText('Browser reported display', { exact: true }).waitFor();
  const [[register, enrolled], [acknowledge, receipt], [, retry]] = await writes(page);
  assert.equal(register, 'delivery:register');
  assert.equal(enrolled.expectedRevision, 0);
  assert.equal(acknowledge, 'delivery:acknowledge');
  assert.deepEqual(receipt, { workspaceId: 'ws-1', deviceId: enrolled.deviceId, attemptPublicId: 'attempt-1' });
  assert.deepEqual(retry, receipt);
  await page.evaluate(() => globalThis.fixture.signOut());
  const [revoke, revoked] = (await writes(page)).at(-1);
  assert.equal(revoke, 'delivery:revoke');
  assert.equal(revoked.deviceId, enrolled.deviceId);
  assert.equal(revoked.expectedRevision, 1);
  assert.deepEqual((await pushEvents(page)).slice(-2), ['reset', 'unsubscribe']);
});

test('records denied browser permission without creating a subscription', async t => {
  const page = await open(t, 'push-denied');
  await button(page, 'Delivery settings').click();
  await button(page, 'Enable on this browser').click();
  await page.getByText('Browser permission was not granted.', { exact: true }).waitFor();
  const [[name, args]] = await writes(page);
  assert.equal(name, 'delivery:setPermission');
  assert.equal(args.permission, 'denied');
  assert.equal(args.expectedRevision, 0);
  assert.deepEqual(await pushEvents(page), ['prompt']);
});

test('workspace startup records the device for expiry cleanup without opening Reminders', async t => {
  const page = await open(t, 'push-cold');
  assert.equal(await button(page, 'Delivery settings').count(), 0);
  await page.evaluate(() => globalThis.fixture.resumeWorkspace());
  assert.equal(await page.evaluate(() => globalThis.fixture.signOut(false)), true);
  assert.deepEqual((await pushEvents(page)).slice(-2), ['reset', 'unsubscribe']);
  assert.deepEqual(await writes(page), []);
});

test('sign-out preserves a worker binding for a different account in the same workspace', async t => {
  const page = await open(t, 'push-mismatch');
  await page.evaluate(() => globalThis.fixture.resumeWorkspace());
  assert.equal(await page.evaluate(() => globalThis.fixture.signOut()), true);
  assert.deepEqual(await pushEvents(page), [['configure', { workspacePublicId: 'personal', subscriptionPublicId: 'other-account' }]]);
  assert.equal((await writes(page)).at(-1)?.[0], 'delivery:revoke');
});

test('a failed worker reset is reported while browser unsubscribe and signed-in revocation still run', async t => {
  const page = await open(t, 'push-cleanup-error');
  await page.evaluate(() => globalThis.fixture.resumeWorkspace());
  assert.equal(await page.evaluate(() => globalThis.fixture.signOut()), false);
  assert.deepEqual((await pushEvents(page)).slice(-2), ['reset', 'unsubscribe']);
  assert.equal((await writes(page)).at(-1)?.[0], 'delivery:revoke');
});

test('sign-out cleanup times out a hung status query and fences its late result', async t => {
  const page = await open(t, 'push-hung');
  await page.evaluate(() => {
    void globalThis.fixture.signOut().then(result => { globalThis.fixture.cleanupResult = result; });
  });
  await page.waitForFunction(() => globalThis.fixture.statusWaiting());
  await page.clock.fastForward(10_000);
  await page.waitForFunction(() => globalThis.fixture.cleanupResult === false, undefined, { timeout: 4500 });
  await page.evaluate(() => globalThis.fixture.renewWorkerBinding());
  await page.evaluate(async () => {
    globalThis.fixture.releaseLateStatus();
    await new Promise(resolve => globalThis.setTimeout(resolve, 0));
  });
  assert.equal((await pushEvents(page)).length, 2);
  assert.deepEqual(await writes(page), []);
});

async function enrollBrowser(page) {
  await button(page, 'Delivery settings').click();
  await button(page, 'Enable on this browser').click();
  await page.getByText('This browser is enrolled.', { exact: true }).waitFor();
}

async function reloadOutsideReminders(page) {
  await page.evaluate(() => globalThis.fixture.nextLoadStartsOutsideReminders());
  await page.reload();
  assert.equal(await button(page, 'Delivery settings').count(), 0);
  assert.equal(await page.evaluate(() => globalThis.fixture.workerSubscription()), true);
}

test('expiry after a fresh enrollment and reload cleans up despite a failed status read', async t => {
  const page = await open(t, 'push-reload-failed');
  await enrollBrowser(page);
  await reloadOutsideReminders(page);
  await page.evaluate(() => globalThis.fixture.resumeWorkspace());
  assert.equal(await page.evaluate(() => globalThis.fixture.signOut(false)), true);
  assert.deepEqual(await pushEvents(page), ['reset', 'unsubscribe']);
  assert.deepEqual(await writes(page), []);
});

test('an existing enrollment migrates through a signed-in status read and survives reload for cleanup', async t => {
  const page = await open(t, 'push-reload-legacy');
  assert.equal(await button(page, 'Delivery settings').count(), 0);
  await page.evaluate(() => globalThis.fixture.resumeWorkspace());
  await reloadOutsideReminders(page);
  await page.evaluate(() => globalThis.fixture.resumeWorkspace());
  assert.equal(await page.evaluate(() => globalThis.fixture.signOut(false)), true);
  assert.deepEqual(await pushEvents(page), ['reset', 'unsubscribe']);
});

test('a reloaded account can expire before status returns and another tab can enroll without late cleanup touching it', async t => {
  const page = await open(t, 'push-reload-delayed');
  await enrollBrowser(page);
  await reloadOutsideReminders(page);
  await page.evaluate(() => { void globalThis.fixture.resumeWorkspace(); });
  await page.waitForFunction(() => globalThis.fixture.statusWaiting());
  assert.equal(await page.evaluate(() => globalThis.fixture.signOut(false)), true);
  assert.deepEqual(await pushEvents(page), ['reset', 'unsubscribe']);

  const other = await page.context().newPage();
  other.setDefaultTimeout(3000);
  await other.goto(`${origin}${root}?mode=push-reload-delayed&account=b`);
  await enrollBrowser(other);
  await page.evaluate(async () => {
    globalThis.fixture.releaseLateStatus();
    await new Promise(resolve => globalThis.setTimeout(resolve, 0));
  });
  assert.equal(await page.evaluate(() => globalThis.fixture.signOut(false)), true);
  assert.deepEqual(await pushEvents(page), ['reset', 'unsubscribe']);
  assert.deepEqual(await writes(page), []);
  assert.equal(await other.evaluate(() => globalThis.fixture.workerSubscription()), true);

  await reloadOutsideReminders(other);
  assert.equal(await other.evaluate(() => globalThis.fixture.signOut(false)), true);
  assert.deepEqual(await pushEvents(other), ['reset', 'unsubscribe']);
});
