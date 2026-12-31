import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const origin = 'https://board.test';
const appPath = '/klaxon/';
let browser;
let assets;

before(async () => {
  const scratch = await mkdtemp(join(webRoot, '.verification-board-'));
  try {
    await Promise.all([
      writeFile(join(scratch, 'index.html'), `<!doctype html><html lang="en"><head>
        <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Board</title><style>body { margin: 0 }</style></head>
        <body><div id="app"></div><script type="module" src="./main.js"></script></body></html>`),
      writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
        import '../src/planner-shell/planner-shell.css';
        import Fixture from './Fixture.svelte';
        mount(Fixture, { target: document.querySelector('#app') });`),
      writeFile(join(scratch, 'Fixture.svelte'), `<script>
        import { getFunctionName } from 'convex/server';
        import { ConvexError } from 'convex/values';
        import BoardView from '../src/board/BoardView.svelte';
        import { phoneSheet } from '../src/planner-shell/phone-sheet.svelte';
        const scenario = new URLSearchParams(location.search).get('scenario') ?? 'data';
        const day = offset => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
        const today = day(0);
        const task = (publicId, title, fields = {}) => ({ publicId, title, status: 'ready', revision: 3, priority: 'normal', rank: 0, ...fields });
        const columns = from => [0, 1, 2, 3, 4].map(offset => {
          const localDate = new Date(Date.parse(from + 'T00:00:00Z') + offset * 86_400_000).toISOString().slice(0, 10);
          const tasks = localDate === today ? [
            task('t-linear', 'Fix CSV export dropping time zones', { priority: 'urgent', estimateMinutes: 90, status: 'in_progress',
              origin: { kind: 'integration' }, originProvider: 'linear',
              reference: { provider: 'linear', label: 'MAINT-42', url: 'https://linear.app/fixture/issue/MAINT-42' } }),
            task('t-review', 'Review the sync window change', { estimateMinutes: 45,
              reference: { provider: 'github', label: 'Klaxon #24', url: 'https://github.com/fixture/Klaxon/pull/24' } }),
            task('t-done', 'Send weekly status', { status: 'done', estimateMinutes: 15 }),
            ...(scenario === 'long' ? Array.from({ length: 18 }, (_, n) => task('t-long-' + n, 'Long day task ' + n)) : []),
          ] : localDate === day(1) ? [task('t-tomorrow', 'Ship the release', { repeats: true })] : [];
          // A change the board made shows on its card, as it would once the server's answer arrives.
          const tags = scenario === 'tags' ? { 't-linear': ['code'], 't-review': ['HW', 'someday'] } : {};
          return { localDate, tasks: tasks.map(row => ({ plannedDate: localDate, ...row, ...(tags[row.publicId] && { tags: tags[row.publicId] }),
            ...changed[row.publicId] })), partial: false };
        });
        let changed = {};
        const completions = {};
        const pullRequest = (n, label, pullRequest) => ({ publicId: 'pr-' + n, label, canonicalUrl: 'https://github.com/fixture/Klaxon/pull/' + n,
          reference: 'fixture/Klaxon#' + n, repository: 'fixture/Klaxon', number: n, task: { publicId: 'pr-task-' + n, title: label, status: 'ready' },
          verification: 'verified', pullRequest: { sourceUpdatedAt: Date.now(), ...pullRequest } });
        const responses = {
          'planning:getPreferences': () => ({ timezone: 'UTC', publicId: 'prefs', revision: 1 }),
          'agenda:nextUp': () => ({ partial: false, eligibleCount: 1, heldCount: 0, holds: [],
            recommendations: [{ publicId: 't-next', title: 'Check assembly dates', reasons: ['P2'], priority: 'high' }] }),
          'agenda:board': args => scenario === 'error' ? new ConvexError({ code: 'INTERNAL' })
            : scenario === 'signed-out' ? new ConvexError('UNAUTHENTICATED') : { from: args.from, columns: columns(args.from).map(column =>
              column.localDate === args.today?.localDate ? { ...column, tasks: [...column.tasks.slice(0, 2),
                task('t-carried', 'Answer IT about the Entra request', { plannedDate: day(-1), carry: 'earlier' }),
                ...column.tasks.slice(2)] } : column) },
          'calendar:list': () => ({ blocks: [{ publicId: 'b1', startAt: Date.parse(today + 'T09:30:00Z'), endAt: Date.parse(today + 'T11:00:00Z'),
              taskPublicId: 't-linear', taskTitle: 'Fix CSV export dropping time zones' }],
            events: [{ publicId: 'e1', title: 'Daily standup', startAt: Date.parse(today + 'T09:00:00Z'), endAt: Date.parse(today + 'T09:15:00Z'),
              allDay: false, availability: 'busy', provider: 'outlook' }, { publicId: 'e2', title: '', startAt: Date.parse(today + 'T14:00:00Z'),
              endAt: Date.parse(today + 'T15:00:00Z'), allDay: false, availability: 'busy' }] }),
          'tasks:list': args => ({ page: args.filter.status === 'inbox'
            ? [task('i1', 'Retry Linear webhook delivery', { status: 'inbox', revision: 7 })]
            : [task('w1', 'IT approval for Entra', { status: 'waiting', waitingPerson: 'IT', followUpDate: day(2) })], isDone: true, continueCursor: 'end' }),
          'tags:list': () => scenario === 'tags' ? [{ publicId: 'tag-code', name: 'code', color: 'blue', rank: 0, revision: 1 },
            { publicId: 'tag-hw', name: 'hw', color: 'red', rank: 1, revision: 1 }] : undefined,
          'tags:tagged': args => ({ inbox: args.tag === 'hw' ? [task('i-hw', 'Problem set 4', { status: 'inbox', tags: ['hw'] })] : [],
            waiting: [], partial: false }),
          'pullRequests:list': () => ({ page: [
            pullRequest(31, 'Close tabs after squash merge', { state: 'open', review: 'required', followUp: 'review_required' }),
            pullRequest(23, 'Discovery backoff', { state: 'open', review: 'approved', checks: 'passed', followUp: null, lane: 'merging' }),
            pullRequest(25, 'Lane colors', { state: 'open', review: 'approved', followUp: null, lane: 'approved' }),
            pullRequest(22, 'Old work', { state: 'merged', followUp: 'merged' }),
          ], isDone: true, continueCursor: 'end' }),
          'reminders:due': () => ({ items: [{ publicId: 'r1', title: 'Renew parking permit', dueAt: Date.now() - 60_000, timezone: 'UTC',
            revision: 1, state: 'pending', priority: 'normal', dormant: false, occurrence: null, overdue: true }], partial: false }),
        };
        let mutations = $state([]);
        let opened = $state('');
        let signedOut = $state(false);
        let online = $state(scenario !== 'offline');
        let subscriptions = [];
        const deliver = entry => {
          if (!subscriptions.includes(entry)) return;
          const value = responses[entry.name]?.(entry.args);
          if (value instanceof Error) entry.fail(value);
          else if (value !== undefined) entry.receive(value);
        };
        // The app shell already watches pull requests and due reminders with the same arguments. The SDK then replays its
        // cached result to the panel's new listener and the server sends nothing more until the data changes.
        const sharedCache = scenario === 'shared-cache';
        const client = {
          connectionState: () => ({ connectionCount: 1, ...(sharedCache && { isWebSocketConnected: true }) }),
          onUpdate(query, args, receive, fail) {
            const entry = { name: getFunctionName(query), args, receive, fail };
            subscriptions.push(entry);
            const cached = sharedCache && (entry.name === 'pullRequests:list' || entry.name === 'reminders:due')
              ? responses[entry.name](args) : undefined;
            queueMicrotask(() => {
              if (cached === undefined) deliver(entry);
              else if (subscriptions.includes(entry)) receive(cached);
            });
            const stop = () => { subscriptions = subscriptions.filter(other => other !== entry); };
            stop.getCurrentValue = () => cached;
            return stop;
          },
          async mutation(fn, args) {
            const name = getFunctionName(fn);
            if (name === 'activity:undo') {
              const { eventId, expectedRevision, operationId } = args;
              mutations = [...mutations, { name, undo: { eventId, expectedRevision, operationId } }];
              const undone = mutations.filter(entry => entry.name === name).length;
              if (scenario === 'undo-conflict') throw new ConvexError({ code: 'REVISION_CONFLICT', currentRevision: 9 });
              if (scenario === 'undo-unavailable') throw new ConvexError({ code: 'UNDO_UNAVAILABLE' });
              // The answer to the first undo is lost on the way back.
              if (scenario === 'undo-lost' && undone === 1) throw new Error('Connection lost before the mutation was confirmed');
              changed = { ...changed, [completions[eventId].publicId]: completions[eventId].before };
              subscriptions.slice().forEach(deliver);
              return { revision: expectedRevision + 1 };
            }
            mutations = [...mutations, { name, command: args.command }];
            // The untitled busy meeting from 14:00 to 15:00 rejects overlapping blocks, as the server does.
            const busy = { startAt: Date.parse(today + 'T14:00:00Z'), endAt: Date.parse(today + 'T15:00:00Z') };
            if (name === 'calendar:apply' && args.command.startAt < busy.endAt && busy.startAt < args.command.endAt) {
              throw new ConvexError({ code: 'CALENDAR_CONFLICT', conflicts: [{ kind: 'event', publicId: 'e2', ...busy }] });
            }
            const activityEventId = 'event-' + mutations.length;
            if (name === 'tasks:apply' && args.command.kind === 'task.update') {
              const { publicId, patch } = args.command;
              completions[activityEventId] = { publicId, before: changed[publicId] ?? {} };
              changed = { ...changed, [publicId]: { ...changed[publicId], ...patch } };
              subscriptions.slice().forEach(deliver);
            }
            return { revision: 4, activityEventId, targetPublicId: args.command.publicId };
          },
        };
      </script>
      <div class="planner-shell" data-planner-theme="dark" style="background: var(--planner-background); padding: 16px; block-size: 100vh; box-sizing: border-box">
        <BoardView {client} workspaceId="w" connectionCount={online ? 1 : undefined} dotPending={scenario === 'data' ? 2 : undefined}
          counts={{ inbox: { count: 1, partial: false }, waiting: { count: 1, partial: false } }}
          onOpenTask={id => opened = id} onUnauthenticated={() => signedOut = true} onWorkspaceUnavailable={() => {}} />
        <!-- Stands in for the shell's bottom bar, which asks the Board for a sheet. -->
        <button onclick={() => { phoneSheet.request = 'backlog'; }}>Bottom bar: Backlog</button>
        <button onclick={() => { online = !online; }}>Connection: {online ? 'on' : 'off'}</button>
        <output aria-label="Mutations">{JSON.stringify(mutations)}</output>
        <output aria-label="Opened task">{opened}</output>
        <output aria-label="Signed out">{signedOut ? 'yes' : 'no'}</output>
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

async function open(t, { scenario = 'data', width = 1440, height = 900, time, touch = false, init } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch });
  if (init) await context.addInitScript(init);
  t.after(() => context.close());
  await context.route(`${origin}/**`, async route => {
    const { pathname } = new URL(route.request().url());
    const body = assets.get(pathname === appPath ? posix.join(appPath, 'index.html') : pathname);
    if (body === undefined) return route.fulfill({ status: 404, body: 'Not found' });
    const type = pathname.endsWith('.js') ? 'text/javascript' : pathname.endsWith('.css') ? 'text/css' : 'text/html';
    return route.fulfill({ status: 200, contentType: type, body });
  });
  const page = await context.newPage();
  if (time) await page.clock.setFixedTime(new Date(time));
  await page.goto(`${origin}${appPath}?scenario=${scenario}`);
  return page;
}

async function mutations(page) {
  return JSON.parse(await page.getByRole('status', { name: 'Mutations' }).textContent() || '[]');
}

test('the board shows day columns with references, priorities, estimates and progress', async t => {
  const page = await open(t);
  const todayColumn = page.getByRole('region', { name: 'Today' });
  await todayColumn.getByRole('button', { name: 'Fix CSV export dropping time zones', exact: true }).waitFor();
  assert.equal(await page.getByRole('region', { name: 'Tomorrow' }).isVisible(), true);
  assert.equal(await page.locator('.board-column').count(), 5);
  const linear = todayColumn.getByRole('link', { name: /MAINT-42 on Linear/ });
  assert.equal(await linear.getAttribute('href'), 'https://linear.app/fixture/issue/MAINT-42');
  assert.equal(await linear.getAttribute('target'), '_blank');
  assert.equal(await todayColumn.getByRole('link', { name: /Klaxon #24 on GitHub/ }).getAttribute('href'), 'https://github.com/fixture/Klaxon/pull/24');
  const card = todayColumn.locator('[data-task="t-linear"]');
  assert.match(await card.textContent(), /1:30/);
  assert.match(await card.textContent(), /Urgent priority/);
  assert.match(await card.textContent(), /In progress/);
  assert.match(await todayColumn.locator('.board-day').textContent(), /1 of 4 done/);
  // Planned time counts only open work: 90 + 45 minutes.
  assert.match(await todayColumn.locator('.board-add').textContent(), /2:15/);
  await todayColumn.getByRole('button', { name: 'Review the sync window change', exact: true }).click();
  assert.equal(await page.getByRole('status', { name: 'Opened task' }).textContent(), 't-review');
});

test('completing, reopening and adding tasks send board commands', async t => {
  const page = await open(t);
  const todayColumn = page.getByRole('region', { name: 'Today' });
  await todayColumn.getByRole('button', { name: 'Mark “Review the sync window change” done' }).click();
  await page.getByText('Completed “Review the sync window change”').first().waitFor();
  await todayColumn.getByRole('button', { name: 'Mark “Send weekly status” not done' }).click();
  await todayColumn.getByRole('textbox', { name: 'Add a task for today' }).fill('Call the dentist');
  await todayColumn.getByRole('textbox', { name: 'Add a task for today' }).press('Enter');
  await page.waitForFunction(() => globalThis.document.querySelector('[aria-label="Mutations"]').textContent.includes('Call the dentist'));
  const sent = await mutations(page);
  assert.deepEqual(sent.map(entry => entry.name), ['tasks:apply', 'tasks:apply', 'tasks:apply']);
  assert.deepEqual(sent[0].command, { kind: 'task.update', publicId: 't-review', expectedRevision: 3, patch: { status: 'done' } });
  assert.deepEqual(sent[1].command.patch, { status: 'ready' });
  assert.equal(sent[2].command.kind, 'task.create');
  assert.equal(sent[2].command.title, 'Call the dentist');
  assert.equal(sent[2].command.status, 'ready');
  assert.equal(sent[2].command.plannedDate, new Date().toISOString().slice(0, 10));
  assert.equal(await todayColumn.getByRole('textbox', { name: 'Add a task for today' }).inputValue(), '');
});

const notification = page => page.getByRole('group', { name: 'Notification' });
// The toast holds its words twice once its announcement is in place: as shown, and for screen readers.
const said = (page, text) => notification(page).getByText(text, { exact: true }).first();
const undoButton = page => notification(page).getByRole('button', { name: 'Undo', exact: true });
const focused = locator => locator.evaluate(element => globalThis.document.activeElement === element);
const undone = async page => (await mutations(page)).filter(entry => entry.name === 'activity:undo').map(entry => entry.undo);

test('completing a card offers Undo, which reopens it; only the latest completion keeps its Undo', async t => {
  const page = await open(t);
  const todayColumn = page.getByRole('region', { name: 'Today' });
  const review = todayColumn.locator('[data-task="t-review"]');
  await todayColumn.getByRole('button', { name: 'Mark “Review the sync window change” done' }).click();
  // Screen readers also hear that Undo is there.
  await said(page, 'Completed “Review the sync window change”').waitFor();
  await page.getByRole('status').filter({ hasText: 'Completed “Review the sync window change”. Undo is available.' }).waitFor({ state: 'attached' });
  await undoButton(page).waitFor();
  await review.getByRole('button', { name: 'Mark “Review the sync window change” not done' }).waitFor();
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.KLAXON_SCREENSHOT_DIR}/board-undo-desktop.png` });

  // A second completion takes the message's place, and its Undo with it.
  await todayColumn.getByRole('button', { name: 'Mark “Fix CSV export dropping time zones” done' }).click();
  await said(page, 'Completed “Fix CSV export dropping time zones”').waitFor();
  assert.equal(await notification(page).count(), 1);
  await undoButton(page).click();
  await said(page, 'Put “Fix CSV export dropping time zones” back').waitFor();
  assert.equal(await undoButton(page).count(), 0);
  // The second completion was undone, against the revision it left the task at; the first stays done.
  const [undo] = await undone(page);
  assert.deepEqual({ ...undo, operationId: undefined }, { eventId: 'event-2', expectedRevision: 4, operationId: undefined });
  assert.match(undo.operationId, /^[0-9a-f-]{36}$/);
  await todayColumn.getByRole('button', { name: 'Mark “Fix CSV export dropping time zones” done' }).waitFor();
  await review.getByRole('button', { name: 'Mark “Review the sync window change” not done' }).waitFor();

  // Completing a repeating task also adds its next occurrence, which Undo would not take back, so none is offered.
  await page.getByRole('region', { name: 'Tomorrow' }).getByRole('button', { name: 'Mark “Ship the release” done' }).click();
  await said(page, 'Completed “Ship the release”. The next occurrence was added.').waitFor();
  assert.equal(await undoButton(page).count(), 0);
  // Reopening is undone by checking the card again.
  await todayColumn.getByRole('button', { name: 'Mark “Send weekly status” not done' }).click();
  await said(page, 'Reopened “Send weekly status”').waitFor();
  assert.equal(await undoButton(page).count(), 0);
  assert.equal((await undone(page)).length, 1);
});

test('Undo works from the keyboard: Ctrl+Z, or the button, which hands the focus back to the card', async t => {
  const page = await open(t);
  const todayColumn = page.getByRole('region', { name: 'Today' });
  const done = todayColumn.getByRole('button', { name: 'Mark “Review the sync window change” done' });
  const check = todayColumn.locator('[data-task="t-review"] .board-check');
  // Tab away and back, so the browser treats the focus as the keyboard's.
  await done.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  await undoButton(page).waitFor();
  // The card stays in its column, so the keyboard stays on it.
  assert.equal(await focused(check), true);
  await page.keyboard.press('Control+z');
  await said(page, 'Put “Review the sync window change” back').waitFor();
  assert.equal(await focused(check), true);
  assert.equal((await undone(page)).length, 1);
  // With nothing on offer, the shortcut does nothing.
  await page.keyboard.press('Control+z');

  // Typing keeps its own Ctrl+Z.
  await page.keyboard.press('Enter');
  await undoButton(page).waitFor();
  const field = todayColumn.getByRole('textbox', { name: 'Add a task for today' });
  await field.fill('Call the dent');
  await field.press('Control+z');
  await undoButton(page).waitFor();
  assert.equal((await undone(page)).length, 1);

  // From the button: the message is replaced when the answer comes, and the focus returns to the card's check.
  await undoButton(page).focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await focused(undoButton(page)), true);
  await page.keyboard.press('Enter');
  await said(page, 'Put “Review the sync window change” back').waitFor();
  assert.equal(await focused(check), true);
  assert.equal((await undone(page)).length, 2);
});

test('an undo that cannot be done says why, offers the task, and can be sent again when its answer was lost', async t => {
  const conflict = await open(t, { scenario: 'undo-conflict' });
  const complete = page => page.getByRole('region', { name: 'Today' }).getByRole('button', { name: 'Mark “Review the sync window change” done' });
  await complete(conflict).click();
  await undoButton(conflict).click();
  // The task changed after it was completed: the newer change is kept and the message stays until it is dismissed.
  await conflict.getByRole('alert').filter({ hasText: '“Review the sync window change” changed after you completed it, so it was not put back.' })
    .waitFor({ state: 'attached' });
  assert.equal(await undoButton(conflict).count(), 0);
  if (process.env.KLAXON_SCREENSHOT_DIR) await conflict.screenshot({ path: `${process.env.KLAXON_SCREENSHOT_DIR}/board-undo-conflict-desktop.png` });
  await notification(conflict).getByRole('button', { name: 'Open', exact: true }).click();
  assert.equal(await conflict.getByRole('status', { name: 'Opened task' }).textContent(), 't-review');
  assert.equal(await notification(conflict).count(), 0);

  const unavailable = await open(t, { scenario: 'undo-unavailable' });
  await complete(unavailable).click();
  await undoButton(unavailable).click();
  await said(unavailable, 'Completing “Review the sync window change” can no longer be undone here. Open it to reopen it.').waitFor();

  // No answer came back: Undo stays, and sending it again is the same operation.
  const lost = await open(t, { scenario: 'undo-lost' });
  await complete(lost).click();
  await undoButton(lost).click();
  await said(lost, 'Could not confirm that “Review the sync window change” was put back. Undo to try again.').waitFor();
  await undoButton(lost).click();
  await said(lost, 'Put “Review the sync window change” back').waitFor();
  const [first, second] = await undone(lost);
  assert.deepEqual(second, first);
});

test('offline, Undo waits for the connection instead of being lost', async t => {
  const page = await open(t);
  const connection = page.getByRole('button', { name: /^Connection:/ });
  await page.getByRole('region', { name: 'Today' }).getByRole('button', { name: 'Mark “Review the sync window change” done' }).click();
  await undoButton(page).waitFor();
  await connection.click();
  await undoButton(page).click();
  // Nothing is sent; the message says why and keeps Undo until it is dismissed.
  await page.getByRole('alert').filter({ hasText: 'You are offline. Undo “Review the sync window change” when you reconnect.' }).waitFor({ state: 'attached' });
  assert.deepEqual(await undone(page), []);
  await connection.click();
  await undoButton(page).click();
  await said(page, 'Put “Review the sync window change” back').waitFor();
  assert.equal((await undone(page)).length, 1);
});

test('on a phone the Undo message sits above the bottom bar with a full-size target', async t => {
  const page = await open(t, { width: 390, height: 844 });
  await page.getByRole('region', { name: 'Today' }).getByRole('button', { name: 'Mark “Review the sync window change” done' }).click();
  await undoButton(page).waitFor();
  const [toast, undo] = [await notification(page).boundingBox(), await undoButton(page).boundingBox()];
  assert.ok(undo.height >= 44, `Undo is ${undo.height}px tall`);
  assert.ok(toast.x >= 16 && toast.x + toast.width <= 390 - 16, `toast at ${JSON.stringify(toast)}`);
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.KLAXON_SCREENSHOT_DIR}/board-undo-phone.png` });
});

test('the side panel shows the schedule, plans backlog items and lists pull requests and reminders', async t => {
  const page = await open(t);
  const panel = page.getByRole('complementary', { name: 'Side panel' });
  const schedule = panel.getByRole('list', { name: /Schedule for/ });
  await schedule.getByText('Daily standup').waitFor();
  assert.equal(await schedule.getByRole('listitem').count(), 3);
  // The mockup's day head: a small weekday over the date, with the day named for screen readers.
  const now = new Date();
  const head = panel.getByRole('heading', { level: 2 });
  assert.equal(await head.locator('.board-panel-weekday').textContent(), now.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }));
  assert.match(await head.textContent(), /^Today, /);
  // The panel runs the full height of the board, beside the toolbar.
  const [panelBox, toolbarBox] = await Promise.all([panel.boundingBox(), page.locator('.board-toolbar').boundingBox()]);
  assert.ok(Math.abs(panelBox.y - toolbarBox.y) <= 1 && panelBox.height > 700, `panel at ${panelBox.y}, ${panelBox.height}px tall`);
  // Dot's waiting suggestions are offered from the toolbar and open its panel.
  await page.getByRole('button', { name: 'Dot has 2 suggestions' }).click();
  assert.equal(await panel.getByRole('tab', { name: "Dot's plan" }).getAttribute('aria-selected'), 'true');
  await panel.getByRole('region', { name: 'Next up' }).getByRole('button', { name: /Check assembly dates/ }).click();
  assert.equal(await page.getByRole('status', { name: 'Opened task' }).textContent(), 't-next');
  await panel.getByRole('tab', { name: 'Calendar' }).click();
  // A private meeting without a title shows as Busy; a time block opens its task.
  assert.equal(await schedule.getByText('Busy', { exact: true }).count(), 1);
  await schedule.getByRole('button', { name: /Fix CSV export/ }).click();
  assert.equal(await page.getByRole('status', { name: 'Opened task' }).textContent(), 't-linear');

  await panel.getByRole('tab', { name: /Backlog/ }).click();
  assert.equal(await panel.getByRole('tab', { name: /Backlog/ }).getAttribute('aria-selected'), 'true');
  await panel.getByRole('button', { name: 'Plan “Retry Linear webhook delivery” for today' }).click();
  await page.waitForFunction(() => globalThis.document.querySelector('[aria-label="Mutations"]').textContent.includes('i1'));
  const [planned] = await mutations(page);
  assert.deepEqual(planned.command, { kind: 'task.update', publicId: 'i1', expectedRevision: 7,
    patch: { plannedDate: new Date().toISOString().slice(0, 10), status: 'ready' } });
  assert.match(await panel.textContent(), /Waiting on IT/);

  // Arrow keys move between panels, as in a vertical tab list.
  await panel.getByRole('tab', { name: /Backlog/ }).press('ArrowDown');
  assert.equal(await panel.getByRole('tab', { name: 'Pull requests' }).getAttribute('aria-selected'), 'true');
  await panel.getByText('Close tabs after squash merge').waitFor();
  // Lanes nearest to merging come first. A PR without lane facts falls back to its review decision.
  assert.deepEqual(await panel.locator('.board-panel-group').allTextContents(), ['Merging', 'Approved', 'In progress']);
  assert.equal(await panel.getByText('Old work').count(), 0);
  assert.equal(await panel.getByRole('link', { name: 'Open fixture/Klaxon#31 on GitHub (opens in a new tab)' }).getAttribute('href'),
    'https://github.com/fixture/Klaxon/pull/31');

  await panel.getByRole('tab', { name: 'Reminders' }).click();
  await panel.getByRole('link', { name: 'Renew parking permit' }).waitFor();
  assert.equal(await panel.getByRole('link', { name: 'Renew parking permit' }).getAttribute('href'), '#/reminders/r1');
  assert.match(await panel.textContent(), /Overdue/);
});

test('pull requests and reminders the app shell already holds show in the panel at once', async t => {
  const page = await open(t, { scenario: 'shared-cache' });
  const panel = page.getByRole('complementary', { name: 'Side panel' });
  await panel.getByRole('tab', { name: 'Pull requests' }).click();
  await panel.getByText('Close tabs after squash merge').waitFor();
  assert.equal(await panel.getByText('Loading pull requests…').count(), 0);
  await panel.getByRole('tab', { name: 'Reminders' }).click();
  await panel.getByRole('link', { name: 'Renew parking permit' }).waitFor();
  assert.equal(await panel.getByText('Loading reminders…').count(), 0);
});

test('dropping a card on the calendar blocks time for it and plans it for that day', async t => {
  const page = await open(t);
  const panel = page.getByRole('complementary', { name: 'Side panel' });
  const timeline = panel.getByRole('group', { name: 'Time on today' });
  await panel.getByRole('list', { name: /Schedule for/ }).getByText('Daily standup').waitFor();
  const today = new Date().toISOString().slice(0, 10);
  // The timeline starts at 8:00 with 52px per hour.
  const at = hours => ({ x: 120, y: (hours - 8) * 52 + 3 });

  // Tomorrow's task has no estimate: a half-hour block, then it moves to today.
  await page.locator('[data-task="t-tomorrow"]').dragTo(timeline, { targetPosition: at(12) });
  await page.getByText('Scheduled “Ship the release” for 12:00 PM–12:30 PM and planned it for today').first().waitFor();
  const [block, planned] = await mutations(page);
  assert.equal(block.name, 'calendar:apply');
  assert.deepEqual({ ...block.command, publicId: undefined }, { kind: 'block.create', publicId: undefined,
    startAt: Date.parse(today + 'T12:00:00Z'), endAt: Date.parse(today + 'T12:30:00Z'), timezone: 'UTC', taskPublicId: 't-tomorrow' });
  assert.deepEqual(planned, { name: 'tasks:apply', command: { kind: 'task.update', publicId: 't-tomorrow', expectedRevision: 3,
    patch: { plannedDate: today } } });

  // A task already planned today keeps its plan; the block uses its 45-minute estimate and snaps to 15 minutes.
  await page.locator('[data-task="t-review"]').dragTo(timeline, { targetPosition: at(16.05) });
  await page.getByText('Scheduled “Review the sync window change” for 4:00 PM–4:45 PM').first().waitFor();
  const sent = await mutations(page);
  assert.equal(sent.length, 3);
  assert.deepEqual([sent[2].command.startAt, sent[2].command.endAt],
    [Date.parse(today + 'T16:00:00Z'), Date.parse(today + 'T16:45:00Z')]);

  // Busy time rejects the block and nothing is planned.
  await page.locator('[data-task="t-linear"]').dragTo(timeline, { targetPosition: at(13.5) });
  await page.getByText('1:30 PM–3:00 PM overlaps busy time. Drop it on a free time.').first().waitFor();
  assert.deepEqual((await mutations(page)).slice(3).map(entry => entry.name), ['calendar:apply']);
  // Completed work cannot be dragged onto the calendar.
  await page.locator('[data-task="t-done"]').dragTo(timeline, { targetPosition: at(17) });
  assert.equal((await mutations(page)).length, 4);
});

test('every day column reaches the bottom of the longest day, and a card dropped anywhere in a column moves there', async t => {
  const page = await open(t, { scenario: 'long', height: 700 });
  await page.locator('[data-task="t-long-17"]').waitFor();
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const boxes = await page.evaluate(() => {
    const { document } = globalThis;
    const scroller = document.querySelector('.board-columns');
    const last = document.querySelector('[data-task="t-long-17"]').getBoundingClientRect();
    return { scrolls: scroller.scrollHeight > scroller.clientHeight, lastBottom: last.bottom,
      columns: [...document.querySelectorAll('.board-column')].map(column => column.getBoundingClientRect().bottom) };
  });
  assert.ok(boxes.scrolls, 'the long day scrolls the board');
  assert.ok(boxes.columns.length > 1);
  for (const bottom of boxes.columns) assert.ok(bottom >= boxes.lastBottom, `a column ends at ${bottom}, above the last card at ${boxes.lastBottom}`);

  // Scrolled to the end, the last card drops into the empty space far below tomorrow's only card.
  await page.locator('.board-columns').evaluate(scroller => { scroller.scrollTop = scroller.scrollHeight; });
  const column = page.locator(`section[aria-labelledby="board-day-${tomorrow}"]`);
  const { height } = await column.boundingBox();
  await page.locator('[data-task="t-long-17"]').dragTo(column, { targetPosition: { x: 100, y: height - 40 } });
  await page.waitForFunction(() => globalThis.document.querySelector('[aria-label="Mutations"]').textContent.includes('t-long-17'));
  assert.deepEqual((await mutations(page)).at(-1), { name: 'tasks:apply', command: { kind: 'task.update', publicId: 't-long-17',
    expectedRevision: 3, patch: { plannedDate: tomorrow } } });
});

test('the Day layout focuses one column and phones fit one column without sideways scrolling', async t => {
  const page = await open(t);
  await page.getByRole('region', { name: 'Today' }).waitFor();
  await page.getByRole('button', { name: 'Day', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: 'Day', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('.board-column').count(), 1);
  await page.getByRole('button', { name: 'Next day' }).click();
  await page.getByRole('region', { name: 'Tomorrow' }).waitFor();
  await page.getByRole('button', { name: 'Today', exact: true }).click();
  await page.getByRole('region', { name: 'Today' }).waitFor();

  const phone = await open(t, { width: 360, height: 760 });
  await phone.getByRole('region', { name: 'Today' }).waitFor();
  assert.equal(await phone.locator('.board-column').count(), 1);
  assert.equal(await phone.getByRole('group', { name: 'Layout' }).count(), 0);
  assert.equal(await phone.evaluate(() => globalThis.document.documentElement.scrollWidth), 360);
  for (const button of await phone.locator('.board-phone-head button, .board-next').all()) {
    const box = await button.boundingBox();
    assert.ok(box.width >= 44 && box.height >= 44, `phone control ${box.width}x${box.height}`);
  }
});

test('phones follow the mockup: one day header, the next meeting, card times and carried work', async t => {
  const today = new Date().toISOString().slice(0, 10);
  const page = await open(t, { width: 390, height: 844, time: today + 'T08:40:00Z' });
  await page.getByRole('region', { name: 'Today' }).waitFor();
  assert.equal(await page.getByRole('heading', { level: 1 }).textContent(), 'Today');
  // Planned work plus a task carried over from yesterday: one of four done.
  await page.getByText(/· 1 of 4 done$/).waitFor();
  // Typing in Add task rings the row once, not the row and the field inside it.
  const add = page.getByRole('textbox', { name: 'Add a task for today' });
  await add.focus();
  assert.equal(await add.evaluate(element => globalThis.getComputedStyle(element).outlineStyle), 'none');
  assert.match(await add.evaluate(element => globalThis.getComputedStyle(element.closest('.board-add')).boxShadow), /2px/);
  await add.blur();
  assert.equal(await page.getByRole('button', { name: 'Today', exact: true }).count(), 0);
  const next = page.getByRole('button', { name: /Schedule$/ });
  await next.getByText('Next · in 20 min').waitFor();
  assert.match(await next.textContent(), /Daily standup · 9:00\s*Schedule$/);
  // A card shows when its time block starts, and why carried work is here.
  await page.locator('[data-task="t-linear"]').getByText('9:30 am').waitFor();
  assert.match(await page.locator('[data-task="t-carried"]').textContent(), /From Yesterday/);
  assert.equal(await page.getByRole('group', { name: 'Side panel' }).count(), 0);
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'board-phone.png') });

  // Another day drops the next meeting and offers a way back.
  await page.getByRole('button', { name: 'Next day' }).click();
  await page.getByRole('heading', { level: 1, name: 'Tomorrow' }).waitFor();
  await page.getByRole('button', { name: /Schedule for tomorrow/ }).waitFor();
  await page.getByRole('button', { name: 'Today', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: 'Today' }).waitFor();
});

