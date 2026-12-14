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
        const scenario = params.get('scenario') ?? 'data';
        const today = '2026-12-02';
        const at = (date, clock) => Date.parse(date + 'T' + clock + ':00Z');
        const task = (publicId, title, fields = {}) => ({ publicId, title, status: 'ready', revision: 3, priority: 'normal', rank: 0, plannedDate: today, ...fields });
        const block = (id, start, end, taskPublicId, taskTitle, fields = {}) => ({ publicId: id, revision: 2, localDate: today, timezone: 'UTC', locked: false,
          origin: 'manual', startAt: at(today, start), endAt: at(today, end), taskPublicId, taskTitle, ...fields });
        const event = (id, date, start, end, title) => ({ publicId: id, revision: 1, localDate: date, timezone: 'UTC', provider: 'outlook',
          allDay: false, availability: 'busy', connectionState: 'active', startAt: at(date, start), endAt: at(date, end), title });
        // A long planner, three rows to a page: more upcoming work, waiting tasks and undated tasks than one page holds.
        // Rows keep their place by "order", and a cursor names the last row of its page, as the server's cursors do.
        const pageRows = Number(params.get('rows') ?? 3);
        const row = (prefix, index, fields = {}) => ({ order: index * 10, publicId: prefix + index, title: prefix.toUpperCase() + ' task ' + index, ...fields });
        const long = {
          upcoming: [1, 2, 3, 4, 5, 6, 7].map(index => row('u', index, { date: index < 6 ? '2026-12-03' : '2026-12-04', kind: 'planned' })),
          waiting: [1, 2, 3, 4, 5].map(index => ({ ...task('', ''), ...row('w', index, { status: 'waiting', plannedDate: undefined }) })),
          unplanned: [1, 2, 3, 4].map(index => row('n', index, { status: 'ready' })),
          done: [1, 2, 3, 4, 5].map(index => ({ ...task('', ''), ...row('d', index, { status: 'done', plannedDate: undefined }) })),
        };
        // A list longer than a screen: 45 tasks without a date, read a page at a time as the list is scrolled.
        const many = Array.from({ length: 45 }, (_, index) => row('m', index + 1, { status: 'ready' }));
        const finished = [task('d1', 'Send the November invoice', { status: 'done', revision: 7 }),
          task('d2', 'Renew the domain', { status: 'done', revision: 2 })];
        // With "fail", the first read of a page after the first is refused once.
        let refused = !params.has('fail');
        const pageOf = (rows, cursor) => {
          const rest = rows.filter(item => cursor == null || item.order > Number(cursor)).sort((a, b) => a.order - b.order);
          const items = rest.slice(0, pageRows);
          return { items: items.map(({ order, ...item }) => item), next: rest.length > pageRows ? String(items.at(-1).order) : null };
        };
        // A fuller week, as a computer's window shows it: several days, each kind of row, and one title long enough to wrap.
        const week = {
          upcoming: [
            { date: '2026-12-03', publicId: 'u1', title: 'Ship Klaxon 2.0.7 release', kind: 'planned' },
            { date: '2026-12-03', at: at('2026-12-03', '08:00'), publicId: 'r1', title: 'Take out recycling', kind: 'reminder' },
            { date: '2026-12-03', publicId: 'u3', title: 'Review PR: Refresh Outlook sync window daily', kind: 'planned' },
            { date: '2026-12-04', publicId: 'u2', title: 'Draft Q1 test plan for firmware release', kind: 'deadline' },
            { date: '2026-12-04', publicId: 'w1', title: 'IT approval for Klaxon in Microsoft Entra', kind: 'follow_up' },
            { date: '2026-12-04', publicId: 'u4', title: 'Write up the calendar sync outage: the timeline, what the retry window hid from the status page, '
              + 'and the follow-up work for the Outlook connector', kind: 'planned' },
            { date: '2026-12-07', publicId: 'u5', title: 'Flaky Android login test', kind: 'planned' },
            { date: '2026-12-07', publicId: 'u6', title: 'Renew parking permit', kind: 'deadline' },
            { date: '2026-12-07', at: at('2026-12-07', '09:00'), publicId: 'r2', title: 'Pay quarterly taxes', kind: 'reminder', dormant: true },
            { date: '2026-12-08', publicId: 'u7', title: 'Write MergeLane migration notes', kind: 'planned' }],
          waiting: [
            task('w1', 'IT approval for Klaxon in Microsoft Entra', { status: 'waiting', waitingPerson: 'IT', waitingReason: 'Security review',
              followUpDate: '2026-12-04', revision: 9, plannedDate: undefined }),
            task('w2', 'Vendor quote for the test fixtures', { status: 'waiting', waitingPerson: 'Casey', revision: 4, plannedDate: undefined }),
            task('w3', 'Design review of the lock screen widget', { status: 'waiting', waitingPerson: 'Jordan', waitingReason: 'Back on Monday',
              followUpDate: '2026-12-01', revision: 2, plannedDate: undefined }),
            task('w4', 'Signed contract for the device lab', { status: 'waiting', revision: 6, plannedDate: undefined })],
          unplanned: [
            { publicId: 'n1', title: 'Document the busy-only calendar grant', status: 'ready' },
            { publicId: 'n2', title: 'Write MergeLane migration notes', status: 'in_progress' },
            { publicId: 'n3', title: 'Try the new arm64 build on the Pixel', status: 'ready' },
            { publicId: 'n4', title: 'Sort the test fixtures by release', status: 'ready' },
            { publicId: 'n5', title: 'Read the Entra conditional access guide', status: 'in_progress' }],
        };
        let zoneReads = 0;
        const responses = {
          // The planner's time zone cannot be read at first; a second try gets it.
          'planning:getPreferences': () => scenario === 'no-zone' && zoneReads++ === 0 ? new ConvexError({ code: 'INTERNAL' })
            : { timezone: 'UTC', publicId: 'prefs', revision: 1 },
          'calendar:list': args => ({ localDate: args.localDate, timezone: 'UTC', startAt: 0, endAt: 0, blocks: args.localDate === '2026-11-30' ? [
              block('b1', '09:30', '11:00', 'c1', 'Fix CSV export dropping time zones'), block('b2', '13:00', '13:45', 'c2', 'Review Klaxon #24'),
              // Held: one block locked on the desktop calendar, and one whose task is finished.
              ...(scenario === 'held' ? [block('b3', '16:00', '16:30', 'c5', 'Prepare the demo', { locked: true }),
                block('b4', '17:00', '17:30', 'c0', 'Send weekly status', { taskStatus: 'done' })] : [])] : [],
            events: args.localDate === '2026-11-30' ? [event('e1', today, '09:00', '09:15', 'Daily standup'), event('e2', today, '11:30', '12:00', '1:1 with Sam'),
              event('e3', today, '14:00', '15:00', ''), event('e4', '2026-12-04', '10:00', '11:00', 'Release review')] : [] }),
          'agenda:board': args => ({ from: args.from, columns: [{ localDate: args.from, partial: false, tasks: args.from === today ? [
            task('c1', 'Fix CSV export dropping time zones', { estimateMinutes: 90 }), task('c3', 'Draft Q1 test plan', { estimateMinutes: 60 }),
            task('c4', 'Renew parking permit'), task('c0', 'Send weekly status', { status: 'done' }),
            // Today's column also carries work planned earlier, when the page says which day today is.
            ...(args.today ? [task('c6', 'Chase the overdue invoice', { plannedDate: '2026-11-30' })] : [])] : [] }] }),
          'agenda:upcomingPage': args => scenario === 'long' ? (page => ({ items: page.items, nextCursor: page.next }))(
              pageOf(args.from === '2026-12-03' ? long.upcoming : [], args.cursor))
            : scenario === 'week' ? { nextCursor: null, items: args.from === '2026-12-03' ? week.upcoming : [] }
            : args.from === '2026-12-03' ? { nextCursor: null, items: [
              { date: '2026-12-03', publicId: 'u1', title: 'Ship Klaxon 2.0.7 release', kind: 'planned' },
              { date: '2026-12-03', at: at('2026-12-03', '08:00'), publicId: 'r1', title: 'Take out recycling', kind: 'reminder' },
              { date: '2026-12-04', publicId: 'u2', title: 'Draft Q1 test plan for firmware release', kind: 'deadline' },
              { date: '2026-12-04', publicId: 'w1', title: 'IT approval for Klaxon in Microsoft Entra', kind: 'follow_up' }] }
            : { nextCursor: null, items: [] },
          'tasks:list': args => args.filter.status === 'done' ? (scenario === 'long'
              ? (page => ({ page: page.items, isDone: page.next === null, continueCursor: page.next ?? 'end' }))(pageOf(long.done, args.paginationOpts.cursor))
              : { isDone: true, continueCursor: 'end', page: finished })
            : scenario === 'long' ? (page => ({ page: page.items, isDone: page.next === null, continueCursor: page.next ?? 'end' }))(
              pageOf(long.waiting, args.paginationOpts.cursor))
            : scenario === 'week' ? { isDone: true, continueCursor: 'end', page: week.waiting }
            : ({ isDone: true, continueCursor: 'end', page: [
            task('w1', 'IT approval for Klaxon in Microsoft Entra', { status: 'waiting', waitingPerson: 'IT', waitingReason: 'Security review',
              followUpDate: '2026-12-04', revision: 9, plannedDate: undefined }),
            task('w2', 'Vendor quote for the test fixtures', { status: 'waiting', waitingPerson: 'Casey', revision: 4, plannedDate: undefined })] }),
          'agenda:unplannedCommitments': args => scenario === 'many' ? (args.cursor && !refused ? (refused = true, new ConvexError({ code: 'INTERNAL' }))
              : (page => ({ items: page.items, nextCursor: page.next }))(pageOf(many, args.cursor)))
            : scenario === 'long' ? (page => ({ items: page.items, nextCursor: page.next }))(pageOf(long.unplanned, args.cursor))
            : scenario === 'week' ? { nextCursor: null, items: week.unplanned }
            : ({ nextCursor: null, items: [
            { publicId: 'n1', title: 'Document the busy-only calendar grant', status: 'ready' },
            { publicId: 'n2', title: 'Write MergeLane migration notes', status: 'in_progress' }] }),
        };
        let mutations = $state([]);
        let reads = $state([]);
        let opened = $state('');
        // Every query the page watches, in the order it started watching.
        const fixture = globalThis.fixture = { watched: [] };
        const subscriptions = new Set();
        const deliver = entry => {
          if (!subscriptions.has(entry)) return;
          const value = responses[entry.name]?.(entry.args);
          if (value === undefined) return;
          if (value instanceof Error) entry.fail(value); else entry.receive(value);
        };
        const publish = () => { for (const entry of [...subscriptions]) deliver(entry); };
        // Another device plans a task: it lands among the upcoming rows by its order.
        fixture.addUpcoming = (order, title) => {
          long.upcoming.push({ order, publicId: 'x' + order, title, date: '2026-12-03', kind: 'planned' });
          publish();
        };
        const client = {
          connectionState: () => ({ connectionCount: 1 }),
          onUpdate(query, args, receive, fail) {
            const entry = { name: getFunctionName(query), args, receive, fail };
            fixture.watched.push({ name: entry.name, args });
            subscriptions.add(entry);
            queueMicrotask(() => deliver(entry));
            const stop = () => { subscriptions.delete(entry); };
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
            // Held: since the page read them, one block was locked on the desktop and the other's task was finished.
            if (scenario === 'held' && args.command.kind === 'block.remove') {
              throw new ConvexError({ code: args.command.publicId === 'b1' ? 'BLOCK_LOCKED' : 'TASK_CLOSED' });
            }
            if (name === 'tasks:apply' && args.command.kind === 'task.update') {
              // A finished task leaves every list, and a planned one leaves No date; the lists that watch them hear of it.
              const gone = list => { const at = list.findIndex(item => item.publicId === args.command.publicId); if (at !== -1) list.splice(at, 1); };
              if (args.command.patch.status === 'done') Object.values(long).forEach(gone);
              else gone(long.unplanned);
              publish();
            }
            return { revision: 4, activityEventId: 'event', targetPublicId: args.command.publicId };
          },
        };
      </script>
      {#snippet content()}
        {#if pageName === 'calendar'}
          <CalendarPhone {client} workspaceId="w" connectionCount={params.has('offline') ? undefined : 1}
            onOpenTask={id => opened = id} onUnauthenticated={() => {}} onWorkspaceUnavailable={() => {}} />
        {:else}
          <TasksPhone {client} workspaceId="w" connectionCount={1} view={params.get('view') ?? 'today'}
            counts={{ inbox: { count: 5, partial: false }, waiting: { count: scenario === 'week' ? 4 : 2, partial: false } }}
            onOpenTask={id => opened = id} onUnauthenticated={() => {}} onWorkspaceUnavailable={() => {}} />
        {/if}
      {/snippet}
      {#snippet outputs()}
        <output aria-label="Mutations">{JSON.stringify(mutations)}</output>
        <output aria-label="Reads">{JSON.stringify(reads)}</output>
        <output aria-label="Opened task">{opened}</output>
      {/snippet}
      {#if params.get('frame') === 'desktop'}
        <!-- The app's desktop frame: the top bar on the window chrome and the page in the rounded panel. -->
        <div class="planner-shell" data-planner-theme={params.get('theme') ?? 'dark'}>
          <div class="planner-workspace">
            <header class="planner-header">
              <span class="planner-brand planner-header-brand">Klaxon</span>
              <div class="planner-topnav" style="flex: 1"><nav aria-label="Planner"><div class="planner-links">
                {#each ['Board', 'Tasks', 'Calendar', 'Notes', 'Reminders', 'Dot'] as name (name)}
                  <a href={'#/' + name.toLowerCase()} aria-current={name === 'Tasks' ? 'page' : undefined}>{name}</a>
                {/each}
              </div></nav></div>
            </header>
            <main class="planner-main"><div class="planner-view"><div class="planner-page">{@render content()}</div></div></main>
          </div>
          <div style="position: absolute; inset-block-start: 0; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%)">{@render outputs()}</div>
        </div>
      {:else}
        <!-- The shell's phone content area: the page background with a 16px gutter. -->
        <div class="planner-shell" data-planner-theme="dark" style="background: var(--planner-background); min-block-size: 100vh">
          <div class="planner-view" style="padding: 16px 16px 32px">{@render content()}</div>
          {@render outputs()}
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

const phone = { width: 390, height: 844 };

async function open(t, query = '', viewport = phone, options = {}) {
  const context = await browser.newContext({ viewport, ...options });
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

/** A finger on a touch screen, moved from one point to another in even steps, through the browser's own touch input. */
async function touchDrag(page, from, to, steps = 10) {
  const cdp = await page.context().newCDPSession(page);
  const point = step => ({ x: from.x + (to.x - from.x) * step / steps, y: from.y + (to.y - from.y) * step / steps });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(0)] });
  for (let step = 1; step <= steps; step++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(step)] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
  // The views slide out and in again.
  await page.waitForTimeout(450);
}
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
  // Today's tray also offers work carried over from earlier days, which the board lists only when told which day today is.
  assert.deepEqual(await tray.locator('.kp-cal-pick > span:first-child').allTextContents(),
    ['Draft Q1 test plan', 'Renew parking permit', 'Chase the overdue invoice']);
  const boards = async () => (await page.evaluate(() => globalThis.fixture.watched)).filter(read => read.name === 'agenda:board').map(read => read.args);
  assert.deepEqual(await boards(), [{ workspaceId: 'w', from: '2026-12-02', days: 1, today: { localDate: '2026-12-02', timezone: 'UTC' } }]);
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
  await shot(page, 'calendar-phone.png');

  // Another day in the strip.
  await strip.getByRole('button', { name: /^Friday, December 4/ }).click();
  await page.getByRole('group', { name: 'Schedule for Friday, December 4' }).getByText('Release review').waitFor();
  assert.deepEqual((await boards()).at(-1), { workspaceId: 'w', from: '2026-12-04', days: 1 });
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
  // Removing asks first: the first tap only puts the question, and Cancel takes it back.
  const sent = (await mutations(page)).length;
  await tray.getByRole('button', { name: 'Remove time block' }).click();
  const confirm = tray.getByRole('group', { name: 'Remove time block' });
  await confirm.getByText('Remove this time block?').waitFor();
  await shot(page, 'calendar-remove-phone.png');
  assert.equal(await confirm.getByRole('button', { name: 'Cancel' }).evaluate(element => element === globalThis.document.activeElement), true);
  assert.ok((await confirm.getByRole('button', { name: 'Remove', exact: true }).boundingBox()).height >= 36);
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await confirm.count(), 0);
  assert.equal((await mutations(page)).length, sent);
  await tray.getByRole('button', { name: 'Remove time block' }).click();
  await confirm.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByText('Removed the time block for “Review Klaxon #24”').first().waitFor();
  assert.deepEqual((await mutations(page)).at(-1), { name: 'calendar:apply', command: { kind: 'block.remove', publicId: 'b2', expectedRevision: 2 } });
});

