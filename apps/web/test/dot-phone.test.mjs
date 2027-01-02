import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const origin = 'https://dot.test';
const appPath = '/klaxon/';
// The approved artboard shows Wednesday, December 2. The planner keeps Chicago time; it is 8:00 am there.
const now = '2026-12-02T14:00:00Z';
const briefing = 'The CSV export fix is the one thing that has to land today. You have a clear 90 minutes before the 1:1 with Sam. '
  + 'The firmware test plan is due Friday and has no time set aside yet.';
let browser;
let assets;

before(async () => {
  const scratch = await mkdtemp(join(webRoot, '.verification-dot-phone-'));
  try {
    await Promise.all([
      writeFile(join(scratch, 'index.html'), `<!doctype html><html lang="en"><head>
        <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Dot</title><style>body { margin: 0 }</style></head>
        <body><div id="app"></div><script type="module" src="./main.js"></script></body></html>`),
      writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
        import '../src/planner-shell/planner-shell.css';
        import Fixture from './Fixture.svelte';
        mount(Fixture, { target: document.querySelector('#app') });`),
      writeFile(join(scratch, 'Fixture.svelte'), `<script>
        import { getFunctionName } from 'convex/server';
        import { ConvexError } from 'convex/values';
        import DotPhone from '../src/dot/DotPhone.svelte';
        import { settingsPage } from '../src/settings/settings-page.svelte';
        const params = new URLSearchParams(location.search);
        const scenario = params.get('scenario') ?? 'data';
        const timezone = 'America/Chicago';
        const at = Date.parse;
        const plan = { publicId: 'plan-today', revision: 3, localDate: '2026-12-02', timezone, expiresAt: at('2026-12-03T00:00:00Z'),
          baseDayPlanRevision: 2, agentLabel: 'Dot', reason: 'Three time blocks around your meetings', focusTasks: [], carryForwards: [],
          placements: [
            { taskPublicId: 'csv', taskTitle: 'Fix CSV export dropping time zones', action: 'add', startAt: at('2026-12-02T15:30:00Z'), endAt: at('2026-12-02T17:00:00Z') },
            { taskPublicId: 'review', taskTitle: 'Review PR: Refresh Outlook sync window daily', action: 'add', startAt: at('2026-12-02T19:00:00Z'), endAt: at('2026-12-02T19:45:00Z') },
            { taskPublicId: 'firmware', taskTitle: 'Draft Q1 test plan for firmware release', action: 'add', startAt: at('2026-12-02T21:30:00Z'), endAt: at('2026-12-02T22:30:00Z') },
          ],
          unscheduled: [{ taskPublicId: 'permit', taskTitle: 'Renew parking permit', reason: 'capacity' }] };
        const carry = { publicId: 'plan-carry', revision: 1, localDate: '2026-12-03', timezone, expiresAt: at('2026-12-03T00:00:00Z'),
          baseDayPlanRevision: null, agentLabel: 'Dot', reason: 'They were planned for yesterday and are still open.', focusTasks: [],
          placements: [], unscheduled: [], carryForwards: [
            { taskPublicId: 'login', taskTitle: 'Flaky Android login test', expectedRevision: 4, fromDate: '2026-12-01', toDate: '2026-12-03' },
            { taskPublicId: 'notes', taskTitle: 'Write MergeLane migration notes', expectedRevision: 2, fromDate: '2026-12-01', toDate: '2026-12-03' },
          ] };
        // Everything else a plan can carry: a moved block, a new briefing, focus, kept time, a later day and old Outlook data.
        const detailed = { publicId: 'plan-friday', revision: 7, localDate: '2026-12-04', timezone, expiresAt: at('2026-12-02T14:10:00Z'),
          baseDayPlanRevision: 1, agentLabel: 'Dot', reason: '', outlookMayBeStale: true,
          briefing: 'Friday is for the firmware test plan.', previousBriefing: 'Nothing planned yet.',
          focusTasks: [{ taskPublicId: 'firmware', taskTitle: 'Draft Q1 test plan' }],
          confirmedTasks: [{ taskPublicId: 'standup', taskTitle: 'Standup notes' }],
          placements: [{ taskPublicId: 'firmware', taskTitle: 'Draft Q1 test plan', action: 'move', blockPublicId: 'block',
            previousStartAt: at('2026-12-04T15:00:00Z'), previousEndAt: at('2026-12-04T16:00:00Z'),
            startAt: at('2026-12-04T17:30:00Z'), endAt: at('2026-12-04T19:00:00Z') }],
          unscheduled: [{ taskPublicId: 'permit', taskTitle: 'Renew parking permit', reason: 'missing_estimate', remainingMinutes: 30 }],
          carryForwards: [{ taskPublicId: 'login', taskTitle: 'Flaky Android login test', expectedRevision: 4, fromDate: '2026-12-01', toDate: '2026-12-04' }] };
        let plans = ['empty', 'deadlines-only', 'deadline-error'].includes(scenario) ? [] : scenario === 'detailed' ? [detailed] : [plan, carry];
        if (scenario === 'clock-change') plans = [{ ...detailed, localDate: '2028-11-05', placements: [{
          ...detailed.placements[0], previousStartAt: at('2028-11-05T06:15Z'), previousEndAt: at('2028-11-05T07:15Z'),
          startAt: at('2028-11-05T08:00Z'), endAt: at('2028-11-05T09:00Z'),
        }] }];
        // Dot's own deadline suggestions: two imported placeholders, one imported date that may be real, one changed task.
        const placeholder = { kind: 'instant', at: at('2026-11-18T21:23:00Z') };
        let deadlines = scenario.startsWith('deadlines') ? [{ publicId: 'deadlines-1', revision: 1, reason: 'Clear imported placeholders from Today',
          createdAt: at('2026-12-04T15:00:00Z'), expiresAt: at('2026-12-05T15:00:00Z'), timezone, agentLabel: 'Dot', items: [
            { taskPublicId: 'erd-393', title: 'ERD-393 — ToolHub Mobile Android foundation', status: 'ready', plannedDate: null,
              before: placeholder, after: null, signals: ['source:legacy_import', 'imported_without_time_zone', 'equals_creation_time'],
              recommended: true, stale: false },
            { taskPublicId: 'erd-1590', title: 'ERD-1590 — Claim the target tool', status: 'ready', plannedDate: null,
              before: placeholder, after: null, signals: ['source:legacy_import', 'imported_without_time_zone', 'equals_creation_time'],
              recommended: true, stale: false },
            { taskPublicId: 'stick', title: 'Rotation Stick (Roland)', status: 'ready', plannedDate: null,
              before: { kind: 'instant', at: at('2026-06-01T17:00:00Z') }, after: null,
              signals: ['source:legacy_import', 'imported_without_time_zone'], recommended: false, stale: false },
            { taskPublicId: 'changed', title: 'Renamed since', status: 'ready', plannedDate: '2026-12-08', before: placeholder, after: null,
              signals: ['source:legacy_import', 'imported_without_time_zone', 'equals_creation_time'], recommended: false, stale: true },
          ] }] : [];
        const deadlineListeners = new Set();
        let connection = $state(scenario === 'offline' ? undefined : 1);
        let writes = $state([]);
        let reads = $state([]);
        let dirty = $state(false);
        let signedOut = $state(false);
        const listeners = new Set();
        const queueListeners = new Set();
        const workListeners = new Map();
        window.updateWork = (id, value) => workListeners.get(id)?.(value);
        const review = { publicId: 'review', title: 'Review firmware startup logs', priority: 'urgent', reasons: ['P1', 'Due today'],
          nextStep: { title: 'Compare startup timing with the released build' } };
        const assembly = { publicId: 'assembly', title: 'Confirm assembly dates', priority: 'high', reasons: ['Unblocks 2 tasks', 'P2'] };
        const hold = { kind: 'waiting', count: 2, reason: 'Waiting for board samples', followUpDue: true,
          tasks: [{ publicId: 'a', title: 'Verify the first sample', priority: 'urgent' }, { publicId: 'b', title: 'Test the second sample' }] };
        const next = { recommendations: [review, assembly], eligibleCount: 2, heldCount: 2, holds: [hold], partial: false };
        window.updateNext = state => {
          for (const receive of queueListeners) receive({ ...next, ...state });
        };
        const receipts = new Map();
        const publish = () => { for (const receive of [...listeners]) receive(plans); };
        window.settingsPage = settingsPage;
        // The workspace replaces a suggestion with a newer revision.
        window.revise = id => { plans = plans.map(row => row.publicId === id ? { ...row, revision: row.revision + 1 } : row); publish(); };
        window.setConnection = count => { connection = count ?? undefined; };
        const client = {
          connectionState: () => ({ connectionCount: 1, isWebSocketConnected: true }),
          onUpdate(query, args, receive, fail) {
            const name = getFunctionName(query);
            let stopped = false;
            const deliver = value => { if (!stopped) receive(value); };
            if (name === 'agentPlans:pending') listeners.add(deliver);
            if (name === 'deadlineProposals:pending') deadlineListeners.add(deliver);
            if (name === 'agenda:nextUp') queueListeners.add(deliver);
            queueMicrotask(() => {
              if (stopped || scenario === 'offline') return;
              reads = [...reads, { name, args }];
              if (name === 'agentCredentials:list') {
                if (scenario === 'error') fail(new ConvexError({ code: 'INTERNAL' }));
                else deliver({ page: [{ label: 'Dot', expiresAt: at('2027-12-01T00:00Z'),
                  scopes: ['planning:read', 'planning:preview', 'planning:apply'] }], isDone: true, continueCursor: 'end' });
              } else if (name === 'activity:list') deliver({ page: [{ actor: 'Agent - Dot', action: 'planning.apply', createdAt: at('2026-12-02T13:00Z') }] });
              else if (name === 'planning:getPreferences' && scenario === 'next-prefs-error') fail(new Error('Unavailable'));
              else if (name === 'planning:getPreferences') deliver({ timezone, publicId: 'prefs', revision: 1 });
              else if (name === 'links:work') {
                workListeners.set(args.publicId, deliver);
                deliver({});
              } else if (name === 'agenda:nextUp') {
                if (scenario === 'next-error' && reads.filter(r => r.name === name).length === 1) fail(new Error('Unavailable'));
                else deliver(scenario.startsWith('next') ? next : { recommendations: [], eligibleCount: 0, heldCount: 0, holds: [], partial: false });
              } else if (name === 'agenda:today') {
                if (scenario === 'error') fail(new ConvexError({ code: 'INTERNAL' }));
                else deliver({ needsReplan: false, ...(scenario === 'empty' ? {} : {
                  briefing: scenario === 'next' ? 'The firmware logs are due today. Two tests are waiting on board samples.' : ${JSON.stringify(briefing)} }) });
              } else if (name === 'autonomy:get') {
                if (scenario === 'error') fail(new ConvexError({ code: 'INTERNAL' }));
                else deliver({ revision: 1, timezone, taskNames: [], projectNames: [], policy: {
                  planApplication: scenario === 'detailed' || scenario === 'windows' ? 'automatic' : 'review',
                  schedule: scenario === 'windows' ? [{ weekday: 0, startMinute: 540, endMinute: 1020 }] : [],
                  scope: { kind: 'all' }, excludedTaskPublicIds: [], excludedProjectPublicIds: [] } });
              } else if (name === 'deadlineProposals:pending') {
                if (scenario === 'deadline-error') fail(new Error('No deadline read'));
                else deliver(deadlines);
              }
              else if (name !== 'agentPlans:pending') fail(new Error('Unexpected query ' + name));
              else if (scenario === 'error') fail(new ConvexError({ code: 'INTERNAL' }));
              else if (scenario === 'signed-out') fail(new ConvexError('UNAUTHENTICATED'));
              else deliver(plans);
            });
            const stop = () => { stopped = true; listeners.delete(deliver); deadlineListeners.delete(deliver); queueListeners.delete(deliver); };
            stop.getCurrentValue = () => undefined;
            return stop;
          },
          async mutation(fn, args) {
            const name = getFunctionName(fn);
            writes = [...writes, { name, args }];
            if (name === 'captainReplies:answer') return { ...args, state: 'queued' };
            if (scenario === 'slow') await new Promise(resolve => setTimeout(resolve, 600));
            // An operation sent again gets its first answer, as the server gives it.
            if (receipts.has(args.operationId)) return receipts.get(args.operationId);
            if (name === 'deadlineProposals:approve' || name === 'deadlineProposals:reject') {
              const row = deadlines.find(item => item.publicId === args.publicId);
              const result = { state: name.endsWith('approve') ? 'approved' : 'rejected', results: row.items.map(item => ({ taskPublicId: item.taskPublicId,
                outcome: !args.selected.includes(item.taskPublicId) ? 'not_selected' : item.stale ? 'stale' : 'applied' })) };
              deadlines = deadlines.filter(item => item.publicId !== args.publicId);
              for (const receive of [...deadlineListeners]) receive(deadlines);
              receipts.set(args.operationId, result);
              return result;
            }
            if (scenario === 'stale' && name === 'agentPlans:approve') throw new ConvexError({ code: 'PLAN_CONTEXT_CHANGED' });
            if (scenario === 'gone') throw new ConvexError({ code: 'REVISION_CONFLICT' });
            if (scenario === 'limit') throw new ConvexError({ code: 'TASK_PLAN_REVIEW_LIMIT' });
            if (scenario === 'expired-session') throw new ConvexError({ code: 'UNAUTHENTICATED' });
            // The decision never reaches the workspace.
            if (scenario === 'lost-request' && writes.length === 1) throw new Error('Connection lost');
            plans = plans.filter(row => row.publicId !== args.publicId);
            receipts.set(args.operationId, { publicId: args.publicId, revision: args.expectedRevision + 1 });
            publish();
            // The decision lands, but its answer never reaches this device.
            if (scenario === 'lost-answer' && writes.length === 1) throw new Error('Connection lost');
            return receipts.get(args.operationId);
          },
        };
      </script>
      {#snippet content()}
        <DotPhone {client} workspaceId="w" connectionCount={connection} disabled={scenario === 'locked'}
          onOpenTask={id => window.openedTask = id}
          onDirtyChange={value => dirty = value} onUnauthenticated={() => signedOut = true} onWorkspaceUnavailable={() => {}} />
      {/snippet}
      {#snippet outputs()}
        <!-- Out of sight, so a screenshot shows the page alone. -->
        <div style="position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%)">
          <output aria-label="Writes">{JSON.stringify(writes)}</output>
          <output aria-label="Reads">{JSON.stringify(reads)}</output>
          <output aria-label="Decision pending">{dirty ? 'yes' : 'no'}</output>
          <output aria-label="Signed out">{signedOut ? 'yes' : 'no'}</output>
        </div>
      {/snippet}
      {#if params.get('frame') === 'desktop'}
        <!-- The app's desktop frame: the top bar on the window chrome and the page in the rounded panel. -->
        <div class="planner-shell" data-planner-theme={params.get('theme') ?? 'dark'}>
          <div class="planner-workspace">
            <header class="planner-header">
              <span class="planner-brand planner-header-brand">Klaxon</span>
              <div class="planner-topnav" style="flex: 1"><nav aria-label="Planner"><div class="planner-links">
                {#each ['Board', 'Tasks', 'Calendar', 'Notes', 'Reminders', 'Dot'] as name (name)}
                  <a href={'#/' + name.toLowerCase()} aria-current={name === 'Dot' ? 'page' : undefined}>{name}</a>
                {/each}
              </div></nav></div>
            </header>
            <main class="planner-main"><div class="planner-view"><div class="planner-page">{@render content()}</div></div></main>
          </div>
          <!-- At the top, so the hidden outputs add nothing to the height of the page. -->
          <div style="position: absolute; inset-block-start: 0">{@render outputs()}</div>
        </div>
      {:else}
        <div class="planner-shell" data-planner-theme={params.get('theme') ?? 'dark'} style="background: var(--planner-background); min-block-size: 100vh">
          <div class="planner-view">{@render content()}</div>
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

async function open(t, { scenario = 'data', theme = 'dark', at = now, desktop } = {}) {
  // The device is in another time zone than the planner: every time on the page is the plan's own.
  const context = await browser.newContext({ viewport: desktop ?? { width: 390, height: 844 }, locale: 'en-US', timezoneId: 'Europe/Berlin' });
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
  page.setDefaultTimeout(5000);
  // Timers keep running at this fixed time.
  await page.clock.setFixedTime(new Date(at));
  await page.goto(`${origin}${appPath}?scenario=${scenario}&theme=${theme}${desktop ? '&frame=desktop' : ''}`);
  return page;
}

const output = async (page, name) => JSON.parse(await page.getByRole('status', { name }).textContent() || '[]');
const writes = page => output(page, 'Writes');
const pending = page => page.getByRole('status', { name: 'Decision pending' }).textContent();
const subtitle = page => page.locator('.kp-title p').textContent();
const card = (page, name) => page.getByRole('article', { name });
const box = async locator => { const { x, y, width, height } = await locator.boundingBox(); return [x, y, width, height]; };
const style = (locator, ...properties) => locator.evaluate((element, names) => {
  const computed = globalThis.getComputedStyle(element);
  return names.map(name => computed.getPropertyValue(name));
}, properties);
// A row as it is drawn, and as a screen reader hears it.
const rows = (locator, heard = false) => locator.locator('.dot-change').evaluateAll((items, spoken) => items.map(item => {
  const copy = item.cloneNode(true);
  for (const hidden of copy.querySelectorAll(spoken ? '[aria-hidden="true"]' : '.kp-sr')) hidden.remove();
  return [...copy.querySelectorAll('.dot-when, .dot-what')].map(part => part.textContent.replace(/\s+/g, ' ').trim());
}), heard);

test('the page shows the briefing, the suggestions and the autonomy row, at the artboard’s sizes', async t => {
  const page = await open(t);
  const today = card(page, 'Plan for today');
  await today.waitFor();
  assert.equal(await page.getByRole('heading', { level: 1 }).textContent(), 'Dot');
  assert.deepEqual(await style(page.getByRole('heading', { level: 1 }), 'font-size', 'line-height', 'font-weight'), ['22px', '28px', '600']);
  assert.equal(await subtitle(page), '2 suggestions waiting for you');
  assert.deepEqual(await style(page.locator('.kp-title p'), 'font-size', 'color'), ['13px', 'rgb(146, 149, 164)']);

  // Today's briefing, on the accent tint with the spark.
  const brief = page.getByRole('region', { name: 'Today\'s briefing' });
  assert.equal(await brief.locator('p').textContent(), briefing);
  assert.equal(await brief.locator('svg[data-icon="spark"]').count(), 1);
  assert.deepEqual(await box(brief), [16, 76, 358, 130]);
  assert.deepEqual(await style(brief, 'background-color', 'border-radius', 'padding-top'), ['rgb(23, 53, 57)', '10px', '12px']);
  assert.deepEqual(await style(brief.getByRole('heading', { level: 2 }), 'font-size', 'font-weight', 'color'), ['12px', '600', 'rgb(114, 207, 210)']);
  assert.deepEqual((await box(brief.locator('svg'))).slice(2), [16, 16]);
  // It is the planner's today that is read, not the device's.
  const reads = await output(page, 'Reads');
  assert.deepEqual(reads.map(read => read.name).sort(), ['activity:list', 'agenda:nextUp', 'agenda:today', 'agentCredentials:list', 'agentPlans:pending', 'autonomy:get', 'deadlineProposals:pending', 'planning:getPreferences']);
  assert.deepEqual(reads.find(read => read.name === 'agenda:nextUp').args, { workspaceId: 'w', localDate: '2026-12-02' });
  const nextUp = page.getByRole('region', { name: 'Next up' });
  await nextUp.getByText('No ready or in-progress tasks in planning scope.').waitFor();
  const offset = (await box(nextUp))[3] + 16;
  assert.deepEqual(reads.find(read => read.name === 'agenda:today').args,
    { workspaceId: 'w', localDate: '2026-12-02', timezone: 'America/Chicago', asOf: Date.parse(now) });
  assert.deepEqual(reads.find(read => read.name === 'agentPlans:pending').args, { workspaceId: 'w' });
  assert.deepEqual(reads.find(read => read.name === 'autonomy:get').args, { workspaceId: 'w' });

  const group = page.getByRole('heading', { level: 2, name: 'Suggestions' });
  assert.deepEqual(await box(group), [16, 222 + offset, 358, 20]);
  assert.deepEqual(await style(group, 'font-size', 'font-weight'), ['12px', '600']);
  assert.deepEqual(await page.getByRole('article').evaluateAll(cards => cards.map(item => item.querySelector('h3').textContent)),
    ['Plan for today', 'Carry two tasks to tomorrow']);

  // The first card: the plan's reason and expiry, three time blocks in the plan's time zone and one task without a place.
  assert.equal(await today.locator('.dot-card-sub').textContent(), 'Three time blocks around your meetings · Expires Dec 2, 6:00 PM CST');
  assert.deepEqual(await rows(today), [
    ['9:30 am – 11:00 am', 'Fix CSV export dropping time zones'],
    ['1:00 pm – 1:45 pm', 'Review PR: Refresh Outlook sync window daily'],
    ['3:30 pm – 4:30 pm', 'Draft Q1 test plan for firmware release'],
    ['Not placed', 'Renew parking permit No free time left that day'],
  ]);
  assert.deepEqual((await rows(today, true)).map(row => row[0]), ['9:30 am to 11:00 am', '1:00 pm to 1:45 pm', '3:30 pm to 4:30 pm', 'Not placed']);
  assert.equal(await today.getByRole('list', { name: 'Changes' }).getByRole('listitem').count(), 4);
  assert.deepEqual(await box(today), [16, 250 + offset, 358, 308]);
  assert.deepEqual(await style(today, 'background-color', 'border-radius', 'padding-top', 'padding-left', 'row-gap'),
    ['rgb(27, 29, 35)', '10px', '12px', '12px', '10px']);
  assert.match((await style(today, 'box-shadow'))[0], /^rgba\(255, 255, 255, 0\.06\) 0px 0px 0px 1px, rgba\(0, 0, 0, 0\.6\) 0px 1px 3px 0px$/);
  assert.deepEqual(await style(today.getByRole('heading', { level: 3 }), 'font-size', 'line-height', 'font-weight'), ['14px', '20px', '500']);
  assert.deepEqual(await style(today.locator('.dot-card-sub'), 'font-size', 'color'), ['12px', 'rgb(146, 149, 164)']);
  const first = today.locator('.dot-change').first();
  assert.deepEqual(await style(first, 'font-size', 'line-height', 'column-gap'), ['13px', '18px', '10px']);
  assert.deepEqual((await box(first.locator('.dot-when'))).slice(0, 3), [28, 332 + offset, 84]);
  assert.deepEqual(await style(first.locator('.dot-when'), 'font-size', 'color', 'font-variant-numeric'), ['12px', 'rgb(146, 149, 164)', 'tabular-nums']);
  assert.deepEqual([(await box(first.locator('.dot-bar')))[0], (await box(first.locator('.dot-bar')))[2]], [122, 3]);
  assert.equal((await style(first.locator('.dot-bar'), 'background-color'))[0], 'rgb(114, 207, 210)');
  const unplaced = today.locator('.dot-change[data-kind="unplaced"]');
  assert.equal((await style(unplaced.locator('.dot-when'), 'color'))[0], 'rgb(228, 179, 107)');
  assert.equal((await style(unplaced.locator('.dot-bar'), 'background-color'))[0], 'rgb(228, 179, 107)');
  assert.deepEqual(await style(unplaced.locator('.dot-why'), 'font-size', 'color', 'display'), ['12px', 'rgb(146, 149, 164)', 'block']);

  // Buttons are drawn 36px tall and take touches over 44px.
  const approve = today.getByRole('button', { name: 'Approve' });
  const reject = today.getByRole('button', { name: 'Reject' });
  assert.deepEqual(await box(approve), [28, 510 + offset, 87, 36]);
  assert.deepEqual((await box(reject)).slice(0, 2), [123, 510 + offset]);
  assert.deepEqual(await style(approve, 'background-color', 'color', 'font-weight', 'border-radius'), ['rgb(114, 207, 210)', 'rgb(4, 42, 46)', '500', '8px']);
  assert.deepEqual(await style(reject, 'background-color', 'border-top-color', 'font-weight'), ['rgba(0, 0, 0, 0)', 'rgb(44, 46, 54)', '400']);
  for (const button of await page.getByRole('button').all()) {
    const target = await button.evaluate(element => {
      const rect = element.getBoundingClientRect();
      const reach = globalThis.getComputedStyle(element, '::before');
      return { width: rect.width, height: rect.height - Math.min(0, parseFloat(reach.top) || 0) - Math.min(0, parseFloat(reach.bottom) || 0) };
    });
    assert.ok(target.height >= 44 && target.width >= 44, `a button takes touches over ${target.width}×${target.height}px`);
  }
  // The touch area really belongs to the button: a tap 4px above its drawn edge lands on it.
  const drawn = await approve.boundingBox();
  assert.equal(await page.evaluate(([x, y]) => globalThis.document.elementFromPoint(x, y)?.textContent, [drawn.x + 20, drawn.y - 4]), 'Approve');

  // The second card moves two tasks to another day.
  const carried = card(page, 'Carry two tasks to tomorrow');
  assert.equal(await carried.locator('.dot-card-sub').textContent(), 'They were planned for yesterday and are still open · Expires Dec 2, 6:00 PM CST');
  assert.deepEqual(await rows(carried), [['To Thu, Dec 3', 'Flaky Android login test From Tue, Dec 1'], ['To Thu, Dec 3', 'Write MergeLane migration notes From Tue, Dec 1']]);
  assert.deepEqual(await carried.locator('time').evaluateAll(times => times.map(time => time.dateTime)), ['2026-12-03', '2026-12-01', '2026-12-03', '2026-12-01']);
  assert.equal((await style(carried.locator('.dot-bar').first(), 'background-color'))[0], 'rgb(121, 168, 250)');
  assert.equal((await box(carried))[1], 566 + offset);

  // The last row opens Settings on what Dot may do.
  const row = page.getByRole('link', { name: /What Dot may do on its own/ });
  assert.equal(await row.locator('.kp-sub').textContent(), '1 agent · Plans need approval · Never used');
  assert.equal(await row.getAttribute('href'), '#/settings');
  const rowBox = await box(row);
  assert.deepEqual([rowBox[0], rowBox[2], rowBox[3]], [16, 358, 52]);
  assert.equal(rowBox[1], (await box(carried))[1] + (await box(carried))[3] + 16);
  assert.deepEqual(await style(row, 'background-color', 'border-radius', 'padding-left'), ['rgb(27, 29, 35)', '10px', '12px']);
  assert.deepEqual((await box(row.locator('svg'))).slice(2), [16, 16]);
  assert.equal(await page.evaluate(() => globalThis.settingsPage.request), undefined);
  await row.click();
  assert.equal(await page.evaluate(() => globalThis.settingsPage.request), 'agents');
  assert.equal(await page.evaluate(() => globalThis.location.hash), '#/settings');

  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'dot-phone.png') });

  // The light theme draws the same page with its own colors.
  const light = await open(t, { theme: 'light' });
  await card(light, 'Plan for today').waitFor();
  assert.equal((await style(light.getByRole('region', { name: 'Today\'s briefing' }), 'background-color'))[0], 'rgb(224, 240, 241)');
  assert.match((await style(card(light, 'Plan for today'), 'box-shadow'))[0], /^rgba\(16, 24, 40, 0\.05\) 0px 0px 0px 1px, rgba\(16, 24, 40, 0\.1\) 0px 1px 3px 0px$/);
  assert.deepEqual(await style(card(light, 'Plan for today').getByRole('button', { name: 'Approve' }), 'background-color', 'color'),
    ['rgb(14, 106, 115)', 'rgb(255, 255, 255)']);
  if (process.env.KLAXON_SCREENSHOT_DIR) await light.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'dot-phone-light.png') });
});

test('a deadline alone counts once, expires on resume, and a failed read never means zero', async t => {
  const page = await open(t, { scenario: 'deadlines-only' });
  await page.getByText('Dot suggests 4 deadline changes').waitFor();
  assert.equal(await subtitle(page), '1 suggestion waiting for you');
  assert.equal(await page.getByText(/Nothing waiting/).count(), 0);
  await page.clock.setFixedTime(new Date('2026-12-05T15:00:01Z'));
  await page.evaluate(() => globalThis.document.dispatchEvent(new Event('visibilitychange')));
  await page.getByText(/Nothing waiting/).waitFor();
  assert.equal(await subtitle(page), 'No suggestions waiting');
  assert.equal(await page.getByRole('article').count(), 0);
  const failed = await open(t, { scenario: 'deadline-error' });
  await failed.getByText('Suggestions could not be loaded.').waitFor();
  assert.equal(await subtitle(failed), 'Could not check for suggestions');
  assert.equal(await failed.getByText(/Nothing waiting/).count(), 0);
});

test('Dot’s deadline suggestions pre-select only imported placeholders and apply exactly what is selected', async t => {
  const page = await open(t, { scenario: 'deadlines' });
  const card = page.getByRole('article', { name: 'Dot suggests 4 deadline changes' });
  await card.waitFor();
  assert.equal(await subtitle(page), '3 suggestions waiting for you');
  const box = name => card.getByRole('checkbox', { name });
  assert.equal(await box(/ERD-393/).isChecked(), true);
  assert.match(await card.locator('.deadline-change').first().textContent(), /3:23 PM CST/);
  assert.equal(await box(/ERD-1590/).isChecked(), true);
  // An imported date that may be real is left for the owner, and a task that changed cannot be selected.
  assert.equal(await box(/Rotation Stick/).isChecked(), false);
  assert.equal(await box(/Renamed since/).isDisabled(), true);
  assert.match(await card.textContent(), /Imported from Klaxon 1, same as when the task was created/);
  assert.match(await card.textContent(), /Planned for 2026-12-08; that stays as it is\./);
  assert.match(await card.textContent(), /Only deadlines change\. Planned dates, calendar events and Linear stay as they are\./);
  // The owner keeps one placeholder for now.
  await box(/ERD-1590/).uncheck();
  await card.getByRole('button', { name: 'Apply 1 selected' }).click();
  await page.getByRole('status').filter({ hasText: '1 deadline changed. Undo any of them in Activity.' }).waitFor();
  const writes = await output(page, 'Writes');
  assert.deepEqual(writes.map(({ name, args }) => [name, args.publicId, args.expectedRevision, args.selected]),
    [['deadlineProposals:approve', 'deadlines-1', 1, ['erd-393']]]);
  assert.equal(await card.count(), 0);
});

async function decide(card, decision) {
  await card.getByRole('button', { name: decision, exact: true }).click();
  await card.getByRole('button', { name: decision === 'Approve' ? 'Confirm approval' : 'Confirm rejection' }).click();
}

test('a cancelled or superseded confirmation never writes a decision', async t => {
  const page = await open(t);
  const today = card(page, 'Plan for today');
  await today.getByRole('button', { name: 'Approve' }).click();
  await today.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await today.locator('button:focus').textContent(), 'Approve');
  await today.getByRole('button', { name: 'Reject' }).click();
  await today.getByRole('button', { name: 'Cancel' }).press('Enter');
  assert.equal(await today.locator('button:focus').textContent(), 'Reject');
  await today.getByRole('button', { name: 'Reject' }).click();
  await today.getByRole('button', { name: 'Confirm rejection' }).waitFor();
  await page.evaluate(() => globalThis.revise('plan-today'));
  await today.getByRole('button', { name: 'Approve' }).waitFor();
  assert.deepEqual(await writes(page), []);
  await page.getByRole('link', { name: /Activity.*Agent - Dot.*Daily plan updated/ }).waitFor();
});

test('confirming approval sends the decision once and the card leaves the list', async t => {
  const page = await open(t, { scenario: 'slow' });
  const today = card(page, 'Plan for today');
  await decide(today, 'Approve');
  // After confirmation the decision is out, and nothing else can be decided meanwhile.
  await today.getByRole('button', { name: 'Approving…' }).waitFor();
  assert.equal(await page.getByRole('button', { name: /Confirm/ }).count(), 0);
  assert.equal(await today.getByRole('button', { name: 'Approving…' }).isDisabled(), true);
  assert.equal(await today.getByRole('button', { name: 'Reject' }).isDisabled(), true);
  const other = card(page, 'Carry two tasks to tomorrow');
  assert.equal(await other.getByRole('button', { name: 'Approve' }).isDisabled(), true);
  assert.equal(await other.getByRole('button', { name: 'Reject' }).isDisabled(), true);
  assert.equal(await pending(page), 'yes');
  assert.equal(await page.getByRole('status').filter({ hasText: 'Submitting decision…' }).count(), 1);

  await page.getByRole('status').filter({ hasText: 'Suggestion approved.' }).waitFor();
  assert.equal(await today.count(), 0);
  assert.equal(await subtitle(page), '1 suggestion waiting for you');
  // The tapped button left with its card, so the focus goes to the message instead of getting lost.
  await page.waitForFunction(() => globalThis.document.activeElement?.textContent.trim() === 'Suggestion approved.');
  assert.equal(await pending(page), 'no');
  const [sent, ...rest] = await writes(page);
  assert.deepEqual(rest, []);
  assert.equal(sent.name, 'agentPlans:approve');
  assert.match(sent.args.operationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual({ ...sent.args, operationId: '' }, { workspaceId: 'w', publicId: 'plan-today', expectedRevision: 3, operationId: '' });
  // The other suggestion can be decided next, as its own operation.
  await decide(other, 'Approve');
  await page.waitForFunction(() => globalThis.document.querySelectorAll('article').length === 0);
  const second = (await writes(page))[1];
  assert.deepEqual([second.name, second.args.publicId, second.args.expectedRevision], ['agentPlans:approve', 'plan-carry', 1]);
  assert.notEqual(second.args.operationId, sent.args.operationId);
  assert.equal(await subtitle(page), 'No suggestions waiting');
  await page.getByText('Nothing waiting. Dot\'s suggestions show up here.').waitFor();
});

test('confirming rejection sends the rejection once and the card leaves the list', async t => {
  const page = await open(t, { scenario: 'slow' });
  const carried = card(page, 'Carry two tasks to tomorrow');
  await decide(carried, 'Reject');
  await carried.getByRole('button', { name: 'Rejecting…' }).waitFor();
  assert.equal(await carried.getByRole('button', { name: 'Approve' }).isDisabled(), true);
  await page.getByRole('status').filter({ hasText: 'Suggestion rejected.' }).waitFor();
  assert.equal(await carried.count(), 0);
  assert.equal(await card(page, 'Plan for today').count(), 1);
  assert.deepEqual((await writes(page)).map(write => [write.name, { ...write.args, operationId: '' }]),
    [['agentPlans:reject', { workspaceId: 'w', publicId: 'plan-carry', expectedRevision: 1, operationId: '' }]]);
  assert.equal(await pending(page), 'no');
});

test('a schedule that changed keeps the card, explains itself and only allows rejecting', async t => {
  const page = await open(t, { scenario: 'stale' });
  const today = card(page, 'Plan for today');
  await decide(today, 'Approve');
  await today.getByRole('alert').filter({ hasText: 'The schedule changed after the agent generated this suggestion.' }).waitFor();
  await today.getByText('This revision can no longer be applied.').waitFor();
  assert.equal(await today.getByRole('button', { name: 'Approve' }).isDisabled(), true);
  assert.equal(await today.getByRole('button', { name: 'Reject' }).isEnabled(), true);
  assert.equal(await pending(page), 'no');
  // The other suggestion is not affected.
  assert.equal(await card(page, 'Carry two tasks to tomorrow').getByRole('button', { name: 'Approve' }).isEnabled(), true);
  await decide(today, 'Reject');
  await page.getByRole('status').filter({ hasText: 'Suggestion rejected.' }).waitFor();
  assert.equal(await today.count(), 0);
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.deepEqual((await writes(page)).map(write => [write.name, write.args.publicId, write.args.expectedRevision]),
    [['agentPlans:approve', 'plan-today', 3], ['agentPlans:reject', 'plan-today', 3]]);
  // A newer revision of a refused suggestion can be approved again.
  const revised = await open(t, { scenario: 'stale' });
  await decide(card(revised, 'Plan for today'), 'Approve');
  await card(revised, 'Plan for today').getByText('This revision can no longer be applied.').waitFor();
  await revised.evaluate(() => globalThis.revise('plan-today'));
  await revised.waitForFunction(() => !globalThis.document.body.textContent.includes('This revision can no longer be applied.'));
  assert.equal(await card(revised, 'Plan for today').getByRole('button', { name: 'Approve' }).isEnabled(), true);
  assert.equal(await revised.getByRole('alert').count(), 0);
});

test('a decision that could not be confirmed is tried again as the same operation', async t => {
  // The request is lost: the card stays and offers the retry itself.
  const page = await open(t, { scenario: 'lost-request' });
  const today = card(page, 'Plan for today');
  await decide(today, 'Approve');
  await today.getByRole('alert').filter({ hasText: 'The decision could not be confirmed. Retry the same decision.' }).waitFor();
  assert.equal(await pending(page), 'yes');
  assert.equal(await today.getByRole('button', { name: 'Approve' }).count(), 0);
  assert.equal(await today.getByRole('button', { name: 'Reject' }).count(), 0);
  // Until that decision is settled, no other one is taken.
  assert.equal(await card(page, 'Carry two tasks to tomorrow').getByRole('button', { name: 'Approve' }).isDisabled(), true);
  const retry = today.getByRole('button', { name: 'Retry decision' });
  assert.equal((await retry.boundingBox()).height, 36);
  await page.waitForFunction(() => globalThis.document.activeElement?.textContent === 'Retry decision');
  await retry.click();
  await page.getByRole('status').filter({ hasText: 'Suggestion approved.' }).waitFor();
  assert.equal(await today.count(), 0);
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.equal(await pending(page), 'no');
  const sent = await writes(page);
  assert.deepEqual(sent.map(write => [write.name, write.args.publicId, write.args.expectedRevision]),
    [['agentPlans:approve', 'plan-today', 3], ['agentPlans:approve', 'plan-today', 3]]);
  assert.equal(sent[0].args.operationId, sent[1].args.operationId);

  // The answer is lost: the suggestion is already gone from the list, so the retry is offered above it.
  const answered = await open(t, { scenario: 'lost-answer' });
  await decide(card(answered, 'Carry two tasks to tomorrow'), 'Reject');
  await answered.getByRole('alert').filter({ hasText: 'The decision could not be confirmed. Retry the same decision.' }).waitFor();
  assert.equal(await card(answered, 'Carry two tasks to tomorrow').count(), 0);
  assert.equal(await pending(answered), 'yes');
  assert.equal(await card(answered, 'Plan for today').getByRole('button', { name: 'Approve' }).isDisabled(), true);
  await answered.getByRole('button', { name: 'Retry decision' }).click();
  await answered.getByRole('status').filter({ hasText: 'Suggestion rejected.' }).waitFor();
  const again = await writes(answered);
  assert.deepEqual(again.map(write => write.name), ['agentPlans:reject', 'agentPlans:reject']);
  assert.equal(again[0].args.operationId, again[1].args.operationId);
  assert.equal(await pending(answered), 'no');
  assert.equal(await card(answered, 'Plan for today').getByRole('button', { name: 'Approve' }).isEnabled(), true);
});

test('refused decisions say why', async t => {
  // The suggestion changed under the decision: it leaves the list and the reason is shown above it.
  const gone = await open(t, { scenario: 'gone' });
  await decide(card(gone, 'Plan for today'), 'Reject');
  await gone.getByRole('alert').filter({ hasText: 'The suggestion changed or is no longer available.' }).waitFor();
  assert.equal(await card(gone, 'Plan for today').count(), 0);
  assert.equal(await subtitle(gone), '1 suggestion waiting for you');
  assert.equal(await pending(gone), 'no');

  // A refusal that leaves the suggestion as it was is shown in its card, and it can be decided again.
  const limit = await open(t, { scenario: 'limit' });
  const today = card(limit, 'Plan for today');
  await decide(today, 'Approve');
  await today.getByRole('alert').filter({ hasText: 'This change exceeds the number of scheduled records Klaxon can check at once.' }).waitFor();
  assert.equal(await today.getByRole('button', { name: 'Approve' }).isEnabled(), true);
  assert.equal(await pending(limit), 'no');

  // A session that ended hands over to the app.
  const session = await open(t, { scenario: 'expired-session' });
  await decide(card(session, 'Plan for today'), 'Approve');
  await session.getByRole('alert').filter({ hasText: 'Sign in again to review suggestions.' }).waitFor();
  assert.equal(await session.getByRole('status', { name: 'Signed out' }).textContent(), 'yes');
  assert.equal(await session.getByRole('article').count(), 0);
});

test('a suggestion expires in place, without buttons', async t => {
  // Ten seconds before the detailed plan ends; the page notices the moment it does.
  const page = await open(t, { scenario: 'detailed', at: '2026-12-02T14:09:50Z' });
  const friday = card(page, 'Plan for Fri, Dec 4');
  await friday.getByRole('button', { name: 'Approve' }).waitFor();
  assert.equal(await subtitle(page), '1 suggestion waiting for you');
  await page.clock.setFixedTime(new Date('2026-12-02T14:10:01Z'));
  // The page's own timer ends the offer; a tap after the end does nothing either.
  await friday.getByRole('button', { name: 'Approve' }).click();
  await friday.getByText('This suggestion expired.').waitFor();
  assert.equal(await friday.getByRole('button').count(), 0);
  assert.equal(await subtitle(page), 'No suggestions waiting');
  assert.deepEqual(await writes(page), []);

  // A decision that is still unconfirmed when its suggestion expires can be settled all the same.
  const unsettled = await open(t, { scenario: 'lost-request' });
  const today = card(unsettled, 'Plan for today');
  await decide(today, 'Approve');
  await today.getByRole('button', { name: 'Retry decision' }).waitFor();
  await unsettled.clock.setFixedTime(new Date('2026-12-03T00:00:01Z'));
  await unsettled.evaluate(() => globalThis.revise('plan-carry'));
  await today.getByText('This suggestion expired.').waitFor();
  assert.equal(await unsettled.getByRole('status', { name: 'Decision pending' }).textContent(), 'yes');
  await today.getByRole('button', { name: 'Retry decision' }).click();
  await unsettled.getByRole('status').filter({ hasText: 'Suggestion approved.' }).waitFor();
  assert.equal(await unsettled.getByRole('status', { name: 'Decision pending' }).textContent(), 'no');
});

test('phone review distinguishes both ends of a move across the repeated hour', async t => {
  const page = await open(t, { scenario: 'clock-change' });
  const plan = card(page, 'Plan for Sun, Nov 5');
  await plan.waitFor();
  assert.deepEqual((await rows(plan))[0],
    ['2:00 am CST – 3:00 am CST', 'Draft Q1 test plan Moved from 1:15 am CDT to 1:15 am CST']);
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
});

test('a plan shows everything it changes', async t => {
  const page = await open(t, { scenario: 'detailed' });
  const friday = card(page, 'Plan for Fri, Dec 4');
  await friday.waitFor();
  // Without a reason from Dot the card counts its changes.
  assert.equal(await friday.locator('.dot-card-sub').textContent(),
    '1 time block, 1 task not placed, 1 task carried forward · Expires Dec 2, 8:10 AM CST');
  // A date wider than the column keeps its one line.
  assert.equal((await friday.locator('.dot-change[data-kind="carry"] .dot-when').boundingBox()).height, 18);
  assert.deepEqual(await rows(friday), [
    ['11:30 am – 1:00 pm', 'Draft Q1 test plan Moved from 9:00 am to 10:00 am'],
    ['Not placed', 'Renew parking permit Needs an estimate first · 30 min remaining'],
    ['To Fri, Dec 4', 'Flaky Android login test From Tue, Dec 1'],
  ]);
  assert.deepEqual((await rows(friday, true))[0], ['11:30 am to 1:00 pm', 'Draft Q1 test plan Moved from 9:00 am to 10:00 am']);
  assert.equal(await friday.getByRole('heading', { level: 4, name: 'New briefing' }).count(), 1);
  assert.deepEqual(await friday.locator('.dot-new-briefing p').allTextContents(), ['Nothing planned yet.', 'Friday is for the firmware test plan.']);
  await friday.getByText('Adds Draft Q1 test plan to day focus.').waitFor();
  await friday.getByText('Keeps the scheduled time of Standup notes and clears its review flag.').waitFor();
  await friday.getByText('Outlook availability may be out of date for this plan.').waitFor();
  // Dot may apply plans itself in this workspace, and the last row says so.
  assert.equal(await page.getByRole('link', { name: /What Dot may do on its own/ }).locator('.kp-sub').textContent(), '1 agent · Can apply plans any time · Never used');
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'dot-phone-detailed.png'), fullPage: true });

  const windows = await open(t, { scenario: 'windows' });
  await windows.getByText('1 agent · Can apply plans in allowed hours · Never used').waitFor();
});

