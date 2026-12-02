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
      writeFile(join(scratch, 'index.html'), '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Calendar fixture</title></head><body><div id="app"></div><script type="module" src="./main.js"></script></body></html>'),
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
            const startAt = localDate === '2026-03-08' && timezone === 'America/Chicago' ? at('2026-03-08T06:00:00Z')
              : localDate === '2026-11-01' && timezone === 'America/Chicago' ? at('2026-11-01T05:00:00Z') : at(localDate + 'T00:00:00Z');
            const endAt = localDate === '2026-03-08' && timezone === 'America/Chicago' && view === 'day'
              ? at('2026-03-09T05:00:00Z') : localDate === '2026-11-01' && timezone === 'America/Chicago' && view === 'day'
                ? at('2026-11-02T06:00:00Z') : startAt + (view === 'day' ? 1 : 7) * 86400000;
            return { localDate, timezone, startAt, endAt, outlookMayBeStale: rangeStale,
              blocks: args.workspaceId === 'workspace' ? blocks.filter(item => item.startAt < endAt && startAt < item.endAt) : [],
              events: args.workspaceId === 'workspace' && meeting.startAt < endAt && startAt < meeting.endAt ? [meeting] : [] };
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
        function publish(name) {
          for (const sub of subscriptions) if (sub.name === name) sub.callback(read(name, sub.args));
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
              if ((name !== 'tasks:get' || !holdTaskChecks) && (name !== 'planning:getDayPlan' || !holdDayPlan)) callback(read(name, args));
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
                  localDate: command.startAt > at('2026-11-01T00:00:00Z') ? '2026-11-01' : '2026-03-08',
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
            for (const sub of subscriptions) if (sub.name === 'tasks:list' && sub.args.filter.status === status) sub.callback(read(sub.name, sub.args));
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
      <main class="planner-shell">
        <output aria-label="Draft state">{dirty ? 'Dirty' : 'Clean'}</output>
        {#if signedIn}
          <CalendarView {client} {workspaceId} {connected} {connectionCount} disabled={!connected} onDirtyChange={value => dirty = value}
            onOpenTask={(event, id) => { event.preventDefault(); opened.push(id); }} onUnauthenticated={expireSession}
            onWorkspaceUnavailable={() => { workspaceUnavailable++; signedIn = false; }} />
        {/if}
      </main>`),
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

async function open(t, mode = '', viewport = { width: 1100, height: 900 }) {
  const context = await browser.newContext({ viewport, timezoneId: 'America/Los_Angeles' });
  t.after(() => context.close());
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname === root ? `${root}index.html` : url.pathname;
    const body = assets.get(path);
    if (url.origin !== origin || body === undefined) return route.abort();
    await route.fulfill({ body, contentType: path.endsWith('.css') ? 'text/css' : path.endsWith('.js') ? 'text/javascript' : 'text/html' });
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
      : mode === 'elapsed' ? '2026-03-08T15:00:00Z' : '2026-03-08T07:00:00Z'));
  }
  await page.goto(`${origin}${root}?mode=${mode}`);
  return page;
}

const writes = page => page.evaluate(() => globalThis.fixture.writes);
const reads = page => page.evaluate(() => globalThis.fixture.reads);
const button = (page, name) => page.getByRole('button', { name, exact: true });

test('hour labels drop minutes on the hour and name the zone only for a repeated hour', async t => {
  const hours = page => page.locator('.calendar-hour span').allTextContents();
  // March 8, 2026 springs forward in Chicago: 2 AM does not exist.
  const spring = await open(t);
  await spring.locator('.calendar-hour span').first().waitFor();
  assert.deepEqual((await hours(spring)).slice(0, 4), ['12 AM', '1 AM', '3 AM', '4 AM']);
  // November 1 falls back: 1 AM happens twice, so both show their zone.
  const fold = await open(t, 'fold');
  await fold.locator('.calendar-hour span').first().waitFor();
  assert.deepEqual((await hours(fold)).slice(0, 4), ['12 AM', '1:00 AM CDT', '1:00 AM CST', '2 AM']);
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
  assert.equal(await review.getByRole('listitem').innerText(), 'Move Inspect pump from 1:15 AM CDT–1:45 AM CDT to 1:15 AM CST–1:45 AM CST');
  assert.deepEqual((await writes(page)).map(([name]) => name), ['planning:preview']);
});

test('an older move preview reports the missing original time without borrowing live calendar data', async t => {
  const page = await open(t, 'legacy-move');
  await page.getByRole('checkbox', { name: 'Include Inspect pump in plan' }).check();
  await button(page, 'Preview day plan').click();
  const review = page.getByRole('region', { name: 'Review day plan' });
  await review.waitFor();
  assert.equal(await review.getByRole('listitem').innerText(), 'Move Inspect pump to 12:00 PM CDT–1:00 PM CDT (original time unavailable)');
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
  await page.evaluate(() => globalThis.fixture.disconnect());
  assert.ok(await oldBlock.isDisabled());
  await page.evaluate(() => globalThis.fixture.reconnect());
  assert.ok(await newBlock.isDisabled(), 'reopening the socket must not authorize a block write');
  assert.ok(await button(page, 'Scheduling preferences').isDisabled());
  const status = page.getByRole('status').filter({ hasText: 'Calendar last confirmed' });
  const stamp = await status.locator('time').getAttribute('datetime');
  await page.clock.setFixedTime(new Date('2026-03-08T07:01:00Z'));
  await page.evaluate(() => {
    globalThis.fixture.confirm('planning:getPreferences');
    globalThis.fixture.confirm('planning:getDayPlan');
    globalThis.fixture.confirm('tasks:list');
  });
  assert.ok(await newBlock.isDisabled());
  assert.equal(await status.locator('time').getAttribute('datetime'), stamp);
  await page.evaluate(() => globalThis.fixture.confirm('calendar:list'));
  assert.ok(await newBlock.isEnabled(), 'an unchanged range on the new connection is current');
  assert.notEqual(await status.locator('time').getAttribute('datetime'), stamp);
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
  await page.getByLabel('Draft state').filter({hasText:'Clean'}).waitFor();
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
      await page.getByLabel('Tasks to schedule').waitFor({state:'detached'});
      assert.equal(await page.evaluate(() => globalThis.fixture.workspaceUnavailable()), 1);
    } else {
      await include.waitFor({state:'detached'});
      await page.getByLabel('Draft state').filter({hasText:'Clean'}).waitFor();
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
  await page.getByLabel('Tasks to schedule').waitFor({ state: 'detached' });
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
  assert.equal(await button(page, 'Edit block: Closed task').count(), 0);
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
  await form.getByText('Available · Sunday, March 8, 12:00 PM CDT–1:00 PM CDT').waitFor();
  assert.deepEqual((await reads(page)).filter(([name]) => name === 'calendar:checkPlacement').at(-1)[1], {
    workspaceId: 'workspace', startAt: Date.parse('2026-03-08T17:00Z'), endAt: Date.parse('2026-03-08T18:00Z'),
  });
  assert.deepEqual(await writes(page), []);
  await button(page, 'Save placement').press('Enter');
  await page.getByText(/Could not confirm/).waitFor();
  await button(page, 'Retry change').press('Enter');
  await page.getByText('New time block scheduled.', { exact: true }).waitFor();
  const [first, retry] = await writes(page);
  assert.deepEqual(first, retry);
  const { command } = first[1];
  assert.ok(command.nextPublicId && command.nextPublicId !== 'block-1');
  assert.deepEqual(command, { kind: 'block.continue', publicId: 'block-1', expectedRevision: 4,
    nextPublicId: command.nextPublicId, startAt: Date.parse('2026-03-08T17:00Z'), timezone: 'America/Chicago' });
  const source = page.getByRole('group', { name: 'Inspect pump', exact: true }).filter({ hasText: '9:00 AM CDT–10:00 AM CDT' });
  await source.getByText('Locked', { exact: true }).waitFor();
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
  assert.match(await page.locator('.calendar-timed').filter({ hasText: 'Operations call' }).innerText(), /\bBusy\b/);
  assert.equal(await page.getByLabel('Calendar date').inputValue(), '2026-03-08');
  await page.getByRole('link', { name: 'Inspect pump', exact: true }).click();
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.opened), ['pump']);
  await button(page, 'Week').click();
  await page.getByRole('heading', { name: 'Monday, March 2' }).waitFor();
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 320);
  await button(page, 'Next period').click();
  await page.getByRole('heading', { name: 'Monday, March 9' }).waitFor();
  assert.ok((await reads(page)).some(([name, args]) => name === 'calendar:list' && args.view === 'week'
    && args.localDate === '2026-03-02' && args.timezone === 'America/Chicago'));
});

test('Calendar follows the workspace day into a new week and respects an explicitly selected date', async t => {
  const page = await open(t, 'midnight');
  const date = page.getByLabel('Calendar date');
  assert.equal(await date.inputValue(), '2026-03-08');
  await button(page, 'Week').click();
  await page.getByRole('heading', { name: 'Monday, March 2' }).waitFor();
  await page.clock.fastForward(35_000);
  await page.getByRole('heading', { name: 'Monday, March 9' }).waitFor();
  assert.equal(await date.inputValue(), '2026-03-09');
  const periodReads = async () => (await reads(page)).filter(([name]) =>
    name === 'calendar:list' || name === 'planning:getDayPlan');
  const afterMidnight = await periodReads();
  assert.ok(afterMidnight.some(([name, args]) => name === 'planning:getDayPlan' && args.localDate === '2026-03-09'));
  await page.clock.fastForward(120_000);
  assert.deepEqual(await periodReads(), afterMidnight);
  await button(page, 'Previous period').click();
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
  const scheduled = page.getByRole('list', { name: 'With a block on this day' });
  const unscheduled = page.getByRole('list', { name: 'Without a block on this day' });
  const pump = 'Schedule Inspect pump';
  const report = 'Schedule Write report';
  await scheduled.getByRole('button', { name: pump }).waitFor();
  await unscheduled.getByRole('button', { name: report }).waitFor();
  await button(page, 'Week').click();
  await button(page, 'Plan Saturday, March 7').click();
  await scheduled.getByRole('button', { name: report }).waitFor();
  await scheduled.getByRole('button', { name: pump }).waitFor();
  assert.equal(await unscheduled.count(), 0);
  await button(page, 'Plan Sunday, March 8').click();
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
  await page.getByText('Time block saved.', { exact: true }).waitFor();
  const regrouped = scheduled.getByRole('button', { name: report });
  await regrouped.waitFor();
  assert.ok(await regrouped.evaluate(element => element === element.ownerDocument.activeElement));
  assert.equal((await writes(page)).length, 1);
});

test('keyboard move rejects a busy slot and retries an ambiguous write with the same operation and revision', async t => {
  const page = await open(t, 'retry');
  await button(page, 'Edit block: Inspect pump').press('Enter');
  const start = page.getByLabel('Start');
  const panel = page.getByRole('form', { name: 'Edit time block' });
  await start.fill('2026-03-08T02:30');
  await panel.getByLabel('End').fill('2026-03-08T03:30');
  await button(page, 'Review placement').press('Enter');
  await page.getByRole('alert').filter({ hasText: 'Local times can be skipped' }).waitFor();
  assert.deepEqual(await writes(page), []);
  await start.fill('2026-03-08T11:00');
  await panel.getByLabel('End').fill('2026-03-08T12:00');
  await button(page, 'Review placement').press('Enter');
  await panel.getByText('Operations call', { exact: true }).waitFor();
  assert.deepEqual(await writes(page), []);
  await start.fill('2026-03-08T12:00');
  await panel.getByLabel('End').fill('2026-03-08T13:00');
  await button(page, 'Review placement').press('Enter');
  await button(page, 'Save placement').press('Enter');
  await page.getByText(/Could not confirm/).waitFor();
  assert.equal(await page.getByLabel('Draft state').textContent(), 'Dirty');
  await button(page, 'Retry change').press('Enter');
  await page.getByText('Time block saved.', { exact: true }).waitFor();
  const [first, retry] = await writes(page);
  assert.deepEqual(retry, first);
  assert.deepEqual(first[1].command, { kind: 'block.move', publicId: 'block-1', expectedRevision: 4,
    startAt: Date.parse('2026-03-08T17:00:00Z'), timezone: 'America/Chicago' });
  assert.equal(await page.getByLabel('Draft state').textContent(), 'Clean');
});

test('a task drop and a resize both require placement review', async t => {
  const page = await open(t);
  const timeline = page.getByLabel('Timeline for Sunday, March 8');
  const task = page.getByText('Write report', { exact: true });
  await task.dragTo(timeline, { targetPosition: { x: 110, y: 144 } });
  const form = page.getByRole('form', { name: 'New time block' });
  await form.getByText('Write report', { exact: true }).waitFor();
  assert.equal(await form.getByLabel('Start').inputValue(), '2026-03-08T04:00');
  assert.deepEqual(await writes(page), []);
  await button(page, 'Review placement').click();
  await button(page, 'Save placement').click();
  await page.getByText('Time block saved.', { exact: true }).waitFor();
  await page.getByLabel('Drag to resize Inspect pump').dragTo(timeline, { targetPosition: { x: 110, y: 444 } });
  await page.getByRole('form', { name: 'Edit time block' }).waitFor();
  assert.equal((await writes(page)).length, 1);
  await button(page, 'Review placement').click();
  await button(page, 'Save placement').click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 2);
  const [create, resize] = await writes(page);
  assert.equal(create[1].command.taskPublicId, 'report');
  assert.deepEqual(resize[1].command, { kind: 'block.resize', publicId: 'block-1', expectedRevision: 4,
    startAt: Date.parse('2026-03-08T14:00:00Z'), endAt: Date.parse('2026-03-08T15:15:00Z'), timezone: 'America/Chicago' });
});

test('a block spanning the spring clock change shows both local dates in review and on the calendar', async t => {
  const page = await open(t);
  await button(page, 'Edit block: Inspect pump').click();
  const form = page.getByRole('form', { name: 'Edit time block' });
  await form.getByLabel('Start').fill('2026-03-07T23:30');
  await form.getByLabel('End').fill('2026-03-08T03:30');
  await button(page, 'Review placement').click();
  const interval = 'Saturday, March 7, 11:30 PM CST–Sunday, March 8, 3:30 AM CDT';
  await form.getByText('Available · ' + interval, { exact: true }).waitFor();
  assert.deepEqual(await writes(page), []);
  await button(page, 'Save placement').click();
  await page.getByRole('group', { name: 'Inspect pump', exact: true }).getByText(interval, { exact: true }).waitFor();
});

test('checking another date reports incomplete Outlook availability alongside known conflicts and clear slots', async t => {
  const page = await open(t, 'placement-freshness');
  await button(page, 'Edit block: Inspect pump').click();
  const form = page.getByRole('form', { name: 'Edit time block' });
  const warning = form.getByText('Outlook availability may be out of date for this placement.', { exact: true });
  await form.getByLabel('Start').fill('2026-03-10T00:00');
  await form.getByLabel('End').fill('2026-03-10T01:00');
  await button(page, 'Review placement').click();
  await form.getByText('Operations call', { exact: true }).waitFor();
  await warning.waitFor();
  await form.getByText(/Monday, March 9, 11:30 PM CDT–Tuesday, March 10, 12:30 AM CDT/).waitFor();
  assert.equal(await button(page, 'Save placement').count(), 0);
  await form.getByLabel('Start').fill('2026-03-10T01:00');
  await form.getByLabel('End').fill('2026-03-10T02:00');
  await warning.waitFor({ state: 'detached' });
  await button(page, 'Review placement').click();
  await warning.waitFor();
  await form.getByText(/^No known conflicts · Tuesday, March 10/).waitFor();
  assert.ok(await button(page, 'Save placement').isEnabled());
  await form.getByLabel('Start').fill('2026-03-11T01:00');
  await form.getByLabel('End').fill('2026-03-11T02:00');
  await button(page, 'Review placement').click();
  await form.getByText(/^Available · Wednesday, March 11/).waitFor();
  assert.equal(await warning.count(), 0);
  assert.deepEqual(await writes(page), []);
});

test('an open placement reflects live Outlook freshness only for an overlapping calendar range', async t => {
  const page = await open(t);
  await button(page, 'Edit block: Inspect pump').click();
  const form = page.getByRole('form', { name: 'Edit time block' });
  const start = form.getByLabel('Start');
  const end = form.getByLabel('End');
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

  // The next local midnight is exactly the open day's exclusive end.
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
  await page.getByLabel('Time zone').fill('America/New_York');
  await page.getByLabel('Buffer (minutes)').fill('15');
  await page.getByLabel('Lock manually moved blocks').uncheck();
  await button(page, 'Add break').click();
  const breakRow = page.getByRole('group', { name: 'Break 1', exact: true });
  await breakRow.getByLabel('Day').selectOption('6');
  await breakRow.getByLabel('Start').fill('23:30');
  await breakRow.getByLabel('End').fill('24:00');
  await button(page, 'Save preferences').click();
  await page.getByText('Scheduling preferences saved.', { exact: true }).waitFor();
  const [[name, args]] = await writes(page);
  assert.equal(name, 'planning:updatePreferences');
  assert.equal(args.expectedRevision, 3);
  assert.deepEqual(args.preferences, { timezone: 'America/New_York', workHours: [{ weekday: 6, startMinute: 540, endMinute: 1020 }],
    breaks: [{ weekday: 6, startMinute: 1410, endMinute: 1440 }], bufferMinutes: 15, discretionaryMinutes: 60, lockManuallyMovedBlocks: false });
  await page.waitForFunction(() => globalThis.fixture.reads.some(([name, args]) => name === 'calendar:list' && args.timezone === 'America/New_York'));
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
  await page.evaluate(() => globalThis.fixture.setTask('pump', 'Check pump pressure', 'ready'));
  await page.getByRole('checkbox', { name: 'Include Check pump pressure in plan' }).waitFor();
  await review.getByText(/Add.*Inspect pump/).waitFor();
  assert.deepEqual((await writes(page)).map(([name]) => name), ['planning:preview']);
  await button(page, 'Apply plan').press('Enter');
  await page.getByText(/Calendar or task context changed/).waitFor();
  assert.equal(await button(page, 'Apply plan').count(), 0);
  await button(page, 'Preview day plan').click();
  await review.getByText(/Add.*Check pump pressure/).waitFor();
  await button(page, 'Apply plan').click();
  await page.getByText('Day plan applied.', { exact: true }).waitFor();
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
  await page.getByRole('checkbox', { name: 'Include Write report in plan' }).waitFor({ state: 'detached' });
  const stale = review.getByRole('status');
  assert.match(await stale.innerText(), /Measure pump pressure/);
  assert.match(await stale.innerText(), /Write report/);
  assert.match(await proposal.innerText(), /Measure pump pressure/);
  assert.ok(await apply.isDisabled());
  assert.deepEqual((await writes(page)).map(([name]) => name), ['planning:preview']);
  await button(page, 'Discard preview').click();
  await button(page, 'Preview day plan').click();
  assert.match(await proposal.innerText(), /Inspect inlet/);
  assert.equal(await stale.count(), 0);
  await apply.click();
  await page.getByText('Day plan applied.', { exact: true }).waitFor();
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
  await page.getByText('Day plan applied.', { exact: true }).waitFor();
  const [, first, second] = await writes(page);
  assert.equal(first[0], 'planning:apply');
  assert.deepEqual(first, second);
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
  await page.getByText('No blocks or events.', { exact: true }).waitFor();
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
  await form.getByLabel('Start occurrence').selectOption({ label: 'Second · 1:15 AM CST' });
  await form.getByLabel('End occurrence').selectOption({ label: 'Second · 1:45 AM CST' });
  await button(page, 'Review placement').press('Enter');
  await button(page, 'Save placement').press('Enter');
  await page.getByText('Time block saved.', { exact: true }).waitFor();
  const [[, { command }]] = await writes(page);
  assert.equal(command.title, 'Second Sunday round');
  assert.equal(command.startAt, Date.parse('2026-11-01T07:15:00Z'));
  assert.equal(command.endAt, Date.parse('2026-11-01T07:45:00Z'));
});

test('a locked block cannot be repositioned and removal requires confirmation', async t => {
  const page = await open(t);
  await button(page, 'Edit block: Inspect pump').click();
  await button(page, 'Lock block').press('Enter');
  await page.getByText('Locked', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('Drag to resize Inspect pump').count(), 0);
  await button(page, 'Edit block: Inspect pump').press('Enter');
  assert.equal(await page.getByLabel('Start', { exact: true }).isDisabled(), true);
  await button(page, 'Unlock block').press('Enter');
  await button(page, 'Edit block: Inspect pump').press('Enter');
  await page.getByLabel('Block title').fill('Weekly inspection');
  await button(page, 'Save title').press('Enter');
  await button(page, 'Edit block: Weekly inspection').press('Enter');
  await button(page, 'Remove block').press('Enter');
  assert.equal((await writes(page)).length, 3);
  await button(page, 'Confirm removal').press('Enter');
  await page.getByText('Time block removed.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Weekly inspection' }).count(), 0);
  assert.deepEqual((await writes(page)).map(([, { command }]) => [command.kind, command.expectedRevision]),
    [['block.lock', 4], ['block.unlock', 5], ['block.update', 6], ['block.remove', 7]]);
});
