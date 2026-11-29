// After building the plugin, run node apps/obsidian/host-ui.test.mjs --integration.
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { convexTest } from 'convex-test';
import { expect, onTestFinished, test, vi } from 'vitest';
import { mountTaskBlocks, connectToday } from '../../obsidian/host-ui.test.mjs';
import { formatObsidianNote, localObsidianNoteUrl, parseObsidianNote } from '../../web/src/task-detail/obsidian-note';
import { api } from '../convex/_generated/api';
import { ensurePersonalWorkspace } from '../convex/model/access';
import { hashAgentToken } from '../convex/model/agentCredentials';
import schema from '../convex/schema';
import { insertProject, taskRecord } from './fixtures';

vi.mock('@convex-dev/auth/server', () => ({
  getAuthUserId: async ctx => (await ctx.auth.getUserIdentity())?.subject ?? null,
}));
const { chromium } = createRequire(new URL('../../web/package.json', import.meta.url))('playwright-core');

async function backendFixture() {
  const t = convexTest({ schema, modules: {
    '../convex/_generated/server.ts': () => import('../convex/_generated/server'),
    '../convex/agentCredentials.ts': () => import('../convex/agentCredentials'),
    '../convex/agentTasks.ts': () => import('../convex/agentTasks'),
    '../convex/agentTaskActions.ts': () => import('../convex/agentTaskActions'),
    '../convex/obsidianCapture.ts': () => import('../convex/obsidianCapture'),
    '../convex/tasks.ts': () => import('../convex/tasks'),
    '../convex/links.ts': () => import('../convex/links'),
    '../convex/http.ts': () => import('../convex/http'),
  } });
  const { workspace, userId } = await t.run(async ({ db }) => {
    const userId = await db.insert('users', {});
    const workspace = await ensurePersonalWorkspace(db, userId);
    const projectId = await insertProject(db, workspace._id, 'field-review');
    await db.insert('tasks', taskRecord(workspace._id, 'target', { title: 'Inspect fixture', plannedDate: '2028-06-07' }));
    await db.insert('tasks', taskRecord(workspace._id, 'tomorrow', { title: 'Future task', plannedDate: '2028-06-08' }));
    await db.insert('tasks', taskRecord(workspace._id, 'last-day', { projectId, title: 'Check regulator', plannedDate: '2028-06-14' }));
    await db.insert('tasks', taskRecord(workspace._id, 'after-window', { projectId, title: 'Close review', plannedDate: '2028-06-15' }));
    return { workspace, userId };
  });
  const owner = t.withIdentity({ subject: userId });
  async function issue(label, scopes) {
    const secret = 'klx_' + randomBytes(32).toString('hex');
    const grant = await owner.mutation(api.agentCredentials.issue, {
      workspaceId: workspace._id, label, scopes, expiresAt: Date.now() + 3_600_000, tokenHash: await hashAgentToken(secret),
    });
    return { secret, publicId: grant.publicId };
  }
  return { t, owner, workspace, issue };
}

async function browserFixture(t, allowed = ['list']) {
  const host = 'https://vault.invalid/';
  const origin = 'https://klaxon.invalid';
  const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  onTestFinished(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'America/Chicago' });
  const calls = [];
  let unexpected = 0;
  await context.routeWebSocket('**/*', socket => { unexpected++; return socket.close(); });
  await context.route('**/*', async route => {
    const request = route.request();
    if (request.url() === host && request.method() === 'GET') {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><article></article>' });
    }
    const endpointPath = name => '/api/v1/' + (name.includes('/') ? name : 'tasks/' + name);
    const endpoint = allowed.find(name => request.url() === origin + endpointPath(name));
    if (!endpoint || !['OPTIONS', 'POST'].includes(request.method())) {
      unexpected++;
      return route.abort();
    }
    const response = await t.fetch(endpointPath(endpoint), {
      method: request.method(), headers: request.headers(), body: request.postData(),
    });
    if (request.method() === 'POST') calls.push({ endpoint, status: response.status, body: request.postDataJSON() });
    return route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
  });
  onTestFinished(() => expect(unexpected).toBe(0));
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  // June 7 in Chicago, June 8 in UTC.
  await page.clock.setFixedTime(new Date('2028-06-08T03:30:00Z'));
  await page.goto(host);
  return { page, origin, calls };
}