test('empty, loading, offline, failed and locked states explain themselves', async t => {
  // Nothing waiting and no briefing: both places keep their shape and say so quietly.
  const empty = await open(t, { scenario: 'empty' });
  await empty.getByText('Nothing waiting. Dot\'s suggestions show up here.').waitFor();
  assert.equal(await subtitle(empty), 'No suggestions waiting');
  const brief = empty.getByRole('region', { name: 'Today\'s briefing' });
  assert.equal(await brief.locator('p').textContent(), 'No briefing for today yet. Ask Dot to plan your day.');
  assert.equal(await brief.locator('svg[data-icon="spark"]').count(), 1);
  assert.equal((await style(brief, 'background-color'))[0], 'rgb(23, 53, 57)');
  assert.equal(await empty.getByRole('article').count(), 0);
  assert.equal(await empty.getByRole('link', { name: /What Dot may do on its own/ }).count(), 1);
  if (process.env.KLAXON_SCREENSHOT_DIR) await empty.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'dot-phone-empty.png') });

  const offline = await open(t, { scenario: 'offline' });
  await offline.getByRole('status').filter({ hasText: 'Offline. Suggestions load when you reconnect.' }).waitFor();
  await offline.getByRole('status').filter({ hasText: 'Offline. The briefing loads when you reconnect.' }).waitFor();
  // Without the autonomy read the row is still there, without its second line.
  const row = offline.getByRole('link', { name: 'What Dot may do on its own' });
  assert.equal(await row.locator('.kp-sub').count(), 0);
  assert.equal((await row.boundingBox()).height, 52);

  const failed = await open(t, { scenario: 'error' });
  await failed.getByRole('alert').filter({ hasText: 'Suggestions could not be loaded.' }).waitFor();
  await failed.getByRole('alert').filter({ hasText: 'Could not load today\'s briefing.' }).waitFor();
  assert.equal(await subtitle(failed), 'Could not check for suggestions');
  assert.equal(await failed.getByRole('link', { name: 'What Dot may do on its own' }).locator('.kp-sub').count(), 0);
  const before = (await output(failed, 'Reads')).filter(read => read.name === 'agentPlans:pending').length;
  await failed.getByRole('button', { name: 'Reload suggestions' }).click();
  await failed.waitForFunction(count => JSON.parse(globalThis.document.querySelector('[aria-label="Reads"]').textContent)
    .filter(read => read.name === 'agentPlans:pending').length === count + 1, before);

  const signedOut = await open(t, { scenario: 'signed-out' });
  await signedOut.getByRole('alert').filter({ hasText: 'Sign in again to review suggestions.' }).waitFor();
  assert.equal(await signedOut.getByRole('status', { name: 'Signed out' }).textContent(), 'yes');

  // A locked page, or one that lost its connection, shows the suggestions but takes no decision.
  const locked = await open(t, { scenario: 'locked' });
  await card(locked, 'Plan for today').waitFor();
  assert.deepEqual(await locked.getByRole('article').getByRole('button').evaluateAll(buttons => buttons.map(button => button.disabled)), [true, true, true, true]);
  const page = await open(t);
  await card(page, 'Plan for today').waitFor();
  await page.evaluate(() => globalThis.setConnection());
  await page.waitForFunction(() => [...globalThis.document.querySelectorAll('article button')].every(button => button.disabled));
  await page.evaluate(() => globalThis.setConnection(2));
  await decide(card(page, 'Plan for today'), 'Approve');
  await page.getByRole('status').filter({ hasText: 'Suggestion approved.' }).waitFor();
});

