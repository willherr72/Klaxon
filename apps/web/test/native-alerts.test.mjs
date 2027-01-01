// Reminder alerts in the native apps: what the planner tells the native side to ring, how answers given on an alert
// reach the server, the Settings section, and the desktop alert window's page. The native side is a stand-in here; the
// real windows, sounds and timers are checked on a Windows desktop (apps/native/smoke/windows-alerts.py).
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { linuxLocation } from './linux-location.mjs';
import { interceptDevelopment } from './development-transport.mjs';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const origin = 'https://native-alerts.test';
const appPath = '/klaxon/';
// Wednesday afternoon, Central time.
const wednesday = '2026-12-02T22:30:00Z';
const at = text => Date.parse(text);
const windowsEntry = 'http://tauri.localhost/';
const windowsOrigin = 'https://offline-proof-v2.convex.cloud';
let browser;
let assets;
let windowsBundle, linuxBundle;

before(async () => {
  const scratch = await mkdtemp(join(webRoot, '.verification-native-alerts-'));
  try {
    await Promise.all([
      writeFile(join(scratch, 'index.html'), `<!doctype html><html lang="en"><head>
        <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Alerts</title></head>
        <body><div id="app"></div><script type="module" src="./main.js"></script></body></html>`),
      writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
        const view = new URLSearchParams(location.search).get('view');
        const target = document.querySelector('#app');
        if (view === 'alert') {
          // The alert window's only way out is the native command; this stand-in answers it from a queue.
          const state = globalThis.native = { calls: [], queue: JSON.parse(new URLSearchParams(location.search).get('queue')), fail: false };
          const shown = () => state.queue.length ? { ...state.queue[0], waiting: state.queue.length - 1 } : null;
          globalThis.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
            state.calls.push({ command, ...args });
            if (state.fail) throw new Error('unavailable');
            if (args.action === 'act' && state.queue[0]?.id === args.id) state.queue.shift();
            return shown();
          } };
          const { default: AlertWindow } = await import('../src/alerts/AlertWindow.svelte');
          mount(AlertWindow, { target });
        } else {
          const { default: Fixture } = await import('./Fixture.svelte');
          mount(Fixture, { target });
        }`),
      writeFile(join(scratch, 'Fixture.svelte'), `<script>
        import { getFunctionName } from 'convex/server';
        import { ConvexError } from 'convex/values';
        import '../src/planner-shell/planner-shell.css';
        import '../src/ui/phone-pages.css';
        import '../src/settings/settings.css';
        import AlertSettings from '../src/alerts/AlertSettings.svelte';
        import AlertsBlocked from '../src/alerts/AlertsBlocked.svelte';
        import NativeAlerts from '../src/alerts/NativeAlerts.svelte';
        import BriefingNotice from '../src/alerts/BriefingNotice.svelte';
        let desktopBriefing = $state.raw();
        const params = new URLSearchParams(location.search);
        const view = params.get('view');
        const platform = params.get('platform') ?? 'windows';
        const at = text => Date.parse(text);
        const row = (publicId, title, dueAt, fields = {}) =>
          ({ publicId, title, dueAt: at(dueAt), timezone: 'America/Chicago', revision: 3, state: 'pending', priority: 'normal', dormant: false, ...fields });
        let store = [
          row('r-old', 'Book the movers', '2026-11-20T15:00:00Z', { state: 'completed' }),
          row('r-import', 'Imported and never activated', '2026-12-01T10:00:00Z', { dormant: true }),
          row('r-permit', 'Renew parking permit', '2026-12-02T15:00:00Z', { state: 'fired', priority: 'low' }),
          row('r-status', 'Send weekly status to team', '2026-12-02T22:25:00Z', { revision: 5, recurrence: { kind: 'weekly', weekdays: [2] }, priority: 'high' }),
          row('r-dentist', 'Leave for the dentist', '2026-12-02T23:00:00Z', { description: '  Bring the referral.  ', priority: 'urgent' }),
          row('r-taxes', 'Pay quarterly taxes', '2026-12-01T15:00:00Z', { state: 'snoozed', snoozeUntil: at('2026-12-15T15:00:00Z'), priority: 'none',
            description: 'x'.repeat(700) }),
        ];
        if (params.has('empty')) store = [];
        const open = item => ['pending', 'snoozed', 'fired'].includes(item.state);
        const trigger = item => item.snoozeUntil ?? item.dueAt;
        const visible = item => ({ ...item, occurrence: open(item) ? { publicId: 'o-' + item.publicId + '-' + item.revision,
          reminderPublicId: item.publicId, reminderRevision: item.revision, dueAt: item.dueAt, triggerAt: trigger(item), timezone: item.timezone,
          state: item.state, deliveryState: 'disabled' } : null });
        const fixture = globalThis.fixture = { queries: [], writes: [], reads: [], opened: [], outcomes: [], dueFailure: undefined, keys: [], keyFailure: false,
          native: { calls: [], plans: [], actions: [], settled: [], failSync: 0, failTake: false,
            state: params.get('state') ? JSON.parse(params.get('state')) : { enabled: true, sound: 'default', autostart: false },
            sets: [], tests: [], fixes: [], failSet: false, failState: false, failFix: false },
          change(publicId, fields) {
            store = store.map(item => item.publicId === publicId ? { ...item, ...fields, revision: item.revision + 1 } : item);
            subscriptions.slice().forEach(deliver);
          },
          redeliver() { subscriptions.slice().forEach(deliver); },
          set(next) { Object.assign(session, next); },
        };
        const responses = {
          'alertKeys:briefing': () => fixture.briefing ?? null,
          'reminders:due': args => fixture.dueFailure ? new ConvexError({ code: fixture.dueFailure })
            : { items: store.filter(item => open(item) && trigger(item) <= args.asOf).toSorted((a, b) => trigger(a) - trigger(b)).map(visible), partial: false },
          'reminders:get': args => { const found = store.find(item => item.publicId === args.publicId); return found ? visible(found) : null; },
        };
        let subscriptions = [];
        const deliver = entry => {
          if (!subscriptions.includes(entry)) return;
          const value = responses[entry.name](entry.args);
          if (value instanceof Error) entry.fail(value);
          else entry.receive(value);
        };
        const client = {
          onUpdate(query, args, receive, fail) {
            const entry = { name: getFunctionName(query), args, receive, fail };
            fixture.queries.push({ name: entry.name, args });
            subscriptions.push(entry);
            queueMicrotask(() => deliver(entry));
            const stop = () => { subscriptions = subscriptions.filter(other => other !== entry); };
            stop.getCurrentValue = () => undefined;
            return stop;
          },
          async query(reference, args) {
            fixture.reads.push({ name: getFunctionName(reference), args });
            return responses[getFunctionName(reference)](args);
          },
          // Each write takes the next scripted outcome: a server refusal by its code, 'network' for no answer at all.
          async mutation(reference, args) {
            const name = getFunctionName(reference);
            // The phone's read-only key is asked for apart from the answers, and kept apart from their outcomes.
            if (name === 'alertKeys:issue') {
              fixture.keys.push(args);
              if (fixture.keyFailure) throw new Error('Connection lost');
              return { key: 'kla_' + 'k'.repeat(42) + fixture.keys.length, url: 'https://site.test/alerts/plan' };
            }
            fixture.writes.push({ name, args });
            const outcome = fixture.outcomes.shift();
            if (outcome === 'network') throw new Error('Connection lost');
            if (outcome) throw new ConvexError(outcome === 'REVISION_CONFLICT' ? { code: outcome, currentRevision: 9 } : { code: outcome });
            if (name === 'reminders:snooze') fixture.change(args.publicId, { state: 'snoozed', snoozeUntil: args.snoozeUntil });
            else fixture.change(args.publicId, { state: name === 'reminders:complete' ? 'completed' : 'dismissed' });
            return { workspacePublicId: 'personal', targetPublicId: args.publicId, revision: 1, activityEventId: 'event' };
          },
        };
        const native = fixture.native;
        const invoke = async request => {
          native.calls.push(request.action);
          switch (request.action) {
            case 'sync':
              if (native.failSync-- > 0) throw new Error('unavailable');
              native.plans.push(JSON.parse(request.payload));
              return null;
            case 'take':
              if (native.failTake) throw new Error('unavailable');
              return { actions: structuredClone(native.actions), openBriefing: native.openBriefing };
            case 'settle': {
              const keys = JSON.parse(request.payload);
              native.settled.push(...keys);
              if (keys.includes(native.openBriefing?.key)) delete native.openBriefing;
              native.actions = native.actions.filter(action => !keys.includes(action.key));
              return null;
            }
            case 'state':
              if (native.failState) throw new Error('unavailable');
              return { ...native.state };
            case 'set':
              native.sets.push(JSON.parse(request.payload));
              if (native.failSet) throw new Error('unavailable');
              Object.assign(native.state, JSON.parse(request.payload));
              return { ...native.state };
            case 'test':
              native.tests.push(JSON.parse(request.payload));
              return null;
            case 'fix':
              native.fixes.push(JSON.parse(request.payload));
              if (native.failFix) throw new Error('unavailable');
              return null;
            default: throw new Error('Unexpected alert request ' + request.action);
          }
        };
        const signedIn = { client, userId: 'u', workspaceId: 'w', workspacePublicId: 'personal' };
        const session = $state({ active: params.get('start') !== 'starting', signedOut: false, connected: params.get('start') !== 'offline' });
      </script>
      {#if view === 'settings'}
        <div class="planner-shell" data-planner-theme={params.get('theme') ?? 'dark'} style="padding: 16px">
          <div class="kp k-settings-phone k-settings-all"><div class="k-settings">
            <AlertSettings {invoke} {platform} onState={state => { fixture.reported = state; }} />
          </div></div>
        </div>
      {:else if view === 'blocked'}
        <div class="planner-shell" data-planner-theme={params.get('theme') ?? 'dark'} style="padding: 16px">
          <AlertsBlocked {invoke} />
          <p>Reminders</p>
        </div>
      {:else}
        <NativeAlerts {invoke} {platform} active={session.active ? signedIn : undefined} signedOut={session.signedOut} connected={session.connected}
          bind:desktopBriefing onOpen={id => fixture.opened.push(id)} onBriefing={() => fixture.opened.push('dot')} />
        {#if desktopBriefing}
          <BriefingNotice {invoke} scope={desktopBriefing.scope} windowInfo={desktopBriefing.value}
            reading={params.has('reading')} onOpen={() => fixture.opened.push('dot')} />
        {/if}
      {/if}`),
    ]);
    const result = await build({
      root: scratch, base: './', configFile: false, plugins: [svelte()], logLevel: 'silent',
      build: { write: false, modulePreload: false, target: 'esnext' },
    });
    assets = new Map(result.output.map(file => [posix.join(appPath, file.fileName), file.source ?? file.code]));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  // The desktop apps' own pages, as packaged: its main window and its alert window load the same files.
  const previous = process.env.KLAXON_PLANNER_ORIGIN;
  process.env.KLAXON_PLANNER_ORIGIN = windowsOrigin;
  try {
    const result = await build({ root: webRoot, mode: 'native-windows-owner', logLevel: 'silent', build: { write: false } });
    windowsBundle = new Map(result.output.map(file => [file.fileName, file.source ?? file.code]));
    const linux = await build({ root: webRoot, mode: 'native-linux-owner', plugins: [linuxLocation],
      logLevel: 'silent', build: { write: false } });
    linuxBundle = new Map(linux.output.map(file => [file.fileName, file.source ?? file.code]));
  } finally {
    if (previous === undefined) delete process.env.KLAXON_PLANNER_ORIGIN;
    else process.env.KLAXON_PLANNER_ORIGIN = previous;
  }
  browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
});

after(async () => {
  await browser?.close();
});

async function open(t, query, { viewport = { width: 900, height: 700 }, theme, clock = 'fixed' } = {}) {
  const context = await browser.newContext({ viewport, timezoneId: 'America/Chicago', locale: 'en-US' });
  t.after(() => context.close());
  await context.route(`${origin}/**`, async route => {
    const { pathname } = new URL(route.request().url());
    const body = assets.get(pathname === appPath ? posix.join(appPath, 'index.html') : pathname);
    if (body === undefined) return route.fulfill({ status: 404, body: 'Not found' });
    const type = pathname.endsWith('.js') ? 'text/javascript' : pathname.endsWith('.css') ? 'text/css'
      : pathname.endsWith('.woff2') ? 'font/woff2' : 'text/html';
    return route.fulfill({ status: 200, contentType: type, body: typeof body === 'string' ? body : Buffer.from(body) });
  });
  if (theme) await context.addInitScript(value => globalThis.localStorage.setItem('klaxon.planner.theme', value), theme);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'runtime errors'));
  page.setDefaultTimeout(5000);
  if (clock === 'fixed') await page.clock.setFixedTime(new Date(wednesday));
  else await page.clock.install({ time: new Date(wednesday) });
  await page.goto(`${origin}${appPath}?${query}`);
  return page;
}

const shot = (page, name) => process.env.KLAXON_SCREENSHOT_DIR
  ? page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, name) }) : undefined;
const fixture = (page, read) => page.evaluate(read);
const plans = page => page.evaluate(() => globalThis.fixture.native.plans);
const writes = page => page.evaluate(() => globalThis.fixture.writes);
const settled = page => page.evaluate(() => globalThis.fixture.native.settled);
const wake = page => page.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('klaxon-native-alerts')));
const action = (key, reminder, kind, fields = {}) => ({ key, scope: 'u/w', reminder, occurrence: `o-${reminder}-3`, revision: 3,
  at: at('2026-12-02T15:00:00Z'), repeats: false, kind, ...fields });
const queueActions = (page, actions) => page.evaluate(list => { globalThis.fixture.native.actions.push(...list); }, actions);

// ---- What the planner tells the native side to ring ----

test('the plan holds every open, activated reminder with the time it rings, and nothing dormant or finished', async t => {
  const page = await open(t, 'view=scheduler');
  await t.waitFor(async () => assert.equal((await plans(page)).length, 1));
  const [plan] = await plans(page);
  assert.deepEqual({ scope: plan.scope, workspace: plan.workspace }, { scope: 'u/w', workspace: 'personal' });
  // Overdue first, as the server answers. The dormant import and the finished reminder are not in it.
  assert.deepEqual(plan.items.map(item => item.reminder), ['r-permit', 'r-status', 'r-dentist', 'r-taxes']);
  assert.deepEqual(plan.items[0], { id: 'o-r-permit-3', reminder: 'r-permit', revision: 3, title: 'Renew parking permit', priority: 'low',
    at: at('2026-12-02T15:00:00Z'), repeats: false });
  assert.deepEqual(plan.items[1], { id: 'o-r-status-5', reminder: 'r-status', revision: 5, title: 'Send weekly status to team', priority: 'high',
    at: at('2026-12-02T22:25:00Z'), repeats: true });
  assert.equal(plan.items[2].description, 'Bring the referral.');
  // A snoozed reminder rings at its snooze. A long description is cut for the alert.
  assert.equal(plan.items[3].at, at('2026-12-15T15:00:00Z'));
  assert.equal(plan.items[3].description.length, 600);
  assert.ok(plan.items[3].description.endsWith('…'));
  // The independent briefing subscription changes on the planner's day boundary only.
  const queries = await fixture(page, () => globalThis.fixture.queries);
  assert.equal(queries.filter(q => q.name === 'alertKeys:briefing').length, 1);
  assert.deepEqual(queries.filter(q => q.name !== 'alertKeys:briefing'),
    [{ name: 'reminders:due', args: { workspaceId: 'w', asOf: 8_640_000_000_000_000 - 1, limit: 100 } }]);
});

test('a change on the server is handed over, the same answer again is not, and a failed hand-over is offered again', async t => {
  const page = await open(t, 'view=scheduler');
  await t.waitFor(async () => assert.equal((await plans(page)).length, 1));
  await page.evaluate(() => globalThis.fixture.redeliver());
  await page.evaluate(() => globalThis.fixture.redeliver());
  assert.equal((await plans(page)).length, 1);

  // Snoozed on another device: the next plan carries the new occurrence and time.
  await page.evaluate(until => globalThis.fixture.change('r-permit', { state: 'snoozed', snoozeUntil: until }), at('2026-12-03T15:00:00Z'));
  await t.waitFor(async () => assert.equal((await plans(page)).length, 2));
  const moved = (await plans(page))[1].items.find(item => item.reminder === 'r-permit');
  assert.deepEqual({ id: moved.id, revision: moved.revision, at: moved.at }, { id: 'o-r-permit-4', revision: 4, at: at('2026-12-03T15:00:00Z') });

  // Answered elsewhere: it leaves the plan.
  await page.evaluate(() => globalThis.fixture.change('r-dentist', { state: 'completed' }));
  await t.waitFor(async () => assert.equal((await plans(page)).length, 3));
  assert.equal((await plans(page))[2].items.some(item => item.reminder === 'r-dentist'), false);

  // The native side refuses once. The same plan goes again with the next answer from the server.
  await page.evaluate(() => { globalThis.fixture.native.failSync = 1; globalThis.fixture.change('r-status', { title: 'Send status' }); });
  await t.waitFor(async () => assert.equal(await fixture(page, () => globalThis.fixture.native.calls.filter(call => call === 'sync').length), 4));
  assert.equal((await plans(page)).length, 3);
  await page.evaluate(() => globalThis.fixture.redeliver());
  await t.waitFor(async () => assert.equal((await plans(page)).length, 4));
  assert.equal((await plans(page))[3].items.find(item => item.reminder === 'r-status').title, 'Send status');
});

test('only a known sign-out silences the device: a session still starting or being renewed keeps what was saved', async t => {
  const page = await open(t, 'view=scheduler&start=starting');
  // Starting: the saved session has not been confirmed. Nothing is said to the native side about the plan.
  await t.waitFor(async () => assert.ok((await fixture(page, () => globalThis.fixture.native.calls)).includes('take')));
  assert.deepEqual(await plans(page), []);
  await page.evaluate(() => globalThis.fixture.set({ active: true }));
  await t.waitFor(async () => assert.equal((await plans(page)).length, 1));
  // The session is being renewed (offline, or expired and waiting for a retry): still nothing is cleared.
  await page.evaluate(() => globalThis.fixture.set({ active: false }));
  await page.waitForTimeout(100);
  assert.equal((await plans(page)).length, 1);
  // Signed out.
  await page.evaluate(() => globalThis.fixture.set({ signedOut: true }));
  await t.waitFor(async () => assert.deepEqual((await plans(page)).at(-1), { scope: null }));
  // Signed in again: the plan comes back.
  await page.evaluate(() => globalThis.fixture.set({ signedOut: false, active: true }));
  await t.waitFor(async () => assert.equal((await plans(page)).at(-1)?.scope, 'u/w'));
  assert.equal((await plans(page)).length, 3);
});

test('a workspace this account has lost is cleared from the device', async t => {
  const page = await open(t, 'view=scheduler');
  await t.waitFor(async () => assert.equal((await plans(page)).length, 1));
  await page.evaluate(() => { globalThis.fixture.dueFailure = 'FORBIDDEN'; globalThis.fixture.redeliver(); });
  await t.waitFor(async () => assert.deepEqual((await plans(page)).at(-1), { scope: null }));
  // A failure that says nothing about access changes nothing.
  const other = await open(t, 'view=scheduler');
  await t.waitFor(async () => assert.equal((await plans(other)).length, 1));
  await other.evaluate(() => { globalThis.fixture.dueFailure = 'INTERNAL'; globalThis.fixture.redeliver(); });
  await other.waitForTimeout(100);
  assert.equal((await plans(other)).length, 1);
});

// ---- Answers given on an alert ----

test('snooze, done and dismiss go to the server as the page sends them, once each, and are then settled', async t => {
  const page = await open(t, 'view=scheduler');
  await t.waitFor(async () => assert.equal((await plans(page)).length, 1));
  const until = at('2026-12-02T22:45:00Z');
  await queueActions(page, [
    action('00000000-0000-4000-8000-000000000001', 'r-permit', 'snooze', { until }),
    action('00000000-0000-4000-8000-000000000002', 'r-dentist', 'done', { at: at('2026-12-02T23:00:00Z') }),
    // Done on a repeating reminder moves it to its next time, which the server calls dismissing.
    action('00000000-0000-4000-8000-000000000003', 'r-status', 'done', { occurrence: 'o-r-status-5', revision: 5, repeats: true }),
    action('00000000-0000-4000-8000-000000000004', 'r-taxes', 'dismiss'),
  ]);
  await wake(page);
  await t.waitFor(async () => assert.equal((await settled(page)).length, 4));
  const sent = await writes(page);
  assert.deepEqual(sent.map(entry => entry.name), ['reminders:snooze', 'reminders:complete', 'reminders:dismiss', 'reminders:dismiss']);
  assert.deepEqual(sent[0].args, { workspaceId: 'w', publicId: 'r-permit', operationId: '00000000-0000-4000-8000-000000000001',
    expectedRevision: 3, occurrencePublicId: 'o-r-permit-3', snoozeUntil: until });
  assert.deepEqual(sent[1].args, { workspaceId: 'w', publicId: 'r-dentist', operationId: '00000000-0000-4000-8000-000000000002',
    expectedRevision: 3, occurrencePublicId: 'o-r-dentist-3' });
  assert.deepEqual(sent[2].args, { workspaceId: 'w', publicId: 'r-status', operationId: '00000000-0000-4000-8000-000000000003',
    expectedRevision: 5, occurrencePublicId: 'o-r-status-5' });
  assert.deepEqual(await fixture(page, () => globalThis.fixture.native.actions), []);
  // Nothing is sent twice when the native side asks again.
  await wake(page);
  await page.waitForTimeout(100);
  assert.equal((await writes(page)).length, 4);
});

test('Open shows the reminder and writes nothing; an answer from another account is dropped unsent', async t => {
  const page = await open(t, 'view=scheduler');
  await t.waitFor(async () => assert.equal((await plans(page)).length, 1));
  await queueActions(page, [
    action('00000000-0000-4000-8000-000000000001', 'r-permit', 'open'),
    action('00000000-0000-4000-8000-000000000002', 'r-dentist', 'done', { scope: 'someone-else/w2' }),
    action('00000000-0000-4000-8000-000000000003', 'r-status', 'open', { scope: 'someone-else/w2' }),
  ]);
  await wake(page);
  await t.waitFor(async () => assert.equal((await settled(page)).length, 3));
  assert.deepEqual(await fixture(page, () => globalThis.fixture.opened), ['r-permit']);
  assert.deepEqual(await writes(page), []);
});

test('answers wait while offline or signed out and are sent, in order, when the server can be reached', async t => {
  const page = await open(t, 'view=scheduler&start=offline');
  await t.waitFor(async () => assert.equal((await plans(page)).length, 1));
  await queueActions(page, [
    action('00000000-0000-4000-8000-000000000001', 'r-permit', 'done'),
    action('00000000-0000-4000-8000-000000000002', 'r-taxes', 'dismiss'),
  ]);
  await wake(page);
  await page.waitForTimeout(150);
  assert.deepEqual(await writes(page), []);
  assert.deepEqual(await settled(page), []);
  // The session ends while offline: the answers stay with the device.
  await page.evaluate(() => globalThis.fixture.set({ active: false, signedOut: true }));
  await wake(page);
  await page.waitForTimeout(150);
  assert.deepEqual(await settled(page), []);
  assert.equal((await fixture(page, () => globalThis.fixture.native.actions)).length, 2);
  // Signed in and connected again.
  await page.evaluate(() => globalThis.fixture.set({ active: true, signedOut: false, connected: true }));
  await t.waitFor(async () => assert.equal((await settled(page)).length, 2));
  assert.deepEqual((await writes(page)).map(entry => [entry.name, entry.args.publicId]),
    [['reminders:complete', 'r-permit'], ['reminders:dismiss', 'r-taxes']]);
});

test('an answer that got no reply is sent again as the same operation, and the ones behind it keep their place', async t => {
  const page = await open(t, 'view=scheduler');
  await t.waitFor(async () => assert.equal((await plans(page)).length, 1));
  await page.evaluate(() => { globalThis.fixture.outcomes.push('network'); });
  await queueActions(page, [
    action('00000000-0000-4000-8000-000000000001', 'r-permit', 'done'),
    action('00000000-0000-4000-8000-000000000002', 'r-taxes', 'dismiss'),
  ]);
  await wake(page);
  await t.waitFor(async () => assert.equal((await writes(page)).length, 1));
  await page.waitForTimeout(100);
  assert.deepEqual(await settled(page), []);
  await wake(page);
  await t.waitFor(async () => assert.equal((await settled(page)).length, 2));
  const sent = await writes(page);
  assert.deepEqual(sent.map(entry => entry.args.operationId), ['00000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002']);

  // A session that has expired keeps the answer too.
  const expired = await open(t, 'view=scheduler');
  await t.waitFor(async () => assert.equal((await plans(expired)).length, 1));
  await expired.evaluate(() => { globalThis.fixture.outcomes.push('UNAUTHENTICATED'); });
  await queueActions(expired, [action('00000000-0000-4000-8000-000000000001', 'r-permit', 'done')]);
  await wake(expired);
  await t.waitFor(async () => assert.equal((await writes(expired)).length, 1));
  await expired.waitForTimeout(100);
  assert.deepEqual(await settled(expired), []);
});

test('a reminder changed elsewhere still takes the answer while it rings at the same time, and drops it once it has moved', async t => {
  const page = await open(t, 'view=scheduler');
  await t.waitFor(async () => assert.equal((await plans(page)).length, 1));
  // Renamed on the phone after this alert rang: same ring time, newer revision.
  await page.evaluate(() => { globalThis.fixture.change('r-permit', { title: 'Renew the permit' }); globalThis.fixture.outcomes.push('REVISION_CONFLICT'); });
  await queueActions(page, [action('00000000-0000-4000-8000-000000000001', 'r-permit', 'done')]);
  await wake(page);
  await t.waitFor(async () => assert.deepEqual(await settled(page), ['00000000-0000-4000-8000-000000000001']));
  let sent = await writes(page);
  assert.deepEqual(sent.map(entry => [entry.name, entry.args.expectedRevision, entry.args.occurrencePublicId, entry.args.operationId]), [
    ['reminders:complete', 3, 'o-r-permit-3', '00000000-0000-4000-8000-000000000001'],
    ['reminders:complete', 4, 'o-r-permit-4', '00000000-0000-4000-8000-000000000001'],
  ]);
  assert.deepEqual(await fixture(page, () => globalThis.fixture.reads), [{ name: 'reminders:get', args: { workspaceId: 'w', publicId: 'r-permit' } }]);

  // Snoozed on the phone meanwhile: it now rings at another time, so this answer no longer belongs to it.
  await page.evaluate(until => { globalThis.fixture.change('r-taxes', { snoozeUntil: until }); globalThis.fixture.outcomes.push('REVISION_CONFLICT'); },
    at('2026-12-20T15:00:00Z'));
  await queueActions(page, [action('00000000-0000-4000-8000-000000000002', 'r-taxes', 'dismiss', { at: at('2026-12-15T15:00:00Z') })]);
  await wake(page);
  await t.waitFor(async () => assert.equal((await settled(page)).length, 2));
  sent = await writes(page);
  assert.equal(sent.length, 3);

  // Already answered elsewhere, or gone: the server says so and the answer is finished with.
  for (const [index, code] of ['OCCURRENCE_UNAVAILABLE', 'REMINDER_UNAVAILABLE', 'INVALID_STATE', 'INVALID_ARGUMENT'].entries()) {
    await page.evaluate(outcome => { globalThis.fixture.outcomes.push(outcome); }, code);
    await queueActions(page, [action(`00000000-0000-4000-8000-00000000001${index}`, 'r-dentist', 'done')]);
    await wake(page);
    await t.waitFor(async () => assert.equal((await settled(page)).length, 3 + index));
  }
  assert.equal((await writes(page)).length, 7);
});

// ---- Settings ----

const settings = page => page.locator('.alert-settings');

test('Settings shows this device’s alerts: on or off, the sound, starting with Windows and a test alert', async t => {
  for (const theme of ['dark', 'light']) {
    const page = await open(t, `view=settings&theme=${theme}`, { viewport: { width: 900, height: 620 } });
    const alerts = page.getByRole('switch', { name: 'Alert on this device' });
    await alerts.waitFor();
    assert.deepEqual(await settings(page).getByRole('heading', { level: 2 }).allTextContents(), ['Reminder alerts', 'Sound', 'Start with Windows', 'Test alert']);
    assert.equal(await alerts.isChecked(), true);
    const sound = page.getByRole('combobox', { name: 'Sound' });
    assert.equal(await sound.inputValue(), 'default');
    assert.deepEqual(await sound.locator('option').allTextContents(), ['By priority', 'Chime', 'Klaxon', 'Siren', 'No sound']);
    const autostart = page.getByRole('switch', { name: 'Start Klaxon when I sign in to Windows' });
    assert.equal(await autostart.isChecked(), false);
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 900);
    await shot(page, `alert-settings-${theme}.png`);
  }
  const page = await open(t, 'view=settings');
  await page.getByRole('switch', { name: 'Start Klaxon when I sign in to Windows' }).check();
  await page.getByRole('combobox', { name: 'Sound' }).selectOption('siren');
  await page.getByRole('combobox', { name: 'Test alert priority' }).selectOption('urgent');
  await page.getByRole('button', { name: 'Test alert', exact: true }).click();
  await t.waitFor(async () => assert.deepEqual(await fixture(page, () => globalThis.fixture.native.tests), ['urgent']));
  assert.deepEqual(await fixture(page, () => globalThis.fixture.native.sets), [{ autostart: true }, { sound: 'siren' }]);
  assert.equal(await page.getByRole('switch', { name: 'Start Klaxon when I sign in to Windows' }).isChecked(), true);
  assert.deepEqual(await fixture(page, () => globalThis.fixture.reported), { enabled: true, sound: 'siren', autostart: true });

  // Off: nothing rings, so the sound and the test are not offered. Starting with Windows is its own choice.
  await page.getByRole('switch', { name: 'Alert on this device' }).uncheck();
  await t.waitFor(async () => assert.equal(await page.getByRole('button', { name: 'Test alert', exact: true }).isDisabled(), true));
  assert.equal(await page.getByRole('combobox', { name: 'Sound' }).isDisabled(), true);
  assert.equal(await page.getByRole('switch', { name: 'Start Klaxon when I sign in to Windows' }).isDisabled(), false);

  // The native side changed something itself: the page reads it again.
  await page.evaluate(() => { globalThis.fixture.native.state.enabled = true; globalThis.dispatchEvent(new globalThis.Event('klaxon-native-alerts')); });
  await t.waitFor(async () => assert.equal(await page.getByRole('switch', { name: 'Alert on this device' }).isChecked(), true));
});

test('a change the device refuses is said and the control goes back; settings that cannot be read offer a retry', async t => {
  const page = await open(t, 'view=settings');
  const autostart = page.getByRole('switch', { name: 'Start Klaxon when I sign in to Windows' });
  await autostart.waitFor();
  await page.evaluate(() => { globalThis.fixture.native.failSet = true; });
  await autostart.click();
  await page.getByRole('alert').filter({ hasText: 'Windows did not accept the change.' }).waitFor();
  await t.waitFor(async () => assert.equal(await autostart.isChecked(), false));

  const unread = await open(t, 'view=settings');
  await unread.getByRole('switch', { name: 'Alert on this device' }).waitFor();
  await unread.evaluate(() => { globalThis.fixture.native.failState = true; globalThis.dispatchEvent(new globalThis.Event('klaxon-native-alerts')); });
  await unread.getByRole('alert').filter({ hasText: 'Alert settings could not be read from this device.' }).waitFor();
  await unread.evaluate(() => { globalThis.fixture.native.failState = false; });
  // The last state read stays on screen, so the switch is still there to use.
  await unread.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('klaxon-native-alerts')));
  await unread.getByRole('alert').waitFor({ state: 'hidden' });
});

// ---- Android: what the phone allows ----

const allowed = { enabled: true, briefings: true, notifications: 'granted', categoryOff: false, exactAlarms: true, batteryUnrestricted: true, backgroundRestricted: false };
const androidQuery = (view, state, more = '') => `view=${view}&platform=android&state=${encodeURIComponent(JSON.stringify(state))}${more}`;
const fixes = page => page.evaluate(() => globalThis.fixture.native.fixes);
const changeDevice = (page, change) => page.evaluate(next => {
  Object.assign(globalThis.fixture.native.state, next);
  globalThis.dispatchEvent(new globalThis.Event('klaxon-native-alerts'));
}, change);

test('on Android, Settings says what the phone allows and offers the way to allow what it blocks', async t => {
  const phone = { width: 390, height: 844 };
  const page = await open(t, androidQuery('settings', allowed), { viewport: phone });
  await page.getByRole('switch', { name: 'Alert on this device' }).waitFor();
  // The phone's own headings: no Windows sound list and no start with Windows.
  assert.deepEqual(await settings(page).getByRole('heading', { level: 2 }).allTextContents(), ['Reminder alerts', 'What Android allows', 'Sounds', 'Test alert']);
  await page.getByText('Android lets Klaxon notify you at the exact time.').waitFor();
  assert.equal(await page.locator('.alert-issues li').count(), 0);
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
  await shot(page, 'alert-settings-android-allowed.png');

  // Everything Android can hold back, worst first. Battery saving is advice, not a block.
  await changeDevice(page, { notifications: 'denied', exactAlarms: false, batteryUnrestricted: false });
  const issues = page.locator('.alert-issues li');
  await t.waitFor(async () => assert.equal(await issues.count(), 3));
  assert.deepEqual(await issues.evaluateAll(rows => rows.map(row => [row.dataset.blocking, row.querySelector('button').textContent])), [
    ['true', 'Open notification settings'], ['true', 'Allow exact alarms'], ['false', 'Open app settings']]);
  assert.match(await issues.nth(0).textContent(), /Notifications are turned off for Klaxon in Android\. No reminder can arrive\./);
  assert.match(await issues.nth(1).textContent(), /Exact alarms are not allowed for Klaxon\. Android may deliver a reminder some minutes late\./);
  assert.match(await issues.nth(2).textContent(), /Android may delay a reminder to save battery\./);
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
  await shot(page, 'alert-settings-android-blocked.png');
  await issues.nth(0).getByRole('button').click();
  await issues.nth(1).getByRole('button').click();
  await issues.nth(2).getByRole('button').click();
  await page.getByRole('button', { name: 'Notification settings', exact: true }).click();
  await t.waitFor(async () => assert.deepEqual(await fixes(page), ['notifications', 'exactAlarms', 'battery', 'notifications']));

  // Back from Android's settings with everything allowed: the page reads the phone again when it is in front.
  await page.evaluate(next => {
    Object.assign(globalThis.fixture.native.state, next);
    globalThis.document.dispatchEvent(new globalThis.Event('visibilitychange'));
  }, allowed);
  await page.getByText('Android lets Klaxon notify you at the exact time.').waitFor();

  // Never asked, a category turned off, and the app restricted in the background each have their own line.
  await changeDevice(page, { notifications: 'unasked' });
  await page.getByRole('button', { name: 'Allow notifications', exact: true }).waitFor();
  await changeDevice(page, { notifications: 'granted', categoryOff: true });
  await page.getByText(/A reminder category is turned off/).waitFor();
  await changeDevice(page, { categoryOff: false, backgroundRestricted: true, batteryUnrestricted: false });
  await page.getByText(/Android restricts Klaxon in the background/).waitFor();
  // Restricted already says what battery saving would: one line, one button.
  assert.equal(await issues.count(), 1);

  // A test alert goes through the phone's own notification.
  await changeDevice(page, allowed);
  await page.getByRole('combobox', { name: 'Test alert priority' }).selectOption('urgent');
  await page.getByRole('button', { name: 'Test alert', exact: true }).click();
  await t.waitFor(async () => assert.deepEqual(await fixture(page, () => globalThis.fixture.native.tests), ['urgent']));

  // Off: nothing is said to be blocked, since nothing is meant to ring.
  await changeDevice(page, { notifications: 'denied' });
  await t.waitFor(async () => assert.equal(await issues.count(), 1));
  await page.getByRole('switch', { name: 'Alert on this device' }).uncheck();
  await page.getByText('Alerts are off on this phone.').waitFor();
  assert.equal(await issues.count(), 0);

  // Settings that cannot be opened say where else to look.
  const stuck = await open(t, androidQuery('settings', { ...allowed, exactAlarms: false }), { viewport: phone });
  await stuck.getByRole('button', { name: 'Allow exact alarms', exact: true }).waitFor();
  await stuck.evaluate(() => { globalThis.fixture.native.failFix = true; });
  await stuck.getByRole('button', { name: 'Allow exact alarms', exact: true }).click();
  await stuck.getByRole('alert').filter({ hasText: 'Android’s settings could not be opened.' }).waitFor();
});

test('where reminders are, Android’s blocks are said with their fix, and nothing shows while all is allowed', async t => {
  const phone = { width: 390, height: 600 };
  const page = await open(t, androidQuery('blocked', allowed), { viewport: phone });
  await page.getByText('Reminders', { exact: true }).waitFor();
  const notice = page.getByRole('region', { name: 'Reminder alerts are blocked' });
  assert.equal(await notice.count(), 0);
  // Battery saving alone is advice for Settings, not a notice here.
  await changeDevice(page, { batteryUnrestricted: false });
  await page.waitForTimeout(100);
  assert.equal(await notice.count(), 0);

  await changeDevice(page, { notifications: 'unasked', exactAlarms: false });
  await notice.waitFor();
  assert.deepEqual(await notice.getByRole('button').allTextContents(), ['Allow notifications', 'Allow exact alarms']);
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
  await shot(page, 'alerts-blocked-android.png');
  await notice.getByRole('button', { name: 'Allow notifications', exact: true }).click();
  await t.waitFor(async () => assert.deepEqual(await fixes(page), ['notifications']));
  // Allowed in Android's own question: the line goes when the app is in front again.
  await page.evaluate(() => {
    Object.assign(globalThis.fixture.native.state, { notifications: 'granted' });
    globalThis.document.dispatchEvent(new globalThis.Event('visibilitychange'));
  });
  await t.waitFor(async () => assert.deepEqual(await notice.getByRole('button').allTextContents(), ['Allow exact alarms']));
  // Alerts turned off on purpose are not a block.
  await changeDevice(page, { enabled: false });
  await notice.waitFor({ state: 'hidden' });

  // Windows has nothing to block: no notice, whatever its settings.
  const windows = await open(t, 'view=blocked', { viewport: phone });
  await windows.getByText('Reminders', { exact: true }).waitFor();
  assert.equal(await windows.getByRole('region', { name: 'Reminder alerts are blocked' }).count(), 0);
});

test('Android is asked once to allow notifications, when there is first a reminder to ring for', async t => {
  const unasked = { ...allowed, notifications: 'unasked' };
  const page = await open(t, androidQuery('scheduler', unasked));
  await t.waitFor(async () => assert.deepEqual(await fixes(page), ['notifications']));
  assert.equal((await plans(page)).length, 1);
  // Not again in this session, whatever the owner answered.
  await page.evaluate(() => globalThis.fixture.change('r-status', { title: 'Send status' }));
  await t.waitFor(async () => assert.equal((await plans(page)).length, 2));
  await page.waitForTimeout(100);
  assert.deepEqual(await fixes(page), ['notifications']);

  // Already answered, alerts turned off, or Windows: nothing is asked.
  for (const query of [androidQuery('scheduler', allowed), androidQuery('scheduler', { ...allowed, notifications: 'denied' }),
    androidQuery('scheduler', { ...unasked, enabled: false }), 'view=scheduler']) {
    const other = await open(t, query);
    await t.waitFor(async () => assert.equal((await plans(other)).length, 1));
    await other.waitForTimeout(100);
    assert.deepEqual(await fixes(other), [], query);
  }
});

test('on Android the plan carries a read-only key for reading it again while closed, asked for once per session', async t => {
  const page = await open(t, androidQuery('scheduler', allowed));
  await t.waitFor(async () => assert.ok((await plans(page)).some(plan => plan.check)));
  assert.deepEqual(await fixture(page, () => globalThis.fixture.keys), [{ workspaceId: 'w' }]);
  const last = (await plans(page)).at(-1);
  assert.deepEqual(last.check, { url: 'https://site.test/alerts/plan', key: 'kla_' + 'k'.repeat(42) + '1' });
  assert.deepEqual(last.items.map(item => item.reminder), ['r-permit', 'r-status', 'r-dentist', 'r-taxes']);
  // Later plans keep the key, and the key is not asked for again.
  await page.evaluate(() => globalThis.fixture.change('r-status', { title: 'Send status' }));
  await t.waitFor(async () => assert.equal((await plans(page)).at(-1).items.find(item => item.reminder === 'r-status').title, 'Send status'));
  assert.ok((await plans(page)).at(-1).check);
  assert.equal((await fixture(page, () => globalThis.fixture.keys)).length, 1);
  // No answer was sent along the way.
  assert.deepEqual(await writes(page), []);

  // Windows never asks; a phone that cannot get a key still hands over its plan.
  const windows = await open(t, 'view=scheduler');
  await t.waitFor(async () => assert.equal((await plans(windows)).length, 1));
  await windows.waitForTimeout(100);
  assert.equal((await plans(windows))[0].check, undefined);
  assert.deepEqual(await fixture(windows, () => globalThis.fixture.keys), []);
});

// ---- The Windows alert window ----

const shown = (level, fields = {}) => ({ id: `a-${level}`, title: 'Leave for the dentist', description: 'Bring the referral and the insurance card.',
  level, at: at('2026-12-02T22:30:00Z'), repeats: false, ...fields });
const alertPage = (t, queue, options) => open(t, `view=alert&queue=${encodeURIComponent(JSON.stringify(queue))}`, options);
const calls = page => page.evaluate(() => globalThis.native.calls);
const acts = async page => (await calls(page)).filter(call => call.action === 'act').map(({ id, kind, minutes }) =>
  minutes === undefined ? { id, kind } : { id, kind, minutes });
const names = scope => scope.getByRole('button').evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label') ?? button.textContent.trim()));
const box = locator => locator.evaluate(element => {
  const { x, y, right, bottom, width, height } = element.getBoundingClientRect();
  return { x, y, right, bottom, width, height };
});
/** Every control is whole inside the window and no two overlap. */
async function checkControls(page, { width, height }) {
  const boxes = await page.locator('.alert :is(button, input)').evaluateAll(controls => controls.map(control => {
    const { x, y, right, bottom } = control.getBoundingClientRect();
    return { x, y, right, bottom, name: control.getAttribute('aria-label') ?? control.textContent.trim() };
  }));
  for (const control of boxes) {
    assert.ok(control.x >= 0 && control.y >= 0 && control.right <= width && control.bottom <= height, `${control.name} is cut off: ${JSON.stringify(control)}`);
  }
  for (const [index, a] of boxes.entries()) {
    for (const b of boxes.slice(index + 1)) {
      assert.ok(a.right <= b.x || b.right <= a.x || a.bottom <= b.y || b.bottom <= a.y, `${a.name} overlaps ${b.name}`);
    }
  }
  assert.equal(await page.evaluate(() => {
    const root = globalThis.document.scrollingElement;
    return root.scrollHeight > root.clientHeight || root.scrollWidth > root.clientWidth;
  }), false, 'the window scrolls');
}
const sizes = { quiet: { width: 400, height: 150 }, normal: { width: 480, height: 260 }, urgent: { width: 1280, height: 800 } };

test('a normal alert is a card that fills its corner window, with every answer, in both themes', async t => {
  for (const theme of ['dark', 'light']) {
    const page = await alertPage(t, [shown('normal'), shown('quiet', { id: 'next' })], { viewport: sizes.normal, theme });
    const dialog = page.getByRole('alertdialog', { name: 'Leave for the dentist' });
    await dialog.waitFor();
    assert.deepEqual(await box(dialog), { x: 0, y: 0, right: 480, bottom: 260, width: 480, height: 260 });
    assert.deepEqual(await names(dialog), ['Snooze 5 minutes', 'Snooze 15 minutes', 'Snooze 1 hour', 'Snooze for a custom time', 'Open', 'Dismiss', 'Done']);
    assert.equal(await page.locator('.alert-kind').textContent(), 'Reminder');
    assert.equal(await page.locator('.alert-more').textContent(), '+1 more');
    assert.equal(await page.locator('.alert-when').textContent(), 'Due 4:30 PM');
    assert.equal(await page.locator('.alert-desc').textContent(), 'Bring the referral and the insurance card.');
    await checkControls(page, sizes.normal);
    // The planner's own surface and text colours, for the theme chosen in the planner.
    assert.deepEqual(await dialog.evaluate(element => [globalThis.getComputedStyle(element).backgroundColor, globalThis.getComputedStyle(element.querySelector('h1')).color]),
      theme === 'dark' ? ['rgb(27, 29, 35)', 'rgb(233, 233, 239)'] : ['rgb(255, 255, 255)', 'rgb(37, 38, 49)']);
    assert.match(await page.locator('h1').evaluate(element => globalThis.getComputedStyle(element).fontFamily), /^Inter/);
    assert.equal(await page.title(), 'Reminder: Leave for the dentist');
    await shot(page, `alert-normal-${theme}.png`);
  }
  // The longest title and description still leave every answer in the window.
  const long = await alertPage(t, [shown('normal', { title: 'Call the insurance company about the claim before the office closes '.repeat(4),
    description: 'Policy number and the letter are in the blue folder. '.repeat(8), at: at('2026-11-30T15:00:00Z'), repeats: true })], { viewport: sizes.normal });
  await long.getByRole('alertdialog').waitFor();
  await checkControls(long, sizes.normal);
  assert.equal(await long.locator('.alert-when').textContent(), 'Was due Mon, Nov 30, 9:00 AM · repeats');
  await shot(long, 'alert-normal-long.png');
});

test('a quiet alert is a small card with three answers and a close button, in both themes', async t => {
  for (const theme of ['dark', 'light']) {
    const page = await alertPage(t, [shown('quiet')], { viewport: sizes.quiet, theme });
    const dialog = page.getByRole('alertdialog', { name: 'Leave for the dentist' });
    await dialog.waitFor();
    assert.deepEqual(await box(dialog), { x: 0, y: 0, right: 400, bottom: 150, width: 400, height: 150 });
    assert.deepEqual(await names(dialog), ['Close', 'Snooze 5 min', 'Open', 'Done']);
    assert.equal(await page.locator('.alert-desc').count(), 0);
    assert.equal(await page.locator('.alert-more').count(), 0);
    await checkControls(page, sizes.quiet);
    await shot(page, `alert-quiet-${theme}.png`);
  }
  const long = await alertPage(t, [shown('quiet', { title: 'Call the insurance company about the claim before the office closes today' })], { viewport: sizes.quiet });
  await long.getByRole('alertdialog').waitFor();
  await checkControls(long, sizes.quiet);
  // One line, cut with an ellipsis.
  assert.ok((await box(long.locator('h1'))).height <= 20);
});

test('an urgent alert fills the screen with the reminder on a card in the middle, in both themes', async t => {
  for (const [theme, viewport] of [['dark', sizes.urgent], ['light', { width: 1024, height: 768 }], ['dark', { width: 2560, height: 1440 }]]) {
    const page = await alertPage(t, [shown('urgent', { title: 'Board the flight to Chicago' }), shown('normal', { id: 'n' }), shown('quiet', { id: 'q' })],
      { viewport, theme });
    const dialog = page.getByRole('alertdialog', { name: 'Board the flight to Chicago' });
    await dialog.waitFor();
    const card = await box(dialog);
    // Centred, with the screen around it.
    assert.ok(Math.abs(card.x - (viewport.width - card.right)) <= 1 && Math.abs(card.y - (viewport.height - card.bottom)) <= 1, JSON.stringify(card));
    assert.equal(card.width, 760);
    assert.deepEqual(await box(page.locator('.alert-window')), { x: 0, y: 0, right: viewport.width, bottom: viewport.height, ...viewport });
    assert.equal(await page.locator('.alert-kind').textContent(), 'Urgent reminder');
    assert.equal(await page.locator('.alert-more').textContent(), '+2 more');
    assert.deepEqual(await names(dialog), ['Snooze 5 minutes', 'Snooze 15 minutes', 'Snooze 1 hour', 'Snooze for a custom time', 'Open', 'Dismiss', 'Done']);
    assert.ok((await box(page.getByRole('button', { name: 'Done', exact: true }))).height >= 40);
    await checkControls(page, viewport);
    assert.equal(await page.title(), 'Urgent reminder: Board the flight to Chicago');
    await shot(page, `alert-urgent-${theme}-${viewport.width}.png`);
  }
});

test('each answer tells the native side, which hands back the next alert or nothing', async t => {
  const page = await alertPage(t, [shown('normal', { id: 'one' }), shown('normal', { id: 'two', title: 'Second' }),
    shown('normal', { id: 'three', title: 'Third' }), shown('normal', { id: 'four', title: 'Fourth' }), shown('normal', { id: 'five', title: 'Fifth' }),
    shown('normal', { id: 'six', title: 'Sixth' })], { viewport: sizes.normal });
  await page.getByRole('alertdialog', { name: 'Leave for the dentist' }).waitFor();
  await page.getByRole('button', { name: 'Snooze 15 minutes' }).click();
  await page.getByRole('alertdialog', { name: 'Second' }).waitFor();
  await page.getByRole('button', { name: 'Snooze 1 hour' }).click();
  await page.getByRole('alertdialog', { name: 'Third' }).waitFor();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('alertdialog', { name: 'Fourth' }).waitFor();
  await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await page.getByRole('alertdialog', { name: 'Fifth' }).waitFor();
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await page.getByRole('alertdialog', { name: 'Sixth' }).waitFor();
  assert.equal(await page.locator('.alert-more').count(), 0);
  await page.getByRole('button', { name: 'Snooze 5 minutes' }).click();
  // Nothing is left: the page is empty until the native side closes the window.
  await page.getByRole('alertdialog').waitFor({ state: 'hidden' });
  assert.deepEqual(await acts(page), [
    { id: 'one', kind: 'snooze', minutes: 15 }, { id: 'two', kind: 'snooze', minutes: 60 }, { id: 'three', kind: 'done' },
    { id: 'four', kind: 'dismiss' }, { id: 'five', kind: 'open' }, { id: 'six', kind: 'snooze', minutes: 5 },
  ]);
  // This window has one command and no other way to the native side.
  assert.deepEqual([...new Set((await calls(page)).map(call => call.command))], ['windows_alert']);

  // The native side replaced the alert on show (a more urgent one came due): the page asks again.
  const replaced = await alertPage(t, [shown('normal', { id: 'one' })], { viewport: sizes.normal });
  await replaced.getByRole('alertdialog', { name: 'Leave for the dentist' }).waitFor();
  await replaced.evaluate(next => { globalThis.native.queue.unshift(next); globalThis.dispatchEvent(new globalThis.Event('klaxon-alert')); },
    shown('normal', { id: 'zero', title: 'Came due first' }));
  await replaced.getByRole('alertdialog', { name: 'Came due first' }).waitFor();
  assert.equal(await replaced.locator('.alert-more').textContent(), '+1 more');

  // An answer the native side could not record leaves the alert up to be answered again.
  await replaced.evaluate(() => { globalThis.native.fail = true; });
  await replaced.getByRole('button', { name: 'Done', exact: true }).click();
  await replaced.getByText('Answer not saved').waitFor();
  await replaced.getByRole('alertdialog', { name: 'Came due first' }).waitFor();
  assert.equal(await replaced.getByRole('button', { name: 'Done', exact: true }).isDisabled(), false);
  await replaced.evaluate(() => { globalThis.native.fail = false; });
  await replaced.getByRole('button', { name: 'Close', exact: true }).click();
  await replaced.getByRole('alertdialog', { name: 'Leave for the dentist' }).waitFor();
  assert.deepEqual((await acts(replaced)).at(-1), { id: 'zero', kind: 'leave' });
});

test('a custom snooze takes whole minutes up to a week', async t => {
  const page = await alertPage(t, [shown('normal')], { viewport: sizes.normal });
  await page.getByRole('button', { name: 'Snooze for a custom time' }).click();
  const minutes = page.getByRole('spinbutton', { name: 'Snooze for' });
  assert.equal(await minutes.evaluate(element => element === globalThis.document.activeElement), true);
  assert.equal(await minutes.inputValue(), '30');
  await checkControls(page, sizes.normal);
  await shot(page, 'alert-normal-custom.png');
  const set = page.getByRole('button', { name: 'Set', exact: true });
  for (const invalid of ['0', '-5', '1.5', '10081', '']) {
    await minutes.fill(invalid);
    assert.equal(await set.isDisabled(), true, invalid);
  }
  // Escape leaves the custom time without answering the alert.
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Snooze for a custom time' }).waitFor();
  assert.deepEqual(await acts(page), []);
  await page.getByRole('button', { name: 'Snooze for a custom time' }).click();
  await minutes.fill('45');
  await page.keyboard.press('Enter');
  await page.getByRole('alertdialog').waitFor({ state: 'hidden' });
  assert.deepEqual(await acts(page), [{ id: 'a-normal', kind: 'snooze', minutes: 45 }]);
});

test('Space snoozes five minutes and Enter or Escape dismisses, but not in the first moment and not from a button', async t => {
  const page = await alertPage(t, [shown('urgent', { id: 'one' }), shown('urgent', { id: 'two', title: 'Second' }),
    shown('urgent', { id: 'three', title: 'Third' }), shown('normal', { id: 'four', title: 'Fourth' })], { viewport: sizes.urgent, clock: 'running' });
  await page.getByRole('alertdialog', { name: 'Leave for the dentist' }).waitFor();
  // Keys still on their way to the window that had the keyboard a moment ago answer nothing.
  await page.keyboard.press('Enter');
  await page.keyboard.press(' ');
  await page.keyboard.press('Escape');
  assert.deepEqual(await acts(page), []);
  await page.clock.runFor(1600);
  await page.keyboard.press(' ');
  await page.getByRole('alertdialog', { name: 'Second' }).waitFor();
  // Each new alert starts its own moment.
  await page.keyboard.press('Enter');
  assert.equal((await acts(page)).length, 1);
  await page.clock.runFor(1600);
  await page.keyboard.press('Enter');
  await page.getByRole('alertdialog', { name: 'Third' }).waitFor();
  await page.clock.runFor(1600);
  await page.keyboard.press('Escape');
  await page.getByRole('alertdialog', { name: 'Fourth' }).waitFor();
  await page.clock.runFor(1600);
  // On a button, Enter presses that button.
  await page.getByRole('button', { name: 'Done', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('alertdialog').waitFor({ state: 'hidden' });
  assert.deepEqual(await acts(page), [{ id: 'one', kind: 'snooze', minutes: 5 }, { id: 'two', kind: 'dismiss' }, { id: 'three', kind: 'dismiss' },
    { id: 'four', kind: 'done' }]);
});

test('a quiet alert leaves by itself after twelve seconds, unanswered, unless the pointer or the keyboard is on it', async t => {
  const page = await alertPage(t, [shown('quiet', { id: 'one' }), shown('quiet', { id: 'two', title: 'Second' }), shown('quiet', { id: 'three', title: 'Third' })],
    { viewport: sizes.quiet, clock: 'running' });
  await page.getByRole('alertdialog', { name: 'Leave for the dentist' }).waitFor();
  await page.locator('.alert-timer').waitFor();
  await page.clock.runFor(11_000);
  assert.deepEqual(await acts(page), []);
  await page.clock.runFor(1_500);
  await page.getByRole('alertdialog', { name: 'Second' }).waitFor();
  assert.deepEqual(await acts(page), [{ id: 'one', kind: 'leave' }]);

  // Held under the pointer: it stays, and its line is gone.
  await page.mouse.move(200, 75);
  await t.waitFor(async () => assert.equal(await page.locator('.alert-timer').count(), 0));
  await page.clock.runFor(30_000);
  assert.equal((await acts(page)).length, 1);
  // Close puts it aside at once.
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('alertdialog', { name: 'Third' }).waitFor();
  assert.deepEqual((await acts(page)).at(-1), { id: 'two', kind: 'leave' });
  // Escape does the same for a quiet alert: it is not dismissed.
  await page.mouse.move(200, 75);
  await page.clock.runFor(1600);
  await page.keyboard.press('Escape');
  await page.getByRole('alertdialog').waitFor({ state: 'hidden' });
  assert.deepEqual((await acts(page)).at(-1), { id: 'three', kind: 'leave' });
});

// ---- The packaged desktop pages ----

async function desktopContext(t, viewport, bundle = windowsBundle) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport, timezoneId: 'America/Chicago', locale: 'en-US' });
  t.after(() => context.close());
  const transport = await interceptDevelopment(context, t, windowsEntry, windowsOrigin);
  await context.route(windowsEntry + '**', route => {
    const path = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    const body = bundle.get(path);
    if (!body) return route.abort();
    return route.fulfill({ body: typeof body === 'string' ? body : Buffer.from(body), contentType: path.endsWith('.js') ? 'text/javascript'
      : path.endsWith('.css') ? 'text/css' : path.endsWith('.woff2') ? 'font/woff2' : 'text/html' });
  });
  await context.route(windowsOrigin + '/api/query', route => route.fulfill({ json: { status: 'success',
    value: { _id: 'personal-workspace', publicId: 'personal-public', ownerId: transport.nativeGrant.userId } } }));
  return { context, transport };
}

test('the Windows app silences its native side while signed out, hands over the workspace’s reminders once signed in, and opens a reminder from an alert', async t => {
  const { context, transport } = await desktopContext(t, { width: 1280, height: 800 });
  const dueAt = at('2026-12-02T23:00:00Z');
  transport.dueReminders = args => {
    // The planner's own pages ask what is due now. The alerts ask once for everything that is open.
    if (args.limit !== 100) return [];
    assert.deepEqual(args, { workspaceId: 'personal-workspace', asOf: 8_640_000_000_000_000 - 1, limit: 100 });
    return [{ publicId: 'r-dentist', title: 'Leave for the dentist', dueAt, timezone: 'America/Chicago', revision: 2, state: 'pending', priority: 'high',
      dormant: false, occurrence: { publicId: 'o-dentist', reminderPublicId: 'r-dentist', reminderRevision: 2, dueAt, triggerAt: dueAt,
        timezone: 'America/Chicago', state: 'pending', deliveryState: 'disabled' } }];
  };
  const native = { requests: [], actions: [], state: { enabled: true, sound: 'default', autostart: false } };
  let saved = false;
  await context.exposeFunction('invokeOwner', (command, args) => {
    switch (command) {
      case 'windows_alerts':
        native.requests.push(args);
        if (args.action === 'take') return { actions: native.actions };
        if (args.action === 'settle') { native.actions = native.actions.filter(action => !JSON.parse(args.payload).includes(action.key)); return null; }
        if (args.action === 'state') return native.state;
        return null;
      case 'windows_window': return false;
      case 'windows_capture_ready': return false;
      case 'windows_take_task_link': return null;
      case 'windows_pending_capture_read': return null;
      case 'local_resume': return saved ? 'authenticated' : 'signed-out';
      case 'windows_sign_in': saved = true; return 'authenticated';
      case 'windows_session_owner': return transport.nativeGrant.userId;
      case 'local_access': return transport.nativeGrant.accessToken;
      default: throw new Error('Unexpected native command ' + command);
    }
  });
  await context.addInitScript(markerOrigin => {
    globalThis.__KLAXON_NATIVE_OWNER_SESSION__ = Object.freeze({ origin: markerOrigin, platform: 'windows' });
    globalThis.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } }, invoke: globalThis.invokeOwner,
    };
  }, windowsOrigin);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'runtime errors'));
  page.setDefaultTimeout(5000);
  await page.goto(windowsEntry + '#/board');
  await page.getByLabel('Password').waitFor();
  const synced = () => native.requests.filter(request => request.action === 'sync').map(request => JSON.parse(request.payload));
  // No saved session: this device is signed out, so nothing may ring.
  await t.waitFor(() => assert.deepEqual(synced(), [{ scope: null }]));

  await page.getByLabel('Username').fill('test-owner');
  await page.getByLabel('Password').fill('inert-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('region', { name: 'Board', exact: true }).waitFor();
  await t.waitFor(() => assert.equal(synced().length, 2));
  assert.deepEqual(synced()[1], { scope: 'test-user/personal-workspace', workspace: 'personal-public', items: [
    { id: 'o-dentist', reminder: 'r-dentist', revision: 2, title: 'Leave for the dentist', priority: 'high', at: dueAt, repeats: false }] });

  // The alert's Open, answered while the planner showed the Board: the planner goes to that reminder.
  native.actions.push({ key: '00000000-0000-4000-8000-000000000001', scope: 'test-user/personal-workspace', reminder: 'r-dentist',
    occurrence: 'o-dentist', revision: 2, at: dueAt, repeats: false, kind: 'open' });
  await page.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('klaxon-native-alerts')));
  await page.waitForFunction(() => globalThis.location.hash === '#/reminders/r-dentist');
  await page.getByRole('heading', { level: 1, name: 'Reminders', exact: true }).waitFor();
  await t.waitFor(() => assert.deepEqual(native.actions, []));

  // Settings has the device's alerts on the computer's page and, in a narrow window, its own row.
  await page.evaluate(() => { globalThis.location.hash = '#/settings'; });
  await page.getByRole('switch', { name: 'Alert on this device' }).waitFor();
  assert.equal(await page.getByRole('switch', { name: 'Start Klaxon when I sign in to Windows' }).isChecked(), false);
  await shot(page, 'alert-settings-windows.png');
  await page.setViewportSize({ width: 420, height: 760 });
  const row = page.getByRole('button', { name: 'Reminder alerts', exact: true });
  await row.waitFor();
  assert.match(await row.textContent(), /Reminder alerts\s*On/);
  await row.click();
  await page.getByRole('heading', { level: 1, name: 'Reminder alerts', exact: true }).waitFor();
  await page.getByRole('switch', { name: 'Alert on this device' }).waitFor();
  await shot(page, 'alert-settings-windows-phone.png');
});