test('packaged Today, Upcoming and Project blocks read independent filters, see refreshed edits and clear on revocation', async () => {
  const { t, owner, workspace, issue } = await backendFixture();
  const reader = await issue('Synthetic vault reader', ['tasks:read']);
  const writer = await issue('Synthetic task editor', ['tasks:write']);
  const { page, origin, calls } = await browserFixture(t);
  const name = 'fixture-reader';
  await mountTaskBlocks(page, { name, secret: reader.secret, views: ['today', 'upcoming', 'project'] });
  await connectToday(page, { origin, workspace: workspace.publicId, name });
  const today = page.locator('[data-language="klaxon-today"]');
  const upcoming = page.locator('[data-language="klaxon-upcoming"]');
  const project = page.locator('[data-language="klaxon-project"]');
  const upcomingRows = ['2028-06-08 · Future task', '2028-06-14 · Check regulator'];
  await today.getByText('Inspect fixture', { exact: true }).waitFor();
  await upcoming.getByText(upcomingRows[1], { exact: true }).waitFor();
  expect(await today.locator('li').allTextContents()).toEqual(['Inspect fixture']);
  expect(await upcoming.locator('li').allTextContents()).toEqual(upcomingRows);
  await upcoming.getByText('Upcoming · 2028-06-08 through 2028-06-14', { exact: true }).waitFor();
  const select = async id => {
    await project.getByLabel('Project public ID').fill(id);
    await project.getByRole('button', { name: 'Show project' }).click();
  };
  await select('missing-project');
  await project.getByRole('status').filter({ hasText: 'Project unavailable' }).waitFor();
  expect(await project.locator('li').count()).toBe(0);
  expect(await today.locator('li').allTextContents()).toEqual(['Inspect fixture']);
  expect(await upcoming.locator('li').allTextContents()).toEqual(upcomingRows);
  await select('field-review');
  await project.getByText('Close review', { exact: true }).waitFor();
  const projectRows = ['Check regulator', 'Close review'];
  expect((await project.locator('li').allTextContents()).sort()).toEqual(projectRows);

  const write = await t.fetch('/api/v1/tasks/update', { method: 'POST',
    headers: { authorization: 'Bearer ' + writer.secret, 'content-type': 'application/json' },
    body: JSON.stringify({ workspacePublicId: workspace.publicId, publicId: 'target', expectedRevision: 1,
      operationId: crypto.randomUUID(), patch: { title: 'Fixture inspected' }, reason: 'Review completed' }),
  });
  expect(write.status).toBe(200);
  expect(await write.json()).toMatchObject({ publicId: 'target', revision: 2 });
  const refresh = today.getByRole('button', { name: 'Refresh' });
  await refresh.click();
  await today.getByText('Fixture inspected', { exact: true }).waitFor();
  expect(await today.locator('li').allTextContents()).toEqual(['Fixture inspected']);
  expect(await upcoming.locator('li').allTextContents()).toEqual(upcomingRows);
  expect((await project.locator('li').allTextContents()).sort()).toEqual(projectRows);

  await owner.mutation(api.agentCredentials.revoke, { workspaceId: workspace._id, publicId: reader.publicId });
  await refresh.click();
  for (const view of [today, upcoming, project]) {
    await view.getByRole('status').filter({ hasText: 'Access ended' }).waitFor();
    expect(await view.locator('li').count()).toBe(0);
    expect(await view.getByRole('button', { name: 'Refresh' }).isDisabled()).toBe(true);
  }
  expect(await project.getByLabel('Project public ID').inputValue()).toBe('');
  const todayFilter = { kind: 'planned', from: '2028-06-07', until: '2028-06-08' };
  const upcomingFilter = { kind: 'planned', from: '2028-06-08', until: '2028-06-15' };
  const responses = calls.map(({ status, body }) => ({ status, filter: body.filter }));
  expect(responses.slice(0, 2)).toEqual(expect.arrayContaining([
    { status: 200, filter: todayFilter }, { status: 200, filter: upcomingFilter },
  ]));
  expect(responses.slice(2)).toEqual([
    { status: 404, filter: { kind: 'project', projectPublicId: 'missing-project' } },
    { status: 200, filter: { kind: 'project', projectPublicId: 'field-review' } },
    { status: 200, filter: todayFilter },
    { status: 401, filter: todayFilter },
  ]);
}, 30_000);