// The same page in a computer's window, inside the app's desktop frame.
const desktops = [{ width: 1440, height: 900 }, { width: 1920, height: 1080 }];
const shot = (page, name) => process.env.KLAXON_SCREENSHOT_DIR ? page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, name) }) : undefined;

test('Next up shows one pick, why, its step, and shared holds without changing the plan', async t => {
  for (const desktop of [undefined, desktops[0]]) {
    const page = await open(t, { scenario: 'next', desktop, theme: desktop ? 'light' : 'dark' });
    const next = page.getByRole('region', { name: 'Next up' });
    const pick = next.getByRole('button', { name: /Review firmware startup logs/ });
    await pick.waitFor();
    assert.match(await pick.textContent(), /Compare startup timing with the released build/);
    assert.match(await pick.textContent(), /P1 · Due today/);
    await next.getByText('P1 on hold').waitFor();
    await pick.click();
    assert.equal(await page.evaluate(() => globalThis.openedTask), 'review');
    const second = next.getByRole('button', { name: /Confirm assembly dates/ });
    assert.equal(await second.count(), 0);
    await next.getByText('Queue and holds').click();
    await second.waitFor();
    await next.getByText(/Follow-up due · Waiting for board samples/).waitFor();
    await next.getByText('2 tasks share this wait').click();
    await next.getByRole('button', { name: 'P1 · Verify the first sample' }).waitFor();
    await next.getByRole('button', { name: /Verify the first sample/ }).click();
    assert.equal(await page.evaluate(() => globalThis.openedTask), 'a');
    await shot(page, desktop ? 'next-up-desktop.png' : 'next-up-phone.png');
    await page.evaluate(() => globalThis.updateNext({ eligibleCount: 0, recommendations: [], partial: true }));
    await next.getByText(/Partial list/).waitFor();
    await next.getByText(/No available work/).waitFor();
    assert.equal(await pick.count(), 0);
    await page.evaluate(() => globalThis.setConnection(null));
    await next.getByText(/Offline/).waitFor();
    await page.evaluate(() => globalThis.setConnection(2));
    await pick.waitFor();
    assert.deepEqual(await writes(page), []);
  }
});

