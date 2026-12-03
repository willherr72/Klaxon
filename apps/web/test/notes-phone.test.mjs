import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const origin = 'https://notes.test';
const appPath = '/klaxon/';
// The approved artboard shows Wednesday, December 2, with notes on that day and the two before it.
const wednesday = '2026-12-02';
const wednesdayNote = ['Standup: CSV export bug is the priority. Sam is out Friday.', 'Jordan wants the sync window change reviewed before lunch.',
  'Idea: show the next meeting on the lock screen widget.', 'Ask IT again about the Entra approval on Friday.'].join('\n\n');
let browser;
let assets;

before(async () => {
  const scratch = await mkdtemp(join(webRoot, '.verification-notes-phone-'));
  try {
    await Promise.all([
      writeFile(join(scratch, 'index.html'), `<!doctype html><html lang="en"><head>
        <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Notes</title><style>body { margin: 0 }</style></head>
        <body><div id="app"></div><script type="module" src="./main.js"></script></body></html>`),
      writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
        import '../src/planner-shell/planner-shell.css';
        import Fixture from './Fixture.svelte';
        mount(Fixture, { target: document.querySelector('#app') });`),
      writeFile(join(scratch, 'Fixture.svelte'), `<script>
        import { getFunctionName } from 'convex/server';
        import { ConvexError } from 'convex/values';
        import NotesPhone from '../src/day-notes/NotesPhone.svelte';
        const params = new URLSearchParams(location.search);
        const scenario = params.get('scenario') ?? 'data';
        const store = {
          '2026-11-30': { revision: 1, body: 'Planning week. Firmware test plan is due Friday.' },
          '2026-12-01': { revision: 2, body: '\\nRelease 2.0.6 went out. Phone layout still needs the bottom bar and the More sheet.\\n\\nShip notes on Thursday.' },
          '${wednesday}': { revision: 4, body: ${JSON.stringify(wednesdayNote)} },
        };
        let date = $state(params.get('date') ?? undefined);
        let connection = $state(scenario === 'offline' ? undefined : 1);
        let mounted = $state(true);
        let mutations = $state([]);
        let selected = $state([]);
        let dirty = $state(false);
        let signedOut = $state(false);
        const listeners = new Map();
        const receipts = new Map();
        const read = day => ({ note: store[day] ? { publicId: 'note-' + day, localDate: day, ...store[day] } : null });
        const publish = day => { for (const receive of [...listeners.get(day) ?? []]) receive(read(day)); };
        // Another device saves a note. A silent save is one this device has not been told about yet.
        window.remoteSave = (day, body, silent = false) => {
          store[day] = { revision: (store[day]?.revision ?? 0) + 1, body };
          if (!silent) publish(day);
        };
        window.publish = publish;
        window.setConnection = count => { connection = count ?? undefined; };
        window.unmount = () => { mounted = false; };
        window.remount = () => { mounted = true; };
        let zoneReads = 0;
        const client = {
          connectionState: () => ({ connectionCount: 1, isWebSocketConnected: true }),
          onUpdate(query, args, receive, fail) {
            const name = getFunctionName(query);
            let stopped = false;
            const deliver = value => { if (!stopped) receive(value); };
            if (name === 'dayNotes:get') listeners.set(args.localDate, (listeners.get(args.localDate) ?? new Set()).add(deliver));
            queueMicrotask(() => {
              if (stopped || scenario === 'offline') return;
              // The planner's time zone cannot be read at first; a second try gets it.
              if (name === 'planning:getPreferences' && scenario === 'no-zone' && zoneReads++ === 0) fail(new ConvexError({ code: 'INTERNAL' }));
              else if (name === 'planning:getPreferences') deliver({ timezone: 'UTC', publicId: 'prefs', revision: 1 });
              else if (name !== 'dayNotes:get') return;
              else if (scenario === 'error') fail(new ConvexError({ code: 'INTERNAL' }));
              else if (scenario === 'signed-out') fail(new ConvexError('UNAUTHENTICATED'));
              else deliver(read(args.localDate));
            });
            const stop = () => { stopped = true; listeners.get(args.localDate)?.delete(deliver); };
            stop.getCurrentValue = () => undefined;
            return stop;
          },
          async mutation(fn, args) {
            mutations = [...mutations, { name: getFunctionName(fn), args }];
            if (scenario === 'slow') await new Promise(resolve => setTimeout(resolve, 500));
            // An operation sent again gets its first answer, as the server gives it.
            if (receipts.has(args.operationId)) return receipts.get(args.operationId);
            const current = store[args.localDate]?.revision ?? 0;
            // The workspace refuses a save typed over an older revision, as the server does.
            if (args.expectedRevision !== current) throw new ConvexError({ code: 'REVISION_CONFLICT', currentRevision: current });
            store[args.localDate] = { revision: current + 1, body: args.body };
            receipts.set(args.operationId, { targetPublicId: 'note-' + args.localDate, revision: current + 1, workspacePublicId: 'w', activityEventId: 'event' });
            publish(args.localDate);
            // The save lands, but its answer never reaches this device.
            if (scenario === 'lost-answer' && mutations.length === 1) throw new Error('Connection lost');
            return receipts.get(args.operationId);
          },
        };
      </script>
      <div class="planner-shell" data-planner-theme={params.get('theme') ?? 'dark'} style="background: var(--planner-background); min-block-size: 100vh">
        <div class="planner-view">
          {#if mounted}
            <NotesPhone {client} workspaceId="w" connectionCount={connection} disabled={scenario === 'locked'} localDate={date}
              onSelectDate={next => {
                selected = [...selected, next];
                // As the app does when the route changes: it forgets what the page last reported.
                dirty = false;
                date = next;
              }} onDirtyChange={value => dirty = value}
              onUnauthenticated={() => signedOut = true} onWorkspaceUnavailable={() => {}} />
          {/if}
        </div>
        <!-- Out of sight, so a screenshot shows the page alone. -->
        <div style="position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%)">
          <output aria-label="Mutations">{JSON.stringify(mutations)}</output>
          <output aria-label="Selected dates">{JSON.stringify(selected)}</output>
          <output aria-label="Unsaved text">{dirty ? 'yes' : 'no'}</output>
          <output aria-label="Signed out">{signedOut ? 'yes' : 'no'}</output>
        </div>
      </div>`),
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

async function open(t, { scenario = 'data', date, theme = 'dark' } = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(() => context.close());
  await context.route(`${origin}/**`, async route => {
    const { pathname } = new URL(route.request().url());
    const body = assets.get(pathname === appPath ? posix.join(appPath, 'index.html') : pathname);
    if (body === undefined) return route.fulfill({ status: 404, body: 'Not found' });
    const type = pathname.endsWith('.js') ? 'text/javascript' : pathname.endsWith('.css') ? 'text/css'
      : pathname.endsWith('.woff2') ? 'font/woff2' : 'text/html';
    return route.fulfill({ status: 200, contentType: type, body });
  });
  const page = await context.newPage();
  // The planner's today is the artboard's Wednesday; timers keep running.
  await page.clock.setFixedTime(new Date(`${wednesday}T10:00:00Z`));
  await page.goto(`${origin}${appPath}?scenario=${scenario}&theme=${theme}${date ? `&date=${date}` : ''}`);
  return page;
}

const output = async (page, name) => JSON.parse(await page.getByRole('status', { name }).textContent() || '[]');
const mutations = page => output(page, 'Mutations');
const saveStatus = page => page.locator('.kp-status');
const field = (page, day = 'Wednesday, December 2') => page.getByRole('textbox', { name: `Note for ${day}` });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('the page shows the day, its note, the week strip with dots and the earlier notes, at the artboard’s sizes', async t => {
  const page = await open(t);
  await field(page).waitFor();
  assert.equal(await page.getByRole('heading', { level: 1 }).textContent(), 'Notes');
  assert.equal(await page.getByRole('heading', { level: 1 }).evaluate(element => globalThis.getComputedStyle(element).fontSize), '22px');
  assert.equal(await page.locator('.kp-title p').textContent(), 'Wednesday, December 2');
  assert.equal(await saveStatus(page).textContent(), 'Saved');
  assert.equal(await saveStatus(page).getAttribute('role'), 'status');
  assert.equal(await field(page).inputValue(), wednesdayNote);

  // Monday to Sunday of the shown week; a dot under each day that has a note.
  const days = page.getByRole('group', { name: 'Days of this week' }).getByRole('button');
  assert.deepEqual(await days.evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label'))), [
    'Monday, November 30, has a note', 'Tuesday, December 1, has a note', 'Wednesday, December 2, today, has a note',
    'Thursday, December 3', 'Friday, December 4', 'Saturday, December 5', 'Sunday, December 6']);
  assert.deepEqual(await days.evaluateAll(buttons => buttons.map(button => button.textContent.replace(/\s+/g, ' ').trim())),
    ['Mon 30', 'Tue 1', 'Wed 2', 'Thu 3', 'Fri 4', 'Sat 5', 'Sun 6']);
  assert.deepEqual(await days.evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-pressed'))),
    ['false', 'false', 'true', 'false', 'false', 'false', 'false']);
  assert.deepEqual(await days.evaluateAll(buttons => buttons.map(button =>
    globalThis.getComputedStyle(button, '::after').content !== 'none')), [true, true, true, false, false, false, false]);

  // The artboard's measurements: a 72px header, a 56px strip, then the note 12px under it and at least 324px tall.
  const box = locator => locator.boundingBox();
  const pick = await box(page.getByRole('button', { name: 'Pick a date' }));
  assert.deepEqual([pick.width, pick.height, pick.x + pick.width], [44, 44, 378]);
  const strip = await box(page.getByRole('group', { name: 'Days of this week' }));
  assert.deepEqual([strip.x, strip.y, strip.width, strip.height], [12, 72, 366, 56]);
  const card = await box(page.locator('.notes-card'));
  assert.deepEqual([card.x, card.y, card.width, card.height], [16, 140, 358, 324]);
  // Cards carry the artboard's hairline ring and soft shadow.
  assert.match(await page.locator('.notes-card').evaluate(element => globalThis.getComputedStyle(element).boxShadow),
    /^rgba\(255, 255, 255, 0\.06\) 0px 0px 0px 1px, .*rgba\(0, 0, 0, 0\.6\) 0px 1px 2px 0px$/);
  assert.deepEqual(await field(page).evaluate(element => {
    const style = globalThis.getComputedStyle(element);
    return [style.fontSize, style.lineHeight, style.paddingTop, style.paddingLeft];
  }), ['15px', '24px', '12px', '14px']);

  // Earlier notes of the week, newest first, each as its date and first written line cut to one line.
  const heading = page.getByRole('heading', { level: 2, name: 'Earlier this week' });
  assert.deepEqual([(await box(heading)).y, (await box(heading)).height], [480, 20]);
  const earlier = page.locator('.notes-earlier');
  assert.deepEqual(await earlier.locator('.notes-earlier-date').allTextContents(), ['Tuesday, December 1', 'Monday, November 30']);
  assert.deepEqual(await earlier.locator('.notes-earlier-line').allTextContents(),
    ['Release 2.0.6 went out. Phone layout still needs the bottom bar and the More sheet.', 'Planning week. Firmware test plan is due Friday.']);
  assert.deepEqual(await earlier.locator('.notes-earlier-line').evaluateAll(lines => lines.map(line => line.scrollWidth > line.clientWidth)), [true, false]);
  assert.deepEqual(await earlier.evaluateAll(cards => cards.map(card => { const { x, y, width, height } = card.getBoundingClientRect(); return [x, y, width, height]; })),
    [[16, 508, 358, 62], [16, 578, 358, 62]]);
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'notes-phone.png') });

  // The light theme draws the same cards with its own ring and shadow.
  const light = await open(t, { theme: 'light' });
  await field(light).waitFor();
  assert.match(await light.locator('.notes-earlier').first().evaluate(element => globalThis.getComputedStyle(element).boxShadow),
    /^rgba\(16, 24, 40, 0\.05\) 0px 0px 0px 1px, rgba\(16, 24, 40, 0\.1\) 0px 1px 3px 0px/);
  if (process.env.KLAXON_SCREENSHOT_DIR) await light.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'notes-phone-light.png') });

  // A long note makes the card taller instead of scrolling inside it.
  await field(page).fill(Array.from({ length: 30 }, (_, index) => `Line ${index + 1}`).join('\n'));
  assert.equal((await box(page.locator('.notes-card'))).height, 30 * 24 + 24);
  assert.equal(await field(page).evaluate(element => element.scrollHeight <= element.clientHeight), true);
});

test('typing saves once after the pause, and a save never interrupts typing', async t => {
  const page = await open(t);
  await field(page).waitFor();
  await field(page).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' Then lunch');
  assert.equal(await saveStatus(page).textContent(), 'Saving…');
  // Text that is only waiting to be saved never holds the app back: it is sent when the page is left.
  assert.equal(await page.getByRole('status', { name: 'Unsaved text' }).textContent(), 'no');
  // More typing inside the pause restarts it.
  await pause(400);
  await page.keyboard.type('.');
  const typedAt = Date.now();
  await pause(400);
  assert.deepEqual(await mutations(page), []);
  await page.waitForFunction(() => globalThis.document.querySelector('.kp-status').textContent === 'Saved');
  assert.ok(Date.now() - typedAt >= 700, 'saved before the pause ended');
  const [saved, ...rest] = await mutations(page);
  assert.deepEqual(rest, []);
  assert.equal(saved.name, 'dayNotes:save');
  assert.match(saved.args.operationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual({ ...saved.args, operationId: '' },
    { workspaceId: 'w', localDate: wednesday, operationId: '', expectedRevision: 4, body: wednesdayNote + ' Then lunch.' });
  assert.equal(await page.getByRole('status', { name: 'Unsaved text' }).textContent(), 'no');
  assert.equal(await page.getByRole('button', { name: /^Save/ }).count(), 0);
  // Nothing more is sent while the text rests, and the next edit is typed over the new revision.
  await pause(1000);
  assert.equal((await mutations(page)).length, 1);
  await page.keyboard.type(' Bring the charger.');
  await page.waitForFunction(() => globalThis.document.querySelector('[aria-label="Mutations"]').textContent.includes('charger'));
  assert.equal((await mutations(page))[1].args.expectedRevision, 5);

  // While a slow save is out the field stays editable and focused; what is typed meanwhile is saved next, without a conflict.
  const slow = await open(t, { scenario: 'slow' });
  await field(slow).waitFor();
  await field(slow).click();
  await slow.keyboard.press('Control+End');
  await slow.keyboard.type(' One');
  await slow.waitForFunction(() => globalThis.document.querySelector('[aria-label="Mutations"]').textContent.includes('One'));
  await slow.keyboard.type(' two');
  assert.equal(await field(slow).isEditable(), true);
  assert.equal(await field(slow).evaluate(element => element === globalThis.document.activeElement), true);
  await slow.waitForFunction(() => globalThis.document.querySelector('[aria-label="Mutations"]').textContent.includes('two'));
  await slow.waitForFunction(() => globalThis.document.querySelector('.kp-status').textContent === 'Saved');
  const sent = await mutations(slow);
  assert.deepEqual(sent.map(entry => [entry.args.expectedRevision, entry.args.body]),
    [[4, wednesdayNote + ' One'], [5, wednesdayNote + ' One two']]);
  assert.equal(await field(slow).inputValue(), wednesdayNote + ' One two');
  assert.equal(await field(slow).evaluate(element => element === globalThis.document.activeElement), true);
  assert.equal(await slow.getByRole('button', { name: 'Keep mine' }).count(), 0);
});

test('choosing another day asks the app for it and saves unsaved text at once', async t => {
  const page = await open(t);
  await field(page).waitFor();
  await page.getByRole('button', { name: 'Thursday, December 3' }).click();
  assert.deepEqual(await output(page, 'Selected dates'), ['2026-12-03']);
  const thursday = field(page, 'Thursday, December 3');
  await thursday.waitFor();
  assert.equal(await page.locator('.kp-title p').textContent(), 'Thursday, December 3');
  assert.equal(await thursday.inputValue(), '');
  assert.equal(await saveStatus(page).textContent(), '');
  assert.equal(await page.getByRole('button', { name: 'Thursday, December 3' }).getAttribute('aria-pressed'), 'true');
  // From Thursday, all three notes are earlier ones.
  assert.deepEqual(await page.locator('.notes-earlier-date').allTextContents(), ['Wednesday, December 2', 'Tuesday, December 1', 'Monday, November 30']);

  // Leaving a day with unsaved text sends it without waiting for the pause.
  await thursday.fill('Call the vendor');
  await page.locator('.notes-earlier').filter({ hasText: 'Tuesday, December 1' }).click();
  assert.deepEqual((await mutations(page)).map(entry => entry.args).map(({ localDate, expectedRevision, body }) => [localDate, expectedRevision, body]),
    [['2026-12-03', 0, 'Call the vendor']]);
  assert.deepEqual(await output(page, 'Selected dates'), ['2026-12-03', '2026-12-01']);
  await field(page, 'Tuesday, December 1').waitFor();
  assert.deepEqual(await page.locator('.notes-earlier-date').allTextContents(), ['Monday, November 30']);
  assert.equal(await page.getByRole('button', { name: 'Thursday, December 3, has a note' }).count(), 1);
  await page.getByRole('button', { name: 'Monday, November 30, has a note' }).click();
  await field(page, 'Monday, November 30').waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Earlier this week' }).count(), 0);
  await pause(1000);
  assert.equal((await mutations(page)).length, 1);

  // The calendar button opens the native date picker; a picked date in another week shows that week.
  await page.evaluate(() => { globalThis.HTMLInputElement.prototype.showPicker = function showPicker() { globalThis.pickerOpened = this.type; }; });
  await page.getByRole('button', { name: 'Pick a date' }).click();
  assert.equal(await page.evaluate(() => globalThis.pickerOpened), 'date');
  await page.locator('.notes-pick input').fill('2026-12-10');
  assert.deepEqual((await output(page, 'Selected dates')).at(-1), '2026-12-10');
  await field(page, 'Thursday, December 10').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Monday, December 7' }).count(), 1);
  assert.equal(await page.getByRole('button', { name: /has a note/ }).count(), 0);

  // A date in the route is shown as given, and closing the page saves what was just typed.
  const routed = await open(t, { date: '2026-12-01' });
  await field(routed, 'Tuesday, December 1').fill('Rewritten');
  await routed.evaluate(() => globalThis.unmount());
  assert.deepEqual((await mutations(routed)).map(entry => [entry.args.localDate, entry.args.expectedRevision, entry.args.body]), [['2026-12-01', 2, 'Rewritten']]);
  assert.equal(await routed.getByRole('status', { name: 'Unsaved text' }).textContent(), 'no');
});

test('a note changed on another device keeps the typed text until one version is chosen', async t => {
  // The other device's save arrives while the text is still waiting to be saved.
  const page = await open(t);
  await field(page).waitFor();
  await field(page).fill('Mine');
  await page.evaluate(day => globalThis.remoteSave(day, 'Saved elsewhere'), wednesday);
  const notice = page.getByRole('group', { name: 'Note changed on another device' });
  await notice.getByRole('status').filter({ hasText: 'This note changed on another device.' }).waitFor();
  assert.equal(await field(page).inputValue(), 'Mine');
  assert.equal(await saveStatus(page).textContent(), 'Not saved');
  await pause(1000);
  assert.deepEqual(await mutations(page), []);
  // Typing goes on under the notice.
  await field(page).pressSequentially(' too');
  assert.equal(await field(page).inputValue(), 'Mine too');
  // Text that waits for a choice cannot send itself, so the app is told not to leave the page.
  assert.equal(await page.getByRole('status', { name: 'Unsaved text' }).textContent(), 'yes');
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'notes-phone-conflict.png') });
  const keep = notice.getByRole('button', { name: 'Keep mine' });
  assert.equal((await keep.boundingBox()).height, 36);
  await keep.click();
  await page.waitForFunction(() => globalThis.document.querySelector('.kp-status').textContent === 'Saved');
  assert.deepEqual((await mutations(page)).map(entry => [entry.args.expectedRevision, entry.args.body]), [[5, 'Mine too']]);
  assert.equal(await notice.count(), 0);
  assert.equal(await field(page).inputValue(), 'Mine too');
  assert.equal(await page.getByRole('status', { name: 'Unsaved text' }).textContent(), 'no');

  // The workspace refuses a save typed over an older revision, before this device has read the newer one.
  const refused = await open(t);
  await field(refused).waitFor();
  await refused.evaluate(day => globalThis.remoteSave(day, 'Saved elsewhere', true), wednesday);
  await field(refused).fill('Mine');
  const refusedNotice = refused.getByRole('group', { name: 'Note changed on another device' });
  await refusedNotice.waitFor();
  assert.equal(await field(refused).inputValue(), 'Mine');
  assert.equal(await refusedNotice.getByRole('button', { name: 'Use saved' }).isDisabled(), true);
  await refused.evaluate(day => globalThis.publish(day), wednesday);
  await refusedNotice.getByRole('button', { name: 'Use saved' }).click();
  assert.equal(await field(refused).inputValue(), 'Saved elsewhere');
  assert.equal(await refusedNotice.count(), 0);
  assert.equal(await saveStatus(refused).textContent(), 'Saved');
  assert.equal(await refused.getByRole('status', { name: 'Unsaved text' }).textContent(), 'no');
  await pause(1000);
  assert.equal((await mutations(refused)).length, 1);
});

test('a save whose answer is lost keeps the text and is tried again as the same operation', async t => {
  const page = await open(t, { scenario: 'lost-answer' });
  await field(page).waitFor();
  await field(page).fill('Typed once');
  const notice = page.getByRole('group', { name: 'Note not saved' });
  await notice.getByRole('alert').filter({ hasText: 'Could not save this note. Your text is kept here.' }).waitFor();
  assert.equal(await field(page).inputValue(), 'Typed once');
  assert.equal(await saveStatus(page).textContent(), 'Not saved');
  assert.equal(await page.getByRole('status', { name: 'Unsaved text' }).textContent(), 'yes');
  await notice.getByRole('button', { name: 'Try again' }).click();
  await page.waitForFunction(() => globalThis.document.querySelector('.kp-status').textContent === 'Saved');
  const retried = (await mutations(page)).map(entry => entry.args);
  assert.deepEqual(retried.map(args => [args.expectedRevision, args.body]), [[4, 'Typed once'], [4, 'Typed once']]);
  assert.equal(retried[0].operationId, retried[1].operationId);
  assert.equal(await notice.count(), 0);
  assert.equal(await field(page).inputValue(), 'Typed once');
  assert.equal(await page.getByRole('status', { name: 'Unsaved text' }).textContent(), 'no');

  // Typing on is a retry too: the first save is confirmed, then the new text is saved over it.
  const typing = await open(t, { scenario: 'lost-answer' });
  await field(typing).waitFor();
  await field(typing).fill('Typed once');
  await typing.getByRole('group', { name: 'Note not saved' }).waitFor();
  await field(typing).pressSequentially(', then more');
  assert.equal(await typing.getByRole('group', { name: 'Note not saved' }).count(), 0);
  await typing.waitForFunction(() => globalThis.document.querySelector('.kp-status').textContent === 'Saved');
  const sent = (await mutations(typing)).map(entry => entry.args);
  assert.deepEqual(sent.map(args => [args.expectedRevision, args.body]), [[4, 'Typed once'], [4, 'Typed once'], [5, 'Typed once, then more']]);
  assert.equal(sent[0].operationId, sent[1].operationId);
  assert.notEqual(sent[1].operationId, sent[2].operationId);
  assert.equal(await field(typing).inputValue(), 'Typed once, then more');

  // A save that keeps failing must not hold the app on Notes for good: the text can be given up.
  const stuck = await open(t, { scenario: 'lost-answer' });
  await field(stuck).waitFor();
  await field(stuck).fill('Typed once');
  const stuckNotice = stuck.getByRole('group', { name: 'Note not saved' });
  await stuckNotice.waitFor();
  if (process.env.KLAXON_SCREENSHOT_DIR) await stuck.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'notes-phone-not-saved.png') });
  await stuckNotice.getByRole('button', { name: 'Discard my text' }).click();
  assert.equal(await stuckNotice.count(), 0);
  assert.equal(await stuck.getByRole('status', { name: 'Unsaved text' }).textContent(), 'no');
  assert.equal(await saveStatus(stuck).textContent(), 'Saved');
  assert.equal((await mutations(stuck)).length, 1);
});

test('text that cannot be saved holds the app on Notes, on whichever day is shown', async t => {
  const page = await open(t);
  await field(page).waitFor();
  await field(page).fill('Mine');
  await page.evaluate(day => globalThis.remoteSave(day, 'Saved elsewhere'), wednesday);
  await page.getByRole('group', { name: 'Note changed on another device' }).waitFor();
  assert.equal(await page.getByRole('status', { name: 'Unsaved text' }).textContent(), 'yes');

  // Another day can still be shown. The text stays, the page says where it is, and the app is told again.
  await page.getByRole('button', { name: 'Thursday, December 3' }).click();
  await field(page, 'Thursday, December 3').waitFor();
  const held = page.getByRole('group', { name: 'Note for Wednesday, December 2 not saved' });
  await held.getByText('Your text for Wednesday, December 2 is not saved yet.').waitFor();
  await page.waitForFunction(() => globalThis.document.querySelector('[aria-label="Unsaved text"]').textContent === 'yes');
  assert.deepEqual(await mutations(page), []);
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'notes-phone-held.png') });
  const back = held.getByRole('button', { name: 'Open that day' });
  assert.equal((await back.boundingBox()).height, 36);
  await back.click();
  await page.getByRole('group', { name: 'Note changed on another device' }).waitFor();
  assert.equal(await field(page).inputValue(), 'Mine');
  assert.equal(await held.count(), 0);
  await page.getByRole('button', { name: 'Use saved' }).click();
  assert.equal(await field(page).inputValue(), 'Saved elsewhere');
  await page.waitForFunction(() => globalThis.document.querySelector('[aria-label="Unsaved text"]').textContent === 'no');
});

test('text refused after the page closed comes back the next time Notes opens', async t => {
  // Another device saves first, and Notes is left inside the pause: the save sent on the way out is refused.
  const page = await open(t);
  await field(page).waitFor();
  await page.evaluate(day => globalThis.remoteSave(day, 'Saved elsewhere', true), wednesday);
  await field(page).fill('Mine');
  await page.evaluate(() => globalThis.unmount());
  assert.deepEqual((await mutations(page)).map(entry => [entry.args.expectedRevision, entry.args.body]), [[4, 'Mine']]);
  await page.evaluate(() => globalThis.remount());
  const notice = page.getByRole('group', { name: 'Note changed on another device' });
  await notice.waitFor();
  assert.equal(await field(page).inputValue(), 'Mine');
  assert.equal(await page.getByRole('status', { name: 'Unsaved text' }).textContent(), 'yes');
  await notice.getByRole('button', { name: 'Keep mine' }).click();
  await page.waitForFunction(() => globalThis.document.querySelector('.kp-status').textContent === 'Saved');
  assert.deepEqual((await mutations(page)).map(entry => [entry.args.expectedRevision, entry.args.body]), [[4, 'Mine'], [5, 'Mine']]);

  // The refusal can also arrive after Notes is open again: the page that is open takes the text.
  const slow = await open(t, { scenario: 'slow' });
  await field(slow).waitFor();
  await slow.evaluate(day => globalThis.remoteSave(day, 'Saved elsewhere', true), wednesday);
  await field(slow).fill('Mine');
  await slow.evaluate(() => { globalThis.unmount(); });
  await slow.evaluate(() => { globalThis.remount(); });
  await field(slow).waitFor();
  assert.equal(await field(slow).inputValue(), 'Saved elsewhere');
  await slow.getByRole('group', { name: 'Note changed on another device' }).waitFor();
  assert.equal(await field(slow).inputValue(), 'Mine');
});

test('loading, offline and failed reads explain themselves, and a locked page is read-only', async t => {
  const offline = await open(t, { scenario: 'offline' });
  await offline.getByRole('status').filter({ hasText: 'Offline. Notes load when you reconnect.' }).waitFor();
  assert.equal(await offline.getByRole('textbox').count(), 0);

  const failed = await open(t, { scenario: 'error' });
  await failed.getByRole('alert').filter({ hasText: 'Could not load the note for this date.' }).waitFor();
  assert.equal(await failed.getByRole('button', { name: 'Try again' }).count(), 1);
  assert.equal(await failed.getByRole('textbox').count(), 0);

  const signedOut = await open(t, { scenario: 'signed-out' });
  await signedOut.waitForFunction(() => globalThis.document.querySelector('[aria-label="Signed out"]').textContent === 'yes');

  // Without the planner's time zone the page cannot tell which day is today. It says so and offers another try.
  const noZone = await open(t, { scenario: 'no-zone' });
  await noZone.getByRole('alert').filter({ hasText: 'Could not load planning preferences.' }).waitFor();
  assert.equal(await noZone.getByText('Loading notes…').count(), 0);
  await noZone.getByRole('button', { name: 'Try again' }).click();
  await field(noZone).waitFor();
  assert.equal(await noZone.getByRole('alert').count(), 0);

  const locked = await open(t, { scenario: 'locked' });
  await field(locked).waitFor();
  assert.equal(await field(locked).isEditable(), false);
  assert.equal(await field(locked).inputValue(), wednesdayNote);

  // Text typed just before the connection drops is kept, and saved when it returns.
  const page = await open(t);
  await field(page).fill('Typed on the train');
  await page.evaluate(() => globalThis.setConnection());
  await page.getByRole('status').filter({ hasText: 'Offline. Your text saves when you reconnect.' }).waitFor();
  assert.equal(await field(page).isEditable(), false);
  assert.equal(await saveStatus(page).textContent(), 'Not saved');
  await pause(1000);
  assert.deepEqual(await mutations(page), []);
  await page.evaluate(() => globalThis.setConnection(2));
  await page.waitForFunction(() => globalThis.document.querySelector('.kp-status').textContent === 'Saved');
  assert.deepEqual((await mutations(page)).map(entry => [entry.args.expectedRevision, entry.args.body]), [[4, 'Typed on the train']]);
  assert.equal(await field(page).isEditable(), true);
});