test('on phones the Schedule card opens the day as a sheet of meetings and time blocks, and closes back to it', async t => {
  const page = await open(t, { width: 360, height: 760 });
  const schedule = page.getByRole('button', { name: /Schedule$/ });
  await page.getByRole('region', { name: 'Today' }).waitFor();
  // No sheet until the card is tapped.
  assert.equal(await page.getByRole('dialog').count(), 0);

  await schedule.click();
  const sheet = page.getByRole('dialog', { name: /^Schedule · \w{3}, \w{3} \d+$/ });
  const rows = sheet.getByRole('list', { name: 'Schedule for today' }).getByRole('listitem');
  await rows.first().waitFor();
  // The mockup's list: time, a bar colored by kind, the title, then its source and length. No tabs, no hour grid.
  assert.deepEqual(await rows.locator('.board-agenda-time [aria-hidden]').allTextContents(), ['9:00', '9:30', '2:00']);
  assert.deepEqual(await rows.locator('b').allTextContents(), ['Daily standup', 'Fix CSV export dropping time zones', 'Busy']);
  assert.deepEqual(await rows.locator('small').allTextContents(), ['Outlook · 15 min', 'Time block · 1h 30m', 'Private meeting · 1h']);
  assert.deepEqual(await rows.evaluateAll(items => items.map(item => item.dataset.kind)), ['event', 'block', 'busy']);
  assert.equal(await sheet.getByRole('tab').count(), 0);
  const box = await sheet.boundingBox();
  assert.ok(box.y > 0 && Math.round(box.y + box.height) === 760 && box.width === 360, `sheet at ${JSON.stringify(box)}`);
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'board-sheet-phone.png') });
  // A time block opens its task, closing the sheet first so it cannot cover the task.
  await rows.getByRole('button', { name: /Fix CSV export/ }).click();
  assert.equal(await page.getByRole('status', { name: 'Opened task' }).textContent(), 't-linear');
  assert.equal(await page.getByRole('dialog').count(), 0);

  await schedule.click();
  await sheet.waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal(await schedule.evaluate(element => globalThis.document.activeElement === element), true);
  // The back button closes the sheet and stays on the Board.
  const address = page.url();
  await schedule.click();
  await sheet.waitFor();
  await page.goBack();
  await sheet.waitFor({ state: 'detached' });
  assert.equal(page.url(), address);
  assert.equal(await schedule.evaluate(element => globalThis.document.activeElement === element), true);
  await schedule.click();
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  assert.equal(await page.getByRole('dialog').count(), 0);
  // A tap on the dimmed page closes the sheet too.
  await schedule.click();
  await sheet.waitFor();
  await page.mouse.click(180, 20);
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 360);
});