test('Next up stays available when preferences fail and refreshes on a new planning day', async t => {
  const failed = await open(t, { scenario: 'next-prefs-error' });
  await failed.getByRole('alert').filter({ hasText: "Could not load today's briefing" }).waitFor();
  await failed.getByText('Review firmware startup logs').waitFor();
  const page = await open(t, { scenario: 'next' });
  await page.getByText('Review firmware startup logs').waitFor();
  await page.clock.setFixedTime(new Date('2026-12-03T06:00:01Z'));
  await page.evaluate(() => globalThis.document.dispatchEvent(new Event('visibilitychange')));
  await page.getByRole('status', { name: 'Reads' }).filter({ hasText: '2026-12-03' }).waitFor({ state: 'attached' });
  await page.getByText('Review firmware startup logs').waitFor();
  const requests = (await output(page, 'Reads')).filter(r => r.name === 'agenda:nextUp');
  assert.deepEqual(requests.map(r => r.args.localDate), ['2026-12-02', '2026-12-03']);
});

test('a failed queue read can retry independently and a long task fits the phone', async t => {
  const page = await open(t, { scenario: 'next-error' });
  const next = page.getByRole('region', { name: 'Next up' });
  await next.getByRole('button', {name: 'Try again'}).click();
  await next.getByText('Review firmware startup logs').waitFor();
  await page.setViewportSize({ width: 320, height: 700 });
  await page.evaluate(() => globalThis.updateNext({ recommendations: [
    { publicId: 'wide', title: 'x'.repeat(512), reasons: ['Ready'], priority: 'none' },
  ] }));
  await next.getByText('x'.repeat(512)).waitFor();
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 320);
  assert.deepEqual(await writes(page), []);
});

