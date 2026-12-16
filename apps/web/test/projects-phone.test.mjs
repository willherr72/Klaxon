import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const origin = 'https://projects-phone.test';
const appPath = '/klaxon/';
// A Wednesday, so "Today", "Tomorrow" and "Dec 9" are the same on every run.
const time = '2026-12-02T10:00:00Z';
let browser;
let assets;

before(async () => {
  const scratch = await mkdtemp(join(webRoot, '.verification-projects-phone-'));
  try {
    await Promise.all([
      writeFile(join(scratch, 'index.html'), `<!doctype html><html lang="en"><head>
        <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Projects</title><style>body { margin: 0 }</style></head>
        <body><div id="app"></div><script type="module" src="./main.js"></script></body></html>`),
      writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
        import '../src/planner-shell/planner-shell.css';
        import Fixture from './Fixture.svelte';
        mount(Fixture, { target: document.querySelector('#app') });`),
      writeFile(join(scratch, 'Fixture.svelte'), `<script>
        import { getFunctionName } from 'convex/server';
        import { ConvexError } from 'convex/values';
        import { createDraftRecovery } from '../src/draft-recovery';
        import ProjectsPhone from '../src/projects/ProjectsPhone.svelte';
        const params = new URLSearchParams(location.search);
        const scenario = params.get('scenario') ?? 'data';
        const day = offset => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
        const project = (name, area, fields = {}) => ({ _id: 'p-' + name.split(' ')[0].toLowerCase(), publicId: name.split(' ')[0].toLowerCase(),
          workspaceId: 'w', name, area, rank: 0, revision: 2, ...fields });
        let projects = scenario === 'empty' ? [] : [
          project('Klaxon', 'Work', { revision: 4 }),
          // Areas are matched without regard to case or spaces, as the server classifies them.
          project('Maintenance', ' work '),
          project('Firmware release', 'Work'),
          project('House', 'Personal'),
          project('Taxes', 'Personal'),
          project('Old site', 'Work', { archivedAt: 10 }),
          ...(scenario === 'paged' ? [project('Reading list', undefined)] : []),
          // An area of the owner's own, and a project with no area at all.
          ...(scenario === 'areas' ? [project('Bike rebuild', 'Hobby'), project('Reading list', undefined)] : []),
          // Enough areas of the owner's own that the tabs no longer fit across a phone.
          ...(scenario === 'areas' && params.has('more-areas') ? [project('Food bank shifts', 'Volunteering'), project('Workbench', 'Woodworking')] : []),
        ];
        let sequence = 0;
        const task = (projectId, title, fields = {}) => ({ _id: 't' + ++sequence, publicId: 't' + sequence, projectId, title, status: 'ready',
          revision: 3, rank: sequence, ...fields });
        let tasks = [
          task('p-klaxon', 'Send weekly status', { status: 'done' }),
          task('p-klaxon', 'Fix CSV export dropping time zones', { status: 'in_progress', plannedDate: day(0) }),
          task('p-klaxon', 'Ship Klaxon 2.0.7 release', { plannedDate: day(1) }),
          task('p-klaxon', 'Write MergeLane migration notes'),
          task('p-klaxon', 'Document the busy-only calendar grant', { plannedDate: day(7) }),
          task('p-klaxon', 'IT approval for Klaxon in Microsoft Entra', { status: 'waiting', waitingPerson: 'IT' }),
          task('p-klaxon', 'Reply to beta feedback', { status: 'inbox' }),
          task('p-klaxon', 'Retired idea', { status: 'archived' }),
          task('p-maintenance', 'Rotate the signing key', { laneId: 'lane-week' }),
          task('p-maintenance', 'Update the runbook', { laneId: 'lane-later' }),
          task('p-maintenance', 'Check backup restore'),
          task('p-firmware', 'Draft Q1 test plan'),
          task('p-firmware', 'Book the test bench'),
          ...['Renew parking permit', 'Fix the gate latch', 'Order furnace filters', 'Call the roofer'].map(title => task('p-house', title)),
          task('p-taxes', 'File 2025 return', { status: 'done' }),
          task('p-old', 'Move the DNS records'),
          task('p-old', 'Export the old posts', { status: 'done' }),
        ];
        let lanes = [{ _id: 'lane-week', publicId: 'week', name: 'This week', rank: 0, projectId: 'p-maintenance' },
          { _id: 'lane-later', publicId: 'later', name: 'Later', rank: 1, projectId: 'p-maintenance' }];
        if (scenario === 'legacy') {
          lanes.push(...['Backlog', 'Todo', 'Next Up', 'blocked', 'in progress', 'in review', 'merging', 'done', 'in progress - cm', 'In Review - Cm']
            .map((name, rank) => ({ _id: 'import-' + rank, publicId: 'legacy-' + rank, name, rank, projectId: 'p-firmware' })));
        }
        // The paged scenario serves two rows at a time, as a workspace with more than one page of each would.
        const paged = (rows, cursor) => {
          if (scenario !== 'paged') return { page: rows, isDone: true, continueCursor: 'end' };
          const start = Number(cursor ?? 0);
          return { page: rows.slice(start, start + 2), isDone: start + 2 >= rows.length, continueCursor: String(start + 2) };
        };
        function read(name, args) {
          if (scenario === 'offline') return undefined;
          if (scenario === 'signed-out') return new ConvexError('UNAUTHENTICATED');
          if (name === 'planning:getPreferences') return { timezone: 'UTC', publicId: 'prefs', revision: 1 };
          if (name === 'projects:list') {
            if (scenario === 'error') return new ConvexError({ code: 'INTERNAL' });
            if (args.paginationOpts.numItems !== 50 || args.area !== undefined) throw new Error('Unexpected project page');
            return paged(projects, args.paginationOpts.cursor);
          }
          if (name === 'tasks:list') {
            if (args.filter.kind !== 'project' || args.paginationOpts.numItems !== 50) throw new Error('Unexpected task page');
            return paged(tasks.filter(row => row.projectId === args.filter.projectId), args.paginationOpts.cursor);
          }
          if (name === 'organization:lanes') return { lanes: lanes.filter(lane => lane.projectId === args.projectId), partial: false };
          throw new Error('Unexpected query ' + name);
        }
        const subscriptions = new Set();
        function deliver(subscription) {
          const value = read(subscription.name, subscription.args);
          if (value instanceof Error) subscription.fail(value);
          else if (value !== undefined) subscription.receive(value);
        }
        const publish = name => { for (const subscription of [...subscriptions]) if (!name || subscription.name === name) deliver(subscription); };
        let mutations = $state([]);
        let opened = $state('');
        let dirty = $state(false);
        let signedOut = $state(false);
        let signedIn = $state(true);
        let connected = $state(true);
        let connectionCount = $state(1);
        let unavailable = $state(0);
        // What was typed survives signing in again, as it does in the app.
        const recovery = createDraftRecovery(() => 'projects');
        let suspended;
        // The first reply to an operation is kept, so a retry of the same operation is answered without applying it twice.
        const operations = new Map();
        const writes = [];
        /** Each completion's task as it was, by the event that Undo names. */
        const completions = new Map();
        let loseNextResponse = false;
        let holdNextResponse = false;
        let releaseResponse;
        // After a reconnect, reads wait to be published one by one, as a slow workspace would answer them.
        let holdReads = false;
        const client = {
          connectionState: () => ({ isWebSocketConnected: connected, connectionCount }),
          onUpdate(query, args, receive, fail) {
            const subscription = { name: getFunctionName(query), args, receive, fail };
            subscriptions.add(subscription);
            queueMicrotask(() => { if (subscriptions.has(subscription) && !holdReads) deliver(subscription); });
            return Object.assign(() => subscriptions.delete(subscription), { getCurrentValue: () => undefined });
          },
          async mutation(fn, args) {
            const { command } = args;
            const name = getFunctionName(fn);
            mutations = [...mutations, { name, workspaceId: args.workspaceId, command }];
            writes.push([name, args]);
            const previous = operations.get(args.operationId);
            if (previous) {
              if (JSON.stringify(previous.args) !== JSON.stringify(args)) throw new Error('Retry changed the request');
              return previous.result;
            }
            if (scenario === 'rejected') throw new ConvexError({ code: 'REVISION_CONFLICT', currentRevision: 9 });
            if (name === 'activity:undo') {
              // Puts back the task that the named completion closed.
              const before = completions.get(args.eventId);
              if (!before) throw new ConvexError({ code: 'UNDO_UNAVAILABLE' });
              tasks = tasks.map(row => row.publicId === before.publicId ? { ...before, revision: row.revision + 1 } : row);
              publish();
              const result = { revision: 2 };
              operations.set(args.operationId, { args, result });
              return result;
            }
            const revise = (rows, patch) => rows.map(row => {
              if (row.publicId !== command.publicId) return row;
              if (row.revision !== command.expectedRevision) throw new ConvexError({ code: 'REVISION_CONFLICT', currentRevision: row.revision });
              // A cleared field is absent from the row, as the server stores it.
              const next = { ...row, ...patch, revision: row.revision + 1 };
              for (const key of Object.keys(patch)) if (patch[key] === null) delete next[key];
              return next;
            });
            if (name === 'organization:createLane') lanes = [...lanes, { _id: 'lane-' + args.name.toLowerCase(), publicId: args.publicId, name: args.name,
              rank: lanes.length, projectId: args.projectId }];
            else if (command.kind === 'project.create') projects = [...projects, { _id: 'p-created', publicId: command.publicId, workspaceId: 'w',
              name: command.name, area: command.area, rank: 0, revision: 1 }];
            else if (command.kind === 'project.update') projects = revise(projects, command.patch);
            else if (command.kind === 'project.archive') projects = revise(projects, { archivedAt: 20 });
            else if (command.kind === 'project.restore') projects = revise(projects, { archivedAt: null });
            else if (command.kind === 'task.create') tasks = [...tasks, task(command.projectId, command.title, { publicId: command.publicId, status: command.status })];
            else if (command.kind === 'task.update') {
              if (command.patch.status === 'done') completions.set('completed-' + command.publicId, tasks.find(row => row.publicId === command.publicId));
              tasks = revise(tasks, command.patch);
            } else throw new Error('Unexpected command ' + command.kind);
            publish();
            const result = { revision: 1, activityEventId: command?.patch?.status === 'done' ? 'completed-' + command.publicId : 'event',
              targetPublicId: command?.publicId ?? args.publicId };
            operations.set(args.operationId, { args, result });
            if (holdNextResponse) {
              holdNextResponse = false;
              await new Promise(resolve => { releaseResponse = resolve; });
            }
            if (loseNextResponse) {
              loseNextResponse = false;
              throw new Error('Response lost after commit');
            }
            return result;
          },
        };
        globalThis.fixture = { writes,
          disconnect() { connected = false; },
          // The socket reopens, and the workspace has yet to answer any read on it.
          reconnect() { holdReads = true; connectionCount++; connected = true; },
          publish(name) { holdReads = false; publish(name); },
          fail(name, code) { [...subscriptions].find(subscription => subscription.name === name).fail(code ? new ConvexError(code) : new Error('Read failed')); },
          changeStatus(publicId, status) { tasks = tasks.map(row => row.publicId === publicId ? { ...row, status, revision: row.revision + 1 } : row); publish(); },
          repeatTask(publicId) { tasks = tasks.map(row => row.publicId === publicId ? { ...row, repeat: 'weekly' } : row); publish(); },
          renameTask(publicId, title) { tasks = tasks.map(row => row.publicId === publicId ? { ...row, title, revision: row.revision + 1 } : row); },
          loseNextResponse() { loseNextResponse = true; },
          holdNextResponse() { holdNextResponse = true; },
          releaseResponse() { releaseResponse(); },
          resume() { recovery.restore(suspended); signedIn = true; },
          activeReads: () => [...subscriptions].map(subscription => subscription.name).sort() };
      </script>
      {#snippet content()}
        {#if signedIn}
          <ProjectsPhone {client} workspaceId="w" connectionCount={scenario === 'offline' || !connected ? undefined : connectionCount}
            disabled={scenario === 'read-only'} onOpenTask={id => opened = id} onDirtyChange={value => dirty = value}
            onUnauthenticated={() => { suspended = recovery.capture(); signedOut = true; signedIn = false; }}
            onWorkspaceUnavailable={() => unavailable++} />
        {/if}
      {/snippet}
      {#snippet outputs()}
        <div style="position: absolute; inset-block-start: 0; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%)">
          <output aria-label="Mutations">{JSON.stringify(mutations)}</output>
          <output aria-label="Opened task">{opened}</output>
          <output aria-label="Dirty">{dirty ? 'yes' : 'no'}</output>
          <output aria-label="Signed out">{signedOut ? 'yes' : 'no'}</output>
          <output aria-label="Unavailable">{unavailable}</output>
        </div>
      {/snippet}
      {#if params.get('frame') === 'desktop'}
        <!-- The app's desktop frame: the top bar on the window chrome and the page in the rounded panel. -->
        <div class="planner-shell" data-planner-theme={params.get('theme') ?? 'dark'}>
          <div class="planner-workspace">
            <header class="planner-header">
              <span class="planner-brand planner-header-brand">Klaxon</span>
              <div class="planner-topnav" style="flex: 1"><nav aria-label="Planner"><div class="planner-links">
                {#each ['Board', 'Projects', 'Calendar', 'Pull requests', 'Notes'] as name (name)}<a href={'#/' + name.toLowerCase()}>{name}</a>{/each}
              </div></nav></div>
            </header>
            <main class="planner-main"><div class="planner-view"><div class="planner-page">{@render content()}</div></div></main>
          </div>
          {@render outputs()}
        </div>
      {:else}
        <!-- The shell's content area: 16px around the page on phones, on the page background. -->
        <div class="planner-shell" data-planner-theme="dark" style="background: var(--planner-background); min-block-size: 100vh; box-sizing: border-box">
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

const desktop = { width: 1440, height: 900 };

async function open(t, scenario = 'data', viewport = { width: 390, height: 844 }, query = '', options = {}) {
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
  await page.clock.setFixedTime(new Date(time));
  await page.goto(`${origin}${appPath}?scenario=${scenario}${viewport.width > 800 ? '&frame=desktop' : ''}${query}`);
  return page;
}

const shot = (page, name) => process.env.KLAXON_SCREENSHOT_DIR
  ? page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, name) }) : undefined;
const control = (page, action, ...args) => page.evaluate(([name, rest]) => globalThis.fixture[name](...rest), [action, args]);
const sentWrites = page => page.evaluate(() => globalThis.fixture.writes);
/**
 * Signs in again. The closed page first steps back out of the history entries its open project and sheet held, a
 * moment after it goes; a person takes far longer than that to sign in, so the test waits for it too.
 */
async function resume(page) {
  await page.waitForTimeout(100);
  await control(page, 'resume');
}

const output = (page, name) => page.getByRole('status', { name }).textContent();
const mutations = async page => JSON.parse(await output(page, 'Mutations') || '[]');
/** Waits for an output, for values that settle a moment after the action that changes them. */
const settled = (page, name, value) => page.waitForFunction(([label, text]) =>
  globalThis.document.querySelector(`[aria-label="${label}"]`).textContent === text, [name, value]);
const focused = locator => locator.evaluate(element => globalThis.document.activeElement === element);
const card = (page, id) => page.locator(`[data-project="${id}"]`);
const areaTabs = page => page.getByRole('tablist', { name: 'Areas' });

/** A finger on a touch screen, moved from one point to another in even steps, through the browser's own touch input. */
async function touchDrag(page, from, to, steps = 10) {
  const cdp = await page.context().newCDPSession(page);
  const point = step => ({ x: from.x + (to.x - from.x) * step / steps, y: from.y + (to.y - from.y) * step / steps });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(0)] });
  for (let step = 1; step <= steps; step++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(step)] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
  await page.waitForTimeout(450);
}

/** Every `.kp-group` label with the titles under it, in page order. */
async function groups(page, item) {
  return page.locator('.kp-group').evaluateAll((labels, selector) => labels.map(label =>
    [label.textContent, [...label.nextElementSibling.querySelectorAll(selector)].map(element => element.textContent.trim())]), item);
}

async function openKlaxon(page) {
  await card(page, 'p-klaxon').getByText('6 open · 1 waiting').waitFor();
  await card(page, 'p-klaxon').click();
  await page.getByRole('heading', { level: 1, name: 'Klaxon' }).waitFor();
  await page.getByRole('button', { name: 'Fix CSV export dropping time zones', exact: true }).waitFor();
}

test('projects are listed by area with their open counts, and the same tabs as Tasks filter them', async t => {
  const page = await open(t);
  await page.getByRole('heading', { level: 1, name: 'Projects' }).waitFor();
  await card(page, 'p-taxes').getByText('Nothing open').waitFor();
  assert.equal(await page.locator('.kp-title p').textContent(), '5 projects');
  // The archived project is left out, and " work " counts as Work.
  assert.deepEqual(await groups(page, '.kp-nav'), [
    ['Work', ['K Klaxon 6 open · 1 waiting', 'M Maintenance 3 open', 'F Firmware release 2 open']],
    ['Personal', ['H House 4 open', 'T Taxes Nothing open']],
  ]);
  assert.equal(await page.getByRole('button', { name: 'Klaxon 6 open · 1 waiting' }).count(), 1);
  const header = await page.locator('.kp-title').boundingBox();
  const tabs = areaTabs(page);
  // No chips any more: the areas are the segmented tabs the Tasks page uses, with the same size and shape.
  assert.equal(await page.locator('.kp-chips, .kp-chip').count(), 0);
  assert.equal(await tabs.evaluate(element => element.classList.contains('kp-seg')), true);
  // The artboard's rhythm: title at 16px, the tabs at 76px, the first label at 134px and its first card at 162px, 56px tall.
  assert.deepEqual([header.x, header.y], [16, 16]);
  assert.deepEqual(await tabs.boundingBox().then(box => [box.x, box.y, box.width, box.height]), [16, 76, 358, 42]);
  assert.deepEqual(await page.locator('.kp-group').first().boundingBox().then(box => [box.y, box.height]), [134, 20]);
  assert.deepEqual(await card(page, 'p-klaxon').boundingBox(), { x: 16, y: 162, width: 358, height: 56 });
  assert.deepEqual(await page.getByRole('button', { name: 'New project' }).boundingBox(), { x: 334, y: 18, width: 44, height: 44 });
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'projects-phone.png') });

  assert.deepEqual(await tabs.getByRole('tab').evaluateAll(items => items.map(item => [item.textContent, item.ariaSelected])),
    [['All', 'true'], ['Work', 'false'], ['Personal', 'false']]);
  assert.equal(await page.getByRole('tabpanel').getAttribute('aria-labelledby'), await tabs.getByRole('tab', { name: 'All' }).getAttribute('id'));
  await tabs.getByRole('tab', { name: 'Personal' }).click();
  assert.deepEqual((await groups(page, '.kp-nav')).map(([label, items]) => [label, items.length]), [['Personal', 2]]);
  assert.equal(await tabs.getByRole('tab', { name: 'Personal' }).getAttribute('aria-selected'), 'true');
  await tabs.getByRole('tab', { name: 'Work' }).click();
  assert.deepEqual((await groups(page, '.kp-nav')).map(([label, items]) => [label, items.length]), [['Work', 3]]);
  // The arrow keys move between them, as on Tasks.
  await page.keyboard.press('ArrowRight');
  assert.deepEqual((await groups(page, '.kp-nav')).map(([label, items]) => [label, items.length]), [['Personal', 2]]);
  assert.equal(await focused(tabs.getByRole('tab', { name: 'Personal' })), true);
  await page.keyboard.press('ArrowLeft');
  // The filter is applied here, not by asking the server again: the count of all projects stays.
  assert.equal(await page.locator('.kp-title p').textContent(), '5 projects');
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
});

test('a project opens to its open tasks by status, and Back returns to its card', async t => {
  const page = await open(t);
  await openKlaxon(page);
  assert.equal(await focused(page.getByRole('heading', { level: 1, name: 'Klaxon' })), true);
  assert.equal(await page.locator('.kp-title p').textContent(), 'Work · 6 open · 1 waiting');
  // Done and archived tasks are left out; groups without tasks are not drawn.
  assert.deepEqual(await groups(page, '.kp-card-title'), [
    ['Inbox, 1', ['Reply to beta feedback']],
    ['Ready, 3', ['Ship Klaxon 2.0.7 release', 'Write MergeLane migration notes', 'Document the busy-only calendar grant']],
    ['In progress, 1', ['Fix CSV export dropping time zones']],
    ['Waiting, 1', ['IT approval for Klaxon in Microsoft Entra']],
  ]);
  const meta = title => page.locator('.kp-card', { hasText: title }).locator('.kp-meta span').evaluateAll(spans =>
    spans.map(span => [span.textContent, span.dataset.tone ?? '']));
  assert.deepEqual(await meta('Fix CSV export'), [['Planned Today', '']]);
  assert.deepEqual(await meta('Ship Klaxon'), [['Planned Tomorrow', '']]);
  assert.deepEqual(await meta('Document the busy-only'), [['Planned Dec 9', '']]);
  assert.deepEqual(await meta('IT approval'), [['Waiting on IT', 'warning']]);
  assert.equal(await page.locator('.kp-card', { hasText: 'Write MergeLane' }).locator('.kp-meta').count(), 0);
  // The artboard's rhythm: a 44px back row 8px from the top, the title at 56px. Add task waits at the bottom of the screen.
  const back = page.getByRole('button', { name: 'Back to Projects' });
  assert.deepEqual(await back.boundingBox(), { x: 4, y: 8, width: 44, height: 44 });
  assert.deepEqual(await page.getByRole('button', { name: 'Project options' }).boundingBox(), { x: 342, y: 8, width: 44, height: 44 });
  assert.deepEqual(await page.locator('.kp-title').boundingBox().then(box => [box.x, box.y, box.height]), [16, 56, 48]);
  assert.deepEqual(await page.locator('.kp-add').boundingBox(), { x: 16, y: 844 - 8 - 44, width: 358, height: 44 });
  // The phone's layout switch sits between the title and the first group.
  assert.equal(await page.locator('.kp-group').first().boundingBox().then(box => box.y), 174);
  // The round check is drawn at 22px and answers taps well outside it, as the shared class extends it.
  const check = page.getByRole('button', { name: 'Mark “Ship Klaxon 2.0.7 release” done' });
  const box = await check.boundingBox();
  assert.deepEqual([box.width, box.height], [22, 22]);
  assert.equal(await check.evaluate((element, [x, y]) => [-20, 20].every(offset => element === globalThis.document.elementFromPoint(x + offset, y + offset)),
    [box.x + 11, box.y + 11]), true);
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'project-phone.png') });

  await page.getByRole('button', { name: 'Ship Klaxon 2.0.7 release', exact: true }).click();
  assert.equal(await output(page, 'Opened task'), 't3');
  await back.click();
  await page.getByRole('heading', { level: 1, name: 'Projects' }).waitFor();
  assert.equal(await focused(card(page, 'p-klaxon')), true);
  assert.equal(await page.getByRole('heading', { level: 1 }).count(), 1);

  // Existing assignments are still available when explicitly grouping by custom lane.
  await card(page, 'p-maintenance').click();
  await page.getByRole('button', { name: 'Check backup restore', exact: true }).waitFor();
  assert.deepEqual(await groups(page, '.kp-card-title'), [['Ready, 3', ['Rotate the signing key', 'Update the runbook', 'Check backup restore']]]);
  await page.getByRole('combobox', { name: 'Group by' }).selectOption('lanes');
  assert.deepEqual(await groups(page, '.kp-card-title'), [
    ['No lane', ['Check backup restore']], ['This week', ['Rotate the signing key']], ['Later', ['Update the runbook']],
  ]);
  await page.getByRole('button', { name: 'Back to Projects' }).click();
  await card(page, 'p-taxes').click();
  await page.getByText('No open tasks in this project.').waitFor();
  assert.equal(await page.locator('.kp-title p').textContent(), 'Personal · Nothing open');
});

