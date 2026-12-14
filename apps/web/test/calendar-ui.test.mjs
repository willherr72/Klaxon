import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const origin = 'https://calendar.test';
const root = '/klaxon/';
let browser;
let assets;

before(async () => {
  const scratch = await mkdtemp(join(webRoot, '.verification-calendar-'));
  try {
    await Promise.all([
      writeFile(join(scratch, 'index.html'), '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Calendar fixture</title><style>body { margin: 0 }</style></head><body><div id="app"></div><script type="module" src="./main.js"></script></body></html>'),
      writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
        import Fixture from './Fixture.svelte';
        import '../src/planner-shell/planner-shell.css';
        mount(Fixture, { target: document.querySelector('#app') });`),
      writeFile(join(scratch, 'Fixture.svelte'), `<script>
        import { getFunctionName } from 'convex/server';
        import { ConvexError } from 'convex/values';
        import CalendarView from '../src/calendar/CalendarView.svelte';
        import { createDraftRecovery } from '../src/draft-recovery';
        const mode = new URLSearchParams(location.search).get('mode');
        const at = Date.parse;
        const block = { publicId: 'block-1', revision: 4, localDate: '2026-03-08', timezone: 'America/Chicago',
          startAt: at('2026-03-08T14:00:00Z'), endAt: at('2026-03-08T15:00:00Z'), origin: 'manual', locked: false,
          taskId: 'task-record', taskPublicId: 'pump', taskTitle: 'Inspect pump', taskStatus: 'ready' };
        const meeting = { publicId: 'meeting', revision: 1, localDate: '2026-03-08', timezone: 'America/Chicago',
          startAt: at('2026-03-08T16:00:00Z'), endAt: at('2026-03-08T17:00:00Z'), title: 'Operations call',
          provider: 'outlook', availability: 'busy', allDay: false, connectionState: 'active', lastSeenAt: 1 };
        if (mode === 'placement-freshness') {
          Object.assign(meeting, { localDate: '2026-03-09', startAt: at('2026-03-10T04:30:00Z'), endAt: at('2026-03-10T05:30:00Z') });
        }
        const task = { publicId: 'pump', title: 'Inspect pump', status: 'ready', revision: 2 };
        const otherTask = { publicId: 'report', title: 'Write report', status: 'inbox', revision: 1 };
        let trayTasks = [task, otherTask];
        // A task planned for the shown day, with an estimate.
        if (mode === 'planned') trayTasks.push({ publicId: 'valve', title: 'Check valve', status: 'ready', revision: 1, plannedDate: '2026-03-11', estimateMinutes: 45 });
        if (mode === 'live-tray') {
          trayTasks.push(...Array.from({length: 25}, (_, index) => ({
            publicId: 'extra-' + index, title: 'Extra ' + index, status: 'ready', revision: 1,
          })));
        }
        let preferences = { publicId: 'settings', revision: 3, timezone: 'America/Chicago', workHours: [
          { weekday: 6, startMinute: 540, endMinute: 1020 },
        ], breaks: [], bufferMinutes: 10, discretionaryMinutes: 60, lockManuallyMovedBlocks: true };
        let blocks = [block];
        if (mode === 'elapsed') {
          blocks = [
            { ...block, locked: true },
            { ...block, publicId: 'closed', taskPublicId: 'closed-task', taskTitle: 'Closed task', taskStatus: 'done' },
            { ...block, publicId: 'standalone', taskPublicId: undefined, taskTitle: undefined, taskStatus: undefined, title: 'Office hour' },
          ];
        }
        if (mode === 'task-groups') {
          const midnight = at('2026-03-08T06:00:00Z');
          blocks = [
            { ...block, localDate: '2026-03-07', startAt: midnight - 15 * 60000, endAt: midnight + 15 * 60000 },
            { ...block, publicId: 'previous-report', taskPublicId: 'report', taskTitle: otherTask.title,
              localDate: '2026-03-07', startAt: midnight - 60 * 60000, endAt: midnight },
          ];
        }
        let events = [meeting];
        if (mode === 'busy-day' || mode === 'planned') {
          // Wednesday, March 11: an ordinary day with an overbooked morning, a private meeting and two all-day entries.
          const on = (clock, fields) => ({ ...fields, localDate: '2026-03-11', timezone: 'America/Chicago', startAt: at('2026-03-11T' + clock[0] + ':00-05:00'),
            endAt: at('2026-03-11T' + clock[1] + ':00-05:00') });
          const outlook = { revision: 1, provider: 'outlook', availability: 'busy', allDay: false, connectionState: 'active' };
          blocks = [
            { ...block, ...on(['09:00', '10:30']), publicId: 'focus', taskPublicId: 'pump', taskTitle: 'Inspect pump' },
            { ...block, ...on(['09:30', '10:00']), publicId: 'reserve', taskPublicId: undefined, taskTitle: undefined, taskStatus: undefined, title: 'Hold for supplier', origin: 'agent' },
          ];
          events = [
            { ...outlook, ...on(['09:15', '10:15']), publicId: 'standup', title: 'Operations call' },
            { ...outlook, ...on(['13:00', '14:00']), publicId: 'private' },
            { ...outlook, ...on(['00:00', '00:00']), endAt: at('2026-03-12T00:00:00-05:00'), publicId: 'offsite', title: 'Company offsite', allDay: true, availability: 'out_of_office' },
            { ...outlook, ...on(['00:00', '00:00']), endAt: at('2026-03-12T00:00:00-05:00'), publicId: 'payday', title: 'Payday', allDay: true, availability: 'free' },
            { ...outlook, ...on(['15:00', '15:30']), localDate: '2026-03-12', startAt: at('2026-03-12T15:00:00-05:00'), endAt: at('2026-03-12T15:30:00-05:00'),
              publicId: 'review', title: 'Release review', availability: 'tentative' },
          ];
        }
        if (mode === 'lord-howe') preferences = { ...preferences, timezone: 'Australia/Lord_Howe' };
        // Local midnight of a date in a zone, as an instant.
        function midnight(localDate, timeZone) {
          const target = at(localDate + 'T00:00:00Z');
          const fields = new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit' });
          let instant = target;
          for (let pass = 0; pass < 3; pass++) {
            const parts = Object.fromEntries(fields.formatToParts(instant).map(part => [part.type, part.value]));
            instant += target - at(parts.year + '-' + parts.month + '-' + parts.day + 'T' + parts.hour + ':' + parts.minute + ':' + parts.second + 'Z');
          }
          return instant;
        }
        const later = (localDate, days) => new Date(at(localDate + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);
        let dayPlan = null;
        let previewNumber = 0;
        const reads = [], writes = [], opened = [];
        let expired = 0;
        let workspaceUnavailable = 0;
        let release;
        let rangeStale = false;
        let holdPlacement = false;
        let finishPlacement;
        let holdTaskChecks = false;
        let holdDayPlan = mode === 'cached-empty-plan';
        let cachedTask;
        const subscriptions = new Set();
        let workspaceId = $state('workspace');
        let connected = $state(true);
        let connectionCount = $state(1);
        let dirty = $state(false);
        let signedIn = $state(true);
        const recovery = createDraftRecovery(() => '/calendar');
        function expireSession() {
          expired++;
          recovery.restore(recovery.capture());
          signedIn = false;
        }
        function read(name, args) {
          if (name === 'planning:getPreferences') return preferences;
          if (name === 'tasks:get') return trayTasks.find(row => row.publicId === args.publicId) ?? null;
          if (name === 'planning:getDayPlan') return args.envelope ? { plan: dayPlan } : dayPlan;
          if (name === 'calendar:list') {
            const { localDate, view, timezone } = args;
            // A week of this workspace holds more than one read returns; a day of it does not.
            if (mode === 'week-limit' && view === 'week') return new ConvexError({ code: 'CALENDAR_RANGE_LIMIT' });
            const startAt = midnight(localDate, timezone);
            const endAt = midnight(later(localDate, view === 'day' ? 1 : 7), timezone);
            return { localDate, timezone, startAt, endAt, outlookMayBeStale: rangeStale,
              blocks: args.workspaceId === 'workspace' ? blocks.filter(item => item.startAt < endAt && startAt < item.endAt) : [],
              events: args.workspaceId === 'workspace' ? events.filter(item => item.startAt < endAt && startAt < item.endAt) : [] };
          }
          if (name === 'tasks:list') {
            const rows = trayTasks.filter(row => row.status === args.filter.status);
            const start = Number(args.paginationOpts.cursor);
            const end = start + args.paginationOpts.numItems;
            return { page: rows.slice(start, end), isDone: rows.length <= end, continueCursor: String(end) };
          }
          if (name === 'calendar:checkPlacement') {
            const stale = mode === 'placement-freshness' && args.startAt < at('2026-03-11T05:00:00Z') && args.endAt > at('2026-03-10T05:00:00Z');
            return { ...(stale && { outlookMayBeStale: true }), conflicts: args.startAt < meeting.endAt && meeting.startAt < args.endAt
              ? [{ kind: 'event', publicId: meeting.publicId, title: meeting.title, startAt: meeting.startAt, endAt: meeting.endAt }] : [] };
          }
          throw new Error('Unexpected query ' + name);
        }
        // A read that the workspace refuses is delivered to the subscription's failure callback.
        function answer(sub, value) {
          if (value instanceof Error) sub.fail(value); else sub.callback(value);
        }
        function publish(name) {
          for (const sub of subscriptions) if (sub.name === name) answer(sub, read(name, sub.args));
        }
        const client = {
          connectionState: () => ({ isWebSocketConnected: connected, connectionCount }),
          onUpdate(ref, args, callback, fail) {
            const name = getFunctionName(ref);
            const sub = { name, args, callback, fail };
            reads.push([name, args]);
            subscriptions.add(sub);
            const cached = name === 'planning:getDayPlan' && holdDayPlan ? read(name, args)
              : name === 'tasks:get' && cachedTask?.publicId === args.publicId ? cachedTask : undefined;
            queueMicrotask(() => {
              if (!subscriptions.has(sub)) return;
              if (cached !== undefined) callback(cached);
              if ((name !== 'tasks:get' || !holdTaskChecks) && (name !== 'planning:getDayPlan' || !holdDayPlan)) answer(sub, read(name, args));
            });
            return Object.assign(() => subscriptions.delete(sub), { getCurrentValue: () => cached });
          },
          async query(ref, args) {
            const name = getFunctionName(ref);
            reads.push([name, args]);
            const result = read(name, args);
            if (name === 'calendar:checkPlacement' && holdPlacement) {
              holdPlacement = false;
              await new Promise(resolve => { finishPlacement = resolve; });
            }
            return result;
          },
          async mutation(ref, args) {
            const name = getFunctionName(ref);
            writes.push([name, args]);
            if (name === 'calendar:apply') {
              const { command } = args;
              if (mode === 'workspace') {
                await new Promise((_, reject) => { release = reject; });
              }
              if (mode === 'becomes-elapsed') throw new ConvexError({ code: 'BLOCK_ELAPSED' });
              if ((mode === 'retry' || mode === 'elapsed') && writes.length === 2) {
                if (JSON.stringify(writes[0][1]) !== JSON.stringify(args)) throw new Error('Retry changed');
              } else if (command.kind === 'block.continue') {
                blocks = [...blocks, { ...block, publicId: command.nextPublicId, revision: 1,
                  startAt: command.startAt, endAt: command.startAt + block.endAt - block.startAt }];
              } else if (command.kind === 'block.move') {
                blocks = blocks.map(item => item.publicId === command.publicId ? { ...item, startAt: command.startAt,
                  endAt: command.startAt + item.endAt - item.startAt, revision: item.revision + 1, locked: true } : item);
              } else if (command.kind === 'block.create') {
                blocks = [...blocks, { ...command, revision: 1, origin: 'manual', locked: false,
                  localDate: new Intl.DateTimeFormat('en-CA', { timeZone: preferences.timezone }).format(command.startAt),
                  taskTitle: command.taskPublicId === 'report' ? otherTask.title : undefined }];
              } else if (command.kind === 'block.resize') {
                blocks = blocks.map(item => item.publicId === command.publicId ? { ...item, ...command, revision: item.revision + 1 } : item);
              } else if (['block.lock', 'block.unlock', 'block.update', 'block.remove'].includes(command.kind)) {
                const current = blocks.find(item => item.publicId === command.publicId);
                if (!current || current.revision !== command.expectedRevision) throw new Error('Wrong block revision');
                blocks = blocks.flatMap(item => {
                  if (item !== current) return [item];
                  if (command.kind === 'block.remove') return [];
                  return [{ ...item, revision: item.revision + 1, ...(command.kind === 'block.update'
                    ? { title: command.title ?? undefined } : { locked: command.kind === 'block.lock' }) }];
                });
              } else throw new Error('Unexpected command ' + command.kind);
              publish('calendar:list');
              if ((mode === 'retry' || mode === 'elapsed') && writes.length === 1) throw new Error('Lost commit response');
            } else if (name === 'planning:updatePreferences') {
              preferences = { ...preferences, ...args.preferences, revision: preferences.revision + 1 };
              publish('planning:getPreferences');
            } else if (name === 'planning:preview') {
              previewNumber++;
              if (mode === 'reviewed-tasks' && previewNumber === 1) {
                // The preview transaction sees this edit before the tray subscription does.
                trayTasks = trayTasks.map(row => row.publicId === 'pump'
                  ? { ...row, title: 'Measure pump pressure', revision: row.revision + 1 } : row);
              }
              const reviewedTasks = trayTasks.filter(row => args.taskPublicIds.includes(row.publicId))
                .map(({ publicId, title, revision }) => ({ publicId, title, revision }));
              if (mode === 'fold' || mode === 'legacy-move') {
                const placement = mode === 'fold'
                  ? { previousStartAt: at('2026-11-01T06:15Z'), previousEndAt: at('2026-11-01T06:45Z'),
                    startAt: at('2026-11-01T07:15Z'), endAt: at('2026-11-01T07:45Z') }
                  : { startAt: at('2026-03-08T17:00Z'), endAt: at('2026-03-08T18:00Z') };
                return { publicId: 'preview-move', revision: 1, localDate: args.localDate, timezone: preferences.timezone,
                  expiresAt: Date.now() + 600000, baseDayPlanRevision: dayPlan?.revision ?? null,
                  placements: [{ taskPublicId: 'pump', action: 'move', blockPublicId: 'block-1', ...placement }], unscheduled: [] };
              }
              if (mode === 'confirmed') return { publicId: 'preview-confirmed', revision: 1, localDate: args.localDate,
                timezone: preferences.timezone, expiresAt: Date.now() + 600000, baseDayPlanRevision: null,
                placements: [], unscheduled: [], confirmedTaskPublicIds: ['pump'] };
              return { publicId: 'preview-' + previewNumber, revision: 1, localDate: args.localDate,
                timezone: preferences.timezone, expiresAt: Date.now() + 600000, baseDayPlanRevision: dayPlan?.revision ?? null,
                outlookMayBeStale: true,
                ...(['reviewed-tasks', 'reviewed-retry'].includes(mode) && { reviewedTasks }),
                placements: [{ taskPublicId: 'pump', action: 'add', startAt: at('2026-03-08T17:00:00Z'), endAt: at('2026-03-08T18:00:00Z') }],
                unscheduled: [{ taskPublicId: 'report', reason: 'capacity', remainingMinutes: 30 }] };
            } else if (name === 'planning:apply') {
              if (mode === 'stale' && args.publicId === 'preview-1') {
                dayPlan = { publicId: 'plan-1', revision: 8, needsReplan: true };
                publish('planning:getDayPlan');
                throw new ConvexError({ code: 'PLAN_CONTEXT_CHANGED', currentRevision: 8 });
              }
              dayPlan = { publicId: 'plan-1', revision: 9, needsReplan: false };
              publish('planning:getDayPlan');
              if (mode === 'reviewed-retry' && writes.length === 2) throw new Error('Lost apply response');
            } else throw new Error('Unexpected mutation ' + name);
            return { workspacePublicId: 'personal', targetPublicId: 'result', activityEventId: 'activity', revision: 5 };
          },
        };
        globalThis.fixture = { reads, writes, opened, expired: () => expired, workspaceUnavailable: () => workspaceUnavailable,
          disconnect: () => connected = false,
          reconnect: () => { connectionCount++; connected = true; },
          confirm: publish,
          confirmTray: status => {
            for (const sub of subscriptions) if (sub.name === 'tasks:list' && sub.args.filter.status === status) answer(sub, read(sub.name, sub.args));
          },
          releaseDayPlan: () => { holdDayPlan = false; publish('planning:getDayPlan'); },
          failRange: () => [...subscriptions].find(sub => sub.name === 'calendar:list').fail(new ConvexError('FORBIDDEN')),
          renameAndLock: () => { blocks = [{ ...block, title: 'Revised block', revision: 5, locked: true }]; },
          setRangeStale: value => { rangeStale = value; publish('calendar:list'); },
          holdPlacement: () => holdPlacement = true,
          releasePlacement: () => finishPlacement(),
          setTask: (publicId, title, status) => {
            const previous = trayTasks.find(row => row.publicId === publicId);
            const row = { publicId, title, status, revision: (previous?.revision ?? 0) + 1 };
            trayTasks = previous ? trayTasks.map(task => task.publicId === publicId ? row : task) : [...trayTasks, row];
            publish('tasks:list');
            if (!holdTaskChecks) publish('tasks:get');
          },
          holdChecks: () => holdTaskChecks = true,
          releaseChecks: () => { holdTaskChecks = false; publish('tasks:get'); },
          deleteTask: id => {
            trayTasks = trayTasks.filter(task => task.publicId !== id);
            publish('tasks:list');
            publish('tasks:get');
          },
          failCheck: (id, code) => {
            cachedTask = trayTasks.find(task => task.publicId === id);
            holdTaskChecks = true;
            [...subscriptions].find(sub => sub.name === 'tasks:get' && sub.args.publicId === id)?.fail(code ? new ConvexError(code) : new Error('Read failed'));
          },
          failTray: code => [...subscriptions].find(sub => sub.name === 'tasks:list' && sub.args.filter.status === 'ready')
            ?.fail(code ? new ConvexError(code) : new Error('Read failed')),
          signIn: () => signedIn = true,
          switchWorkspace: () => workspaceId = 'other-workspace',
          rejectOldWrite: () => release(new ConvexError('UNAUTHENTICATED')) };
      </script>
      <!-- The app's frame: the top bar on the window chrome and the page in the rounded panel. -->
      <div class="planner-shell" data-planner-theme={new URLSearchParams(location.search).get('theme') ?? 'dark'}>
        <div class="planner-workspace">
          <header class="planner-header">
            <span class="planner-brand planner-header-brand">Klaxon</span>
            <div class="planner-topnav" style="flex: 1"><nav aria-label="Planner"><div class="planner-links">
              {#each ['Board', 'Projects', 'Calendar', 'Pull requests', 'Notes'] as name (name)}
                <a href={'#/' + name.toLowerCase()} aria-current={name === 'Calendar' ? 'page' : undefined}>{name}</a>
              {/each}
            </div></nav></div>
          </header>
          <main class="planner-main"><div class="planner-view"><div class="planner-page">
            {#if signedIn}
              <CalendarView {client} {workspaceId} {connected} {connectionCount} disabled={!connected} onDirtyChange={value => dirty = value}
                onOpenTask={(event, id) => { event.preventDefault(); opened.push(id); }} onUnauthenticated={expireSession}
                onWorkspaceUnavailable={() => { workspaceUnavailable++; signedIn = false; }} />
            {/if}
          </div></div></main>
        </div>
        <div style="position: absolute; inset-block-start: 0; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%)">
          <output aria-label="Draft state">{dirty ? 'Dirty' : 'Clean'}</output>
        </div>
      </div>`),
    ]);
    const result = await build({ root: scratch, base: './', configFile: false, plugins: [svelte()], logLevel: 'silent',
      build: { write: false, modulePreload: false } });
    assets = new Map(result.output.map(file => [posix.join(root, file.fileName), file.source ?? file.code]));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
});

after(() => browser?.close());

const desktop = { width: 1440, height: 900 };

/** Opens the Calendar on a day of its own, as the earlier desktop page did, unless a test asks for the week. */
async function open(t, mode = '', viewport = desktop, { view = 'day', theme = 'dark' } = {}) {
  const context = await browser.newContext({ viewport, timezoneId: 'America/Los_Angeles' });
  await context.addInitScript(value => globalThis.localStorage.setItem('klaxon.calendar.view', value), view);
  t.after(() => context.close());
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname === root ? `${root}index.html` : url.pathname;
    const body = assets.get(path);
    if (url.origin !== origin || body === undefined) return route.abort();
    await route.fulfill({ body, contentType: path.endsWith('.css') ? 'text/css' : path.endsWith('.js') ? 'text/javascript'
      : path.endsWith('.woff2') ? 'font/woff2' : 'text/html' });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(2500);
  if (mode === 'midnight') {
    await page.clock.install({ time: new Date('2026-03-09T04:55:00Z') });
    await page.clock.pauseAt(new Date('2026-03-09T04:59:55Z'));
  } else if (mode === 'clock-boundary') {
    await page.clock.install({ time: new Date('2026-03-08T14:50:00Z') });
    await page.clock.pauseAt(new Date('2026-03-08T14:55:00Z'));
  } else {
    await page.clock.setFixedTime(new Date(mode === 'fold' ? '2026-11-01T06:00:00Z'
      : mode === 'elapsed' ? '2026-03-08T15:00:00Z'
      // Wednesday, March 11, 10:40 in the morning in Chicago.
      : mode === 'busy-day' || mode === 'planned' ? '2026-03-11T15:40:00Z'
      // Sunday, October 4, on Lord Howe Island: its clocks go forward by half an hour at 2:00.
      : mode === 'lord-howe' ? '2026-10-03T14:00:00Z' : '2026-03-08T07:00:00Z'));
  }
  await page.goto(`${origin}${root}?mode=${mode}&theme=${theme}`);
  return page;
}

const writes = page => page.evaluate(() => globalThis.fixture.writes);
const reads = page => page.evaluate(() => globalThis.fixture.reads);
const button = (page, name) => page.getByRole('button', { name, exact: true });
const shot = (page, name) => process.env.KLAXON_SCREENSHOT_DIR
  ? page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, name) }) : undefined;
/** A day's column, named by its date. */
const day = (page, name) => page.getByRole('region', { name, exact: true });
const tray = page => page.getByRole('region', { name: 'To schedule', exact: true });
const strip = page => page.getByRole('group', { name: 'Days of this week' });
/** A confirmation, which the page shows as a toast. */
const said = (page, text) => page.getByText(text, { exact: true }).first().waitFor();

test('hour labels drop minutes on the hour and name the zone only for a repeated hour', async t => {
  const hours = page => page.locator('.cald-gutter span').allTextContents();
  // March 8, 2026 springs forward in Chicago: 2 am does not exist.
  const spring = await open(t);
  await spring.locator('.cald-gutter span').first().waitFor();
  assert.deepEqual((await hours(spring)).slice(0, 4), ['12 am', '1 am', '3 am', '4 am']);
  assert.equal((await hours(spring)).length, 23);
  // November 1 falls back: 1 am happens twice, so both show their zone.
  const fold = await open(t, 'fold');
  await fold.locator('.cald-gutter span').first().waitFor();
  assert.deepEqual((await hours(fold)).slice(0, 4), ['12 am', '1:00 am CDT', '1:00 am CST', '2 am']);
  assert.equal((await hours(fold)).length, 25);
  // Lord Howe Island moves its clocks by half an hour, so the hours after the change fall on the half hour.
  const halfHour = await open(t, 'lord-howe');
  await halfHour.locator('.cald-gutter span').first().waitFor();
  assert.deepEqual((await hours(halfHour)).slice(0, 5), ['12 am', '1 am', '2:30 am', '3:30 am', '4:30 am']);
});

test('in a week whose clocks change, the changed day names its own hours', async t => {
  const page = await open(t, '', desktop, { view: 'week' });
  await day(page, 'Sunday, March 8').waitFor();
  // The hours beside the grid are Monday's, an ordinary day.
  assert.deepEqual((await page.locator('.cald-gutter span').allTextContents()).slice(0, 4), ['12 am', '1 am', '2 am', '3 am']);
  assert.equal(await day(page, 'Monday, March 2').locator('.cald-hour span').count(), 0);
  // Sunday has no 2 am, so every later hour sits an hour higher than Monday's, and says so.
  const sunday = day(page, 'Sunday, March 8');
  assert.deepEqual((await sunday.locator('.cald-hour span').allTextContents()).slice(0, 4), ['12 am', '1 am', '3 am', '4 am']);
  const top = locator => locator.evaluate(element => Math.round(element.getBoundingClientRect().top));
  assert.equal(await top(sunday.locator('.cald-hour').nth(2)), await top(day(page, 'Monday, March 2').locator('.cald-hour').nth(2)));
  // The 9:00 block is eight elapsed hours after midnight on this day, not nine.
  const block = sunday.getByRole('group', { name: 'Inspect pump', exact: true });
  assert.equal(await top(block), await top(sunday.locator('.cald-hour').nth(8)) + 1);
  await shot(page, 'calendar-desktop-clock-change.png');
});

test('a new Calendar waits for fresh proof of an empty day plan before previewing', async t => {
  const page = await open(t, 'cached-empty-plan');
  await page.getByRole('checkbox', { name: 'Include Inspect pump in plan' }).check();
  const preview = button(page, 'Preview day plan');
  assert.ok(await preview.isDisabled(), 'an SDK replay of no plan cannot confirm the current plan revision');
  await page.evaluate(() => globalThis.fixture.releaseDayPlan());
  assert.ok(await preview.isEnabled());
  await preview.click();
  await page.getByRole('heading', { name: 'Review day plan' }).waitFor();
  assert.equal((await writes(page))[0][1].expectedDayPlanRevision, null);
});

test('day plan review distinguishes both occurrences of a moved block in the repeated hour', async t => {
  const page = await open(t, 'fold');
  await page.getByRole('checkbox', { name: 'Include Inspect pump in plan' }).check();
  await button(page, 'Preview day plan').click();
  const review = page.getByRole('region', { name: 'Review day plan' });
  await review.waitFor();
  assert.equal(await review.getByRole('listitem').innerText(), 'Move Inspect pump from 1:15 am CDT–1:45 am CDT to 1:15 am CST–1:45 am CST');
  assert.deepEqual((await writes(page)).map(([name]) => name), ['planning:preview']);
  // The review takes the place of the list of tasks, with its heading focused.
  assert.equal(await tray(page).count(), 0);
  assert.equal(await page.evaluate(() => globalThis.document.activeElement?.id), 'calendar-review-heading');
});

test('an older move preview reports the missing original time without borrowing live calendar data', async t => {
  const page = await open(t, 'legacy-move');
  await page.getByRole('checkbox', { name: 'Include Inspect pump in plan' }).check();
  await button(page, 'Preview day plan').click();
  const review = page.getByRole('region', { name: 'Review day plan' });
  await review.waitFor();
  assert.equal(await review.getByRole('listitem').innerText(), 'Move Inspect pump to 12:00 pm CDT–1:00 pm CDT (original time unavailable)');
});

test('planning waits for the day plan and every visible task page while manual blocks remain editable after a tray failure', async t => {
  const page = await open(t);
  await page.getByRole('checkbox', { name: 'Include Inspect pump in plan' }).check();
  await button(page, 'Preview day plan').click();
  const apply = button(page, 'Apply plan');
  await apply.waitFor();
  await page.evaluate(() => globalThis.fixture.disconnect());
  await page.evaluate(() => {
    globalThis.fixture.reconnect();
    globalThis.fixture.confirm('calendar:list');
    globalThis.fixture.confirm('planning:getPreferences');
    for (const status of ['ready', 'in_progress', 'inbox']) globalThis.fixture.confirmTray(status);
  });
  assert.ok(await apply.isDisabled());
  await page.evaluate(() => globalThis.fixture.confirm('planning:getDayPlan'));
  assert.ok(await apply.isDisabled(), 'one visible task page has yet to confirm');
  await page.evaluate(() => globalThis.fixture.confirmTray('waiting'));
  assert.ok(await apply.isEnabled());
  await button(page, 'Discard preview').click();
  await page.evaluate(() => globalThis.fixture.failTray());
  await page.getByText('Could not load tasks.', { exact: true }).waitFor();
  assert.ok(await button(page, 'Preview day plan').isDisabled());
  await button(page, 'Edit block: Inspect pump').click();
  assert.ok(await button(page, 'Lock block').isEnabled());
  await button(page, 'Lock block').click();
  assert.equal((await writes(page)).at(-1)[1].command.kind, 'block.lock');
});

test('Calendar retains the warm range and fences edits through reconnect, changed results and denial', async t => {
  const page = await open(t);
  const newBlock = button(page, 'New time block');
  const oldBlock = button(page, 'Edit block: Inspect pump');
  await oldBlock.waitFor();
  assert.ok(await newBlock.isEnabled());
  // While every read is current the page says nothing about it.
  const status = page.getByRole('status').filter({ hasText: 'Calendar last confirmed' });
  assert.equal(await status.count(), 0);
  await page.evaluate(() => globalThis.fixture.disconnect());
  assert.ok(await oldBlock.isDisabled());
  await status.filter({ hasText: 'Offline.' }).waitFor();
  const stamp = await status.locator('time').getAttribute('datetime');
  assert.ok(Number.isFinite(Date.parse(stamp)));
  // What was loaded stays on the grid.
  await day(page, 'Sunday, March 8').getByRole('group', { name: 'Inspect pump', exact: true }).waitFor();
  await page.evaluate(() => globalThis.fixture.reconnect());
  assert.ok(await newBlock.isDisabled(), 'reopening the socket must not authorize a block write');
  assert.ok(await button(page, 'Scheduling preferences').isDisabled());
  await page.clock.setFixedTime(new Date('2026-03-08T07:01:00Z'));
  await page.evaluate(() => {
    globalThis.fixture.confirm('planning:getPreferences');
    globalThis.fixture.confirm('planning:getDayPlan');
    globalThis.fixture.confirm('tasks:list');
  });
  assert.ok(await newBlock.isDisabled());
  await status.filter({ hasText: 'Checking for updates…' }).waitFor();
  assert.equal(await status.locator('time').getAttribute('datetime'), stamp);
  await page.evaluate(() => globalThis.fixture.confirm('calendar:list'));
  assert.ok(await newBlock.isEnabled(), 'an unchanged range on the new connection is current');
  assert.equal(await status.count(), 0);
  await oldBlock.click();
  await page.getByLabel('Block title').fill('Keep my draft');
  const save = button(page, 'Save title');
  assert.ok(await save.isEnabled());
  await page.evaluate(() => globalThis.fixture.disconnect());
  await page.evaluate(() => {
    globalThis.fixture.renameAndLock();
    globalThis.fixture.reconnect();
  });
  assert.ok(await save.isDisabled());
  await page.evaluate(() => {
    for (const name of ['planning:getPreferences', 'planning:getDayPlan', 'calendar:list', 'tasks:list']) globalThis.fixture.confirm(name);
  });
  await button(page, 'Reload block').waitFor();
  assert.equal(await page.getByLabel('Block title').inputValue(), 'Keep my draft');
  await button(page, 'Reload block').click();
  await button(page, 'Unlock block').waitFor();
  assert.equal(await page.getByLabel('Block title').inputValue(), 'Revised block');
  await page.evaluate(() => globalThis.fixture.failRange());
  await page.getByRole('heading', { name: 'Calendar', exact: true }).waitFor({ state: 'detached' });
  assert.equal(await status.count(), 0);
  assert.deepEqual(await writes(page), []);
});

test('a placement reply from the disconnected socket cannot approve a saved draft', async t => {
  const page = await open(t);
  await button(page, 'New time block').click();
  await page.getByLabel('Block title').fill('Review supplies');
  await page.evaluate(() => globalThis.fixture.holdPlacement());
  const review = button(page, 'Review placement');
  await review.click();
  await page.waitForFunction(() => globalThis.fixture.reads.some(([name]) => name === 'calendar:checkPlacement'));
  await page.evaluate(() => globalThis.fixture.disconnect());
  await page.evaluate(() => {
    globalThis.fixture.reconnect();
    globalThis.fixture.confirm('calendar:list');
    globalThis.fixture.confirm('planning:getPreferences');
    globalThis.fixture.releasePlacement();
  });
  assert.equal(await button(page, 'Save placement').count(), 0);
  assert.equal(await page.getByLabel('Block title').inputValue(), 'Review supplies');
  await review.click();
  await button(page, 'Save placement').click();
  const recorded = await writes(page);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0][1].command.title, 'Review supplies');
});

test('a selected task beyond the loaded status pages stays checked until its scoped read confirms completion', async t => {
  const page = await open(t, 'live-tray');
  const preview = button(page, 'Preview day plan');
  const include = page.getByRole('checkbox', { name: 'Include Spare parts in plan', exact: true });
  await page.evaluate(() => globalThis.fixture.setTask('spares', 'Spare parts', 'inbox'));
  await include.check();
  await page.evaluate(() => {
    globalThis.fixture.holdChecks();
    globalThis.fixture.setTask('spares', 'Spare parts', 'ready');
  });
  await page.waitForFunction(() => globalThis.fixture.reads.some(([name, args]) =>
    name === 'tasks:get' && args.publicId === 'spares' && args.workspaceId === 'workspace'));
  assert.ok(await preview.isDisabled());
  assert.ok(await button(page, 'Remove Spare parts from plan').isEnabled());
  assert.ok(await button(page, 'Schedule Inspect pump').isDisabled());
  await page.evaluate(() => globalThis.fixture.releaseChecks());
  await include.waitFor();
  assert.ok(await include.isChecked());
  assert.ok(await preview.isEnabled());
  assert.ok(await button(page, 'Schedule Spare parts').isEnabled());
  await page.evaluate(() => globalThis.fixture.failCheck('spares'));
  await button(page, 'Reload calendar data').click();
  await page.waitForFunction(() => globalThis.fixture.reads.filter(([name]) => name === 'tasks:get').length === 2);
  assert.ok(await preview.isDisabled());
  assert.equal(await button(page, 'Schedule Spare parts').count(), 0);
  await page.evaluate(() => {
    globalThis.fixture.setTask('spares', 'Spare parts', 'done');
    globalThis.fixture.releaseChecks();
  });
  await page.getByLabel('Draft state').filter({ hasText: 'Clean' }).waitFor();
  assert.ok(await preview.isDisabled());
  assert.ok((await reads(page)).filter(([name]) => name === 'tasks:list').every(([, args]) => args.paginationOpts.cursor === null));
  assert.deepEqual(await writes(page), []);
});

test('off-page selections can be unchecked, removed by a remote deletion or withdrawn with workspace access', async t => {
  const page = await open(t, 'live-tray');
  const setStatus = status => page.evaluate(next => globalThis.fixture.setTask('spares', 'Spare parts', next), status);
  const include = page.getByRole('checkbox', { name: 'Include Spare parts in plan', exact: true });
  for (const outcome of ['uncheck', 'delete', 'denied']) {
    await setStatus('inbox');
    await include.check();
    await setStatus('ready');
    await page.waitForFunction(() => !globalThis.document.querySelector('[aria-label="Selections awaiting confirmation"]') &&
      globalThis.document.querySelector('[aria-label="Include Spare parts in plan"]')?.checked);
    if (outcome === 'uncheck') await include.press('Space');
    if (outcome === 'delete') await page.evaluate(() => globalThis.fixture.deleteTask('spares'));
    if (outcome === 'denied') {
      await page.evaluate(() => globalThis.fixture.failCheck('spares', 'WORKSPACE_UNAVAILABLE'));
      await tray(page).waitFor({ state: 'detached' });
      assert.equal(await page.evaluate(() => globalThis.fixture.workspaceUnavailable()), 1);
    } else {
      await include.waitFor({ state: 'detached' });
      await page.getByLabel('Draft state').filter({ hasText: 'Clean' }).waitFor();
    }
  }
  assert.deepEqual(await writes(page), []);
});

test('loaded tray pages receive task edits and keep eligible selections across status changes and read retries', async t => {
  const page = await open(t, 'live-tray');
  const include = title => page.getByRole('checkbox', { name: 'Include ' + title + ' in plan', exact: true });
  const setTask = (id, title, status) => page.evaluate(args => globalThis.fixture.setTask(...args), [id, title, status]);
  await include('Inspect pump').check();
  await button(page, 'Load more tasks').click();
  await include('Extra 24').check();
  assert.equal(await page.getByText('2 of 40 tasks selected').count(), 1);
  await setTask('extra-24', 'Last page task', 'ready');
  await include('Last page task').waitFor();
  assert.ok(await include('Last page task').isChecked());
  await setTask('pulse', 'New assignment', 'waiting');
  await include('New assignment').waitFor();
  await page.evaluate(() => globalThis.fixture.failTray());
  await page.getByText('Could not load tasks.', { exact: true }).waitFor();
  assert.ok(await button(page, 'Preview day plan').isDisabled());
  await button(page, 'Reload calendar data').click();
  await include('Last page task').waitFor();
  assert.ok(await include('Last page task').isChecked());
  await page.evaluate(() => globalThis.fixture.failTray('UNAUTHENTICATED'));
  await tray(page).waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => globalThis.fixture.expired()), 1);
  await page.evaluate(() => globalThis.fixture.signIn());
  await include('Last page task').waitFor();
  assert.ok(await include('Last page task').isChecked());
  await setTask('pump', 'Delegated inspection', 'waiting');
  await include('Delegated inspection').waitFor();
  assert.ok(await include('Delegated inspection').isChecked());
  await setTask('extra-24', 'Last page task', 'done');
  await include('Last page task').waitFor({ state: 'detached' });
  await setTask('pump', 'Delegated inspection', 'archived');
  await include('Delegated inspection').waitFor({ state: 'detached' });
  assert.ok(await button(page, 'Preview day plan').isDisabled());
  assert.deepEqual(await writes(page), []);
});

test('an elapsed locked task block schedules a new block after review and retries the same write', async t => {
  const page = await open(t, 'elapsed');
  await button(page, 'Edit block: Inspect pump').press('Enter');
  // The block of a finished task has no editor; its title opens the task.
  assert.equal(await button(page, 'Edit block: Closed task').count(), 0);
  assert.equal(await page.getByRole('link', { name: 'Closed task', exact: true }).getAttribute('href'), '#/tasks/closed-task');
  await button(page, 'Schedule again').press('Enter');
  const form = page.getByRole('form', { name: 'Schedule again' });
  const start = form.getByLabel('Start', { exact: true });
  await start.fill('2026-03-08T10:00');
  await button(page, 'Review placement').press('Enter');
  await page.getByRole('alert').filter({ hasText: 'future start' }).waitFor();
  await start.fill('2026-03-08T11:00');
  await button(page, 'Review placement').press('Enter');
  await form.getByText('Operations call', { exact: true }).waitFor();
  assert.equal(await button(page, 'Save placement').count(), 0);
  await start.fill('2026-03-08T12:00');
  await button(page, 'Review placement').press('Enter');
  await form.getByText('Available · Sunday, March 8, 12:00 pm CDT–1:00 pm CDT').waitFor();
  assert.deepEqual((await reads(page)).filter(([name]) => name === 'calendar:checkPlacement').at(-1)[1], {
    workspaceId: 'workspace', startAt: Date.parse('2026-03-08T17:00Z'), endAt: Date.parse('2026-03-08T18:00Z'),
  });
  assert.deepEqual(await writes(page), []);
  await button(page, 'Save placement').press('Enter');
  await page.getByText(/Could not confirm/).waitFor();
  await button(page, 'Retry change').press('Enter');
  await said(page, 'New time block scheduled.');
  const [first, retry] = await writes(page);
  assert.deepEqual(first, retry);
  const { command } = first[1];
  assert.ok(command.nextPublicId && command.nextPublicId !== 'block-1');
  assert.deepEqual(command, { kind: 'block.continue', publicId: 'block-1', expectedRevision: 4,
    nextPublicId: command.nextPublicId, startAt: Date.parse('2026-03-08T17:00Z'), timezone: 'America/Chicago' });
  const source = page.getByRole('group', { name: 'Inspect pump', exact: true }).filter({ hasText: '9:00 am CDT–10:00 am CDT' });
  await source.getByText(/Locked/).first().waitFor();
  assert.equal(await source.getAttribute('draggable'), 'false');
  assert.equal(await page.getByLabel('Drag to resize Office hour').count(), 1);
});

test('a move rejected at the elapsed boundary offers scheduling again and keeps historical correction controls', async t => {
  const page = await open(t, 'becomes-elapsed');
  await button(page, 'Edit block: Inspect pump').click();
  await page.getByLabel('Start', { exact: true }).fill('2026-03-08T12:00');
  await page.getByLabel('End', { exact: true }).fill('2026-03-08T13:00');
  await button(page, 'Review placement').click();
  await button(page, 'Save placement').click();
  await page.getByRole('alert').filter({ hasText: 'This task block has ended' }).waitFor();
  assert.equal(await button(page, 'Save placement').count(), 0);
  assert.equal(await page.getByLabel('Start', { exact: true }).count(), 0);
  assert.ok(await button(page, 'Remove block').isEnabled());
  assert.ok(await button(page, 'Schedule again').isEnabled());
});

test('reaching the end of a task block removes reviewed timing changes and drag handles', async t => {
  const page = await open(t, 'clock-boundary');
  const item = page.getByRole('group', { name: 'Inspect pump', exact: true });
  assert.equal(await item.getAttribute('draggable'), 'true');
  await button(page, 'Edit block: Inspect pump').click();
  await page.getByLabel('Start', { exact: true }).fill('2026-03-08T12:00');
  await page.getByLabel('End', { exact: true }).fill('2026-03-08T13:00');
  await button(page, 'Review placement').click();
  await button(page, 'Save placement').waitFor();
  await page.clock.fastForward(5 * 60_000);
  await button(page, 'Schedule again').waitFor();
  assert.equal(await button(page, 'Save placement').count(), 0);
  assert.equal(await button(page, 'Review placement').count(), 0);
  await button(page, 'Cancel').click();
  assert.equal(await item.getAttribute('draggable'), 'false');
  assert.equal(await page.getByLabel('Drag to resize Inspect pump').count(), 0);
  assert.deepEqual(await writes(page), []);
});

test('opens the local day and navigates a Monday-based week without viewport overflow', async t => {
  const page = await open(t, '', { width: 320, height: 720 });
  await page.getByText('Operations call', { exact: true }).waitFor();
  assert.match(await page.locator('.cald-item').filter({ hasText: 'Operations call' }).innerText(), /\bBusy\b/);
  assert.equal(await page.getByLabel('Calendar date').inputValue(), '2026-03-08');
  // A block opens its editor, which links to its task.
  await page.getByRole('group', { name: 'Inspect pump', exact: true }).click();
  const link = page.getByRole('link', { name: 'Open task', exact: true });
  assert.equal(await link.getAttribute('href'), '#/tasks/pump');
  await link.click();
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.opened), ['pump']);
  await button(page, 'Cancel').click();
  await button(page, 'Week').click();
  await day(page, 'Monday, March 2').waitFor();
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 320);
  await button(page, 'Next week').click();
  await day(page, 'Monday, March 9').waitFor();
  assert.ok((await reads(page)).some(([name, args]) => name === 'calendar:list' && args.view === 'week'
    && args.localDate === '2026-03-02' && args.timezone === 'America/Chicago'));
});

test('Calendar follows the workspace day into a new week and respects an explicitly selected date', async t => {
  const page = await open(t, 'midnight');
  const date = page.getByLabel('Calendar date');
  assert.equal(await date.inputValue(), '2026-03-08');
  await button(page, 'Week').click();
  await day(page, 'Monday, March 2').waitFor();
  await page.clock.fastForward(35_000);
  await day(page, 'Monday, March 9').waitFor();
  assert.equal(await date.inputValue(), '2026-03-09');
  const periodReads = async () => (await reads(page)).filter(([name]) =>
    name === 'calendar:list' || name === 'planning:getDayPlan');
  const afterMidnight = await periodReads();
  assert.ok(afterMidnight.some(([name, args]) => name === 'planning:getDayPlan' && args.localDate === '2026-03-09'));
  await page.clock.fastForward(120_000);
  assert.deepEqual(await periodReads(), afterMidnight);
  await button(page, 'Previous week').click();
  assert.equal(await date.inputValue(), '2026-03-02');
  await page.clock.fastForward(86_400_000);
  assert.equal(await date.inputValue(), '2026-03-02');
  await button(page, 'Today').click();
  assert.equal(await date.inputValue(), '2026-03-10');
  await page.clock.setSystemTime(new Date('2026-03-11T05:00:01Z'));
  await page.evaluate(() => globalThis.window.dispatchEvent(new Event('focus')));
  assert.equal(await date.inputValue(), '2026-03-11');
  assert.deepEqual(await writes(page), []);
});

test('an open time block stays on its reviewed day through midnight until dismissed', async t => {
  const page = await open(t, 'midnight');
  await button(page, 'New time block').click();
  const start = page.getByLabel('Start', { exact: true });
  const initial = await start.inputValue();
  await page.clock.fastForward(35_000);
  assert.equal(await page.getByLabel('Calendar date').inputValue(), '2026-03-08');
  assert.equal(await start.inputValue(), initial);
  await button(page, 'Cancel').click();
  assert.equal(await page.getByLabel('Calendar date').inputValue(), '2026-03-09');
  assert.deepEqual(await writes(page), []);
});

test('the task tray groups work by blocks overlapping the selected local day, including in week view', async t => {
  const page = await open(t, 'task-groups');
  const scheduled = page.getByRole('list', { name: 'Has a time on this day' });
  const unscheduled = page.getByRole('list', { name: 'Other open tasks' });
  const pump = 'Schedule Inspect pump';
  const report = 'Schedule Write report';
  await scheduled.getByRole('button', { name: pump }).waitFor();
  await unscheduled.getByRole('button', { name: report }).waitFor();
  await button(page, 'Week').click();
  await strip(page).getByRole('button', { name: /^Saturday, March 7/ }).click();
  await scheduled.getByRole('button', { name: report }).waitFor();
  await scheduled.getByRole('button', { name: pump }).waitFor();
  assert.equal(await unscheduled.count(), 0);
  await strip(page).getByRole('button', { name: /^Sunday, March 8/ }).click();
  await unscheduled.getByRole('button', { name: report }).waitFor();
  await scheduled.getByRole('checkbox', { name: 'Include Inspect pump in plan' }).check();
  assert.equal(await button(page, 'Preview day plan').isEnabled(), true);
  assert.equal((await reads(page)).filter(([name]) => name === 'tasks:list').length, 4);
  assert.deepEqual(await writes(page), []);
  await unscheduled.getByRole('button', { name: report }).press('Enter');
  const editor = page.getByRole('form', { name: 'New time block' });
  await editor.getByLabel('Start').fill('2026-03-08T13:00');
  await editor.getByLabel('End').fill('2026-03-08T14:00');
  await button(page, 'Review placement').press('Enter');
  await button(page, 'Save placement').press('Enter');
  await said(page, 'Time block saved.');
  const regrouped = scheduled.getByRole('button', { name: report });
  await regrouped.waitFor();
  await page.waitForFunction(() => globalThis.document.activeElement?.getAttribute('aria-label') === 'Schedule Write report');
  assert.equal((await writes(page)).length, 1);
});

test('tasks planned for the shown day lead the list, with their estimates', async t => {
  const page = await open(t, 'planned');
  const planned = page.getByRole('list', { name: 'Planned for this day' });
  await planned.getByRole('button', { name: 'Schedule Check valve' }).waitFor();
  assert.deepEqual(await page.locator('.cal-tray .kp-group').allTextContents(), ['Planned for this day', 'Other open tasks', 'Has a time on this day']);
  // The estimate reads "0:45", and is spoken as a length of time.
  assert.equal(await planned.locator('.cal-dur [aria-hidden]').textContent(), '0:45');
  assert.equal(await planned.locator('.cal-dur .kp-sr').textContent(), '45 minutes');
  // Choosing it offers the next quarter hour today, for the length of its estimate.
  await planned.getByRole('button', { name: 'Schedule Check valve' }).click();
  const form = page.getByRole('form', { name: 'New time block' });
  assert.equal(await form.getByLabel('Start', { exact: true }).inputValue(), '2026-03-11T10:45');
  assert.equal(await form.getByLabel('End', { exact: true }).inputValue(), '2026-03-11T11:30');
  await button(page, 'Cancel').click();
  // On another day the same task is one of the rest, and a new block starts at nine.
  await button(page, 'Next day').click();
  await page.getByRole('list', { name: 'Other open tasks' }).getByRole('button', { name: 'Schedule Check valve' }).click();
  assert.equal(await form.getByLabel('Start', { exact: true }).inputValue(), '2026-03-12T09:00');
});

test('keyboard move rejects a busy slot and retries an ambiguous write with the same operation and revision', async t => {
  const page = await open(t, 'retry');
  await button(page, 'Edit block: Inspect pump').press('Enter');
  const start = page.getByLabel('Start', { exact: true });
  const panel = page.getByRole('form', { name: 'Edit time block' });
  // The editor takes focus, so the keyboard carries on inside it.
  assert.equal(await page.getByRole('region', { name: 'Calendar editor' }).evaluate(element => element === globalThis.document.activeElement), true);
  await start.fill('2026-03-08T02:30');
  await panel.getByLabel('End', { exact: true }).fill('2026-03-08T03:30');
  await button(page, 'Review placement').press('Enter');
  await page.getByRole('alert').filter({ hasText: 'Local times can be skipped' }).waitFor();
  assert.deepEqual(await writes(page), []);
  await start.fill('2026-03-08T11:00');
  await panel.getByLabel('End', { exact: true }).fill('2026-03-08T12:00');
  await button(page, 'Review placement').press('Enter');
  await panel.getByText('Operations call', { exact: true }).waitFor();
  assert.deepEqual(await writes(page), []);
  await start.fill('2026-03-08T12:00');
  await panel.getByLabel('End', { exact: true }).fill('2026-03-08T13:00');
  await button(page, 'Review placement').press('Enter');
  await button(page, 'Save placement').press('Enter');
  await page.getByText(/Could not confirm/).waitFor();
  assert.equal(await page.getByLabel('Draft state').textContent(), 'Dirty');
  await button(page, 'Retry change').press('Enter');
  await said(page, 'Time block saved.');
  const [first, retry] = await writes(page);
  assert.deepEqual(retry, first);
  assert.deepEqual(first[1].command, { kind: 'block.move', publicId: 'block-1', expectedRevision: 4,
    startAt: Date.parse('2026-03-08T17:00:00Z'), timezone: 'America/Chicago' });
  assert.equal(await page.getByLabel('Draft state').textContent(), 'Clean');
  // Focus returns to the block's Edit button.
  await page.waitForFunction(() => globalThis.document.activeElement?.getAttribute('aria-label') === 'Edit block: Inspect pump');
});

test('a dropped task and a dragged resize are checked at once, and saved only when told to', async t => {
  const page = await open(t);
  const timeline = page.getByLabel('Timeline for Sunday, March 8');
  const task = tray(page).getByRole('button', { name: 'Schedule Write report' });
  // An hour is 52px tall: three hours down is 4:00 on this day, which has no 2 am.
  await task.dragTo(timeline, { targetPosition: { x: 110, y: 156 } });
  const form = page.getByRole('form', { name: 'New time block' });
  await form.getByText('Write report', { exact: true }).waitFor();
  assert.equal(await form.getByLabel('Start', { exact: true }).inputValue(), '2026-03-08T04:00');
  // The drop is checked without another press, and nothing is saved yet.
  await form.getByText('Available · Sunday, March 8, 4:00 am CDT–4:30 am CDT').waitFor();
  assert.deepEqual(await writes(page), []);
  // The grid outlines where the block would go.
  assert.equal(await page.locator('.cald-outline').count(), 1);
  await button(page, 'Save placement').click();
  await said(page, 'Time block saved.');
  assert.equal(await page.locator('.cald-outline').count(), 0);
  // 9.25 hours down is 10:15: the block that began at 9:00 now ends there.
  await page.getByLabel('Drag to resize Inspect pump').dragTo(timeline, { targetPosition: { x: 110, y: 481 } });
  const edit = page.getByRole('form', { name: 'Edit time block' });
  await edit.getByText('Available · Sunday, March 8, 9:00 am CDT–10:15 am CDT').waitFor();
  assert.equal((await writes(page)).length, 1);
  await button(page, 'Save placement').click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 2);
  const [create, resize] = await writes(page);
  assert.equal(create[1].command.taskPublicId, 'report');
  assert.deepEqual(resize[1].command, { kind: 'block.resize', publicId: 'block-1', expectedRevision: 4,
    startAt: Date.parse('2026-03-08T14:00:00Z'), endAt: Date.parse('2026-03-08T15:15:00Z'), timezone: 'America/Chicago' });
});

test('a block is dragged to another time, and a drop on a meeting is refused before anything is saved', async t => {
  const page = await open(t);
  const timeline = page.getByLabel('Timeline for Sunday, March 8');
  const block = page.getByRole('group', { name: 'Inspect pump', exact: true });
  // 11.5 hours down is 12:30: clear of the 11:00 meeting.
  await block.dragTo(timeline, { targetPosition: { x: 110, y: 598 } });
  const edit = page.getByRole('form', { name: 'Edit time block' });
  await edit.getByText('Available · Sunday, March 8, 12:30 pm CDT–1:30 pm CDT').waitFor();
  assert.deepEqual(await writes(page), []);
  await button(page, 'Cancel').click();
  // 10.25 hours down is 11:15, inside the meeting.
  await block.dragTo(timeline, { targetPosition: { x: 110, y: 533 } });
  await edit.getByText('Choose a time outside these reservations.').waitFor();
  await edit.getByText('Operations call', { exact: true }).waitFor();
  assert.equal(await button(page, 'Save placement').count(), 0);
  // The Start field takes over from there.
  await edit.getByLabel('Start', { exact: true }).fill('2026-03-08T12:30');
  await edit.getByLabel('End', { exact: true }).fill('2026-03-08T13:30');
  await button(page, 'Review placement').click();
  await button(page, 'Save placement').click();
  await said(page, 'Time block saved.');
  assert.deepEqual((await writes(page)).map(([, { command }]) => [command.kind, command.startAt]), [['block.move', Date.parse('2026-03-08T17:30:00Z')]]);
});

test('with an editor open, a click on the calendar gives the block that time', async t => {
  const page = await open(t, 'planned', desktop, { view: 'week' });
  await tray(page).getByRole('button', { name: 'Schedule Check valve' }).click();
  const form = page.getByRole('form', { name: 'New time block' });
  await form.getByText('Click a time on the calendar to use it.').waitFor();
  // Thursday's column, 14 hours down: 2:00 in the afternoon. The task's 45 minutes go with it.
  const thursday = page.getByLabel('Timeline for Thursday, March 12');
  await thursday.click({ position: { x: 40, y: 14 * 52 + 3 } });
  assert.equal(await form.getByLabel('Start', { exact: true }).inputValue(), '2026-03-12T14:00');
  assert.equal(await form.getByLabel('End', { exact: true }).inputValue(), '2026-03-12T14:45');
  await form.getByText('Available · Thursday, March 12, 2:00 pm CDT–2:45 pm CDT').waitFor();
  assert.equal(await thursday.locator('.cald-outline').count(), 1);
  await shot(page, 'calendar-desktop-placing.png');
  // A click on a meeting is not a time.
  await page.getByLabel('Timeline for Wednesday, March 11').getByText('Operations call').click();
  assert.equal(await form.getByLabel('Start', { exact: true }).inputValue(), '2026-03-12T14:00');
  await button(page, 'Save placement').click();
  await said(page, 'Time block saved.');
  const [[, { command }]] = await writes(page);
  assert.deepEqual({ ...command, publicId: '' }, { kind: 'block.create', publicId: '', startAt: Date.parse('2026-03-12T19:00:00Z'),
    endAt: Date.parse('2026-03-12T19:45:00Z'), timezone: 'America/Chicago', taskPublicId: 'valve' });
  // Without an editor a click on the grid does nothing.
  await thursday.click({ position: { x: 40, y: 10 * 52 } });
  assert.equal(await page.getByRole('form').count(), 0);
});

test('a block spanning the spring clock change shows both local dates in review and on the calendar', async t => {
  const page = await open(t);
  await button(page, 'Edit block: Inspect pump').click();
  const form = page.getByRole('form', { name: 'Edit time block' });
  await form.getByLabel('Start', { exact: true }).fill('2026-03-07T23:30');
  await form.getByLabel('End', { exact: true }).fill('2026-03-08T03:30');
  await button(page, 'Review placement').click();
  const interval = 'Saturday, March 7, 11:30 pm CST–Sunday, March 8, 3:30 am CDT';
  await form.getByText('Available · ' + interval, { exact: true }).waitFor();
  assert.deepEqual(await writes(page), []);
  await button(page, 'Save placement').click();
  await page.getByRole('group', { name: 'Inspect pump', exact: true }).filter({ hasText: interval }).waitFor();
});

test('checking another date reports incomplete Outlook availability alongside known conflicts and clear slots', async t => {
  const page = await open(t, 'placement-freshness');
  await button(page, 'Edit block: Inspect pump').click();
  const form = page.getByRole('form', { name: 'Edit time block' });
  const warning = form.getByText('Outlook availability may be out of date for this placement.', { exact: true });
  await form.getByLabel('Start', { exact: true }).fill('2026-03-10T00:00');
  await form.getByLabel('End', { exact: true }).fill('2026-03-10T01:00');
  await button(page, 'Review placement').click();
  await form.getByText('Operations call', { exact: true }).waitFor();
  await warning.waitFor();
  await form.getByText(/Monday, March 9, 11:30 pm CDT–Tuesday, March 10, 12:30 am CDT/).waitFor();
  assert.equal(await button(page, 'Save placement').count(), 0);
  await form.getByLabel('Start', { exact: true }).fill('2026-03-10T01:00');
  await form.getByLabel('End', { exact: true }).fill('2026-03-10T02:00');
  await warning.waitFor({ state: 'detached' });
  await button(page, 'Review placement').click();
  await warning.waitFor();
  await form.getByText(/^No known conflicts · Tuesday, March 10/).waitFor();
  assert.ok(await button(page, 'Save placement').isEnabled());
  await form.getByLabel('Start', { exact: true }).fill('2026-03-11T01:00');
  await form.getByLabel('End', { exact: true }).fill('2026-03-11T02:00');
  await button(page, 'Review placement').click();
  await form.getByText(/^Available · Wednesday, March 11/).waitFor();
  assert.equal(await warning.count(), 0);
  assert.deepEqual(await writes(page), []);
});

test('an open placement reflects live Outlook freshness only for an overlapping calendar range', async t => {
  const page = await open(t);
  await button(page, 'Edit block: Inspect pump').click();
  const form = page.getByRole('form', { name: 'Edit time block' });
  const start = form.getByLabel('Start', { exact: true });
  const end = form.getByLabel('End', { exact: true });
  const warning = form.getByText('Outlook availability may be out of date for this placement.', { exact: true });
  const rangeWarning = page.getByText('Outlook availability may be out of date. Check sync details in Settings.', { exact: true });
  await start.fill('2026-03-08T12:00');
  await end.fill('2026-03-08T13:00');
  await button(page, 'Review placement').click();
  await form.getByText(/^Available · Sunday, March 8/).waitFor();
  await page.evaluate(() => globalThis.fixture.setRangeStale(true));
  await rangeWarning.waitFor();
  await warning.waitFor();
  await form.getByText(/^No known conflicts · Sunday, March 8/).waitFor();
  assert.equal(await button(page, 'Save placement').isEnabled(), true);
  assert.equal(await start.inputValue(), '2026-03-08T12:00');
  assert.equal(await end.inputValue(), '2026-03-08T13:00');

  // The next local midnight is exactly the loaded week's exclusive end.
  await start.fill('2026-03-09T00:00');
  await end.fill('2026-03-09T01:00');
  await button(page, 'Review placement').click();
  await form.getByText(/^Available · Monday, March 9/).waitFor();
  assert.equal(await warning.count(), 0);

  await page.evaluate(() => { globalThis.fixture.setRangeStale(false); globalThis.fixture.holdPlacement(); });
  await start.fill('2026-03-08T23:30');
  await end.fill('2026-03-09T00:30');
  await button(page, 'Review placement').click();
  await page.waitForFunction(() => globalThis.fixture.reads.filter(([name]) => name === 'calendar:checkPlacement').length === 3);
  await page.evaluate(() => globalThis.fixture.setRangeStale(true));
  await rangeWarning.waitFor();
  await page.evaluate(() => globalThis.fixture.releasePlacement());
  await warning.waitFor();
  await form.getByText(/^No known conflicts · Sunday, March 8/).waitFor();
  assert.equal(await button(page, 'Save placement').isEnabled(), true);
  assert.deepEqual(await writes(page), []);
});

test('saves scheduling preferences with the read revision and reloads the calendar in the saved zone', async t => {
  const page = await open(t);
  await button(page, 'Scheduling preferences').click();
  // The preferences open as a dialog in the middle of the window.
  const dialog = page.getByRole('dialog', { name: 'Scheduling preferences' });
  const box = await dialog.boundingBox();
  assert.equal(box.width, 640);
  assert.equal(Math.round(box.x), 400);
  await dialog.getByLabel('Time zone').fill('America/New_York');
  await dialog.getByLabel('Buffer (minutes)').fill('15');
  await dialog.getByLabel('Lock manually moved blocks').uncheck();
  await button(page, 'Add break').click();
  const breakRow = dialog.getByRole('group', { name: 'Break 1', exact: true });
  await breakRow.getByLabel('Day').selectOption('6');
  await breakRow.getByLabel('Start').fill('23:30');
  await breakRow.getByLabel('End').fill('24:00');
  assert.equal(await page.getByLabel('Draft state').textContent(), 'Dirty');
  await shot(page, 'calendar-desktop-preferences.png');
  await button(page, 'Save preferences').click();
  await said(page, 'Scheduling preferences saved.');
  assert.equal(await page.getByRole('dialog').count(), 0);
  const [[name, args]] = await writes(page);
  assert.equal(name, 'planning:updatePreferences');
  assert.equal(args.expectedRevision, 3);
  assert.deepEqual(args.preferences, { timezone: 'America/New_York', workHours: [{ weekday: 6, startMinute: 540, endMinute: 1020 }],
    breaks: [{ weekday: 6, startMinute: 1410, endMinute: 1440 }], bufferMinutes: 15, discretionaryMinutes: 60, lockManuallyMovedBlocks: false });
  await page.waitForFunction(() => globalThis.fixture.reads.some(([name, args]) => name === 'calendar:list' && args.timezone === 'America/New_York'));
  // Escape closes the dialog without saving, and what was typed is discarded.
  await button(page, 'Scheduling preferences').click();
  await dialog.getByLabel('Buffer (minutes)').fill('45');
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('dialog').count(), 0);
  await page.getByLabel('Draft state').filter({ hasText: 'Clean' }).waitFor();
  assert.equal((await writes(page)).length, 1);
});

test('a rejected or unconfirmed preference change is explained inside the dialog', async t => {
  const page = await open(t);
  await button(page, 'Scheduling preferences').click();
  const dialog = page.getByRole('dialog', { name: 'Scheduling preferences' });
  // A work window that ends before it starts is refused before anything is sent.
  const window = dialog.getByRole('group', { name: 'Work window 1', exact: true });
  await window.getByLabel('End').fill('08:00');
  await button(page, 'Save preferences').click();
  await dialog.getByRole('alert').filter({ hasText: 'Work hours need an end after their start.' }).waitFor();
  assert.deepEqual(await writes(page), []);
  await window.getByLabel('End').fill('17:00');
  await dialog.getByLabel('Time zone').fill('Mars/Olympus');
  await button(page, 'Save preferences').click();
  await dialog.getByRole('alert').filter({ hasText: 'Enter an IANA time zone' }).waitFor();
  assert.deepEqual(await writes(page), []);
});

test('reviews proposed and unscheduled work, then requires a fresh preview after a context conflict', async t => {
  const page = await open(t, 'stale');
  await page.getByRole('checkbox', { name: 'Include Inspect pump in plan' }).check();
  await page.getByRole('checkbox', { name: 'Include Write report in plan' }).check();
  await button(page, 'Preview day plan').click();
  const review = page.getByRole('region', { name: 'Review day plan' });
  await review.getByText(/Add.*Inspect pump/).waitFor();
  assert.equal(await review.getByText(/Outlook availability may be out of date/).count(), 1);
  await review.getByText(/Write report.*capacity.*30 min/).waitFor();
  await shot(page, 'calendar-desktop-plan.png');
  await page.evaluate(() => globalThis.fixture.setTask('pump', 'Check pump pressure', 'ready'));
  await review.getByText(/Add.*Inspect pump/).waitFor();
  assert.deepEqual((await writes(page)).map(([name]) => name), ['planning:preview']);
  await button(page, 'Apply plan').press('Enter');
  await page.getByText(/Calendar or task context changed/).waitFor();
  assert.equal(await button(page, 'Apply plan').count(), 0);
  // The list of tasks is back, with the selection kept and the renamed task.
  await page.getByRole('checkbox', { name: 'Include Check pump pressure in plan' }).waitFor();
  await button(page, 'Preview day plan').click();
  await review.getByText(/Add.*Check pump pressure/).waitFor();
  await button(page, 'Apply plan').click();
  await said(page, 'Day plan applied.');
  const [first, stale, second, applied] = await writes(page);
  assert.equal(first[1].expectedDayPlanRevision, null);
  assert.equal(second[1].expectedDayPlanRevision, 8);
  assert.notEqual(second[1].operationId, first[1].operationId);
  assert.equal(stale[1].publicId, 'preview-1');
  assert.equal(applied[1].publicId, 'preview-2');
  assert.equal(applied[1].expectedRevision, 1);
});

test('review uses server task titles, fences later edits and accepts a newly generated preview', async t => {
  const page = await open(t, 'reviewed-tasks');
  await page.getByRole('checkbox', { name: 'Include Inspect pump in plan' }).check();
  await page.getByRole('checkbox', { name: 'Include Write report in plan' }).check();
  await button(page, 'Preview day plan').click();
  const review = page.getByRole('region', { name: 'Review day plan' });
  const proposal = review.getByRole('listitem').filter({ hasText: /Add/ });
  assert.match(await proposal.innerText(), /Measure pump pressure/);
  const apply = button(page, 'Apply plan');
  assert.ok(await apply.isEnabled(), 'a lagging tray revision precedes the reviewed version');
  await page.evaluate(() => globalThis.fixture.setTask('unrelated', 'Inspect valve', 'ready'));
  assert.ok(await apply.isEnabled(), 'a change outside the preview leaves it applicable');
  assert.equal(await review.getByRole('status').count(), 0);
  await page.evaluate(() => {
    globalThis.fixture.setTask('pump', 'Inspect inlet', 'ready');
    globalThis.fixture.setTask('report', 'Write report', 'done');
  });
  const stale = review.getByRole('status');
  await stale.waitFor();
  assert.match(await stale.innerText(), /Measure pump pressure/);
  assert.match(await stale.innerText(), /Write report/);
  assert.match(await proposal.innerText(), /Measure pump pressure/);
  assert.ok(await apply.isDisabled());
  assert.deepEqual((await writes(page)).map(([name]) => name), ['planning:preview']);
  await button(page, 'Discard preview').click();
  // The finished task has left the list and the selection.
  assert.equal(await page.getByRole('checkbox', { name: 'Include Write report in plan' }).count(), 0);
  await button(page, 'Preview day plan').click();
  assert.match(await proposal.innerText(), /Inspect inlet/);
  assert.equal(await stale.count(), 0);
  await apply.click();
  await said(page, 'Day plan applied.');
  assert.equal((await writes(page)).at(-1)[1].publicId, 'preview-2');
});

test('a newer reviewed task leaves an ambiguous Apply retry bound to the submitted operation', async t => {
  const page = await open(t, 'reviewed-retry');
  await page.getByRole('checkbox', { name: 'Include Inspect pump in plan' }).check();
  await button(page, 'Preview day plan').click();
  await button(page, 'Apply plan').click();
  await page.evaluate(() => globalThis.fixture.setTask('pump', 'Inspect inlet', 'ready'));
  const review = page.getByRole('region', { name: 'Review day plan' });
  assert.match(await review.getByRole('status').filter({ hasText: 'Inspect pump' }).innerText(), /changed/i);
  assert.ok(await button(page, 'Apply plan').isDisabled());
  const retry = button(page, 'Retry change');
  await page.evaluate(() => globalThis.fixture.disconnect());
  assert.ok(await retry.isDisabled());
  await page.evaluate(() => {
    globalThis.fixture.reconnect();
    for (const name of ['calendar:list', 'tasks:list', 'planning:getPreferences', 'planning:getDayPlan']) globalThis.fixture.confirm(name);
  });
  await retry.click();
  await said(page, 'Day plan applied.');
  const [, first, second] = await writes(page);
  assert.equal(first[0], 'planning:apply');
  assert.deepEqual(first, second);
});

test('a retry that is dismissed closes what was open and says the change may have been saved', async t => {
  const page = await open(t, 'retry');
  await button(page, 'Edit block: Inspect pump').click();
  await button(page, 'Lock block').click();
  await page.getByText(/Could not confirm/).waitFor();
  await button(page, 'Dismiss retry').click();
  await page.getByText('The change may already have been saved.').waitFor();
  await button(page, 'Stop retrying').click();
  await page.getByRole('alert').filter({ hasText: 'Retry dismissed. Refresh the calendar to check whether the change was saved.' }).waitFor();
  assert.equal(await page.getByRole('form').count(), 0);
  assert.equal(await button(page, 'Retry change').count(), 0);
  await page.getByLabel('Draft state').filter({ hasText: 'Clean' }).waitFor();
  assert.equal((await writes(page)).length, 1);
});

test('Calendar shows which task review flag will clear when its scheduled time already fits', async t => {
  const page = await open(t, 'confirmed');
  await page.getByRole('checkbox', { name: 'Include Inspect pump in plan' }).check();
  await button(page, 'Preview day plan').click();
  const review = page.getByRole('region', { name: 'Review day plan' });
  await review.getByRole('list', { name: 'Tasks keeping their scheduled time' }).getByText('Inspect pump', { exact: true }).waitFor();
  await review.getByText('Applying the plan clears the review flag for each task listed here.').waitFor();
  assert.deepEqual((await writes(page)).map(([name]) => name), ['planning:preview']);
});

test('a late rejected mutation from a prior workspace cannot expire or dirty the current one', async t => {
  const page = await open(t, 'workspace');
  await button(page, 'Edit block: Inspect pump').click();
  await page.getByLabel('Start', { exact: true }).fill('2026-03-08T12:00');
  await page.getByLabel('End', { exact: true }).fill('2026-03-08T13:00');
  await button(page, 'Review placement').click();
  await button(page, 'Save placement').click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 1);
  await page.evaluate(() => globalThis.fixture.switchWorkspace());
  await page.getByText('Nothing scheduled.', { exact: true }).waitFor();
  await page.evaluate(() => globalThis.fixture.rejectOldWrite());
  assert.equal(await page.evaluate(() => globalThis.fixture.expired()), 0);
  assert.equal(await page.getByLabel('Draft state').textContent(), 'Clean');
  assert.equal(await button(page, 'Retry change').count(), 0);
});

test('keyboard scheduling can choose the second occurrence when clocks turn back', async t => {
  const page = await open(t, 'fold');
  await button(page, 'New time block').click();
  const form = page.getByRole('form', { name: 'New time block' });
  await form.getByLabel('Block title').fill('Second Sunday round');
  await form.getByLabel('Start', { exact: true }).fill('2026-11-01T01:15');
  await form.getByLabel('End', { exact: true }).fill('2026-11-01T01:45');
  await form.getByLabel('Start occurrence').selectOption({ label: 'Second · 1:15 am CST' });
  await form.getByLabel('End occurrence').selectOption({ label: 'Second · 1:45 am CST' });
  await button(page, 'Review placement').press('Enter');
  await button(page, 'Save placement').press('Enter');
  await said(page, 'Time block saved.');
  const [[, { command }]] = await writes(page);
  assert.equal(command.title, 'Second Sunday round');
  assert.equal(command.startAt, Date.parse('2026-11-01T07:15:00Z'));
  assert.equal(command.endAt, Date.parse('2026-11-01T07:45:00Z'));
  // On the grid the block sits in the second 1 am hour, two elapsed hours after midnight.
  const top = locator => locator.evaluate(element => Math.round(element.getBoundingClientRect().top));
  const sunday = day(page, 'Sunday, November 1');
  assert.equal(await top(sunday.getByRole('group', { name: 'Second Sunday round', exact: true })), await top(sunday.locator('.cald-hour').nth(2)) + 13 + 1);
});

test('a locked block cannot be repositioned and removal requires confirmation', async t => {
  const page = await open(t);
  const block = page.getByRole('group', { name: 'Inspect pump', exact: true });
  await button(page, 'Edit block: Inspect pump').click();
  await button(page, 'Lock block').press('Enter');
  await block.filter({ hasText: 'Locked' }).waitFor();
  assert.equal(await block.getAttribute('draggable'), 'false');
  assert.equal(await page.getByLabel('Drag to resize Inspect pump').count(), 0);
  await button(page, 'Edit block: Inspect pump').press('Enter');
  await page.getByText('This block is locked. Unlock it to edit the title or time.').waitFor();
  assert.equal(await page.getByLabel('Start', { exact: true }).isDisabled(), true);
  await button(page, 'Unlock block').press('Enter');
  await button(page, 'Edit block: Inspect pump').press('Enter');
  await page.getByLabel('Block title').fill('Weekly inspection');
  await button(page, 'Save title').press('Enter');
  await button(page, 'Edit block: Weekly inspection').press('Enter');
  await button(page, 'Remove block').press('Enter');
  assert.equal((await writes(page)).length, 3);
  await page.getByText('Remove this time block from the calendar?').waitFor();
  // Keeping it takes the question back.
  await button(page, 'Keep block').click();
  await button(page, 'Remove block').click();
  await button(page, 'Confirm removal').press('Enter');
  await said(page, 'Time block removed.');
  assert.equal(await page.getByRole('group', { name: 'Weekly inspection', exact: true }).count(), 0);
  assert.deepEqual((await writes(page)).map(([, { command }]) => [command.kind, command.expectedRevision]),
    [['block.lock', 4], ['block.unlock', 5], ['block.update', 6], ['block.remove', 7]]);
});

test('a week across the window: the strip heads seven day columns beside the list of tasks', async t => {
  const page = await open(t, 'busy-day', desktop, { view: 'week' });
  const wednesday = day(page, 'Wednesday, March 11');
  await wednesday.getByText('Operations call').waitFor();
  assert.equal(await button(page, 'Week').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('.kp-title p').textContent(), 'March 2026 · America/Chicago');
  // The window is the frame: nothing scrolls but the grid and the side column.
  const frame = () => page.evaluate(() => [globalThis.document.documentElement.scrollHeight, globalThis.document.documentElement.scrollWidth,
    globalThis.document.querySelector('.planner-main').scrollHeight - globalThis.document.querySelector('.planner-main').clientHeight]);
  assert.deepEqual(await frame(), [900, 1440, 0]);
  const columns = await page.locator('.cald-day').evaluateAll(days => days.map(day => day.getBoundingClientRect()).map(box => [Math.round(box.x), Math.round(box.width)]));
  assert.equal(columns.length, 7);
  assert.ok(columns.every(([, width]) => Math.abs(width - columns[0][1]) <= 1 && width >= 124), `columns ${JSON.stringify(columns)}`);
  // Each day of the strip sits over its column.
  const heads = await strip(page).getByRole('button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect()).map(box => Math.round(box.x + box.width / 2)));
  heads.forEach((centre, index) => assert.ok(Math.abs(centre - (columns[index][0] + columns[index][1] / 2)) <= 3, `day ${index} at ${centre}`));
  assert.equal(await strip(page).getByRole('button', { pressed: true }).getAttribute('aria-label'), 'Wednesday, March 11, today, has meetings or time blocks');
  assert.deepEqual(await strip(page).locator('[data-marked] .kp-day-number').allTextContents(), ['11', '12']);
  assert.equal(await wednesday.getAttribute('data-selected'), 'true');
  // The side column is 340px, at the right edge of the page.
  const side = await page.locator('.cal-side').boundingBox();
  assert.equal(Math.round(side.width), 340);
  assert.equal(Math.round(side.x + side.width), 1440 - 8 - 24);
  // The now line crosses today's column only.
  await wednesday.getByRole('img', { name: 'Now, 10:40 am' }).waitFor();
  assert.equal(await page.getByRole('img', { name: /^Now,/ }).count(), 1);
  // Hours are 52px apart, and the grid opens on the working morning.
  const marks = await wednesday.locator('.cald-hour').evaluateAll(lines => lines.map(line => line.getBoundingClientRect().top));
  assert.equal(marks[10] - marks[9], 52);
  assert.equal(await page.locator('.cald').evaluate(element => element.scrollTop), 7 * 52);
  await shot(page, 'calendar-desktop-week.png');

  // Another day of the strip becomes the day the list plans for.
  await strip(page).getByRole('button', { name: /^Thursday, March 12/ }).click();
  await tray(page).getByText('Thursday, March 12').waitFor();
  assert.equal(await day(page, 'Thursday, March 12').getAttribute('data-selected'), 'true');
  assert.ok((await reads(page)).some(([name, args]) => name === 'planning:getDayPlan' && args.localDate === '2026-03-12'));
  assert.equal((await reads(page)).filter(([name]) => name === 'calendar:list').length, 1, 'one read covers the week');

  // On an ultrawide window the same seven days take the room.
  const wide = await open(t, 'busy-day', { width: 3440, height: 1380 }, { view: 'week' });
  await day(wide, 'Wednesday, March 11').getByText('Operations call').waitFor();
  assert.deepEqual(await wide.evaluate(() => [globalThis.document.documentElement.scrollHeight, globalThis.document.documentElement.scrollWidth]), [1380, 3440]);
  const wideColumn = await wide.locator('.cald-day').first().boundingBox();
  assert.ok(wideColumn.width > 400, `a day is ${wideColumn.width}px wide`);
  const edge = await wide.locator('.cal-side').boundingBox();
  assert.equal(Math.round(edge.x + edge.width), 3440 - 8 - 24);
  await shot(wide, 'calendar-desktop-week-ultrawide.png');
});

test('a day on its own: an overbooked hour shows every item, and all-day entries sit above the grid', async t => {
  const page = await open(t, 'busy-day');
  const wednesday = day(page, 'Wednesday, March 11');
  await wednesday.getByText('Operations call').waitFor();
  // A day alone keeps a readable width in the middle of the window.
  const column = await page.locator('.kp-cald').boundingBox();
  assert.equal(column.width, 1180);
  assert.equal(Math.round(column.x), Math.round((1440 - 1180) / 2));
  // Three things overlap between 9:30 and 10:00: each gets a third of the width, side by side.
  const boxes = await wednesday.locator('.cald-item').evaluateAll(items => items.map(item => {
    const box = item.getBoundingClientRect();
    return [item.querySelector('b, a').textContent, item.dataset.kind, Math.round(box.x), Math.round(box.width)];
  }));
  assert.deepEqual(boxes.map(([title, kind]) => [title, kind]), [
    ['Inspect pump', 'block'], ['Operations call', 'event'], ['Hold for supplier', 'block'], ['Busy', 'busy']]);
  const [pump, call, hold, busy] = boxes;
  assert.ok(pump[2] < call[2] && call[2] < hold[2], 'side by side in time order');
  assert.ok(Math.abs(pump[3] - call[3]) <= 1 && Math.abs(call[3] - hold[3]) <= 1);
  assert.ok(busy[3] > pump[3] * 2.9, 'an item alone takes the full width');
  // Blocks, meetings and a private meeting are told apart, and say what they are.
  const text = title => wednesday.locator('.cald-item', { hasText: title }).locator('small').innerText();
  assert.equal(await text('Inspect pump'), '9:00 – 10:30 · Time block');
  assert.equal(await text('Operations call'), '9:15 – 10:15 · Outlook · Busy');
  assert.equal(await wednesday.locator('.cald-item[data-kind="busy"] small').innerText(), '1:00 – 2:00 · Outlook · Private meeting');
  // A short block keeps its one line; its time is still read out.
  assert.equal(await wednesday.locator('.cald-item', { hasText: 'Hold for supplier' }).locator('small').count(), 0);
  assert.equal(await wednesday.locator('.cald-item', { hasText: 'Hold for supplier' }).locator('.kp-sr').textContent(), '9:30 am CDT–10:00 am CDT, Reserved · Planned');
  // All-day entries stay in view above the hours; one that leaves the day free is drawn quietly.
  const allDay = page.getByRole('list', { name: 'All day, Wednesday, March 11' });
  assert.deepEqual(await allDay.getByRole('listitem').evaluateAll(items => items.map(item => [item.firstChild.textContent, item.dataset.quiet ?? null])),
    [['Company offsite', null], ['Payday', 'true']]);
  assert.equal(await allDay.getByRole('listitem').first().locator('.kp-sr').textContent(), ', all day, Outlook, Out of office');
  await page.locator('.cald').evaluate(element => { element.scrollTop = 900; });
  assert.ok((await allDay.boundingBox()).y < 300, 'the strip and the all-day row stay put while the hours scroll');
  await page.locator('.cald').evaluate(element => { element.scrollTop = 7 * 52; });
  await shot(page, 'calendar-desktop-day.png');
  // An empty day says so.
  await button(page, 'Previous day').click();
  await day(page, 'Tuesday, March 10').waitFor();
  assert.equal(await page.locator('.cald-item').count(), 0);
  await page.getByText('Nothing scheduled.', { exact: true }).waitFor();
  await shot(page, 'calendar-desktop-day-empty.png');
});

test('a week with too many records to read at once is shown a day at a time', async t => {
  const page = await open(t, 'week-limit', desktop, { view: 'week' });
  await page.getByRole('status').filter({ hasText: 'This week holds too many records to show at once, so the calendar shows one day at a time.' }).waitFor();
  await day(page, 'Sunday, March 8').getByText('Operations call').waitFor();
  assert.equal(await page.locator('.cald-day').count(), 1);
  assert.equal(await button(page, 'Week').isDisabled(), true);
  assert.equal(await button(page, 'Day').getAttribute('aria-pressed'), 'true');
  assert.deepEqual((await reads(page)).filter(([name]) => name === 'calendar:list').map(([, args]) => [args.localDate, args.view]),
    [['2026-03-02', 'week'], ['2026-03-08', 'day']]);
  // Editing works as on any day.
  await button(page, 'Edit block: Inspect pump').click();
  await button(page, 'Lock block').click();
  assert.equal((await writes(page)).at(-1)[1].command.kind, 'block.lock');
});

test('the Calendar keeps its look in the light theme', async t => {
  const page = await open(t, 'busy-day', desktop, { view: 'week', theme: 'light' });
  await day(page, 'Wednesday, March 11').getByText('Operations call').waitFor();
  await shot(page, 'calendar-desktop-week-light.png');
  await button(page, 'Edit block: Inspect pump').click();
  await page.getByRole('form', { name: 'Edit time block' }).waitFor();
  await shot(page, 'calendar-desktop-edit-light.png');
});

test('a window between a phone and a wide desktop keeps the Calendar inside it', async t => {
  const page = await open(t, 'busy-day', { width: 900, height: 700 }, { view: 'week' });
  await day(page, 'Wednesday, March 11').getByText('Operations call').waitFor();
  // The header's controls wrap under the title, and the document still has nowhere to scroll.
  assert.deepEqual(await page.evaluate(() => [globalThis.document.documentElement.scrollHeight, globalThis.document.documentElement.scrollWidth]), [700, 900]);
  const side = await page.locator('.cal-side').boundingBox();
  assert.equal(Math.round(side.width), 340);
  assert.ok(side.x + side.width <= 900);
  // Seven days do not fit beside the list, so the grid scrolls sideways under the strip, with the chosen day in view.
  const grid = page.locator('.cald');
  assert.ok(await grid.evaluate(element => element.scrollWidth > element.clientWidth));
  const [box, chosen] = [await grid.boundingBox(), await day(page, 'Wednesday, March 11').boundingBox()];
  assert.ok(chosen.x >= box.x && chosen.x + chosen.width <= box.x + box.width + 1, 'the chosen day is in view');
  const controls = await page.getByRole('button', { name: 'New time block', exact: true }).boundingBox();
  assert.ok(controls.x >= 0 && controls.x + controls.width <= 900);
  await shot(page, 'calendar-desktop-week-narrow.png');
  await button(page, 'Day').click();
  assert.equal(await grid.evaluate(element => element.scrollWidth > element.clientWidth), false);
  await shot(page, 'calendar-desktop-day-narrow.png');
});