test('on phones the bottom bar opens the backlog as a sheet that plans each item for the shown day', async t => {
  const page = await open(t, { width: 390, height: 844 });
  await page.getByRole('region', { name: 'Today' }).waitFor();
  await page.getByRole('button', { name: 'Bottom bar: Backlog' }).click();
  const sheet = page.getByRole('dialog', { name: 'Backlog', exact: true });
  const rows = sheet.getByRole('list', { name: 'Backlog' }).getByRole('listitem');
  await rows.first().waitFor();
  // Inbox first, then waiting work with its badge; each row has one button named for the shown day.
  assert.deepEqual(await rows.locator('.board-backlog-title').allTextContents(), ['Retry Linear webhook delivery', 'IT approval for Entra']);
  assert.deepEqual(await rows.locator('.board-badge').allTextContents(), ['Waiting on IT']);
  const plan = sheet.getByRole('button', { name: 'Plan “Retry Linear webhook delivery” for today' });
  assert.equal(await plan.textContent(), 'Today');
  // Drawn at the mockup's 36px, with a 44px touch target.
  const box = await plan.boundingBox();
  assert.equal(box.height, 36);
  assert.equal(await plan.evaluate((element, [x, y]) => [-21, 21].every(offset => element === globalThis.document.elementFromPoint(x, y + offset)),
    [box.x + box.width / 2, box.y + box.height / 2]), true);
  await plan.click();
  assert.deepEqual((await mutations(page)).at(-1), { name: 'tasks:apply', command: { kind: 'task.update', publicId: 'i1', expectedRevision: 7,
    patch: { plannedDate: new Date().toISOString().slice(0, 10), status: 'ready' } } });
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  assert.equal(await page.getByRole('dialog').count(), 0);
});