test('packaged selection capture appears in the inbox and opens its source after an owner updates a renamed path', async () => {
  const { t, owner, workspace, issue } = await backendFixture();
  const { secret } = await issue('Synthetic capture editor', ['tasks:read', 'tasks:write']);
  const { page, origin, calls } = await browserFixture(t, ['list', 'obsidian/capture']);
  const name = 'capture-editor';
  const vaultName = 'Synthetic device vault';
  const original = 'Projects/Fixture #1.md';
  const renamed = 'Archive/Fixture renamed.md';
  const decoy = 'Archive/Fixture #1.md';
  const selection = 'Inspect the pressure regulator';
  const noteBody = `# Equipment review\n${selection}\nPrivate synthetic note text`;
  const vaultAlias = 'Shared equipment notes';
  await mountTaskBlocks(page, { name, secret, vaultName, notes: { [original]: noteBody, [decoy]: 'Different note' } });
  await connectToday(page, { origin, workspace: workspace.publicId, name, allowCapture: true });
  await page.getByText('Inspect fixture', { exact: true }).waitFor();
  await page.evaluate(({ selection, original }) => window.fixture.editorCommand('capture-selection', selection, original), { selection, original });
  const title = page.getByLabel(/Task title/);
  expect(await title.inputValue()).toBe(selection);
  await page.getByText(original, { exact: true }).waitFor();
  await page.getByLabel('Vault alias', { exact: true }).fill(vaultAlias);
  expect(calls.map(call => call.endpoint)).toEqual(['list']);
  await page.getByRole('button', { name: 'Send to Klaxon' }).click();
  await page.getByText('Task created in Klaxon.', { exact: true }).waitFor();
  const captureCalls = calls.filter(call => call.endpoint === 'obsidian/capture');
  expect(captureCalls).toEqual([{ endpoint: 'obsidian/capture', status: 200, body: {
    publicId: expect.any(String), operationId: expect.any(String), title: selection,
    vaultAlias, notePath: original, workspacePublicId: workspace.publicId,
  } }]);

  const workspaceId = workspace._id;
  const paginationOpts = { cursor: null, numItems: 25 };
  const inbox = () => owner.query(api.tasks.list, { workspaceId, filter: { kind: 'status', status: 'inbox' }, paginationOpts });
  const capturedInbox = await inbox();
  expect(capturedInbox.page).toMatchObject([{ title: selection, publicId: captureCalls[0].body.publicId, status: 'inbox', revision: 1 }]);
  const taskId = capturedInbox.page[0]._id;
  const listLinks = () => owner.query(api.links.list, { workspaceId, taskId, paginationOpts });
  const sourceLinks = await listLinks();
  expect(sourceLinks.page).toMatchObject([{ provider: 'obsidian', relationship: 'reference', editable: true, revision: 1,
    canonicalUrl: 'obsidian://open?vault=Shared%20equipment%20notes&file=Projects%2FFixture%20%231.md' }]);
  const source = sourceLinks.page[0];
  const open = canonicalUrl => page.evaluate(url => window.fixture.openLink(url),
    localObsidianNoteUrl(vaultName, parseObsidianNote(canonicalUrl).notePath));
  expect(await open(source.canonicalUrl)).toEqual([{ path: original, body: noteBody }]);

  await page.evaluate(({ original, renamed }) => window.fixture.rename(original, renamed), { original, renamed });
  expect(await open(source.canonicalUrl)).toHaveLength(1);
  await page.getByText('Note missing or renamed. Update its path in Klaxon.', { exact: true }).waitFor();
  expect((await inbox()).page).toEqual(capturedInbox.page);

  await owner.mutation(api.links.apply, { workspaceId, taskId, operationId: crypto.randomUUID(), command: {
    kind: 'link.edit', publicId: source.publicId, expectedRevision: source.revision, url: formatObsidianNote(vaultAlias, renamed),
  } });
  const editedLinks = await listLinks();
  expect(editedLinks.page).toMatchObject([{ publicId: source.publicId, revision: 2, provider: 'obsidian',
    canonicalUrl: 'obsidian://open?vault=Shared%20equipment%20notes&file=Archive%2FFixture%20renamed.md' }]);
  expect(await open(editedLinks.page[0].canonicalUrl)).toEqual([{ path: original, body: noteBody }, { path: renamed, body: noteBody }]);
  expect((await inbox()).page).toEqual(capturedInbox.page);
}, 30_000);