test('the back button closes a sheet, then the open project, and only then leaves Projects', async t => {
  const page = await open(t);
  const address = page.url();
  await openKlaxon(page);
  await page.getByRole('button', { name: 'Project options' }).click();
  const sheet = page.getByRole('dialog');
  await sheet.waitFor();
  await page.goBack();
  await sheet.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { level: 1, name: 'Klaxon' }).waitFor();
  // The sheet hands focus back to the button that opened it.
  await page.waitForFunction(() => globalThis.document.activeElement?.getAttribute('aria-label') === 'Project options');
  await page.goBack();
  await page.getByRole('heading', { level: 1, name: 'Projects' }).waitFor();
  // Focus returns to the project's card a moment after the list is drawn.
  await page.waitForFunction(() => globalThis.document.activeElement?.getAttribute('data-project') === 'p-klaxon');
  assert.equal(page.url(), address);
});

test('completing a task and adding one send task commands for the open project', async t => {
  const page = await open(t);
  await openKlaxon(page);
  await page.getByRole('button', { name: 'Mark “Write MergeLane migration notes” done' }).click();
  await page.getByText('Completed “Write MergeLane migration notes”').first().waitFor();
  assert.equal(await page.getByRole('button', { name: 'Write MergeLane migration notes', exact: true }).count(), 0);
  assert.equal(await page.locator('.kp-title p').textContent(), 'Work · 5 open · 1 waiting');

  const field = page.getByRole('textbox', { name: 'Add a task to Klaxon' });
  assert.equal(await field.getAttribute('placeholder'), 'Add task');
  await field.fill('Call the dentist');
  await settled(page, 'Dirty', 'yes');
  await field.press('Enter');
  await page.getByRole('button', { name: 'Call the dentist', exact: true }).waitFor();
  // The field empties and keeps focus, ready for the next task.
  assert.equal(await field.inputValue(), '');
  assert.equal(await focused(field), true);
  await settled(page, 'Dirty', 'no');
  assert.deepEqual((await groups(page, '.kp-card-title'))[1], ['Ready, 3',
    ['Ship Klaxon 2.0.7 release', 'Document the busy-only calendar grant', 'Call the dentist']]);
  // Blank text adds nothing.
  await field.fill('   ');
  await field.press('Enter');

  const sent = await mutations(page);
  assert.deepEqual(sent.map(entry => [entry.name, entry.workspaceId]), [['tasks:apply', 'w'], ['tasks:apply', 'w']]);
  assert.deepEqual(sent[0].command, { kind: 'task.update', publicId: 't4', expectedRevision: 3, patch: { status: 'done' } });
  assert.match(sent[1].command.publicId, /^[0-9a-f-]{36}$/);
  assert.deepEqual({ ...sent[1].command, publicId: '' },
    { kind: 'task.create', publicId: '', title: 'Call the dentist', status: 'ready', projectId: 'p-klaxon' });
});