for (const [platform, commandName] of [['windows', 'windows_alert'], ['linux', 'linux_alert']]) {
  test(platform + ' alert window shows only the alert with no sign-in, planner or connection', async t => {
    const { context, transport } = await desktopContext(t, { width: 480, height: 260 }, platform === 'linux' ? linuxBundle : windowsBundle);
    const commands = [];
    await context.exposeFunction('invokeAlert', (command, args) => {
      commands.push(command);
      if (command !== commandName) throw new Error('Unexpected native command ' + command);
      return args.action === 'current' ? { id: 'o-dentist', title: 'Leave for the dentist', level: 'normal', at: Date.parse('2026-12-02T23:00:00Z'),
        repeats: false, waiting: 0 } : null;
    });
    // The alert window has no owner marker: the native side gives that to the main window alone.
    await context.addInitScript(() => {
      globalThis.__TAURI_INTERNALS__ = { metadata: { currentWindow: { label: 'alert-3' }, currentWebview: { label: 'alert-3' } }, invoke: globalThis.invokeAlert };
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    t.after(() => assert.deepEqual(errors, [], 'runtime errors'));
    page.setDefaultTimeout(5000);
    await page.goto(windowsEntry);
    await page.getByRole('alertdialog', { name: 'Leave for the dentist' }).waitFor();
    assert.equal(await page.getByLabel('Password').count(), 0);
    assert.equal(await page.getByRole('group', { name: 'Window', exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await page.getByRole('alertdialog').waitFor({ state: 'hidden' });
    assert.deepEqual([...new Set(commands)], [commandName]);
    assert.equal(transport.httpRequests, 0);
    assert.equal(transport.sockets.size, 0);

    // Any other label, or the main window's, is not an alert window.
    for (const label of ['alert', 'alert-x', 'main']) {
      const other = await context.newPage();
      await other.addInitScript(name => {
        globalThis.__TAURI_INTERNALS__.metadata = { currentWindow: { label: name }, currentWebview: { label: name } };
      }, label);
      await other.goto(windowsEntry);
      await other.getByRole('heading', { level: 1, name: 'Klaxon', exact: true }).waitFor();
      assert.equal(await other.getByRole('alertdialog').count(), 0);
      await other.close();
    }
  });
}

const morning = { day: '2026-12-02', ready: true, notBefore: at('2026-12-02T13:00:00Z'),
  expiresAt: at('2026-12-03T06:00:00Z'), nextMorning: at('2026-12-03T13:00:00Z') };

test('a daily briefing reaches the phone independently of reminders and only its matching tap opens Dot', async t => {
  const page = await open(t, androidQuery('scheduler', allowed));
  await t.waitFor(async () => assert.ok((await plans(page)).at(-1)?.check));
  const previous = (await plans(page)).at(-1);
  await page.evaluate(value => {
    globalThis.fixture.briefing = value;
    globalThis.fixture.redeliver();
  }, morning);
  await t.waitFor(async () => assert.deepEqual((await plans(page)).at(-1), { ...previous, briefing: morning }));
  const tap = async (key, scope, expiresAt) => {
    await page.evaluate(value => { globalThis.fixture.native.openBriefing = value; }, { key, scope, expiresAt });
    await wake(page);
    await t.waitFor(async () => assert.ok((await settled(page)).includes(key)));
  };
  await tap('old', 'u/w', morning.notBefore);
  await tap('other', 'u/work', morning.expiresAt);
  assert.deepEqual(await fixture(page, () => globalThis.fixture.opened), []);
  await tap('today', 'u/w', morning.expiresAt);
  await wake(page);
  assert.deepEqual(await fixture(page, () => globalThis.fixture.opened), ['dot']);
  assert.deepEqual(await writes(page), []);
});

test('a published briefing shows once on an enabled desktop and its button opens Dot', async t => {
  const page = await open(t, 'view=scheduler');
  await t.waitFor(async () => assert.equal((await plans(page)).length, 1));
  const publish = () => page.evaluate(value => {
    globalThis.fixture.briefing = value;
    globalThis.fixture.redeliver();
  }, morning);
  await publish();
  const read = page.getByRole('button', { name: 'Read in Dot' });
  await read.click();
  assert.deepEqual(await fixture(page, () => globalThis.fixture.opened), ['dot']);
  await publish();
  await read.waitFor({ state: 'hidden' });
  assert.equal((await plans(page)).length, 1);
});

test('daily briefing notifications have a separate switch on the phone', async t => {
  const page = await open(t, androidQuery('settings', allowed), { viewport: { width: 360, height: 740 } });
  const switcher = page.getByRole('switch', { name: 'Notify when ready' });
  await switcher.uncheck();
  await t.waitFor(async () => assert.deepEqual(await fixture(page, () => globalThis.fixture.native.sets), [{ briefings: false }]));
  assert.ok(await page.getByRole('switch', { name: 'Alert on this device' }).isChecked());
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 360);
});

test('an empty reminder list still gets a daily brief, and only an opted-in phone asks for permission', async t => {
  for (const briefings of [true, false]) {
    const page = await open(t, androidQuery('scheduler', { ...allowed, notifications: 'unasked', briefings }, '&empty'));
    await t.waitFor(async () => assert.ok((await plans(page)).at(-1)?.check));
    assert.deepEqual(await fixes(page), []);
    await page.evaluate(value => {
      globalThis.fixture.briefing = value;
      globalThis.fixture.redeliver();
    }, morning);
    await t.waitFor(async () => assert.deepEqual((await plans(page)).at(-1)?.briefing, morning));
    assert.deepEqual((await plans(page)).at(-1).items, []);
    assert.deepEqual(await fixes(page), briefings ? ['notifications'] : []);
    assert.deepEqual(await writes(page), []);
  }
});

test('desktop waits for the morning, refreshes the date at midnight and stays quiet while reading Dot', async t => {
  for (const reading of [true, false]) {
    const page = await open(t, 'view=scheduler' + (reading ? '&reading' : ''), { clock: 'advance' });
    await t.waitFor(async () => assert.equal((await plans(page)).length, 1));
    await page.evaluate(value => {
      const now = Date.now();
      globalThis.fixture.briefing = { ...value, notBefore: now + 60_000, expiresAt: now + 180_000 };
      globalThis.fixture.redeliver();
    }, morning);
    const read = page.getByRole('button', { name: 'Read in Dot' });
    await page.clock.fastForward(55_000);
    assert.equal(await read.count(), 0);
    await page.clock.fastForward(6_000);
    await t.waitFor(async () => assert.equal(await page.evaluate(() => globalThis.localStorage.getItem('klaxon.briefing.v1.u/w')), morning.day));
    assert.equal(await read.count(), reading ? 0 : 1);
    await page.clock.fastForward(121_000);
    await t.waitFor(async () => assert.equal(await fixture(page, () =>
      globalThis.fixture.queries.filter(q => q.name === 'alertKeys:briefing').length), 2));
    assert.equal(await read.count(), 0);
    assert.equal((await plans(page)).length, 1);
  }
});