test('a vault session explicitly opts into Complete and Reopen and reviews a concurrent edit', async () => {
  const { t, workspace, issue } = await backendFixture();
  const device = await issue('Synthetic Obsidian device', ['tasks:read', 'tasks:write']);
  const peer = await issue('Synthetic second client', ['tasks:read', 'tasks:write']);
  const { page, origin, calls } = await browserFixture(t, ['list', 'complete', 'reopen']);
  const name = 'fixture-device';
  const settings = { origin, workspace: workspace.publicId, name };
  await mountTaskBlocks(page, { name, secret: device.secret });
  await connectToday(page, settings);
  const today = page.locator('[data-language="klaxon-today"]');
  const row = today.locator('li');
  await row.filter({ hasText: 'Inspect fixture' }).waitFor();
  const complete = row.getByRole('button', { name: 'Complete', exact: true });
  const reopen = row.getByRole('button', { name: 'Reopen', exact: true });
  expect(await complete.count()).toBe(0);
  expect(await reopen.count()).toBe(0);
  expect(calls.map(call => call.endpoint)).toEqual(['list']);

  const peerRequest = (endpoint, fields = {}) => t.fetch('/api/v1/tasks/' + endpoint, { method: 'POST',
    headers: { authorization: 'Bearer ' + peer.secret, 'content-type': 'application/json' },
    body: JSON.stringify({ workspacePublicId: workspace.publicId, publicId: 'target', ...fields }),
  });
  async function peerReads(status, revision) {
    const result = await peerRequest('get');
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ publicId: 'target', status, revision });
  }
  await connectToday(page, { ...settings, allowChanges: true });
  await complete.waitFor();
  const competingEdit = await peerRequest('update', { expectedRevision: 1, operationId: crypto.randomUUID(),
    reason: 'Second client review', patch: { title: 'Inspect revised fixture' } });
  expect(competingEdit.status).toBe(200);
  expect(await competingEdit.json()).toMatchObject({ publicId: 'target', revision: 2 });
  await complete.click();
  await today.getByText(/The task changed/).waitFor();
  await row.filter({ hasText: 'Inspect revised fixture' }).waitFor();
  const changes = () => calls.filter(call => call.endpoint !== 'list');
  expect(changes()).toMatchObject([{ endpoint: 'complete', status: 409, body: { publicId: 'target', expectedRevision: 1 } }]);
  await peerReads('ready', 2);
  await complete.click();
  await reopen.waitFor();
  await peerReads('done', 3);
  await reopen.click();
  await complete.waitFor();
  await peerReads('ready', 4);
  expect(changes()).toMatchObject([
    { endpoint: 'complete', status: 409, body: { publicId: 'target', expectedRevision: 1 } },
    { endpoint: 'complete', status: 200, body: { publicId: 'target', expectedRevision: 2, reason: 'Marked complete in Obsidian' } },
    { endpoint: 'reopen', status: 200, body: { publicId: 'target', expectedRevision: 3, reason: 'Reopened in Obsidian' } },
  ]);
  expect(new Set(changes().map(call => call.body.operationId)).size).toBe(3);
}, 30_000);

