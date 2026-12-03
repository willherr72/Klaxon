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
        import ProjectsPhone from '../src/projects/ProjectsPhone.svelte';
        const scenario = new URLSearchParams(location.search).get('scenario') ?? 'data';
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
        ];
        const lanes = [{ _id: 'lane-week', publicId: 'week', name: 'This week', rank: 0, projectId: 'p-maintenance' },
          { _id: 'lane-later', publicId: 'later', name: 'Later', rank: 1, projectId: 'p-maintenance' }];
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
        let mutations = $state([]);
        let opened = $state('');
        let dirty = $state(false);
        let signedOut = $state(false);
        const client = {
          connectionState: () => ({ isWebSocketConnected: true, connectionCount: 1 }),
          onUpdate(query, args, receive, fail) {
            const subscription = { name: getFunctionName(query), args, receive, fail };
            subscriptions.add(subscription);
            queueMicrotask(() => { if (subscriptions.has(subscription)) deliver(subscription); });
            return Object.assign(() => subscriptions.delete(subscription), { getCurrentValue: () => undefined });
          },
          async mutation(fn, args) {
            const { command } = args;
            mutations = [...mutations, { name: getFunctionName(fn), workspaceId: args.workspaceId, command }];
            if (scenario === 'rejected') throw new ConvexError({ code: 'REVISION_CONFLICT', currentRevision: 9 });
            const revise = (rows, patch) => rows.map(row => {
              if (row.publicId !== command.publicId) return row;
              if (row.revision !== command.expectedRevision) throw new ConvexError({ code: 'REVISION_CONFLICT', currentRevision: row.revision });
              return { ...row, ...patch, revision: row.revision + 1 };
            });
            if (command.kind === 'project.create') projects = [...projects, { _id: 'p-created', publicId: command.publicId, workspaceId: 'w',
              name: command.name, area: command.area, rank: 0, revision: 1 }];
            else if (command.kind === 'project.update') projects = revise(projects, command.patch);
            else if (command.kind === 'project.archive') projects = revise(projects, { archivedAt: 20 });
            else if (command.kind === 'task.create') tasks = [...tasks, task(command.projectId, command.title, { publicId: command.publicId, status: command.status })];
            else if (command.kind === 'task.update') tasks = revise(tasks, command.patch);
            else throw new Error('Unexpected command ' + command.kind);
            for (const subscription of subscriptions) deliver(subscription);
            return { revision: 1, activityEventId: 'event', targetPublicId: command.publicId };
          },
        };
      </script>
      <!-- The shell's content area: 16px around the page on phones, on the page background. -->
      <div class="planner-shell" data-planner-theme="dark" style="background: var(--planner-background); min-block-size: 100vh; box-sizing: border-box">
        <div class="planner-view">
          <ProjectsPhone {client} workspaceId="w" connectionCount={scenario === 'offline' ? undefined : 1} disabled={scenario === 'read-only'}
            onOpenTask={id => opened = id} onDirtyChange={value => dirty = value}
            onUnauthenticated={() => signedOut = true} onWorkspaceUnavailable={() => {}} />
        </div>
        <div style="position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%)">
          <output aria-label="Mutations">{JSON.stringify(mutations)}</output>
          <output aria-label="Opened task">{opened}</output>
          <output aria-label="Dirty">{dirty ? 'yes' : 'no'}</output>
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

async function open(t, scenario = 'data') {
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
  await page.clock.setFixedTime(new Date(time));
  await page.goto(`${origin}${appPath}?scenario=${scenario}`);
  return page;
}

const output = (page, name) => page.getByRole('status', { name }).textContent();
const mutations = async page => JSON.parse(await output(page, 'Mutations') || '[]');
/** Waits for an output, for values that settle a moment after the action that changes them. */
const settled = (page, name, value) => page.waitForFunction(([label, text]) =>
  globalThis.document.querySelector(`[aria-label="${label}"]`).textContent === text, [name, value]);
const focused = locator => locator.evaluate(element => globalThis.document.activeElement === element);
const card = (page, id) => page.locator(`[data-project="${id}"]`);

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

