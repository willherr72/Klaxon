import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const origin = 'https://projects.test';
const mount = '/klaxon/';
let browser;
let assets;

before(async () => {
  const scratch = await mkdtemp(join(webRoot, '.verification-projects-'));
  try {
    await Promise.all([
      writeFile(join(scratch, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><script type="module" src="./main.js"></script>'),
      writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
        import Fixture from './Fixture.svelte';
        import '../src/planner-shell/planner-shell.css';
        mount(Fixture, { target: document.querySelector('#app') });`),
      writeFile(join(scratch, 'Fixture.svelte'), `<script>
        import { getFunctionName } from 'convex/server';
        import { ConvexError } from 'convex/values';
        import { createDraftRecovery } from '../src/draft-recovery';
        import ProjectsView from '../src/projects/ProjectsView.svelte';
        const workspaceId = 'workspace';
        let disabled = $state(false);
        let connected = $state(true);
        let connectionCount = $state(1);
        let dirty = $state(false);
        let signedIn = $state(true);
        const recovery = createDraftRecovery(() => 'projects');
        let suspended;
        const reads = [], writes = [], opened = [];
        const subscriptions = new Set();
        const operations = new Map();
        let projects = [
          { _id: 'maintenance-record', publicId: 'maintenance', workspaceId, name: 'Maintenance', area: 'Work', rank: 1, revision: 2 },
          { _id: 'home-record', publicId: 'home', workspaceId, name: 'Home upkeep', area: 'Personal', rank: 2, revision: 1 },
          { _id: 'inspections-record', publicId: 'inspections', workspaceId, name: 'Site inspections', area: 'wOrK', rank: 3, revision: 1 },
        ];
        let tasks = [
          { _id: 'gauge-record', publicId: 'gauge', projectId: 'maintenance-record', laneId: 'prep-lane', title: 'Read gauge', status: 'ready', revision: 4, rank: 1 },
          { _id: 'pump-record', publicId: 'pump', projectId: 'maintenance-record', title: 'Inspect pump', status: 'inbox', revision: 1, rank: 2 },
          { _id: 'garage-record', publicId: 'garage', projectId: 'home-record', title: 'Clean garage', status: 'inbox', revision: 1, rank: 1 },
        ];
        let lanes = [{ _id: 'prep-lane', publicId: 'prep', name: 'Preparation', rank: 0, projectId: 'maintenance-record' }];
        let loseNextResponse = false;
        let replayCache = false;
        let releaseResponse;
        let holdResponse = false;
        function read(name, args) {
          if (args.workspaceId !== workspaceId) throw new Error('Incorrect workspace');
          if (name === 'organization:lanes') {
            return { lanes: lanes.filter(lane => lane.projectId === args.projectId), partial: false };
          }
          if (args.paginationOpts.numItems !== 25) throw new Error('Incorrect page limit');
          if (name === 'projects:list') {
            if (args.area) {
              // Older workspaces can have a bounded page without any matching projects.
              if (args.area === 'work' && !args.paginationOpts.cursor) {
                return { page: [], isDone: false, continueCursor: 'firstWork' };
              }
              const matches = projects.filter(project => project.area?.trim().toLowerCase() === args.area);
              const start = args.paginationOpts.cursor === 'firstWork' ? 0 : Number(args.paginationOpts.cursor ?? 0);
              return { page: matches.slice(start, start + 1), isDone: start + 1 >= matches.length, continueCursor: String(start + 1) };
            }
            return { page: projects, isDone: true, continueCursor: '' };
          }
          if (name === 'tasks:list' && args.filter.kind === 'project') {
            const rows = tasks.filter(task => task.projectId === args.filter.projectId);
            const next = args.paginationOpts.cursor === 'next';
            return { page: next ? rows.slice(1) : rows.slice(0, 1), isDone: next || rows.length <= 1, continueCursor: 'next' };
          }
          throw new Error('Unexpected query ' + name);
        }
        function publish(name) {
          for (const sub of subscriptions) if (sub.name === name) sub.receive(read(name, sub.args));
        }
        const client = {
          connectionState: () => ({ isWebSocketConnected: connected, connectionCount }),
          onUpdate(reference, args, receive, fail) {
            const name = getFunctionName(reference);
            const sub = { name, args, receive, fail };
            const cached = replayCache ? read(name, args) : undefined;
            reads.push([name, args]);
            subscriptions.add(sub);
            queueMicrotask(() => { if (subscriptions.has(sub)) receive(cached ?? read(name, args)); });
            return Object.assign(() => subscriptions.delete(sub), { getCurrentValue: () => cached });
          },
          async mutation(reference, args) {
            const name = getFunctionName(reference);
            writes.push([name, args]);
            if (disabled || args.workspaceId !== workspaceId) throw new Error('Write outside the connected workspace');
            const previous = operations.get(args.operationId);
            if (previous) {
              if (JSON.stringify(previous.args) !== JSON.stringify(args)) throw new Error('Retry changed the request');
              return previous.result;
            }
            const { command } = args;
            let revision = 1;
            if (name === 'organization:createLane' && projects.some(project => project._id === args.projectId && project.archivedAt === undefined)) {
              lanes = [...lanes, { _id: 'created-lane', publicId: args.publicId, name: args.name, rank: 1, projectId: args.projectId }];
              publish('organization:lanes');
            } else if (name === 'tasks:apply' && command.kind === 'project.create') {
              projects = [...projects, { _id: 'created-project', workspaceId, publicId: command.publicId, name: command.name,
                area: command.area, rank: 0, revision }];
              publish('projects:list');
            } else if (name === 'tasks:apply' && command.kind === 'task.update') {
              const task = tasks.find(item => item.publicId === command.publicId);
              if (task.revision !== command.expectedRevision) throw new ConvexError({ code: 'REVISION_CONFLICT' });
              revision = command.expectedRevision + 1;
              tasks = tasks.map(item => item === task ? { ...item, laneId: command.patch.laneId ?? undefined, revision } : item);
              publish('tasks:list');
            } else if (name === 'tasks:apply' && ['project.update', 'project.archive', 'project.restore'].includes(command.kind)) {
              const project = projects.find(item => item.publicId === command.publicId);
              if (project.revision !== command.expectedRevision) throw new ConvexError({ code: 'REVISION_CONFLICT' });
              revision = command.expectedRevision + 1;
              const patch = command.kind === 'project.update' ? command.patch
                : { archivedAt: command.kind === 'project.archive' ? 10 : undefined };
              projects = projects.map(item => item === project ? { ...item, ...patch, revision } : item);
              publish('projects:list');
            } else {
              throw new Error('Unexpected mutation ' + name);
            }
            const result = { workspacePublicId: 'personal', targetPublicId: command?.publicId ?? args.publicId, revision, activityEventId: 'activity' };
            operations.set(args.operationId, { args, result });
            if (holdResponse) {
              holdResponse = false;
              await new Promise(resolve => { releaseResponse = resolve; });
            }
            if (loseNextResponse) {
              loseNextResponse = false;
              throw new Error('Response lost after commit');
            }
            return result;
          },
        };
        globalThis.fixture = { reads, writes, opened, setDisabled: value => disabled = value,
          disconnect() { connected = false; },
          reconnect() { connectionCount++; connected = true; },
          leaveWithCachedDirectory() { signedIn = false; replayCache = true; },
          renameTask() { tasks = tasks.map(task => task.publicId === 'gauge' ? { ...task, title: 'Calibrate gauge', revision: 5 } : task); },
          loseNextResponse: () => loseNextResponse = true,
          holdResponse: () => holdResponse = true, releaseResponse: () => releaseResponse(),
          publish, resume: () => { recovery.restore(suspended); signedIn = true; },
          fail(name, code) {
            [...subscriptions].find(sub => sub.name === name).fail(code ? new ConvexError(code) : new Error('Offline'));
          },
          deny(name, code) {
            const old = [...subscriptions];
            replayCache = true;
            this.fail(name, code);
            for (const sub of old) sub.receive(read(sub.name, sub.args));
          },
          activeReads: () => [...subscriptions].map(sub => sub.name).sort() };
      </script>
      <main class="planner-shell">
        <output aria-label="Draft state">{dirty ? 'Dirty' : 'Clean'}</output>
        {#if signedIn}
          <ProjectsView {client} {workspaceId} {disabled} {connected} {connectionCount} onOpenTask={id => opened.push(id)}
            onUnauthenticated={() => { suspended = recovery.capture(); signedIn = false; }}
            onDirtyChange={value => dirty = value} />
        {/if}
      </main>`),
    ]);
    const result = await build({ root: scratch, base: './', configFile: false, plugins: [svelte()], logLevel: 'silent',
      build: { write: false, modulePreload: false } });
    assets = new Map(result.output.map(file => [posix.join(mount, file.fileName), file.source ?? file.code]));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
});

after(() => browser?.close());

async function visit(t, viewport) {
  const page = await browser.newPage({ viewport });
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'browser errors'));
  page.setDefaultTimeout(4_000);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const path = url.pathname === mount ? `${mount}index.html` : url.pathname;
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' };
    return url.origin === origin && assets.has(path)
      ? route.fulfill({ contentType: types[posix.extname(path)], body: assets.get(path) })
      : route.abort();
  });
  await page.goto(origin + mount);
  return page;
}

test('switching project area resets the page and board and preserves a draft until discarded', async t => {
  const page = await visit(t, { width: 320, height: 750 });
  const area = page.getByRole('group', { name: 'Project area', exact: true });
  const chooseArea = name => area.getByRole('button', { name, exact: true }).click();
  const project = name => page.getByRole('button', { name, exact: true });
  await chooseArea('Work');
  await page.getByText('No Work projects on this page.').waitFor();
  await project('Next project page').click();
  await project('Maintenance').click();
  await project('Board').click();
  await project('Read gauge').waitFor();
  await project('All projects').click();
  await project('Maintenance').and(page.locator(':focus')).waitFor();
  await project('Next project page').click();
  await project('Site inspections').waitFor();
  assert.equal(await project('Home upkeep').count(), 0);
  assert.equal(await project('Read gauge').count(), 0);
  await chooseArea('Personal');
  await project('Home upkeep').click();
  await project('Clean garage').waitFor();
  assert.equal(await project('Previous project page').count(), 0);
  assert.equal(await project('Maintenance').count(), 0);
  assert.equal(await project('List').getAttribute('aria-pressed'), 'true');
  await project('New project').click();
  assert.equal(await page.getByLabel('Area', { exact: true }).inputValue(), 'Personal');
  assert.equal(await page.getByLabel('Draft state').textContent(), 'Clean');
  await page.getByLabel('Project name').fill('Home repairs');
  assert.ok(await project('All projects').isDisabled());
  await project('Cancel').click();
  await project('All projects').click();
  await project('New project').click();
  await page.getByLabel('Project name').fill('Home repairs');
  assert.ok(await area.getByRole('button', { name: 'All areas', exact: true }).isDisabled());
  await project('Cancel').click();
  await chooseArea('All areas');
  await project('Maintenance').waitFor();
  await project('Home upkeep').waitFor();
  assert.equal(await project('Clean garage').count(), 0);
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.activeReads()), ['projects:list']);
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.writes), []);
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 320);
});

for (const [source, code] of [['projects:list', 'WORKSPACE_UNAVAILABLE'], ['tasks:list', 'FORBIDDEN'], ['organization:lanes', 'WORKSPACE_UNAVAILABLE']]) {
  test(`a denied ${source} clears the board and draft until a fresh directory read`, async t => {
    const page = await visit(t);
    const button = name => page.getByRole('button', { name, exact: true });
    await button('Maintenance').click();
    await button('Board').click();
    await page.getByRole('region', { name: 'Preparation' }).getByRole('button', { name: 'Read gauge' }).waitFor();
    await button('Edit project').click();
    await page.getByLabel('Project name').fill('Unsaved inspection');
    await page.evaluate(([name, code]) => globalThis.fixture.deny(name, code), [source, code]);
    assert.equal(await page.getByLabel('Project name').count(), 0);
    assert.equal(await page.getByText('Maintenance', { exact: true }).count(), 0);
    assert.equal(await button('Read gauge').count(), 0);
    assert.equal(await page.getByRole('region', { name: 'Preparation' }).count(), 0);
    assert.equal(await page.getByLabel('Draft state').textContent(), 'Clean');
    assert.ok(await button('New project').isDisabled());
    await button('Retry loading projects').click();
    assert.ok(await button('New project').isDisabled());
    assert.equal(await button('Maintenance').count(), 0);
    await page.evaluate(() => globalThis.fixture.publish('projects:list'));
    await button('Maintenance').waitFor();
    assert.ok(await button('New project').isEnabled());
    assert.equal(await page.getByLabel('Project name').count(), 0);
    assert.deepEqual(await page.evaluate(() => globalThis.fixture.writes), []);
  });
}

test('a late lane receipt after a denial leaves the new project draft intact', async t => {
  const page = await visit(t);
  await page.getByRole('button', { name: 'Maintenance' }).click();
  await page.getByRole('button', { name: 'Board' }).click();
  await page.getByRole('button', { name: 'New lane' }).click();
  await page.getByLabel('Lane name').fill('Inspection');
  await page.evaluate(() => globalThis.fixture.holdResponse());
  await page.getByRole('button', { name: 'Add lane' }).click();
  await page.getByText('Saving…').waitFor();
  await page.evaluate(() => globalThis.fixture.deny('tasks:list', 'WORKSPACE_UNAVAILABLE'));
  assert.equal(await page.getByLabel('Lane name').count(), 0);
  assert.equal(await page.getByLabel('Draft state').textContent(), 'Clean');
  await page.getByRole('button', { name: 'Retry loading projects' }).click();
  await page.evaluate(() => globalThis.fixture.publish('projects:list'));
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByLabel('Project name').fill('New maintenance');
  await page.evaluate(() => globalThis.fixture.releaseResponse());
  assert.equal(await page.getByText('Lane added.').count(), 0);
  assert.equal(await page.getByLabel('Project name').inputValue(), 'New maintenance');
});

test('projects are grouped by area and can be created, edited, archived and restored', async t => {
  const page = await visit(t);
  await page.getByRole('heading', { name: 'Work', exact: true }).waitFor();
  await page.getByRole('heading', { name: 'Personal', exact: true }).waitFor();
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByLabel('Project name').fill('Launch review');
  await page.getByLabel('Area', { exact: true }).fill('Work');
  assert.equal(await page.getByLabel('Draft state').textContent(), 'Dirty');
  assert.ok(await page.getByRole('button', { name: 'Home upkeep' }).isDisabled());
  await page.getByRole('button', { name: 'Create project' }).click();
  await page.getByText('Project created.').waitFor();
  assert.equal(await page.getByLabel('Draft state').textContent(), 'Clean');
  await page.getByRole('button', { name: 'Launch review' }).click();
  await page.getByRole('button', { name: 'Edit project' }).click();
  await page.getByLabel('Project name').fill('Release review');
  await page.getByLabel('Area', { exact: true }).fill('Personal');
  await page.getByRole('button', { name: 'Save project' }).click();
  await page.getByRole('heading', { name: 'Release review' }).waitFor();
  await page.getByRole('button', { name: 'Archive project' }).click();
  await page.getByText('Project archived.').waitFor();
  await page.getByRole('button', { name: 'Restore project' }).click();
  await page.getByText('Project restored.').waitFor();

  const writes = await page.evaluate(() => globalThis.fixture.writes);
  const publicId = writes[0][1].command.publicId;
  assert.deepEqual(writes.map(([endpoint, args]) => [endpoint, args.command]), [
    ['tasks:apply', { kind: 'project.create', publicId, name: 'Launch review', area: 'Work' }],
    ['tasks:apply', { kind: 'project.update', publicId, expectedRevision: 1, patch: { name: 'Release review', area: 'Personal' } }],
    ['tasks:apply', { kind: 'project.archive', publicId, expectedRevision: 2 }],
    ['tasks:apply', { kind: 'project.restore', publicId, expectedRevision: 3 }],
  ]);
});

test('moving a project out of the selected area closes its task list', async t => {
  const page = await visit(t);
  const area = page.getByRole('group', { name: 'Project area', exact: true });
  await area.getByRole('button', { name: 'Personal', exact: true }).click();
  await page.getByRole('button', { name: 'Home upkeep' }).click();
  await page.getByRole('button', { name: 'Clean garage' }).waitFor();
  await page.getByRole('button', { name: 'Edit project' }).click();
  await page.getByLabel('Area', { exact: true }).fill('Workshop');
  await page.getByRole('button', { name: 'Save project' }).click();
  await page.getByText('No Personal projects on this page.').waitFor();
  await page.getByText('Project updated. Choose All areas to see it.').waitFor();
  await area.getByRole('button', { name: 'All areas', exact: true }).and(page.locator(':focus')).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Clean garage' }).count(), 0);
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.activeReads()), ['projects:list']);
  await area.getByRole('button', { name: 'All areas', exact: true }).click();
  await page.getByRole('heading', { name: 'Workshop', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Home upkeep' }).click();
  await page.getByRole('button', { name: 'Clean garage' }).waitFor();
});

test('a warm board waits for the corresponding directory, task and lane confirmations after reconnect', async t => {
  const page = await visit(t);
  const button = name => page.getByRole('button', { name, exact: true });
  const status = page.getByRole('status').filter({ hasText: /last confirmed/i });
  const move = page.getByLabel('Move Read gauge to lane');
  const publish = name => page.evaluate(name => globalThis.fixture.publish(name), name);
  await button('Maintenance').click();
  await button('Board').click();
  await move.and(page.locator(':enabled')).waitFor();
  await page.evaluate(() => globalThis.fixture.disconnect());
  assert.ok(await move.isDisabled(), 'Moving the last confirmed task must pause immediately on disconnection');
  assert.ok(await button('Read gauge').isDisabled());
  const at = await status.locator('time').getAttribute('datetime');
  assert.ok(Number.isFinite(Date.parse(at)));
  await page.evaluate(() => { globalThis.fixture.renameTask(); globalThis.fixture.reconnect(); });
  assert.ok(await move.isDisabled());
  assert.equal(await status.locator('time').getAttribute('datetime'), at);
  await publish('projects:list');
  assert.ok(await button('Edit project').isEnabled());
  assert.ok(await button('New lane').isDisabled());
  await publish('organization:lanes');
  assert.ok(await button('New lane').isEnabled());
  assert.ok(await move.isDisabled());
  await publish('tasks:list');
  const changed = page.getByLabel('Move Calibrate gauge to lane');
  await changed.and(page.locator(':enabled')).waitFor();
  await status.waitFor({ state: 'detached' });
  assert.equal(await button('Read gauge').count(), 0);
  await changed.selectOption('');
  await page.getByText('Task moved.').waitFor();
  const writes = await page.evaluate(() => globalThis.fixture.writes);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][1].command.expectedRevision, 5);
});

test('a remounted Projects view cannot use an SDK-cached directory before fresh authorization', async t => {
  const page = await visit(t);
  const newProject = page.getByRole('button', { name: 'New project' });
  await newProject.and(page.locator(':enabled')).waitFor();
  await page.evaluate(() => { globalThis.fixture.disconnect(); globalThis.fixture.leaveWithCachedDirectory(); });
  await newProject.waitFor({ state: 'detached' });
  await page.evaluate(() => { globalThis.fixture.reconnect(); globalThis.fixture.resume(); });
  await newProject.waitFor();
  assert.ok(await newProject.isDisabled());
  assert.equal(await page.getByRole('button', { name: 'Maintenance' }).count(), 0);
  assert.equal(await page.getByRole('status').filter({ hasText: /last confirmed/i }).count(), 0);
  await page.evaluate(() => globalThis.fixture.publish('projects:list'));
  await newProject.and(page.locator(':enabled')).waitFor();
  assert.ok(await page.getByRole('button', { name: 'Maintenance' }).isEnabled());
});

test('an accessible project board creates a lane and retries a move with the original revision', async t => {
  const page = await visit(t, { width: 320, height: 750 });
  await page.getByRole('button', { name: 'Maintenance' }).click();
  await page.getByText('Project public ID', { exact: true }).click();
  const projectId = page.getByRole('textbox', { name: 'Project public ID' });
  assert.equal(await projectId.inputValue(), 'maintenance');
  assert.equal(await projectId.isEditable(), false);
  await page.getByRole('button', { name: 'Read gauge' }).press('Enter');
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.opened), ['gauge']);
  await page.getByRole('button', { name: 'Next task page' }).click();
  await page.getByRole('button', { name: 'Inspect pump' }).waitFor();
  await page.getByRole('button', { name: 'Previous task page' }).click();
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  const prep = page.getByRole('region', { name: 'Preparation', exact: true });
  await prep.getByRole('button', { name: 'Read gauge' }).waitFor();
  await page.getByRole('button', { name: 'New lane', exact: true }).click();
  await page.getByLabel('Lane name').fill('Inspection');
  assert.equal(await page.getByLabel('Draft state').textContent(), 'Dirty');
  await page.getByRole('button', { name: 'Add lane' }).click();
  const inspection = page.getByRole('region', { name: 'Inspection', exact: true });
  await inspection.waitFor();
  const move = page.getByLabel('Move Read gauge to lane');
  await page.evaluate(() => globalThis.fixture.setDisabled(true));
  await move.waitFor();
  assert.ok(await move.isDisabled());
  await page.evaluate(() => { globalThis.fixture.setDisabled(false); globalThis.fixture.loseNextResponse(); });
  await move.selectOption('created-lane');
  await inspection.getByRole('button', { name: 'Read gauge' }).waitFor();
  await page.evaluate(() => globalThis.fixture.fail('organization:lanes'));
  await page.getByText('Could not load lanes.').waitFor();
  await page.evaluate(() => globalThis.fixture.fail('projects:list', 'UNAUTHENTICATED'));
  await page.getByRole('heading', { name: 'Maintenance' }).waitFor({ state: 'detached' });
  await page.evaluate(() => globalThis.fixture.resume());
  await page.getByRole('button', { name: 'Retry project change' }).click();
  await page.getByText('Task moved.').waitFor();
  await page.waitForFunction(() => globalThis.document.activeElement?.getAttribute('aria-label') === 'Move Read gauge to lane');
  const writes = await page.evaluate(() => globalThis.fixture.writes);
  assert.deepEqual([writes[0][0], writes[0][1].projectId, writes[0][1].name], ['organization:createLane', 'maintenance-record', 'Inspection']);
  assert.deepEqual(writes[1][1].command, {
    kind: 'task.update', publicId: 'gauge', expectedRevision: 4, patch: { laneId: 'created-lane' },
  });
  assert.deepEqual(writes[2], writes[1]);
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.activeReads()), ['organization:lanes', 'projects:list', 'tasks:list']);
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 320);
});