test('on a computer the page is a centred column with pointer-sized buttons, and the keyboard decides a suggestion', async t => {
  for (const desktop of desktops) for (const theme of ['dark', 'light']) {
    const tag = (desktop.width === 1440 ? '' : '-1920') + (theme === 'dark' ? '' : '-light');
    const page = await open(t, { desktop, theme });
    const today = card(page, 'Plan for today');
    await today.waitFor();
    const [x, , width] = await box(page.locator('section.dot'));
    assert.equal(width, 760);
    assert.equal(x + width / 2, desktop.width / 2);
    // The title and its line share a row; the briefing and the cards take the column.
    const [, titleY, , titleHeight] = await box(page.getByRole('heading', { level: 1 }));
    assert.ok((await box(page.locator('.kp-title p')))[1] < titleY + titleHeight);
    assert.equal((await box(page.getByRole('region', { name: 'Today\'s briefing' })))[2], 760);
    assert.equal((await box(today))[2], 760);
    // Pointer sizes: 28px buttons, a 44px last row.
    const approve = today.getByRole('button', { name: 'Approve' });
    assert.equal((await box(approve))[3], 28);
    assert.equal((await box(today.getByRole('button', { name: 'Reject' })))[3], 28);
    const row = page.getByRole('link', { name: /What Dot may do on its own/ });
    assert.equal((await box(row))[3], 44);
    // A full date fits the first column of a change.
    const carried = card(page, 'Carry two tasks to tomorrow');
    const when = carried.locator('.dot-when').first();
    assert.equal(await when.evaluate(element => element.scrollWidth <= element.clientWidth), true);
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), desktop.width);
    await shot(page, `dot-desktop${tag}.png`);

    // Hover: the row that leads somewhere, and the buttons. A card is not a button, so it stays as it is.
    const resting = (await style(row, 'background-color'))[0];
    await row.hover();
    assert.notEqual((await style(row, 'background-color'))[0], resting);
    const cardResting = (await style(today, 'background-color'))[0];
    const rejectResting = (await style(today.getByRole('button', { name: 'Reject' }), 'background-color'))[0];
    await today.getByRole('button', { name: 'Reject' }).hover();
    assert.notEqual((await style(today.getByRole('button', { name: 'Reject' }), 'background-color'))[0], rejectResting);
    assert.equal((await style(today, 'background-color'))[0], cardResting);
    await page.mouse.move(0, 0);

    // The keyboard walks the buttons in reading order, with a ring on each, and Enter decides.
    await page.getByRole('heading', { level: 1 }).focus();
    const order = [];
    for (let step = 0; step < 5; step++) {
      await page.keyboard.press('Tab');
      order.push(await page.evaluate(() => globalThis.document.activeElement.textContent.trim().slice(0, 12)));
    }
    assert.deepEqual(order, ['Approve', 'Reject', 'Approve', 'Reject', 'What Dot may']);
    await approve.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    assert.equal((await style(approve, 'outline-style'))[0], 'solid');
    if (theme === 'dark' && desktop.width === 1440) await shot(page, 'dot-desktop-focus.png');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => globalThis.document.activeElement?.textContent.trim() === 'Confirm approval');
    assert.deepEqual(await writes(page), []);
    await page.keyboard.press('Enter');
    await page.getByRole('status').filter({ hasText: 'Suggestion approved.' }).waitFor();
    assert.equal(await today.count(), 0);
    // The button left with its card; the focus is on the message about it, not lost.
    await page.waitForFunction(() => globalThis.document.activeElement?.textContent.trim() === 'Suggestion approved.');
    assert.deepEqual((await writes(page)).map(write => [write.name, write.args.publicId]), [['agentPlans:approve', 'plan-today']]);

    // Everything a plan can carry still fits the column.
    const detailed = await open(t, { desktop, theme, scenario: 'detailed' });
    await card(detailed, 'Plan for Fri, Dec 4').waitFor();
    assert.equal(await detailed.evaluate(() => globalThis.document.documentElement.scrollWidth), desktop.width);
    await shot(detailed, `dot-detailed-desktop${tag}.png`);

    // Nothing waiting: the message keeps the place of the list, between its heading and the last row.
    const empty = await open(t, { desktop, theme, scenario: 'empty' });
    const message = empty.getByText('Nothing waiting. Dot\'s suggestions show up here.');
    await message.waitFor();
    assert.equal((await box(message))[2], 760);
    assert.deepEqual(await style(message, 'text-align', 'border-top-style'), ['center', 'dashed']);
    await shot(empty, `dot-empty-desktop${tag}.png`);
  }
});