async function checkDesktopBlocks({ page, openNote, t, owner, workspaceId }) {
  const [today, tomorrow] = await page.evaluate(() => [0, 1].map(offset => {
    const day = new Date();
    day.setDate(day.getDate() + offset);
    return day.toLocaleDateString('sv-SE');
  }));
  await t.run(async ({ db }) => {
    await db.insert('tasks', taskRecord(workspaceId, 'desktop-today', { title: 'Desktop daily task', plannedDate: today }));
    await db.insert('tasks', taskRecord(workspaceId, 'desktop-tomorrow', { title: 'Desktop upcoming task', plannedDate: tomorrow }));
  });
  await page.evaluate(() => window.app.vault.create('Planner.md', ['today', 'upcoming', 'project']
    .map(kind => '```klaxon-' + kind + '\n```').join('\n\n')).then(() => true));
  await openNote('Planner.md');
  await page.evaluate(async () => {
    const leaf = window.app.workspace.activeLeaf;
    const view = leaf.getViewState();
    await leaf.setViewState({ ...view, state: { ...view.state, mode: 'preview' } });
  });
  const reading = page.locator('.workspace-leaf.mod-active .markdown-reading-view');
  const todayTask = reading.locator('li').filter({ hasText: 'Desktop daily task' });
  const todayBlock = reading.getByText('Planned today', { exact: true }).locator('..');
  await todayBlock.getByRole('button', { name: 'Refresh', exact: true }).click();
  await reading.getByText(tomorrow + ' · Desktop upcoming task', { exact: true }).waitFor();
  await reading.getByLabel('Project public ID').fill('field-review');
  await reading.getByRole('button', { name: 'Show project' }).click();
  await reading.getByText('Check regulator', { exact: true }).waitFor();
  const read = () => owner.query(api.tasks.get, { workspaceId, publicId: 'desktop-today' });
  await todayTask.getByRole('button', { name: 'Complete', exact: true }).click();
  await todayTask.getByRole('button', { name: 'Reopen', exact: true }).waitFor();
  expect(await read()).toMatchObject({ status: 'done', revision: 2 });
  await todayTask.getByRole('button', { name: 'Reopen', exact: true }).click();
  await todayTask.getByRole('button', { name: 'Complete', exact: true }).waitFor();
  expect(await read()).toMatchObject({ status: 'ready', revision: 3 });
}