test('projects are listed by area with their open counts, and the chips filter them', async t => {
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
  const chips = page.getByRole('group', { name: 'Area' });
  // The artboard's rhythm: title at 16px, chips at 76px, the first label at 124px and its first card at 152px, 56px tall.
  assert.deepEqual([header.x, header.y], [16, 16]);
  assert.deepEqual(await chips.boundingBox().then(box => [box.y, box.height]), [76, 32]);
  assert.deepEqual(await page.locator('.kp-group').first().boundingBox().then(box => [box.y, box.height]), [124, 20]);
  assert.deepEqual(await card(page, 'p-klaxon').boundingBox(), { x: 16, y: 152, width: 358, height: 56 });
  assert.deepEqual(await page.getByRole('button', { name: 'New project' }).boundingBox(), { x: 334, y: 18, width: 44, height: 44 });
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'projects-phone.png') });

  assert.deepEqual(await chips.getByRole('button').evaluateAll(buttons => buttons.map(button => [button.textContent, button.ariaPressed])),
    [['All', 'true'], ['Work', 'false'], ['Personal', 'false']]);
  await chips.getByRole('button', { name: 'Personal' }).click();
  assert.deepEqual((await groups(page, '.kp-nav')).map(([label, items]) => [label, items.length]), [['Personal', 2]]);
  assert.equal(await chips.getByRole('button', { name: 'Personal' }).getAttribute('aria-pressed'), 'true');
  await chips.getByRole('button', { name: 'Work' }).click();
  assert.deepEqual((await groups(page, '.kp-nav')).map(([label, items]) => [label, items.length]), [['Work', 3]]);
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
    ['In progress', ['Fix CSV export dropping time zones']],
    ['Ready', ['Ship Klaxon 2.0.7 release', 'Write MergeLane migration notes', 'Document the busy-only calendar grant']],
    ['Waiting', ['IT approval for Klaxon in Microsoft Entra']],
    ['Inbox', ['Reply to beta feedback']],
  ]);
  const meta = title => page.locator('.kp-card', { hasText: title }).locator('.kp-meta span').evaluateAll(spans =>
    spans.map(span => [span.textContent, span.dataset.tone ?? '']));
  assert.deepEqual(await meta('Fix CSV export'), [['Today', ''], ['In progress', 'progress']]);
  assert.deepEqual(await meta('Ship Klaxon'), [['Tomorrow', '']]);
  assert.deepEqual(await meta('Document the busy-only'), [['Dec 9', '']]);
  assert.deepEqual(await meta('IT approval'), [['Waiting on IT', 'warning']]);
  assert.equal(await page.locator('.kp-card', { hasText: 'Write MergeLane' }).locator('.kp-meta').count(), 0);
  // The artboard's rhythm: a 44px back row 8px from the top, the title at 56px, Add task at 116px.
  const back = page.getByRole('button', { name: 'Back to Projects' });
  assert.deepEqual(await back.boundingBox(), { x: 4, y: 8, width: 44, height: 44 });
  assert.deepEqual(await page.getByRole('button', { name: 'Project options' }).boundingBox(), { x: 342, y: 8, width: 44, height: 44 });
  assert.deepEqual(await page.locator('.kp-title').boundingBox().then(box => [box.x, box.y, box.height]), [16, 56, 48]);
  assert.deepEqual(await page.locator('.kp-add').boundingBox(), { x: 16, y: 116, width: 358, height: 44 });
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

  // A project with lanes groups by lane instead, tasks without one first.
  await card(page, 'p-maintenance').click();
  await page.getByRole('button', { name: 'Check backup restore', exact: true }).waitFor();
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
  await page.getByText('Completed “Write MergeLane migration notes”').waitFor();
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
  assert.deepEqual((await groups(page, '.kp-card-title'))[1], ['Ready',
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
  await page.getByRole('group', { name: 'Area' }).getByRole('button', { name: 'Work' }).click();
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
  await page.getByText('Created “Garden”').waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  const sent = await mutations(page);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].name, 'tasks:apply');
  assert.match(sent[0].command.publicId, /^[0-9a-f-]{36}$/);
  assert.deepEqual({ ...sent[0].command, publicId: '' }, { kind: 'project.create', publicId: '', name: 'Garden', area: 'Personal' });
  // The Work filter would hide the new Personal project, so the list shows every area again.
  assert.equal(await page.getByRole('group', { name: 'Area' }).getByRole('button', { name: 'All' }).getAttribute('aria-pressed'), 'true');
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
  await page.getByText('Renamed to “Klaxon 2”').waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal(await focused(options), true);
  await page.getByRole('heading', { level: 1, name: 'Klaxon 2' }).waitFor();

  await options.click();
  const area = sheet.getByRole('group', { name: 'Area' });
  assert.equal(await area.getByRole('button', { name: 'Work' }).getAttribute('aria-pressed'), 'true');
  await area.getByRole('button', { name: 'Personal' }).click();
  await page.getByText('Moved “Klaxon 2” to Personal').waitFor();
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

test('more projects and more of a project’s tasks load a page at a time', async t => {
  const page = await open(t, 'paged');
  await card(page, 'p-maintenance').waitFor();
  assert.equal(await page.locator('[data-project]').count(), 2);
  assert.equal(await page.locator('.kp-title p').textContent(), '2+ projects');
  // The first page of Klaxon's tasks holds a finished one, so its count is a lower bound.
  await card(page, 'p-klaxon').getByText('1+ open').waitFor();
  const more = page.getByRole('button', { name: 'Show more' });
  await more.click();
  await card(page, 'p-house').waitFor();
  await more.click();
  await card(page, 'p-taxes').waitFor();
  await more.click();
  // Past the archived project, the last page holds the one without an area.
  await card(page, 'p-reading').getByText('Nothing open').waitFor();
  assert.equal(await more.count(), 0);
  assert.equal(await page.locator('.kp-title p').textContent(), '6 projects');
  assert.deepEqual((await groups(page, '.kp-nav')).map(([label, items]) => [label, items.length]), [['Work', 3], ['Personal', 2], ['Other', 1]]);
  await page.getByRole('group', { name: 'Area' }).getByRole('button', { name: 'Work' }).click();
  assert.equal(await card(page, 'p-reading').count(), 0);

  await card(page, 'p-klaxon').click();
  await page.getByRole('button', { name: 'Fix CSV export dropping time zones', exact: true }).waitFor();
  assert.equal(await page.locator('.kp-card').count(), 1);
  await more.click();
  await page.getByRole('button', { name: 'Write MergeLane migration notes', exact: true }).waitFor();
  assert.equal(await page.locator('.kp-title p').textContent(), 'Work · 3+ open');
  await more.click();
  await more.click();
  await page.getByRole('button', { name: 'Reply to beta feedback', exact: true }).waitFor();
  await page.locator('.kp-title p', { hasText: 'Work · 6 open · 1 waiting' }).waitFor();
  assert.equal(await more.count(), 0);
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