test('a locked block, or the block of a finished task, says why it cannot be removed', async t => {
  const page = await open(t, '?page=calendar&scenario=held');
  const tray = page.getByRole('region', { name: 'To schedule' });
  const grid = page.getByRole('group', { name: 'Schedule for Wednesday, December 2' });
  // The workspace would refuse both, so Remove is not offered; the task still opens.
  await grid.getByRole('button', { name: /Prepare the demo/ }).click();
  await tray.getByText('Locked on the desktop calendar, so it cannot be removed here.').waitFor();
  await shot(page, 'calendar-locked-phone.png');
  assert.deepEqual(await tray.getByRole('button').allTextContents(), ['Open task', 'Close']);
  await grid.getByRole('button', { name: /Send weekly status/ }).click();
  await tray.getByText('Its task is finished, so this time block stays as a record.').waitFor();
  assert.deepEqual(await tray.getByRole('button').allTextContents(), ['Open task', 'Close']);
  assert.deepEqual(await mutations(page), []);

  // A block locked on the desktop after this page read it: the refusal says so, not that the block changed.
  await grid.getByRole('button', { name: /Fix CSV export/ }).click();
  await tray.getByRole('button', { name: 'Remove time block' }).click();
  await tray.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByText('This time block is locked. Unlock it on the desktop calendar to remove it.').first().waitFor();
  await page.getByRole('button', { name: 'Dismiss notification' }).click();
  // The question is withdrawn with the refusal, and choosing another block never carries it over.
  assert.equal(await tray.getByText('Remove this time block?').count(), 0);
  await tray.getByRole('button', { name: 'Remove time block' }).click();
  await grid.getByRole('button', { name: /Review Klaxon #24/ }).click();
  assert.equal(await tray.getByText('Remove this time block?').count(), 0);
  await tray.getByRole('button', { name: 'Remove time block' }).click();
  await tray.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByText('This time block stays as a record of its finished task.').first().waitFor();
});

test('the phone Tasks page lists what is beyond today as Upcoming, Waiting and No date', async t => {
  const page = await open(t, '?page=tasks');
  await page.getByRole('heading', { level: 1, name: 'Tasks' }).waitFor();
  const tabs = page.getByRole('tablist', { name: 'Task views' });
  await page.getByRole('heading', { level: 2, name: 'Tomorrow · Thu, Dec 3' }).waitFor();
  assert.deepEqual(await tabs.getByRole('tab').allTextContents(), ['Upcoming', 'Waiting · 2', 'No date · 2', 'Done']);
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

  // Done: finished tasks, each of which opens; it is read only once its tab is opened.
  const doneReads = async () => (await page.evaluate(() => globalThis.fixture.watched)).filter(read => read.args.filter?.status === 'done').length;
  assert.equal(await doneReads(), 0);
  await tabs.getByRole('tab', { name: 'Done' }).click();
  const finished = page.getByRole('list', { name: 'Finished tasks' });
  await finished.getByRole('button', { name: 'Send the November invoice', exact: true }).waitFor();
  assert.deepEqual(await finished.locator('.kp-card-title').allTextContents(), ['Send the November invoice', 'Renew the domain']);
  assert.equal(await finished.getByRole('button', { name: /^Mark/ }).count(), 0);
  assert.deepEqual((await page.evaluate(() => globalThis.fixture.watched)).filter(read => read.args.filter?.status === 'done').map(read => read.args),
    [{ workspaceId: 'w', filter: { kind: 'rankedStatus', status: 'done' }, paginationOpts: { cursor: null, numItems: 25 } }]);
  await shot(page, 'tasks-done-phone.png');
  await finished.getByRole('button', { name: 'Renew the domain', exact: true }).click();
  assert.equal(await page.getByRole('status', { name: 'Opened task' }).textContent(), 'd2');
});

test('the Waiting route opens the Tasks page on its Waiting tab', async t => {
  const page = await open(t, '?page=tasks&view=waiting');
  await page.getByText('Waiting on IT').waitFor();
  assert.equal(await page.getByRole('tablist', { name: 'Task views' }).getByRole('tab', { selected: true }).textContent(), 'Waiting · 2');
});

test('every page loaded at the end of the list stays live, so a change on any page shows and no row is lost', async t => {
  const page = await open(t, '?page=tasks&scenario=long');
  const titles = () => page.locator('.kp-card .kp-card-title').allTextContents();
  // The whole list fits on the screen, so each next page loads by itself, once, until there are no more.
  await page.getByRole('button', { name: 'U task 7', exact: true }).waitFor();
  assert.deepEqual(await titles(), ['U task 1', 'U task 2', 'U task 3', 'U task 4', 'U task 5', 'U task 6', 'U task 7']);
  assert.equal(await page.getByRole('button', { name: 'Show more' }).count(), 0);
  assert.equal(await page.getByRole('status').filter({ hasText: 'Loading…' }).count(), 0);
  const cursors = async () => (await page.evaluate(() => globalThis.fixture.watched)).filter(read => read.name === 'agenda:upcomingPage')
    .map(read => read.args.cursor);
  assert.deepEqual(await cursors(), [null, '30', '60']);

  // A task finished on the first page: the rows of the later pages stay, nothing shows twice, and the pages fill up again.
  await page.getByRole('button', { name: 'Mark “U task 2” done' }).click();
  await page.getByText('Completed “U task 2”').first().waitFor();
  await page.waitForFunction(() => globalThis.document.querySelectorAll('.kp-card').length === 6);
  assert.deepEqual(await titles(), ['U task 1', 'U task 3', 'U task 4', 'U task 5', 'U task 6', 'U task 7']);
  // A task finished on a later page leaves the list, as the message says.
  await page.getByRole('button', { name: 'Mark “U task 5” done' }).click();
  await page.getByText('Completed “U task 5”').first().waitFor();
  assert.deepEqual(await titles(), ['U task 1', 'U task 3', 'U task 4', 'U task 6', 'U task 7']);

  // Another device plans a task that lands on the first page. The row it pushes off that page is still listed.
  await page.evaluate(() => globalThis.fixture.addUpcoming(15, 'Planned elsewhere'));
  await page.getByRole('button', { name: 'Planned elsewhere', exact: true }).waitFor();
  assert.deepEqual(await titles(), ['U task 1', 'Planned elsewhere', 'U task 3', 'U task 4', 'U task 6', 'U task 7']);
  // Each page starts where the page before it ends now, and a page that was dropped is not asked for again by itself.
  const asked = await cursors();
  assert.deepEqual(asked.slice(0, 3), [null, '30', '60']);
  assert.equal(asked.at(-1), '30');
  assert.deepEqual(await page.getByRole('heading', { level: 2 }).allTextContents(), ['Tomorrow · Thu, Dec 3', 'Fri, Dec 4']);
});

test('Waiting and No date go past their first page', async t => {
  const page = await open(t, '?page=tasks&scenario=long');
  const tabs = page.getByRole('tablist', { name: 'Task views' });
  const titles = () => page.locator('.kp-card .kp-card-title').allTextContents();
  // The tab counts the rows read so far; the next page loads by itself at the end of the list.
  await tabs.getByRole('tab', { name: /^No date/ }).click();
  await page.getByRole('button', { name: 'N task 4', exact: true }).waitFor();
  assert.deepEqual(await titles(), ['N task 1', 'N task 2', 'N task 3', 'N task 4']);
  assert.equal(await tabs.getByRole('tab', { selected: true }).textContent(), 'No date · 4');
  assert.equal(await page.getByRole('button', { name: 'Show more' }).count(), 0);
  // A task planned from the second page leaves the list.
  await page.getByRole('button', { name: 'Plan “N task 4” for today' }).click();
  await page.getByText('Planned “N task 4” for today').first().waitFor();
  assert.deepEqual(await titles(), ['N task 1', 'N task 2', 'N task 3']);

  await tabs.getByRole('tab', { name: /^Waiting/ }).click();
  await page.getByRole('button', { name: 'W task 5', exact: true }).waitFor();
  assert.deepEqual(await titles(), ['W task 1', 'W task 2', 'W task 3', 'W task 4', 'W task 5']);
  await page.getByRole('button', { name: 'Mark “W task 4” done' }).click();
  await page.getByText('Completed “W task 4”').first().waitFor();
  assert.deepEqual(await titles(), ['W task 1', 'W task 2', 'W task 3', 'W task 5']);
  const waiting = (await page.evaluate(() => globalThis.fixture.watched)).filter(read => read.name === 'tasks:list').map(read => read.args);
  assert.deepEqual(waiting.map(args => [args.filter, args.paginationOpts]), [
    [{ kind: 'rankedStatus', status: 'waiting' }, { cursor: null, numItems: 25 }],
    [{ kind: 'rankedStatus', status: 'waiting' }, { cursor: '30', numItems: 25 }]]);

  // Done goes past its first page the same way.
  await tabs.getByRole('tab', { name: 'Done' }).click();
  await page.getByRole('button', { name: 'D task 5', exact: true }).waitFor();
  assert.deepEqual(await titles(), ['D task 1', 'D task 2', 'D task 3', 'D task 4', 'D task 5']);
});

test('scrolling near the end of a long list loads its next page once, says so while it loads, and stops at the end', async t => {
  const page = await open(t, '?page=tasks&scenario=many&rows=20');
  const tabs = page.getByRole('tablist', { name: 'Task views' });
  const cards = page.locator('.kp-card');
  const asked = async () => (await page.evaluate(() => globalThis.fixture.watched)).filter(read => read.name === 'agenda:unplannedCommitments')
    .map(read => read.args.cursor);
  await tabs.getByRole('tab', { name: /^No date/ }).click();
  await page.getByRole('button', { name: 'M task 20', exact: true }).waitFor();
  // The end of the first page is well below the screen: nothing more is read until the list is scrolled.
  await page.waitForTimeout(300);
  assert.equal(await cards.count(), 20);
  assert.deepEqual(await asked(), [null]);
  assert.equal(await tabs.getByRole('tab', { selected: true }).textContent(), 'No date · 20+');

  // A little way down, the end of the first page comes within reach and the second page loads.
  await page.mouse.wheel(0, 500);
  await page.getByRole('button', { name: 'M task 40', exact: true }).waitFor();
  assert.deepEqual(await asked(), [null, '200']);
  // Scrolling about while the second page is the last one asks for nothing again.
  await page.mouse.wheel(0, -200);
  await page.mouse.wheel(0, 200);
  await page.waitForTimeout(200);
  assert.deepEqual(await asked(), [null, '200']);

  await page.evaluate(() => globalThis.scrollTo(0, globalThis.document.documentElement.scrollHeight));
  await page.getByRole('button', { name: 'M task 45', exact: true }).waitFor();
  assert.deepEqual(await asked(), [null, '200', '400']);
  assert.equal(await cards.count(), 45);
  // Everything is loaded: no status, no button, and nothing more is asked for.
  await page.evaluate(() => globalThis.scrollTo(0, globalThis.document.documentElement.scrollHeight));
  await page.waitForTimeout(200);
  assert.equal(await page.getByRole('status').filter({ hasText: 'Loading…' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Show more' }).count(), 0);
  assert.deepEqual(await asked(), [null, '200', '400']);
  assert.equal(await tabs.getByRole('tab', { selected: true }).textContent(), 'No date · 45');
  await shot(page, 'tasks-nodate-end-phone.png');
});

test('a next page that fails stops loading and offers Try again in its place', async t => {
  const page = await open(t, '?page=tasks&scenario=many&rows=20&fail');
  const tabs = page.getByRole('tablist', { name: 'Task views' });
  await tabs.getByRole('tab', { name: /^No date/ }).click();
  await page.getByRole('button', { name: 'M task 20', exact: true }).waitFor();
  await page.evaluate(() => globalThis.scrollTo(0, globalThis.document.documentElement.scrollHeight));
  const failed = page.getByRole('alert').filter({ hasText: 'Could not load more.' });
  await failed.waitFor();
  // The rows already read stay, and the failed page is not asked for again by scrolling.
  assert.equal(await page.locator('.kp-card').count(), 20);
  const asked = async () => (await page.evaluate(() => globalThis.fixture.watched)).filter(read => read.name === 'agenda:unplannedCommitments').length;
  const before = await asked();
  await page.mouse.wheel(0, -300);
  await page.mouse.wheel(0, 600);
  await page.waitForTimeout(200);
  assert.equal(await asked(), before);
  await shot(page, 'tasks-load-failed-phone.png');
  await failed.getByRole('button', { name: 'Try again' }).click();
  await page.getByRole('button', { name: 'M task 40', exact: true }).waitFor();
  assert.equal(await failed.count(), 0);
});

test('on a phone a sideways swipe moves between the Tasks views in order, and scrolling up and down does not', async t => {
  const page = await open(t, '?page=tasks&scenario=many&rows=20', phone, { hasTouch: true });
  const tabs = page.getByRole('tablist', { name: 'Task views' });
  const selected = () => tabs.getByRole('tab', { selected: true }).textContent();
  await page.getByRole('heading', { level: 2, name: 'Tomorrow · Thu, Dec 3' }).waitFor();
  assert.equal(await page.locator('section.tasks').evaluate(element => globalThis.getComputedStyle(element).touchAction), 'pan-y pinch-zoom');
  // Swiping right on the first view goes nowhere: the views do not wrap around.
  await touchDrag(page, { x: 60, y: 420 }, { x: 330, y: 430 });
  assert.equal(await selected(), 'Upcoming');
  // Swiping left moves one view along each time, starting on a card as well as on empty space.
  await touchDrag(page, { x: 330, y: 300 }, { x: 60, y: 310 });
  assert.equal(await selected(), 'Waiting · 2');
  assert.equal(await page.getByRole('status', { name: 'Opened task' }).textContent(), '');
  await touchDrag(page, { x: 330, y: 600 }, { x: 60, y: 600 });
  assert.match(await selected(), /^No date/);
  await page.getByRole('button', { name: 'M task 20', exact: true }).waitFor();
  assert.equal(await page.locator('#tasks-panel').evaluate(element => element.style.transform), '');

  // Up and down scrolls the list, even when it leans a little sideways; the view stays.
  const scrolled = () => page.evaluate(() => globalThis.scrollY);
  await touchDrag(page, { x: 200, y: 700 }, { x: 240, y: 250 });
  assert.ok(await scrolled() > 100, `scrolled ${await scrolled()}px`);
  assert.match(await selected(), /^No date/);
  // A sideways move too short to count is not a swipe either.
  await touchDrag(page, { x: 200, y: 500 }, { x: 192, y: 500 });
  assert.match(await selected(), /^No date/);

  // On to Done, the last view, which goes no further.
  await touchDrag(page, { x: 330, y: 500 }, { x: 60, y: 500 });
  assert.equal(await selected(), 'Done');
  await page.getByRole('button', { name: 'Send the November invoice', exact: true }).waitFor();
  await touchDrag(page, { x: 330, y: 500 }, { x: 60, y: 500 });
  assert.equal(await selected(), 'Done');
  // Back the other way, and the tabs still take a tap.
  await touchDrag(page, { x: 60, y: 500 }, { x: 330, y: 500 });
  assert.match(await selected(), /^No date/);
  await tabs.getByRole('tab', { name: 'Upcoming' }).click();
  assert.equal(await selected(), 'Upcoming');
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
});

test('a time zone that cannot be read is an error with a way to try again, not an endless wait', async t => {
  const page = await open(t, '?page=tasks&scenario=no-zone');
  await page.getByRole('alert').filter({ hasText: 'Could not load planning preferences.' }).waitFor();
  assert.equal(await page.getByText('Loading upcoming work…').count(), 0);
  // Waiting does not need the time zone, so it says nothing about it.
  const tabs = page.getByRole('tablist', { name: 'Task views' });
  await tabs.getByRole('tab', { name: /^Waiting/ }).click();
  await page.getByText('Waiting on IT').waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
  // Without a today to count from, the follow-up day is written as its date.
  assert.equal((await page.locator('.kp-card').first().locator('.kp-meta').last().textContent()).trim(), 'Follow up Dec 4');
  await tabs.getByRole('tab', { name: 'Upcoming' }).click();
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByRole('heading', { level: 2, name: 'Tomorrow · Thu, Dec 3' }).waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
});

// The same Tasks page in a computer's window, inside the app's desktop frame, at both sizes and in both themes.
const desktops = [{ width: 1440, height: 900 }, { width: 1920, height: 1080 }];
const rect = locator => locator.evaluate(element => {
  const { x, y, width, height } = element.getBoundingClientRect();
  return { x, y, width, height, right: x + width, bottom: y + height };
});
const css = (locator, property) => locator.evaluate((element, name) => globalThis.getComputedStyle(element).getPropertyValue(name), property);

test('on a computer the Tasks page is a centred column with its views beside the title', async t => {
  for (const viewport of desktops) for (const theme of ['dark', 'light']) {
    const tag = (viewport.width === 1440 ? '' : '-1920') + (theme === 'dark' ? '' : '-light');
    const page = await open(t, `?page=tasks&scenario=week&frame=desktop&theme=${theme}`, viewport);
    await page.getByRole('heading', { level: 2, name: 'Tomorrow · Thu, Dec 3' }).waitFor();
    // A reading column in the middle of the panel, not the width of the window.
    const column = await rect(page.locator('section.kp'));
    assert.equal(column.width, 760);
    assert.equal(column.x + column.width / 2, viewport.width / 2);
    // The views are as wide as their labels and share the title's row.
    const tabs = page.getByRole('tablist', { name: 'Task views' });
    const [title, strip] = [await rect(page.getByRole('heading', { level: 1 })), await rect(tabs)];
    assert.ok(strip.width < 360 && strip.right === column.right, `views at ${JSON.stringify(strip)}`);
    assert.ok(strip.y < title.bottom && strip.bottom > title.y, 'the views sit beside the title');
    assert.equal((await rect(page.locator('.kp-title p'))).y < title.bottom, true);
    // Pointer sizes: 28px controls, an 18px check, 14px titles.
    assert.deepEqual(await page.getByRole('button', { name: 'Next week' }).evaluate(element => [element.offsetWidth, element.offsetHeight]), [28, 28]);
    assert.equal((await rect(tabs.getByRole('tab').first())).height, 26);
    const first = page.locator('.kp-card').first();
    assert.deepEqual(await first.locator('.kp-check').evaluate(element => [element.offsetWidth, element.offsetHeight]), [18, 18]);
    assert.equal(await css(first.locator('.kp-card-title'), 'font-size'), '14px');
    // A long title wraps inside its card instead of widening the page.
    const long = page.locator('.kp-card').filter({ hasText: 'Write up the calendar sync outage' });
    assert.ok((await rect(long)).height > (await rect(first)).height);
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), viewport.width);
    await shot(page, `tasks-desktop${tag}.png`);

    // The pointer lights up the card it would open, and the check it would tick.
    const resting = await css(first, 'background-color');
    await first.locator('.kp-card-title').hover();
    assert.notEqual(await css(first, 'background-color'), resting);
    const border = await css(first.locator('.kp-check'), 'border-top-color');
    await first.locator('.kp-check').hover();
    assert.notEqual(await css(first.locator('.kp-check'), 'border-top-color'), border);
    assert.equal(await css(first, 'background-color'), resting);
    await page.mouse.move(0, 0);

    // The keyboard: the chosen view, then the week's controls, then each card's check, title and Quick edit button. The ring goes round the card.
    await page.getByRole('heading', { level: 1 }).focus();
    const focusedNames = [];
    for (let step = 0; step < 6; step++) {
      await page.keyboard.press('Tab');
      focusedNames.push(await page.evaluate(() => (globalThis.document.activeElement.getAttribute('aria-label') ?? globalThis.document.activeElement.textContent).trim()));
    }
    // Previous week is switched off in the first week, so it is skipped.
    assert.deepEqual(focusedNames, ['Upcoming', 'Next week', 'Mark “Ship Klaxon 2.0.7 release” done', 'Ship Klaxon 2.0.7 release',
      'Quick edit for Ship Klaxon 2.0.7 release', 'Take out recycling']);
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Shift+Tab');
    assert.match(await css(first, 'outline'), /solid 2px$|2px solid/);
    assert.equal(await css(first, 'outline-style'), 'solid');
    assert.equal(await css(first.locator('.kp-card-title'), 'outline-style'), 'none');
    if (theme === 'dark' && viewport.width === 1440) await shot(page, 'tasks-desktop-focus.png');
    await page.keyboard.press('Enter');
    assert.equal(await page.getByRole('status', { name: 'Opened task' }).textContent(), 'u1');

    // Arrow keys move between the views; each keeps the column.
    await tabs.getByRole('tab', { name: 'Upcoming' }).focus();
    await page.keyboard.press('ArrowRight');
    await page.getByText('Waiting on IT').waitFor();
    assert.equal(await tabs.getByRole('tab', { selected: true }).evaluate(element => element === globalThis.document.activeElement), true);
    await shot(page, `tasks-waiting-desktop${tag}.png`);
    await page.keyboard.press('ArrowRight');
    const today = page.getByRole('button', { name: 'Plan “Document the busy-only calendar grant” for today' });
    assert.equal((await rect(today)).height, 28);
    await shot(page, `tasks-nodate-desktop${tag}.png`);

    // A week with nothing in it says so in the place the list would take; the arrows have not moved, and the way back follows the week's name.
    await page.keyboard.press('Home');
    const next = page.getByRole('button', { name: 'Next week' });
    const before = await rect(next);
    await next.click();
    const empty = page.getByText('Nothing planned or due this week.');
    await empty.waitFor();
    assert.deepEqual(await rect(next), before);
    const back = await rect(page.getByRole('button', { name: 'This week' }));
    assert.ok(back.x > before.right && back.height === 28, `This week at ${JSON.stringify(back)}`);
    const slot = await rect(empty);
    assert.equal(slot.width, 760);
    assert.ok(slot.height >= 96);
    assert.equal(await css(empty, 'text-align'), 'center');
    await page.mouse.move(0, 0);
    await shot(page, `tasks-empty-desktop${tag}.png`);
  }
});

test('a window between a phone and a wide desktop keeps the Tasks page inside it', async t => {
  const page = await open(t, '?page=tasks&scenario=week&frame=desktop', { width: 840, height: 700 });
  await page.getByRole('heading', { level: 2, name: 'Tomorrow · Thu, Dec 3' }).waitFor();
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 840);
  const column = await rect(page.locator('section.kp'));
  assert.ok(column.x >= 24 && column.right <= 840 - 24, `column at ${JSON.stringify(column)}`);
  await shot(page, 'tasks-desktop-narrow.png');
});