test('tracked work distinguishes run completion from task completion and flags old or unavailable observations', async t => {
  const page = await open(t, { scenario: 'next', at: '2026-12-02T14:00:00Z' });
  await page.getByRole('button', { name: /Review firmware startup logs/ }).waitFor();
  await page.evaluate(() => {
    globalThis.updateNext({ tracked: [
      { publicId: 'report', title: 'Measure thermal cycle', sessionUrl: 'https://app.t3.codes/threads/local/test', link: { publicId: 'a', revision: 2 } },
      { publicId: 'input', title: 'Inspect board', link: { publicId: 'b', revision: 2 } },
      { publicId: 'old', title: 'Check boot', link: { publicId: 'c', revision: 2 } },
      { publicId: 'down', title: 'Run tests', link: { publicId: 'd', revision: 2 } },
    ] });
  });
  const work = page.getByRole('region', { name: 'Work tracking' });
  await work.getByText('Waiting for the desktop to check T3').first().waitFor({ timeout: 3000 });
  await page.evaluate(() => {
    const checkedAt = Date.now();
    globalThis.updateWork('a', { state: 'completed', checkedAt: checkedAt - 3_600_000 });
    globalThis.updateWork('b', { state: 'needs_input', checkedAt });
    globalThis.updateWork('c', { state: 'running', checkedAt: checkedAt - 3_600_000 });
    globalThis.updateWork('d', { state: 'waiting', checkedAt, unavailableAt: checkedAt + 1 });
  });
  assert.match(await work.getByRole('button').first().textContent(), /Inspect board/);
  assert.equal((await output(page, 'Reads')).filter(read => read.name === 'agenda:nextUp').length, 1);
  await work.getByText(/Needs input/).waitFor();
  await work.getByText(/Last known.*Running/).waitFor();
  await work.getByText(/Unavailable.*Waiting/).waitFor();
  const session = work.getByRole('link', { name: 'Open T3 session for Measure thermal cycle' });
  assert.equal(await session.getAttribute('href'), 'https://app.t3.codes/threads/local/test');
  const result = work.getByRole('button', { name: /Measure thermal cycle/ });
  assert.match(await result.textContent(), /Ready for review/);
  assert.doesNotMatch(await result.textContent(), /Last known/);
  await page.evaluate(() => globalThis.updateWork('a', { state: 'running', checkedAt: Date.now() }));
  await result.getByText('Running', { exact: true }).waitFor();
  await result.click();
  assert.equal(await page.evaluate(() => globalThis.openedTask), 'report');
  assert.deepEqual(await writes(page), []);
});