test('completing a task offers Undo, which puts it back; completing a repeating task offers none', async t => {
  const page = await open(t);
  await openKlaxon(page);
  const toast = page.getByRole('group', { name: 'Notification' });
  const check = page.getByRole('button', { name: 'Mark “Write MergeLane migration notes” done' });
  await check.focus();
  await page.keyboard.press('Enter');
  await toast.getByText('Completed “Write MergeLane migration notes”').first().waitFor();
  // Screen readers also hear that Undo is there.
  await page.getByRole('status').filter({ hasText: 'Completed “Write MergeLane migration notes”. Undo is available.' }).waitFor({ state: 'attached' });
  assert.equal(await page.getByRole('button', { name: 'Write MergeLane migration notes', exact: true }).count(), 0);
  await shot(page, 'projects-undo.png');
  await toast.getByRole('button', { name: 'Undo', exact: true }).click();
  await toast.getByText('Put “Write MergeLane migration notes” back').first().waitFor();
  // The task is back in its group, and the keyboard is back on its check.
  await page.getByRole('button', { name: 'Write MergeLane migration notes', exact: true }).waitFor();
  assert.equal(await focused(check), true);
  assert.equal(await page.locator('.kp-title p').textContent(), 'Work · 6 open · 1 waiting');
  const writes = await sentWrites(page);
  assert.deepEqual(writes.map(([name]) => name), ['tasks:apply', 'activity:undo']);
  assert.match(writes[1][1].operationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual({ ...writes[1][1], operationId: '' }, { workspaceId: 'w', eventId: 'completed-t4', expectedRevision: 1, operationId: '' });

  // Ctrl+Z undoes the completion on offer.
  await page.getByRole('button', { name: 'Mark “Ship Klaxon 2.0.7 release” done' }).click();
  await toast.getByText('Completed “Ship Klaxon 2.0.7 release”').first().waitFor();
  await page.keyboard.press('Control+z');
  await toast.getByText('Put “Ship Klaxon 2.0.7 release” back').first().waitFor();

  // Completing a repeating task also adds its next occurrence, which Undo would not take back, so none is offered.
  await control(page, 'repeatTask', 't4');
  await check.click();
  await toast.getByText('Completed “Write MergeLane migration notes”. The next occurrence was added.').first().waitFor();
  assert.equal(await toast.getByRole('button', { name: 'Undo', exact: true }).count(), 0);
});

test('text left in Add task holds the app back only while its project is open', async t => {
  const page = await open(t);
  await openKlaxon(page);
  const field = page.getByRole('textbox', { name: 'Add a task to Klaxon' });
  await field.fill('Half a thought');
  await settled(page, 'Dirty', 'yes');
  // Back on the list nothing shows the text, so nothing holds the app on this page.
  await page.getByRole('button', { name: 'Back to Projects' }).click();
  await card(page, 'p-klaxon').waitFor();
  await settled(page, 'Dirty', 'no');
  // The text is still there when the project is opened again, and counts again.
  await openKlaxon(page);
  assert.equal(await field.inputValue(), 'Half a thought');
  await settled(page, 'Dirty', 'yes');
  assert.deepEqual(await mutations(page), []);
});

test('New project opens a sheet that creates a project in the chosen area', async t => {
  const page = await open(t);
  const add = page.getByRole('button', { name: 'New project' });
  await card(page, 'p-klaxon').waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  await areaTabs(page).getByRole('tab', { name: 'Work' }).click();
  await add.click();
  const sheet = page.getByRole('dialog', { name: 'New project' });
  const name = sheet.getByRole('textbox', { name: 'Name' });
  await name.waitFor();
  assert.equal(await focused(name), true);
  // The sheet sits on the bottom edge, full width.
  const box = await sheet.boundingBox();
  assert.ok(box.y > 0 && Math.round(box.y + box.height) === 844 && box.width === 390, `sheet at ${JSON.stringify(box)}`);
  const create = sheet.getByRole('button', { name: 'Create' });
  assert.equal(await create.isDisabled(), true);
  // The area starts on the one being shown.
  const area = sheet.getByRole('group', { name: 'Area' });
  assert.equal(await area.getByRole('button', { name: 'Work' }).getAttribute('aria-pressed'), 'true');

  // Escape, Close and a tap on the dimmed page all dismiss it, discard the text and return focus.
  await name.fill('Garden');
  await settled(page, 'Dirty', 'yes');
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal(await focused(add), true);
  await settled(page, 'Dirty', 'no');
  await add.click();
  assert.equal(await name.inputValue(), '');
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  assert.equal(await page.getByRole('dialog').count(), 0);
  await add.click();
  await sheet.waitFor();
  await page.mouse.click(195, 20);
  assert.equal(await page.getByRole('dialog').count(), 0);

  await add.click();
  await name.fill('  Garden  ');
  await area.getByRole('button', { name: 'Personal' }).click();
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'projects-phone-new.png') });
  await create.click();
  await page.getByText('Created “Garden”').first().waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  const sent = await mutations(page);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].name, 'tasks:apply');
  assert.match(sent[0].command.publicId, /^[0-9a-f-]{36}$/);
  assert.deepEqual({ ...sent[0].command, publicId: '' }, { kind: 'project.create', publicId: '', name: 'Garden', area: 'Personal' });
  // The Work filter would hide the new Personal project, so the list shows every area again.
  assert.equal(await areaTabs(page).getByRole('tab', { name: 'All' }).getAttribute('aria-selected'), 'true');
  await card(page, 'p-created').getByText('Nothing open').waitFor();
  assert.equal(await page.locator('.kp-title p').textContent(), '6 projects');
});