test('read failures explain themselves and a signed-out read hands control back', async t => {
  const failed = await open(t, { scenario: 'error' });
  await failed.getByRole('alert').filter({ hasText: 'Could not load the board.' }).waitFor();
  const signedOut = await open(t, { scenario: 'signed-out' });
  await signedOut.waitForFunction(() => globalThis.document.querySelector('[aria-label="Signed out"]').textContent === 'yes');
  const offline = await open(t, { scenario: 'offline' });
  await offline.getByRole('region', { name: 'Today' }).waitFor();
  assert.equal(await offline.getByRole('textbox', { name: 'Add a task for today' }).isDisabled(), true);
  assert.equal(await offline.getByRole('button', { name: 'Mark “Review the sync window change” done' }).isDisabled(), true);
});

/** One finger on the touchscreen, sent through Chromium's input pipeline so touch-action and scrolling apply. */
async function finger(page) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type, touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
  let at;
  return {
    async down(x, y) { at = { x, y }; await send('touchStart', [{ x, y }]); },
    /** Moves in even steps; a pause between steps keeps it a drag rather than a flick. */
    async move(x, y, { steps = 8, pause = 16 } = {}) {
      const from = at;
      for (let step = 1; step <= steps; step++) {
        at = { x: from.x + (x - from.x) * step / steps, y: from.y + (y - from.y) * step / steps };
        await send('touchMove', [at]);
        if (pause) await page.waitForTimeout(pause);
      }
    },
    async up() { await send('touchEnd', []); },
    async drag(from, to, options) { await this.down(from.x, from.y); await this.move(to.x, to.y, options); await this.up(); },
  };
}

