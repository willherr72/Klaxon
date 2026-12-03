import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';

// The phone Calendar and Tasks pages, each mounted alone with a scripted client.
const webRoot = fileURLToPath(new URL('..', import.meta.url));
const origin = 'https://phone-pages.test';
const appPath = '/klaxon/';
const now = '2026-12-02T10:40:00Z';
let browser;
let assets;

before(async () => {
  const scratch = await mkdtemp(join(webRoot, '.verification-phone-pages-'));
  try {
    await Promise.all([
      writeFile(join(scratch, 'index.html'), `<!doctype html><html lang="en"><head>
        <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Phone pages</title><style>body { margin: 0 }</style></head>
        <body><div id="app"></div><script type="module" src="./main.js"></script></body></html>`),
      writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
        import '../src/planner-shell/planner-shell.css';
        import Fixture from './Fixture.svelte';
        mount(Fixture, { target: document.querySelector('#app') });`),
      writeFile(join(scratch, 'Fixture.svelte'), `<script>
        import { getFunctionName } from 'convex/server';
        import { ConvexError } from 'convex/values';
        import CalendarPhone from '../src/calendar/CalendarPhone.svelte';
        import TasksPhone from '../src/overview/TasksPhone.svelte';
        const params = new URLSearchParams(location.search);
        const pageName = params.get('page') ?? 'calendar';
        const today = '2026-12-02';
        const at = (date, clock) => Date.parse(date + 'T' + clock + ':00Z');
        const task = (publicId, title, fields = {}) => ({ publicId, title, status: 'ready', revision: 3, priority: 'normal', rank: 0, plannedDate: today, ...fields });
        const block = (id, start, end, taskPublicId, taskTitle) => ({ publicId: id, revision: 2, localDate: today, timezone: 'UTC', locked: false,
          origin: 'manual', startAt: at(today, start), endAt: at(today, end), taskPublicId, taskTitle });
        const event = (id, date, start, end, title) => ({ publicId: id, revision: 1, localDate: date, timezone: 'UTC', provider: 'outlook',
          allDay: false, availability: 'busy', connectionState: 'active', startAt: at(date, start), endAt: at(date, end), title });
        const responses = {
          'planning:getPreferences': () => ({ timezone: 'UTC', publicId: 'prefs', revision: 1 }),
          'calendar:list': args => ({ localDate: args.localDate, timezone: 'UTC', startAt: 0, endAt: 0, blocks: args.localDate === '2026-11-30' ? [
              block('b1', '09:30', '11:00', 'c1', 'Fix CSV export dropping time zones'), block('b2', '13:00', '13:45', 'c2', 'Review Klaxon #24')] : [],
            events: args.localDate === '2026-11-30' ? [event('e1', today, '09:00', '09:15', 'Daily standup'), event('e2', today, '11:30', '12:00', '1:1 with Sam'),
              event('e3', today, '14:00', '15:00', ''), event('e4', '2026-12-04', '10:00', '11:00', 'Release review')] : [] }),
          'agenda:board': args => ({ from: args.from, columns: [{ localDate: args.from, partial: false, tasks: args.from === today ? [
            task('c1', 'Fix CSV export dropping time zones', { estimateMinutes: 90 }), task('c3', 'Draft Q1 test plan', { estimateMinutes: 60 }),
            task('c4', 'Renew parking permit'), task('c0', 'Send weekly status', { status: 'done' })] : [] }] }),
          'agenda:upcomingPage': args => args.from === '2026-12-03' ? { nextCursor: null, items: [
              { date: '2026-12-03', publicId: 'u1', title: 'Ship Klaxon 2.0.7 release', kind: 'planned' },
              { date: '2026-12-03', at: at('2026-12-03', '08:00'), publicId: 'r1', title: 'Take out recycling', kind: 'reminder' },
              { date: '2026-12-04', publicId: 'u2', title: 'Draft Q1 test plan for firmware release', kind: 'deadline' },
              { date: '2026-12-04', publicId: 'w1', title: 'IT approval for Klaxon in Microsoft Entra', kind: 'follow_up' }] }
            : { nextCursor: null, items: [] },
          'tasks:list': () => ({ isDone: true, continueCursor: 'end', page: [
            task('w1', 'IT approval for Klaxon in Microsoft Entra', { status: 'waiting', waitingPerson: 'IT', waitingReason: 'Security review',
              followUpDate: '2026-12-04', revision: 9, plannedDate: undefined }),
            task('w2', 'Vendor quote for the test fixtures', { status: 'waiting', waitingPerson: 'Casey', revision: 4, plannedDate: undefined })] }),
          'agenda:unplannedCommitments': () => ({ nextCursor: null, items: [
            { publicId: 'n1', title: 'Document the busy-only calendar grant', status: 'ready' },
            { publicId: 'n2', title: 'Write MergeLane migration notes', status: 'in_progress' }] }),
        };
        let mutations = $state([]);
        let reads = $state([]);
        let opened = $state('');
        const client = {
          connectionState: () => ({ connectionCount: 1 }),
          onUpdate(query, args, receive, fail) {
            const name = getFunctionName(query);
            queueMicrotask(() => {
              const value = responses[name]?.(args);
              if (value === undefined) return;
              if (value instanceof Error) fail(value); else receive(value);
            });
            const stop = () => {};
            stop.getCurrentValue = () => undefined;
            return stop;
          },
          async query(fn, args) {
            const name = getFunctionName(fn);
            reads = [...reads, { name, args }];
            // A task read on demand, for lists that name a task only by ID.
            if (name === 'tasks:get') return task(args.publicId, 'Read on demand', { revision: 12 });
            return responses[name]?.(args);
          },
          async mutation(fn, args) {
            const name = getFunctionName(fn);
            mutations = [...mutations, { name, command: args.command }];
            const busy = { startAt: at(today, '14:00'), endAt: at(today, '15:00') };
            if (name === 'calendar:apply' && args.command.kind === 'block.create' && args.command.startAt < busy.endAt && busy.startAt < args.command.endAt) {
              throw new ConvexError({ code: 'CALENDAR_CONFLICT', conflicts: [{ kind: 'event', publicId: 'e3', ...busy }] });
            }
            return { revision: 4, activityEventId: 'event', targetPublicId: args.command.publicId };
          },
        };
      </script>
      <!-- The shell's phone content area: the page background with a 16px gutter. -->
      <div class="planner-shell" data-planner-theme="dark" style="background: var(--planner-background); min-block-size: 100vh">
        <div class="planner-view" style="padding: 16px 16px 32px">
          {#if pageName === 'calendar'}
            <CalendarPhone {client} workspaceId="w" connectionCount={params.has('offline') ? undefined : 1}
              onOpenTask={id => opened = id} onUnauthenticated={() => {}} onWorkspaceUnavailable={() => {}} />
          {:else}
            <TasksPhone {client} workspaceId="w" connectionCount={1} view={params.get('view') ?? 'today'}
              counts={{ inbox: { count: 5, partial: false }, waiting: { count: 2, partial: false } }}
              onOpenTask={id => opened = id} onUnauthenticated={() => {}} onWorkspaceUnavailable={() => {}} />
          {/if}
        </div>
        <output aria-label="Mutations">{JSON.stringify(mutations)}</output>
        <output aria-label="Reads">{JSON.stringify(reads)}</output>
        <output aria-label="Opened task">{opened}</output>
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

async function open(t, query = '') {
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
  await page.clock.setFixedTime(new Date(now));
  await page.goto(`${origin}${appPath}${query}`);
  return page;
}

const mutations = async page => JSON.parse(await page.getByRole('status', { name: 'Mutations' }).textContent() || '[]');
const shot = (page, name) => process.env.KLAXON_SCREENSHOT_DIR
  ? page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, name) }) : undefined;

test('the phone calendar shows the week, the day on an hour grid and the tasks still to schedule', async t => {
  const page = await open(t, '?page=calendar');
  await page.getByRole('heading', { level: 1, name: 'Calendar' }).waitFor();
  const grid = page.getByRole('group', { name: 'Schedule for Wednesday, December 2' });
  await grid.getByText('Daily standup').waitFor();
  assert.equal(await page.locator('.kp-title p').textContent(), 'December 2026');
  // Monday first; the chosen day is pressed, and days with meetings or blocks carry a dot.
  const strip = page.getByRole('group', { name: 'Days of this week' });
  assert.deepEqual(await strip.getByRole('button').locator('.kp-day-number').allTextContents(), ['30', '1', '2', '3', '4', '5', '6']);
  assert.equal(await strip.getByRole('button', { pressed: true }).getAttribute('aria-label'), 'Wednesday, December 2, today, has meetings or time blocks');
  assert.deepEqual(await strip.locator('[data-marked]').locator('.kp-day-number').allTextContents(), ['2', '4']);
  // Meetings, time blocks and an untitled busy meeting, each styled by kind.
  assert.deepEqual(await grid.getByRole('listitem').evaluateAll(items => items.map(item => [item.querySelector('b').textContent, item.dataset.kind])), [
    ['Daily standup', 'event'], ['Fix CSV export dropping time zones', 'block'], ['1:1 with Sam', 'event'], ['Review Klaxon #24', 'block'], ['Busy', 'busy']]);
  await page.getByRole('img', { name: 'Now, 10:40 am' }).waitFor();
  // Only open tasks without a time are offered.
  const tray = page.getByRole('region', { name: 'To schedule' });
  assert.deepEqual(await tray.locator('.kp-cal-pick > span:first-child').allTextContents(), ['Draft Q1 test plan', 'Renew parking permit']);
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
  await shot(page, 'calendar-phone.png');

  // Another day in the strip.
  await strip.getByRole('button', { name: /^Friday, December 4/ }).click();
  await page.getByRole('group', { name: 'Schedule for Friday, December 4' }).getByText('Release review').waitFor();
  await page.getByRole('button', { name: 'Today', exact: true }).click();
  await grid.getByText('Daily standup').waitFor();
});

test('a task from the tray gets a time by typing one or tapping the grid, and a block can be removed', async t => {
  const page = await open(t, '?page=calendar');
  const tray = page.getByRole('region', { name: 'To schedule' });
  const grid = page.getByRole('group', { name: 'Schedule for Wednesday, December 2' });
  await tray.getByRole('button', { name: /Draft Q1 test plan/ }).click();
  // The next quarter hour is offered; typing another time and confirming blocks the task's estimate from there.
  const start = tray.getByLabel('Start time');
  assert.equal(await start.inputValue(), '10:45');
  await start.fill('15:30');
  await tray.getByRole('button', { name: 'Block 1:00' }).click();
  await page.getByText('Blocked 3:30 pm–4:30 pm for “Draft Q1 test plan”').first().waitFor();
  const [typed] = await mutations(page);
  assert.equal(typed.name, 'calendar:apply');
  assert.deepEqual({ ...typed.command, publicId: '' }, { kind: 'block.create', publicId: '', startAt: Date.parse('2026-12-02T15:30:00Z'),
    endAt: Date.parse('2026-12-02T16:30:00Z'), timezone: 'UTC', taskPublicId: 'c3' });

  // A tap on the grid uses that time, to the quarter hour. A task without an estimate gets half an hour.
  await tray.getByRole('button', { name: /Renew parking permit/ }).click();
  const box = await grid.boundingBox();
  // The grid starts at 8 am and an hour is 52px tall: 8.6 hours down is 4:36 pm, which snaps to 4:30.
  await page.mouse.click(box.x + 200, box.y + 8.6 * 52);
  await page.getByText('Blocked 4:30 pm–5:00 pm for “Renew parking permit”').first().waitFor();
  assert.equal((await mutations(page))[1].command.startAt, Date.parse('2026-12-02T16:30:00Z'));

  // A time that overlaps a meeting is refused in words, and the task stays picked.
  await tray.getByRole('button', { name: /Draft Q1 test plan/ }).click();
  await start.fill('14:30');
  await tray.getByRole('button', { name: 'Block 1:00' }).click();
  await page.getByText('2:30 pm–3:30 pm overlaps busy time. Choose a free time.').first().waitFor();
  await tray.getByRole('button', { name: 'Cancel' }).click();

  // Tapping a time block offers its task and its removal.
  await grid.getByRole('button', { name: /Review Klaxon #24/ }).click();
  await tray.getByRole('button', { name: 'Open task' }).click();
  assert.equal(await page.getByRole('status', { name: 'Opened task' }).textContent(), 'c2');
  await tray.getByRole('button', { name: 'Remove time block' }).click();
  assert.deepEqual((await mutations(page)).at(-1), { name: 'calendar:apply', command: { kind: 'block.remove', publicId: 'b2', expectedRevision: 2 } });
});

test('the phone Tasks page lists what is beyond today as Upcoming, Waiting and No date', async t => {
  const page = await open(t, '?page=tasks');
  await page.getByRole('heading', { level: 1, name: 'Tasks' }).waitFor();
  const tabs = page.getByRole('tablist', { name: 'Task views' });
  await page.getByRole('heading', { level: 2, name: 'Tomorrow · Thu, Dec 3' }).waitFor();
  assert.deepEqual(await tabs.getByRole('tab').allTextContents(), ['Upcoming', 'Waiting · 2', 'No date · 2']);
  assert.equal(await tabs.getByRole('tab', { selected: true }).textContent(), 'Upcoming');
  // Upcoming starts tomorrow and groups by day; each card says why it is there.
  assert.deepEqual(await page.getByRole('heading', { level: 2 }).allTextContents(), ['Tomorrow · Thu, Dec 3', 'Fri, Dec 4']);
  assert.deepEqual((await page.locator('.kp-card .kp-meta').allTextContents()).map(text => text.replace(/\s+/g, ' ').trim()),
    ['Planned', 'Reminder 8:00 am', 'Due', 'Follow up']);
  assert.equal(await page.getByRole('link', { name: 'Take out recycling' }).getAttribute('href'), '#/reminders/r1');
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
  await shot(page, 'tasks-phone.png');

  // These lists name a task only by ID, so completing one reads its revision first.
  await page.getByRole('button', { name: 'Mark “Ship Klaxon 2.0.7 release” done' }).click();
  await page.getByText('Completed “Ship Klaxon 2.0.7 release”').first().waitFor();
  assert.deepEqual(JSON.parse(await page.getByRole('status', { name: 'Reads' }).textContent()).at(-1), { name: 'tasks:get', args: { workspaceId: 'w', publicId: 'u1' } });
  assert.deepEqual((await mutations(page)).at(-1), { name: 'tasks:apply', command: { kind: 'task.update', publicId: 'u1', expectedRevision: 12, patch: { status: 'done' } } });
  await page.getByRole('button', { name: 'Draft Q1 test plan for firmware release', exact: true }).click();
  assert.equal(await page.getByRole('status', { name: 'Opened task' }).textContent(), 'u2');
  await page.getByRole('button', { name: 'Next week' }).click();
  await page.getByText('Nothing planned or due this week.').waitFor();

  // Waiting: who and why, then the follow-up day. Its rows carry a revision, so no extra read is needed.
  await tabs.getByRole('tab', { name: /^Waiting/ }).click();
  await page.getByText('Waiting on IT').waitFor();
  assert.deepEqual((await page.locator('.kp-card').first().locator('.kp-meta').allTextContents()).map(text => text.replace(/\s+/g, ' ').trim()),
    ['Waiting on IT Security review', 'Follow up Fri']);
  await shot(page, 'tasks-waiting-phone.png');
  await page.getByRole('button', { name: 'Mark “Vendor quote for the test fixtures” done' }).click();
  assert.deepEqual((await mutations(page)).at(-1).command, { kind: 'task.update', publicId: 'w2', expectedRevision: 4, patch: { status: 'done' } });

  // No date: one tap plans a task for today.
  await tabs.getByRole('tab', { name: /^No date/ }).press('Enter');
  await page.getByRole('button', { name: 'Plan “Document the busy-only calendar grant” for today' }).click();
  await page.getByText('Planned “Document the busy-only calendar grant” for today').first().waitFor();
  assert.deepEqual((await mutations(page)).at(-1).command, { kind: 'task.update', publicId: 'n1', expectedRevision: 12, patch: { plannedDate: '2026-12-02' } });
  assert.equal(await page.locator('.kp-card').nth(1).locator('.kp-meta').textContent(), 'In progress');
});

test('the Waiting route opens the Tasks page on its Waiting tab', async t => {
  const page = await open(t, '?page=tasks&view=waiting');
  await page.getByText('Waiting on IT').waitFor();
  assert.equal(await page.getByRole('tablist', { name: 'Task views' }).getByRole('tab', { selected: true }).textContent(), 'Waiting · 2');
});