test('Project options renames, moves and archives the open project', async t => {
  const page = await open(t);
  await openKlaxon(page);
  const options = page.getByRole('button', { name: 'Project options' });
  const sheet = page.getByRole('dialog', { name: 'Project options' });
  await options.click();
  const name = sheet.getByRole('textbox', { name: 'Name' });
  assert.equal(await name.inputValue(), 'Klaxon');
  const save = sheet.getByRole('button', { name: 'Save' });
  assert.equal(await save.isDisabled(), true);
  await name.fill('Klaxon 2');
  await save.click();
  await page.getByText('Renamed to “Klaxon 2”').first().waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal(await focused(options), true);
  await page.getByRole('heading', { level: 1, name: 'Klaxon 2' }).waitFor();

  await options.click();
  const area = sheet.getByRole('group', { name: 'Area' });
  assert.equal(await area.getByRole('button', { name: 'Work' }).getAttribute('aria-pressed'), 'true');
  await area.getByRole('button', { name: 'Personal' }).click();
  await page.getByText('Moved “Klaxon 2” to Personal').first().waitFor();
  await page.locator('.kp-title p', { hasText: 'Personal · 6 open · 1 waiting' }).waitFor();

  // Archiving asks first, and Cancel backs out.
  await options.click();
  await sheet.getByRole('button', { name: 'Archive project' }).click();
  await sheet.getByText('Archive “Klaxon 2”? It leaves this list. Its tasks are kept.').waitFor();
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'project-phone-options.png') });
  assert.equal(await focused(sheet.getByRole('button', { name: 'Archive', exact: true })), true);
  await sheet.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await focused(sheet.getByRole('button', { name: 'Archive project' })), true);
  assert.equal((await mutations(page)).length, 2);
  await sheet.getByRole('button', { name: 'Archive project' }).click();
  await sheet.getByRole('button', { name: 'Archive', exact: true }).click();
  await page.getByText('Archived “Klaxon 2”').first().waitFor();
  // Back on the list, without the project, with focus on the title.
  const title = page.getByRole('heading', { level: 1, name: 'Projects' });
  await title.waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal(await card(page, 'p-klaxon').count(), 0);
  assert.equal(await page.locator('.kp-title p').textContent(), '4 projects');
  await page.waitForFunction(() => globalThis.document.activeElement?.id === 'projects-heading');

  assert.deepEqual((await mutations(page)).map(entry => entry.command), [
    { kind: 'project.update', publicId: 'klaxon', expectedRevision: 4, patch: { name: 'Klaxon 2' } },
    { kind: 'project.update', publicId: 'klaxon', expectedRevision: 5, patch: { area: 'Personal' } },
    { kind: 'project.archive', publicId: 'klaxon', expectedRevision: 6 },
  ]);
});

test('a rejected change is explained where it was made', async t => {
  const page = await open(t, 'rejected');
  await openKlaxon(page);
  await page.getByRole('button', { name: 'Mark “Ship Klaxon 2.0.7 release” done' }).click();
  await page.getByRole('alert').filter({ hasText: 'This changed on another device. Try again.' }).waitFor();
  await page.getByRole('button', { name: 'Dismiss notification' }).click();
  // A toast would sit under the sheet, so the sheet reports its own failures and stays open with the text.
  await page.getByRole('button', { name: 'Project options' }).click();
  const sheet = page.getByRole('dialog', { name: 'Project options' });
  await sheet.getByRole('textbox', { name: 'Name' }).fill('Renamed');
  await sheet.getByRole('button', { name: 'Save' }).click();
  await sheet.getByRole('alert').filter({ hasText: 'This changed on another device. Try again.' }).waitFor();
  assert.equal(await sheet.getByRole('textbox', { name: 'Name' }).inputValue(), 'Renamed');
});