const shotDir = process.env.KLAXON_SCREENSHOT_DIR;
const card = (page, publicId) => page.locator(`[data-task="${publicId}"]`);
const row = (page, publicId) => card(page, publicId).locator('xpath=..');
/** Swipes a card sideways through its vertical middle: from a share of its width, by a share of its width. */
async function swipe(page, publicId, from, by, options) {
  const box = await card(page, publicId).boundingBox();
  const y = box.y + box.height / 2;
  const hand = await finger(page);
  await hand.drag({ x: box.x + box.width * from, y }, { x: box.x + box.width * (from + by), y }, options);
}
/** The card is back in its place and the row has no swipe state. */
const settled = (page, publicId) => page.waitForFunction(id => {
  const article = globalThis.document.querySelector(`[data-task="${id}"]`);
  return article && !article.parentElement.dataset.swipe && globalThis.getComputedStyle(article).transform === 'none';
}, publicId);

test('on phones a half swipe left starts a task and a full swipe completes it, each with Undo', async t => {
  const page = await open(t, { width: 390, height: 844, touch: true });
  await card(page, 't-review').waitFor();
  // Half way: the row follows the finger over a blue "In progress" layer, and letting go starts the task.
  const box = await card(page, 't-review').boundingBox();
  const hand = await finger(page);
  await hand.down(box.x + box.width * 0.8, box.y + box.height / 2);
  await hand.move(box.x + box.width * 0.35, box.y + box.height / 2);
  assert.equal(await row(page, 't-review').getAttribute('data-swipe-zone'), 'half');
  assert.equal(await row(page, 't-review').locator('[data-for="half"]').isVisible(), true);
  assert.equal(await row(page, 't-review').locator('[data-for="full"]').isVisible(), false);
  const moved = box.x - (await card(page, 't-review').boundingBox()).x;
  assert.ok(moved > box.width * 0.4, `the card follows the finger: ${moved}px`);
  if (shotDir) await page.screenshot({ path: join(shotDir, 'today-swipe-half.png') });
  await hand.up();
  await said(page, '“Review the sync window change” is in progress').waitFor();
  assert.deepEqual((await mutations(page)).at(-1).command,
    { kind: 'task.update', publicId: 't-review', expectedRevision: 3, patch: { status: 'in_progress' } });
  await undoButton(page).waitFor();
  await settled(page, 't-review');
  // Letting go never opens the task under the finger.
  assert.equal(await page.getByRole('status', { name: 'Opened task' }).textContent(), '');

  // All the way: a green "Done" layer, and the same completion as the check, with its Undo.
  const carried = await card(page, 't-carried').boundingBox();
  await hand.down(carried.x + carried.width * 0.85, carried.y + carried.height / 2);
  await hand.move(carried.x + carried.width * 0.05, carried.y + carried.height / 2);
  assert.equal(await row(page, 't-carried').getAttribute('data-swipe-zone'), 'full');
  assert.equal(await row(page, 't-carried').locator('[data-for="full"]').isVisible(), true);
  if (shotDir) await page.screenshot({ path: join(shotDir, 'today-swipe-full.png') });
  await hand.up();
  await said(page, 'Completed “Answer IT about the Entra request”').waitFor();
  assert.deepEqual((await mutations(page)).at(-1).command.patch, { status: 'done' });
  await undoButton(page).click();
  await said(page, 'Put “Answer IT about the Entra request” back').waitFor();
  assert.equal((await undone(page)).length, 1);
  assert.equal(await page.getByRole('status', { name: 'Opened task' }).textContent(), '');
});

