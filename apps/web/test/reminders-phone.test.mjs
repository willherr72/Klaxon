import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const origin = 'https://reminders-phone.test';
const appPath = '/klaxon/';
// Wednesday afternoon in the planner's time zone (America/Chicago, six hours behind UTC in December).
const wednesday = '2026-12-02T22:30:00Z';
const hour = 3_600_000;
let browser;
let assets;

before(async () => {
  const scratch = await mkdtemp(join(webRoot, '.verification-reminders-phone-'));
  try {
    await Promise.all([
      writeFile(join(scratch, 'index.html'), `<!doctype html><html lang="en"><head>
        <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Reminders</title><style>body { margin: 0 }</style></head>
        <body><div id="app"></div><script type="module" src="./main.js"></script></body></html>`),
      writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
        import '../src/planner-shell/planner-shell.css';
        import Fixture from './Fixture.svelte';
        mount(Fixture, { target: document.querySelector('#app') });`),
      writeFile(join(scratch, 'Fixture.svelte'), `<script>
        import { getFunctionName } from 'convex/server';
        import { ConvexError } from 'convex/values';
        import RemindersPhone from '../src/reminders/RemindersPhone.svelte';
        const params = new URLSearchParams(location.search);
        const scenario = params.get('scenario') ?? 'data';
        let linked = $state(params.get('linked') ?? undefined);
        const at = text => Date.parse(text);
        const day = 86_400_000;
        const row = (publicId, title, dueAt, fields = {}) =>
          ({ publicId, title, dueAt: at(dueAt), timezone: 'America/Chicago', revision: 3, state: 'pending', priority: 'normal', ...fields });
        // The approved artboard's reminders, plus a finished one that must not show.
        let store = scenario === 'empty' ? [] : [
          row('r-old', 'Book the movers', '2026-11-20T15:00:00Z', { state: 'completed' }),
          row('r-taxes', 'Pay quarterly taxes', '2026-12-01T15:00:00Z', { state: 'snoozed', snoozeUntil: at('2026-12-15T15:00:00Z') }),
          row('r-permit', 'Renew parking permit', '2026-12-02T15:00:00Z', { state: 'fired' }),
          row('r-status', 'Send weekly status to team', '2026-12-02T22:25:00Z', { revision: 5, recurrence: { kind: 'weekly', weekdays: [2] } }),
          row('r-dentist', 'Leave for the dentist', '2026-12-02T23:00:00Z'),
          row('r-recycling', 'Take out recycling', '2026-12-03T14:00:00Z', { recurrence: { kind: 'weekly', weekdays: [3] } }),
          row('r-entra', 'Ask IT about the Entra approval', '2026-12-04T20:00:00Z', { taskPublicId: 't-entra' }),
        ];
        const open = item => ['pending', 'snoozed', 'fired'].includes(item.state);
        const trigger = item => item.snoozeUntil ?? item.dueAt;
        // As the server does: an open reminder carries its current occurrence.
        const visible = item => ({ ...item, dormant: false, occurrence: open(item) ? { publicId: 'o-' + item.publicId + '-' + item.revision,
          reminderPublicId: item.publicId, reminderTitle: item.title, reminderRevision: item.revision, dueAt: item.dueAt, triggerAt: trigger(item),
          timezone: item.timezone, state: item.state, deliveryState: 'scheduled', updatedAt: item.dueAt + item.revision } : null });
        const listed = () => store.toSorted((a, b) => a.dueAt - b.dueAt).map(visible);
        // Times a reminder was due that are closed: answered, missed, or replaced by a snooze. The reminder behind the
        // last one has been deleted.
        const was = (publicId, reminderPublicId, reminderTitle, dueAt, state, fields = {}) => ({ publicId, reminderPublicId, reminderTitle,
          reminderRevision: 1, dueAt: at(dueAt), triggerAt: at(dueAt), timezone: 'America/Chicago', state, deliveryState: 'accepted_by_provider',
          updatedAt: at(dueAt), ...fields });
        let closed = scenario === 'empty' ? [] : [
          was('o-taxes-first', 'r-taxes', 'Pay quarterly taxes', '2026-12-01T15:00:00Z', 'cancelled'),
          was('o-water', 'r-water', 'Water the plants', '2026-11-30T15:00:00Z', 'dismissed'),
          was('o-status-missed', 'r-status', 'Send weekly status to team', '2026-11-25T22:25:00Z', 'fired',
            { rolledOverAt: at('2026-11-26T22:25:00Z'), deliveryState: 'failed' }),
          was('o-movers', 'r-old', 'Book the movers', '2026-11-20T15:00:00Z', 'completed'),
          was('o-gym', 'r-gym', 'Cancel the gym trial', '2026-11-18T15:00:00Z', 'cancelled'),
          // Never came due, so never history: the dentist reminder was first set for noon and moved the day before,
          // and renaming the recycling reminder replaced its occurrence for the same time.
          was('o-dentist-noon', 'r-dentist', 'Leave for the dentist', '2026-12-02T18:00:00Z', 'cancelled', { updatedAt: at('2026-12-01T20:00:00Z') }),
          was('o-recycling-renamed', 'r-recycling', 'Recycling', '2026-12-03T14:00:00Z', 'cancelled', { updatedAt: at('2026-12-01T20:00:00Z') }),
        ];
        // As the server orders them: the latest due time first.
        const occurrences = () => [...store.filter(open).map(item => visible(item).occurrence), ...closed]
          .toSorted((a, b) => b.dueAt - a.dueAt || a.publicId.localeCompare(b.publicId));
        const place = row => String(1e15 - row.dueAt) + ' ' + row.publicId;
        const responses = {
          'planning:getPreferences': () => ({ timezone: 'America/Chicago', revision: 2, publicId: 'prefs' }),
          'reminders:due': args => scenario === 'error' ? new ConvexError({ code: 'INTERNAL' })
            : scenario === 'signed-out' ? new ConvexError('UNAUTHENTICATED')
            : { items: store.filter(item => open(item) && trigger(item) <= args.asOf).toSorted((a, b) => trigger(a) - trigger(b))
              .map(item => ({ ...visible(item), overdue: trigger(item) < args.asOf })), partial: false },
          // Paged: one reminder to a page, oldest due time first, so the finished one fills the first page.
          // As on the server, a cursor is a place in that order (the due time it follows), not a count of rows, and a
          // page given an end cursor holds everything up to that place.
          'reminders:list': args => {
            if (scenario !== 'paged') return { page: listed(), isDone: true, continueCursor: 'end' };
            const { cursor, endCursor } = args.paginationOpts;
            fixture.listed.push({ cursor, endCursor });
            const rest = listed().filter(item => cursor === null || item.dueAt > Number(cursor));
            if (endCursor !== undefined) return { page: rest.filter(item => item.dueAt <= Number(endCursor)), isDone: false, continueCursor: endCursor };
            return { page: rest.slice(0, 1), isDone: rest.length <= 1, continueCursor: String(rest[0]?.dueAt ?? cursor) };
          },
          'reminders:get': args => { const found = store.find(item => item.publicId === args.publicId); return found ? visible(found) : null; },
          // Paged three to a page in the paged scenario, with cursors that are places in the order, as for the list.
          'reminders:history': args => {
            fixture.historyReads++;
            if (scenario === 'history-error' && fixture.historyReads === 1) return new ConvexError({ code: 'INTERNAL' });
            if (scenario !== 'history-paged') return { page: occurrences(), isDone: true, continueCursor: 'end' };
            const { cursor, endCursor } = args.paginationOpts;
            const rest = occurrences().filter(row => cursor === null || place(row) > cursor);
            if (endCursor !== undefined) return { page: rest.filter(row => place(row) <= endCursor), isDone: false, continueCursor: endCursor };
            return { page: rest.slice(0, 3), isDone: rest.length <= 3, continueCursor: rest.length ? place(rest[Math.min(rest.length, 3) - 1]) : cursor };
          },
          'delivery:status': () => ({ available: true, enabled: true, grantRevision: 1,
            device: scenario === 'unset' ? null : { publicId: 'sub-1', revision: 1, permission: 'granted', active: true } }),
          'delivery:history': () => ({ page: [], isDone: true, continueCursor: 'end' }),
          'tasks:get': args => ({ publicId: args.publicId, title: 'Entra approval', status: 'ready', revision: 1 }),
          'organization:search': () => ({ tasks: [] }),
        };
        // This browser has allowed notifications, as the artboard's "On" assumes.
        Object.defineProperty(window, 'Notification', { configurable: true, value: { permission: 'granted' } });
        let subscriptions = [];
        const deliver = entry => {
          if (scenario === 'offline-cold' || !subscriptions.includes(entry)) return;
          const value = responses[entry.name]?.(entry.args);
          if (value instanceof Error) entry.fail(value);
          else if (value !== undefined) entry.receive(value);
        };
        const change = (publicId, fields) => {
          store = store.map(item => item.publicId === publicId ? { ...item, ...fields, revision: item.revision + 1 } : item);
        };
        const fixture = globalThis.fixture = { writes: [], opened: [], closedLinked: 0, signedOut: 0, dirty: false, listed: [], historyReads: 0 };
        // An answer closes the occurrence it was given to; a snooze closes it as cancelled and opens another.
        const close = (item, state) => { closed = [...closed, { ...visible(item).occurrence, state, updatedAt: Date.now() }]; };
        const client = {
          connectionState: () => ({ isWebSocketConnected: true, connectionCount: 1 }),
          onUpdate(query, args, receive, fail) {
            const entry = { name: getFunctionName(query), args, receive, fail };
            subscriptions.push(entry);
            queueMicrotask(() => deliver(entry));
            const stop = () => { subscriptions = subscriptions.filter(other => other !== entry); };
            stop.getCurrentValue = () => undefined;
            return stop;
          },
          async mutation(reference, args) {
            const name = getFunctionName(reference);
            fixture.writes.push({ name, args });
            if (scenario === 'conflict' && fixture.writes.length === 1) throw new ConvexError({ code: 'REVISION_CONFLICT', currentRevision: 9 });
            const current = store.find(item => item.publicId === args.publicId);
            if (name === 'reminders:create') {
              store = [...store, row('r-new-' + fixture.writes.length, args.reminder.title, new Date(args.reminder.dueAt).toISOString(),
                { revision: 1, recurrence: args.reminder.recurrence })];
            }
            else if (name === 'reminders:remove') store = store.filter(item => item !== current);
            else if (name === 'reminders:complete') { close(current, 'completed'); change(args.publicId, { state: 'completed' }); }
            // Dismissing a repeating reminder moves it to its next time.
            else if (name === 'reminders:dismiss') {
              close(current, 'dismissed');
              change(args.publicId, current.recurrence ? { dueAt: current.dueAt + 7 * day, state: 'pending' } : { state: 'dismissed' });
            }
            else if (name === 'reminders:snooze') { close(current, 'cancelled'); change(args.publicId, { state: 'snoozed', snoozeUntil: args.snoozeUntil }); }
            else if (name === 'reminders:update') change(args.publicId, args.patch);
            subscriptions.slice().forEach(deliver);
            return { workspacePublicId: 'personal', targetPublicId: args.publicId ?? 'r-new-' + fixture.writes.length, revision: 1, activityEventId: 'event' };
          },
        };
      </script>
      {#snippet content()}
        {#key linked}
          <RemindersPhone {client} userId="u" workspaceId="w" workspacePublicId="personal"
            connectionCount={scenario.startsWith('offline') ? undefined : 1} initialReminderPublicId={linked}
            onCloseLinkedReminder={() => { fixture.closedLinked++; linked = undefined; }} onOpenTask={id => fixture.opened.push(id)}
            onDirtyChange={dirty => { fixture.dirty = dirty; }} onUnauthenticated={() => fixture.signedOut++} onWorkspaceUnavailable={() => {}} />
        {/key}
      {/snippet}
      {#if params.get('frame') === 'desktop'}
        <!-- The app's desktop frame: the top bar on the window chrome and the page in the rounded panel. -->
        <div class="planner-shell" data-planner-theme={params.get('theme') ?? 'dark'}>
          <div class="planner-workspace">
            <header class="planner-header">
              <span class="planner-brand planner-header-brand">Klaxon</span>
              <div class="planner-topnav" style="flex: 1"><nav aria-label="Planner"><div class="planner-links">
                {#each ['Board', 'Tasks', 'Calendar', 'Notes', 'Reminders', 'Dot'] as name (name)}
                  <a href={'#/' + name.toLowerCase()} aria-current={name === 'Reminders' ? 'page' : undefined}>{name}</a>
                {/each}
              </div></nav></div>
            </header>
            <main class="planner-main"><div class="planner-view"><div class="planner-page">{@render content()}</div></div></main>
          </div>
        </div>
      {:else}
        <div class="planner-shell" data-planner-theme="dark">
          <div class="planner-view">{@render content()}</div>
        </div>
      {/if}`),
    ]);
    const result = await build({
      root: scratch, base: './', configFile: false, plugins: [svelte()], logLevel: 'silent',
      build: { write: false, modulePreload: false },
    });
    assets = new Map(result.output.map(file => [posix.join(appPath, file.fileName), file.source ?? file.code]));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
});

after(async () => {
  await browser?.close();
});

async function open(t, { scenario = 'data', linked, time = wednesday, desktop, theme = 'dark' } = {}) {
  // The browser sits in another time zone than the planner: times must follow the planner's.
  const context = await browser.newContext({ viewport: desktop ?? { width: 390, height: 844 }, timezoneId: 'Europe/Berlin' });
  t.after(() => context.close());
  await context.route(`${origin}/**`, async route => {
    const { pathname } = new URL(route.request().url());
    const body = assets.get(pathname === appPath ? posix.join(appPath, 'index.html') : pathname);
    if (body === undefined) return route.fulfill({ status: 404, body: 'Not found' });
    const type = pathname.endsWith('.js') ? 'text/javascript' : pathname.endsWith('.css') ? 'text/css'
      : pathname.endsWith('.woff2') ? 'font/woff2' : 'text/html';
    return route.fulfill({ status: 200, contentType: type, body: typeof body === 'string' ? body : Buffer.from(body) });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.clock.setFixedTime(new Date(time));
  await page.goto(`${origin}${appPath}?scenario=${scenario}${linked ? `&linked=${linked}` : ''}${desktop ? `&frame=desktop&theme=${theme}` : ''}`);
  return page;
}

const writes = page => page.evaluate(() => globalThis.fixture.writes);
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const due = page => page.getByRole('list', { name: 'Due' }).getByRole('listitem');
const coming = page => page.getByRole('list', { name: 'Coming up' }).getByRole('listitem');
const focused = locator => locator.evaluate(element => globalThis.document.activeElement === element);

test('the page follows the mockup: counts, due cards with their answers, then what is coming up', async t => {
  const page = await open(t);
  await due(page).first().waitFor();
  assert.equal(await page.getByRole('heading', { level: 1 }).textContent(), 'Reminders');
  assert.equal(await page.locator('.kp-title p').textContent(), '2 due · 4 coming up');
  assert.deepEqual(await page.getByRole('heading', { level: 2 }).allTextContents(), ['Due', 'Coming up']);

  // Due: oldest first. Older than a quarter of an hour is overdue, in the warning colour; the finished reminder is nowhere.
  assert.deepEqual(await due(page).locator('.kp-card-title').allTextContents(), ['Renew parking permit', 'Send weekly status to team']);
  assert.deepEqual(await due(page).locator('.rp-line').allTextContents(), ['Overdue · today, 9:00 am', 'Now · repeats weekly']);
  assert.deepEqual(await due(page).locator('.rp-line').evaluateAll(lines => lines.map(line => line.dataset.tone)), ['warning', undefined]);
  assert.deepEqual(await due(page).first().getByRole('button').allTextContents(), ['Renew parking permit', 'Done', 'In 1 hour', 'Tomorrow', 'Custom…']);
  await button(page, 'Snooze “Send weekly status to team” until tomorrow').waitFor();

  // Coming up: soonest first, the time column as drawn and in words for a screen reader.
  assert.deepEqual(await coming(page).locator('.rp-when [aria-hidden]').allTextContents(), ['Today 5:00', 'Thu 8:00', 'Fri 2:00', 'Dec 15']);
  assert.deepEqual(await coming(page).locator('.rp-when .kp-sr').allTextContents(),
    ['today, 5:00 pm', 'tomorrow, 8:00 am', 'Fri, 2:00 pm', 'Dec 15, 9:00 am']);
  assert.deepEqual(await coming(page).locator('.kp-sub').allTextContents(), ['Once', 'Every week', 'Linked to a task', 'Snoozed from Dec 1']);
  assert.deepEqual(await coming(page).getByRole('button').evaluateAll(buttons => buttons.map(item => item.firstChild.textContent)),
    ['Leave for the dentist', 'Take out recycling', 'Ask IT about the Entra approval', 'Pay quarterly taxes']);
  assert.equal(await page.getByText('Book the movers').count(), 0);
  assert.match(await page.getByRole('button', { name: /^Notifications on this phone/ }).textContent(), /On\s*$/);

  // The mockup's sizes: a 44px add row, 106px cards, 36px buttons with a 44px touch target, 65px rows, a 52px last row.
  const height = async locator => (await locator.boundingBox()).height;
  assert.equal(await height(page.locator('.kp-add')), 44);
  assert.equal(await height(due(page).first()), 106);
  assert.equal(await height(coming(page).first()), 65);
  assert.deepEqual(await page.locator('.kp-nav').evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height)), [52, 52]);
  // The custom snooze is a 36px clock at the end of the row of answers: the three before it stay where they were.
  const answers = await due(page).first().locator('.kp-sm').evaluateAll(items => items.map(item => {
    const box = item.getBoundingClientRect();
    return [box.x, box.y, box.width];
  }));
  assert.deepEqual(answers.map(([, y]) => y), Array(4).fill(answers[0][1]));
  assert.equal(answers[0][0], 28);
  assert.equal(answers[3][2], 36);
  assert.ok(answers[3][0] + 36 <= 390 - 28, `the clock ends at ${answers[3][0] + 36}`);
  // History is one more row under the notifications row, which keeps its place at the end of the lists.
  const [notifications, history] = await page.locator('.kp-nav').evaluateAll(rows => rows.map(row => row.getBoundingClientRect().y));
  assert.equal(history - notifications, 60);
  assert.match(await page.locator('.kp-nav').last().textContent(), /^\s*History\s*Past reminders\s*$/);
  const done = button(page, 'Mark “Renew parking permit” done');
  const box = await done.boundingBox();
  assert.equal(box.height, 36);
  assert.equal(await done.evaluate((element, [x, y]) => [-21, 21].every(offset => element === globalThis.document.elementFromPoint(x, y + offset)),
    [box.x + box.width / 2, box.y + box.height / 2]), true);
  assert.equal((await page.locator('.kp-add').boundingBox()).x, 16);
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'reminders-phone.png') });
});

test('Done and both snoozes send the full page’s mutations, and the lists follow', async t => {
  const page = await open(t);
  const now = Date.parse(wednesday);
  await button(page, 'Mark “Renew parking permit” done').click();
  await page.getByText('Completed “Renew parking permit”').first().waitFor();
  await page.getByText('1 due · 4 coming up').waitFor();

  // An hour from now. The snoozed reminder moves to Coming up and says where it came from.
  await button(page, 'Snooze “Send weekly status to team” for 1 hour').click();
  await page.getByText('Snoozed “Send weekly status to team” until today, 5:30 pm').first().waitFor();
  await page.getByText('5 coming up').waitFor();
  assert.equal(await page.getByRole('heading', { level: 2, name: 'Due' }).count(), 0);
  assert.match(await coming(page).nth(1).textContent(), /^Today 5:30.*Send weekly status to teamSnoozed from 4:25 pm$/);

  const sent = await writes(page);
  assert.deepEqual(sent.map(entry => entry.name), ['reminders:complete', 'reminders:snooze']);
  assert.deepEqual({ ...sent[0].args, operationId: undefined }, { workspaceId: 'w', operationId: undefined, publicId: 'r-permit',
    expectedRevision: 3, occurrencePublicId: 'o-r-permit-3' });
  assert.match(sent[0].args.operationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual({ ...sent[1].args, operationId: undefined }, { workspaceId: 'w', operationId: undefined, publicId: 'r-status',
    expectedRevision: 5, occurrencePublicId: 'o-r-status-5', snoozeUntil: now + hour });

  // Tomorrow is 9:00 am tomorrow in the planner's time zone.
  const second = await open(t);
  await button(second, 'Snooze “Renew parking permit” until tomorrow').click();
  await second.getByText('Snoozed “Renew parking permit” until tomorrow, 9:00 am').first().waitFor();
  // Done on a repeating reminder keeps its schedule: it moves to next week instead of ending.
  await button(second, 'Mark “Send weekly status to team” done').click();
  await second.getByText('Done with “Send weekly status to team” until it repeats').first().waitFor();
  await second.getByText('6 coming up').waitFor();
  assert.equal(await second.locator('.kp-title p').textContent(), '6 coming up');
  const [snoozed, dismissed] = await writes(second);
  assert.equal(snoozed.name, 'reminders:snooze');
  assert.equal(snoozed.args.snoozeUntil, Date.parse('2026-12-03T15:00:00Z'));
  assert.equal(dismissed.name, 'reminders:dismiss');
  assert.deepEqual([dismissed.args.publicId, dismissed.args.expectedRevision, dismissed.args.occurrencePublicId], ['r-status', 5, 'o-r-status-5']);
  assert.match(await coming(second).filter({ hasText: 'Send weekly status to team' }).textContent(), /^Dec 9.*Every week$/);
});

test('a change made elsewhere first is explained, and nothing is written while offline', async t => {
  const page = await open(t, { scenario: 'conflict' });
  await button(page, 'Mark “Renew parking permit” done').click();
  await page.getByRole('alert').filter({ hasText: 'This reminder changed on another device. Try again.' }).waitFor();
  assert.equal(await due(page).count(), 2);

  const offline = await open(t, { scenario: 'offline' });
  await due(offline).first().waitFor();
  assert.equal(await offline.getByRole('textbox', { name: 'Remind me to' }).isDisabled(), true);
  for (const control of await due(offline).locator('.kp-sm').all()) assert.equal(await control.isDisabled(), true);
  // Reading still works: a reminder opens, with its changes switched off.
  await button(offline, 'Renew parking permit').click();
  const sheet = offline.getByRole('dialog', { name: 'Renew parking permit' });
  assert.equal(await button(sheet, 'Edit').isDisabled(), true);
  assert.equal(await button(sheet, 'Delete').isDisabled(), true);
  assert.deepEqual(await writes(offline), []);
});

test('the add row offers quick times once it has a title, and creates a one-time reminder', async t => {
  const page = await open(t);
  const field = page.getByRole('textbox', { name: 'Remind me to' });
  await due(page).first().waitFor();
  assert.equal(await field.getAttribute('placeholder'), 'Remind me to…');
  assert.equal(await page.getByRole('group', { name: 'When to remind you' }).count(), 0);
  await field.fill('  Call the dentist ');
  const times = page.getByRole('group', { name: 'When to remind you' });
  assert.deepEqual(await times.getByRole('button').allTextContents(), ['In 1 hour', 'This evening', 'Tomorrow', 'More options']);
  // Go on the keyboard moves to the choices instead of guessing a time.
  await field.press('Enter');
  assert.equal(await focused(button(times, 'In 1 hour')), true);
  assert.deepEqual(await writes(page), []);

  await button(times, 'This evening').click();
  await page.getByText('Added “Call the dentist” for today, 6:00 pm').first().waitFor();
  assert.equal(await field.inputValue(), '');
  assert.equal(await times.count(), 0);
  assert.match(await coming(page).nth(1).textContent(), /^Today 6:00.*Call the dentistOnce$/);
  let [created] = await writes(page);
  assert.equal(created.name, 'reminders:create');
  assert.deepEqual({ ...created.args, operationId: undefined }, { workspaceId: 'w', operationId: undefined,
    reminder: { title: 'Call the dentist', timezone: 'America/Chicago', dueAt: Date.parse('2026-12-03T00:00:00Z') } });

  // After 5 pm there is no evening left to offer.
  const late = await open(t, { time: '2026-12-02T23:10:20Z' });
  const lateField = late.getByRole('textbox', { name: 'Remind me to' });
  await due(late).first().waitFor();
  await lateField.fill('Water the plants');
  const lateTimes = late.getByRole('group', { name: 'When to remind you' });
  assert.deepEqual(await lateTimes.getByRole('button').allTextContents(), ['In 1 hour', 'Tomorrow', 'More options']);
  await button(lateTimes, 'In 1 hour').click();
  await late.getByText('Added “Water the plants” for today, 6:11 pm').first().waitFor();
  await lateField.fill('Pick up the parcel');
  await button(lateTimes, 'Tomorrow').click();
  await late.getByText('Added “Pick up the parcel” for tomorrow, 9:00 am').first().waitFor();
  // An hour ahead rounds up to the whole minute; tomorrow means 9:00 am.
  assert.deepEqual((await writes(late)).map(entry => entry.args.reminder.dueAt),
    [Date.parse('2026-12-03T00:11:00Z'), Date.parse('2026-12-03T15:00:00Z')]);

  // More options hands the title to the full editor in a sheet.
  await field.fill('Renew the passport');
  await button(times, 'More options').click();
  const sheet = page.getByRole('dialog', { name: 'New reminder' });
  const editor = sheet.getByRole('form', { name: 'New reminder' });
  assert.equal(await editor.getByRole('textbox', { name: 'Title' }).inputValue(), 'Renew the passport');
  assert.equal(await editor.getByRole('textbox', { name: 'Time zone' }).inputValue(), 'America/Chicago');
  await editor.getByLabel('Due date and time').fill('2026-12-20T08:30');
  await editor.getByLabel('Repeat').selectOption('daily');
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'reminders-phone-editor.png') });
  await button(editor, 'Save reminder').click();
  await page.getByText('Added “Renew the passport” for Dec 20, 8:30 am').first().waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal(await field.inputValue(), '');
  created = (await writes(page)).at(-1);
  assert.deepEqual(created.args.reminder, { title: 'Renew the passport', timezone: 'America/Chicago',
    dueAt: Date.parse('2026-12-20T14:30:00Z'), recurrence: { kind: 'daily' } });
});

test('on a phone the add row is a composer at the bottom of the screen, with its times above it and messages above both', async t => {
  const page = await open(t);
  await due(page).first().waitFor();
  const field = page.getByRole('textbox', { name: 'Remind me to' });
  const composer = page.locator('.bc');
  // Fixed to the bottom edge, full width: here there is no bottom bar, so it sits on the edge itself.
  assert.equal(await composer.evaluate(element => globalThis.getComputedStyle(element).position), 'fixed');
  const rest = await composer.boundingBox();
  assert.deepEqual(rest, { x: 0, y: 844 - 61, width: 390, height: 61 });
  assert.deepEqual(await page.locator('.kp-add').boundingBox(), { x: 16, y: 844 - 8 - 44, width: 358, height: 44 });
  // The page keeps room for it: at the end of the page the History row ends above it.
  await page.evaluate(() => globalThis.scrollTo(0, globalThis.document.documentElement.scrollHeight));
  const last = await page.locator('.kp-nav').last().boundingBox();
  assert.ok(last.y + last.height <= rest.y, `History ends at ${last.y + last.height}, under the composer at ${rest.y}`);
  await shot(page, 'reminders-composer-phone.png');

  // Typing grows it upwards: the times sit above the field, nearer the list, and the field stays where the thumb is.
  await field.fill('Call the dentist');
  const times = page.getByRole('group', { name: 'When to remind you' });
  const [timesBox, fieldBox] = [await times.boundingBox(), await page.locator('.kp-add').boundingBox()];
  assert.ok(timesBox.y + timesBox.height <= fieldBox.y, 'the times are above the field');
  assert.equal(fieldBox.y, 844 - 8 - 44);
  await shot(page, 'reminders-composer-times-phone.png');
  await button(times, 'Tomorrow').click();
  const toast = page.locator('.k-toast');
  // The live region repeats this text on the next frame. Measure the visible confirmation.
  const confirmation = toast.locator('span[aria-hidden="true"]');
  await confirmation.filter({ hasText: 'Added “Call the dentist” for tomorrow, 9:00 am' }).waitFor();
  assert.equal(await field.inputValue(), '');
  // The message shows above the composer, so the field can take the next reminder straight away.
  const [toastBox, after] = [await toast.boundingBox(), await composer.boundingBox()];
  assert.ok(toastBox.y + toastBox.height <= after.y, `the message ends at ${toastBox.y + toastBox.height}, the composer starts at ${after.y}`);
  await field.fill('Water the plants');
  await button(times, 'In 1 hour').click();
  await confirmation.filter({ hasText: 'Added “Water the plants” for today, 5:30 pm' }).waitFor();
  await shot(page, 'reminders-composer-added-phone.png');
});

test('a reminder opens in a sheet and closes back to its row', async t => {
  const page = await open(t);
  const row = page.getByRole('button', { name: /^Ask IT about the Entra approval/ });
  await row.waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);

  await row.click();
  const sheet = page.getByRole('dialog', { name: 'Ask IT about the Entra approval' });
  await sheet.getByText('Fri, 2:00 pm').waitFor();
  assert.deepEqual(await sheet.locator('dt').allTextContents(), ['Due', 'Repeat', 'Task']);
  assert.deepEqual(await sheet.locator('dd').allTextContents(), ['Fri, 2:00 pm', 'Once', 'Open linked task']);
  // Not due yet: no Done or snooze, only Edit and Delete.
  assert.deepEqual(await sheet.locator('.kp-sheet-body .rp-actions').getByRole('button').allTextContents(), ['Edit', 'Delete']);
  const box = await sheet.boundingBox();
  assert.ok(box.y > 0 && Math.round(box.y + box.height) === 844 && box.width === 390, `sheet at ${JSON.stringify(box)}`);
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'reminders-phone-sheet.png') });

  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal(await focused(row), true);
  await row.click();
  await button(sheet, 'Close').click();
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal(await focused(row), true);
  // A tap on the dimmed page closes the sheet too.
  await row.click();
  await sheet.waitFor();
  await page.mouse.click(195, 20);
  assert.equal(await page.getByRole('dialog').count(), 0);

  // The linked task opens after the sheet has closed, so the sheet cannot cover it.
  await row.click();
  await button(sheet, 'Open linked task').click();
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.opened), ['t-entra']);
  assert.equal(await page.getByRole('dialog').count(), 0);

  // A due reminder also takes its answers in the sheet.
  await button(page, 'Send weekly status to team').click();
  const dueSheet = page.getByRole('dialog', { name: 'Send weekly status to team' });
  assert.deepEqual(await dueSheet.locator('dd').allTextContents(), ['Now · repeats weekly', 'Weekly on Wednesday']);
  assert.deepEqual(await dueSheet.locator('.kp-sheet-body').getByRole('button').allTextContents(), ['Done', 'In 1 hour', 'Tomorrow', 'Custom…', 'Edit', 'Delete']);
  await button(dueSheet, 'Snooze “Send weekly status to team” for 1 hour').click();
  await page.getByText('Snoozed “Send weekly status to team” until today, 5:30 pm').first().waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal((await writes(page)).at(-1).name, 'reminders:snooze');
});

test('the sheet edits a reminder in the existing editor and deletes it after a confirmation', async t => {
  const page = await open(t);
  const row = page.getByRole('button', { name: /^Leave for the dentist/ });
  await row.click();
  const sheet = page.getByRole('dialog');
  await button(sheet, 'Edit').click();
  await page.getByRole('dialog', { name: 'Edit reminder' }).waitFor();
  const editor = sheet.getByRole('form', { name: 'Edit reminder' });
  // Nothing changed yet, so there is nothing to save.
  assert.equal(await button(editor, 'Save reminder').isDisabled(), true);
  await editor.getByRole('textbox', { name: 'Title' }).fill('Leave for the dentist early');
  assert.equal(await page.evaluate(() => globalThis.fixture.dirty), true);
  // Unsaved edits survive a stray tap outside the sheet.
  await page.mouse.click(195, 20);
  assert.equal(await editor.getByRole('textbox', { name: 'Title' }).inputValue(), 'Leave for the dentist early');
  await button(editor, 'Save reminder').click();
  await sheet.getByText('Saved “Leave for the dentist early”').first().waitFor();
  await page.getByRole('dialog', { name: 'Leave for the dentist early' }).waitFor();
  assert.equal(await page.evaluate(() => globalThis.fixture.dirty), false);
  const [updated] = await writes(page);
  assert.equal(updated.name, 'reminders:update');
  assert.deepEqual({ ...updated.args, operationId: undefined }, { workspaceId: 'w', operationId: undefined, publicId: 'r-dentist',
    expectedRevision: 3, patch: { title: 'Leave for the dentist early' } });

  // Cancel in the editor returns to the reminder without writing.
  await button(sheet, 'Edit').click();
  await button(sheet.getByRole('form', { name: 'Edit reminder' }), 'Cancel').click();
  await button(sheet, 'Delete').click();
  const confirmation = sheet.getByRole('group', { name: 'Delete reminder' });
  await confirmation.getByText('Delete this reminder? This cannot be undone.').waitFor();
  assert.equal(await focused(button(confirmation, 'Cancel')), true);
  assert.equal((await writes(page)).length, 1);
  await button(confirmation, 'Cancel').click();
  await button(sheet, 'Delete').click();
  await button(confirmation, 'Delete reminder').click();
  await page.getByText('Deleted “Leave for the dentist early”').first().waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  const removed = (await writes(page)).at(-1);
  assert.equal(removed.name, 'reminders:remove');
  // The reminder's revision moved on with the edit.
  assert.deepEqual({ ...removed.args, operationId: undefined }, { workspaceId: 'w', operationId: undefined, publicId: 'r-dentist', expectedRevision: 4 });
  await page.getByText('2 due · 3 coming up').waitFor();
});

test('a reminder named by the route opens at once, and closing it tells the app', async t => {
  const page = await open(t, { linked: 'r-taxes' });
  const sheet = page.getByRole('dialog', { name: 'Pay quarterly taxes' });
  await sheet.getByText('Snoozed until Dec 15, 9:00 am').waitFor();
  assert.deepEqual(await sheet.locator('dt').allTextContents(), ['Due', 'Was due', 'Repeat']);
  assert.deepEqual(await sheet.locator('dd').allTextContents(), ['Snoozed until Dec 15, 9:00 am', 'Yesterday, 9:00 am', 'Once']);
  await button(sheet, 'Close').click();
  assert.equal(await page.evaluate(() => globalThis.fixture.closedLinked), 1);
  assert.equal(await page.getByRole('dialog').count(), 0);
  await coming(page).first().waitFor();

  const missing = await open(t, { linked: 'r-gone' });
  await missing.getByRole('dialog', { name: 'Reminder' }).getByText('This reminder is no longer available.').waitFor();
  await missing.keyboard.press('Escape');
  await missing.waitForFunction(() => globalThis.fixture.closedLinked === 1);
});

test('the last row opens the notification settings for this phone', async t => {
  const page = await open(t);
  const row = page.getByRole('button', { name: /^Notifications on this phone/ });
  await row.getByText('On', { exact: true }).waitFor();
  assert.equal(await row.locator('.kp-sub').getAttribute('data-tone'), 'success');
  await row.click();
  const sheet = page.getByRole('dialog', { name: 'Notifications on this phone' });
  await sheet.getByRole('region', { name: 'Reminder delivery' }).getByText('Workspace Web Push').waitFor();
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'reminders-phone-notifications.png') });
  await button(sheet, 'Close').click();
  assert.equal(await focused(row), true);

  const unset = await open(t, { scenario: 'unset' });
  await unset.getByRole('button', { name: /^Notifications on this phone/ }).getByText('Not set up').waitFor();
});

test('a long list reads past finished reminders by itself, and on to its end as the end comes into reach', async t => {
  const page = await open(t, { scenario: 'paged' });
  // Page one holds only the finished reminder; pages three and four hold the two due reminders, which stay under Due.
  // The list fits on the screen, so each next page is read by itself, once, until there are no more.
  await page.getByText('2 due · 4 coming up').waitFor();
  assert.deepEqual(await coming(page).locator('.kp-sub').allTextContents(), ['Once', 'Every week', 'Linked to a task', 'Snoozed from Dec 1']);
  assert.equal(await button(page, 'Show more').count(), 0);
  assert.equal(await page.getByRole('status').filter({ hasText: 'Loading…' }).count(), 0);
  // Each page is asked for once at the end of the list; a page that is followed by another is then read up to where that
  // one starts, which is the same page kept live, not another load.
  const opened = (await page.evaluate(() => globalThis.fixture.listed)).filter(entry => entry.endCursor === undefined).map(entry => String(entry.cursor));
  assert.equal(opened.length, new Set(opened).size, `pages asked for more than once: ${opened}`);

  // A new reminder that falls inside an earlier page (an hour from now, between the dentist and the recycling) must
  // not push that page's last reminder out of sight: every page but the last is read up to where the next one starts.
  await page.getByRole('textbox', { name: 'Remind me to' }).fill('Call the plumber');
  await button(page, 'In 1 hour').click();
  await page.getByText('Added “Call the plumber” for today, 5:30 pm').first().waitFor();
  await page.getByText('2 due · 5 coming up').waitFor();
  assert.deepEqual(await coming(page).getByRole('button').evaluateAll(buttons => buttons.map(item => item.firstChild.textContent)),
    ['Leave for the dentist', 'Call the plumber', 'Take out recycling', 'Ask IT about the Entra approval', 'Pay quarterly taxes']);
  // Seven pages: the first six each end at the next one's start, and only the last is open-ended.
  const ends = new Map((await page.evaluate(() => globalThis.fixture.listed)).map(read => [read.cursor, read.endCursor]));
  const starts = [...ends.keys()];
  assert.equal(starts.length, 7);
  assert.deepEqual([...ends.values()], [...starts.slice(1), undefined]);
});

test('loading, offline, empty and failed reads say what is happening', async t => {
  const empty = await open(t, { scenario: 'empty' });
  await empty.getByText('No reminders yet.').waitFor();
  assert.equal(await empty.locator('.kp-title p').textContent(), 'Nothing due');
  assert.equal(await empty.getByRole('heading', { level: 2 }).count(), 0);

  const offline = await open(t, { scenario: 'offline-cold' });
  await offline.getByRole('status').filter({ hasText: 'Offline. Reminders load when you reconnect.' }).waitFor();
  assert.equal(await offline.getByRole('textbox', { name: 'Remind me to' }).isDisabled(), true);

  const failed = await open(t, { scenario: 'error' });
  await failed.getByRole('alert').filter({ hasText: 'Could not load reminders.' }).waitFor();

  const signedOut = await open(t, { scenario: 'signed-out' });
  await signedOut.waitForFunction(() => globalThis.fixture.signedOut === 1);
});

const snoozeSheet = page => page.getByRole('dialog', { name: 'Snooze reminder' });
const custom = (scope, title) => button(scope, `Snooze “${title}” until a time you choose`);

test('a custom snooze counts minutes from now, says where it ends, and checks what was typed', async t => {
  const page = await open(t);
  const now = Date.parse(wednesday);
  await custom(page, 'Renew parking permit').click();
  const sheet = snoozeSheet(page);
  const form = sheet.getByRole('form', { name: 'Snooze reminder' });
  // The form names the reminder it is about, and starts on half an hour.
  assert.match(await form.locator('.rp-snooze-what').textContent(), /^Renew parking permitOverdue · today, 9:00 am$/);
  assert.deepEqual(await form.getByRole('group', { name: 'Snooze by' }).getByRole('button').evaluateAll(items =>
    items.map(item => [item.textContent, item.getAttribute('aria-pressed')])), [['Minutes', 'true'], ['Date and time', 'false']]);
  const minutes = form.getByRole('spinbutton', { name: 'Minutes from now' });
  assert.equal(await minutes.inputValue(), '30');
  await form.getByText('Until today, 5:00 pm').waitFor();
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'reminders-phone-snooze.png') });

  // Nothing is sent for a number that is not a whole count of minutes within a week.
  for (const wrong of ['', '0', '-5', '1.5', '10081']) {
    await minutes.fill(wrong);
    await button(form, 'Snooze').click();
    await form.getByRole('alert').filter({ hasText: 'Enter a whole number of minutes from 1 to 10,080, which is a week.' }).waitFor();
    assert.equal(await focused(minutes), true);
    assert.equal(await minutes.getAttribute('aria-invalid'), 'true');
  }
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'reminders-phone-snooze-error.png') });
  assert.deepEqual(await writes(page), []);
  // Typing again clears the complaint and shows where the snooze would end.
  await minutes.fill('45');
  assert.equal(await form.getByRole('alert').count(), 0);
  await form.getByText('Until today, 5:15 pm').waitFor();
  await minutes.press('Enter');
  await page.getByText('Snoozed “Renew parking permit” until today, 5:15 pm').first().waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  const [sent] = await writes(page);
  assert.equal(sent.name, 'reminders:snooze');
  assert.deepEqual({ ...sent.args, operationId: undefined }, { workspaceId: 'w', operationId: undefined, publicId: 'r-permit',
    expectedRevision: 3, occurrencePublicId: 'o-r-permit-3', snoozeUntil: now + 45 * 60_000 });
  assert.match(await coming(page).filter({ hasText: 'Renew parking permit' }).textContent(), /^Today 5:15.*Snoozed from 9:00 am$/);

  // Cancel, Escape and a tap outside all leave the reminder as it was.
  await custom(page, 'Send weekly status to team').click();
  await button(snoozeSheet(page), 'Cancel').click();
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal(await focused(custom(page, 'Send weekly status to team')), true);
  await custom(page, 'Send weekly status to team').click();
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal((await writes(page)).length, 1);
});

test('a custom snooze takes a date and time in the planner’s time zone', async t => {
  const page = await open(t);
  await custom(page, 'Renew parking permit').click();
  const form = snoozeSheet(page).getByRole('form', { name: 'Snooze reminder' });
  await button(form, 'Date and time').click();
  // The browser is in Berlin; the field says whose clock it follows and starts an hour from now, on the quarter hour.
  const field = form.getByLabel('Date and time in America/Chicago');
  assert.equal(await field.inputValue(), '2026-12-02T17:30');
  assert.equal(await field.getAttribute('min'), '2026-12-02T16:30');
  await form.getByText('Until today, 5:30 pm').waitFor();
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'reminders-phone-snooze-time.png') });

  for (const [value, complaint] of [
    ['', 'Choose a date and a time.'],
    // Half past four is now; a snooze has to end later than that.
    ['2026-12-02T16:30', 'Choose a time that is still to come.'],
    ['2026-11-30T09:00', 'Choose a time that is still to come.'],
    // Chicago's clocks go from 2:00 to 3:00 on 14 March 2027.
    ['2027-03-14T02:30', 'The clocks skip that time on that day. Choose another time.'],
  ]) {
    await field.fill(value);
    await button(form, 'Snooze').click();
    await form.getByRole('alert').filter({ hasText: complaint }).waitFor();
  }
  assert.deepEqual(await writes(page), []);

  await field.fill('2026-12-04T08:15');
  await form.getByText('Until Fri, 8:15 am').waitFor();
  await button(form, 'Snooze').click();
  await page.getByText('Snoozed “Renew parking permit” until Fri, 8:15 am').first().waitFor();
  const [sent] = await writes(page);
  assert.equal(sent.name, 'reminders:snooze');
  assert.equal(sent.args.snoozeUntil, Date.parse('2026-12-04T14:15:00Z'));
  // The hour the clocks repeat means the first of the two: 1:30 am on 7 November 2027 is still daylight time.
  await custom(page, 'Send weekly status to team').click();
  await button(form, 'Date and time').click();
  await field.fill('2027-11-07T01:30');
  await button(form, 'Snooze').click();
  await page.getByText('Snoozed “Send weekly status to team” until Nov 7, 2027, 1:30 am').first().waitFor();
  assert.equal((await writes(page)).at(-1).args.snoozeUntil, Date.parse('2027-11-07T06:30:00Z'));
});

test('a custom snooze opens from the reminder’s sheet too, and a change made elsewhere is explained in it', async t => {
  const page = await open(t, { scenario: 'conflict' });
  await button(page, 'Renew parking permit').click();
  const reminder = page.getByRole('dialog', { name: 'Renew parking permit' });
  await custom(reminder, 'Renew parking permit').click();
  const sheet = snoozeSheet(page);
  const form = sheet.getByRole('form', { name: 'Snooze reminder' });
  // Cancel goes back to the reminder it came from.
  await button(form, 'Cancel').click();
  await button(reminder, 'Edit').waitFor();
  await custom(reminder, 'Renew parking permit').click();
  await button(form, 'Snooze').click();
  // The server refuses the first write: the form stays, says why, and can be sent again.
  await sheet.getByRole('alert').filter({ hasText: 'This reminder changed on another device. Try again.' }).waitFor();
  assert.equal(await form.getByRole('spinbutton', { name: 'Minutes from now' }).inputValue(), '30');
  await button(form, 'Snooze').click();
  await page.getByText('Snoozed “Renew parking permit” until today, 5:00 pm').first().waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.deepEqual((await writes(page)).map(entry => entry.name), ['reminders:snooze', 'reminders:snooze']);

  // A 320px phone has no room for a fourth answer on the card, which keeps its height; the sheet still offers it.
  const narrow = await open(t);
  await narrow.setViewportSize({ width: 320, height: 700 });
  await due(narrow).first().waitFor();
  assert.equal((await due(narrow).first().boundingBox()).height, 106);
  assert.equal(await custom(due(narrow).first(), 'Renew parking permit').isVisible(), false);
  await button(narrow, 'Renew parking permit').click();
  await custom(narrow.getByRole('dialog', { name: 'Renew parking permit' }), 'Renew parking permit').click();
  await snoozeSheet(narrow).getByRole('spinbutton', { name: 'Minutes from now' }).waitFor();
  // At 360px, a common phone width, the clock still fits the one line.
  const common = await open(t);
  await common.setViewportSize({ width: 360, height: 780 });
  await due(common).first().waitFor();
  assert.equal((await due(common).first().boundingBox()).height, 106);
  assert.equal(await custom(due(common).first(), 'Renew parking permit').isVisible(), true);

  // Offline, the choice is switched off with the other answers.
  const offline = await open(t, { scenario: 'offline' });
  await due(offline).first().waitFor();
  assert.equal(await custom(offline, 'Renew parking permit').isDisabled(), true);
});

const historyRows = page => page.getByRole('list', { name: 'Past reminders' }).getByRole('listitem');
const openHistory = async page => {
  await page.getByRole('button', { name: /^History/ }).click();
  await page.getByRole('heading', { level: 1, name: 'History', exact: true }).waitFor();
};

test('History lists each time a reminder was due and what became of it, latest first', async t => {
  const page = await open(t);
  await due(page).first().waitFor();
  await openHistory(page);
  // History takes the page's place: one heading, with the way back above it.
  assert.equal(await focused(page.getByRole('heading', { level: 1 })), true);
  assert.deepEqual(await page.getByRole('heading').allTextContents(), ['History']);
  assert.equal(await page.locator('.kp-title p').textContent(), 'Past reminders, latest first');
  await historyRows(page).first().waitFor();
  // What is not due yet is left to Coming up, with what was moved or renamed before its time. A snoozed reminder is
  // one line, not the occurrence its snooze replaced too.
  assert.deepEqual(await historyRows(page).locator('.kp-row-main').evaluateAll(rows => rows.map(row => row.firstChild.textContent)), [
    'Send weekly status to team', 'Renew parking permit', 'Pay quarterly taxes', 'Water the plants', 'Send weekly status to team',
    'Book the movers', 'Cancel the gym trial']);
  assert.deepEqual(await historyRows(page).locator('.kp-sub').allTextContents(), [
    'Not answered yet', 'Not answered yet', 'Snoozed until Dec 15, 9:00 am', 'Dismissed', 'Not answered · notification failed', 'Done', 'Cancelled']);
  assert.deepEqual(await historyRows(page).locator('.kp-sub').evaluateAll(lines => lines.map(line => line.dataset.tone)),
    ['warning', 'warning', undefined, undefined, undefined, undefined, undefined]);
  // The same time column as Coming up: the day and time within a week, then the date; in words for a screen reader.
  assert.deepEqual(await historyRows(page).locator('.rp-when [aria-hidden]').allTextContents(),
    ['Today 4:25', 'Today 9:00', 'Tue 9:00', 'Mon 9:00', 'Nov 25', 'Nov 20', 'Nov 18']);
  assert.deepEqual(await historyRows(page).locator('.rp-when .kp-sr').allTextContents(), ['today, 4:25 pm', 'today, 9:00 am',
    'yesterday, 9:00 am', 'Mon, 9:00 am', 'Nov 25, 4:25 pm', 'Nov 20, 9:00 am', 'Nov 18, 9:00 am']);
  assert.equal((await historyRows(page).first().boundingBox()).height, 65);
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'reminders-phone-history.png') });

  // A line opens its reminder. Answering it there changes the line, and the sheet closes back to it.
  const permit = page.getByRole('button', { name: /^Renew parking permit/ });
  await permit.click();
  const sheet = page.getByRole('dialog', { name: 'Renew parking permit' });
  await button(sheet, 'Mark “Renew parking permit” done').click();
  await page.getByText('Completed “Renew parking permit”').first().waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.match(await historyRows(page).nth(1).textContent(), /Renew parking permitDone$/);
  assert.equal(await focused(permit), true);
  // A reminder that was deleted since still has its line; opening it says so.
  await page.getByRole('button', { name: /^Cancel the gym trial/ }).click();
  await page.getByRole('dialog', { name: 'Reminder' }).getByText('This reminder is no longer available.').waitFor();
  await page.keyboard.press('Escape');

  // Back returns to the page as it was left, with the keyboard on the row that opened History.
  await button(page, 'Back to Reminders').click();
  await page.getByRole('heading', { level: 1, name: 'Reminders', exact: true }).waitFor();
  assert.equal(await page.locator('.kp-title p').textContent(), '1 due · 4 coming up');
  assert.equal(await focused(page.getByRole('button', { name: /^History/ })), true);
});

test('History reads past what is still to come, then a page at a time', async t => {
  const page = await open(t, { scenario: 'history-paged' });
  await due(page).first().waitFor();
  await openHistory(page);
  // The first page of three holds nothing that has come due, so the next is read without being asked; the rest follow
  // as the end of the list comes within reach, which on this screen is at once.
  await page.getByText('Cancel the gym trial').waitFor();
  assert.equal(await historyRows(page).count(), 7);
  // The occurrence a snooze replaced arrived two pages back and stays out of the list.
  assert.deepEqual(await historyRows(page).locator('.kp-sub').allTextContents(),
    ['Not answered yet', 'Not answered yet', 'Snoozed until Dec 15, 9:00 am', 'Dismissed', 'Not answered · notification failed', 'Done', 'Cancelled']);
  assert.equal(await button(page, 'Show more').count(), 0);
  assert.equal(await page.getByRole('status').filter({ hasText: 'Loading…' }).count(), 0);

  // An answer given on the page shows in History the next time it is opened.
  await button(page, 'Back to Reminders').click();
  await button(page, 'Mark “Renew parking permit” done').click();
  await page.getByText('Completed “Renew parking permit”').first().waitFor();
  await openHistory(page);
  await page.getByText('Cancel the gym trial').waitFor();
  assert.deepEqual((await historyRows(page).locator('.kp-sub').allTextContents()).slice(0, 3), ['Not answered yet', 'Done', 'Snoozed until Dec 15, 9:00 am']);
});

test('History says when it is empty, loading, offline or could not be read', async t => {
  const empty = await open(t, { scenario: 'empty' });
  await empty.getByText('No reminders yet.').waitFor();
  await openHistory(empty);
  await empty.getByText('No reminder has come due yet.').waitFor();
  assert.equal(await empty.getByRole('list').count(), 0);
  if (process.env.KLAXON_SCREENSHOT_DIR) await empty.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'reminders-phone-history-empty.png') });

  const offline = await open(t, { scenario: 'offline-cold' });
  await openHistory(offline);
  await offline.getByRole('status').filter({ hasText: 'Offline. History loads when you reconnect.' }).waitFor();

  // A failed read keeps the page usable: Try again reads it once more.
  const failed = await open(t, { scenario: 'history-error' });
  await due(failed).first().waitFor();
  await openHistory(failed);
  await failed.getByRole('alert').filter({ hasText: 'Could not load reminder history.' }).waitFor();
  if (process.env.KLAXON_SCREENSHOT_DIR) await failed.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'reminders-phone-history-error.png') });
  await button(failed, 'Try again').click();
  await historyRows(failed).first().waitFor();
  assert.equal(await failed.getByRole('alert').count(), 0);
  assert.equal(await historyRows(failed).count(), 7);
  // The reminders page behind it never showed the failure.
  await button(failed, 'Back to Reminders').click();
  await due(failed).first().waitFor();
  assert.equal(await failed.getByRole('alert').count(), 0);
});

// The same page in a computer's window, inside the app's desktop frame.
const desktops = [{ width: 1440, height: 900 }, { width: 1920, height: 1080 }];
const shot = (page, name) => process.env.KLAXON_SCREENSHOT_DIR ? page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, name) }) : undefined;
const rect = locator => locator.evaluate(element => {
  const { x, y, width, height } = element.getBoundingClientRect();
  return { x, y, width, height, right: x + width, bottom: y + height };
});
const css = (locator, property) => locator.evaluate((element, name) => globalThis.getComputedStyle(element).getPropertyValue(name), property);
/**
 * Escape closes a dialog at once, but the page hears of it a moment later and then tidies up, which includes putting
 * the focus back. Wait for that, so the next key press is not overtaken by it.
 */
const settled = page => page.locator('dialog .kp-sheet-body').waitFor({ state: 'detached' });
/** Where the keyboard's focus is: in the open dialog, or nowhere on the page behind it. */
const focusPlace = page => page.evaluate(() => {
  const active = globalThis.document.activeElement;
  return !active || active === globalThis.document.body ? 'none' : active.closest('dialog[open]') ? 'dialog' : 'page';
});

test('on a computer the page is a centred column: due reminders in one line each, what is coming up in one panel', async t => {
  for (const desktop of desktops) for (const theme of ['dark', 'light']) {
    const tag = (desktop.width === 1440 ? '' : '-1920') + (theme === 'dark' ? '' : '-light');
    const page = await open(t, { desktop, theme });
    await due(page).first().waitFor();
    const column = await rect(page.locator('section.kp'));
    assert.equal(column.width, 760);
    assert.equal(column.x + column.width / 2, desktop.width / 2);
    assert.equal((await rect(page.locator('.kp-add'))).height, 36);
    // A due reminder: its title and line on the left, its answers at the end of the same card, at pointer size.
    const first = due(page).first();
    const [card, title, done] = [await rect(first), await rect(first.locator('.kp-card-title')), await rect(first.locator('.kp-sm-primary'))];
    assert.equal(card.height, 58);
    assert.ok(done.y < title.bottom + 18 && done.x > title.x + 300, `Done at ${JSON.stringify(done)}`);
    assert.equal(done.height, 28);
    assert.equal(Math.round((await rect(first.locator('.kp-sm').last())).right), card.right - 12);
    // Coming up: one panel, a 40px row each, the small line at the far end.
    const list = page.getByRole('list', { name: 'Coming up' });
    assert.notEqual(await css(list, 'background-color'), 'rgba(0, 0, 0, 0)');
    const row = coming(page).first();
    assert.equal((await rect(row)).height, 40);
    assert.equal(Math.round((await rect(row.locator('.kp-sub'))).right), column.right - 12);
    assert.equal((await rect(row.locator('.kp-sub'))).y < (await rect(row)).bottom, true);
    // On a computer the last row does not call it a phone.
    const notify = page.getByRole('button', { name: /^Notifications on this computer/ });
    assert.match(await notify.textContent(), /On\s*$/);
    assert.equal((await rect(notify)).height, 44);
    assert.equal(await page.getByText(/this phone/).count(), 0);
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), desktop.width);
    await shot(page, `reminders-desktop${tag}.png`);

    // Hover: the card and the row a click would open, not the card whose button is under the pointer.
    const resting = await css(first, 'background-color');
    await first.locator('.kp-card-title').hover({ position: { x: 5, y: 5 } });
    assert.notEqual(await css(first, 'background-color'), resting);
    await first.locator('.kp-sm-primary').hover();
    assert.equal(await css(first, 'background-color'), resting);
    const rowResting = await css(row, 'background-color');
    await row.getByRole('button').hover();
    assert.notEqual(await css(row, 'background-color'), rowResting);
    await page.mouse.move(0, 0);

    // Typing a title offers the times under the field; Enter moves to them.
    const field = page.getByRole('textbox', { name: 'Remind me to' });
    await field.fill('Call the dentist');
    const times = page.getByRole('group', { name: 'When to remind you' });
    assert.equal((await rect(button(times, 'In 1 hour'))).height, 28);
    await field.press('Enter');
    assert.equal(await focused(button(times, 'In 1 hour')), true);
    await shot(page, `reminders-adding-desktop${tag}.png`);

    // More options: the editor is a dialog in the middle of the window, inside it at every size.
    const more = button(times, 'More options');
    await more.focus();
    await page.keyboard.press('Enter');
    const editor = page.getByRole('dialog', { name: 'New reminder' });
    await editor.getByRole('textbox', { name: 'Title' }).waitFor();
    const sheet = await rect(editor);
    assert.equal(sheet.width, 480);
    assert.equal(sheet.x + sheet.width / 2, desktop.width / 2);
    assert.ok(Math.abs(sheet.y + sheet.height / 2 - desktop.height / 2) <= 1 && sheet.y >= 48, `dialog at ${JSON.stringify(sheet)}`);
    assert.equal(await css(editor, 'border-top-left-radius'), '12px');
    assert.equal(await editor.locator('.kp-sheet-grab').isVisible(), false);
    assert.deepEqual(await button(editor, 'Close').evaluate(element => [element.offsetWidth, element.offsetHeight]), [28, 28]);
    assert.equal(await focusPlace(page), 'dialog');
    await shot(page, `reminders-editor-desktop${tag}.png`);
    // Tab stays in the dialog; Escape closes it and gives the focus back to the button that opened it.
    for (let step = 0; step < 14; step++) {
      await page.keyboard.press('Tab');
      assert.notEqual(await focusPlace(page), 'page');
    }
    await page.keyboard.press('Escape');
    await settled(page);
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.equal(await focused(more), true);
    await field.fill('');

    // A reminder opened from the keyboard: the ring is around its whole row, and Escape returns there.
    const entra = page.getByRole('button', { name: /^Ask IT about the Entra approval/ });
    await entra.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    const entraRow = coming(page).filter({ hasText: 'Ask IT about the Entra approval' });
    assert.equal(await css(entraRow, 'outline-style'), 'solid');
    assert.equal(await css(entra, 'outline-style'), 'none');
    if (theme === 'dark' && desktop.width === 1440) await shot(page, 'reminders-desktop-focus.png');
    await page.keyboard.press('Enter');
    const reminder = page.getByRole('dialog', { name: 'Ask IT about the Entra approval' });
    await reminder.getByText('Fri, 2:00 pm').waitFor();
    assert.equal((await rect(reminder)).width, 480);
    assert.equal((await rect(button(reminder, 'Edit'))).height, 28);
    await shot(page, `reminders-sheet-desktop${tag}.png`);
    // Delete asks first, in the same dialog.
    await button(reminder, 'Delete').click();
    await reminder.getByText('Delete this reminder? This cannot be undone.').waitFor();
    assert.equal(await focused(button(reminder.getByRole('group', { name: 'Delete reminder' }), 'Cancel')), true);
    if (theme === 'dark' && desktop.width === 1440) await shot(page, 'reminders-delete-desktop.png');
    await page.keyboard.press('Escape');
    await settled(page);
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.equal(await focused(entra), true);
    // A click on the dimmed window closes it too.
    await entra.click();
    await reminder.waitFor();
    await page.mouse.click(40, desktop.height - 40);
    await settled(page);
    assert.equal(await page.getByRole('dialog').count(), 0);

    // Notifications: the dialog carries the same name, with its three facts one under another.
    await notify.click();
    const settings = page.getByRole('dialog', { name: 'Notifications on this computer' });
    await settings.getByText('Workspace Web Push').waitFor();
    const facts = await settings.locator('.delivery-summary > div').evaluateAll(items => items.map(item => Math.round(item.getBoundingClientRect().x)));
    assert.equal(facts.length, 3);
    assert.equal(new Set(facts).size, 1);
    await shot(page, `reminders-notifications-desktop${tag}.png`);
    await button(settings, 'Close').click();
    await settled(page);
    assert.equal(await focused(notify), true);

    // No reminders: the message keeps the place of the list, between the field and the last row.
    const empty = await open(t, { desktop, theme, scenario: 'empty' });
    const message = empty.getByText('No reminders yet.');
    await message.waitFor();
    assert.equal((await rect(message)).width, 760);
    assert.equal(await css(message, 'text-align'), 'center');
    await shot(empty, `reminders-empty-desktop${tag}.png`);
  }
});

test('on a computer the custom snooze is a word on the card and a dialog, and History is a panel of rows', async t => {
  for (const theme of ['dark', 'light']) {
    const tag = theme === 'dark' ? '' : '-light';
    const desktop = desktops[0];
    const page = await open(t, { desktop, theme });
    await due(page).first().waitFor();
    // The fourth answer has room for its word here, at the size of the others, and ends the card's row.
    const first = due(page).first();
    const choice = custom(first, 'Renew parking permit');
    assert.equal(await choice.innerText(), 'Custom…');
    assert.equal(await choice.locator('.k-icon').isVisible(), false);
    const [card, word] = [await rect(first), await rect(choice)];
    assert.equal(card.height, 58);
    assert.equal(word.height, 28);
    assert.equal(Math.round(word.right), card.right - 12);

    // Opened from the keyboard: a dialog in the middle of the window that keeps the Tab key and gives the focus back.
    await choice.focus();
    await page.keyboard.press('Enter');
    const sheet = snoozeSheet(page);
    const form = sheet.getByRole('form', { name: 'Snooze reminder' });
    await form.getByText('Until today, 5:00 pm').waitFor();
    const box = await rect(sheet);
    assert.equal(box.width, 480);
    assert.equal(box.x + box.width / 2, desktop.width / 2);
    assert.equal((await rect(form.getByRole('spinbutton', { name: 'Minutes from now' }))).height, 36);
    assert.equal((await rect(button(form, 'Snooze'))).height, 28);
    assert.equal(await focusPlace(page), 'dialog');
    await shot(page, `reminders-snooze-desktop${tag}.png`);
    for (let step = 0; step < 8; step++) {
      await page.keyboard.press('Tab');
      assert.notEqual(await focusPlace(page), 'page');
    }
    await button(form, 'Date and time').click();
    await form.getByLabel('Date and time in America/Chicago').fill('2026-11-30T09:00');
    await button(form, 'Snooze').click();
    await form.getByRole('alert').filter({ hasText: 'Choose a time that is still to come.' }).waitFor();
    await shot(page, `reminders-snooze-time-desktop${tag}.png`);
    await page.keyboard.press('Escape');
    await settled(page);
    assert.equal(await focused(choice), true);

    // History: the same column, the back row and title of a page inside Settings, and one panel of 40px rows.
    const row = page.getByRole('button', { name: /^History/ });
    assert.equal((await rect(row)).height, 44);
    assert.equal((await rect(row)).y - (await rect(page.getByRole('button', { name: /^Notifications on this computer/ }))).bottom, 8);
    await shot(page, `reminders-desktop-with-history-row${tag}.png`);
    await row.focus();
    await page.keyboard.press('Enter');
    await historyRows(page).first().waitFor();
    assert.equal(await focused(page.getByRole('heading', { level: 1, name: 'History' })), true);
    const column = await rect(page.locator('section.kp'));
    assert.equal(column.width, 760);
    assert.equal(column.x + column.width / 2, desktop.width / 2);
    const list = page.getByRole('list', { name: 'Past reminders' });
    assert.notEqual(await css(list, 'background-color'), 'rgba(0, 0, 0, 0)');
    const line = historyRows(page).first();
    assert.equal((await rect(line)).height, 40);
    assert.equal(Math.round((await rect(line.locator('.kp-sub'))).right), column.right - 12);
    assert.equal((await rect(button(page, 'Back to Reminders'))).height, 28);
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), desktop.width);
    await shot(page, `reminders-history-desktop${tag}.png`);
    await button(page, 'Back to Reminders').click();
    await due(page).first().waitFor();
    assert.equal(await focused(row), true);

    const empty = await open(t, { desktop, theme, scenario: 'empty' });
    await openHistory(empty);
    const message = empty.getByText('No reminder has come due yet.');
    await message.waitFor();
    assert.equal((await rect(message)).width, 760);
    await shot(empty, `reminders-history-empty-desktop${tag}.png`);
  }
});

test('the word for the device follows the width of the window', async t => {
  const page = await open(t, { desktop: desktops[0] });
  await page.getByRole('button', { name: /^Notifications on this computer/ }).waitFor();
  // A window narrowed to a phone's width gets the phone layout and the phone's word.
  await page.setViewportSize({ width: 390, height: 844 });
  const row = page.getByRole('button', { name: /^Notifications on this phone/ });
  await row.waitFor();
  assert.equal((await rect(row)).height, 52);
  await row.click();
  await page.getByRole('dialog', { name: 'Notifications on this phone' }).waitFor();
});