if (process.env.KLAXON_TEST_OBSIDIAN_EXE) {
  test('installed Windows Obsidian captures a selection, edits tasks from Reading view and opens a repaired source link', async () => {
    const { verifyDesktopNotes } = await import('../../obsidian/desktop-notes.mjs');
    const { t, workspace, owner, issue } = await backendFixture();
    const { secret } = await issue('Disposable desktop plugin', ['tasks:read', 'tasks:write']);
    const { withDesktopBackend } = await import('../../obsidian/desktop-loopback.mjs');
    await withDesktopBackend(t, async ({ origin, pin, captures }) => {
      await verifyDesktopNotes(process.env.KLAXON_TEST_OBSIDIAN_EXE, async ({ page, source, marker, openNote }) => {
        const requestFailures = [];
        page.on('requestfailed', request => {
          if (request.url().startsWith(origin + '/')) requestFailures.push(request.failure().errorText);
        });
        await page.evaluate(value => {
          window.app.secretStorage.setSecret('klaxon-fixture', value);
          window.app.commands.executeCommandById('klaxon-today:connect');
        }, secret);
        await page.getByLabel('Klaxon HTTPS origin').fill(origin);
        await page.getByLabel('Workspace public ID').fill(workspace.publicId);
        await page.getByLabel('Keychain entry').selectOption('klaxon-fixture');
        await page.getByLabel('Allow selected text capture this session').check();
        await page.getByLabel('Allow Complete and Reopen this session').check();
        await page.getByRole('button', { name: 'Connect for this session' }).click();
        await page.waitForFunction(() => ['ready', 'offline', 'error', 'denied'].includes(
          window.app.plugins.getPlugin('klaxon-today').session.snapshot.state));
        const state = await page.evaluate(() => window.app.plugins.getPlugin('klaxon-today').session.snapshot.state);
        expect(state, requestFailures.join(', ')).toBe('ready');
        await page.evaluate(expected => {
          const editor = window.app.workspace.activeLeaf.view.editor;
          if (editor.getLine(0) !== expected) throw Error('Unexpected source note');
          editor.focus();
          editor.setSelection({ line: 0, ch: 0 }, { line: 0, ch: expected.length });
          window.app.commands.executeCommandById('klaxon-today:capture-selection');
        }, marker);
        expect(await page.getByLabel(/Task title/).inputValue()).toBe(marker);
        await page.getByLabel('Vault alias').fill('Desktop planning');
        expect(captures).toHaveLength(0);
        await page.getByRole('button', { name: 'Send to Klaxon' }).click();
        await page.getByText('Task created in Klaxon.', { exact: true }).waitFor();
        expect(captures).toEqual([{ workspacePublicId: workspace.publicId, publicId: expect.any(String),
          operationId: expect.any(String), title: marker, notePath: source, vaultAlias: 'Desktop planning' }]);
        const paginationOpts = { cursor: null, numItems: 10 };
        const workspaceId = workspace._id;
        const inbox = await owner.query(api.tasks.list, { workspaceId, filter: { kind: 'status', status: 'inbox' }, paginationOpts });
        expect(inbox.page).toMatchObject([{ publicId: captures[0].publicId, title: marker, revision: 1 }]);
        const links = await owner.query(api.links.list, { workspaceId, taskId: inbox.page[0]._id, paginationOpts });
        expect(links.page).toMatchObject([{ canonicalUrl: formatObsidianNote('Desktop planning', source) }]);
        await page.locator('.modal').getByRole('button', { name: 'Close', exact: true }).click();
        await checkDesktopBlocks({ page, openNote, t, owner, workspaceId });
      }, pin);
    });
  }, 90_000);
}