test('on phones a right swipe offers Ready, Waiting, Inbox and Tomorrow, and each move can be undone', async t => {
  const page = await open(t, { width: 390, height: 844, touch: true });
  await card(page, 't-linear').waitFor();
  const box = await card(page, 't-linear').boundingBox();
  const hand = await finger(page);
  await hand.down(box.x + box.width * 0.15, box.y + box.height / 2);
  await hand.move(box.x + box.width * 0.6, box.y + box.height / 2);
  assert.equal(await row(page, 't-linear').getAttribute('data-swipe-zone'), 'move');
  if (shotDir) await page.screenshot({ path: join(shotDir, 'today-swipe-left.png') });
  await hand.up();
  // The task is in progress, so the sheet offers the other statuses and tomorrow.
  const sheet = page.getByRole('dialog', { name: 'Move “Fix CSV export dropping time zones”' });
  await sheet.waitFor();
  assert.deepEqual(await sheet.locator('.board-move-option b').allTextContents(), ['Ready', 'Waiting', 'Inbox', 'Send to backlog', 'Tomorrow']);
  for (const option of await sheet.getByRole('button').all()) {
    const target = await option.boundingBox();
    assert.ok(target.height >= 44 && target.width >= 44, `option ${target.width}x${target.height}`);
  }
  if (shotDir) await page.screenshot({ path: join(shotDir, 'today-move-sheet.png') });
  await sheet.getByRole('button', { name: /^Tomorrow/ }).click();
  assert.equal(await page.getByRole('dialog').count(), 0);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  await said(page, 'Planned “Fix CSV export dropping time zones” for tomorrow').waitFor();
  assert.deepEqual((await mutations(page)).at(-1).command,
    { kind: 'task.update', publicId: 't-linear', expectedRevision: 3, patch: { plannedDate: tomorrow } });

  // A ready task: Send to backlog explicitly clears its planned day, and Undo puts it back.
  await swipe(page, 't-review', 0.15, 0.5);
  const review = page.getByRole('dialog', { name: 'Move “Review the sync window change”' });
  await review.waitFor();
  assert.deepEqual(await review.locator('.board-move-option b').allTextContents(), ['Waiting', 'Inbox', 'Send to backlog', 'Tomorrow']);
  await review.getByRole('button', { name: /^Send to backlog/ }).click();
  await said(page, 'Sent “Review the sync window change” to the backlog and cleared its planned day').waitFor();
  assert.deepEqual((await mutations(page)).at(-1).command.patch, { status: 'inbox', plannedDate: null });
  await undoButton(page).click();
  await said(page, 'Put “Review the sync window change” back').waitFor();

  // Close and Escape leave the task as it was.
  await swipe(page, 't-carried', 0.15, 0.5);
  const carried = page.getByRole('dialog', { name: /^Move “Answer IT/ });
  await carried.getByRole('button', { name: 'Close', exact: true }).click();
  await settled(page, 't-carried');
  await swipe(page, 't-carried', 0.15, 0.5);
  await carried.waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal((await mutations(page)).filter(entry => entry.name === 'tasks:apply').length, 2);
});

