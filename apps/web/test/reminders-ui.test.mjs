import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const origin = 'https://reminders.test';
const root = '/klaxon/';
let browser;
let assets;

before(async () => {
  const scratch = await mkdtemp(join(fileURLToPath(new URL('..', import.meta.url)), '.verification-reminders-'));
  try {
    await Promise.all([
      writeFile(join(scratch, 'index.html'), '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="manifest" data-klaxon-pwa href="manifest.webmanifest"><title>Reminders fixture</title></head><body><div id="app"></div><script type="module" src="./main.js"></script></body></html>'),
      writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
        import Fixture from './Fixture.svelte';
        mount(Fixture, { target: document.querySelector('#app') });`),
      writeFile(join(scratch, 'Fixture.svelte'), `<script>
        import { getFunctionName } from 'convex/server';
        import { ConvexError } from 'convex/values';
        import RemindersView from '../src/reminders/RemindersView.svelte';
        import AndroidReminders from '../src/reminders/AndroidReminders.svelte';
        import { clearReminderPushDevice, reconcileReminderPushBinding } from '../src/reminders/push-device';
        import { configurePushDevice } from '../src/pwa/push-client';
        const params = new URLSearchParams(location.search);
        const mode = params.get('mode');
        let requested = $state(mode === 'linked' ? 'rem-1' : mode === 'missing-link' ? 'missing' : undefined);
        let connected = $state(true);
        let connectionCount = $state(1);
        let held = false;
        const cache = new Map();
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
        const occurrence = { publicId: 'occ-1', reminderPublicId: 'rem-1', reminderTitle: 'Check pressure',
          reminderRevision: 4, dueAt: at, triggerAt: at, timezone: 'America/Chicago', state: 'pending', deliveryState: 'not_requested' };
        let reminder = { publicId: 'rem-1', title: 'Check pressure', revision: 4, priority: 'normal', taskPublicId: 'pump',
          dueAt: at, timezone: 'America/Chicago', state: 'pending', dormant: true, overdue: true, occurrence };
        if (mode === 'fired-one-shot') {
          reminder.state = 'fired';
          occurrence.state = 'fired';
        }
        if (mode === 'local-monthly') {
          reminder.recurrence = { kind: 'monthly', day: 31 };
          reminder.recurrenceBasis = 'local_timezone';
        }
        const seedWorker = ['push-cold', 'push-mismatch', 'push-cleanup-error', 'push-hung'].includes(mode) || legacyFixture && !resumed;
        const registered = seedWorker || resumed && (legacyFixture || newReloadFixture);
        let grant = { available: mode?.startsWith('push'), enabled: mode?.startsWith('push'), grantRevision: 3,
          publicKey: 'BA', device: registered ? { publicId: subscriptionPublicId, revision: 1, active: true, permission: 'granted' } : null };
        let attempt = { publicId: 'attempt-1', deviceId: 'fixture-device', channel: 'web_push', occurrencePublicId: 'occ-1',
          status: 'accepted_by_provider', createdAt: at, acceptedAt: at };
        const reads = [], writes = [], opened = [], push = [], subscriptions = [];
        let expired = 0;
        let dirty = $state(false);
        let workspaceId = $state('ws-1');
        let disabled = $state(false);
        let showReminders = $state(!registered);
        let permission = registered ? 'granted' : 'default';
        const simulatedSubscription = { toJSON: () => ({ endpoint: 'https://push.fixture/device', keys: { p256dh: 'public', auth: 'test' } }),
          async unsubscribe() { push.push('unsubscribe'); localStorage.removeItem(subscriptionKey); return true; } };
        if (seedWorker) localStorage.setItem(subscriptionKey, 'true');
        const receipt = { reminderPublicId: 'rem-1', occurrencePublicId: 'occ-1', reminderRevision: 4,
          attemptPublicId: 'attempt-1', receivedAt: at };
        const results = (name, args) => {
          if (name === 'planning:getPreferences') return mode === 'retry'
            ? { revision: 2, timezone: 'America/Chicago' } : { revision: 0, timezone: 'UTC' };
          if (args.workspaceId !== 'ws-1') return name === 'reminders:due' ? { items: [], partial: false } : { page: [], isDone: true };
          if (name === 'reminders:list') return { page: reminder ? [reminder] : [], isDone: true };
          if (name === 'reminders:due') return { items: reminder ? [reminder] : [], partial: false };
          if (name === 'reminders:get') return args.publicId === reminder?.publicId ? reminder : null;
          if (name === 'reminders:history' && mode === 'history-clock') {
            const past = Date.parse('2026-03-08T14:59:00Z');
            const rows = [
              ['Pending work', 'pending', past], ['Snoozed work', 'snoozed', past], ['Fired work', 'fired', past],
              ['Cancelled work', 'cancelled', past], ['Dismissed work', 'dismissed', past], ['Completed work', 'completed', past],
              ['Rolled-over work', 'fired', past], ['Awaiting snooze', 'snoozed', Date.parse('2026-03-08T15:01:20Z')],
              ['Awaiting fire', 'pending', Date.parse('2026-03-08T15:01:59Z')],
            ];
            return { page: rows.map(([title, state, triggerAt], index) => ({ ...occurrence, reminderTitle: title,
              publicId: 'history-' + index, state, triggerAt, rolledOverAt: title === 'Rolled-over work' ? past : undefined })), isDone: true };
          }
          if (name === 'reminders:history') return { page: [occurrence], isDone: true };
          if (name === 'delivery:history') return { page: [attempt, { publicId: 'android-attempt', channel: 'native',
            status: 'acknowledged', createdAt: at, acknowledgedAt: at, androidPostedAt: at }], isDone: true };
          if (name === 'delivery:status') return grant;
          if (name === 'tasks:get') return { title: 'Inspect pump', publicId: 'pump', status: 'ready' };
          if (name === 'organization:search') return { tasks: [{ title: 'Inspect pump', publicId: 'pump', status: 'ready' }] };
          throw new Error('Unexpected query ' + name);
        };
        const publish = () => subscriptions.slice().forEach(({ name, args, receive }) => receive(results(name, args)));
        let settle;
        let lateStatus;
        const client = {
          connectionState: () => ({ isWebSocketConnected: connected, connectionCount }),
          onUpdate(reference, args, receive, fail) {
            const name = getFunctionName(reference);
            const key = JSON.stringify([name, args]);
            const entry = { name, args, receive: value => { cache.set(key, value); receive(value); }, fail };
            reads.push([name, args]);
            subscriptions.push(entry);
            const previous = cache.get(key);
            if (held) {
              if (previous) queueMicrotask(() => receive(previous));
            } else entry.receive(results(name, args));
            const stop = () => subscriptions.splice(subscriptions.indexOf(entry), 1);
            stop.getCurrentValue = () => previous;
            return stop;
          },
          async query(reference, args) {
            const name = getFunctionName(reference);
            reads.push([name, args]);
            if (mode === 'timezone-retry' && name === 'planning:getPreferences' &&
                reads.filter(([method]) => method === name).length === 1) {
              throw new Error('Fixture preferences unavailable');
            }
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
            if (mode === 'workspace') return new Promise((_, reject) => settle = reject);
            if (mode === 'retry' && writes.length === 1) throw new Error('Lost commit response');
            if ((mode === 'conflict' || mode === 'time-conflict') && writes.length === 1) {
              reminder = { ...reminder, revision: 5, description: 'Updated on another device' };
              if (mode === 'time-conflict') reminder.dueAt = at + 1250;
              publish();
              throw new ConvexError({ code: 'REVISION_CONFLICT', currentRevision: 5 });
            }
            if (name === 'reminders:remove') reminder = null;
            if (mode === 'committed-removal' && writes.length === 1) {
              publish();
              throw new Error('Lost commit response');
            }
            if (name === 'reminders:activate') reminder = { ...reminder, revision: 5, dormant: false };
            if (name === 'delivery:register') grant = { ...grant, device: { publicId: subscriptionPublicId, revision: 1, active: true, permission } };
            if (name === 'delivery:revoke') grant = { ...grant, device: { ...grant.device, revision: 2, active: false } };
            if (name === 'delivery:acknowledge') {
              if (mode === 'push-retry' && writes.filter(([method]) => method === name).length === 1) throw Error('Unavailable');
              attempt = { ...attempt, status: 'acknowledged', acknowledgedAt: at };
              publish();
              return { acknowledgedAt: at };
            }
            publish();
            return { targetPublicId: name === 'delivery:register' ? subscriptionPublicId : 'rem-1', revision: 1 };
          },
        };
        let viewClient = $state.raw(client);
        let lateDue;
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
        let denied = 0;
        globalThis.fixture = { reads, writes, opened, push, expired: () => expired, denied: () => denied,
          disconnect() { held = true; connected = false; },
          reconnect(reopened = true) { if (reopened) connectionCount++; connected = true; },
          reply(name) { subscriptions.filter(sub => sub.name === name).forEach(sub => sub.receive(structuredClone(results(name, sub.args)))); },
          reject(name, code) { subscriptions.find(sub => sub.name === name).fail(new ConvexError(code)); },
          revise() { reminder = { ...reminder, revision: reminder.revision + 1, title: 'Revised pressure check' }; },
          remove() { reminder = null; },
          rememberDue() { lateDue = subscriptions.find(sub => sub.name === 'reminders:due'); },
          replaceClient() { viewClient = { ...client }; },
          lateDenial() { lateDue.fail(new ConvexError('UNAUTHENTICATED')); },
          scope: () => workspaceId, switchWorkspace: () => workspaceId = 'ws-2', disable: () => disabled = true,
          rejectOldWrite: () => settle(new ConvexError('UNAUTHENTICATED')),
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
      <output aria-label="Draft state">{dirty ? 'Dirty' : 'Clean'}</output>
      {#if mode === 'android'}
        <AndroidReminders session={androidSession} workspace="workspace" current={() => true} />
      {:else if showReminders}
        {#key requested}
        <RemindersView client={viewClient} {userId} {workspaceId} workspacePublicId={workspaceId === 'ws-1' ? 'personal' : 'other'} {disabled}
          initialReminderPublicId={requested} onCloseLinkedReminder={() => requested = undefined}
          {connected} {connectionCount} onWorkspaceUnavailable={() => denied++}
          onOpenTask={id => opened.push(id)} onDirtyChange={value => dirty = value} onUnauthenticated={() => expired++} />
        {/key}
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
  if (['push-hung', 'android', 'due-clock', 'history-clock'].includes(mode)) await page.clock.install({ time: now });
  else await page.clock.setFixedTime(now);
  if (mode === 'android') await page.clock.pauseAt(new Date(now.getTime() + 60_000));
  await page.goto(`${origin}${root}?mode=${mode}`);
  return page;
}

const button = (page, name) => page.getByRole('button', { name, exact: true });
const writes = page => page.evaluate(() => globalThis.fixture.writes);
const pushEvents = page => page.evaluate(() => globalThis.fixture.push);

test('a linked reminder opens its authorized detail and closes back to the list', async t => {
  const page = await open(t, 'linked');
  const detail = page.getByRole('region', { name: 'Reminder details' });
  await detail.getByRole('heading', { name: 'Check pressure' }).waitFor();
  assert.ok(await button(detail, 'Edit reminder').isEnabled());
  const reads = await page.evaluate(() => globalThis.fixture.reads.filter(([name]) => name.startsWith('reminders:')));
  assert.deepEqual(reads, [['reminders:get', { workspaceId: 'ws-1', publicId: 'rem-1' }]]);
  await page.evaluate(() => globalThis.fixture.disconnect());
  await page.waitForFunction(() => globalThis.document.querySelector('.reminder-detail button')?.disabled);
  await page.evaluate(() => { globalThis.fixture.revise(); globalThis.fixture.reconnect(); });
  assert.ok(await button(detail, 'Edit reminder').isDisabled());
  await page.evaluate(() => globalThis.fixture.reply('reminders:get'));
  await detail.getByRole('heading', { name: 'Revised pressure check' }).waitFor();
  assert.ok(await button(detail, 'Edit reminder').isEnabled());
  assert.deepEqual(await writes(page), []);
  await button(detail, 'Close reminder').click();
  await page.waitForFunction(() => globalThis.fixture.reads.some(([name]) => name === 'reminders:list'));
  await page.evaluate(() => globalThis.fixture.reply('reminders:list'));
  await button(page, 'Revised pressure check').waitFor();
  assert.equal(await detail.count(), 0);
});

test('a missing linked reminder can be closed without changing another reminder', async t => {
  const page = await open(t, 'missing-link');
  const detail = page.getByRole('region', { name: 'Reminder details' });
  await detail.getByText('This reminder is no longer available.').waitFor();
  assert.deepEqual(await detail.getByRole('button').allTextContents(), ['Close reminder']);
  assert.deepEqual(await writes(page), []);
  await button(detail, 'Close reminder').click();
  await button(page, 'Check pressure').waitFor();
});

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

test('creates a task-linked recurrence in the chosen zone and retries an identical write', async t => {
  const page = await open(t, 'retry');
  await button(page, 'New reminder').click();
  const form = page.getByRole('form', { name: 'New reminder' });
  await form.getByLabel('Title').fill('Weekly inspection');
  assert.equal(await form.getByLabel('Time zone').inputValue(), 'America/Chicago');
  await form.getByLabel('Due date and time').fill('2026-03-08T02:30');
  await form.getByLabel('Repeat').selectOption('weekly');
  await form.getByLabel('Monday').check();
  await form.getByLabel('Find a task').fill('pump');
  await button(form, 'Inspect pump').click();
  await button(form, 'Save reminder').click();
  await page.getByRole('alert').filter({ hasText: /local time/i }).waitFor();
  assert.deepEqual(await writes(page), []);
  await form.getByLabel('Due date and time').fill('2026-03-08T10:30');
  await button(form, 'Save reminder').click();
  await button(page, 'Retry reminder change').click();
  await page.getByText('Reminder created.', { exact: true }).waitFor();
  const [first, retry] = await writes(page);
  assert.deepEqual(retry, first);
  assert.equal(first[0], 'reminders:create');
  assert.deepEqual(first[1].reminder, { title: 'Weekly inspection', dueAt: Date.parse('2026-03-08T15:30:00Z'),
    timezone: 'America/Chicago', taskPublicId: 'pump', recurrence: { kind: 'weekly', weekdays: [0] } });
  assert.equal(await page.getByLabel('Draft state').textContent(), 'Clean');
});

test('retries unavailable preferences and allows overriding the device time zone', async t => {
  const page = await open(t, 'timezone-retry');
  await button(page, 'New reminder').click();
  await page.getByText('Could not load the planning time zone. Choose New reminder to retry.').waitFor();
  assert.deepEqual(await writes(page), []);
  await button(page, 'New reminder').click();
  const form = page.getByRole('form', { name: 'New reminder' });
  assert.equal(await form.getByLabel('Time zone').inputValue(), 'America/Los_Angeles');
  await form.getByLabel('Title').fill('Evening review');
  await form.getByLabel('Time zone').fill('UTC');
  await form.getByLabel('Due date and time').fill('2027-01-15T09:00');
  await button(form, 'Save reminder').click();
  await page.getByText('Reminder created.', { exact: true }).waitFor();
  const [[name, args]] = await writes(page);
  assert.equal(name, 'reminders:create');
  assert.equal(args.reminder.timezone, 'UTC');
  assert.equal(args.reminder.dueAt, Date.parse('2027-01-15T09:00:00Z'));
});

test('a local day-31 reminder describes the shorter-month fallback', async t => {
  const page = await open(t, 'local-monthly');
  await button(page, 'Check pressure').click();
  await page.getByText('Monthly on day 31, or the last day of a shorter month', { exact: true }).waitFor();
  await button(page, 'Edit reminder').click();
  const form = page.getByRole('form', { name: 'Edit reminder' });
  assert.equal(await form.getByLabel('Day of month').inputValue(), '31');
  assert.equal(await form.getByText(/v1 schedule/).count(), 0);
});

test('a dormant one-time reminder that already fired offers closure', async t => {
  const page = await open(t, 'fired-one-shot');
  await button(page, 'Check pressure').click();
  await button(page, 'Dismiss occurrence').waitFor();
  assert.equal(await button(page, 'Activate reminder').count(), 0);
  assert.ok(await button(page, 'Complete reminder').isEnabled());
  assert.ok(await button(page, 'Snooze reminder').isEnabled());
  assert.ok(await page.getByText('Fired · Dormant', { exact: true }).isVisible());
  assert.deepEqual(await writes(page), []);
});

test('distinguishes overdue dormant items and confirms a revision-scoped removal', async t => {
  const page = await open(t);
  await button(page, 'Due').click();
  await page.getByText('Dormant', { exact: true }).waitFor();
  await page.getByText('Overdue', { exact: true }).waitFor();
  await button(page, 'Open linked task').click();
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.opened), ['pump']);
  await button(page, 'Check pressure').click();
  await button(page, 'Remove reminder').click();
  assert.deepEqual(await writes(page), []);
  await button(page, 'Confirm removal').click();
  await page.getByText('Reminder removed.', { exact: true }).waitFor();
  const [[name, args]] = await writes(page);
  assert.equal(name, 'reminders:remove');
  assert.equal(args.publicId, 'rem-1');
  assert.equal(args.expectedRevision, 4);
});

for (const [label, path] of [['All reminders', 'list'], ['Occurrence history', 'history']]) {
  test(label + ' waits for its current page and selected reminder before confirming a snooze', async t => {
    const page = await open(t);
    if (path === 'history') await button(page, label).click();
    await button(page, 'Check pressure').click();
    await button(page, 'Snooze reminder').click();
    const confirm = button(page, 'Confirm snooze');
    const stamp = page.getByRole('status').filter({ hasText: /last confirmed/i }).locator('time');
    await page.evaluate(() => globalThis.fixture.disconnect());
    assert.ok(await confirm.isDisabled());
    assert.ok(await button(page, 'Check pressure').isVisible());
    const original = await stamp.getAttribute('datetime');
    assert.ok(Number.isFinite(Date.parse(original)));
    await page.evaluate(() => globalThis.fixture.reconnect(false));
    await page.evaluate(() => globalThis.fixture.reply('reminders:get'));
    assert.ok(await confirm.isDisabled());
    assert.equal(await stamp.getAttribute('datetime'), original);
    await page.evaluate(path => globalThis.fixture.reply('reminders:' + path), path);
    assert.ok(await confirm.isEnabled());
    await page.evaluate(() => globalThis.fixture.disconnect());
    await page.evaluate(() => { globalThis.fixture.revise(); globalThis.fixture.reconnect(); });
    await page.evaluate(path => globalThis.fixture.reply('reminders:' + path), path);
    assert.ok(await confirm.isDisabled());
    await page.evaluate(() => globalThis.fixture.reply('reminders:get'));
    assert.ok(await confirm.isDisabled());
    assert.deepEqual(await writes(page), []);
    assert.ok(await page.getByText('This reminder changed. Cancel to review the current reminder.').isVisible());
    await button(page, 'Cancel').click();
    await button(page, 'Snooze reminder').click();
    await confirm.click();
    assert.equal((await writes(page))[0][1].expectedRevision, 5);
    await page.evaluate(() => globalThis.fixture.disconnect());
    await page.evaluate(() => globalThis.fixture.reconnect());
    await page.evaluate(path => globalThis.fixture.reject('reminders:' + path, 'WORKSPACE_UNAVAILABLE'), path);
    await page.getByText('Reminders are no longer available.').waitFor();
    assert.equal(await stamp.count(), 0);
    assert.equal(await page.getByText('Revised pressure check', { exact: true }).count(), 0);
  });
}

test('a newer revision on All reminders preserves the editor until the owner reviews it', async t => {
  const page = await open(t);
  await button(page, 'Check pressure').click();
  await button(page, 'Edit reminder').click();
  const form = page.getByRole('form', { name: 'Edit reminder' });
  await form.getByLabel('Description').fill('Keep this field');
  await page.evaluate(() => globalThis.fixture.disconnect());
  await page.evaluate(() => { globalThis.fixture.revise(); globalThis.fixture.reconnect(); });
  await page.evaluate(() => globalThis.fixture.reply('reminders:get'));
  assert.ok(await button(form, 'Save reminder').isDisabled());
  assert.ok(await button(page, 'Review latest reminder').isDisabled());
  await page.evaluate(() => globalThis.fixture.reply('reminders:list'));
  assert.ok(await button(form, 'Save reminder').isDisabled());
  await button(page, 'Review latest reminder').click();
  assert.equal(await form.getByLabel('Title').inputValue(), 'Revised pressure check');
  assert.equal(await form.getByLabel('Description').inputValue(), 'Keep this field');
  await button(form, 'Save reminder').click();
  const [[name, args]] = await writes(page);
  assert.equal(name, 'reminders:update');
  assert.equal(args.expectedRevision, 5);
  assert.deepEqual(args.patch, { description: 'Keep this field' });
});

test('an unchanged history page can authorize a new reminder without a selected detail', async t => {
  const page = await open(t);
  await button(page, 'Occurrence history').click();
  await button(page, 'New reminder').click();
  const form = page.getByRole('form', { name: 'New reminder' });
  await form.getByLabel('Title').fill('Follow up');
  await page.evaluate(() => globalThis.fixture.disconnect());
  await page.evaluate(() => globalThis.fixture.reconnect());
  assert.ok(await button(form, 'Save reminder').isDisabled());
  await page.evaluate(() => globalThis.fixture.reply('reminders:history'));
  await button(form, 'Save reminder').click();
  assert.equal((await writes(page))[0][0], 'reminders:create');
});

test('history marks outstanding overdue occurrences at their effective trigger without rereading the page', async t => {
  const page = await open(t, 'history-clock');
  await page.clock.pauseAt(new Date('2026-03-08T15:01:00Z'));
  await button(page, 'Occurrence history').click();
  const overdue = title => page.getByRole('listitem').filter({ has: button(page, title) }).getByText('Overdue', { exact: true });
  const readCount = () => page.evaluate(() => globalThis.fixture.reads.filter(([name]) => name === 'reminders:history').length);
  await button(page, 'Pending work').waitFor();
  const initialCount = await readCount();
  assert.equal(initialCount, 1);
  for (const title of ['Pending work', 'Snoozed work', 'Fired work']) assert.ok(await overdue(title).isVisible(), title);
  for (const title of ['Cancelled work', 'Dismissed work', 'Completed work', 'Rolled-over work', 'Awaiting snooze', 'Awaiting fire']) {
    assert.equal(await overdue(title).count(), 0, title);
  }
  await page.clock.runFor(20_000);
  await page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
  assert.equal(await overdue('Awaiting snooze').count(), 0);
  await page.clock.runFor(1);
  await page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
  assert.ok(await overdue('Awaiting snooze').isVisible());
  assert.equal(await overdue('Awaiting fire').count(), 0);
  await page.clock.runFor(39_999);
  assert.ok(await overdue('Awaiting fire').isVisible());
  assert.equal(await readCount(), initialCount);
});

test('warm Due keeps its last confirmation through offline clocks, focus, and a delayed reconnect', async t => {
  const page = await open(t, 'due-clock');
  await page.clock.pauseAt(new Date('2026-03-08T15:01:00Z'));
  await button(page, 'Due').click();
  const row = button(page, 'Check pressure');
  await row.waitFor();
  const dueReads = () => page.evaluate(() => globalThis.fixture.reads.filter(([name]) => name === 'reminders:due'));
  const warmReads = await dueReads();
  await page.evaluate(() => globalThis.fixture.disconnect());
  await page.clock.fastForward(180_000);
  await page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
  assert.equal(await row.isVisible(), true);
  assert.equal(await row.isDisabled(), true);
  assert.equal(await button(page, 'Open linked task').isDisabled(), true);
  const stamp = page.getByRole('status').filter({ hasText: /last confirmed/i }).locator('time');
  assert.equal(await stamp.getAttribute('datetime'), '2026-03-08T15:01:00.000Z');
  assert.deepEqual(await dueReads(), warmReads);
  await page.evaluate(() => { globalThis.fixture.revise(); globalThis.fixture.reconnect(); });
  assert.equal(await stamp.getAttribute('datetime'), '2026-03-08T15:01:00.000Z');
  assert.equal((await dueReads()).at(-1)[1].asOf, Date.parse('2026-03-08T15:04:00Z'));
  assert.equal(await row.isDisabled(), true);
  await page.evaluate(() => globalThis.fixture.reply('reminders:due'));
  assert.equal(await button(page, 'Revised pressure check').isEnabled(), true);
  assert.equal(await row.count(), 0);
  assert.equal(await stamp.count(), 0);
});

for (const [first, second] of [['due', 'get'], ['get', 'due']]) {
  test(`Due confirmation waits for both server replies with ${first} first and ignores cached detail replay`, async t => {
    const page = await open(t);
    await button(page, 'Due').click();
    await button(page, 'Check pressure').click();
    await button(page, 'Dismiss occurrence').click();
    const confirm = button(page, 'Confirm dismissal');
    await page.evaluate(() => globalThis.fixture.disconnect());
    assert.equal(await confirm.isVisible() && await confirm.isEnabled(), false);
    await page.evaluate(() => globalThis.fixture.reconnect());
    await page.evaluate(name => globalThis.fixture.reply('reminders:' + name), first);
    assert.equal(await confirm.isVisible() && await confirm.isEnabled(), false);
    assert.deepEqual(await writes(page), []);
    await page.evaluate(name => globalThis.fixture.reply('reminders:' + name), second);
    await confirm.click();
    assert.equal((await writes(page))[0][0], 'reminders:dismiss');
  });
}

test('Due actions cannot start from a detail that is still cached, or from a reminder that left Due', async t => {
  const page = await open(t);
  await button(page, 'Due').click();
  await button(page, 'Check pressure').click();
  const dismiss = button(page, 'Dismiss occurrence');
  assert.equal(await dismiss.isEnabled(), true);
  await page.evaluate(() => globalThis.fixture.disconnect());
  await page.evaluate(() => globalThis.fixture.reconnect());
  await page.evaluate(() => globalThis.fixture.reply('reminders:due'));
  assert.equal(await dismiss.isVisible() && await dismiss.isEnabled(), false);
  await page.evaluate(() => { globalThis.fixture.remove(); globalThis.fixture.reply('reminders:due'); });
  await page.getByText('No reminders due.').waitFor();
  await page.evaluate(() => globalThis.fixture.reply('reminders:get'));
  assert.equal(await dismiss.isVisible() && await dismiss.isEnabled(), false);
  assert.equal(await page.evaluate(() => globalThis.fixture.denied()), 0);
  assert.deepEqual(await writes(page), []);
});

test('Due waits for confirmation when a network change keeps the same socket count and cutoff', async t => {
  const page = await open(t);
  await button(page, 'Due').click();
  const row = button(page, 'Check pressure');
  assert.equal(await row.isEnabled(), true);
  await page.evaluate(() => globalThis.fixture.disconnect());
  await page.evaluate(() => globalThis.fixture.reconnect(false));
  assert.equal(await row.isDisabled(), true);
  await page.evaluate(() => globalThis.fixture.reply('reminders:due'));
  assert.equal(await row.isEnabled(), true);
});

test('a revised reminder invalidates an open Due confirmation and lets an editor review its changes', async t => {
  const page = await open(t);
  await button(page, 'Due').click();
  await button(page, 'Check pressure').click();
  await button(page, 'Snooze reminder').click();
  await page.evaluate(() => globalThis.fixture.disconnect());
  await page.evaluate(() => { globalThis.fixture.reconnect(); globalThis.fixture.revise(); });
  await page.evaluate(() => { globalThis.fixture.reply('reminders:due'); globalThis.fixture.reply('reminders:get'); });
  assert.equal(await button(page, 'Confirm snooze').isDisabled(), true);
  await button(page, 'Cancel').click();
  await button(page, 'Edit reminder').click();
  const form = page.getByRole('form', { name: 'Edit reminder' });
  await form.getByLabel('Description').fill('Keep this draft');
  await page.evaluate(() => { globalThis.fixture.revise(); globalThis.fixture.reply('reminders:due'); globalThis.fixture.reply('reminders:get'); });
  assert.equal(await button(form, 'Save reminder').isDisabled(), true);
  await button(page, 'Review latest reminder').click();
  assert.equal(await form.getByLabel('Description').inputValue(), 'Keep this draft');
  await button(form, 'Save reminder').click();
  const [[name, args]] = await writes(page);
  assert.equal(name, 'reminders:update');
  assert.equal(args.expectedRevision, 6);
});

test('Due can retry the identical removal after a lost receipt and an empty confirmed list', async t => {
  const page = await open(t, 'committed-removal');
  await button(page, 'Due').click();
  await button(page, 'Check pressure').click();
  await button(page, 'Remove reminder').click();
  await button(page, 'Confirm removal').click();
  await page.getByText('No reminders due.').waitFor();
  await page.evaluate(() => globalThis.fixture.disconnect());
  await page.evaluate(() => globalThis.fixture.reconnect());
  const retry = button(page, 'Retry reminder change');
  assert.equal(await retry.isDisabled(), true);
  await page.evaluate(() => { globalThis.fixture.reply('reminders:due'); globalThis.fixture.reply('reminders:get'); });
  await retry.click();
  await page.getByText('Reminder removed.', { exact: true }).waitFor();
  const [first, replay] = await writes(page);
  assert.deepEqual(replay, first);
});

for (const [name, code, callback] of [['due', 'WORKSPACE_UNAVAILABLE', 'denied'], ['get', 'FORBIDDEN', 'denied'], ['due', 'UNAUTHENTICATED', 'expired']]) {
  test(`warm Due clears list and details after ${name} reports ${code}`, async t => {
    const page = await open(t);
    await button(page, 'Due').click();
    await button(page, 'Check pressure').click();
    await page.evaluate(() => globalThis.fixture.disconnect());
    await page.evaluate(() => globalThis.fixture.reconnect());
    await page.evaluate(([name, code]) => globalThis.fixture.reject('reminders:' + name, code), [name, code]);
    await page.evaluate(() => { globalThis.fixture.reply('reminders:due'); globalThis.fixture.reply('reminders:get'); });
    assert.equal(await page.getByText('Check pressure', { exact: true }).count(), 0);
    assert.equal(await page.getByText(/last confirmed/i).count(), 0);
    assert.equal(await page.evaluate(callback => globalThis.fixture[callback](), callback), 1);
  });
}

for (const change of ['replaceClient', 'switchWorkspace']) {
  test(`warm Due drops its snapshot and fences a late denial on ${change}`, async t => {
    const page = await open(t);
    await button(page, 'Due').click();
    await button(page, 'Check pressure').click();
    await page.evaluate(() => { globalThis.fixture.rememberDue(); globalThis.fixture.disconnect(); });
    await page.getByText(/last confirmed/i).waitFor();
    await page.evaluate(change => globalThis.fixture[change](), change);
    await button(page, 'Due').click();
    await page.evaluate(() => globalThis.fixture.lateDenial());
    assert.equal(await page.getByText('Check pressure', { exact: true }).count(), 0);
    assert.equal(await page.getByText(/last confirmed/i).count(), 0);
    assert.equal(await page.evaluate(() => globalThis.fixture.expired()), 0);
  });
}

test('an edit conflict requires review before sending a new operation at the latest revision', async t => {
  const page = await open(t, 'conflict');
  await button(page, 'Check pressure').click();
  await button(page, 'Edit reminder').click();
  const form = page.getByRole('form', { name: 'Edit reminder' });
  await form.getByLabel('Title').fill('Inspect system pressure');
  await button(form, 'Save reminder').click();
  await button(page, 'Review latest reminder').click();
  assert.equal(await form.getByLabel('Description').inputValue(), 'Updated on another device');
  await button(form, 'Save reminder').click();
  await page.getByText('Reminder updated.', { exact: true }).waitFor();
  const [first, second] = await writes(page);
  assert.notEqual(first[1].operationId, second[1].operationId);
  assert.equal(second[1].expectedRevision, 5);
  assert.deepEqual(second[1].patch, { title: 'Inspect system pressure' });
});

test('a rejected time edit shows subsecond differences before retrying at the saved revision', async t => {
  const page = await open(t, 'time-conflict');
  await button(page, 'Check pressure').click();
  await button(page, 'Edit reminder').click();
  const form = page.getByRole('form', { name: 'Edit reminder' });
  await form.getByLabel('Title').fill('Keep this title');
  await form.getByLabel('Due date and time').fill('2026-02-12T10:00:01.275');
  await button(form, 'Save reminder').click();
  const conflict = page.getByRole('group', { name: 'Review reminder time' });
  await conflict.waitFor();
  assert.match(await conflict.innerText(), /10:00:01\.275/);
  assert.match(await conflict.innerText(), /10:00:01\.250/);
  await button(conflict, 'Use saved time').click();
  assert.equal((await writes(page)).length, 1);
  await button(form, 'Save reminder').click();
  await page.getByText('Reminder updated.', { exact: true }).waitFor();
  const [first, second] = await writes(page);
  assert.equal(first[1].patch.dueAt, Date.parse('2026-02-12T16:00:01.275Z'));
  assert.equal(second[1].expectedRevision, 5);
  assert.deepEqual(second[1].patch, { title: 'Keep this title' });
});

test('a late auth failure from a previous workspace cannot expire the active workspace', async t => {
  const page = await open(t, 'workspace');
  await button(page, 'Check pressure').click();
  await button(page, 'Remove reminder').click();
  await button(page, 'Confirm removal').click();
  await page.evaluate(() => globalThis.fixture.switchWorkspace());
  await page.getByText('No reminders yet.', { exact: true }).waitFor();
  await page.evaluate(() => globalThis.fixture.rejectOldWrite());
  assert.equal(await page.evaluate(() => globalThis.fixture.expired()), 0);
  assert.equal(await page.getByLabel('Draft state').textContent(), 'Clean');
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