if (process.env.KLAXON_TEST_ANDROID_OBSIDIAN === '1') {
  test('installed Android Obsidian reads Today and retries a reviewed capture after a lost response', async () => {
    const { withOfflineObsidian } = await import('../../obsidian/android-notes.mjs');
    const { prepareCaptureVault } = await import('../../obsidian/android-capture.mjs');
    const { withWebViewForward } = await import('../../../spikes/p0/native/smoke.mjs');
    const { serial } = await import('../../native/smoke/android-emulator.mjs');
    const { t, owner, workspace, issue } = await backendFixture();
    const grant = await issue('Disposable Android plugin', ['tasks:read', 'tasks:write']);
    const source = 'Planning/Mobile capture.md';
    const selected = 'Review sprint notes';
    const origin = 'https://klaxon.invalid';
    const workspaceId = workspace._id;
    const captures = [];
    try {
      await withOfflineObsidian(async (adb, fixture) => {
        const pid = adb('shell', 'pidof', 'md.obsidian');
        expect(pid).toMatch(/^\d+$/);
        await withWebViewForward(adb, serial, 'localabstract:webview_devtools_remote_' + pid, async port => {
          const browser = await chromium.connectOverCDP('ws://127.0.0.1:' + port + '/devtools/browser', { noDefaults: true });
          try {
            const pages = browser.contexts().flatMap(context => context.pages());
            const matching = [];
            for (const page of pages) {
              if (await page.evaluate(name => window.app?.vault?.getName() === name && !document.hidden, fixture.vault)) matching.push(page);
            }
            expect(matching).toHaveLength(1);
            const page = matching[0];
            page.setDefaultTimeout(15000);
            await page.route(origin + '/**', async route => {
              const request = route.request();
              const path = new URL(request.url()).pathname;
              if (!['/api/v1/tasks/list', '/api/v1/obsidian/capture'].includes(path) ||
                  !['POST', 'OPTIONS'].includes(request.method())) return route.fulfill({ status: 404, body: '' });
              const result = await t.fetch(path, { method: request.method(), headers: request.headers(), body: request.postData() });
              if (request.method() === 'POST' && path.endsWith('/capture') && result.ok) {
                captures.push(request.postDataJSON());
                if (captures.length === 1) return route.abort('failed');
              }
              await route.fulfill({ status: result.status, headers: Object.fromEntries(result.headers), body: await result.text() });
            });
            // Only this test page sees connectivity. The guest has no external network.
            await page.evaluate(async secret => {
              Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
              await window.app.secretStorage.setSecret('android-reader', secret);
            }, grant.secret);
            const today = await page.evaluate(() => {
              const date = new Date();
              return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(number => String(number).padStart(2, '0')).join('-');
            });
            await t.run(({ db }) => db.insert('tasks', taskRecord(workspaceId, 'mobile-read', { title: 'Android field check', plannedDate: today })));
            fixture.dispatch('Mobile tasks.md');
            await page.waitForFunction(() => window.app.workspace.getActiveFile()?.path === 'Mobile tasks.md');
            await page.evaluate(async () => {
              const leaf = window.app.workspace.activeLeaf;
              const state = leaf.getViewState();
              await leaf.setViewState({ ...state, state: { ...state.state, mode: 'preview' } });
              window.app.commands.executeCommandById('klaxon-today:connect');
            });
            await page.getByLabel('Klaxon HTTPS origin').fill(origin);
            await page.getByLabel('Workspace public ID').fill(workspace.publicId);
            await page.getByLabel('Keychain entry').selectOption('android-reader');
            await page.getByLabel('Allow selected text capture this session').check();
            await page.getByRole('button', { name: 'Connect for this session' }).click();
            await page.getByRole('listitem').filter({ hasText: /^Android field check$/ }).waitFor();
            fixture.dispatch(source);
            await page.waitForFunction(path => window.app.workspace.getActiveFile()?.path === path, source);
            await page.evaluate(async selection => {
              const leaf = window.app.workspace.activeLeaf;
              const state = leaf.getViewState();
              await leaf.setViewState({ ...state, state: { ...state.state, mode: 'source' } });
              const editor = leaf.view.editor;
              if (editor.getLine(2) !== selection) throw Error('Unexpected fixture selection');
              editor.focus();
              editor.setSelection({ line: 2, ch: 0 }, { line: 2, ch: selection.length });
              window.app.commands.executeCommandById('klaxon-today:capture-selection');
            }, selected);
            const title = page.getByLabel(/Task title/);
            expect(await title.inputValue()).toBe(selected);
            await title.fill('Reviewed Android task');
            await page.getByLabel('Vault alias', { exact: true }).fill('Field notes');
            expect(captures).toHaveLength(0);
            await page.getByRole('button', { name: 'Send to Klaxon' }).click();
            await page.getByRole('button', { name: 'Retry same capture' }).click();
            await page.getByText('Task created in Klaxon.', { exact: true }).waitFor();
          } finally {
            await browser.close();
          }
        });
      }, prepareCaptureVault);
      expect(captures).toHaveLength(2);
      expect(captures[0]).toEqual({
        workspacePublicId: workspace.publicId, notePath: source, title: 'Reviewed Android task', vaultAlias: 'Field notes',
        publicId: expect.any(String), operationId: expect.any(String),
      });
      expect(captures[1]).toEqual(captures[0]);
      const paginationOpts = { cursor: null, numItems: 10 };
      const inbox = await owner.query(api.tasks.list, { workspaceId, filter: { kind: 'status', status: 'inbox' }, paginationOpts });
      expect(inbox.page).toMatchObject([{ publicId: captures[0].publicId, title: 'Reviewed Android task', revision: 1 }]);
      const links = await owner.query(api.links.list, { workspaceId, taskId: inbox.page[0]._id, paginationOpts });
      expect(links.page).toMatchObject([{ canonicalUrl: formatObsidianNote('Field notes', source) }]);
    } finally {
      await owner.mutation(api.agentCredentials.revoke, { workspaceId, publicId: grant.publicId });
    }
  }, 900_000);
}