test('Inbox preserves a repeating task’s planned day and never offers to clear it', async t => {
  const page = await open(t, { width: 390, height: 844, touch: true });
  await page.getByRole('button', { name: 'Next day' }).click();
  await card(page, 't-tomorrow').waitFor();
  await swipe(page, 't-tomorrow', 0.15, 0.5);
  const sheet = page.getByRole('dialog', { name: /Move “Ship the release/ });
  await sheet.waitFor();
  assert.equal(await sheet.getByText('Send to backlog').count(), 0);
  await sheet.getByRole('button', { name: /^Inbox/ }).click();
  await said(page, 'Moved “Ship the release” to Inbox').waitFor();
  assert.deepEqual((await mutations(page)).at(-1).command.patch, { status: 'inbox' });
  await undoButton(page).click();
  await said(page, 'Put “Ship the release” back').waitFor();
});

test('on phones a short swipe springs back, a vertical drag scrolls, and taps still open and complete', async t => {
  const page = await open(t, { width: 390, height: 420, touch: true });
  await card(page, 't-review').waitFor();
  // Under a third of the row: nothing happens and the card slides home.
  await swipe(page, 't-review', 0.2, 0.25);
  await settled(page, 't-review');
  await swipe(page, 't-review', 0.8, -0.25);
  await settled(page, 't-review');
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.deepEqual(await mutations(page), []);

  // Mostly up with a little sideways drift: the page scrolls and the row stays put.
  const scrollTop = () => page.evaluate(() => globalThis.document.scrollingElement.scrollTop);
  assert.equal(await scrollTop(), 0);
  const box = await card(page, 't-carried').boundingBox();
  const hand = await finger(page);
  await hand.down(box.x + box.width / 2, box.y + box.height / 2);
  await hand.move(box.x + box.width / 2 + 14, box.y + box.height / 2 - 160, { steps: 10, pause: 16 });
  assert.equal(await row(page, 't-carried').getAttribute('data-swipe'), null);
  await hand.up();
  await page.waitForFunction(() => globalThis.document.scrollingElement.scrollTop > 60);
  assert.deepEqual(await mutations(page), []);

  // A tap opens the task, and a tap on the check completes it.
  await page.evaluate(() => globalThis.scrollTo(0, 0));
  const title = page.getByRole('button', { name: 'Review the sync window change', exact: true });
  const titleBox = await title.boundingBox();
  await page.touchscreen.tap(titleBox.x + titleBox.width / 2, titleBox.y + titleBox.height / 2);
  assert.equal(await page.getByRole('status', { name: 'Opened task' }).textContent(), 't-review');
  const check = page.getByRole('button', { name: 'Mark “Review the sync window change” done' });
  const checkBox = await check.boundingBox();
  await page.touchscreen.tap(checkBox.x + checkBox.width / 2, checkBox.y + checkBox.height / 2);
  await said(page, 'Completed “Review the sync window change”').waitFor();
  assert.deepEqual((await mutations(page)).map(entry => entry.command.patch), [{ status: 'done' }]);
});

test('on phones Add task docks above the bottom bar and rides above the keyboard', async t => {
  // Stands in for the on-screen keyboard: a visual viewport that loses its bottom part.
  const init = () => {
    let cover = 0;
    const viewport = new EventTarget();
    Object.defineProperties(viewport, {
      height: { get: () => globalThis.innerHeight - cover }, offsetTop: { get: () => 0 }, scale: { get: () => 1 },
      width: { get: () => globalThis.innerWidth }, offsetLeft: { get: () => 0 },
    });
    Object.defineProperty(globalThis, 'visualViewport', { configurable: true, get: () => viewport });
    globalThis.keyboard = height => { cover = height; viewport.dispatchEvent(new Event('resize')); };
  };
  const page = await open(t, { width: 390, height: 844, init });
  const todayColumn = page.getByRole('region', { name: 'Today' });
  await card(page, 't-done').waitFor();
  // Not at the top of the list any more: the composer sits just above the 57px bottom bar.
  assert.equal(await todayColumn.locator('.board-add').count(), 0);
  const add = page.getByRole('textbox', { name: 'Add a task for today' });
  const composer = page.locator('.board-composer');
  let box = await composer.boundingBox();
  assert.equal(Math.round(box.y + box.height), 844 - 57);
  assert.equal(box.width, 390);
  assert.match(await composer.textContent(), /2:15/);
  // The list keeps room at its end, so the last card scrolls clear of the composer.
  await page.evaluate(() => globalThis.scrollTo(0, globalThis.document.scrollingElement.scrollHeight));
  const last = await card(page, 't-done').boundingBox();
  box = await composer.boundingBox();
  assert.ok(last.y + last.height <= box.y, `last card ends at ${last.y + last.height}, composer starts at ${box.y}`);
  await page.evaluate(() => globalThis.scrollTo(0, 0));
  if (shotDir) await page.screenshot({ path: join(shotDir, 'today-composer.png') });

  await add.focus();
  await page.evaluate(() => globalThis.keyboard(320));
  await page.waitForFunction(() => Math.round(globalThis.document.querySelector('.board-composer').getBoundingClientRect().bottom) === 844 - 320);
  if (shotDir) await page.screenshot({ path: join(shotDir, 'today-composer-keyboard.png') });
  await add.fill('Call the dentist');
  await add.press('Enter');
  await page.waitForFunction(() => globalThis.document.querySelector('[aria-label="Mutations"]').textContent.includes('Call the dentist'));
  assert.equal(await add.inputValue(), '');
  assert.equal(await add.evaluate(element => globalThis.document.activeElement === element), true);
  await page.evaluate(() => globalThis.keyboard(0));
  await page.waitForFunction(() => Math.round(globalThis.document.querySelector('.board-composer').getBoundingClientRect().bottom) === 844 - 57);
  // The Undo message rises above the composer.
  await page.getByRole('button', { name: 'Mark “Review the sync window change” done' }).click();
  await undoButton(page).waitFor();
  const toast = await notification(page).boundingBox();
  box = await composer.boundingBox();
  assert.ok(toast.y + toast.height <= box.y, `toast ends at ${toast.y + toast.height}, composer starts at ${box.y}`);
});