test('more projects and more of a project’s tasks load by themselves at the end of the list', async t => {
  const page = await open(t, 'paged');
  // Two to a page, and the list fits on the screen: each next page loads by itself until there are no more.
  await card(page, 'p-reading').getByText('Nothing open').waitFor();
  assert.equal(await page.locator('[data-project]').count(), 6);
  assert.equal(await page.locator('.kp-title p').textContent(), '6 projects');
  assert.equal(await page.getByRole('button', { name: 'Show more' }).count(), 0);
  assert.equal(await page.getByRole('status').filter({ hasText: 'Loading…' }).count(), 0);
  assert.deepEqual((await groups(page, '.kp-nav')).map(([label, items]) => [label, items.length]), [['Work', 3], ['Personal', 2], ['Other', 1]]);
  await areaTabs(page).getByRole('tab', { name: 'Work' }).click();
  assert.equal(await card(page, 'p-reading').count(), 0);

  await card(page, 'p-klaxon').click();
  await page.getByRole('button', { name: 'Reply to beta feedback', exact: true }).waitFor();
  await page.locator('.kp-title p', { hasText: 'Work · 6 open · 1 waiting' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Show more' }).count(), 0);
});

test('loading, offline, empty, read-only and failed states say what is happening', async t => {
  const offline = await open(t, 'offline');
  await offline.getByRole('status').filter({ hasText: 'Offline. Projects load when you reconnect.' }).waitFor();
  assert.equal(await offline.getByRole('button', { name: 'New project' }).isDisabled(), true);

  const empty = await open(t, 'empty');
  await empty.getByText('No projects yet.').waitFor();
  assert.equal(await empty.locator('.kp-title p').textContent(), 'No projects');
  assert.equal(await empty.getByRole('button', { name: 'New project' }).isEnabled(), true);

  const failed = await open(t, 'error');
  await failed.getByRole('alert').filter({ hasText: 'Could not load projects.' }).waitFor();
  assert.equal(await failed.getByText('Loading projects…').count(), 0);

  const signedOut = await open(t, 'signed-out');
  await signedOut.waitForFunction(() => globalThis.document.querySelector('[aria-label="Signed out"]').textContent === 'yes');

  // A locked page still reads and opens tasks; nothing on it writes.
  const readOnly = await open(t, 'read-only');
  assert.equal(await readOnly.getByRole('button', { name: 'New project' }).isDisabled(), true);
  await openKlaxon(readOnly);
  assert.equal(await readOnly.getByRole('button', { name: 'Project options' }).isDisabled(), true);
  assert.equal(await readOnly.getByRole('textbox', { name: 'Add a task to Klaxon' }).isDisabled(), true);
  assert.equal(await readOnly.getByRole('button', { name: 'Mark “Ship Klaxon 2.0.7 release” done' }).isDisabled(), true);
  await readOnly.getByRole('button', { name: 'Ship Klaxon 2.0.7 release', exact: true }).click();
  assert.equal(await output(readOnly, 'Opened task'), 't3');
  assert.deepEqual(await mutations(readOnly), []);
});

test('archived projects are listed on request, open read-only and can be restored', async t => {
  const page = await open(t);
  await card(page, 'p-klaxon').waitFor();
  assert.equal(await card(page, 'p-old').count(), 0);
  const toggle = page.getByRole('button', { name: 'Show archived' });
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
  await toggle.click();
  // Archived projects have their own group at the end, and are counted only once they are shown.
  assert.deepEqual((await groups(page, '.kp-nav')).at(-1), ['Archived', ['O Old site Archived · 1 open']]);
  assert.equal(await page.locator('.kp-title p').textContent(), '5 projects');
  // The area tabs filter them too.
  await areaTabs(page).getByRole('tab', { name: 'Personal' }).click();
  assert.equal(await card(page, 'p-old').count(), 0);
  await areaTabs(page).getByRole('tab', { name: 'All' }).click();

  await card(page, 'p-old').click();
  await page.getByRole('heading', { level: 1, name: 'Old site' }).waitFor();
  assert.equal(await page.locator('.kp-title p').textContent(), 'Work · Archived · 1 open');
  await page.getByText('This project is archived. Restore it to add tasks, add lanes or move its tasks.').waitFor();
  // Nothing in an archived project is changed from here: no Add task, and its tasks cannot be completed.
  assert.equal(await page.getByRole('textbox', { name: 'Add a task to Old site' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Mark “Move the DNS records” done' }).isDisabled(), true);
  await shot(page, 'project-phone-archived.png');
  // Its options offer Restore in place of Archive, and no lanes.
  await page.getByRole('button', { name: 'Project options' }).click();
  const sheet = page.getByRole('dialog', { name: 'Project options' });
  assert.equal(await sheet.getByRole('button', { name: 'Archive project' }).count(), 0);
  assert.equal(await sheet.getByRole('button', { name: 'Add task to this project' }).count(), 0);
  assert.equal(await sheet.getByRole('textbox', { name: 'New lane' }).count(), 0);
  await sheet.getByRole('button', { name: 'Restore project' }).waitFor();
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();

  await page.getByRole('button', { name: 'Restore project' }).click();
  await page.getByText('Restored “Old site”').first().waitFor();
  await page.getByRole('textbox', { name: 'Add a task to Old site' }).waitFor();
  assert.equal(await page.locator('.kp-title p').textContent(), 'Work · 1 open');
  assert.deepEqual((await mutations(page)).map(entry => entry.command), [{ kind: 'project.restore', publicId: 'old', expectedRevision: 2 }]);
  await page.getByRole('button', { name: 'Back to Projects' }).click();
  assert.equal(await page.locator('.kp-title p').textContent(), '6 projects');
  assert.equal(await page.getByRole('button', { name: 'Show archived' }).count(), 0);
});

test('a project can sit in an area of its own, or in none', async t => {
  const page = await open(t, 'areas');
  await card(page, 'p-bike').waitFor();
  // Outside Work and Personal a project is listed under Other, with its own area before its counts.
  assert.deepEqual((await groups(page, '.kp-nav')).at(-1), ['Other', ['B Bike rebuild Hobby · Nothing open', 'R Reading list Nothing open']]);
  // An area of the owner's own is a tab of its own, after Work and Personal.
  const tabs = areaTabs(page);
  assert.deepEqual(await tabs.getByRole('tab').allTextContents(), ['All', 'Work', 'Personal', 'Hobby']);
  await tabs.getByRole('tab', { name: 'Hobby' }).click();
  assert.deepEqual(await groups(page, '.kp-nav'), [['Hobby', ['B Bike rebuild Hobby · Nothing open']]]);
  await tabs.getByRole('tab', { name: 'All' }).click();

  // A new project takes Work, Personal or an area that is typed.
  await page.getByRole('button', { name: 'New project' }).click();
  const create = page.getByRole('dialog', { name: 'New project' });
  await create.getByRole('textbox', { name: 'Name', exact: true }).fill('Garden');
  assert.equal(await create.getByRole('textbox', { name: 'Other area' }).count(), 0);
  await create.getByRole('group', { name: 'Area' }).getByRole('button', { name: 'Other' }).click();
  await create.getByRole('textbox', { name: 'Other area' }).fill(' Outdoors ');
  await create.getByRole('button', { name: 'Create' }).click();
  await page.getByText('Created “Garden”').first().waitFor();
  assert.deepEqual({ ...(await mutations(page))[0].command, publicId: '' }, { kind: 'project.create', publicId: '', name: 'Garden', area: 'Outdoors' });

  // An existing project moves to a typed area, and back to none.
  await card(page, 'p-bike').click();
  await page.getByRole('heading', { level: 1, name: 'Bike rebuild' }).waitFor();
  assert.equal(await page.locator('.kp-title p').textContent(), 'Hobby · Nothing open');
  const options = page.getByRole('button', { name: 'Project options' });
  const sheet = page.getByRole('dialog', { name: 'Project options' });
  await options.click();
  const area = sheet.getByRole('group', { name: 'Area' });
  assert.equal(await area.getByRole('button', { name: 'Other' }).getAttribute('aria-pressed'), 'true');
  const other = sheet.getByRole('textbox', { name: 'Other area' });
  assert.equal(await other.inputValue(), 'Hobby');
  const saveArea = sheet.getByRole('button', { name: 'Save area' });
  assert.equal(await saveArea.isDisabled(), true);
  await other.fill('Workshop');
  await settled(page, 'Dirty', 'yes');
  await saveArea.click();
  await page.getByText('Moved “Bike rebuild” to Workshop').first().waitFor();
  await page.locator('.kp-title p', { hasText: 'Workshop · Nothing open' }).waitFor();
  await options.click();
  await other.fill('');
  await saveArea.click();
  await page.getByText('Took “Bike rebuild” out of its area').first().waitFor();
  await page.locator('.kp-title p', { hasText: /^Nothing open$/ }).waitFor();
  // Work and Personal stay one tap away.
  await options.click();
  await area.getByRole('button', { name: 'Work' }).click();
  await page.getByText('Moved “Bike rebuild” to Work').first().waitFor();
  assert.deepEqual((await mutations(page)).slice(1).map(entry => entry.command.patch), [{ area: 'Workshop' }, { area: null }, { area: 'Work' }]);
});

test('lanes are added from Project options, and a task moves between them from its card', async t => {
  const page = await open(t);
  await card(page, 'p-maintenance').click();
  await page.getByRole('button', { name: 'Check backup restore', exact: true }).waitFor();
  // A phone offers List and Timeline. Board belongs to a computer.
  assert.deepEqual(await page.getByRole('group', { name: 'Layout' }).getByRole('button').allTextContents(), ['List', 'Timeline']);
  const options = page.getByRole('button', { name: 'Project options' });
  const sheet = page.getByRole('dialog', { name: 'Project options' });
  await options.click();
  assert.deepEqual(await sheet.getByRole('list', { name: 'Lanes' }).getByRole('listitem').allTextContents(), ['This week', 'Later']);
  // The project's ID can be read and copied, not changed.
  const id = sheet.getByRole('textbox', { name: 'Project ID' });
  assert.equal(await id.inputValue(), 'maintenance');
  assert.equal(await id.isEditable(), false);
  const lane = sheet.getByRole('textbox', { name: 'New lane' });
  const add = sheet.getByRole('button', { name: 'Add lane' });
  assert.equal(await add.isDisabled(), true);
  await lane.fill('  Blocked ');
  await settled(page, 'Dirty', 'yes');
  await shot(page, 'project-phone-lanes.png');
  await add.click();
  // The sheet stays open with the field empty and focused, for the next lane.
  await sheet.getByRole('list', { name: 'Lanes' }).getByText('Blocked', { exact: true }).waitFor();
  assert.equal(await lane.inputValue(), '');
  await page.waitForFunction(() => globalThis.document.activeElement?.getAttribute('placeholder') === 'New lane');
  await settled(page, 'Dirty', 'no');
  const [created] = await sentWrites(page);
  assert.equal(created[0], 'organization:createLane');
  assert.match(created[1].publicId, /^[0-9a-f-]{36}$/);
  assert.deepEqual({ ...created[1], publicId: '', operationId: '' }, { workspaceId: 'w', operationId: '', projectId: 'p-maintenance', name: 'Blocked', publicId: '' });
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  // The sheet hands focus back to the button that opened it.
  await page.waitForFunction(() => globalThis.document.activeElement?.getAttribute('aria-label') === 'Project options');
  // The new lane is drawn while it is empty.
  assert.deepEqual(await groups(page, '.kp-card-title'), [
    ['No lane', ['Check backup restore']], ['This week', ['Rotate the signing key']], ['Later', ['Update the runbook']], ['Blocked', []]]);
  await page.locator('.projects-none').waitFor();

  // Each card names its lane in a control that moves it.
  const move = page.getByRole('combobox', { name: 'Move “Check backup restore” to lane' });
  assert.equal(await move.inputValue(), '');
  assert.deepEqual(await move.locator('option').allTextContents(), ['No lane', 'This week', 'Later', 'Blocked']);
  assert.ok((await move.boundingBox()).height >= 36, 'a phone gets a touch-sized control');
  await move.focus();
  await move.selectOption({ label: 'Blocked' });
  await page.getByText('Moved “Check backup restore” to Blocked').first().waitFor();
  assert.deepEqual((await groups(page, '.kp-card-title')).at(-1), ['Blocked', ['Check backup restore']]);
  // The card was drawn again in its new lane; focus follows its control.
  await page.waitForFunction(() => globalThis.document.activeElement?.getAttribute('aria-label') === 'Move “Check backup restore” to lane');
  await page.getByRole('combobox', { name: 'Move “Rotate the signing key” to lane' }).selectOption({ label: 'No lane' });
  await page.getByText('Took “Rotate the signing key” out of its lane').first().waitFor();
  assert.deepEqual((await mutations(page)).slice(1).map(entry => entry.command), [
    { kind: 'task.update', publicId: 't11', expectedRevision: 3, patch: { laneId: 'lane-blocked' } },
    { kind: 'task.update', publicId: 't9', expectedRevision: 3, patch: { laneId: null } }]);
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
});

test('finished tasks are shown on request', async t => {
  const page = await open(t);
  await openKlaxon(page);
  const toggle = page.getByRole('button', { name: 'Show finished tasks' });
  await toggle.click();
  assert.deepEqual((await groups(page, '.kp-card-title')).slice(-2), [['Done, 1', ['Send weekly status']], ['Archived, 1', ['Retired idea']]]);
  const finished = page.getByRole('list', { name: /^(Done|Archived)$/ });
  // A finished task opens like any other, and has no check to press.
  assert.equal(await finished.getByRole('button').count(), 3);
  assert.equal(await finished.getByRole('button', { name: /^Mark/ }).count(), 0);
  assert.equal(await finished.getByRole('button', { name: 'Quick edit for Send weekly status' }).count(), 1);
  assert.equal(await finished.getByRole('button', { name: 'Quick edit for Retired idea' }).count(), 0);
  await finished.getByRole('button', { name: 'Send weekly status', exact: true }).click();
  assert.equal(await output(page, 'Opened task'), 't1');
  await page.getByRole('button', { name: 'Hide finished tasks' }).click();
  assert.equal(await finished.count(), 0);
  assert.deepEqual(await mutations(page), []);
});

test('on a computer Projects is a centred column with pointer-sized controls and its sheet as a dialog', async t => {
  const page = await open(t, 'data', desktop);
  await card(page, 'p-taxes').getByText('Nothing open').waitFor();
  const column = await page.locator('.projects').boundingBox();
  assert.equal(column.width, 760);
  assert.equal(Math.round(column.x), Math.round((await page.locator('.planner-main').boundingBox()).x + ((await page.locator('.planner-main').boundingBox()).width - 760) / 2));
  assert.deepEqual(await page.getByRole('button', { name: 'New project' }).boundingBox().then(box => [box.width, box.height]), [28, 28]);
  assert.equal((await card(page, 'p-klaxon').boundingBox()).height, 48);
  assert.equal((await areaTabs(page).getByRole('tab', { name: 'All' }).boundingBox()).height, 26);
  // The window is the frame: the document has nowhere to scroll.
  assert.deepEqual(await page.evaluate(() => [globalThis.document.documentElement.scrollHeight, globalThis.document.documentElement.scrollWidth]), [900, 1440]);
  await shot(page, 'projects-desktop.png');

  await page.getByRole('button', { name: 'New project' }).click();
  const sheet = page.getByRole('dialog', { name: 'New project' });
  const box = await sheet.boundingBox();
  // In the middle of the window, not on its bottom edge.
  assert.equal(box.width, 480);
  assert.equal(Math.round(box.x), 480);
  assert.ok(box.y > 100 && box.y + box.height < 800, `dialog at ${JSON.stringify(box)}`);
  assert.equal((await sheet.getByRole('textbox', { name: 'Name', exact: true }).boundingBox()).height, 32);
  await shot(page, 'projects-desktop-new.png');
  await page.keyboard.press('Escape');

  await openKlaxon(page);
  assert.deepEqual(await page.getByRole('button', { name: 'Back to Projects' }).boundingBox().then(box => [box.width, box.height]), [28, 28]);
  const check = await page.getByRole('button', { name: 'Mark “Ship Klaxon 2.0.7 release” done' }).boundingBox();
  assert.deepEqual([check.width, check.height], [18, 18]);
  assert.equal((await page.locator('.kp-add').boundingBox()).height, 36);
  assert.equal(await page.locator('.kp-card-title').first().evaluate(element => globalThis.getComputedStyle(element).fontSize), '14px');
  // Every project has a status board, even without custom lanes.
  assert.equal(await page.getByRole('group', { name: 'Layout' }).count(), 1);
  assert.equal(await page.getByRole('combobox', { name: 'Group by' }).count(), 0);
  await shot(page, 'project-desktop.png');
  await page.getByRole('button', { name: 'Project options' }).click();
  await page.getByRole('dialog', { name: 'Project options' }).getByRole('textbox', { name: 'Project ID' }).waitFor();
  await shot(page, 'project-desktop-options.png');
});

test('Timeline keeps ordinary undated tasks, drafts and custom lanes without inventing a schedule', async t => {
  const page = await open(t, 'data', desktop);
  await card(page, 'p-maintenance').click();
  const layout = page.getByRole('group', { name: 'Layout' });
  const by = page.getByRole('combobox', { name: 'Group by' });
  await by.selectOption('lanes');
  await page.getByRole('textbox', { name: 'Add a task to Maintenance' }).fill('Draft task');
  await layout.getByRole('button', { name: 'Timeline' }).click();
  const view = page.getByRole('region', { name: 'Project timeline' });
  await view.getByText('No dependencies recorded for these tasks.').waitFor();
  assert.equal(await view.locator('.track, .after, .gate').count(), 0);
  assert.equal(await view.getByRole('button').count(), 3);
  assert.deepEqual(await view.locator('.details').allTextContents(), ['This week', 'Later', 'Unassigned']);
  await view.getByRole('button', { name: /Check backup restore/ }).click();
  assert.equal(await output(page, 'Opened task'), 't11');
  await layout.getByRole('button', { name: 'List' }).click();
  assert.equal(await by.inputValue(), 'lanes');
  assert.equal(await page.getByRole('textbox', { name: 'Add a task to Maintenance' }).inputValue(), 'Draft task');
  await layout.getByRole('button', { name: 'Timeline' }).click();
  await page.getByRole('button', { name: 'Back to Projects' }).click();
  await openKlaxon(page);
  assert.equal(await view.count(), 0);
  assert.deepEqual(await sentWrites(page), []);
});

for (const viewport of [desktop, { width: 390, height: 844 }]) {
  test('Project options adds an unscheduled task without leaving the Timeline week at ' + viewport.width, async t => {
    const page = await open(t, 'data', viewport);
    await openKlaxon(page);
    const layout = page.getByRole('group', { name: 'Layout' });
    const options = page.getByRole('button', { name: 'Project options' });
    const sheet = page.getByRole('dialog', { name: 'Project options' });
    const add = sheet.getByRole('button', { name: 'Add task to this project' });
    const field = sheet.getByRole('textbox', { name: 'Add a task to Klaxon' });
    if (viewport === desktop) await layout.getByRole('button', { name: 'Board' }).click();
    await page.locator('.kp-card', { hasText: 'Document the busy-only' }).getByText('Planned Dec 9').waitFor();
    await options.click();
    await add.click();
    await field.fill('Follow up');
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'hidden' });
    assert.equal(await page.getByRole('textbox', { name: 'Add a task to Klaxon' }).inputValue(), 'Follow up');

    const timeline = page.getByRole('region', { name: 'Project timeline' });
    const date = timeline.getByLabel('Jump to date');
    await layout.getByRole('button', { name: 'Timeline' }).click();
    if (viewport === desktop) {
      assert.equal(await date.inputValue(), '2026-11-23');
      assert.equal(await timeline.getByRole('button', { name: 'Previous week' }).isDisabled(), true);
      await timeline.getByRole('button', { name: 'Next week' }).click();
      await page.waitForFunction(() => globalThis.document.querySelector('.range input').value === '2026-11-30');
    }
    await timeline.getByText('Ship Klaxon 2.0.7 release').click();
    assert.equal(await output(page, 'Opened task'), 't3');
    await options.click();
    await add.click();
    assert.equal(await focused(field), true);
    assert.equal(await field.inputValue(), 'Follow up');
    assert.deepEqual(await sentWrites(page), []);
    await field.fill('  Follow up with IT  ');
    await sheet.getByRole('button', { name: 'Add task', exact: true }).click();
    await sheet.waitFor({ state: 'hidden' });
    await timeline.getByText('Follow up with IT', { exact: true }).waitFor();
    assert.equal(await focused(options), true);
    assert.equal(await layout.getByRole('button', { name: 'Timeline' }).getAttribute('aria-pressed'), 'true');
    if (viewport === desktop) assert.equal(await date.inputValue(), '2026-11-30');
    assert.equal(await page.locator('.bc, [data-quick-task], [data-move-task]').count(), 0);
    await settled(page, 'Dirty', 'no');
    const writes = await sentWrites(page);
    assert.equal(writes.length, 1);
    assert.deepEqual({ ...writes[0][1].command, publicId: '' },
      { kind: 'task.create', publicId: '', title: 'Follow up with IT', status: 'ready', projectId: 'p-klaxon' });
  });

  test('each project remembers Timeline across reopening and reload at ' + viewport.width, async t => {
    const page = await open(t, 'data', viewport);
    const layout = page.getByRole('group', { name: 'Layout' });
    const tab = name => layout.getByRole('button', { name, exact: true });
    const back = async () => {
      await page.getByRole('button', { name: 'Back to Projects' }).click();
      // Closing a project steps back asynchronously. Let that finish before reopening or reloading.
      await page.waitForFunction(() => !globalThis.history.state?.klaxonLayer);
    };
    const timeline = page.getByRole('region', { name: 'Project timeline' });
    // Simulate an upgrade from a version with a single saved Board preference.
    await page.evaluate(() => globalThis.localStorage.setItem('klaxon.projects.layout', 'board'));
    await page.reload();
    await card(page, 'p-maintenance').click();
    assert.equal(await tab(viewport === desktop ? 'Board' : 'List').getAttribute('aria-pressed'), 'true');
    await tab('Timeline').click();
    await back();
    await card(page, 'p-maintenance').click();
    await timeline.waitFor();
    await back();
    await card(page, 'p-klaxon').click();
    await tab('List').click();
    await back();
    assert.deepEqual(await sentWrites(page), []);

    await page.reload();
    await card(page, 'p-maintenance').click();
    assert.equal(await tab('Timeline').getAttribute('aria-pressed'), 'true');
    await timeline.waitFor();
    await back();
    await card(page, 'p-klaxon').click();
    assert.equal(await tab('List').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await sentWrites(page), []);
  });
}

test('retrying a task from Timeline keeps other Project options edits and creates the task once', async t => {
  const page = await open(t);
  await openKlaxon(page);
  await page.getByRole('button', { name: 'Timeline', exact: true }).click();
  await page.getByRole('button', { name: 'Project options' }).click();
  const sheet = page.getByRole('dialog', { name: 'Project options' });
  const lane = sheet.getByRole('textbox', { name: 'New lane' });
  await lane.fill('Pending review');
  await sheet.getByRole('button', { name: 'Add task to this project' }).click();
  const field = sheet.getByRole('textbox', { name: 'Add a task to Klaxon' });
  await field.fill('Review release notes');
  await control(page, 'loseNextResponse');
  await field.press('Enter');
  await sheet.getByRole('button', { name: 'Try again' }).waitFor();
  assert.equal(await field.isDisabled(), true);
  assert.equal(await field.inputValue(), 'Review release notes');
  await sheet.getByRole('button', { name: 'Try again' }).click();
  await field.and(page.locator(':enabled')).waitFor();
  assert.equal(await field.inputValue(), '');
  assert.equal(await lane.inputValue(), 'Pending review');
  await page.keyboard.press('Escape');
  await page.getByRole('region', { name: 'Project timeline' }).getByText('Review release notes', { exact: true }).waitFor();
  const writes = await sentWrites(page);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], writes[0]);
});

test('imported lanes stay out of the status list and board until chosen for this project', async t => {
  const page = await open(t, 'legacy', desktop);
  const grouping = page.getByRole('combobox', { name: 'Group by' });
  await card(page, 'p-firmware').click();
  assert.equal(await grouping.inputValue(), 'status');
  assert.deepEqual(await groups(page, '.kp-card-title'), [['Ready, 2', ['Draft Q1 test plan', 'Book the test bench']]]);
  assert.equal(await page.locator('[data-move-task], .projects-none').count(), 0);
  await control(page, 'changeStatus', 't12', 'in_progress');
  await page.getByRole('list', { name: 'In progress' }).getByText('Draft Q1 test plan').waitFor();
  assert.deepEqual(await groups(page, '.kp-card-title'), [['Ready, 1', ['Book the test bench']], ['In progress, 1', ['Draft Q1 test plan']]]);
  await page.getByRole('group', { name: 'Layout' }).getByRole('button', { name: 'Board' }).click();
  assert.deepEqual(await page.locator('.kp-group').allTextContents(), ['Inbox, 0', 'Ready, 1', 'In progress, 1', 'Waiting, 0']);
  assert.equal(await page.getByRole('button', { name: 'New lane' }).count(), 0);
  await grouping.selectOption('lanes');
  assert.equal(await page.locator('.kp-group').count(), 11);
  assert.equal(await page.locator('[data-move-task]').count(), 2);
  await page.getByRole('button', { name: 'Back to Projects' }).click();
  assert.equal((await page.locator('.projects').boundingBox()).width, 760);
  await card(page, 'p-maintenance').click();
  assert.equal(await grouping.inputValue(), 'status');
  assert.deepEqual(await sentWrites(page), []);
  await page.reload();
  await card(page, 'p-firmware').click();
  assert.equal(await grouping.inputValue(), 'lanes');
  await grouping.selectOption('status');
  assert.equal(await page.locator('[data-move-task]').count(), 0);
  assert.deepEqual(await sentWrites(page), []);
});

test('on a computer a project with lanes can lay them side by side', async t => {
  const page = await open(t, 'data', desktop);
  await card(page, 'p-maintenance').click();
  await page.getByRole('combobox', { name: 'Group by' }).selectOption('lanes');
  await page.getByRole('button', { name: 'Check backup restore', exact: true }).waitFor();
  const layout = page.getByRole('group', { name: 'Layout' });
  assert.deepEqual(await layout.getByRole('button').evaluateAll(buttons => buttons.map(button => [button.textContent, button.ariaPressed])),
    [['List', 'true'], ['Board', 'false'], ['Timeline', 'false']]);
  // List: the lanes are stacked in the centred column, as on a phone.
  assert.equal((await page.locator('.projects').boundingBox()).width, 760);
  const tops = () => page.locator('.kp-group').evaluateAll(labels => labels.map(label => Math.round(label.getBoundingClientRect().top)));
  assert.equal(new Set(await tops()).size, 3);
  const move = page.getByRole('combobox', { name: 'Move “Check backup restore” to lane' });
  assert.equal((await move.boundingBox()).height, 24);
  await shot(page, 'project-desktop-lanes-list.png');

  await layout.getByRole('button', { name: 'Board' }).click();
  // Board: one column per lane, across the window, each with its count.
  assert.equal(new Set(await tops()).size, 1);
  assert.ok((await page.locator('.projects').boundingBox()).width > 1300);
  assert.deepEqual(await page.locator('.kp-group').allTextContents(), ['No lane, 1', 'This week, 1', 'Later, 1']);
  const columns = await page.locator('.projects-group').evaluateAll(groups => groups.map(group => Math.round(group.getBoundingClientRect().width)));
  assert.equal(new Set(columns.slice(0, 3)).size, 1, 'lanes share the width evenly');
  assert.ok(columns[0] >= 260 && columns[0] <= 340, `a lane is ${columns[0]}px wide`);
  assert.deepEqual(await page.evaluate(() => [globalThis.document.documentElement.scrollHeight, globalThis.document.documentElement.scrollWidth]), [900, 1440]);
  await shot(page, 'project-desktop-lanes-board.png');
  // The last column adds a lane: it opens the options with the lane field ready.
  await page.getByRole('button', { name: 'New lane' }).click();
  const sheet = page.getByRole('dialog', { name: 'Project options' });
  await page.waitForFunction(() => globalThis.document.activeElement?.getAttribute('placeholder') === 'New lane');
  await sheet.getByRole('textbox', { name: 'New lane' }).fill('Blocked');
  await sheet.getByRole('button', { name: 'Add lane' }).click();
  await sheet.getByRole('list', { name: 'Lanes' }).getByText('Blocked', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  assert.deepEqual(await page.locator('.kp-group').allTextContents(), ['No lane, 1', 'This week, 1', 'Later, 1', 'Blocked, 0']);
  await move.selectOption({ label: 'Blocked' });
  await page.getByText('Moved “Check backup restore” to Blocked').first().waitFor();
  // "No lane" is drawn only while something is in it.
  assert.deepEqual(await page.locator('.kp-group').allTextContents(), ['This week, 1', 'Later, 1', 'Blocked, 1']);
  // The choice is remembered on this device, and still chosen when the project is opened again.
  assert.equal(await page.evaluate(() => globalThis.localStorage.getItem('klaxon.projects.layout.w.p-maintenance')), 'board');
  await page.getByRole('button', { name: 'Back to Projects' }).click();
  await card(page, 'p-maintenance').click();
  await page.getByRole('button', { name: 'Check backup restore', exact: true }).waitFor();
  assert.equal(await layout.getByRole('button', { name: 'Board' }).getAttribute('aria-pressed'), 'true');
});

test('after a reconnect nothing is sent until the workspace confirms what is on screen', async t => {
  const page = await open(t, 'data', desktop);
  await card(page, 'p-maintenance').click();
  await page.getByRole('combobox', { name: 'Group by' }).selectOption('lanes');
  const move = page.getByRole('combobox', { name: 'Move “Rotate the signing key” to lane' });
  await move.and(page.locator(':enabled')).waitFor();
  const options = page.getByRole('button', { name: 'Project options' });
  const check = page.getByRole('button', { name: 'Mark “Rotate the signing key” done' });
  const status = page.getByRole('status').filter({ hasText: 'Last confirmed' });
  assert.equal(await status.count(), 0);

  await control(page, 'disconnect');
  await status.filter({ hasText: 'Offline.' }).waitFor();
  const at = await status.locator('time').getAttribute('datetime');
  assert.ok(Number.isFinite(Date.parse(at)));
  assert.equal(await move.isDisabled(), true, 'moving a task pauses at once');
  assert.equal(await check.isDisabled(), true);
  assert.equal(await options.isDisabled(), true);
  // What was loaded stays readable, and a task still opens.
  await page.getByRole('button', { name: 'Rotate the signing key', exact: true }).click();
  assert.equal(await output(page, 'Opened task'), 't9');

  // The task is renamed elsewhere while this window is offline.
  await control(page, 'renameTask', 't9', 'Rotate both signing keys');
  await control(page, 'reconnect');
  await status.filter({ hasText: 'Checking for updates…' }).waitFor();
  assert.equal(await status.locator('time').getAttribute('datetime'), at);
  assert.equal(await options.isDisabled(), true, 'an open socket alone confirms nothing');
  await control(page, 'publish', 'projects:list');
  await options.and(page.locator(':enabled')).waitFor();
  assert.equal(await move.isDisabled(), true, 'a move also waits for the tasks and the lanes');
  await options.click();
  const sheet = page.getByRole('dialog', { name: 'Project options' });
  assert.equal(await sheet.getByRole('textbox', { name: 'New lane' }).isDisabled(), true);
  await control(page, 'publish', 'organization:lanes');
  await sheet.getByRole('textbox', { name: 'New lane' }).and(page.locator(':enabled')).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await move.isDisabled(), true);
  await control(page, 'publish', 'tasks:list');
  const renamed = page.getByRole('combobox', { name: 'Move “Rotate both signing keys” to lane' });
  await renamed.and(page.locator(':enabled')).waitFor();
  await status.waitFor({ state: 'detached' });
  await renamed.selectOption({ label: 'Later' });
  await page.getByText('Moved “Rotate both signing keys” to Later').first().waitFor();
  const sent = await mutations(page);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].command.expectedRevision, 4, 'the move carries the revision read after reconnecting');
});