test('Captain questions need an explicit choice and reset selection when the question changes', async t => {
  const page = await open(t, { scenario: 'next', at: now });
  await page.getByRole('button', { name: /Review firmware startup logs/ }).waitFor();
  await page.evaluate(() => globalThis.updateNext({ tracked: [
    { publicId: 'board', title: 'Inspect board', link: { publicId: 'b', revision: 2 } },
  ] }));
  await page.getByText('Waiting for the desktop to check T3').waitFor();
  const publish = (id, reply) => page.evaluate(({ id, reply }) => globalThis.updateWork('b', {
    state: 'needs_input', checkedAt: Date.now(), question: { id, text: 'Which revision?', choices: ['Rev A', 'Rev B'] }, reply,
  }), { id, reply });
  await publish('one');
  const card = page.getByRole('region', { name: 'Captain question' });
  const send = card.getByRole('button', { name: 'Send to Captain' });
  await card.getByText('Which revision?').waitFor();
  assert.ok(await send.isDisabled());
  await card.getByRole('button', { name: 'Rev A' }).click();
  assert.deepEqual(await writes(page), []);
  await publish('two');
  assert.ok(await send.isDisabled());
  await card.getByRole('button', { name: 'Rev B' }).click();
  await send.click();
  assert.deepEqual(await writes(page), [{ name: 'captainReplies:answer',
    args: { workspaceId: 'w', taskPublicId: 'board', questionId: 'two', choice: 'Rev B' } }]);
  await publish('two', { choice: 'Rev B', state: 'queued' });
  await card.getByText(/Waiting for your enabled desktop/).waitFor();
  assert.equal(await card.getByRole('button').count(), 0);
  await publish('two', { choice: 'Rev B', state: 'uncertain' });
  await card.getByText(/Delivery unconfirmed/).waitFor();
  await page.evaluate(() => globalThis.updateWork('b', { state: 'running', checkedAt: Date.now() }));
  await card.waitFor({ state: 'detached' });
});