test('on phones the schedule and backlog sheets close when dragged down and spring back from a short drag', async t => {
  const page = await open(t, { width: 390, height: 844, touch: true });
  await card(page, 't-review').waitFor();
  const sheet = page.getByRole('dialog', { name: 'Backlog', exact: true });
  const openBacklog = async () => {
    await page.getByRole('button', { name: 'Bottom bar: Backlog' }).click();
    await sheet.getByRole('list', { name: 'Backlog' }).waitFor();
  };
  const closed = () => page.getByRole('dialog').waitFor({ state: 'detached' });
  await openBacklog();
  const box = await sheet.boundingBox();
  const head = { x: box.x + box.width / 2, y: box.y + 24 };
  const hand = await finger(page);

  // A short, slow drag by the title springs back.
  await hand.down(head.x, head.y);
  await hand.move(head.x, head.y + 90, { steps: 9, pause: 30 });
  assert.ok(Math.abs((await sheet.boundingBox()).y - (box.y + 90)) <= 2, 'the sheet follows the finger');
  await page.waitForTimeout(150);
  await hand.up();
  await page.waitForFunction(() => {
    const dialog = globalThis.document.querySelector('dialog[open]');
    return dialog && !dialog.dataset.sheetDrag && !dialog.style.transform;
  });
  assert.equal(Math.round((await sheet.boundingBox()).y), Math.round(box.y));

  // Past a quarter of its height, it slides away and closes, as Close does.
  await hand.down(head.x, head.y);
  await hand.move(head.x, head.y + box.height * 0.4, { steps: 10, pause: 20 });
  if (shotDir) await page.screenshot({ path: join(shotDir, 'sheet-drag.png') });
  await hand.up();
  await closed();

  // A quick flick closes it from a short distance.
  await openBacklog();
  // Under a quarter of the sheet's 560px, but fast.
  await hand.drag(head, { x: head.x, y: head.y + 100 }, { steps: 3, pause: 0 });
  await closed();

  // From the list: dragging up scrolls it as usual; dragging down from the top closes the sheet.
  await openBacklog();
  const item = await sheet.getByRole('listitem').first().boundingBox();
  const middle = { x: item.x + 40, y: item.y + item.height / 2 };
  await hand.drag(middle, { x: middle.x, y: middle.y - 120 }, { steps: 8, pause: 16 });
  await page.waitForTimeout(250);
  assert.equal(await sheet.isVisible(), true);
  await hand.drag(middle, { x: middle.x, y: middle.y + box.height * 0.4 }, { steps: 10, pause: 20 });
  await closed();
  assert.equal(await page.getByRole('status', { name: 'Opened task' }).textContent(), '', 'the drag opened nothing');

  // The schedule sheet does the same, with a mouse too.
  await page.getByRole('button', { name: /Schedule$/ }).click();
  const schedule = page.getByRole('dialog', { name: /^Schedule/ });
  await schedule.waitFor();
  const scheduleBox = await schedule.boundingBox();
  await page.mouse.move(scheduleBox.x + scheduleBox.width / 2, scheduleBox.y + 24);
  await page.mouse.down();
  await page.mouse.move(scheduleBox.x + scheduleBox.width / 2, scheduleBox.y + 24 + scheduleBox.height * 0.5, { steps: 12 });
  await page.mouse.up();
  await closed();
  assert.deepEqual(await mutations(page), []);
});

test('tags show on cards in their colors, and the Board can show one tag at a time', async t => {
  const page = await open(t, { scenario: 'tags' });
  const todayColumn = page.getByRole('region', { name: 'Today' });
  const linear = todayColumn.locator('[data-task="t-linear"]');
  const review = todayColumn.locator('[data-task="t-review"]');
  await linear.getByRole('listitem').filter({ hasText: 'code' }).waitFor();
  assert.equal(await linear.locator('.tag-chip').getAttribute('data-tag-color'), 'blue');
  // A tag the list spells differently takes the list's color; one the list lacks stays gray.
  assert.deepEqual(await review.locator('.tag-chip').evaluateAll(chips => chips.map(chip => [chip.textContent, chip.dataset.tagColor])),
    [['HW', 'red'], ['someday', 'slate']]);

  const filter = page.getByRole('group', { name: 'Show tasks tagged' });
  assert.deepEqual(await filter.getByRole('button').allTextContents(), ['All', 'code', 'hw']);
  await filter.getByRole('button', { name: 'hw' }).click();
  assert.equal(await filter.getByRole('button', { name: 'hw' }).getAttribute('aria-pressed'), 'true');
  await linear.waitFor({ state: 'detached' });
  assert.deepEqual(await todayColumn.locator('[data-task]').evaluateAll(cards => cards.map(card => card.dataset.task)), ['t-review']);
  assert.equal(await page.getByRole('region', { name: 'Tomorrow' }).locator('[data-task]').count(), 0);
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.KLAXON_SCREENSHOT_DIR}/board-tags-desktop.png` });

  // The backlog lists only tasks with the tag, read from the server rather than from its first page.
  const panel = page.getByRole('complementary', { name: 'Side panel' });
  await panel.getByRole('tab', { name: /Backlog/ }).click();
  await panel.getByRole('button', { name: 'Problem set 4', exact: true }).waitFor();
  assert.equal(await panel.getByRole('button', { name: 'Retry Linear webhook delivery', exact: true }).count(), 0);

  // The choice is remembered on this device, and All shows everything again.
  await page.reload();
  await page.getByRole('group', { name: 'Show tasks tagged' }).getByRole('button', { name: 'hw', pressed: true }).waitFor();
  await page.getByRole('group', { name: 'Show tasks tagged' }).getByRole('button', { name: 'All' }).click();
  await page.getByRole('region', { name: 'Today' }).locator('[data-task="t-linear"]').waitFor();

  if (process.env.KLAXON_SCREENSHOT_DIR) {
    const phone = await open(t, { scenario: 'tags', width: 390, height: 760, touch: true });
    await phone.locator('[data-task="t-review"] .tag-chip').first().waitFor();
    await phone.screenshot({ path: `${process.env.KLAXON_SCREENSHOT_DIR}/board-tags-phone.png` });
  }
});