test('a change whose reply is lost is kept, and trying again sends the same operation', async t => {
  const page = await open(t);
  await card(page, 'p-maintenance').click();
  await page.getByRole('combobox', { name: 'Group by' }).selectOption('lanes');
  const move = page.getByRole('combobox', { name: 'Move “Check backup restore” to lane' });
  await move.and(page.locator(':enabled')).waitFor();
  await control(page, 'loseNextResponse');
  await move.selectOption({ label: 'Later' });
  const notice = page.getByRole('alert').filter({ hasText: 'Could not confirm that change. It is safe to try again.' });
  await notice.waitFor();
  await settled(page, 'Dirty', 'yes');
  // Until it is settled nothing else is sent.
  assert.equal(await page.getByRole('button', { name: 'Mark “Rotate the signing key” done' }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Project options' }).isDisabled(), true);
  await shot(page, 'project-phone-retry.png');
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByText('Moved “Check backup restore” to Later').first().waitFor();
  await notice.waitFor({ state: 'detached' });
  await settled(page, 'Dirty', 'no');
  const [first, second] = await sentWrites(page);
  assert.deepEqual(second, first);
  assert.deepEqual(first[1].command, { kind: 'task.update', publicId: 't11', expectedRevision: 3, patch: { laneId: 'lane-later' } });

  // A change made in the sheet waits there, and can be let go instead.
  await page.getByRole('button', { name: 'Back to Projects' }).click();
  await page.getByRole('button', { name: 'New project' }).click();
  const sheet = page.getByRole('dialog', { name: 'New project' });
  await sheet.getByRole('textbox', { name: 'Name', exact: true }).fill('Garden');
  await control(page, 'loseNextResponse');
  await sheet.getByRole('button', { name: 'Create' }).click();
  await sheet.getByRole('alert').filter({ hasText: 'Could not confirm that change.' }).waitFor();
  assert.equal(await sheet.getByRole('button', { name: 'Create' }).isDisabled(), true);
  await sheet.getByRole('button', { name: 'Discard' }).click();
  assert.equal(await sheet.getByRole('alert').count(), 0);
  assert.equal(await sheet.getByRole('button', { name: 'Create' }).isEnabled(), true);
  assert.equal((await sentWrites(page)).length, 3);
});

test('what was typed, and a change waiting to be retried, come back after signing in again', async t => {
  const page = await open(t);
  await card(page, 'p-maintenance').click();
  await page.getByRole('combobox', { name: 'Group by' }).selectOption('lanes');
  const move = page.getByRole('combobox', { name: 'Move “Check backup restore” to lane' });
  await move.and(page.locator(':enabled')).waitFor();
  await page.getByRole('textbox', { name: 'Add a task to Maintenance' }).fill('Half a thought');
  await control(page, 'loseNextResponse');
  await move.selectOption({ label: 'Later' });
  await page.getByRole('button', { name: 'Try again' }).waitFor();
  // The session ends: the page goes away with the sign-in screen in its place.
  await control(page, 'fail', 'projects:list', 'UNAUTHENTICATED');
  await page.getByRole('heading', { level: 1 }).waitFor({ state: 'detached' });
  await settled(page, 'Signed out', 'yes');
  await resume(page);
  // Back in the same project, with the text and the retry.
  await page.getByRole('heading', { level: 1, name: 'Maintenance' }).waitFor();
  assert.equal(await page.getByRole('textbox', { name: 'Add a task to Maintenance' }).inputValue(), 'Half a thought');
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByText('Moved “Check backup restore” to Later').first().waitFor();
  const [first, second] = await sentWrites(page);
  assert.deepEqual(second, first);

  // A change still on its way when the session ends is one to retry as well.
  await control(page, 'holdNextResponse');
  await page.getByRole('button', { name: 'Mark “Rotate the signing key” done' }).click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 3);
  await control(page, 'fail', 'projects:list', 'UNAUTHENTICATED');
  await page.getByRole('heading', { level: 1 }).waitFor({ state: 'detached' });
  await resume(page);
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByText('Completed “Rotate the signing key”').first().waitFor();
  const sent = await sentWrites(page);
  assert.deepEqual(sent[3], sent[2]);

  // The same holds for a form in the sheet.
  await page.getByRole('button', { name: 'Project options' }).click();
  const sheet = page.getByRole('dialog', { name: 'Project options' });
  await sheet.getByRole('textbox', { name: 'Name', exact: true }).fill('Maintenance and repairs');
  await sheet.getByRole('textbox', { name: 'New lane' }).fill('Blocked');
  await control(page, 'fail', 'tasks:list', 'UNAUTHENTICATED');
  await sheet.waitFor({ state: 'detached' });
  await resume(page);
  await sheet.waitFor();
  assert.equal(await sheet.getByRole('textbox', { name: 'Name', exact: true }).inputValue(), 'Maintenance and repairs');
  assert.equal(await sheet.getByRole('textbox', { name: 'New lane' }).inputValue(), 'Blocked');
});

for (const [source, code] of [['projects:list', 'WORKSPACE_UNAVAILABLE'], ['tasks:list', 'FORBIDDEN'], ['organization:lanes', 'WORKSPACE_UNAVAILABLE']]) {
  test(`a refused ${source} withdraws the page and what was typed until projects load again`, async t => {
    const page = await open(t);
    await card(page, 'p-maintenance').click();
    await page.getByRole('button', { name: 'Check backup restore', exact: true }).waitFor();
    await page.getByRole('textbox', { name: 'Add a task to Maintenance' }).fill('Unsaved');
    await page.getByRole('button', { name: 'Project options' }).click();
    const sheet = page.getByRole('dialog', { name: 'Project options' });
    await sheet.getByRole('textbox', { name: 'New lane' }).fill('Blocked');
    await control(page, 'holdNextResponse');
    await sheet.getByRole('button', { name: 'Add lane' }).click();
    await page.waitForFunction(() => globalThis.fixture.writes.length === 1);
    await control(page, 'fail', source, code);
    await page.getByRole('heading', { level: 1, name: 'Projects' }).waitFor();
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.equal(await page.locator('[data-project]').count(), 0);
    await page.getByRole('alert').filter({ hasText: 'Could not load projects.' }).waitFor();
    assert.equal(await output(page, 'Unavailable'), '1');
    await settled(page, 'Dirty', 'no');
    assert.equal(await page.getByRole('button', { name: 'New project' }).isDisabled(), true);
    // A reply to a change sent before the refusal changes nothing on the page.
    await control(page, 'releaseResponse');
    assert.equal(await page.locator('.k-toast').count(), 0);
    await page.getByRole('button', { name: 'Try again' }).click();
    await card(page, 'p-maintenance').waitFor();
    assert.equal(await page.getByRole('button', { name: 'New project' }).isEnabled(), true);
    await card(page, 'p-maintenance').click();
    assert.equal(await page.getByRole('textbox', { name: 'Add a task to Maintenance' }).inputValue(), '');
    assert.equal((await sentWrites(page)).length, 1);
  });
}

test('a read that fails offers another try', async t => {
  const page = await open(t);
  await card(page, 'p-maintenance').click();
  await page.getByRole('combobox', { name: 'Group by' }).selectOption('lanes');
  await page.getByRole('button', { name: 'Check backup restore', exact: true }).waitFor();
  await control(page, 'fail', 'organization:lanes');
  await page.getByRole('alert').filter({ hasText: 'Could not load lanes.' }).waitFor();
  // Without confirmed lanes a task is not moved.
  assert.equal(await page.getByRole('combobox', { name: 'Move “Check backup restore” to lane' }).isDisabled(), true);
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByRole('combobox', { name: 'Move “Check backup restore” to lane' }).and(page.locator(':enabled')).waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.deepEqual(await control(page, 'activeReads'),
    ['organization:lanes', 'planning:getPreferences', 'projects:list', ...Array(5).fill('tasks:list')]);
});

test('with many areas the tabs scroll sideways, and a swipe moves between them in order', async t => {
  const page = await open(t, 'areas', { width: 390, height: 844 }, '&more-areas', { hasTouch: true });
  await card(page, 'p-bike').waitFor();
  const tabs = areaTabs(page);
  const selected = () => tabs.getByRole('tab', { selected: true }).textContent();
  await tabs.getByRole('tab', { name: 'Woodworking' }).waitFor();
  assert.deepEqual(await tabs.getByRole('tab').allTextContents(), ['All', 'Work', 'Personal', 'Hobby', 'Volunteering', 'Woodworking']);
  // The row scrolls inside itself; the page does not widen, and no label is squeezed.
  assert.ok(await tabs.evaluate(element => element.scrollWidth > element.clientWidth));
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
  assert.ok(await tabs.getByRole('tab').evaluateAll(items => items.every(item => item.scrollWidth <= item.clientWidth)));
  await shot(page, 'projects-many-areas-phone.png');

  // A swipe on the list moves one area along, in tab order; the chosen tab scrolls into view.
  await touchDrag(page, { x: 330, y: 400 }, { x: 60, y: 410 });
  assert.equal(await selected(), 'Work');
  assert.deepEqual((await groups(page, '.kp-nav')).map(([label]) => label), ['Work']);
  for (const name of ['Personal', 'Hobby', 'Volunteering', 'Woodworking']) {
    await touchDrag(page, { x: 330, y: 400 }, { x: 60, y: 410 });
    assert.equal(await selected(), name);
  }
  const last = await tabs.getByRole('tab', { name: 'Woodworking' }).boundingBox();
  assert.ok(last.x + last.width <= 374 + 1, `last tab at ${JSON.stringify(last)}`);
  assert.deepEqual(await groups(page, '.kp-nav'), [['Woodworking', ['W Workbench Woodworking · Nothing open']]]);
  // The last area goes no further; swiping back returns.
  await touchDrag(page, { x: 330, y: 400 }, { x: 60, y: 410 });
  assert.equal(await selected(), 'Woodworking');
  await touchDrag(page, { x: 60, y: 400 }, { x: 330, y: 410 });
  assert.equal(await selected(), 'Volunteering');
  // A sideways drag on the tab row scrolls the row instead of changing the area.
  const before = await tabs.evaluate(element => element.scrollLeft);
  const row = await tabs.boundingBox();
  await touchDrag(page, { x: 100, y: row.y + row.height / 2 }, { x: 330, y: row.y + row.height / 2 });
  assert.equal(await selected(), 'Volunteering');
  assert.ok(await tabs.evaluate(element => element.scrollLeft) < before);
  // An open project does not swipe.
  await card(page, 'p-food').click();
  await page.getByRole('heading', { level: 1, name: 'Food bank shifts' }).waitFor();
  await touchDrag(page, { x: 330, y: 300 }, { x: 60, y: 310 });
  await page.getByRole('heading', { level: 1, name: 'Food bank shifts' }).waitFor();
});

test('Add task is a composer at the bottom of the screen that adds to the open project, and the list clears it', async t => {
  const page = await open(t);
  await openKlaxon(page);
  const composer = page.locator('.bc');
  const field = page.getByRole('textbox', { name: 'Add a task to Klaxon' });
  // Fixed to the bottom edge (there is no bottom bar in this frame), full width, on the page background.
  assert.deepEqual(await composer.boundingBox(), { x: 0, y: 844 - 61, width: 390, height: 61 });
  assert.equal(await composer.evaluate(element => globalThis.getComputedStyle(element).position), 'fixed');
  // The page keeps room for it: scrolled to the end, the last card ends above it.
  await page.evaluate(() => globalThis.scrollTo(0, globalThis.document.documentElement.scrollHeight));
  const lastCard = await page.locator('.kp-card').last().boundingBox();
  assert.ok(lastCard.y + lastCard.height <= 844 - 61, `last card ends at ${lastCard.y + lastCard.height}`);
  await field.fill('Tag the 2.0.8 release');
  await field.press('Enter');
  await page.getByRole('button', { name: 'Tag the 2.0.8 release', exact: true }).waitFor();
  assert.equal(await field.inputValue(), '');
  const [sent] = await mutations(page);
  assert.deepEqual({ ...sent.command, publicId: '' }, { kind: 'task.create', publicId: '', title: 'Tag the 2.0.8 release', status: 'ready', projectId: 'p-klaxon' });
  await shot(page, 'project-composer-phone.png');
  // Back on the list there is no composer, and the list has no extra room at its end.
  await page.getByRole('button', { name: 'Back to Projects' }).click();
  await page.getByRole('heading', { level: 1, name: 'Projects' }).waitFor();
  assert.equal(await composer.count(), 0);
  assert.equal(await page.locator('section.projects').evaluate(element => element.style.paddingBlockEnd), '');
});

test('workstreams can be defined without custom lanes and grouping is saved per project', async t => {
  const page = await open(t);
  await openKlaxon(page);
  await page.getByRole('button', { name: 'Project options' }).click();
  const options = page.getByRole('dialog', { name: 'Project options' });
  const field = options.getByLabel('New workstream');
  const add = options.getByRole('button', { name: 'Add workstream' });
  await field.fill('  Firmware  ');
  await add.click();
  await options.getByRole('list', { name: 'Workstreams' }).getByText('Firmware').waitFor();
  await field.fill('firmware');
  assert.ok(await add.isDisabled());
  await field.fill('Unassigned');
  assert.ok(await add.isDisabled());
  await field.fill('Mechanical');
  await field.press('Enter');
  await options.getByText('Mechanical', { exact: true }).waitFor();
  await shot(page, 'workstream-options.png');
  await options.getByRole('button', { name: 'Remove workstream “Firmware”' }).click();
  await options.getByText('Firmware', { exact: true }).waitFor({ state: 'detached' });
  await page.keyboard.press('Escape');
  const grouping = page.getByRole('combobox', { name: 'Group by' });
  assert.equal(await grouping.inputValue(), 'status');
  assert.deepEqual(await grouping.locator('option').allTextContents(), ['Status', 'Workstream']);
  await grouping.selectOption('workstream');
  assert.deepEqual(await page.locator('.kp-group').allTextContents(), ['Unassigned, 6']);
  await page.getByRole('button', { name: 'Show finished tasks' }).click();
  assert.deepEqual(await page.locator('.kp-group').allTextContents(), ['Unassigned, 8']);
  await page.getByRole('button', { name: 'Back to Projects' }).click();
  await card(page, 'p-maintenance').click();
  assert.equal(await grouping.inputValue(), 'status');
  await page.getByRole('button', { name: 'Back to Projects' }).click();
  await openKlaxon(page);
  assert.equal(await grouping.inputValue(), 'workstream');
  assert.deepEqual((await sentWrites(page)).map(([, args]) => args.command), [
    { kind: 'project.update', publicId: 'klaxon', expectedRevision: 4, patch: { workstreams: ['Firmware'] } },
    { kind: 'project.update', publicId: 'klaxon', expectedRevision: 5, patch: { workstreams: ['Firmware', 'Mechanical'] } },
    { kind: 'project.update', publicId: 'klaxon', expectedRevision: 6, patch: { workstreams: ['Mechanical'] } },
  ]);
});
