import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, relative, sep } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { capture, interceptDevelopment, deployment, task, workingWeek } from './development-transport.mjs';

const mount = '/klaxon/foundation/';
const root = fileURLToPath(new URL('../', import.meta.url));
const contentTypes = {
  '.css': 'text/css',
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.woff2': 'font/woff2',
};
let developmentOutput;
let developmentBuild;
after(() => developmentOutput && rm(developmentOutput, { recursive: true, force: true }));

async function serveDist(t, dist = join(root, 'dist')) {
  const files = await readdir(dist, { recursive: true, withFileTypes: true });
  const assets = new Map();

  for (const file of files.filter(file => file.isFile())) {
    const path = join(file.parentPath, file.name);
    const url = mount + relative(dist, path).split(sep).map(encodeURIComponent).join('/');
    assets.set(url, {
      contents: await readFile(path),
      type: contentTypes[extname(path)] ?? 'application/octet-stream',
    });
  }

  assert.ok(assets.has(`${mount}index.html`), 'Run npm run verify or npm run build first');
  assets.set(mount, assets.get(`${mount}index.html`));

  const server = createServer((request, response) => {
    const asset = assets.get(request.url);
    if (!asset) {
      response.writeHead(404).end();
      return;
    }

    response.writeHead(200, { 'Content-Type': asset.type, 'Cache-Control': 'no-store' }).end(asset.contents);
  });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

test('the built app loads and reloads below a static mount using only local assets', { timeout: 30_000 }, async (t) => {
  const origin = await serveDist(t);
  const entry = `${origin}${mount}`;
  const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
  t.after(() => browser.close());

  const context = await browser.newContext({ serviceWorkers: 'block' });
  const unexpectedRequests = [];
  await context.route('**/*', route => {
    const url = route.request().url();
    if (url.startsWith(entry)) return route.continue();
    unexpectedRequests.push(url);
    return route.abort();
  });
  await context.routeWebSocket('**/*', socket => {
    unexpectedRequests.push(socket.url());
    return socket.close();
  });

  const missing = await context.request.get(`${entry}missing-route`);
  assert.equal(missing.status(), 404);

  const page = await context.newPage();
  const responses = new Map();
  const pageErrors = [];
  const failedRequests = [];
  page.on('response', response => responses.set(response.url(), response.status()));
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('requestfailed', request => failedRequests.push(request.url()));
  const heading = page.getByRole('heading', { level: 1, name: 'Klaxon', exact: true });

  page.setDefaultTimeout(5_000);
  for (const navigate of [() => page.goto(entry), () => page.reload()]) {
    responses.clear();
    const response = await navigate();
    assert.equal(response?.status(), 200);
    assert.equal(page.url(), entry);
    await heading.waitFor();
    assert.equal(await page.locator('meta[name="klaxon-development-origin"]').count(), 0);

    const scripts = await page.locator('script[type="module"][src]').evaluateAll(elements => elements.map(element => element.src));
    const styles = await page.locator('link[rel="stylesheet"][href]').evaluateAll(elements => elements.map(element => element.href));
    assert.ok(scripts.length > 0, 'expected the compiled JavaScript module');
    assert.ok(styles.length > 0, 'expected the compiled stylesheet');
    for (const url of [...scripts, ...styles]) {
      assert.ok(url.startsWith(entry), `asset resolved outside the mount: ${url}`);
      assert.equal(responses.get(url), 200, `asset did not load: ${url}`);
    }

    assert.deepEqual([...responses.values()].filter(status => status !== 200), [], 'HTTP errors');
    assert.deepEqual(unexpectedRequests, [], 'requests outside the static mount');
    assert.deepEqual(failedRequests, [], 'failed requests');
    assert.deepEqual(pageErrors, [], 'runtime errors');
  }
});

async function buildDevelopment() {
  const output = developmentOutput = await mkdtemp(join(root, '.verification-browser-'));
  const build = spawnSync(process.execPath, [
    join(root, 'node_modules/vite/bin/vite.js'), 'build', '--mode', 'development', '--outDir', output,
  ], {
    cwd: root,
    env: { ...process.env, KLAXON_PUBLIC_DEV_ORIGIN: deployment },
    encoding: 'utf8',
    timeout: 90_000,
  });
  assert.ifError(build.error);
  assert.equal(build.status, 0, build.stderr);
  return output;
}

async function openDevelopment(t, { native = false, hash = '#/inbox', viewport, touch = false, timezoneId, theme, now } = {}) {
  const output = await (developmentBuild ??= buildDevelopment());
  const entry = (await serveDist(t, output)) + mount;
  const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block', viewport, isMobile: touch, hasTouch: touch, timezoneId });
  const transport = await interceptDevelopment(context, t, entry);
  if (native) await context.addInitScript(() => Object.defineProperty(globalThis, '__TAURI_INTERNALS__', { value: {} }));
  // The theme a person chose on this device, as Settings saves it.
  if (theme) await context.addInitScript(value => globalThis.localStorage.setItem('klaxon.planner.theme', value), theme);
  const page = await context.newPage();
  // A fixed clock, for pages that draw the present moment.
  if (now) await page.clock.setFixedTime(new Date(now));
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'runtime errors'));
  page.setDefaultTimeout(5_000);
  await page.goto(entry + hash);
  return { page, transport };
}

/**
 * Follow a planner link, opening the More menu first when the route is not in the top or bottom bar.
 * Upcoming, Waiting and No date are tabs inside the Tasks page: the page is opened first, then its tab.
 * Today is the Board, which the phone bar calls Today and the desktop bar calls Board.
 */
async function openRoute(page, name) {
  if (taskTabs.includes(name)) {
    const tabs = page.getByRole('tablist', { name: 'Task views', exact: true });
    if (!await tabs.isVisible()) await openRoute(page, 'Tasks');
    // A tab's name can end with a count, as in "Waiting · 2".
    await tabs.getByRole('tab', { name: new RegExp(`^${name}( · |$)`) }).click();
    return;
  }
  if (name === 'Today' && !await page.getByRole('link', { name, exact: true }).first().isVisible()) name = 'Board';
  const link = page.getByRole('link', { name, exact: true }).first();
  if (!await link.isVisible()) await page.getByRole('button', { name: 'More', exact: true }).click();
  // The phone More sheet is short; pages it leaves out are opened by their address.
  if (!await link.isVisible() && directRoutes[name]) {
    await page.keyboard.press('Escape');
    await page.evaluate(hash => { globalThis.location.hash = hash; }, directRoutes[name]);
    return;
  }
  await link.click();
}
const taskTabs = ['Upcoming', 'Waiting', 'No date'];
const directRoutes = { Inbox: '#/inbox', Calendar: '#/calendar', Capture: '#/capture', Activity: '#/activity' };

async function signIn(page, password = 'inert-password', username = 'test-owner') {
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

/** The desktop offers Sign out in Settings only. This goes there, signs out, and leaves the sign-in screen at the
 *  route the test was on, so signing in again returns to the same page. */
async function signOut(page) {
  const hash = new URL(page.url()).hash;
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: 'General', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  await page.evaluate(value => { globalThis.location.hash = value; }, hash);
}

/** Settings lists its sections (beside the open one on a computer); this opens one by its key: general, connections,
 *  agents, tags, workspaces or backup. Sections stay mounted while another is open, so a draft survives the visit. */
async function openSettings(page, key) {
  await page.locator(`[data-row="${key}"]`).click();
}

/** The Connections section. Its list opens one connection at a time, in place. */
const connectionsSection = page => page.locator('section[aria-label="Connections"]');

/** Signs in at Settings, opens Connections and returns its first list read. */
async function openConnections(t, options = {}) {
  const { page, transport } = await openDevelopment(t, { hash: '#/settings', ...options });
  await signIn(page);
  await openSettings(page, 'connections');
  const section = connectionsSection(page);
  const feed = await transport.connectionReads.next();
  assert.equal(feed.name, 'connections:list');
  return { page, transport, section, feed, button: name => section.getByRole('button', { name, exact: true }) };
}

/** Opens one listed connection and returns its sync history read, which starts with the page. */
async function openConnection(transport, section, publicId) {
  await section.locator(`[data-connection-id="${publicId}"]`).click();
  const history = await transport.connectionReads.next();
  assert.equal(history.name, 'connections:checkpoints');
  assert.equal(history.args.publicId, publicId);
  return history;
}

test('Settings handles a denied export and cancels a pending export on navigation', { timeout: 60_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
  const downloads = [];
  page.on('download', file => downloads.push(file.suggestedFilename()));
  await signIn(page);
  await openSettings(page, 'backup');
  const section = page.getByRole('region', { name: 'Workspace backup' });
  const button = section.getByRole('button', { name: 'Export workspace' });
  await button.click();
  const denied = await transport.exportReads.next();
  denied.fail('FORBIDDEN');
  await section.getByRole('alert').filter({ hasText: 'Workspace owner access is required' }).waitFor();
  await assert.doesNotReject(denied.removed(), 'unsubscribe after export denial');
  await button.click();
  const pending = await transport.exportReads.next();
  assert.ok(await section.getByRole('button', { name: 'Preparing export…' }).isDisabled());
  await openRoute(page, 'Inbox');
  await section.waitFor({ state: 'detached' });
  await assert.doesNotReject(pending.removed(), 'unsubscribe when leaving Settings');
  assert.deepEqual(downloads, []);
});

test('Settings retains an unconfirmed restore only for its owner and retries the original archive', { timeout: 90_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
  await signIn(page);
  await openSettings(page, 'backup');
  const file = page.getByLabel('Workspace backup file');
  const name = 'synthetic-workspace.json';
  await file.setInputFiles({ name, mimeType:'application/json', buffer:Buffer.alloc(1280 * 1024 + 1) });
  await page.getByText('Choose a workspace backup of 1.25 MiB or less.').waitFor();
  await file.setInputFiles({ name, mimeType:'application/json', buffer:Buffer.from('{}'.padEnd(1280 * 1024)) });
  await page.getByRole('button', { name:'Cancel restore' }).click();
  const archive = JSON.stringify({ synthetic: 'résumé' });
  await file.setInputFiles({ name, mimeType:'application/json', buffer:Buffer.from(archive) });
  await page.getByRole('button', { name:'Restore as new workspace' }).click();
  const first = await transport.restoreWrites.next();
  assert.equal(first.args.archive, archive);
  assert.match(first.args.operationId, /^[a-f0-9-]{36}$/i);
  // The restore waits behind Workspaces: its section stays mounted, so the retry is still held.
  await openSettings(page, 'workspaces');
  await page.getByRole('button', {name:'Browse workspaces'}).click();
  await page.getByRole('link', {name:/Prior copy/}).click();
  await page.getByText('Save or discard your draft before leaving this view.').waitFor();
  await page.getByRole('button', {name:'Sign out', exact:true}).click();
  await page.getByText('The new workspace may already exist. Signing out discards this retry.').waitFor();
  await page.getByRole('button', {name:'Stay signed in'}).click();
  transport.expire();
  await signIn(page, 'inert-password', 'test-other');
  await openSettings(page, 'backup');
  await file.waitFor();
  assert.equal(await page.getByText(name, {exact:true}).count(), 0);
  assert.equal(await page.getByRole('button', { name:'Retry restore' }).count(), 0);
  await page.getByRole('button', { name:'Sign out' }).click();
  await signIn(page);
  await openSettings(page, 'backup');
  await page.getByRole('button', { name:'Retry restore' }).click();
  const retry = await transport.restoreWrites.next();
  assert.deepEqual(retry.args, first.args);
  retry.succeed();
  await page.getByRole('link', { name:'Open restored workspace' }).waitFor();
  await file.setInputFiles({ name, mimeType:'application/json', buffer:Buffer.from(archive) });
  await page.getByRole('button', { name:'Restore as new workspace' }).click();
  (await transport.restoreWrites.next()).fail();
  await page.getByRole('button', { name:'Discard restore retry' }).click();
  await page.getByText('Check Your workspaces for the copy before starting another restore.').waitFor();
  await openRoute(page, 'Inbox');
  assert.equal(new URL(page.url()).hash, '#/inbox');
});

async function openConnectionConsent(t) {
  const { page, transport, section: integrations, feed, button } = await openConnections(t);
  feed.respond([]);
  // The longer way round: Microsoft sign-in, a GitHub App, or teams picked by hand.
  await button('Connect another way').click();
  await integrations.getByRole('heading', { level: 1, name: 'Connect another way', exact: true }).waitFor();
  return { page, transport, integrations, button };
}

test('Settings connection consent clears provider selections and restores least-privilege defaults', async t => {
  const { integrations, button, transport } = await openConnectionConsent(t);
  // The page's own title takes focus; the form is below it.
  await integrations.getByRole('heading', { level: 1, name: 'Connect another way', exact: true }).and(integrations.locator(':focus')).waitFor();
  await integrations.getByRole('heading', { name: 'Connection consent', exact: true }).waitFor();
  const provider = integrations.getByRole('combobox', { name: 'Provider', exact: true });
  const account = integrations.getByLabel('Account ID', { exact: true });
  const checks = integrations.getByLabel('Include check status');
  await integrations.getByLabel('Linear team IDs').fill('team-1');
  await account.fill('any owner*');
  await button('Review consent').click();
  await integrations.getByRole('alert').filter({ hasText: /account ID/i }).waitFor();
  assert.equal(await button('Save consent').count(), 0);
  await account.fill('linear-owner');
  await button('Review consent').click();
  await integrations.getByRole('heading', { name: 'Review connection consent' }).and(integrations.locator(':focus')).waitFor();
  await integrations.getByText('read', { exact: true }).waitFor();
  await button('Edit selection').click();
  await provider.selectOption('outlook');
  assert.equal(await account.inputValue(), '');
  assert.equal(await integrations.getByLabel('Outlook calendar IDs').inputValue(), '');
  assert.equal(await integrations.getByLabel('Outlook metadata').inputValue(), 'busy_only');
  await integrations.getByLabel('Outlook metadata').selectOption('minimal');
  await provider.selectOption('github');
  assert.equal(await checks.isChecked(), false);
  await checks.check();
  await provider.selectOption('outlook');
  assert.equal(await integrations.getByLabel('Outlook metadata').inputValue(), 'busy_only');
  await provider.selectOption('github');
  assert.equal(await checks.isChecked(), false);
  await account.fill('gh-owner');
  const repositories = integrations.getByLabel('GitHub repositories');
  for (const invalid of ['org/*', 'org/repo\nOrg/Repo', 'org/..',
    Array.from({ length: 65 }, (_, i) => `org/repo-${i}`).join('\n')]) {
    await repositories.fill(invalid);
    await button('Review consent').click();
    await integrations.getByRole('alert').waitFor();
    assert.equal(await button('Save consent').count(), 0);
  }
  await repositories.fill('org/project');
  await button('Review consent').click();
  await integrations.getByRole('heading', { name: 'Review connection consent' }).waitFor();
  await integrations.getByText('pull_requests:read', { exact: false }).waitFor();
  assert.equal(transport.connectionWrites.count, 0);
  await button('Edit selection').click();
  await button('Cancel').click();
  await button('Discard edits').click();
  await button('Connect another way').and(integrations.locator(':focus')).waitFor();
  assert.equal(transport.connectionWrites.count, 0);
});

test('Settings connection consent requires review and retries the original request only for its owner', async t => {
  const { page, integrations, button, transport } = await openConnectionConsent(t);
  await integrations.getByRole('combobox', { name: /^Provider\b/ }).selectOption('outlook');
  await integrations.getByLabel('Account ID', { exact: true }).fill('calendar-owner');
  await integrations.getByLabel('Outlook calendar IDs').fill('work-calendar');
  await page.context().setOffline(true);
  await page.getByText('Offline. Task changes are paused.').waitFor();
  assert.ok(await integrations.getByLabel('Outlook calendar IDs').isDisabled());
  assert.ok(await button('Review consent').isDisabled());
  await page.context().setOffline(false);
  await button('Review consent').click();
  const review = integrations.getByRole('region', { name: 'Review connection consent' });
  await review.waitFor();
  assert.match(await review.innerText(), /Personal/);
  assert.match(await review.innerText(), /personal-public/);
  await review.getByText('work-calendar', { exact: true }).waitFor();
  await integrations.getByText('Calendars.ReadBasic', { exact: false }).waitFor();
  assert.equal(transport.connectionWrites.count, 0);
  await page.context().setOffline(true);
  await page.getByText('Offline. Task changes are paused.').waitFor();
  assert.ok(await button('Save consent').isDisabled());
  await page.context().setOffline(false);
  await button('Save consent').click();
  const first = await transport.connectionWrites.next();
  assert.equal(first.name, 'connections:consent');
  assert.match(first.args.operationId, /^[0-9a-f-]{36}$/i);
  assert.deepEqual(first.args, { workspaceId: 'personal-workspace', operationId: first.args.operationId,
    provider: 'outlook', accountId: 'calendar-owner', scopeIds: ['work-calendar'],
    requestedScopes: ['Calendars.ReadBasic'], metadataPolicy: 'busy_only' });
  first.fail();
  await button('Retry consent').waitFor();
  transport.expire();
  await page.getByText(/session expired/i).waitFor();
  await signIn(page, 'inert-password', 'test-other');
  await openSettings(page, 'connections');
  (await transport.connectionReads.next()).respond([]);
  await button('Connect another way').waitFor();
  assert.equal(await button('Retry consent').count(), 0);
  assert.ok(!(await integrations.innerText()).includes('calendar-owner'));
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await signIn(page);
  await openSettings(page, 'connections');
  const ownerConnections = await transport.connectionReads.next();
  // The form comes back open for its owner, but offers no retry until the connections have loaded.
  await integrations.getByRole('heading', { level: 1, name: 'Connect another way', exact: true }).waitFor();
  assert.equal(await button('Retry consent').count(), 0);
  assert.ok(!(await integrations.innerText()).includes('calendar-owner'));
  ownerConnections.respond([]);
  await button('Retry consent').click();
  const retry = await transport.connectionWrites.next();
  assert.equal(retry.name, first.name);
  assert.deepEqual(retry.args, first.args);
  retry.succeed();
  await button('Connect another way').waitFor();
  await integrations.getByRole('status').filter({ hasText: /sign.in|authoriz/i }).waitFor();
});

test('Settings connection consent lets an owner correct a duplicate GitHub account and review again', async t => {
  const { integrations, button, transport } = await openConnectionConsent(t);
  await integrations.getByRole('combobox', { name: /^Provider\b/ }).selectOption('github');
  const account = integrations.getByLabel('Account ID', { exact: true });
  const repositories = integrations.getByLabel('GitHub repositories');
  await account.fill('existing-account');
  await repositories.fill('org/first\norg/second');
  await integrations.getByLabel('Include check status').check();
  await button('Review consent').click();
  await button('Save consent').click();
  const duplicate = await transport.connectionWrites.next();
  assert.equal(duplicate.name, 'connections:consent');
  assert.deepEqual([...duplicate.args.requestedScopes].sort(), ['checks:read', 'pull_requests:read']);
  assert.equal(duplicate.args.metadataPolicy, 'minimal');
  assert.deepEqual(duplicate.args.scopeIds, ['org/first', 'org/second']);
  duplicate.fail({ code: 'CONNECTION_EXISTS' });
  await integrations.getByRole('alert').filter({ hasText: /already|existing/i }).waitFor();
  assert.equal(await button('Retry consent').count(), 0);
  assert.equal(await repositories.inputValue(), 'org/first\norg/second');
  await account.fill('different-account');
  await integrations.getByLabel('Include check status').uncheck();
  await button('Review consent').click();
  assert.equal(transport.connectionWrites.count, 1);
  await button('Save consent').click();
  const updated = await transport.connectionWrites.next();
  assert.notEqual(updated.args.operationId, duplicate.args.operationId);
  assert.equal(updated.args.accountId, 'different-account');
  assert.deepEqual(updated.args.requestedScopes, ['pull_requests:read']);
  updated.succeed();
  await button('Connect another way').waitFor();
});

test('Settings reads saved consent only for the chosen row and hides its selectors on switch or disconnect', async t => {
  const { page, transport, section: integrations, feed, button } = await openConnections(t);
  const github = { publicId: 'github-choice-1', revision: 2, state: 'active', provider: 'github',
    metadataPolicy: 'minimal', resourceCount: 1, requestedScopes: ['pull_requests:read'], grantedScopes: ['pull_requests:read'],
    updatedAt: 1700000000000, purgeComplete: false };
  const outlook = { ...github, publicId: 'outlook-choice-2', provider: 'outlook', metadataPolicy: 'busy_only',
    requestedScopes: ['Calendars.ReadBasic'], grantedScopes: [], state: 'reauthorization_required' };
  const savedOutlook = { accountId: 'calendar-account', scopeIds: ['private-calendar'], requestedScopes: outlook.requestedScopes,
    metadataPolicy: 'busy_only' };
  feed.respond([github, outlook]);
  // Saved consent is behind Access, on the page of the one connection that was opened.
  const access = integrations.locator('[data-open="access"]');
  const details = integrations.getByRole('region', { name: 'Saved connection consent' });
  const toList = async () => {
    await button('Connections').click();
    await integrations.locator('[data-connection="github"]').waitFor();
  };
  await integrations.locator('[data-connection="outlook"]').waitFor();
  await integrations.getByText('Outlook calendar needs you to sign in.', { exact: true }).waitFor();
  assert.equal(transport.connectionReads.count, 1);
  (await openConnection(transport, integrations, outlook.publicId)).respond([]);
  await integrations.getByRole('heading', { level: 1, name: 'Outlook calendar', exact: true }).waitFor();
  assert.equal(await details.count(), 0);
  assert.equal(transport.connectionReads.count, 2);
  await access.click();
  const first = await transport.connectionReads.next();
  assert.equal(first.name, 'connections:consentDetails');
  assert.deepEqual(first.args, { workspaceId: 'personal-workspace', publicId: outlook.publicId });
  first.respond(savedOutlook);
  await details.getByText('private-calendar', { exact: true }).waitFor();
  // Back to the connection, then to the list, and on to the other connection.
  await button('Outlook calendar').click();
  await access.and(integrations.locator(':focus')).waitFor();
  assert.equal(await details.count(), 0);
  await toList();
  (await openConnection(transport, integrations, github.publicId)).respond([]);
  await access.click();
  const next = await transport.connectionReads.next();
  assert.equal(next.name, 'connections:consentDetails');
  assert.deepEqual(next.args, { workspaceId: 'personal-workspace', publicId: github.publicId });
  assert.ok(!(await integrations.innerText()).includes('private-calendar'));
  next.respond({ accountId: 'repository-account', scopeIds: ['local/review'], requestedScopes: github.requestedScopes,
    metadataPolicy: 'minimal' });
  await details.getByText('local/review', { exact: true }).waitFor();
  next.respond(null);
  await details.getByText('Saved consent unavailable.').waitFor();
  assert.ok(!(await details.innerText()).includes('repository-account'));
  await details.getByRole('button', { name: 'Close saved consent' }).click();
  await details.waitFor({ state: 'hidden' });
  await access.and(integrations.locator(':focus')).waitFor();
  assert.ok(!(await integrations.innerText()).includes('repository-account'));
  await toList();
  (await openConnection(transport, integrations, outlook.publicId)).respond([]);
  await access.click();
  const reopened = await transport.connectionReads.next();
  reopened.respond(savedOutlook);
  await details.getByText('private-calendar', { exact: true }).waitFor();
  await page.context().setOffline(true);
  await page.getByText('Offline. Task changes are paused.').waitFor();
  await details.waitFor({ state: 'hidden' });
  assert.ok(await access.isDisabled());
  await page.context().setOffline(false);
  await page.getByText('Offline. Task changes are paused.').waitFor({ state: 'hidden' });
  assert.equal(await details.count(), 0);
  assert.ok(!(await integrations.innerText()).includes('private-calendar'));
  await access.click();
  (await transport.connectionReads.next()).respond(savedOutlook);
  await details.getByText('private-calendar', { exact: true }).waitFor();
  feed.respond([github, { ...outlook, state: 'disconnected', revision: 3, resourceCount: 0, requestedScopes: [] }]);
  await details.waitFor({ state: 'hidden' });
  assert.ok(!(await integrations.innerText()).includes('private-calendar'));
  // A disconnected connection has no saved consent to review.
  await button('Outlook calendar').click();
  await integrations.locator('[data-open="history"]').waitFor();
  assert.equal(await access.count(), 0);
  assert.equal(transport.connectionWrites.count, 0);
});

test('Settings shows bounded connection health and separates disconnect from confirmed metadata purge', async t => {
  const { page, transport, section, feed, button } = await openConnections(t);
  const dialog = page.getByRole('dialog');
  assert.deepEqual(feed.args.paginationOpts, { cursor: null, numItems: 10 });
  const row = { publicId: 'sample-connector', provider: 'linear', revision: 3, state: 'active',
    resourceCount: 2, grantedScopes: ['read'], requestedScopes: ['read'], updatedAt: 1700000000000, purgeComplete: false,
    accountId: 'never-render-account', secretRef: 'never-render-secret' };
  const listed = section.locator('[data-connection-id="sample-connector"]');
  const hold = section.getByText('Automatic provider refreshes are on hold to reduce deployment usage.', { exact: true });
  feed.respond([row], 'next-page', { automaticImportsDeferred: true });
  await hold.waitFor();
  feed.respond([row], 'next-page');
  await hold.waitFor({ state: 'detached' });
  assert.equal(await section.getByRole('list', { name: 'Work', exact: true }).getByRole('button').count(), 1);
  assert.match(await listed.innerText(), /Linear\s+Connected · 2 teams/);
  // Linear is connected, so only the other providers are offered.
  assert.deepEqual(await section.getByRole('list', { name: 'Add', exact: true }).getByRole('button').evaluateAll(
    all => all.map(element => element.getAttribute('aria-label'))),
  ['Connect GitHub', 'Connect Google Calendar', 'Connect Outlook calendar', 'Connect another way']);
  await button('Next connections').click();
  const next = await transport.connectionReads.next();
  assert.equal(next.args.paginationOpts.cursor, 'next-page');
  next.respond([]);
  await section.getByText('No connections on this page.', { exact: true }).waitFor();
  // The first page is still held by Settings for its own status line, so going back asks for nothing new.
  await button('Previous connections').click();
  await listed.waitFor();
  assert.equal(transport.connectionReads.count, 2);
  const health = await openConnection(transport, section, row.publicId);
  await section.getByRole('heading', { level: 1, name: 'Linear', exact: true }).waitFor();
  const stream = { publicId: 'sample-checkpoint', revision: 7, state: 'exhausted', retryAt: null,
    hasError: true, lastSuccessAt: 1700000000000, lastErrorAt: 1700000001000, cursor: 'never-render-cursor' };
  health.respond([{ ...stream, retryAt: Date.now() + 600_000 }]);
  // The connection's page says in one line whether its history needs a look; the streams are behind it.
  const history = section.locator('[data-open="history"]');
  await history.getByText('1 of 1 needs attention', { exact: true }).waitFor();
  await history.click();
  await section.getByRole('heading', { level: 1, name: 'Sync history', exact: true }).waitFor();
  await button('Reset retry limit').waitFor();
  assert.ok(await button('Reset retry limit').isDisabled());
  health.respond([stream]);
  await button('Reset retry limit').click();
  const reset = await transport.connectionWrites.next();
  assert.equal(reset.name, 'connections:retry');
  assert.equal(reset.args.expectedCheckpointRevision, 7);
  assert.equal(reset.args.expectedRevision, 3);
  reset.succeed();
  await section.getByText('Retry limit reset. The saved sync position was preserved.').waitFor();
  await button('Linear').click();
  assert.equal(await button('Pause').isDisabled(), true);
  feed.respond([{ ...row, revision: 4 }]);
  await button('Pause').click();
  const pause = await transport.connectionWrites.next();
  assert.equal(pause.name, 'connections:pause');
  pause.fail();
  await button('Retry change').click();
  const retry = await transport.connectionWrites.next();
  assert.deepEqual(retry.args, pause.args);
  retry.succeed();
  feed.respond([{ ...row, revision: 5, state: 'paused' }]);
  await button('Resume').click();
  const resume = await transport.connectionWrites.next();
  assert.equal(resume.name, 'connections:resume');
  resume.succeed();
  feed.respond([{ ...row, revision: 6 }]);
  // Disconnect asks first, and Cancel sends nothing.
  await button('Disconnect').click();
  await dialog.getByRole('heading', { name: 'Disconnect Linear?', exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(transport.connectionWrites.count, 4);
  await button('Disconnect').click();
  await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click();
  const disconnect = await transport.connectionWrites.next();
  assert.equal(disconnect.name, 'connections:disconnect');
  assert.equal(disconnect.args.expectedRevision, 6);
  disconnect.succeed();
  feed.respond([{ ...row, state: 'disconnected', revision: 7 }]);
  // Removing what was imported is a second, separate confirmation: from the list or from the connection's own page.
  await section.getByText(/Its imported data is still stored$/).waitFor();
  await button('Remove imported data').waitFor();
  await button('Connections').click();
  const gone = section.getByRole('list', { name: 'Disconnected', exact: true });
  await gone.getByText('Disconnected · its imported data is still stored', { exact: true }).waitFor();
  await gone.getByRole('button', { name: 'Remove imported data for Linear', exact: true }).click();
  await dialog.getByRole('heading', { name: 'Remove imported Linear data?', exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(transport.connectionWrites.count, 5);
  await gone.getByRole('button', { name: 'Remove imported data for Linear', exact: true }).click();
  await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
  const purge = await transport.connectionWrites.next();
  assert.equal(purge.name, 'connections:purgePage');
  assert.equal(purge.args.expectedRevision, 7);
  purge.succeed();
  feed.respond([{ ...row, state: 'disconnected', revision: 8, purgeComplete: true }]);
  await gone.getByText('Disconnected · imported data removed', { exact: true }).waitFor();
  assert.equal(await gone.getByRole('button', { name: 'Remove imported data for Linear', exact: true }).count(), 0);
  assert.ok(!(await section.innerText()).includes('never-render-'));
});

test('Settings shows an expired Outlook sync position until the calendar refresh completes', async t => {
  const { transport, section, feed } = await openConnections(t);
  feed.respond([{ publicId: 'outlook-connection', revision: 1, provider: 'outlook', state: 'active',
    resourceCount: 1, requestedScopes: ['Calendars.Read'], grantedScopes: ['Calendars.Read'], purgeComplete: false }]);
  const health = await openConnection(transport, section, 'outlook-connection');
  const stream = { publicId: 'calendar-stream', revision: 2, state: 'resync_required', retryAt: null,
    lastSuccessAt: Date.UTC(2023, 5, 7), lastErrorAt: Date.UTC(2024, 5, 7), hasError: true };
  health.respond([stream]);
  await section.locator('[data-open="history"]').click();
  const refresh = section.getByText('Calendar refresh required', { exact: true });
  const explanation = section.getByText(/last confirmed meetings.*visible.*complete calendar refresh/i);
  const lastSuccess = section.getByText(/^Last successful sync/);
  await refresh.waitFor();
  await explanation.waitFor();
  assert.match(await lastSuccess.innerText(), /2023/);
  assert.equal(await section.getByRole('button', { name: 'Reset retry limit' }).count(), 0);
  assert.equal(await section.getByText(/^Retry available/).count(), 0);

  const exhausted = { ...stream, revision: 3, retryExhausted: true };
  health.respond([{ ...exhausted, retryAt: Date.now() + 600_000 }]);
  const reset = section.getByRole('button', { name: 'Reset retry limit' });
  await reset.waitFor();
  assert.ok(await reset.isDisabled());
  await section.getByText(/reset.*another complete calendar refresh/i).waitFor();
  health.respond([{ ...exhausted, retryAt: Date.now() - 1000 }]);
  await reset.click();
  const retry = await transport.connectionWrites.next();
  assert.equal(retry.name, 'connections:retry');
  assert.equal(retry.args.expectedCheckpointRevision, 3);
  retry.succeed();
  await section.getByRole('status').filter({ hasText: /another complete calendar refresh/i }).waitFor();
  await refresh.waitFor();
  assert.match(await lastSuccess.innerText(), /2023/);

  health.respond([{ ...stream, revision: 4, state: 'ready', lastSuccessAt: Date.UTC(2025, 5, 7), lastErrorAt: null, hasError: false }]);
  await section.getByText('Ready', { exact: true }).waitFor();
  assert.equal(await refresh.count(), 0);
  assert.equal(await explanation.count(), 0);
  assert.match(await lastSuccess.innerText(), /2025/);
});

test('Settings requests the chosen Outlook calendar and respects per-calendar refresh eligibility', async t => {
  const { transport, section, feed, button } = await openConnections(t);
  const row = { publicId: 'outlook-owner', revision: 3, provider: 'outlook', state: 'active',
    resourceCount: 2, requestedScopes: ['Calendars.ReadBasic'], grantedScopes: ['Calendars.ReadBasic'], purgeComplete: false };
  feed.respond([row]);
  await section.locator('[data-connection="outlook"]').getByText('Connected · 2 calendars', { exact: true }).waitFor();
  assert.equal(transport.outlookCalendarReads.count, 0);
  const history = await openConnection(transport, section, row.publicId);
  const stream = { publicId: 'work-checkpoint', revision: 8, state: 'resync_required', retryAt: null,
    lastSuccessAt: null, lastErrorAt: null, hasError: true };
  history.respond([stream]);
  const calendars = await transport.outlookCalendarReads.next();
  assert.deepEqual(calendars.args, { workspaceId: 'personal-workspace', publicId: 'outlook-owner' });
  const fresh = { calendarId: 'personal-first', checkpointRevision: 0, recovery: false, refreshState: 'ready', retryAt: null };
  const work = { calendarId: 'work-selected', checkpointPublicId: 'work-checkpoint', checkpointRevision: 8,
    recovery: true, refreshState: 'ready', retryAt: null,
    savedWindow: { startAt: Date.parse('2028-03-12T05:00:00Z'), endAt: Date.parse('2028-03-19T04:00:00Z') } };
  const refresh = id => section.getByRole('button', { name: 'Refresh calendar ' + id, exact: true });
  calendars.respond([fresh, work]);
  await section.getByText(/seven.*days.*today/i).waitFor();
  await section.getByText(/complete refresh.*saved calendar window/i).waitFor();
  await section.getByText(/saved window in UTC.*2028-03-12 05:00:00.*excluding 2028-03-19 04:00:00/i).waitFor();
  assert.equal(transport.connectionWrites.count, 0);
  await refresh(work.calendarId).click();
  const first = await transport.connectionWrites.next();
  assert.equal(first.name, 'connections:refreshOutlook');
  assert.match(first.args.operationId, /^[a-f0-9-]{36}$/i);
  assert.deepEqual(first.args, { workspaceId: 'personal-workspace', publicId: row.publicId, expectedRevision: 3,
    operationId: first.args.operationId, calendarId: 'work-selected', expectedCheckpointRevision: 8 });
  assert.ok(await refresh(fresh.calendarId).isDisabled());
  first.fail();
  await section.getByRole('button', { name: 'Retry change' }).click();
  const retry = await transport.connectionWrites.next();
  assert.deepEqual(retry.args, first.args);
  retry.succeed();
  await section.getByText('Calendar refresh requested.').waitFor();
  assert.ok(await section.getByRole('heading', { level: 1, name: 'Outlook calendar', exact: true }).evaluate(node => node === globalThis.document.activeElement));
  for (const refreshState of ['queued', 'exhausted', 'unavailable']) {
    calendars.respond([fresh, { ...work, refreshState }]);
    await section.getByText(new RegExp('^refresh[^.]*' + refreshState, 'i')).waitFor();
    assert.ok(await refresh(work.calendarId).isDisabled());
    assert.ok(await refresh(fresh.calendarId).isEnabled());
    if (refreshState === 'exhausted') {
      // The retry limit is reset from Sync history, where the stream carries its calendar's name.
      history.respond([{ ...stream, retryExhausted: true }]);
      await section.locator('[data-open="history"]').click();
      await section.getByRole('group', { name: 'Sync history for work-selected', exact: true })
        .getByRole('button', { name: 'Reset retry limit' }).waitFor();
      await button('Outlook calendar').click();
    }
  }
  calendars.respond([{ ...work, refreshState: 'deferred', retryAt: Date.now() + 1300 }]);
  await section.getByText(/refresh available after/i).waitFor();
  assert.ok(await refresh(work.calendarId).isDisabled());
  await refresh(work.calendarId).click();
  (await transport.connectionWrites.next()).succeed();
  calendars.respond([{ ...fresh, lastRefreshFailed: true }]);
  await section.getByText(/refresh failed.*try again/i).waitFor();
  assert.ok(await refresh(fresh.calendarId).isEnabled());
  feed.respond([{ ...row, state: 'paused', revision: 4 }]);
  await refresh(fresh.calendarId).waitFor({ state: 'detached' });
  await calendars.removed();
  assert.equal(transport.outlookCalendarReads.count, 1);
});

test('Settings changes automatic refresh for one selected Outlook calendar and shows its next run', async t => {
  const { page, transport, section, feed: connections } = await openConnections(t);
  const connection = { publicId: 'outlook-automatic', revision: 4, provider: 'outlook', state: 'active', resourceCount: 2,
    requestedScopes: ['Calendars.ReadBasic'], grantedScopes: ['Calendars.ReadBasic'], purgeComplete: false };
  connections.respond([connection]);
  (await openConnection(transport, section, connection.publicId)).respond([]);
  const calendars = await transport.outlookCalendarReads.next();
  const work = { calendarId: 'work', checkpointRevision: 3, recovery: false, refreshState: 'ready', retryAt: null };
  const other = { ...work, calendarId: 'personal' };
  const select = id => section.getByRole('combobox', { name: 'Automatic refresh for ' + id, exact: true });
  calendars.respond([work, other]);
  await select('work').waitFor();
  assert.equal(await select('work').inputValue(), '0');
  assert.deepEqual(await select('work').getByRole('option').allTextContents(), ['Off', 'Every hour', 'Every 6 hours', 'Every 24 hours']);
  await page.context().setOffline(true);
  await page.getByText('Offline. Task changes are paused.').waitFor();
  assert.ok(await select('work').isDisabled());
  assert.equal(transport.connectionWrites.count, 0);
  await page.context().setOffline(false);
  await select('work').selectOption('6');
  const enroll = await transport.connectionWrites.next();
  assert.equal(enroll.name, 'connections:setOutlookCadence');
  assert.deepEqual(enroll.args, { workspaceId: 'personal-workspace', publicId: connection.publicId, expectedRevision: 4,
    calendarId: 'work', expectedCheckpointRevision: 3, expectedCadenceRevision: 0, intervalHours: 6, operationId: enroll.args.operationId });
  assert.match(enroll.args.operationId, /^[0-9a-f-]{36}$/i);
  assert.ok(await select('personal').isDisabled());
  const nextAt = Date.UTC(2028, 6, 10, 2);
  enroll.succeed();
  const enabled = { ...work, checkpointRevision: 4, cadence: { revision: 1, intervalHours: 6, nextAt } };
  calendars.respond([enabled, other]);
  await section.getByText(/Next automatic refresh/).waitFor();
  // A hold on every automatic import shows on the calendar as a deferred refresh.
  connections.respond([connection], null, { automaticImportsDeferred: true });
  await section.getByText(/Next automatic check/).waitFor();
  await section.getByText('Automatic refresh deferred to reduce deployment usage.', { exact: true }).waitFor();
  calendars.respond([{ ...enabled, cadence: { ...enabled.cadence, usageDeferred: true } }, other]);
  connections.respond([connection]);
  const deferred = section.getByText('Automatic refresh deferred to reduce deployment usage.', { exact: true });
  await deferred.waitFor({ timeout: 3000 });
  assert.equal(await section.getByText(/Next automatic check/).locator('time').getAttribute('datetime'), new Date(nextAt).toISOString());
  assert.equal(await select('work').inputValue(), '6');
  assert.equal(await section.getByText(/Next automatic refresh/).count(), 0);
  calendars.respond([enabled, other]);
  await deferred.waitFor({ state: 'detached' });
  await section.getByText(/Next automatic refresh/).waitFor();
  assert.equal(await section.locator('time[datetime="' + new Date(nextAt).toISOString() + '"]').count(), 1);
  assert.equal(await select('work').inputValue(), '6');
  assert.equal(await select('personal').inputValue(), '0');
  await select('work').selectOption('24');
  const change = await transport.connectionWrites.next();
  assert.equal(change.args.expectedCadenceRevision, 1);
  assert.equal(change.args.intervalHours, 24);
  change.succeed();
  calendars.respond([{ ...enabled, cadence: { revision: 2, intervalHours: 24, nextAt } }, other]);
  await page.waitForFunction(() => globalThis.document.querySelector('select[aria-label="Automatic refresh for work"]')?.value === '24');
  calendars.respond([{ ...enabled, refreshState: 'unavailable', cadence: { revision: 2, intervalHours: 24, nextAt } }, other]);
  await section.getByText('Refresh unavailable for this calendar.').waitFor();
  assert.ok(await select('work').getByRole('option', { name: 'Every hour' }).isDisabled());
  assert.ok(await select('work').getByRole('option', { name: 'Off' }).isEnabled());
  await select('work').selectOption('0');
  const stop = await transport.connectionWrites.next();
  assert.equal(stop.args.expectedCadenceRevision, 2);
  assert.equal(stop.args.intervalHours, 0);
  stop.succeed();
  calendars.respond([{ ...work, cadence: { revision: 3, intervalHours: 0 }, refreshState: 'exhausted' }, other]);
  await section.getByText(/refresh retries exhausted/i).waitFor();
  assert.ok(await select('work').isDisabled());
  assert.equal(await select('work').inputValue(), '0');
  assert.equal(await section.getByText(/Next automatic refresh/).count(), 0);
  assert.ok(await select('personal').isEnabled());
  connections.respond([{ ...connection, state: 'paused', revision: 5 }]);
  await section.getByText(/choose an interval again after resuming/i).waitFor();
  assert.equal(await select('work').count(), 0);
  assert.equal(transport.connectionWrites.count, 3);
});

test('Settings explains a saved automatic refresh failure when the owner opens the calendar later', async t => {
  const { transport, section, feed } = await openConnections(t);
  feed.respond([{ publicId: 'outlook-automatic', revision: 4, provider: 'outlook', state: 'active',
    resourceCount: 1, requestedScopes: ['Calendars.ReadBasic'], grantedScopes: ['Calendars.ReadBasic'], purgeComplete: false }]);
  (await openConnection(transport, section, 'outlook-automatic')).respond([]);
  const calendars = await transport.outlookCalendarReads.next();
  const work = { calendarId: 'work', checkpointRevision: 4, recovery: false, refreshState: 'ready', retryAt: null };
  calendars.respond([{ ...work, lastRefreshFailed: true, cadence: { revision: 3, intervalHours: 0, stopReason: 'read_failed' } }]);
  const guidance = section.getByText(/Automatic refresh stopped because the scheduled read failed/i);
  await guidance.waitFor();
  assert.match(await guidance.innerText(), /Refresh calendar.*manually.*interval.*restart/i);
  assert.equal(await section.getByText('The previous refresh failed. Try again.').count(), 0);
  assert.ok(await section.getByRole('button', { name: 'Refresh calendar work', exact: true }).isEnabled());
  assert.equal(await section.getByRole('combobox', { name: 'Automatic refresh for work', exact: true }).inputValue(), '0');
  assert.equal(transport.connectionWrites.count, 0);
  calendars.respond([{ ...work, lastRefreshFailed: true, cadence: { revision: 4, intervalHours: 0 } }]);
  await section.getByText('The previous refresh failed. Try again.').waitFor();
  assert.equal(await guidance.count(), 0);
});

test('Settings restores an ambiguous automatic refresh change for the original owner only', async t => {
  const { page, transport, section, feed } = await openConnections(t);
  const connection = { publicId: 'outlook-automatic', revision: 4, provider: 'outlook', state: 'active', resourceCount: 1,
    requestedScopes: ['Calendars.ReadBasic'], grantedScopes: ['Calendars.ReadBasic'], purgeComplete: false };
  feed.respond([connection]);
  (await openConnection(transport, section, connection.publicId)).respond([]);
  (await transport.outlookCalendarReads.next()).respond([{ calendarId: 'work', checkpointRevision: 9, recovery: false,
    refreshState: 'ready', retryAt: null, cadence: { revision: 5, intervalHours: 0 } }]);
  await section.getByRole('combobox', { name: 'Automatic refresh for work', exact: true }).selectOption('1');
  const change = await transport.connectionWrites.next();
  assert.equal(change.args.expectedCadenceRevision, 5);
  assert.equal(change.args.expectedCheckpointRevision, 9);
  assert.equal(change.args.intervalHours, 1);
  change.fail();
  const retry = section.getByRole('button', { name: 'Retry change' });
  await retry.waitFor();
  transport.expire();
  await page.getByRole('alert').getByText(/session expired/i).waitFor();
  await signIn(page, 'inert-password', 'test-other');
  await openSettings(page, 'connections');
  (await transport.connectionReads.next()).respond([]);
  await section.getByText('Nothing connected yet.').waitFor();
  assert.equal(await retry.count(), 0);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  await signIn(page);
  await openSettings(page, 'connections');
  (await transport.connectionReads.next()).respond([{ ...connection, revision: 5 }]);
  await section.getByRole('alert').filter({ hasText: 'The last change is unconfirmed. Retry to check its result.' }).waitFor();
  await retry.click();
  const replay = await transport.connectionWrites.next();
  assert.equal(replay.name, 'connections:setOutlookCadence');
  assert.deepEqual(replay.args, change.args);
  replay.succeed();
  await section.getByText('Automatic refresh updated.').waitFor();
});

test('Settings refreshes the upcoming Outlook week and keeps the saved dates until the new week finishes', async t => {
  const { page, transport, section, feed: list } = await openConnections(t);
  const connection = { publicId: 'outlook-weeks', revision: 4, provider: 'outlook', state: 'active', resourceCount: 5,
    requestedScopes: ['Calendars.ReadBasic'], grantedScopes: ['Calendars.ReadBasic'], purgeComplete: false };
  list.respond([connection]);
  (await openConnection(transport, section, connection.publicId)).respond([]);
  const feed = await transport.outlookCalendarReads.next();
  const savedWindow = { startAt: Date.UTC(2028, 9, 29, 5), endAt: Date.UTC(2028, 10, 5, 5) };
  const nextWindow = { startAt: Date.UTC(2028, 10, 3, 5), endAt: Date.UTC(2028, 10, 10, 6) };
  const eligible = { calendarId: 'work', checkpointRevision: 7, recovery: false, refreshState: 'ready', retryAt: null,
    savedWindow, canAdvanceWindow: true };
  feed.respond([eligible,
    { ...eligible, calendarId: 'already-current', canAdvanceWindow: false },
    { ...eligible, calendarId: 'expired', recovery: true },
    { ...eligible, calendarId: 'incomplete', hasMore: true },
    { calendarId: 'new', checkpointRevision: 0, recovery: false, refreshState: 'ready', retryAt: null }]);
  const advance = section.getByRole('button', { name: 'Refresh upcoming week work', exact: true });
  const refresh = section.getByRole('button', { name: 'Refresh calendar work', exact: true });
  await advance.waitFor();
  assert.equal(await section.getByRole('button', { name: /^Refresh upcoming week / }).count(), 1);
  await page.context().setOffline(true);
  await page.getByText('Offline. Task changes are paused.').waitFor();
  assert.ok(await advance.isDisabled());
  assert.equal(transport.connectionWrites.count, 0);
  await page.context().setOffline(false);
  await advance.click();
  const first = await transport.connectionWrites.next();
  assert.equal(first.name, 'connections:refreshOutlook');
  assert.deepEqual(first.args, { workspaceId: 'personal-workspace', publicId: connection.publicId, expectedRevision: 4,
    operationId: first.args.operationId, expectedCheckpointRevision: 7, calendarId: 'work', advanceWindow: true });
  first.succeed();
  feed.respond([{ ...eligible, canAdvanceWindow: false, nextWindow, refreshState: 'queued' }]);
  await section.getByText(/upcoming window in UTC.*2028-11-03 05:00:00.*excluding 2028-11-10 06:00:00/i).waitFor();
  const prior = section.getByText(/saved window in UTC.*2028-10-29 05:00:00.*excluding 2028-11-05 05:00:00/i);
  await prior.waitFor();
  assert.equal(await advance.count(), 0);
  assert.ok(await refresh.isDisabled());
  feed.respond([{ ...eligible, checkpointRevision: 8, canAdvanceWindow: false, nextWindow, lastRefreshFailed: true }]);
  await section.getByText(/resume.*upcoming week/i).waitFor();
  await refresh.click();
  const resumed = await transport.connectionWrites.next();
  assert.equal(resumed.args.advanceWindow, undefined);
  assert.equal(resumed.args.expectedCheckpointRevision, 8);
  assert.notEqual(resumed.args.operationId, first.args.operationId);
  resumed.succeed();
  feed.respond([{ ...eligible, checkpointRevision: 9, canAdvanceWindow: false, savedWindow: nextWindow }]);
  await section.getByText(/saved window in UTC.*2028-11-03 05:00:00.*excluding 2028-11-10 06:00:00/i).waitFor();
  assert.equal(await prior.count(), 0);
  assert.equal(await section.getByText(/upcoming window in UTC/i).count(), 0);
  await page.clock.install({ time: new Date('2028-11-03T23:59:50Z') });
  feed.respond([{ ...eligible, checkpointRevision: 9, canAdvanceWindow: false, savedWindow: nextWindow,
    advanceAvailableAt: Date.parse('2028-11-04T00:00:00Z') }]);
  await page.clock.fastForward(9_000);
  assert.equal(await advance.count(), 0);
  await page.clock.fastForward(1_000);
  await advance.waitFor();
});

test('Settings can keep the saved Outlook week after a failed refresh and preserve the retry delay', async t => {
  const { page, transport, section, feed: list } = await openConnections(t);
  const connection = { publicId: 'outlook-weeks', revision: 4, provider: 'outlook', state: 'active', resourceCount: 1,
    requestedScopes: ['Calendars.ReadBasic'], grantedScopes: ['Calendars.ReadBasic'], purgeComplete: false };
  list.respond([connection]);
  (await openConnection(transport, section, connection.publicId)).respond([]);
  const feed = await transport.outlookCalendarReads.next();
  const saved = { calendarId: 'work', checkpointRevision: 8, recovery: false, refreshState: 'queued', retryAt: null,
    savedWindow: { startAt: Date.UTC(2028, 10, 1), endAt: Date.UTC(2028, 10, 8) } };
  const pending = { ...saved, nextWindow: { startAt: Date.UTC(2028, 10, 7), endAt: Date.UTC(2028, 10, 14) } };
  feed.respond([pending]);
  const keep = section.getByRole('button', { name: 'Keep saved week work', exact: true });
  const refresh = section.getByRole('button', { name: 'Refresh calendar work', exact: true });
  await keep.waitFor();
  assert.ok(await keep.isEnabled());
  assert.ok(await refresh.isDisabled());
  feed.respond([{ ...pending, refreshState: 'exhausted' }]);
  await section.getByText(/refresh retries exhausted/i).waitFor();
  assert.ok(await keep.isEnabled());
  const retryAt = Date.now() + 120_000;
  feed.respond([{ ...pending, refreshState: 'deferred', retryAt, checkpointRevision: 9 }]);
  await section.getByText(/refresh available after/i).waitFor();
  await page.context().setOffline(true);
  await page.getByText('Offline. Task changes are paused.').waitFor();
  assert.ok(await keep.isDisabled());
  await page.context().setOffline(false);
  await keep.click();
  const first = await transport.connectionWrites.next();
  assert.equal(first.name, 'connections:cancelOutlookWindow');
  assert.deepEqual(first.args, { workspaceId: 'personal-workspace', publicId: connection.publicId, expectedRevision: 4,
    operationId: first.args.operationId, expectedCheckpointRevision: 9, calendarId: 'work' });
  first.fail();
  const retry = section.getByRole('button', { name: 'Retry change' });
  await retry.waitFor();
  transport.expire();
  await page.getByRole('alert').getByText(/session expired/i).waitFor();
  await signIn(page, 'inert-password', 'test-other');
  await openSettings(page, 'connections');
  (await transport.connectionReads.next()).respond([]);
  await section.getByText('Nothing connected yet.').waitFor();
  assert.equal(await retry.count(), 0);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  await signIn(page);
  await openSettings(page, 'connections');
  (await transport.connectionReads.next()).respond([connection]);
  await retry.click();
  const replay = await transport.connectionWrites.next();
  assert.equal(replay.name, first.name);
  assert.deepEqual(replay.args, first.args);
  replay.succeed();
  await section.getByRole('status').filter({ hasText: /saved week.*retry/i }).waitFor();
  (await openConnection(transport, section, connection.publicId)).respond([]);
  await page.clock.install({ time: new Date(retryAt - 3_000) });
  const deferred = { ...saved, refreshState: 'deferred', retryAt, advanceAvailableAt: retryAt, checkpointRevision: 10 };
  (await transport.outlookCalendarReads.next()).respond([deferred,
    { ...deferred, calendarId: 'blocked', refreshState: 'unavailable' },
    { ...deferred, calendarId: 'out-of-retries', refreshState: 'exhausted' }]);
  const work = section.getByRole('group', { name: 'Outlook calendar work', exact: true });
  await work.getByText(/saved window in UTC.*2028-11-01.*excluding 2028-11-08/i).waitFor();
  assert.equal(await keep.count(), 0);
  assert.equal(await section.getByText(/upcoming window in UTC/i).count(), 0);
  assert.ok(await refresh.isDisabled());
  const advance = work.getByRole('button', { name: 'Refresh upcoming week work', exact: true });
  assert.equal(await advance.count(), 0);
  await page.clock.fastForward(3_000);
  await advance.waitFor();
  assert.ok(await refresh.isEnabled());
  assert.ok(await advance.isEnabled());
  assert.equal(await section.getByRole('button', { name: /^Refresh upcoming week / }).count(), 1);
  for (const other of ['blocked', 'out-of-retries']) {
    assert.ok(await section.getByRole('button', { name: 'Refresh calendar ' + other, exact: true }).isDisabled());
  }
  assert.equal(transport.connectionWrites.count, 2);
});

for (const upcomingWeek of [false, true]) {
  test('Settings restores an ambiguous ' + (upcomingWeek ? 'upcoming week' : 'first') + ' Outlook refresh for the original owner only', async t => {
    const { page, transport, section, feed } = await openConnections(t);
    const connection = { publicId: 'outlook-pair', revision: 2, provider: 'outlook', state: 'active',
      resourceCount: 1, requestedScopes: ['Calendars.ReadBasic'], grantedScopes: ['Calendars.ReadBasic'], purgeComplete: false };
    feed.respond([connection]);
    (await openConnection(transport, section, connection.publicId)).respond([]);
    const calendar = { calendarId: 'chosen', checkpointRevision: 0, recovery: false, refreshState: 'ready', retryAt: null };
    (await transport.outlookCalendarReads.next()).respond([upcomingWeek ? { ...calendar, canAdvanceWindow: true,
      checkpointRevision: 6, savedWindow: { startAt: Date.UTC(2028, 0, 1), endAt: Date.UTC(2028, 0, 8) } } : calendar]);
    await section.getByRole('button', { name: upcomingWeek ? 'Refresh upcoming week chosen' : 'Refresh calendar chosen' }).click();
    const first = await transport.connectionWrites.next();
    assert.equal(first.args.expectedCheckpointRevision, upcomingWeek ? 6 : 0);
    assert.equal(first.args.advanceWindow, upcomingWeek || undefined);
    first.fail();
    const retry = section.getByRole('button', { name: 'Retry change' });
    await retry.waitFor();
    transport.expire();
    await page.getByRole('alert').getByText(/session expired/i).waitFor();
    await signIn(page, 'inert-password', 'test-other');
    await openSettings(page, 'connections');
    (await transport.connectionReads.next()).respond([]);
    await section.getByText('Nothing connected yet.').waitFor();
    assert.equal(await retry.count(), 0);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
    await signIn(page);
    await openSettings(page, 'connections');
    (await transport.connectionReads.next()).respond([{ ...connection, revision: 3 }]);
    await retry.click();
    const replay = await transport.connectionWrites.next();
    assert.deepEqual(replay.args, first.args);
    replay.succeed();
    await section.getByText('Calendar refresh requested.').waitFor();
    assert.equal(transport.outlookCalendarReads.count, 1);
  });
}

test('Settings requests one selected Linear page and preserves its operation ID during retry', async t => {
  const { page, transport, section, feed, button } = await openConnections(t);
  const row = { publicId: 'linear-owner', revision: 3, provider: 'linear', state: 'active',
    resourceCount: 2, requestedScopes: ['read'], grantedScopes: ['read'], purgeComplete: false };
  feed.respond([row]);
  await section.locator('[data-connection="linear"]').waitFor();
  assert.equal(transport.linearTeamReads.count, 0);
  (await openConnection(transport, section, row.publicId)).respond([]);
  const teams = await transport.linearTeamReads.next();
  assert.deepEqual(teams.args, { workspaceId: 'personal-workspace', publicId: row.publicId });
  const first = { teamId: 'team-a', checkpointRevision: 0, refreshState: 'ready', hasNextPage: false };
  const other = { ...first, teamId: 'team-b', refreshState: 'unavailable' };
  // The connection's page has one short line for each team; the dates of its last page and last full scan are in Sync history.
  const team = section.getByRole('group', { name: 'Linear team team-a', exact: true });
  const line = team.locator('.ks-sub');
  const recorded = section.locator('.ks-row').filter({ hasText: 'team-a' });
  const pageStatus = recorded.getByText(/^Last successful page/);
  const scanStatus = recorded.getByText(/^Last complete team scan/);
  const openHistory = async () => {
    await section.locator('[data-open="history"]').click();
    await section.getByRole('heading', { level: 1, name: 'Sync history', exact: true }).waitFor();
  };
  const closeHistory = async () => {
    await button('Linear').click();
    await team.waitFor();
  };
  const refresh = button('Refresh Linear team team-a');
  const next = button('Load next page for Linear team team-a');
  teams.respond([first, other]);
  await refresh.waitFor();
  assert.equal(await line.innerText(), 'Not refreshed yet');
  await section.getByRole('group', { name: 'Linear team team-b', exact: true }).getByText('Refresh unavailable for this team', { exact: true }).waitFor();
  assert.equal(await button('Refresh Linear team team-b').count(), 0);
  await openHistory();
  assert.match(await pageStatus.innerText(), /none recorded/i);
  assert.match(await scanStatus.innerText(), /not yet confirmed/i);
  await closeHistory();
  await page.context().setOffline(true);
  await page.getByText('Offline. Task changes are paused.').waitFor();
  assert.ok(await refresh.isDisabled());
  assert.equal(transport.connectionWrites.count, 0);
  await page.context().setOffline(false);
  await refresh.click();
  const start = await transport.connectionWrites.next();
  assert.equal(start.name, 'connections:refreshLinearTeam');
  assert.match(start.args.operationId, /^[a-f0-9-]{36}$/i);
  assert.deepEqual(start.args, { ...teams.args, expectedRevision: 3, expectedCheckpointRevision: 0,
    teamId: 'team-a', operationId: start.args.operationId });
  start.fail();
  await button('Retry change').click();
  const retry = await transport.connectionWrites.next();
  assert.deepEqual(retry.args, start.args);
  retry.succeed();
  await section.getByText('Team refresh requested.', { exact: true }).waitFor();
  const continued = { ...first, checkpointRevision: 7, hasNextPage: true, lastSuccessAt: Date.UTC(2025, 1, 3) };
  teams.respond([{ ...continued, refreshState: 'queued' }, other]);
  await team.getByText(/^Refreshed .* · refresh queued$/).waitFor();
  assert.equal(await refresh.count(), 0);
  assert.equal(await next.count(), 0);
  await openHistory();
  assert.match(await scanStatus.innerText(), /not yet confirmed/i);
  await closeHistory();
  const priorScan = { ...continued, lastCompleteScanAt: Date.UTC(2025, 1, 1) };
  teams.respond([{ ...priorScan, refreshState: 'exhausted' }, other]);
  await team.getByText('Retries used up. Reset the retry limit in Sync history, then pick an interval.', { exact: true }).waitFor();
  assert.equal(await next.count(), 0);
  await openHistory();
  assert.equal(await scanStatus.locator('time').getAttribute('datetime'), '2025-02-01T00:00:00.000Z');
  await closeHistory();
  teams.respond([{ ...priorScan, refreshState: 'deferred', retryAt: Date.now() + 1500 }, other]);
  await team.getByText(/can refresh again after/i).waitFor();
  assert.equal(await next.count(), 0);
  // Once the delay has passed, the page still to load is offered.
  await next.waitFor();
  await team.getByText(/^Refreshed .* · more issues to load$/).waitFor();
  await openHistory();
  assert.equal(await pageStatus.locator('time').getAttribute('datetime'), '2025-02-03T00:00:00.000Z');
  await closeHistory();
  assert.equal(transport.connectionWrites.count, 2);
  await next.click();
  const continuation = await transport.connectionWrites.next();
  assert.equal(continuation.name, start.name);
  assert.notEqual(continuation.args.operationId, start.args.operationId);
  assert.deepEqual(continuation.args, { ...start.args, operationId: continuation.args.operationId, expectedCheckpointRevision: 7 });
  continuation.succeed();
  teams.respond([{ ...first, checkpointRevision: 8, lastSuccessAt: Date.UTC(2025, 1, 5), lastCompleteScanAt: Date.UTC(2025, 1, 5) }, other]);
  await refresh.waitFor();
  assert.equal(await team.getByText(/more issues to load/).count(), 0);
  await openHistory();
  assert.equal(await scanStatus.locator('time').getAttribute('datetime'), '2025-02-05T00:00:00.000Z');
  teams.respond([{ ...first, checkpointRevision: 8, lastSuccessAt: Date.UTC(2025, 1, 5) }, other]);
  await recorded.getByText(/Last complete team scan.*not yet confirmed/i).waitFor();
  await closeHistory();
  feed.respond([{ ...row, state: 'paused', revision: 4 }]);
  await teams.removed();
  assert.equal(await next.count(), 0);
  assert.equal(await refresh.count(), 0);
});

test('Settings schedules one selected Linear team, blocks offline changes and replays an uncertain interval change', async t => {
  const { page, transport, section, feed, button } = await openConnections(t);
  const select = id => section.getByRole('combobox', { name: 'Automatic refresh for Linear team ' + id, exact: true });
  const connection = { publicId: 'linear-automatic', revision: 5, provider: 'linear', state: 'active', resourceCount: 2,
    requestedScopes: ['read'], grantedScopes: ['read'], purgeComplete: false };
  feed.respond([connection]);
  (await openConnection(transport, section, connection.publicId)).respond([]);
  const teams = await transport.linearTeamReads.next();
  const work = { teamId: 'maintenance', checkpointRevision: 8, refreshState: 'ready', hasNextPage: true };
  const other = { teamId: 'docs', checkpointRevision: 0, refreshState: 'ready', hasNextPage: false };
  teams.respond([work, other]);
  const interval = select('maintenance');
  await interval.waitFor();
  assert.equal(await interval.inputValue(), '0');
  assert.deepEqual(await interval.getByRole('option').allTextContents(), ['Off', 'Every hour', 'Every 6 hours', 'Every 24 hours']);
  const team = section.getByRole('group', { name: 'Linear team maintenance', exact: true });
  await team.getByText('Not refreshed yet · more issues to load', { exact: true }).waitFor();
  await section.getByText(/issues assigned to you, one page per refresh, even when the app is closed/i).waitFor();
  await page.context().setOffline(true);
  await page.getByText('Offline. Task changes are paused.').waitFor();
  assert.ok(await interval.isDisabled());
  assert.equal(transport.connectionWrites.count, 0);
  await page.context().setOffline(false);
  await interval.selectOption('6');
  const first = await transport.connectionWrites.next();
  assert.equal(first.name, 'connections:setLinearCadence');
  assert.match(first.args.operationId, /^[0-9a-f-]{36}$/i);
  assert.deepEqual(first.args, { ...teams.args, teamId: 'maintenance', expectedRevision: 5, expectedCheckpointRevision: 8,
    expectedCadenceRevision: 0, intervalHours: 6, operationId: first.args.operationId });
  assert.equal(await interval.inputValue(), '0');
  assert.ok(await button('Load next page for Linear team maintenance').isDisabled());
  first.fail();
  await button('Retry change').click();
  const replay = await transport.connectionWrites.next();
  assert.equal(replay.name, first.name);
  assert.deepEqual(replay.args, first.args);
  replay.succeed();
  const nextAt = Date.UTC(2028, 0, 3, 14);
  const enabled = { ...work, checkpointRevision: 9, cadence: { revision: 1, intervalHours: 6, nextAt } };
  teams.respond([{ ...enabled, cadence: { ...enabled.cadence, usageDeferred: true } }, other]);
  // Held back to reduce usage: the team's line says so in place of its next run.
  await team.getByText(/ · on hold, next check at /).waitFor({ timeout: 3000 });
  assert.equal(await interval.inputValue(), '6');
  assert.ok(await button('Load next page for Linear team maintenance').isEnabled());
  teams.respond([enabled, other]);
  await team.getByText(/ · next at .*2028/).waitFor();
  assert.equal(await team.getByText(/on hold/).count(), 0);
  assert.equal(await interval.inputValue(), '6');
  assert.equal(await select('docs').inputValue(), '0');
  assert.ok(await button('Load next page for Linear team maintenance').isEnabled());
  await interval.selectOption('0');
  const off = await transport.connectionWrites.next();
  assert.deepEqual(off.args, { ...first.args, operationId: off.args.operationId, expectedCheckpointRevision: 9,
    expectedCadenceRevision: 1, intervalHours: 0 });
  off.succeed();
  teams.respond([{ ...work, cadence: { revision: 2, intervalHours: 0 } }, other]);
  await team.getByText(/next at /).waitFor({ state: 'detached' });
  teams.respond([{ ...work, cadence: { revision: 4, intervalHours: 0, stopReason: 'read_failed' } }, other]);
  await team.getByText('Stopped after a failed read. Pick an interval to start again.', { exact: true }).waitFor();
  assert.equal(await interval.inputValue(), '0');
  assert.ok(await interval.isEnabled());
  feed.respond([{ ...connection, state: 'paused', revision: 6 }]);
  await section.getByText(/choose an interval again after resuming/i).waitFor();
  assert.equal(await interval.count(), 0);
});

test('Settings lists selected GitHub repositories, which are checked when Pull requests opens', async t => {
  const { page, transport, section, feed } = await openConnections(t);
  const connection = { publicId: 'github-automatic', revision: 4, provider: 'github', state: 'active',
    resourceCount: 2, requestedScopes: ['pull_requests:read'], grantedScopes: ['pull_requests:read'], purgeComplete: false };
  feed.respond([connection]);
  await section.locator('[data-connection="github"]').getByText('Connected · 2 repositories', { exact: true }).waitFor();
  assert.equal(transport.githubRepositoryReads.count, 0);
  (await openConnection(transport, section, connection.publicId)).respond([]);
  const read = await transport.githubRepositoryReads.next();
  assert.deepEqual(read.args, { workspaceId: 'personal-workspace', publicId: 'github-automatic' });
  const repo = { repository: 'sample/planner', refreshState: 'ready', checkpointRevision: 2 };
  const other = { repository: 'sample/notes', refreshState: 'unavailable', checkpointRevision: 0 };
  read.respond([repo, other]);
  await section.getByRole('group', { name: 'GitHub repository sample/planner' }).waitFor();
  await section.getByRole('heading', { name: 'Repositories · 2', exact: true }).waitFor();
  await section.getByText('Checked when you open Pull requests', { exact: false }).waitFor();
  await section.getByText('There is no background schedule. Each check adds at most 10 per repository.', { exact: true }).waitFor();
  // There is no schedule to pick any more.
  assert.equal(await section.getByRole('combobox', { name: /Automatic refresh for GitHub repository/ }).count(), 0);
  await section.getByRole('group', { name: 'GitHub repository sample/notes' }).getByText('Klaxon can’t read this repository with the saved token', { exact: true }).waitFor();
  const nextAt = Date.UTC(2028, 0, 3, 14);
  await page.clock.install({ time: new Date(nextAt - 3_000) });
  read.respond([{ ...repo, refreshState: 'cooldown', retryAt: nextAt, checkpointRevision: 3 }, other]);
  await section.getByText(/GitHub rate limit/i).waitFor();
  await page.clock.fastForward(3_000);
  await section.getByText(/GitHub rate limit/i).waitFor({ state: 'detached', timeout: 3000 });
  feed.respond([{ ...connection, state: 'paused', revision: 5 }]);
  await section.getByText('Pull requests are not checked while GitHub is paused.').waitFor();
  await read.removed();
});

test('Settings turns Find my pull requests off and on, retries an unconfirmed change and shows what each repository found', async t => {
  const { transport, section, feed, button } = await openConnections(t);
  const connection = { publicId: 'github-discovery', revision: 4, provider: 'github', state: 'active',
    resourceCount: 2, requestedScopes: ['pull_requests:read'], grantedScopes: ['pull_requests:read'], purgeComplete: false };
  feed.respond([connection]);
  (await openConnection(transport, section, connection.publicId)).respond([]);
  const status = await transport.discoveryReads.next();
  assert.deepEqual(status.args, { workspaceId: 'personal-workspace', publicId: connection.publicId });
  (await transport.githubRepositoryReads.next()).respond([
    { repository: 'sample/planner', refreshState: 'ready', checkpointRevision: 2 },
    { repository: 'sample/notes', refreshState: 'ready', checkpointRevision: 0 }]);
  const toggle = section.getByRole('switch', { name: 'Find my pull requests', exact: true });
  const shows = checked => section.getByRole('switch', { name: 'Find my pull requests', exact: true, checked }).waitFor();
  const repository = name => section.getByRole('group', { name: 'GitHub repository ' + name, exact: true });
  const alert = section.getByRole('alert');
  // The switch shows what the backend has.
  await shows(true);
  status.respond({ enabled: false, repositories: [] });
  await shows(false);
  assert.equal(await repository('sample/planner').locator('.ks-sub').count(), 0);

  // A refused change says so, and the switch goes back to what is saved.
  await toggle.click();
  const refused = await transport.connectionWrites.next();
  assert.equal(refused.name, 'githubDiscovery:setEnabled');
  assert.match(refused.args.operationId, /^[0-9a-f-]{36}$/i);
  assert.deepEqual(refused.args, { workspaceId: 'personal-workspace', publicId: connection.publicId,
    operationId: refused.args.operationId, expectedRevision: 4, enabled: true });
  assert.ok(await toggle.isDisabled());
  refused.fail({ code: 'REVISION_CONFLICT' });
  await alert.filter({ hasText: 'The connection changed. Try again.' }).waitFor();
  await shows(false);
  assert.ok(await toggle.isEnabled());
  assert.equal(await button('Retry change').count(), 0);

  // A change with no answer is held, and Retry sends the same operation again.
  await toggle.click();
  const lost = await transport.connectionWrites.next();
  assert.notEqual(lost.args.operationId, refused.args.operationId);
  assert.deepEqual(lost.args, { ...refused.args, operationId: lost.args.operationId });
  lost.fail();
  await alert.filter({ hasText: 'The change is unconfirmed. Retry to check its result.' }).waitFor();
  assert.ok(await toggle.isDisabled());
  await button('Retry change').click();
  const retry = await transport.connectionWrites.next();
  assert.equal(retry.name, lost.name);
  assert.deepEqual(retry.args, lost.args);
  retry.succeed();
  await alert.waitFor({ state: 'detached' });
  assert.equal(await button('Retry change').count(), 0);

  // Each repository row carries the result of its last check.
  status.respond({ enabled: true, repositories: [
    { repository: 'sample/planner', running: false, lastResult: 'success', lastResultAt: Date.now() - 60_000, lastCreated: 2 },
    { repository: 'sample/notes', running: true }] });
  await shows(true);
  assert.ok(await toggle.isEnabled());
  await repository('sample/planner').getByText(/^Checked .+ · 2 pull requests added$/).waitFor();
  await repository('sample/notes').getByText('Checking now…', { exact: true }).waitFor();
  status.respond({ enabled: true, repositories: [
    { repository: 'sample/planner', running: false, lastResult: 'success', lastResultAt: Date.now() - 30_000, lastCreated: 0 },
    { repository: 'sample/notes', running: false, lastResult: 'rate_limited', lastResultAt: Date.now() - 30_000 }] });
  await repository('sample/notes').getByText(/^GitHub rate limit reached at .+\. Klaxon tries again next time\.$/).waitFor();
  assert.match(await repository('sample/planner').locator('.ks-sub').innerText(), /^Checked [^·]+$/);

  // Turning it off is one more write, as a new operation.
  await toggle.click();
  const off = await transport.connectionWrites.next();
  assert.notEqual(off.args.operationId, lost.args.operationId);
  assert.deepEqual(off.args, { ...refused.args, operationId: off.args.operationId, enabled: false });
  off.succeed();
  status.respond({ enabled: false, repositories: [] });
  await shows(false);
  assert.equal(await alert.count(), 0);
  assert.equal(transport.connectionWrites.count, 4);
});

test('Settings Linear filters narrow selected teams, reject duplicate exclusions and preserve an uncertain save', async t => {
  const { page, transport, section, feed } = await openConnections(t);
  const row = { publicId: 'linear-filter-connection', revision: 3, provider: 'linear', state: 'paused', resourceCount: 2,
    requestedScopes: ['read'], grantedScopes: ['read'], purgeComplete: false };
  feed.respond([row]);
  await section.locator('[data-connection="linear"]').getByText('Paused · 2 teams', { exact: true }).waitFor();
  // Opening the connection reads its filters once, for the summary; the editor uses the same read.
  (await openConnection(transport, section, row.publicId)).respond([]);
  const read = await transport.filterReads.next();
  assert.equal(read.name, 'connectionFilters:get');
  assert.deepEqual(read.args, { workspaceId: 'personal-workspace', publicId: row.publicId });
  const saved = { publicId: row.publicId, revision: 3, consentedTeamIds: ['team-a', 'team-b'],
    selectedTeamIds: null, excludedIssueIds: [], globalFiltersApplied: true };
  await section.getByText('Loading what gets imported…', { exact: true }).waitFor();
  read.respond(saved);
  const summary = term => section.locator('dl .ks-txt').filter({ has: page.getByText(term, { exact: true }) }).locator('dd');
  await summary('Teams').waitFor();
  assert.equal(await summary('Teams').innerText(), 'All 2 teams');
  assert.equal(await summary('Issues to skip').innerText(), 'None');
  assert.equal(await summary('When an issue closes or is unassigned').innerText(), 'Keep the task’s status');
  await section.getByText('Workspace import filters also apply.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Edit import filters', exact: true }).click();
  assert.equal(transport.filterReads.count, 1);
  const editor = page.getByRole('region', { name: 'Linear import filters' });
  const action = editor.getByRole('combobox', { name: 'When an assigned issue closes or becomes unassigned' });
  assert.equal(await action.inputValue(), 'keep');
  await action.selectOption('waiting');
  await editor.getByText('Saving turns off any automatic refresh for this connection. Choose each team’s interval again afterward.').waitFor();
  await editor.getByLabel('All consented teams').uncheck();
  await editor.getByLabel('team-b', { exact: true }).uncheck();
  const exclusions = editor.getByLabel('Excluded issue IDs');
  await exclusions.fill('skip-1\nskip-1');
  await editor.getByRole('button', { name: 'Save filters' }).click();
  await editor.getByText('Enter each excluded issue ID only once.').waitFor();
  await exclusions.fill('skip-1\nskip-2');
  await editor.getByRole('button', { name: 'Save filters' }).click();
  const first = await transport.connectionWrites.next();
  assert.equal(first.name, 'connectionFilters:update');
  assert.deepEqual(first.args.selectedTeamIds, ['team-a']);
  assert.deepEqual(first.args.excludedIssueIds, ['skip-1', 'skip-2']);
  assert.equal(first.args.inactiveIssueAction, 'waiting');
  assert.equal(first.args.expectedRevision, 3);
  first.fail();
  await editor.getByRole('button', { name: 'Retry filter change' }).waitFor();
  transport.expire();
  await page.getByRole('alert').getByText(/session expired/i).waitFor();
  await signIn(page, 'inert-password', 'test-other');
  await openSettings(page, 'connections');
  (await transport.connectionReads.next()).respond([]);
  await page.getByText('Nothing connected yet.').waitFor();
  assert.equal(await editor.count(), 0);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  await signIn(page);
  await openSettings(page, 'connections');
  const list = await transport.connectionReads.next();
  assert.equal(list.name, 'connections:list');
  list.respond([{ ...row, revision: 4 }]);
  // The connection comes back open on its unsaved filters, so its history and its filters are read again.
  const reopened = await transport.connectionReads.next().catch(() => undefined);
  assert.equal(reopened?.name, 'connections:checkpoints', 'the connection reopens on its unconfirmed filter change for its owner');
  reopened.respond([]);
  (await transport.filterReads.next()).respond({ ...saved, revision: 4 });
  await editor.getByRole('button', { name: 'Retry filter change' }).waitFor();
  assert.equal(await action.inputValue(), 'waiting');
  assert.ok(await action.isDisabled());
  await editor.getByRole('button', { name: 'Retry filter change' }).click();
  const retry = await transport.connectionWrites.next();
  assert.deepEqual(retry.args, first.args);
  retry.succeed();
  await section.getByRole('status').filter({ hasText: 'Import filters saved.' }).waitFor();
  await page.getByRole('button', { name: 'Edit import filters', exact: true }).waitFor();
});

test('Settings Linear filters preserve the current inactive issue action across conflicts and filter-only saves', async t => {
  const { page, transport, section, feed } = await openConnections(t);
  const row = { publicId: 'linear-inactive-policy', revision: 3, provider: 'linear', state: 'active', resourceCount: 1,
    requestedScopes: ['read'], grantedScopes: ['read'], purgeComplete: false };
  feed.respond([row]);
  (await openConnection(transport, section, row.publicId)).respond([]);
  const read = await transport.filterReads.next();
  const saved = { publicId: row.publicId, revision: 3, consentedTeamIds: ['team-a'], selectedTeamIds: null,
    excludedIssueIds: [], globalFiltersApplied: false, inactiveIssueAction: 'waiting' };
  read.respond(saved);
  await section.getByText('Your 1 team', { exact: true }).waitFor();
  await section.getByText('Move the task to Waiting', { exact: true }).waitFor();
  assert.equal(await section.getByText('Workspace import filters also apply.', { exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Edit import filters', exact: true }).click();
  const editor = page.getByRole('region', { name: 'Linear import filters' });
  const action = editor.getByRole('combobox');
  const save = editor.getByRole('button', { name: 'Save filters' });
  assert.equal(await action.inputValue(), 'waiting');
  await action.selectOption('keep');
  read.respond({ ...saved, revision: 4 });
  await editor.getByText('The connection changed while editing.').waitFor();
  assert.equal(await action.inputValue(), 'keep');
  assert.ok(await action.isDisabled());
  await editor.getByRole('button', { name: 'Discard edits and load current filters' }).click();
  assert.equal(await action.inputValue(), 'waiting');
  assert.ok(await save.isDisabled());
  await editor.getByLabel('Excluded issue IDs').fill('skip-1');
  await save.click();
  const filterOnly = await transport.connectionWrites.next();
  assert.equal(Object.hasOwn(filterOnly.args, 'inactiveIssueAction'), false);
  assert.deepEqual(filterOnly.args.excludedIssueIds, ['skip-1']);
  assert.equal(filterOnly.args.expectedRevision, 4);
  filterOnly.succeed();
  await page.getByText('Import filters saved.').waitFor();
  // The summary and the editor share one read, so reopening the editor asks for nothing new.
  read.respond({ ...saved, revision: 5, excludedIssueIds: ['skip-1'] });
  await section.locator('dl').getByText('skip-1', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Edit import filters', exact: true }).click();
  assert.equal(await editor.getByLabel('Excluded issue IDs').inputValue(), 'skip-1');
  assert.equal(transport.filterReads.count, 1);
  await action.selectOption('keep');
  await save.click();
  const optOut = await transport.connectionWrites.next();
  assert.equal(optOut.args.inactiveIssueAction, 'keep');
  assert.equal(optOut.args.expectedRevision, 5);
  optOut.succeed();
  await page.getByText('Import filters saved.').waitFor();
});

test('Settings issues only a bearer hash, retries the same issuance and clears one-time disclosure across sessions', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
  await signIn(page);
  await page.getByRole('heading', { level: 1, name: 'General', exact: true }).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Settings', exact: true }).getAttribute('aria-current'), 'page');
  await openSettings(page, 'agents');
  await page.getByRole('heading', { level: 1, name: 'Dot and agents', exact: true }).waitFor();
  const dialog = page.getByRole('dialog');
  const toList = () => page.locator('button.ks-back', { hasText: 'Dot and agents' }).click();
  await page.getByText('No agents have access.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Create a token', exact: true }).click();
  await page.getByLabel('Credential label').fill('Task helper');
  await page.getByRole('button', { name: 'Issue credential' }).click();
  const issue = await transport.agentWrites.next();
  assert.equal(issue.name, 'agentCredentials:issue');
  assert.deepEqual(Object.keys(issue.args).sort(), ['expiresAt', 'label', 'scopes', 'tokenHash', 'workspaceId']);
  assert.deepEqual(issue.args.scopes, ['tasks:read']);
  assert.match(issue.args.tokenHash, /^[a-f0-9]{64}$/);
  issue.fail();
  const retry = page.getByRole('button', { name: 'Retry issuance' });
  await retry.click();
  const repeated = await transport.agentWrites.next();
  assert.deepEqual(repeated.args, issue.args);
  const principal = { issuer: 'https://issuer.test', subject: 'agent-account', clientId: 'client-1' };
  const row = { publicId: 'credential-1', label: issue.args.label, scopes: issue.args.scopes,
    expiresAt: issue.args.expiresAt, createdAt: Date.now(), oauthBindingAvailable: true, oauthCandidate: principal };
  repeated.succeed(row);
  const disclosure = page.getByLabel('Bearer token');
  await disclosure.waitFor();
  const bearer = await disclosure.inputValue();
  assert.match(bearer, /^klx_[a-f0-9]{64}$/);
  assert.equal(createHash('sha256').update(bearer).digest('hex'), issue.args.tokenHash);
  const stored = await page.evaluate(() => [
    ...Object.values(globalThis.localStorage), ...Object.values(globalThis.sessionStorage), globalThis.history.state,
  ]);
  assert.ok(!JSON.stringify(stored).includes(bearer));
  // Hiding the token returns to the list, where the new agent is a row that opens its own page.
  await page.getByRole('button', { name: 'Hide token' }).click();
  await disclosure.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Task helper', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: 'Task helper', exact: true }).waitFor();
  await page.getByRole('heading', { name: 'OAuth setup identifiers', exact: true }).waitFor();
  await page.getByText('personal-public', { exact: true }).waitFor();
  await page.getByText(row.publicId, { exact: true }).waitFor();
  assert.equal(await page.getByText(issue.args.tokenHash, { exact: true }).count(), 0);
  assert.equal(await page.getByText(issue.args.workspaceId, { exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Enable OAuth for Task helper' }).click();
  await dialog.getByRole('heading', { name: 'Enable OAuth for Task helper?', exact: true }).waitFor();
  for (const value of Object.values(principal)) await dialog.getByText(value, { exact: true }).waitFor();
  // Cancel sends nothing.
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(transport.agentWrites.count, 2);
  await page.getByRole('button', { name: 'Enable OAuth for Task helper' }).click();
  await dialog.getByRole('button', { name: 'Enable OAuth', exact: true }).click();
  const grant = await transport.agentWrites.next();
  assert.equal(grant.name, 'agentCredentials:bindOAuth');
  assert.deepEqual(grant.args, { workspaceId: issue.args.workspaceId, publicId: row.publicId, expectedPrincipal: principal });
  grant.succeed({ ...row, oauthBound: true });
  const pill = page.locator('.agents-headline .ks-pill');
  await pill.getByText('OAuth enabled', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Revoke Task helper' }).click();
  await dialog.getByRole('heading', { name: 'Revoke Task helper?', exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Revoke access', exact: true }).click();
  const revoke = await transport.agentWrites.next();
  assert.equal(revoke.name, 'agentCredentials:revoke');
  assert.equal(revoke.args.publicId, row.publicId);
  revoke.succeed({ ...row, oauthBound: false, revokedAt: Date.now() });
  await pill.getByText('Revoked', { exact: true }).waitFor();
  assert.equal(await page.getByText('OAuth enabled', { exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Revoke Task helper' }).count(), 0);
  await toList();
  await page.getByRole('button', { name: 'Create a token', exact: true }).click();
  await page.getByLabel('Credential label').fill('Pending credential');
  await page.getByRole('checkbox', { name: 'Read planning' }).check();
  await page.getByLabel('Preview plans', { exact: true }).check();
  await page.getByLabel('Apply plans', { exact: true }).check();
  await page.getByRole('button', { name: 'Issue credential' }).click();
  const late = await transport.agentWrites.next();
  assert.deepEqual(late.args.scopes, ['tasks:read', 'planning:read', 'planning:preview', 'planning:apply']);
  transport.expire();
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  await signIn(page, 'inert-password', 'test-other');
  await page.getByRole('heading', { level: 1, name: 'General', exact: true }).waitFor();
  await openSettings(page, 'agents');
  await page.getByText('No agents have access.', { exact: true }).waitFor();
  late.succeed({ ...row, label: late.args.label, publicId: 'credential-2' });
  await page.getByRole('button', { name: 'Create a token', exact: true }).click();
  await page.getByLabel('Credential label').waitFor();
  assert.equal(await disclosure.count(), 0);
  assert.equal(await page.getByText('Task helper', { exact: true }).count(), 0);
  assert.equal(await page.getByText('Pending credential', { exact: true }).count(), 0);
});

test('Activity reviews an inverse and shows a stale revision without overwriting the task', {timeout:120_000}, async t => {
  const {page} = await openDevelopment(t,{hash:'#/activity'});
  await signIn(page);
  await page.getByRole('heading',{name:'Activity',exact:true}).waitFor();
  await page.getByRole('button',{name:'Review undo'}).click();
  await page.getByRole('button',{name:'Confirm undo'}).click();
  await page.getByRole('alert').filter({hasText:'A newer edit'}).waitFor();
});

// Synthetic schedule. All metadata uses existing project task, lane and managed link fields.
function dartSchedule() {
  const project = { _id: 'project-dart', publicId: 'dart', name: 'DART', area: 'Work', revision: 1,
    workstreams: ['Electronics', 'Firmware', 'Mechanicals', 'Customer'] };
  const row = (id, title, stream, tags = [], fields = {}) => ({
    ...task(id, title, 'ready'), projectId: project._id, tags: [...(stream ? ['workstream:' + stream] : []), ...tags], ...fields,
  });
  const deadline = date => ({ deadline: { kind: 'date', date } });
  const tasks = [
    row('rf', 'RF window system-level test', 'Electronics', ['start:2027-02-22', 'end:2027-03-03'], { status: 'in_progress' }),
    row('board', 'Finish board design', 'Electronics', [], { plannedDate: '2027-02-25' }),
    row('mvp', 'Firmware MVP features', 'Firmware', ['start:2027-02-23', 'end:2027-03-09']),
    row('validation', 'Firmware validation', 'Firmware', [], { source: { kind: 'integration' }, plannedDate: '2027-03-10',
      deadline: { kind: 'instant', at: Date.parse('2027-03-15T03:30:00Z'), timezone: 'America/Chicago' } }),
    row('tool', 'ToolHub integration', null, [], { laneId: 'toolhub', source: { kind: 'integration' } }),
    row('housing', 'Housing build', null, ['milestone'], { workstream: 'Mechanicals', ...deadline('2027-03-19') }),
    row('chassis', 'Chassis design', null),
    row('qualification', 'System qualification', 'Customer', ['depends-on:housing', 'start:2027-03-22', 'end:2027-03-24']),
    row('signoff', 'Release signoff', 'Customer', ['depends-on:qualification'], deadline('2027-03-26')),
    row('pm', 'Downhole-ready system received by customer', 'Customer', ['milestone', 'depends-on:signoff'], deadline('2027-03-31')),
    row('pilot', 'MVP customer pilot', 'Customer', ['milestone'], deadline('2027-02-26')),
  ];
  const page = rows => ({ page: rows, isDone: true, continueCursor: 'end' });
  const issue = (label, deadlineDate) => ({ provider: 'linear', relationship: 'managed_mirror', publicId: label, revision: 1, editable: false, label,
    linearIssue: { title: label, deadlineDate, connectionState: 'active', refreshedAt: Date.parse('2027-02-24T12:00Z') } });
  return (path, args) => {
    switch (path) {
      case 'planning:getPreferences': return { timezone: 'America/Chicago', revision: 1 };
      case 'projects:list': return page([project]);
      case 'organization:lanes': return { lanes: ['ToolHub', 'Next Up', 'In Review - Cm'].map((name, rank) => ({
        name, _id: name.toLowerCase(), publicId: 'lane-' + rank, rank })), partial: false };
      case 'tasks:list': if (args.filter.kind === 'project') return page(tasks); break;
      case 'tasks:get': return tasks.find(item => item.publicId === args.publicId);
      case 'links:list':
        if (args.taskId === 'task-validation') return page([issue('FW-42', '2027-03-12')]);
        if (args.taskId === 'task-tool') return page([issue('TH-7', '2027-03-05')]);
        return page([]);
    }
  };
}

for (const phone of [false, true]) {
  test('Projects Timeline through the ' + (phone ? 'phone' : 'desktop') + ' shell keeps local dates and Linear evidence separate', async t => {
    const viewport = phone ? { width: 390, height: 844 } : { width: 1440, height: 1220 };
    const { page, transport } = await openDevelopment(t, { viewport, theme: 'dark',
      timezoneId: 'Asia/Tokyo', now: '2027-02-25T05:30:00Z' });
    transport.answer = dartSchedule();
    await signIn(page);
    await transport.queryAdded.next();
    transport.publish([]);
    await openRoute(page, 'Projects');
    await page.locator('[data-project="project-dart"]').click();
    const layout = page.getByRole('group', { name: 'Layout' });
    const choose = name => layout.getByRole('button', { name, exact: true }).click();
    const project = page.locator('.projects');
    const timeline = page.getByRole('region', { name: 'Project timeline' });
    assert.equal(await project.locator('.kp-card').count(), 11);
    await project.locator('[data-quick-task="validation"] .kp-meta').getByText('Planned Mar 10').waitFor();
    await project.locator('[data-quick-task="board"] .kp-meta').getByText('Planned Tomorrow').waitFor();
    if (!phone) await choose('Board');
    const grouping = project.getByRole('combobox', { name: 'Group by' });
    await grouping.selectOption('workstream');
    assert.deepEqual(await project.locator('.kp-group').allTextContents(),
      ['Electronics, 2', 'Firmware, 2', 'Mechanicals, 1', 'Customer, 4', 'Unassigned, 2']);
    await project.getByRole('list', { name: 'Mechanicals' }).getByText('Housing build').waitFor();
    if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'streams-' + viewport.width + '.png') });
    await grouping.selectOption('status');
    await choose('Timeline');
    await timeline.getByText(/TH-7/).first().waitFor();
    await timeline.getByText(/FW-42/).first().waitFor();
    assert.equal(await project.locator('[data-quick-task], [data-move-task], .kp-add, [draggable=true]').count(), 0);
    assert.deepEqual(await timeline.locator('.gate').allTextContents().then(items => items.map(text => text.replace(/\s+/g, ' ').trim())),
      ['Feb 26, 2027 MVP customer pilot', 'Mar 19, 2027 Housing build', 'Mar 31, 2027 Downhole-ready system received by customer']);
    const text = await timeline.innerText();
    for (const expected of ['After Housing build', 'After System qualification', 'After Release signoff', 'Unassigned', 'Unscheduled',
      'Linear FW-42 Mar 12', 'Linear TH-7 Mar 5', 'Planned Mar 10', 'Due Mar 14, 10:30 PM CDT', 'ToolHub']) {
      assert.ok(text.includes(expected), expected);
    }
    assert.doesNotMatch(text, /Next Up|In Review - Cm|No lane/);
    assert.equal(await timeline.locator('.compact button', { hasText: 'Chassis design' }).count(), 1);
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), viewport.width);
    if (phone) {
      assert.equal(await timeline.locator('.chart').count(), 0);
      assert.match(text, /Today · Feb 24, 2027/);
      assert.match(text, /Week of Mar 29, 2027/);
    } else {
      assert.equal(await timeline.locator('.weeks span').first().innerText(), 'Feb 15');
      assert.equal(await timeline.locator('.bar').count(), 3);
      assert.equal(await timeline.locator('.row', { hasText: 'Firmware validation' }).locator('.bar').count(), 0);
      assert.equal(await timeline.locator('.track i.linear').count(), 2);
      assert.deepEqual(await timeline.locator('.stream h3').allTextContents(), ['Electronics 2', 'Firmware 2', 'Customer 4', 'ToolHub 1', 'Mechanicals 1']);
      assert.deepEqual(await timeline.locator('.row .title').allTextContents().then(items => items.map(text => text.trim())), [
        'RF window system-level test', 'Finish board design', 'Firmware MVP features', 'Firmware validation', 'MVP customer pilot',
        'System qualification', 'Release signoff', 'Downhole-ready system received by customer', 'ToolHub integration', 'Housing build',
      ]);
      await timeline.locator('.today').waitFor();
      const date = timeline.getByLabel('Jump to date');
      assert.equal(await date.getAttribute('min'), '2027-02-15');
      assert.equal(await date.inputValue(), '2027-02-15');
      const previous = timeline.getByRole('button', { name: 'Previous week' });
      assert.equal(await previous.isDisabled(), true);
      await timeline.getByRole('button', { name: 'Next week' }).click();
      await page.waitForFunction(() => globalThis.document.querySelector('.range input').value === '2027-02-22');
      await previous.click();
      await previous.and(page.locator(':disabled')).waitFor();
      assert.equal(await date.inputValue(), '2027-02-15');
      await timeline.getByRole('button', { name: 'Today' }).click();
    }
    if (process.env.KLAXON_SCREENSHOT_DIR) {
      await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'timeline-' + viewport.width + '.png') });
      if (phone) {
        await timeline.locator('.compact button', { hasText: 'Chassis design' }).scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'timeline-phone-list.png') });
      }
    }
    if (!phone) {
      await page.setViewportSize({ width: 960, height: 800 });
      await timeline.locator('.toolbar button').filter({ hasText: 'Mar 19, 2027' }).waitFor();
      const fixed = timeline.locator('.row .fixed').first();
      const left = (await fixed.boundingBox()).x;
      await timeline.getByLabel('Jump to date').fill('2027-03-31');
      await timeline.locator('.range', { hasText: 'Mar 22 – Apr 18, 2027' }).waitFor();
      assert.equal((await fixed.boundingBox()).x, left);
      assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 960);
    }
    await timeline.locator(phone ? '.compact button' : '.row', { hasText: 'Housing build' }).first().click();
    const detail = page.getByRole('region', { name: 'Task details' });
    await detail.getByRole('button', { name: 'Close task' }).click();
    await timeline.waitFor();
    if (!phone) assert.equal(await timeline.getByLabel('Jump to date').inputValue(), '2027-03-22');
    await choose('List');
    assert.equal(await project.locator('.kp-card').count(), 11);
    if (!phone) {
      await choose('Board');
      assert.equal(await project.locator('.projects-group').count(), 4);
    }
    await project.getByRole('combobox', { name: 'Group by' }).selectOption('lanes');
    await choose('Timeline');
    await openRoute(page, 'Today');
    await timeline.waitFor({ state: 'hidden' });
    await openRoute(page, 'Projects');
    await page.locator('[data-project="project-dart"]').click();
    await timeline.waitFor();
    await choose('List');
    assert.equal(await project.getByRole('combobox', { name: 'Group by' }).inputValue(), 'lanes');
    assert.equal(await project.locator('[data-move-task="tool"]').inputValue(), 'toolhub');
    assert.equal(transport.writes.count, 0);
  });
}

test('Projects Timeline keeps the week before today when work starts months later', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/projects', viewport: { width: 1280, height: 880 }, now: '2026-10-01T18:00:00Z' });
  transport.answer = dartSchedule();
  await signIn(page);
  await page.locator('[data-project="project-dart"]').click();
  await page.getByRole('button', { name: 'Timeline', exact: true }).click();
  const view = page.getByRole('region', { name: 'Project timeline' });
  const date = view.getByLabel('Jump to date');
  const previous = view.getByRole('button', { name: 'Previous week' });
  assert.equal(await date.getAttribute('min'), '2026-09-21');
  assert.equal(await date.inputValue(), '2026-09-21');
  assert.equal(await view.locator('.weeks .current').innerText(), 'Sep 28');
  assert.equal(await previous.isDisabled(), true);
  await view.getByRole('button', { name: 'Feb 22, 2027' }).click();
  assert.equal(await date.inputValue(), '2027-02-15');
  await view.getByRole('button', { name: 'Today' }).click();
  assert.equal(await date.inputValue(), '2026-09-21');
  assert.equal(await view.locator('.viewport').evaluate(element => element.scrollLeft), 0);
  assert.equal(await previous.isDisabled(), true);
  assert.equal(transport.writes.count, 0);
});

test('Projects Timeline stops one week before the first scheduled week as dates change', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/projects', viewport: { width: 1280, height: 880 }, now: '2027-01-06T18:00:00Z' });
  const answer = dartSchedule();
  const reads = transport.controlOverviewReads();
  transport.answer = (path, args) => path === 'tasks:list' ? undefined : answer(path, args);
  await signIn(page);
  const projectRead = await reads['tasks:list'].next();
  const item = { ...task('chassis', 'Chassis design', 'ready'), projectId: 'project-dart' };
  const publish = rows => projectRead.respond({ page: rows, isDone: true, continueCursor: 'end' });
  const due = { ...item, deadline: { kind: 'date', date: '2027-01-03' } };
  publish([due]);
  await page.locator('[data-project="project-dart"]').click();
  await page.getByRole('button', { name: 'Timeline', exact: true }).click();
  const view = page.getByRole('region', { name: 'Project timeline' });
  const date = view.getByLabel('Jump to date');
  const previous = view.getByRole('button', { name: 'Previous week' });
  const viewport = view.locator('.viewport');
  const waitForWeek = week => page.waitForFunction(value => globalThis.document.querySelector('.range input').value === value, week);
  // A Sunday deadline belongs to the Monday week that started in the previous year.
  assert.equal(await date.getAttribute('min'), '2026-12-21');
  assert.equal(await date.inputValue(), '2026-12-28');
  assert.equal(await previous.isEnabled(), true);
  await date.fill('2028-02-16');
  await waitForWeek('2028-02-07');
  await previous.click();
  await waitForWeek('2028-01-31');
  await view.getByRole('button', { name: 'Today' }).click();
  await waitForWeek('2026-12-28');
  await date.fill('2027-02-10');
  await waitForWeek('2027-02-01');
  await viewport.evaluate(element => { element.scrollLeft = 0; });
  await waitForWeek('2026-12-21');
  assert.equal(await previous.isDisabled(), true);
  await view.getByRole('button', { name: 'Next week' }).click();
  await waitForWeek('2026-12-28');
  await date.fill('2024-01-01');
  await waitForWeek('2026-12-21');
  assert.equal(await viewport.evaluate(element => element.scrollLeft), 0);

  const earlier = { ...task('board', 'Board design', 'ready'), projectId: item.projectId, plannedDate: '2026-12-11' };
  publish([due, earlier]);
  await view.getByText('Planned Dec 11').waitFor();
  assert.equal(await date.getAttribute('min'), '2026-11-30');
  await previous.click();
  await waitForWeek('2026-12-14');
  publish([due]);
  await waitForWeek('2026-12-21');
  assert.equal(await previous.isDisabled(), true);
  assert.equal(transport.writes.count, 0);
});

test('a single Due date in task details schedules a Timeline item and a linked span follows deadline changes', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/projects', viewport: { width: 1280, height: 880 }, now: '2027-03-01T18:00:00Z' });
  const answer = dartSchedule();
  const reads = transport.controlOverviewReads();
  transport.answer = (path, args) => path === 'tasks:list' || path === 'tasks:get' ? undefined : answer(path, args);
  await signIn(page);
  const projectRead = await reads['tasks:list'].next();
  let item = { ...task('chassis', 'Chassis design', 'ready'), projectId: 'project-dart' };
  const publish = () => projectRead.respond({ page: [item], isDone: true, continueCursor: 'end' });
  publish();
  await page.locator('[data-project="project-dart"]').click();
  await page.getByRole('button', { name: 'Timeline', exact: true }).click();
  const view = page.getByRole('region', { name: 'Project timeline' });
  await view.locator('.compact button', { hasText: item.title }).click();
  const read = await transport.taskRequested.next();
  read.respond(item);
  const detail = page.getByRole('region', { name: 'Task details' });
  assert.equal(transport.writes.count, 0);
  await detail.getByLabel('Due date', { exact: true }).fill('2027-03-11');
  const change = await transport.writes.next();
  const deadline = { kind: 'date', date: '2027-03-11' };
  assert.deepEqual(change.args.command.patch, { deadline });
  item = { ...item, deadline, revision: item.revision + 1 };
  change.succeed([], { revision: item.revision });
  read.respond(item);
  publish();
  await detail.getByRole('button', { name: 'Close task' }).click();
  await view.getByText('Due Mar 11', { exact: true }).waitFor();
  assert.equal(await view.locator('.track i').count(), 1);
  assert.equal(await view.locator('.bar').count(), 0);
  // Explicit schedule metadata from another client can reference that same end date.
  item = { ...item, tags: ['start:2027-03-08', 'end:due'], revision: item.revision + 1 };
  publish();
  const bar = view.locator('.bar');
  const width = (await bar.boundingBox()).width;
  item = { ...item, tags: ['Code'], timeline: { start: '2027-03-08', end: 'due', milestone: false, dependsOn: [] },
    deadline: { kind: 'date', date: '2027-03-15' }, revision: item.revision + 1 };
  publish();
  await view.getByText('Starts Mar 8 · Due Mar 15').waitFor();
  assert.ok((await bar.boundingBox()).width > width);
  delete item.deadline;
  publish();
  await bar.waitFor({ state: 'detached' });
  assert.equal(await view.locator('.track i.due').count(), 0);
  assert.equal(transport.writes.count, 1);
});

test('Projects Timeline handles incomplete spans and redacted or stale Linear metadata', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/projects', viewport: { width: 1160, height: 760 },
    theme: 'light', timezoneId: 'Asia/Tokyo', now: '2027-02-25T05:30:00Z' });
  const answer = dartSchedule();
  transport.answer = (path, args) => {
    if (path === 'tasks:list' && args.filter.kind === 'project') return { isDone: true, continueCursor: 'end', page: [
      { ...task('partial', 'Firmware in the title', 'ready'), tags: ['start:2027-03-02'], deadline: { kind: 'date', date: '2027-03-12' } },
      { ...task('bad', 'Reversed dates', 'ready'), tags: ['start:2027-03-08', 'end:2027-03-07'] },
      { ...task('mirror', 'Linked issue', 'ready'), source: { kind: 'integration' },
        deadline: { kind: 'instant', at: Date.parse('2027-03-15T03:30:00Z') } },
    ] };
    if (path === 'links:list') return args.paginationOpts.cursor === null
      ? { page: [{ provider: 'linear', relationship: 'managed_mirror' }], isDone: false, continueCursor: 'second' }
      : { page: [{ provider: 'linear', relationship: 'managed_mirror', label: 'TEST-3',
        linearIssue: { deadlineDate: '2027-03-09', connectionState: 'paused' } }], isDone: true, continueCursor: 'end' };
    return answer(path, args);
  };
  await signIn(page);
  await page.locator('[data-project="project-dart"]').click();
  await page.getByRole('button', { name: 'Timeline', exact: true }).click();
  const view = page.getByRole('region', { name: 'Project timeline' });
  await view.getByText(/Linear TEST-3 Mar 9 \(last synced\)/).waitFor();
  assert.match(await view.innerText(), /Due Mar 14, 10:30 PM CDT/);
  assert.equal(await view.locator('i.bar, .after').count(), 0);
  assert.equal(await view.locator('.track i.linear').count(), 1);
  assert.equal(await view.locator('.track i.start').count(), 1);
  assert.deepEqual(await view.locator('.stream h3').allTextContents(), ['Unassigned 2']);
  assert.match(await view.innerText(), /Check schedule dates/);
  assert.equal(transport.writes.count, 0);
});

test('Projects and Calendar open from planner navigation with the authenticated workspace', {timeout:120_000}, async t => {
  const {page,transport} = await openDevelopment(t,{hash:'#/projects'});
  transport.calendarTray = true;
  await signIn(page);
  await page.getByRole('heading',{name:'Projects',exact:true}).waitFor();
  await page.getByRole('link',{name:'Calendar',exact:true}).click();
  await page.getByRole('heading',{name:'Calendar',exact:true}).waitFor();
  await page.getByLabel('Calendar date').waitFor();
  assert.match(await page.getByLabel('Calendar date').inputValue(),/^\d{4}-\d\d-\d\d$/);
});

for (const [width, height] of [[1440, 900], [3440, 1380]]) {
  for (const theme of ['dark', 'light']) {
    test(`a computer's Projects and Calendar are the new pages, in the frame of a ${width}px ${theme} window`, { timeout: 120_000 }, async t => {
      const { page, transport } = await openDevelopment(t, { hash: '#/projects', viewport: { width, height }, theme, now: '2026-12-02T10:40:00Z' });
      transport.answer = workingWeek();
      await signIn(page);
      const snap = name => process.env.KLAXON_SCREENSHOT_DIR
        ? page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, `planner-${name}-${width}-${theme}.png`) }) : undefined;
      // The window is the frame on every one of these screens: the document has nowhere to scroll, down or across.
      const still = async name => assert.deepEqual(await page.evaluate(() => [globalThis.document.documentElement.scrollHeight,
        globalThis.document.documentElement.scrollWidth]), [height, width], name);

      // Projects: the phone page's lists, in a centred column.
      await page.getByRole('heading', { level: 1, name: 'Projects', exact: true }).waitFor();
      const card = name => page.locator('.kp-nav', { hasText: name });
      await card('Klaxon').getByText('9 open · 1 waiting').waitFor();
      await card('Taxes').getByText('Nothing open').waitFor();
      assert.equal(await page.locator('.k-pagehead').count(), 0, 'the earlier desktop header is gone');
      assert.equal((await page.locator('.projects').boundingBox()).width, 760);
      await still('Projects');
      await snap('projects');
      await card('Klaxon').click();
      await page.getByRole('button', { name: 'Fix CSV export dropping time zones', exact: true }).waitFor();
      assert.deepEqual(await page.locator('.kp-group').allTextContents(), ['Inbox, 2', 'Ready, 5', 'In progress, 1', 'Waiting, 1']);
      assert.equal(await page.locator('[data-move-task]').count(), 0);
      await still('a project');
      await snap('project-list');
      await page.getByRole('group', { name: 'Layout' }).getByRole('button', { name: 'Board' }).click();
      assert.ok((await page.locator('.projects').boundingBox()).width > 1300);
      await still('a project as a board');
      await snap('project-board');
      await page.getByRole('combobox', { name: 'Group by' }).selectOption('lanes');
      assert.deepEqual(await page.locator('.kp-group').allTextContents().then(labels => labels.map(label => label.split(',')[0])), ['No lane', 'Now', 'Next', 'Later']);
      await page.getByRole('button', { name: 'Project options' }).click();
      await page.getByRole('dialog', { name: 'Project options' }).getByRole('list', { name: 'Lanes' }).waitFor();
      await snap('project-options');
      await page.keyboard.press('Escape');
      await page.getByRole('group', { name: 'Layout' }).getByRole('button', { name: 'List' }).click();

      // Calendar: the week across the window, with what is still to schedule beside it.
      await page.getByRole('navigation', { name: 'Planner', exact: true }).getByRole('link', { name: 'Calendar', exact: true }).click();
      await page.getByRole('heading', { level: 1, name: 'Calendar', exact: true }).waitFor();
      const column = name => page.getByRole('region', { name, exact: true });
      await column('Wednesday, December 2').getByText('Daily standup').waitFor();
      assert.equal(await page.locator('.cald-day').count(), 7);
      assert.equal(await page.getByRole('button', { name: 'Week', exact: true }).getAttribute('aria-pressed'), 'true');
      await column('Wednesday, December 2').getByRole('img', { name: 'Now, 10:40 am' }).waitFor();
      const tray = page.getByRole('region', { name: 'To schedule', exact: true });
      await tray.getByRole('list', { name: 'Planned for this day' }).getByRole('button', { name: 'Schedule Flaky Android login test' }).waitFor();
      // The page fills the panel exactly: the panel itself has nothing to scroll either.
      assert.equal(await page.locator('.planner-main').evaluate(element => element.scrollHeight - element.clientHeight), 0);
      const panel = await page.locator('.planner-main').boundingBox();
      const grid = await page.locator('.cald').boundingBox();
      assert.ok(panel.y + panel.height - (grid.y + grid.height) < 24, 'the grid reaches the foot of the panel');
      await still('Calendar');
      await snap('calendar-week');
      // An overbooked day and an empty day, each on its own.
      await page.getByRole('button', { name: 'Day', exact: true }).click();
      await column('Wednesday, December 2').getByText('Daily standup').waitFor();
      assert.equal(await page.locator('.cald-day').count(), 1);
      await still('Calendar, one day');
      await snap('calendar-day');
      const strip = page.getByRole('group', { name: 'Days of this week' });
      await strip.getByRole('button', { name: /^Thursday, December 3/ }).click();
      await column('Thursday, December 3').getByText('Design review').waitFor();
      await snap('calendar-day-overbooked');
      await strip.getByRole('button', { name: /^Friday, December 4/ }).click();
      await column('Friday, December 4').waitFor();
      await page.getByText('Nothing scheduled.', { exact: true }).waitFor();
      assert.equal(await page.locator('.cald-item').count(), 0);
      await snap('calendar-day-empty');
      // A block opens its editor beside the grid; nothing is written by looking.
      await page.getByRole('button', { name: 'Today', exact: true }).click();
      await page.getByRole('button', { name: 'Week', exact: true }).click();
      await page.getByRole('button', { name: 'Edit block: Review PR: Refresh Outlook sync window daily' }).click();
      await page.getByRole('form', { name: 'Edit time block' }).getByRole('link', { name: 'Open task', exact: true }).waitFor();
      await still('Calendar, editing');
      await snap('calendar-edit');
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await page.getByRole('button', { name: 'Scheduling preferences', exact: true }).click();
      await page.getByRole('dialog', { name: 'Scheduling preferences' }).getByLabel('Time zone').waitFor();
      await snap('calendar-preferences');
      await page.keyboard.press('Escape');
      assert.equal(transport.writes.count, 0);
    });
  }
}

test('on phones only the task tray can scroll sideways in Calendar', { timeout: 60_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '', touch: true, viewport: { width: 384, height: 820 }, now: '2026-12-02T10:40:00Z' });
  const week = workingWeek();
  transport.answer = (path, args) => {
    const data = week(path, args);
    if (path === 'agenda:board') {
      for (const day of data.columns) {
        for (const item of day.tasks) item.title += ' with extra details for the upcoming release';
      }
    }
    if (path === 'calendar:list') {
      for (const event of data.events) if (event.allDay) event.title = 'ReleaseFreeze'.repeat(8);
    }
    return data;
  };
  await signIn(page);
  await page.getByRole('navigation', { name: 'Planner', exact: true }).getByRole('link', { name: 'Calendar' }).tap();
  const tray = page.getByRole('region', { name: 'To schedule' }).getByRole('list');
  await tray.getByRole('button', { name: /Renew parking permit.*15 minutes/ }).waitFor();
  await page.getByText('Daily standup', { exact: true }).waitFor();
  const workspace = page.locator('.planner-workspace');
  // The document can fit perfectly while the workspace above the tab bar still scrolls sideways.
  for (const width of [384, 430, 320]) {
    await page.setViewportSize({ width, height: 760 });
    assert.deepEqual(await workspace.evaluate(el => [el.clientWidth, el.scrollWidth]), [width, width]);
    assert.ok(await tray.evaluate(el => el.scrollWidth > el.clientWidth));
  }
  await drag(page, { x: 280, y: 360 }, { x: 40, y: 360 });
  assert.equal(await workspace.evaluate(el => el.scrollLeft), 0);
  const box = await tray.boundingBox();
  const y = box.y + box.height / 2;
  await drag(page, { x: 280, y }, { x: 40, y });
  await t.waitFor(async () => assert.ok(await tray.evaluate(el => el.scrollLeft > 0)));
  await drag(page, { x: 160, y: 490 }, { x: 160, y: 260 });
  await t.waitFor(async () => assert.ok(await workspace.evaluate(el => el.scrollTop > 0)));
  assert.equal(await workspace.evaluate(el => el.scrollLeft), 0);
});

for (const theme of ['dark', 'light']) {
  test(`a phone keeps its Projects and Calendar pages, with nothing wider than the ${theme} screen`, { timeout: 120_000 }, async t => {
    const { page, transport } = await openDevelopment(t, { hash: '#/calendar', viewport: { width: 390, height: 844 }, theme, now: '2026-12-02T10:40:00Z' });
    transport.answer = workingWeek();
    await signIn(page);
    const snap = name => process.env.KLAXON_SCREENSHOT_DIR
      ? page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, `planner-${name}-390-${theme}.png`) }) : undefined;
    const fits = async name => assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390, name);
    await page.getByRole('heading', { level: 1, name: 'Calendar', exact: true }).waitFor();
    const today = page.getByRole('group', { name: 'Schedule for Wednesday, December 2' });
    await today.getByText('Daily standup').waitFor();
    // The phone calendar: one day, with the tasks still to schedule above the bottom bar. No desktop controls.
    assert.equal(await page.locator('.kp-cald').count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Week', exact: true }).count(), 0);
    await page.getByRole('region', { name: 'To schedule' }).getByRole('button', { name: /Flaky Android login test/ }).waitFor();
    await fits('Calendar');
    await snap('calendar');
    const strip = page.getByRole('group', { name: 'Days of this week' });
    await strip.getByRole('button', { name: /^Thursday, December 3/ }).click();
    await page.getByRole('group', { name: 'Schedule for Thursday, December 3' }).getByText('Design review').waitFor();
    await fits('an overbooked day');
    await snap('calendar-overbooked');
    await strip.getByRole('button', { name: /^Friday, December 4/ }).click();
    await page.getByText('Nothing scheduled.').waitFor();
    await snap('calendar-empty');

    await page.evaluate(() => { globalThis.location.hash = '#/projects'; });
    await page.getByRole('heading', { level: 1, name: 'Projects', exact: true }).waitFor();
    const card = name => page.locator('.kp-nav', { hasText: name });
    await card('Klaxon').getByText('9 open · 1 waiting').waitFor();
    await card('Taxes').getByText('Nothing open').waitFor();
    await fits('Projects');
    await snap('projects');
    await card('Klaxon').click();
    await page.getByRole('button', { name: 'Fix CSV export dropping time zones', exact: true }).waitFor();
    // A phone stacks groups in a list, with lane controls only in the custom view.
    assert.deepEqual(await page.getByRole('group', { name: 'Layout' }).getByRole('button').allTextContents(), ['List', 'Timeline']);
    assert.equal(await page.locator('[data-move-task]').count(), 0);
    await fits('a project');
    await snap('project');
    await page.getByRole('combobox', { name: 'Group by' }).selectOption('lanes');
    await page.getByRole('combobox', { name: 'Move “Fix CSV export dropping time zones” to lane' }).waitFor();
    await fits('custom lanes');
    await page.getByRole('button', { name: 'Project options' }).click();
    await page.getByRole('dialog', { name: 'Project options' }).getByRole('list', { name: 'Lanes' }).waitFor();
    await snap('project-options');
    assert.equal(transport.writes.count, 0);
  });
}

test('keyboard command search opens the matching task and quick capture from the planner', {timeout:120_000}, async t => {
  const {page,transport} = await openDevelopment(t);
  await signIn(page);
  await page.getByRole('heading',{name:'Inbox',exact:true,level:1}).waitFor();
  await page.getByRole('button',{name:'Search and commands'}).focus();
  await page.keyboard.press('Control+k');
  const dialog = page.getByRole('dialog',{name:'Search and commands'});
  // The browser restores focus before it dispatches the previous dialog's close event.
  // Issue the next shortcut in that interval, then wait for the queued event.
  await dialog.evaluate(async element => {
    const closed = new Promise(resolve => element.addEventListener('close', resolve, {once:true}));
    element.close();
    globalThis.document.activeElement.dispatchEvent(new globalThis.KeyboardEvent('keydown', {key:'k', ctrlKey:true, bubbles:true}));
    await closed;
  });
  await dialog.getByLabel('Search workspace').and(page.locator(':focus')).waitFor();
  await dialog.getByLabel('Search workspace').fill('primer');
  await dialog.getByRole('button',{name:'Review primer'}).click();
  const request = await transport.taskRequested.next();
  assert.equal(request.args.publicId,'primer-id');
  const record = task('primer-id','Review primer');
  delete record.source;
  request.respond(record);
  // The source line sits under More options, which starts closed.
  await page.getByText('Source unavailable', {exact:true}).waitFor({state:'attached'});
  await page.getByRole('button',{name:'Close task'}).click();
  await page.getByRole('button',{name:'Search and commands'}).click();
  await dialog.getByRole('button',{name:'Quick capture',exact:true}).click();
  await page.waitForURL('**/#/thoughts');
  await page.waitForFunction(() => globalThis.document.activeElement?.tagName === 'TEXTAREA');
});

test('keyboard completion uses the focused task and protects edits and other planner views', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t);
  await signIn(page);
  await transport.queryAdded.next();
  const original = task('keyboard-completion', 'Review pump readings');
  transport.publish([original]);
  await page.getByRole('link', { name: original.title }).press('Enter');
  const read = await transport.taskRequested.next();
  read.respond(original);
  const detail = page.getByRole('region', { name: 'Task details' });
  const complete = detail.getByRole('button', { name: 'Complete task', exact: true });
  await complete.waitFor();
  await detail.and(page.locator(':focus')).waitFor();

  await page.getByRole('main').press('Control+Enter');
  const notes = detail.getByLabel('Description / notes');
  await notes.press('Control+Enter');
  await notes.fill('Keep my draft');
  // A key held down or still composing never completes the task.
  await detail.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, repeat: true });
  await detail.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true });
  assert.equal(transport.writes.count, 0);

  // From the panel the shortcut saves the draft first, then completes the task it now matches.
  await detail.press('Control+Enter');
  await detail.getByText('Saving…', { exact: true }).waitFor({ timeout: 3000 });
  const edit = await transport.writes.next();
  assert.deepEqual(edit.args.command, {
    kind: 'task.update', publicId: original.publicId, expectedRevision: original.revision, patch: { description: 'Keep my draft' },
  });
  const edited = { ...original, description: 'Keep my draft', revision: original.revision + 1 };
  edit.succeed([edited]);
  read.respond(edited);
  const write = await transport.writes.next();
  assert.deepEqual(write.args.command, {
    kind: 'task.update', publicId: original.publicId, expectedRevision: edited.revision, patch: { status: 'done' },
  });
  await detail.press('Control+Enter');
  const completed = { ...edited, status: 'done', revision: edited.revision + 1 };
  write.succeed([completed]);
  read.respond(completed);
  await detail.getByRole('button', { name: 'Reopen task' }).waitFor();
  assert.equal(await notes.inputValue(), 'Keep my draft');
  await detail.press('Control+Enter');
  assert.equal(transport.writes.count, 2);
});

test('Development signs in and shows bounded, reactive task pages and session states', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t);
  await signIn(page, 'wrong-password');
  await page.getByRole('alert').getByText(/check your username and password/i).waitFor();
  assert.equal(transport.sockets.size, 0);
  assert.equal(await page.getByLabel('Password').inputValue(), '');
  await signIn(page);
  await page.getByText('Loading tasks…').waitFor();
  assert.deepEqual((await transport.queryAdded.next()).args, {
    workspaceId: 'personal-workspace',
    filter: { kind: 'backlog', status: 'inbox' },
    paginationOpts: { cursor: null, numItems: 25 },
  });
  transport.failRead();
  await page.getByRole('alert').getByText('Could not load tasks.').waitFor();
  await page.getByRole('button', { name: 'Retry loading tasks' }).click();
  await transport.queryAdded.next();
  transport.publish([]);
  await page.getByText('No inbox tasks.').waitFor();
  transport.publish([task('first', 'Plan the week')], 'next-page');
  await page.getByText('Plan the week', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Next page' }).click();
  assert.equal((await transport.queryAdded.next()).args.paginationOpts.cursor, 'next-page');
  await page.getByText('Loading tasks…').waitFor();
  transport.publish([task('second', 'Read the brief')]);
  await page.getByText('Read the brief', { exact: true }).waitFor();
  await page.getByRole('group', { name: 'Task status filter' }).getByRole('button', { name: 'Done', exact: true }).click();
  assert.deepEqual((await transport.queryAdded.next()).args, {
    workspaceId: 'personal-workspace',
    filter: { kind: 'rankedStatus', status: 'done' },
    paginationOpts: { cursor: null, numItems: 25 },
  });
  assert.equal(transport.activeQueries(), 1);
  transport.publish([task('done', 'Finished task', 'done')]);
  await page.getByText('Finished task', { exact: true }).waitFor();
  // Done lists completed work; new tasks start from an open status.
  assert.equal(await page.getByLabel('New task title').count(), 0);
  const inboxFilter = page.getByRole('group', { name: 'Task status filter' }).getByRole('button', { name: 'Inbox', exact: true });
  assert.ok(await inboxFilter.isEnabled());

  await page.context().setOffline(true);
  await page.getByText('Offline. Task changes are paused.').waitFor();
  assert.ok(await inboxFilter.isDisabled());
  await page.getByText('Finished task', { exact: true }).waitFor();
  await page.context().setOffline(false);
  await page.getByText('Offline. Task changes are paused.').waitFor({ state: 'hidden' });
  transport.rotate();
  assert.equal((await transport.queryAdded.next()).args.filter.status, 'done');
  transport.publish([task('done', 'Updated after renewal', 'done', 5)]);
  await page.getByText('Updated after renewal', { exact: true }).waitFor();
  transport.expire();
  await page.getByRole('alert').getByText(/session expired/i).waitFor();
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  assert.equal(await page.getByText('Updated after renewal', { exact: true }).count(), 0);
  assert.deepEqual(await page.evaluate(async () => ({
    local: localStorage.length,
    session: sessionStorage.length,
    databases: (await globalThis.indexedDB.databases()).length,
    caches: (await globalThis.caches.keys()).length,
  })), { local: 0, session: 0, databases: 0, caches: 0 });
  assert.deepEqual(await page.context().cookies(), []);
});

test('edits roll back on failure and retry with the original operation and revision', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t);
  await signIn(page);
  await transport.queryAdded.next();
  transport.publish([task('first', 'Original')]);
  await page.getByRole('button', { name: 'Edit Original' }).click();
  await page.getByLabel('Task title').fill('Renamed');
  await page.getByRole('button', { name: 'Save' }).click();
  const edit = await transport.writes.next();
  assert.match(edit.args.operationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(edit.args.command, {
    kind: 'task.update', publicId: 'first', expectedRevision: 4, patch: { title: 'Renamed' },
  });
  await page.getByText('Renamed', { exact: true }).waitFor();
  edit.fail();
  await page.getByText('Original', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Retry change' }).click();
  const retry = await transport.writes.next();
  assert.deepEqual(retry.args, edit.args);
  retry.succeed([task('first', 'Renamed', 'inbox', 5)]);
  await page.getByText('Renamed', { exact: true }).waitFor();
  await page.getByText('Saving…').waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: 'Edit Renamed' }).click();
  await page.getByLabel('Task status', { exact: true }).selectOption('done');
  await page.getByRole('button', { name: 'Save' }).click();
  const conflict = await transport.writes.next();
  assert.deepEqual(conflict.args.command, {
    kind: 'task.update', publicId: 'first', expectedRevision: 5, patch: { status: 'done' },
  });
  assert.notEqual(conflict.args.operationId, edit.args.operationId);
  await page.getByText('Renamed', { exact: true }).waitFor({ state: 'hidden' });
  transport.publish([task('first', 'Changed elsewhere', 'inbox', 6)]);
  conflict.fail({ code: 'REVISION_CONFLICT', currentRevision: 6 });
  await page.getByRole('alert').getByText(/changed elsewhere/i).waitFor();
  await page.getByText('Changed elsewhere', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Retry change' }).count(), 0);
  await page.getByRole('button', { name: 'Discard draft' }).click();

  await page.getByLabel('New task title').fill('Capture idea');
  await page.getByRole('button', { name: 'Add task' }).click();
  const create = await transport.writes.next();
  const publicId = create.args.command.publicId;
  assert.match(publicId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(create.args.command, { kind: 'task.create', publicId, title: 'Capture idea', status: 'inbox' });
  await page.getByRole('status').getByText('Capture idea', { exact: true }).waitFor();
  assert.equal(await page.getByRole('list', { name: 'Inbox tasks' }).getByRole('link', { name: 'Capture idea' }).count(), 0);
  create.succeed([task('first', 'Changed elsewhere', 'inbox', 6), task(publicId, 'Capture idea', 'inbox', 1)]);
  await page.getByText('Saving…').waitFor({ state: 'hidden' });
  assert.equal(await page.getByText('Capture idea', { exact: true }).count(), 1);
  await signOut(page);
  assert.equal(await page.getByText('Capture idea', { exact: true }).count(), 0);
  assert.equal(transport.signOuts, 1);
});

test('socket reconnect resubscribes to the current page and replays one unacknowledged create', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t);
  await signIn(page);
  await transport.queryAdded.next();
  transport.publish([]);
  await page.getByRole('group', { name: 'Task status filter' }).getByRole('button', { name: 'Ready', exact: true }).click();
  const selectedPage = (await transport.queryAdded.next()).args;
  assert.equal(selectedPage.filter.status, 'ready');
  transport.publish([]);

  const title = 'Create across a socket interruption';
  await page.getByLabel('New task title').fill(title);
  await page.getByRole('button', { name: 'Add task' }).click();
  const original = await transport.writes.next();
  assert.equal(original.args.command.kind, 'task.create');
  const saved = task(original.args.command.publicId, title, 'ready', 1);
  const other = task('watch-reconnect', 'Visible before reconnect', 'ready');
  transport.publish([saved, other]);
  await page.getByText(other.title, { exact: true }).waitFor(); // This transition arrived while the write was unacknowledged.
  await page.getByText('Saving…', { exact: true }).waitFor();
  assert.equal(await page.getByText(title, { exact: true }).count(), 1);

  const [firstSocket] = transport.sockets;
  await firstSocket.disconnect();
  assert.deepEqual((await transport.queryAdded.next()).args, selectedPage);
  assert.equal(transport.sockets.has(firstSocket), false);
  assert.equal(transport.activeQueries(), 1);
  const replay = await transport.writes.next(); // SDK replay, without another Add task click.
  assert.equal(replay.requestId, original.requestId);
  assert.deepEqual(replay.args, original.args);
  const current = { ...other, title: 'Changed during disconnection', revision: other.revision + 1 };
  replay.succeed([saved, current]);

  await page.getByText('Task added.', { exact: true }).waitFor();
  await page.getByText('Saving…', { exact: true }).waitFor({ state: 'hidden' });
  await page.getByText(current.title, { exact: true }).waitFor();
  assert.equal(await page.getByText(other.title, { exact: true }).count(), 0);
  assert.equal(await page.getByText(title, { exact: true }).count(), 1);
  assert.equal(transport.httpRequests, 1, 'reconnect uses the existing synthetic session');
});

test('Inbox shows confirmed tasks offline and waits for the reconnect read before enabling edits', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t);
  await signIn(page);
  const selected = (await transport.queryAdded.next()).args;
  const original = task('offline-inbox', 'Last confirmed Inbox task');
  const row = page.getByRole('link', { name: original.title });
  const edit = page.getByRole('button', { name: `Edit ${original.title}` });
  const freshness = page.getByRole('region', { name: 'Tasks', exact: true }).locator('time');
  transport.publish([original]);
  await row.waitFor();
  // A current page shows no freshness stamp; it appears once the page may be stale.
  assert.equal(await freshness.count(), 0);

  const context = page.context();
  await context.setOffline(true);
  await page.getByText('Offline. Task changes are paused.').waitFor();
  await freshness.waitFor();
  const confirmed = await freshness.getAttribute('datetime');
  assert.ok(await row.isVisible());
  assert.ok(await edit.isDisabled());
  assert.equal(await freshness.getAttribute('datetime'), confirmed);

  await [...transport.sockets][0].disconnect();
  await context.setOffline(false);
  assert.deepEqual((await transport.queryAdded.next()).args, selected);
  await page.getByText('Checking for task updates…').waitFor();
  assert.ok(await row.isVisible());
  assert.ok(await edit.isDisabled());
  assert.equal(await freshness.getAttribute('datetime'), confirmed);
  transport.publish([{ ...original, title: 'Updated on reconnect', revision: 2 }]);
  await page.getByRole('button', { name: 'Edit Updated on reconnect' }).waitFor();
  assert.ok(await page.getByRole('button', { name: 'Edit Updated on reconnect' }).isEnabled());
  await freshness.waitFor({ state: 'hidden' });
  await row.waitFor({ state: 'hidden' });
  await page.getByLabel('New task title').fill('Only for the previous workspace');

  await [...transport.sockets][0].disconnect();
  assert.deepEqual((await transport.queryAdded.next()).args, selected);
  transport.failRead('FORBIDDEN');
  await page.getByText('This workspace is no longer available.', { exact: true }).waitFor({ timeout: 4000 });
  await page.getByRole('link', { name: 'Updated on reconnect' }).waitFor({ state: 'hidden' });
  assert.equal(await freshness.count(), 0);
  assert.equal(await page.getByLabel('New task title').count(), 0);
  await page.getByRole('button', { name: 'Retry opening workspace' }).click();
  assert.deepEqual((await transport.queryAdded.next()).args, selected);
  transport.publish([original]);
  await row.waitFor();
  assert.equal(await page.getByLabel('New task title').inputValue(), '');
});

test('a connection the SDK stopped recovering opens again on the same sign-in and keeps the draft', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t);
  await signIn(page);
  const selected = (await transport.queryAdded.next()).args;
  const original = task('stalled-inbox', 'Confirmed before the stall');
  transport.publish([original]);
  await page.getByRole('link', { name: original.title }).waitFor();
  await page.getByLabel('New task title').fill('Typed while stalled');
  const requests = transport.httpRequests;

  // The server asks for a fresh token. The SDK stops its socket first and waits for it to close, which never happens,
  // so it never fetches the token or reconnects: before, only reopening the app brought the planner back.
  transport.holdClose = true;
  [...transport.sockets][0].expire();
  const offline = page.getByText('Reconnecting. Task changes are paused.');
  await offline.waitFor();
  await offline.waitFor({ state: 'hidden', timeout: 40_000 });
  assert.deepEqual((await transport.queryAdded.next()).args, selected);
  transport.publish([original]);
  await page.getByRole('link', { name: original.title }).waitFor();
  assert.equal(await page.getByLabel('New task title').inputValue(), 'Typed while stalled');
  // The same sign-in continued on a new socket, with no sign-in, refresh or sign-out request.
  assert.equal(transport.heldCloses, 1);
  assert.equal(await page.getByRole('button', { name: 'Sign in', exact: true }).count(), 0);
  assert.equal(transport.httpRequests, requests);
  assert.equal(transport.signOuts, 0);
});

for (const signal of ['focus', 'visibilitychange']) {
  test(`returning via ${signal} reconnects at once without flashing the banner`, { timeout: 120_000 }, async t => {
    const { page, transport } = await openDevelopment(t);
    await signIn(page);
    const selected = (await transport.queryAdded.next()).args;
    const original = task('returned-inbox', 'Confirmed before the app slept');
    transport.publish([original]);
    await page.getByRole('link', { name: original.title }).waitFor();
    const requests = transport.httpRequests;

    // While the app is away, each attempt fails and the SDK waits longer before the next: after three, four to twelve
    // seconds, longer than both the return reopen and this test's wait below.
    const notice = page.getByText('Reconnecting. Task changes are paused.');
    const visibility = state => page.evaluate(value => {
      Object.defineProperty(globalThis.document, 'visibilityState', { configurable: true, value });
      globalThis.document.dispatchEvent(new Event('visibilitychange'));
    }, state);
    if (signal === 'visibilitychange') await visibility('hidden');
    transport.refuseSockets = true;
    await [...transport.sockets][0].disconnect();
    if (signal === 'focus') await notice.waitFor();
    while ((transport.refusedSockets ?? 0) < 3) await new Promise(resolve => setTimeout(resolve, 50));
    await new Promise(resolve => setTimeout(resolve, 200));
    const refused = transport.refusedSockets;
    transport.refuseSockets = false;

    // A desktop window comes back with focus; a phone with a visibility change. Either retries now.
    const returned = Date.now();
    if (signal === 'focus') await page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
    else await visibility('visible');
    assert.equal(await notice.isVisible(), false);
    assert.deepEqual((await transport.queryAdded.next()).args, selected);
    assert.ok(Date.now() - returned < 2_000, `reconnected ${Date.now() - returned} ms after the return`);
    transport.publish([original]);
    await page.getByText('Reconnecting. Task changes are paused.').waitFor({ state: 'hidden', timeout: 2_500 });
    await page.locator('output[aria-label="Sync"][data-tone="online"]').first().waitFor({ state: 'attached', timeout: 2_500 });
    assert.equal(transport.refusedSockets, refused);
    // The same client reconnected: no new sign-in, token refresh or reopened session.
    assert.equal(transport.httpRequests, requests);
    assert.equal(await page.getByRole('button', { name: 'Sign in', exact: true }).count(), 0);
  });
}

test('a lost create acknowledgment can be retried after reauth with the exact original request', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t);
  await signIn(page);
  await transport.queryAdded.next();
  transport.publish([]);
  await page.getByLabel('New task title').fill('Capture through expiry');
  await page.getByRole('button', { name: 'Add task' }).click();
  const create = await transport.writes.next();
  const created = task(create.args.command.publicId, 'Capture through expiry', 'inbox', 1);
  transport.publish([created]); // The server applied the write, but its acknowledgment never arrived.
  await page.getByText('Saving…').waitFor();
  transport.expire();
  await page.getByRole('alert').getByText(/session expired/i).waitFor();
  assert.equal(await page.getByText('Capture through expiry', { exact: true }).count(), 0);
  await signIn(page);
  await transport.queryAdded.next();
  transport.publish([created]);
  await page.getByRole('button', { name: 'Retry change' }).click();
  const retry = await transport.writes.next();
  assert.deepEqual(retry.args, create.args);
  retry.succeed([created]);
  await page.getByText('Task added.').waitFor();
  assert.equal(await page.getByText('Capture through expiry', { exact: true }).count(), 1);
});

test('an ambiguous update is visible only after confirming the original account and workspace', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t);
  await signIn(page);
  await transport.queryAdded.next();
  transport.publish([task('first', 'Owner task')]);
  await page.getByRole('button', { name: 'Edit Owner task' }).click();
  await page.getByLabel('Task title').fill('Private draft title');
  await page.getByRole('button', { name: 'Save' }).click();
  const edit = await transport.writes.next();
  edit.fail();
  await page.getByRole('button', { name: 'Retry change' }).waitFor();
  transport.expire();
  await page.getByRole('alert').getByText(/session expired/i).waitFor();

  async function checkDifferentWorkspace(username, workspaceId) {
    await signIn(page, 'inert-password', username);
    assert.equal((await transport.queryAdded.next()).args.workspaceId, workspaceId);
    transport.publish([]);
    await page.getByText('No inbox tasks.').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Retry change' }).count(), 0);
    assert.equal(await page.getByText('Private draft title', { exact: true }).count(), 0);
    await signOut(page);
  }

  await checkDifferentWorkspace('test-other', 'other-personal-workspace');
  transport.changeOwnerWorkspace();
  await checkDifferentWorkspace('test-owner', 'replacement-workspace');
  transport.restoreOwnerWorkspace();

  await signIn(page);
  await transport.queryAdded.next();
  transport.publish([task('first', 'Owner task')]);
  await page.getByRole('button', { name: 'Retry change' }).click();
  const retry = await transport.writes.next();
  assert.deepEqual(retry.args, edit.args);
  assert.equal(retry.args.command.expectedRevision, 4);
  retry.succeed([task('first', 'Private draft title', 'inbox', 5)]);
  await page.getByText('Task updated.').waitFor();
});

test('an update conflict keeps the draft and requires explicit review of the latest revision', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t);
  await signIn(page);
  await transport.queryAdded.next();
  transport.publish([task('first', 'Original')]);
  await page.getByRole('button', { name: 'Edit Original' }).click();
  await page.getByLabel('Task title').fill('My revised title');
  await page.getByRole('button', { name: 'Save' }).click();
  const edit = await transport.writes.next();
  transport.publish([]);
  edit.fail({ code: 'REVISION_CONFLICT', currentRevision: 5 });
  const conflict = page.getByRole('alert');
  await conflict.getByText('My revised title', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Save', exact: true }).count(), 0);
  assert.ok(await page.getByRole('button', { name: 'Add task' }).isDisabled());
  await page.getByRole('button', { name: 'Review latest task' }).click();
  const lookup = await transport.taskRequested.next();
  assert.deepEqual(lookup.args, { workspaceId: 'personal-workspace', publicId: 'first' });
  lookup.respond(task('first', 'Their revised title', 'waiting', 6));
  await conflict.getByText('Their revised title', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Continue editing' }).click();
  assert.equal(await page.getByLabel('Task title').inputValue(), 'My revised title');
  assert.equal(await page.getByLabel('Task status', { exact: true }).inputValue(), 'waiting');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const retry = await transport.writes.next();
  assert.notEqual(retry.args.operationId, edit.args.operationId);
  assert.deepEqual(retry.args.command, {
    kind: 'task.update', publicId: 'first', expectedRevision: 6, patch: { title: 'My revised title' },
  });
  retry.succeed([]);
  await page.getByText('Task updated.').waitFor();
  const heading = page.getByRole('heading', { name: 'Inbox', exact: true, level: 1 });
  assert.ok(await heading.evaluate(element => element === element.ownerDocument.activeElement));
});

test('Tasks keeps a stable title, pins Inbox Ready and Done, and reveals the other statuses on request', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t);
  await signIn(page);
  await transport.queryAdded.next();
  transport.publish([task('first', 'Original')]);
  await page.getByRole('link', { name: 'Original', exact: true }).waitFor();
  const heading = page.getByRole('heading', { name: 'Inbox', exact: true, level: 1 });
  const group = page.getByRole('group', { name: 'Task status filter' });
  const filter = name => group.getByRole('button', { name, exact: true });
  assert.deepEqual(await group.getByRole('button').allTextContents().then(names => names.map(name => name.trim())),
    ['Inbox', 'Ready', 'Done', 'More statuses']);
  // The current page is confirmed, so no freshness caption competes with the list.
  assert.equal(await page.getByText(/^Last confirmed/).count(), 0);
  const more = filter('More statuses');
  assert.equal(await more.getAttribute('aria-expanded'), 'false');
  await more.click();
  assert.equal(await more.getAttribute('aria-expanded'), 'true');
  await filter('Waiting').click();
  assert.equal((await transport.queryAdded.next()).args.filter.status, 'waiting');
  // Choosing a status closes the overflow but keeps the selected status visible and pressed.
  assert.equal(await more.getAttribute('aria-expanded'), 'false');
  assert.equal(await filter('Waiting').getAttribute('aria-pressed'), 'true');
  assert.equal(await filter('Archived').count(), 0);
  assert.ok(await heading.isVisible());
  transport.publish([task('waiting', 'Waiting on the quote', 'waiting')]);
  await page.getByRole('link', { name: 'Waiting on the quote', exact: true }).waitFor();
  await filter('Ready').click();
  assert.equal((await transport.queryAdded.next()).args.filter.status, 'ready');
  assert.equal(await filter('Waiting').count(), 0);
  transport.publish([task('ready', 'Ready to go', 'ready')]);
  // The row's rename action is a named icon button that keyboard focus reveals.
  const rename = page.getByRole('button', { name: 'Edit Ready to go', exact: true });
  await rename.focus();
  assert.equal(await rename.evaluate(element => globalThis.getComputedStyle(element).opacity), '1');
  assert.equal((await rename.textContent()).trim(), '');
  await page.context().setOffline(true);
  await page.getByText(/^Last confirmed/).waitFor();
  await page.context().setOffline(false);
});

test('dirty edits guard row and page navigation and return keyboard focus on cancel and save', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t);
  await signIn(page);
  await transport.queryAdded.next();
  transport.publish([task('first', 'Original'), task('second', 'Another task')], 'next-page');
  const original = page.getByRole('button', { name: 'Edit Original' });
  const title = page.getByLabel('Task title');
  await original.press('Enter');
  await title.fill('Unsaved draft');
  assert.ok(await original.isDisabled());
  assert.ok(await page.getByRole('button', { name: 'Edit Another task' }).isDisabled());
  assert.ok(await page.getByRole('button', { name: 'Next page' }).isDisabled());
  // Inbox, Ready and Done are pinned; In progress, Waiting and Archived sit behind More statuses.
  const filters = page.getByRole('group', { name: 'Task status filter' }).getByRole('button');
  assert.equal(await filters.count(), 4);
  for (const filter of await filters.all()) assert.ok(await filter.isDisabled());
  assert.equal(await title.inputValue(), 'Unsaved draft');
  await page.getByRole('button', { name: 'Cancel' }).press('Enter');
  assert.ok(await original.evaluate(element => element === element.ownerDocument.activeElement));
  await original.press('Enter');
  await title.fill('Saved title');
  await page.getByRole('button', { name: 'Save' }).press('Enter');
  const edit = await transport.writes.next();
  edit.succeed([task('first', 'Saved title', 'inbox', 5), task('second', 'Another task')]);
  await page.getByText('Task updated.').waitFor();
  const saved = page.getByRole('button', { name: 'Edit Saved title' });
  assert.ok(await saved.evaluate(element => element === element.ownerDocument.activeElement));
});

// A narrow window keeps Sign out in the More sheet, which opens over any page. The desktop has it in Settings, and a
// page with unsaved work cannot be left for Settings, so only the narrow layout can sign out past a save in doubt.
test('sign-out asks for explicit confirmation while a save outcome is unknown', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { viewport: { width: 390, height: 844 } });
  const more = page.getByRole('region', { name: 'More' });
  const openMore = () => page.getByRole('button', { name: 'More', exact: true }).click();
  await signIn(page);
  await transport.queryAdded.next();
  transport.publish([]);
  await page.getByLabel('New task title').fill('Unconfirmed task');
  await page.getByRole('button', { name: 'Add task' }).click();
  const write = await transport.writes.next();
  await openMore();
  await more.getByRole('button', { name: 'Sign out', exact: true }).click();
  await more.getByRole('alert').getByText(/may already have been applied/i).waitFor();
  assert.equal(transport.signOuts, 0);
  await more.getByRole('button', { name: 'Stay signed in' }).click();
  await more.getByRole('button', { name: 'Close', exact: true }).click();
  write.fail();
  await page.getByRole('button', { name: 'Retry change' }).waitFor();
  await openMore();
  await more.getByRole('button', { name: 'Sign out', exact: true }).click();
  await more.getByRole('button', { name: 'Sign out and discard' }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  assert.equal(transport.signOuts, 1);
  await signIn(page);
  await transport.queryAdded.next();
  transport.publish([]);
  await page.getByText('No inbox tasks.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Retry change' }).count(), 0);
});

test('New task opens a labelled dialog, plans a task, and retries the exact create after an unconfirmed save', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t);
  await signIn(page);
  await transport.queryAdded.next();
  transport.publish([]);
  const opener = page.getByRole('button', { name: 'New task', exact: true });
  const dialog = page.getByRole('dialog', { name: 'New task' });
  const title = dialog.getByLabel('Task title');
  await opener.click();
  await title.and(page.locator(':focus')).waitFor();
  // Escape discards an unsent draft and returns focus to the opener.
  await title.fill('Thrown away');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await opener.and(page.locator(':focus')).waitFor();

  await opener.click();
  assert.equal(await title.inputValue(), '');
  const create = dialog.getByRole('button', { name: 'Create task' });
  assert.ok(await create.isDisabled(), 'a title is required');
  // Quick capture needs only a title: Plan defaults to the Inbox and priority to none.
  assert.equal(await dialog.getByLabel('Plan').inputValue(), 'inbox');
  assert.equal(await dialog.getByLabel('Priority').inputValue(), 'none');
  await title.fill('Call the inspector');
  await dialog.getByText('Loading your timezone…').waitFor({ state: 'hidden' });
  await dialog.getByLabel('Plan').selectOption('tomorrow');
  await dialog.getByLabel('Priority').selectOption('high');
  await create.click();
  const write = await transport.writes.next();
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  assert.match(write.args.operationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(write.args.command, {
    kind: 'task.create', publicId: write.args.command.publicId, title: 'Call the inspector',
    status: 'ready', plannedDate: tomorrow, priority: 'high',
  });
  write.fail();
  await dialog.getByRole('alert').getByText(/may already have been created/).waitFor();
  // An unconfirmed create cannot be dismissed by accident, and leaving the page asks first.
  await page.keyboard.press('Escape');
  assert.ok(await dialog.isVisible());
  assert.ok(await title.isDisabled());
  assert.equal(await title.inputValue(), 'Call the inspector');
  await dialog.getByRole('button', { name: 'Retry', exact: true }).click();
  const retry = await transport.writes.next();
  assert.deepEqual(retry.args, write.args);
  retry.succeed([]);
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('status').filter({ hasText: 'Task planned for tomorrow' }).waitFor();
  assert.equal(transport.writes.count, 2);
});

test('a native webview keeps the offline headline even with a Development build', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { native: true, hash: '' });
  await page.getByRole('heading', { name: 'Klaxon', exact: true }).waitFor();
  assert.equal(await page.getByLabel('Username').count(), 0);
  assert.equal(transport.httpRequests, 0);
  assert.equal(transport.sockets.size, 0);
});

test('Windows capture activation is ignored by the browser planner', { timeout: 120_000 }, async t => {
  const { page } = await openDevelopment(t, { hash: '#quickCapture=1' });
  await signIn(page);
  await page.getByRole('heading', { name: 'Board', exact: true }).waitFor();
  await page.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('klaxon-windows-quick-capture')));
  assert.equal(new URL(page.url()).hash, '#/board');
  assert.equal(await page.getByLabel('New thought').count(), 0);
});

test('Thoughts saves a free-text thought, then searches, edits, promotes and archives with one operation each', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/capture', viewport: { width: 390, height: 760 } });
  await signIn(page);
  const { args: list } = await transport.captureQueries.next();
  assert.deepEqual(list, { workspaceId: 'personal-workspace', paginationOpts: { cursor: null, numItems: 25 } });
  transport.publishCaptures([]);
  await page.getByText('No thoughts yet.', { exact: true }).waitFor();
  const body = page.getByLabel('New thought');
  await body.fill('Follow up with the crew');
  await page.getByRole('button', { name: 'Save thought' }).click();
  const creation = await transport.captureWrites.next();
  assert.deepEqual(creation.args.command, {
    kind: 'capture.create', publicId: creation.args.command.publicId, body: 'Follow up with the crew',
  });
  creation.succeed();
  await page.getByText('Thought saved.').waitFor();
  assert.equal(await body.inputValue(), '');
  const created = capture(creation.args.command.publicId, creation.args.command.body);
  const thought = capture('old-thought', 'A thought from the old app', { kind: 'legacy', source: 'thoughts' });
  transport.publishCaptures([created, thought]);
  await page.getByText(thought.body, { exact: true }).waitFor();
  await page.getByText('Klaxon 1', { exact: true }).waitFor();
  await page.getByLabel('Search thoughts').fill('follow up');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  assert.deepEqual((await transport.captureQueries.next()).args, { ...list, text: 'follow up' });
  transport.publishCaptures([created], 'search-next');
  await page.getByRole('button', { name: 'Next page' }).click();
  assert.deepEqual((await transport.captureQueries.next()).args, {
    ...list, paginationOpts: { cursor: 'search-next', numItems: 25 }, text: 'follow up',
  });
  transport.publishCaptures([]);
  await page.getByText('No matching thoughts.').waitFor();
  await page.getByRole('button', { name: 'Previous page' }).click();
  await transport.captureQueries.next();
  transport.publishCaptures([created]);

  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel('Thought text').fill('Follow up with the west crew');
  await page.getByLabel('Tags').fill('crew\nfollow-up');
  await page.getByRole('button', { name: 'Save changes' }).click();
  const edit = await transport.captureWrites.next();
  assert.deepEqual(edit.args.command, {
    kind: 'capture.update', publicId: created.publicId, expectedRevision: 1,
    body: 'Follow up with the west crew', tags: ['crew', 'follow-up'],
  });
  const edited = { ...created, body: edit.args.command.body, tags: edit.args.command.tags, revision: 2 };
  edit.succeed([edited]);
  await page.getByText(edited.body, { exact: true }).waitFor();

  await page.getByRole('button', { name: 'Promote to task' }).click();
  await page.getByLabel('Promoted task title').fill('Confirm crew schedule');
  await page.getByRole('button', { name: 'Create task', exact: true }).click();
  const promotion = await transport.captureWrites.next();
  assert.equal(promotion.args.command.expectedRevision, 2);
  assert.equal(promotion.args.command.title, 'Confirm crew schedule');
  promotion.fail();
  await page.getByRole('button', { name: 'Retry thought change' }).click();
  const retry = await transport.captureWrites.next();
  assert.deepEqual(retry.args, promotion.args);
  retry.succeed([{ ...edited, revision: 3, promotedTaskId: 'internal-task-id' }]);
  const createdTask = await page.getByRole('link', { name: 'Open created task' }).getAttribute('href');
  assert.equal(createdTask, `#/tasks/${encodeURIComponent(promotion.args.command.taskPublicId)}`);
  await page.getByText('Promoted to task', { exact: true }).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Open promoted task' }).count(), 0);
  transport.publishCaptures([thought]);
  await page.getByRole('button', { name: 'Archive', exact: true }).click();
  const archive = await transport.captureWrites.next();
  assert.deepEqual(archive.args.command, { kind: 'capture.archive', publicId: thought.publicId, expectedRevision: 1 });
  archive.succeed([{ ...thought, archivedAt: 2, revision: 2 }]);
  await page.getByText('Thought archived.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Archive', exact: true }).count(), 0);
});

test('thought triage waits for its search page on reconnect and fences retries', { timeout: 60_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/thoughts' });
  await signIn(page);
  await transport.captureQueries.next();
  const original = capture('capture-reconnect', 'Searchable saved capture');
  transport.publishCaptures([original]);
  const region = page.getByRole('region', { name: 'Thoughts', exact: true });
  const button = name => region.getByRole('button', { name, exact: true });
  await region.getByLabel('Search thoughts').fill('Searchable');
  await button('Search').click();
  const { args } = await transport.captureQueries.next();
  transport.publishCaptures([original]);
  await region.getByText(original.body, { exact: true }).waitFor();

  async function reconnect() {
    await page.context().setOffline(true);
    await page.getByText('Offline. Task changes are paused.').waitFor();
    await [...transport.sockets][0].disconnect();
    await page.context().setOffline(false);
    assert.deepEqual((await transport.captureQueries.next()).args, args);
    await page.getByText('Offline. Task changes are paused.').waitFor({ state: 'hidden' });
  }
  await reconnect();
  for (const name of ['Edit', 'Promote to task', 'Archive']) {
    assert.ok(await button(name).isDisabled(), name + ' must wait for the capture search response');
  }
  const time = region.locator('time');
  const firstConfirmation = await time.getAttribute('datetime');
  assert.ok(await region.getByText(original.body, { exact: true }).isVisible());
  assert.equal(transport.captureWrites.count, 0);
  transport.publishCaptures([original]);
  await button('Edit').click();
  // The confirmed page no longer needs its stale stamp.
  assert.ok(firstConfirmation);
  assert.equal(await time.count(), 0);
  await region.getByLabel('Thought text').fill('My reviewed edit');
  await button('Save changes').click();
  const write = await transport.captureWrites.next();
  write.fail();
  const retry = button('Retry thought change');
  await retry.waitFor();
  await reconnect();
  assert.ok(await retry.isDisabled(), 'retry waits for current workspace confirmation');
  transport.publishCaptures([{ ...original, revision: 2, body: 'Searchable capture revised elsewhere' }]);
  await retry.click();
  const replay = await transport.captureWrites.next();
  assert.deepEqual(replay.args, write.args);
  replay.fail({ code: 'FORBIDDEN' });
  await page.getByText('This workspace is no longer available.').waitFor();
  assert.equal(await region.count(), 0);
  assert.equal(await page.getByLabel('New thought').count(), 0);
});

for (const touch of [false, true]) {
  test(`thought actions ${touch ? 'stay visible on touch' : 'reserve no row space for a mouse'} at a narrow window`, { timeout: 60_000 }, async t => {
    const { page, transport } = await openDevelopment(t, { hash: '#/thoughts', touch, viewport: { width: 720, height: 640 } });
    await signIn(page);
    await transport.captureQueries.next();
    transport.publishCaptures([capture('layout', 'Idea: label the breaker panel')]);
    const region = page.getByRole('region', { name: 'Thoughts', exact: true });
    const row = region.getByRole('listitem').filter({ hasText: 'Idea: label the breaker panel' });
    const edit = row.getByRole('button', { name: 'Edit', exact: true });
    await edit.waitFor();
    // Sign-in leaves the pointer where its button was; park it so a row under that spot is not hovered.
    if (!touch) await page.mouse.move(0, 0);
    const body = await row.locator('.thought-body').boundingBox();
    const actions = await row.locator('.row-actions').boundingBox();
    const opacity = () => row.locator('.row-actions').evaluate(element => globalThis.getComputedStyle(element).opacity);
    if (touch) {
      // Touch has no hover: the actions are a visible row below the text with full targets.
      assert.equal(await opacity(), '1');
      assert.ok(actions.y >= body.y + body.height - 1, 'touch actions sit below the thought text');
      // Drawn 36px tall, as the phone pages' small buttons are; their shared hit area reaches 44px.
      assert.ok((await edit.boundingBox()).height >= 36, 'touch actions keep a full target');
      assert.ok(await edit.evaluate(element => element.getBoundingClientRect().height
        + 2 * Math.max(0, -parseFloat(globalThis.getComputedStyle(element, '::before').top)) >= 44), 'touch actions keep a 44px hit area');
      await edit.tap();
    } else {
      // A mouse sees the actions only on hover or keyboard focus, floated over the row end.
      assert.equal(await opacity(), '0');
      assert.ok((await row.boundingBox()).height < body.height + 32, 'hidden actions leave no gap beneath the text');
      await edit.focus();
      assert.equal(await opacity(), '1');
      await region.getByLabel('Search thoughts').hover();
      await row.hover();
      assert.equal(await opacity(), '1');
      await edit.click();
    }
    await region.getByLabel('Thought text').waitFor();
  });
}

test('a thought moved off the page needs a fresh conflict read after reconnect', { timeout: 60_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/thoughts' });
  await signIn(page);
  await transport.captureQueries.next();
  const original = capture('moved', 'Inspection before reconnect');
  transport.publishCaptures([original]);
  const region = page.getByRole('region', { name: 'Thoughts', exact: true });
  await region.getByRole('button', { name: 'Edit', exact: true }).click();
  await region.getByLabel('Tags', { exact: true }).fill('verified');
  await region.getByRole('button', { name: 'Save changes' }).click();
  const write = await transport.captureWrites.next();
  transport.publishCaptures([]);
  write.fail({ code: 'REVISION_CONFLICT', currentRevision: 2 });
  const detail = await transport.captureReads.next();
  assert.equal(detail.args.publicId, original.publicId);
  const changed = { ...original, revision: 2, body: 'Updated on another device' };
  detail.respond(changed);
  const review = region.getByRole('button', { name: 'Use latest revision' });
  await review.waitFor();
  await page.context().setOffline(true);
  await page.getByText('Offline. Task changes are paused.').waitFor();
  assert.ok(!await review.isVisible() || await review.isDisabled());
  await [...transport.sockets][0].disconnect();
  await page.context().setOffline(false);
  await transport.captureQueries.next();
  transport.publishCaptures([]);
  const recheck = await transport.captureReads.next();
  assert.deepEqual(recheck.args, detail.args);
  assert.ok(!await review.isVisible() || await review.isDisabled());
  recheck.fail('WORKSPACE_UNAVAILABLE');
  await page.getByText('This workspace is no longer available.').waitFor();
  assert.equal(await region.count(), 0);
  assert.equal(transport.captureWrites.count, 1);
});

test('thought conflict review keeps a newer body when the local edit only changed tags', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/thoughts' });
  await signIn(page);
  await transport.captureQueries.next();
  const original = capture('crew', 'Meet at the east entrance');
  transport.publishCaptures([original]);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel('Tags', { exact: true }).fill('handover');
  await page.getByRole('button', { name: 'Save changes' }).click();
  const first = await transport.captureWrites.next();
  const latest = { ...original, revision: 2, body: 'Meet at the west entrance', tags: ['site'] };
  transport.publishCaptures([latest]);
  first.fail({ code: 'REVISION_CONFLICT', currentRevision: 2 });
  const conflict = page.getByText('This thought changed elsewhere.', { exact: true }).locator('..');
  await conflict.getByText(latest.body, { exact: true }).waitFor();
  await conflict.getByText('site', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Use latest revision' }).click();
  assert.equal(await page.getByLabel('Thought text').evaluate(element => element.matches(':focus')), true);
  assert.equal(await page.getByLabel('Thought text').inputValue(), latest.body);
  assert.equal(await page.getByLabel('Tags', { exact: true }).inputValue(), 'handover');
  await page.getByRole('button', { name: 'Save changes' }).click();
  const revised = await transport.captureWrites.next();
  assert.deepEqual(revised.args.command, { kind: 'capture.update', publicId: original.publicId,
    expectedRevision: 2, body: latest.body, tags: ['handover'] });
  assert.notEqual(first.args.operationId, revised.args.operationId);
  revised.succeed([{ ...latest, revision: 3, tags: ['handover'] }]);
  await page.getByText('Thought updated.', { exact: true }).waitFor();
});

test('thought promotion keeps a whole character at the title limit and refreshes a suggested title after conflict', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/thoughts' });
  await signIn(page);
  await transport.captureQueries.next();
  const prefix = 'a'.repeat(511);
  const original = capture('ideas', prefix + '🔧 first line\nOriginal thought');
  transport.publishCaptures([original]);
  await page.getByRole('button', { name: 'Promote to task' }).click();
  const title = page.getByLabel('Promoted task title');
  assert.equal(await title.inputValue(), prefix);
  await page.getByRole('button', { name: 'Create task', exact: true }).click();
  const attempt = await transport.captureWrites.next();
  const latest = { ...original, revision: 2, body: 'Book the handover\nRevised thought' };
  transport.publishCaptures([latest]);
  attempt.fail({ code: 'REVISION_CONFLICT', currentRevision: 2 });
  await page.getByRole('button', { name: 'Use latest revision' }).click();
  assert.equal(await title.inputValue(), 'Book the handover');
  await title.fill('My chosen title');
  await page.getByRole('button', { name: 'Create task', exact: true }).click();
  const next = await transport.captureWrites.next();
  transport.publishCaptures([{ ...latest, revision: 3, body: 'Another revision' }]);
  next.fail({ code: 'REVISION_CONFLICT', currentRevision: 3 });
  await page.getByRole('button', { name: 'Use latest revision' }).click();
  assert.equal(await title.inputValue(), 'My chosen title');
});

test('Thoughts pauses writes offline and resumes an unconfirmed write only for its signed-in owner', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/capture' });
  await signIn(page);
  const body = page.getByLabel('New thought');
  const save = page.getByRole('button', { name: 'Save thought' });
  await body.fill('Keep this in the owner’s session');
  await page.context().setOffline(true);
  await page.getByText('Offline. Task changes are paused.').waitFor();
  assert.ok(await save.isDisabled());
  assert.equal(await body.inputValue(), 'Keep this in the owner’s session');
  await page.context().setOffline(false);
  await save.click();
  const write = await transport.captureWrites.next();
  transport.expire();
  await page.getByText(/session expired/i).waitFor();

  await signIn(page, 'inert-password', 'test-other');
  assert.equal(await body.inputValue(), '');
  const retry = page.getByRole('button', { name: 'Retry thought change' });
  assert.equal(await retry.count(), 0);
  await signOut(page);

  await signIn(page);
  await retry.click();
  const resumed = await transport.captureWrites.next();
  assert.deepEqual(resumed.args, write.args);
  resumed.succeed();
  await page.getByText('Thought saved.').waitFor();
  assert.equal(await body.inputValue(), '');
});

// Notes has two tabs: the day notes, and Thoughts (captures, shares and Klaxon 1 thoughts). Each tab has its own address.
const notesTabs = page => page.getByRole('tablist', { name: 'Notes views', exact: true });
const selectedNotesTab = page => notesTabs(page).getByRole('tab', { selected: true }).textContent();
const notesSnap = (page, name) => process.env.KLAXON_SCREENSHOT_DIR
  ? page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, `notes-${name}.png`) }) : undefined;

/** A finger drag through the browser's touch input, so touch-action and pointer events behave as on a phone. */
async function drag(page, from, to, steps = 8) {
  const cdp = await page.context().newCDPSession(page);
  const point = (x, y) => [{ x: Math.round(x), y: Math.round(y), id: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(from.x, from.y) });
  for (let step = 1; step <= steps; step++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove',
      touchPoints: point(from.x + (to.x - from.x) * step / steps, from.y + (to.y - from.y) * step / steps) });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

test('Notes switches between its Notes and Thoughts tabs by tap and by swipe, each at its own address', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/day-notes', touch: true, viewport: { width: 390, height: 844 } });
  await signIn(page);
  await page.getByRole('heading', { level: 1, name: 'Notes', exact: true }).waitFor();
  assert.equal(await selectedNotesTab(page), 'Notes');
  await page.getByRole('textbox', { name: /^Note for / }).waitFor();
  // The tabs take their own row across the page, under the title, as on Tasks.
  const tabs = await notesTabs(page).boundingBox();
  assert.ok(tabs.width > 340, 'the tabs span the page');
  assert.ok(tabs.y > (await page.getByRole('heading', { level: 1, name: 'Notes' }).boundingBox()).y + 20, 'the tabs sit under the title');
  await notesSnap(page, 'phone-notes');

  await notesTabs(page).getByRole('tab', { name: 'Thoughts', exact: true }).tap();
  await page.waitForURL('**/#/thoughts');
  assert.equal(await selectedNotesTab(page), 'Thoughts');
  await transport.captureQueries.next();
  transport.publishCaptures([capture('crew', 'Ask the crew about Friday'),
    capture('legacy', 'Label the breaker panel', { kind: 'legacy', source: 'thoughts' })]);
  const thoughts = page.getByRole('region', { name: 'Thoughts', exact: true });
  await thoughts.getByText('Label the breaker panel', { exact: true }).waitFor();
  await thoughts.getByText('Klaxon 1', { exact: true }).waitFor();
  // Notes stays the current page in the More sheet, whichever tab shows.
  await page.getByRole('button', { name: 'More', exact: true }).click();
  assert.equal(await page.getByRole('region', { name: 'More' }).getByRole('link', { name: 'Notes', exact: true }).getAttribute('aria-current'), 'page');
  await page.keyboard.press('Escape');
  await page.getByRole('region', { name: 'More' }).waitFor({ state: 'hidden' });
  await notesSnap(page, 'phone-thoughts');

  // A swipe to the right goes back to Notes; one to the left comes back to Thoughts.
  const list = await thoughts.getByRole('list', { name: 'Thoughts' }).boundingBox();
  const middle = { x: 195, y: list.y + 20 };
  await drag(page, { x: 60, y: middle.y }, { x: 320, y: middle.y + 12 });
  await page.waitForURL('**/#/day-notes');
  assert.equal(await selectedNotesTab(page), 'Notes');
  const notesArea = await page.getByRole('group', { name: 'Days of this week' }).boundingBox();
  await drag(page, { x: 330, y: notesArea.y + 20 }, { x: 70, y: notesArea.y + 30 });
  await page.waitForURL('**/#/thoughts');
  assert.equal(await selectedNotesTab(page), 'Thoughts');
  await transport.captureQueries.next();
  transport.publishCaptures([capture('crew', 'Ask the crew about Friday')]);
  await thoughts.getByText('Ask the crew about Friday', { exact: true }).waitFor();

  // A mostly upright drag is the page scrolling, and a short sideways one is not a swipe: neither changes the tab.
  await drag(page, { x: 200, y: middle.y + 40 }, { x: 260, y: middle.y + 160 });
  await drag(page, { x: 200, y: middle.y }, { x: 230, y: middle.y });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(new URL(page.url()).hash, '#/thoughts');
  // A drag that starts in the composer belongs to the field.
  const composer = await page.getByLabel('New thought').boundingBox();
  await drag(page, { x: composer.x + 10, y: composer.y + composer.height / 2 }, { x: composer.x + 300, y: composer.y + composer.height / 2 });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(new URL(page.url()).hash, '#/thoughts');

  // The arrow keys move between the tabs too, and the keyboard stays on the tabs.
  await notesTabs(page).getByRole('tab', { name: 'Thoughts' }).focus();
  await page.keyboard.press('ArrowLeft');
  await page.waitForURL('**/#/day-notes');
  await notesTabs(page).getByRole('tab', { name: 'Notes', selected: true }).and(page.locator(':focus')).waitFor();
});

test('the old Capture address and Notes links open Thoughts, and the Inbox no longer lists thoughts', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/inbox', viewport: { width: 1440, height: 900 } });
  await signIn(page);
  await page.getByRole('heading', { level: 1, name: 'Inbox', exact: true }).waitFor();
  await transport.queryAdded.next();
  transport.publish([task('inbox-task', 'Sort the inbox')]);
  await page.getByRole('link', { name: 'Sort the inbox', exact: true }).waitFor();
  // The Inbox keeps its tasks; thoughts have moved to Notes.
  assert.equal(await page.getByRole('region', { name: 'Thoughts', exact: true }).count(), 0);
  assert.equal(await page.getByRole('region', { name: 'Captures', exact: true }).count(), 0);
  assert.equal(transport.captureQueries.count, 0);

  // #/capture, as the Board's "Capture a thought" link and older bookmarks use it, opens Thoughts ready to type.
  await page.evaluate(() => { globalThis.location.hash = '#/capture'; });
  await page.waitForURL('**/#/thoughts');
  assert.equal(await selectedNotesTab(page), 'Thoughts');
  await page.waitForFunction(() => globalThis.document.activeElement?.matches('textarea[data-quick-capture]'));
  const banner = page.getByRole('banner');
  assert.equal(await banner.getByRole('link', { name: 'Notes', exact: true }).getAttribute('aria-current'), 'page');
  await transport.captureQueries.next();
  transport.publishCaptures([capture('crew', 'Ask the crew about Friday'), capture('panel', 'Label the breaker panel')]);
  await page.getByText('Label the breaker panel', { exact: true }).waitFor();
  // On a computer the composer leads the list.
  const composer = await page.getByLabel('New thought').boundingBox();
  const firstRow = await page.getByRole('list', { name: 'Thoughts' }).getByRole('listitem').first().boundingBox();
  assert.ok(composer.y < firstRow.y, 'the composer sits above the thoughts');
  await page.mouse.move(0, 0);
  await notesSnap(page, 'desktop-thoughts');

  // The Notes tab returns to the day it last showed; Thoughts is a tab away.
  await notesTabs(page).getByRole('tab', { name: 'Notes', exact: true }).click();
  await page.waitForURL('**/#/day-notes');
  await page.getByRole('textbox', { name: /^Note for / }).waitFor();
  assert.equal(await banner.getByRole('link', { name: 'Notes', exact: true }).getAttribute('aria-current'), 'page');
  await notesSnap(page, 'desktop-notes');
  await page.getByRole('group', { name: 'Days of this week' }).getByRole('button', { pressed: false }).first().click();
  await page.waitForURL(/#\/day-notes\/\d{4}-\d{2}-\d{2}$/);
  const day = new URL(page.url()).hash;
  await notesTabs(page).getByRole('tab', { name: 'Thoughts', exact: true }).click();
  await page.waitForURL('**/#/thoughts');
  await notesTabs(page).getByRole('tab', { name: 'Notes', exact: true }).click();
  await page.waitForFunction(hash => globalThis.location.hash === hash, day);

  // Other ways to name a tab land on it, and the address settles on the tab's own.
  for (const [hash, expected, tab] of [['#/notes?view=thoughts', '#/thoughts', 'Thoughts'], ['#/notes', '#/day-notes', 'Notes']]) {
    await page.evaluate(next => { globalThis.location.hash = next; }, hash);
    await page.waitForFunction(next => globalThis.location.hash === next, expected);
    assert.equal(await selectedNotesTab(page), tab, hash);
  }

  // A typed thought is not lost to an older link to the same tab.
  await page.evaluate(() => { globalThis.location.hash = '#/thoughts'; });
  await page.getByLabel('New thought').fill('Half a thought');
  await page.evaluate(() => { globalThis.location.hash = '#/capture'; });
  await page.waitForURL('**/#/thoughts');
  assert.equal(await page.getByLabel('New thought').inputValue(), 'Half a thought');
  assert.equal(await page.getByRole('alert').filter({ hasText: /save or discard/i }).count(), 0);
});

test('on a phone the Thoughts composer sits at the bottom, above the tab bar, with the list clear of it', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/thoughts', touch: true, viewport: { width: 390, height: 844 } });
  await signIn(page);
  await transport.captureQueries.next();
  transport.publishCaptures(Array.from({ length: 12 }, (_, index) => capture('row-' + index, `Thought number ${index + 1}\nwith a second line`)));
  const rows = page.getByRole('list', { name: 'Thoughts' }).getByRole('listitem');
  await rows.last().waitFor();
  const form = page.locator('form.thought-composer');
  const composer = await form.boundingBox();
  const tabBar = await page.locator('.planner-bottom').boundingBox();
  assert.ok(Math.abs(composer.y + composer.height - tabBar.y) <= 1, `the composer ends where the tab bar starts (${composer.y + composer.height} vs ${tabBar.y})`);
  assert.ok(composer.y > 844 / 2, 'the composer is in the lower half of the screen');
  assert.equal(composer.x, 0);
  assert.equal(composer.width, 390);
  // Scrolled to the end, the last thought is above the composer, not behind it.
  await page.evaluate(() => { for (const element of globalThis.document.querySelectorAll('.planner-workspace, .planner-main')) element.scrollTop = element.scrollHeight; });
  const last = await rows.last().boundingBox();
  assert.ok(last.y + last.height <= composer.y, 'the last thought clears the composer');
  // A keyboard that covers the page without resizing it lifts the composer above itself.
  await page.evaluate(() => {
    Object.defineProperty(globalThis.visualViewport, 'height', { configurable: true, get: () => 500 });
    globalThis.visualViewport.dispatchEvent(new globalThis.Event('resize'));
  });
  await page.waitForFunction(() => Math.abs(globalThis.document.querySelector('form.thought-composer').getBoundingClientRect().bottom - 500) <= 1);
  await page.evaluate(() => {
    delete globalThis.visualViewport.height;
    globalThis.visualViewport.dispatchEvent(new globalThis.Event('resize'));
  });
  await page.waitForFunction(bottom => Math.abs(globalThis.document.querySelector('form.thought-composer').getBoundingClientRect().bottom - bottom) <= 1,
    composer.y + composer.height);
  // The field grows with a longer thought, such as a shared link, and stays on the tab bar.
  await page.getByLabel('New thought').fill('Shared from the browser\nhttps://example.com/a/long/link/to/an/article\nRead before Friday');
  await page.waitForFunction(height => globalThis.document.querySelector('form.thought-composer').getBoundingClientRect().height > height,
    composer.height);
  const grown = await form.boundingBox();
  assert.ok(Math.abs(grown.y + grown.height - tabBar.y) <= 1);
  await notesSnap(page, 'phone-thoughts-composing');
  // Editing happens in the thought's own row.
  const row = rows.filter({ hasText: 'Thought number 12' });
  await row.getByRole('button', { name: 'Edit', exact: true }).click();
  assert.equal(await page.getByRole('list', { name: 'Thoughts' }).getByLabel('Thought text').inputValue(), 'Thought number 12\nwith a second line');
  await notesSnap(page, 'phone-thoughts-editing');
  // Nothing is wider than the screen.
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
});

test('hash navigation and browser Back keep drafts until resolved and restore task link focus', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/inbox' });
  await signIn(page);
  await transport.queryAdded.next();
  const original = task('crew/brief%', 'Crew brief');
  transport.publish([original]);
  const title = page.getByRole('link', { name: 'Crew brief' });
  await page.getByRole('button', { name: 'Edit Crew brief' }).press('Enter');
  await page.getByLabel('Task title').fill('Unsaved title');
  await page.evaluate(() => { globalThis.location.hash = '#/capture'; });
  await page.getByRole('alert').getByText(/save or discard/i).waitFor();
  assert.equal(new URL(page.url()).hash, '#/inbox');
  assert.equal(await page.getByLabel('Task title').inputValue(), 'Unsaved title');
  await page.getByRole('button', { name: 'Cancel' }).click();

  await title.press('Enter');
  const detail = page.getByRole('region', { name: 'Task details' });
  const requested = await transport.taskRequested.next();
  assert.deepEqual(requested.args, { workspaceId: 'personal-workspace', publicId: 'crew/brief%' });
  requested.respond(original);
  const detailTitle = detail.getByLabel('Title', { exact: true });
  assert.equal(await detailTitle.inputValue(), 'Crew brief');
  assert.equal(new URL(page.url()).hash, '#/tasks/crew%2Fbrief%25');
  // Task edits save by themselves, so the draft that can hold up navigation is one that cannot be saved: an empty title.
  await detailTitle.fill('');
  await page.evaluate(() => globalThis.history.back());
  await page.getByRole('alert').getByText(/changes that are not saved yet/i).waitFor();
  await page.waitForURL('**/#/tasks/crew%2Fbrief%25');
  assert.equal(await detailTitle.inputValue(), '');
  await detail.getByRole('button', { name: /close task/i }).click();
  const confirmClose = page.getByRole('dialog', { name: 'Close task details?' });
  const cancel = confirmClose.getByRole('button', { name: 'Cancel', exact: true });
  await cancel.and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Control+k');
  assert.ok(!await page.getByRole('dialog', { name: 'Search and commands' }).isVisible(),
    'Command search must leave the active discard decision in control');
  assert.ok(await cancel.and(page.locator(':focus')).isVisible());
  await page.keyboard.press('Escape');
  await confirmClose.waitFor({state:'hidden'});
  assert.equal(await detailTitle.inputValue(), '');
  await detail.getByRole('button', { name: /close task/i }).click();
  await page.getByRole('button', { name: 'Discard and close' }).click();
  await page.waitForFunction(() => globalThis.document.activeElement?.textContent === 'Crew brief');

  await openRoute(page, 'Capture');
  await page.getByLabel('New thought').fill('Keep this draft');
  await page.evaluate(() => globalThis.history.back());
  await page.getByRole('alert').getByText(/save or discard/i).waitFor();
  await page.waitForURL('**/#/thoughts');
  assert.equal(await page.getByLabel('New thought').inputValue(), 'Keep this draft');
  await page.getByRole('button', { name: 'Discard thought draft' }).click();
  await page.evaluate(() => globalThis.history.back());
  await page.waitForURL('**/#/inbox');
  await page.getByRole('heading', { name: 'Inbox', exact: true, level: 1 }).waitFor();
  await page.evaluate(() => globalThis.history.forward());
  await page.waitForURL('**/#/thoughts');
  assert.equal(await page.getByLabel('New thought').inputValue(), '');
});

test('a direct task permalink survives sign-in at mobile width', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/tasks/from%2Flink', viewport: { width: 390, height: 760 } });
  await signIn(page);
  const requested = await transport.taskRequested.next();
  assert.equal(requested.args.publicId, 'from/link');
  requested.respond(task('from/link', 'Opened from link'));
  const detail = page.getByRole('region', { name: 'Task details' });
  assert.equal(await detail.getByLabel('Title', { exact: true }).inputValue(), 'Opened from link');
  assert.ok(await page.getByRole('heading', { name: 'Inbox', exact: true, level: 1 }).isHidden());
  await detail.getByRole('button', { name: /close task/i }).click();
  await page.getByRole('heading', { name: 'Inbox', exact: true, level: 1 }).waitFor();
  assert.equal(new URL(page.url()).hash, '#/inbox');
});

// The Tasks page (TasksPhone.svelte) is the same at every width; its lists and their paging are covered in
// phone-pages.test.mjs. These check what the app adds around it: routes, task details, writes and access.
const taskTablist = page => page.getByRole('tablist', { name: 'Task views', exact: true });
const selectedTaskTab = page => taskTablist(page).getByRole('tab', { selected: true }).textContent();

test('each task route opens the Tasks page on its tab, under one Tasks link', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/upcoming', viewport: { width: 1280, height: 800 } });
  transport.navCounts = { inbox: { count: 0, partial: false }, waiting: { count: 2, partial: false } };
  await signIn(page);
  const more = page.getByRole('button', { name: 'More', exact: true });
  const link = page.getByRole('navigation', { name: 'More planner destinations' }).getByRole('link', { name: 'Tasks', exact: true });
  for (const [hash, tab] of [['#/upcoming', 'Upcoming'], ['#/waiting', 'Waiting · 2'], ['#/today', 'Upcoming']]) {
    await page.evaluate(next => { globalThis.location.hash = next; }, hash);
    await taskTablist(page).getByRole('tab', { name: tab, exact: true, selected: true }).waitFor();
    assert.equal(new URL(page.url()).hash, hash);
    await page.getByRole('heading', { level: 1, name: 'Tasks', exact: true }).waitFor();
    assert.equal(await more.getAttribute('data-active'), 'true');
    await more.click();
    assert.equal(await link.getAttribute('aria-current'), 'page', hash);
    await page.keyboard.press('Escape');
  }
  // The tabs change what the page lists, not its address.
  await openRoute(page, 'No date');
  await page.getByText('Every open task has a day.').waitFor();
  assert.equal(new URL(page.url()).hash, '#/today');
  assert.equal(await page.getByRole('link', { name: 'Waiting', exact: true }).count(), 0);
});

test('Upcoming opens a planned task from a direct route, returns to its row and moves by week', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/upcoming' });
  await signIn(page);
  await page.getByRole('heading', { level: 1, name: 'Tasks', exact: true }).waitFor();
  const upcoming = await transport.upcomingRequested.next();
  assert.equal(upcoming.args.timezone, 'UTC');
  assert.equal(upcoming.args.cursor, null);
  const original = task('fleet/check', 'Check the fleet');
  upcoming.respond([{ kind: 'planned', publicId: original.publicId, title: original.title, date: upcoming.args.from }]);
  const opener = page.getByRole('button', { name: original.title, exact: true });
  await opener.click();
  const requested = await transport.taskRequested.next();
  assert.equal(requested.args.publicId, original.publicId);
  requested.respond(original);
  const detail = page.getByRole('region', { name: 'Task details' });
  assert.equal(await detail.getByLabel('Title', { exact: true }).inputValue(), original.title);
  await detail.getByRole('button', { name: 'Close task' }).click();
  await page.waitForURL('**/#/upcoming');
  await opener.and(page.locator(':focus')).waitFor();

  await page.getByRole('button', { name: 'Next week' }).click();
  const next = await transport.upcomingRequested.next();
  assert.equal(Date.parse(next.args.from) - Date.parse(upcoming.args.from), 7 * 86_400_000);
  next.respond([]);
  await page.getByText('Nothing planned or due this week.').waitFor();
});

test('Waiting opens from Tasks, shows who a task waits on and keeps its tab around task details', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/capture', viewport: { width: 1024, height: 760 } });
  await signIn(page);
  await openRoute(page, 'Waiting');
  assert.equal(new URL(page.url()).hash, '#/today');
  assert.deepEqual((await transport.queryAdded.next()).args, {
    workspaceId: 'personal-workspace', filter: { kind: 'rankedStatus', status: 'waiting' }, paginationOpts: { cursor: null, numItems: 25 },
  });
  const waiting = {
    ...task('waiting-task', 'Verify the delivery', 'waiting'), waitingPerson: 'Morgan',
    waitingReason: 'Awaiting tracking number', followUpDate: '2026-12-03',
  };
  transport.publish([waiting]);
  const row = page.getByRole('listitem').filter({ hasText: waiting.title });
  await row.getByText('Waiting on Morgan', { exact: true }).waitFor();
  await row.getByText('Awaiting tracking number', { exact: true }).waitFor();
  await row.getByText(/^Follow up /).waitFor();
  const opener = row.getByRole('button', { name: waiting.title, exact: true });
  await opener.click();
  const requested = await transport.taskRequested.next();
  assert.equal(requested.args.publicId, waiting.publicId);
  requested.respond(waiting);
  const detail = page.getByRole('region', { name: 'Task details' });
  assert.equal(await detail.getByLabel('Title', { exact: true }).inputValue(), waiting.title);
  await detail.getByRole('button', { name: 'Close task' }).click();
  await page.waitForURL('**/#/today');
  await opener.and(page.locator(':focus')).waitFor();
  assert.match(await selectedTaskTab(page), /^Waiting/);
  await openRoute(page, 'Inbox');
  const inbox = await transport.queryAdded.next();
  assert.equal(inbox.args.filter.status, 'inbox');
  assert.equal(transport.activeQueries(), 1);
});

test('No date lists tasks without a planned day and returns to the opener after task details', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/upcoming' });
  const reads = transport.controlOverviewReads();
  await signIn(page);
  (await reads['planning:getPreferences'].next()).respond({ timezone: 'UTC' });
  const undated = await reads['agenda:unplannedCommitments'].next();
  assert.deepEqual(undated.args, { workspaceId: 'personal-workspace', cursor: null });
  const original = task('fleet/check', 'Ongoing inspection', 'in_progress');
  undated.respond({ items: [{ publicId: 'r1', title: 'First commitment', status: 'ready' },
    { publicId: original.publicId, title: original.title, status: original.status }], nextCursor: null });
  await openRoute(page, 'No date');
  assert.equal(await selectedTaskTab(page), 'No date · 2');
  const row = page.getByRole('listitem').filter({ hasText: original.title });
  await row.getByText('In progress', { exact: true }).waitFor();
  const opener = row.getByRole('button', { name: original.title, exact: true });
  await opener.click();
  const request = await transport.taskRequested.next();
  assert.equal(request.args.publicId, original.publicId);
  request.respond(original);
  await page.getByRole('region', { name: 'Task details' }).getByRole('button', { name: 'Close task' }).click();
  await opener.and(page.locator(':focus')).waitFor();
  assert.equal(await selectedTaskTab(page), 'No date · 2');
  assert.equal(reads['agenda:unplannedCommitments'].count, 1, 'task details did not restart the list');
});

test('Tasks completes a task from its list against the revision it reads, and explains a change made elsewhere', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/upcoming' });
  await signIn(page);
  const upcoming = await transport.upcomingRequested.next();
  const once = task('inline-once', 'File the expense report', 'ready', 6);
  upcoming.respond([{ kind: 'planned', publicId: once.publicId, title: once.title, date: upcoming.args.from }]);
  const complete = page.getByRole('button', { name: `Mark “${once.title}” done`, exact: true });
  const notification = page.getByRole('group', { name: 'Notification' });

  await complete.focus();
  await page.keyboard.press('Enter');
  // Upcoming names a task only by ID, so the page reads its revision before writing.
  const read = await transport.taskRequested.next();
  assert.deepEqual(read.args, { workspaceId: 'personal-workspace', publicId: once.publicId });
  read.respond(once);
  const first = await transport.writes.next();
  assert.equal(first.name, 'tasks:apply');
  assert.deepEqual(first.args.command, { kind: 'task.update', publicId: once.publicId, expectedRevision: once.revision, patch: { status: 'done' } });
  first.fail({ code: 'REVISION_CONFLICT', currentRevision: once.revision + 1 });
  // The toast holds the words twice once its announcement is in place: as shown, and for screen readers.
  await notification.getByText('This task changed on another device. Try again.', { exact: true }).first().waitFor();
  await page.getByRole('alert').filter({ hasText: 'This task changed on another device.' }).waitFor({ state: 'attached' });

  await complete.click();
  (await transport.taskRequested.next()).respond({ ...once, revision: once.revision + 1 });
  const second = await transport.writes.next();
  assert.equal(second.args.command.expectedRevision, once.revision + 1);
  assert.notEqual(second.args.operationId, first.args.operationId);
  second.succeed();
  await notification.getByText(`Completed “${once.title}”`, { exact: true }).waitFor();
  // The confirmation is announced through a live region that exists before the message arrives.
  await page.getByRole('status').filter({ hasText: `Completed “${once.title}”` }).first().waitFor({ state: 'attached' });
});

/** The Tasks page on Upcoming with these planned tasks, and what its tests keep reaching for. */
async function openUpcoming(t, tasks, options = {}) {
  const { page, transport } = await openDevelopment(t, { hash: '#/upcoming', ...options });
  await signIn(page);
  const upcoming = await transport.upcomingRequested.next();
  const rows = list => list.map(item => ({ kind: 'planned', publicId: item.publicId, title: item.title, date: upcoming.args.from }));
  upcoming.respond(rows(tasks));
  const notification = page.getByRole('group', { name: 'Notification' });
  return {
    page, transport, notification,
    /** What Upcoming lists now. */
    list: list => upcoming.respond(rows(list)),
    check: item => page.getByRole('button', { name: `Mark “${item.title}” done`, exact: true }),
    undo: notification.getByRole('button', { name: 'Undo', exact: true }),
    // The toast holds its words twice once its announcement is in place: as shown, and for screen readers.
    said: text => notification.getByText(text, { exact: true }).first(),
    /**
     * Complete a task the way the server would: the page reads it, writes against its revision, and the task leaves
     * the list in the same step as the answer. `read` adds to what the task's own read returns.
     */
    async complete(item, { keyboard = false, remaining = [], eventId = 'completed-' + item.publicId, read = {} } = {}) {
      const control = page.getByRole('button', { name: `Mark “${item.title}” done`, exact: true });
      if (keyboard) {
        // Tab away and back, so the browser treats the focus as the keyboard's.
        await control.focus();
        await page.keyboard.press('Tab');
        await page.keyboard.press('Shift+Tab');
        await page.keyboard.press('Enter');
      } else await control.click();
      (await transport.taskRequested.next()).respond({ ...item, ...read });
      const write = await transport.writes.next();
      assert.deepEqual(write.args.command, { kind: 'task.update', publicId: item.publicId, expectedRevision: item.revision, patch: { status: 'done' } });
      upcoming.respond(rows(remaining));
      write.succeed([{ ...item, status: 'done', revision: item.revision + 1 }], { activityEventId: eventId });
      return write;
    },
  };
}
const focusedOn = locator => locator.evaluate(element => globalThis.document.activeElement === element);
const snapshot = (page, name) => process.env.KLAXON_SCREENSHOT_DIR
  ? page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, `${name}.png`) }) : undefined;

test('Tasks offers Undo after completing a task, and Undo puts the task back with the keyboard on it', { timeout: 120_000 }, async t => {
  const expenses = task('expenses', 'File the expense report', 'ready', 6);
  const venue = task('venue/1', 'Book the venue', 'ready', 2);
  const { page, transport, notification, list, check, undo, said, complete } = await openUpcoming(t, [expenses, venue],
    { viewport: { width: 1440, height: 900 } });

  await complete(expenses, { keyboard: true, remaining: [venue] });
  await said(`Completed “${expenses.title}”`).waitFor();
  // Screen readers hear the completion and that it can be undone.
  await page.getByRole('status').filter({ hasText: `Completed “${expenses.title}”. Undo is available.` }).waitFor({ state: 'attached' });
  // The row left the list and took the keyboard's place with it, so the keyboard moves to Undo.
  assert.equal(await check(expenses).count(), 0);
  await undo.and(page.locator(':focus')).waitFor();
  await snapshot(page, 'app-tasks-undo-desktop-dark');

  await page.keyboard.press('Enter');
  const sent = await transport.undoWrites.next();
  assert.deepEqual({ ...sent.args, operationId: undefined }, { workspaceId: 'personal-workspace', eventId: 'completed-expenses',
    expectedRevision: expenses.revision + 1, operationId: undefined });
  assert.match(sent.args.operationId, /^[0-9a-f-]{36}$/);
  // While the undo is on its way it cannot be sent twice.
  assert.equal(await undo.isDisabled(), true);
  list([expenses, venue]);
  sent.succeed();
  await said(`Put “${expenses.title}” back`).waitFor();
  assert.equal(await undo.count(), 0);
  // The task is in its list again, and the keyboard is back on its check.
  await check(expenses).and(page.locator(':focus')).waitFor();
  assert.equal(transport.undoWrites.count, 1);

  // A pointer's click leaves the focus where it was: the message goes away by itself.
  await complete(venue, { remaining: [expenses] });
  await said(`Completed “${venue.title}”`).waitFor();
  assert.equal(await focusedOn(undo), false);
  // Ctrl+Z is Undo while the message is showing.
  await page.keyboard.press('Control+z');
  const second = await transport.undoWrites.next();
  assert.equal(second.args.eventId, 'completed-venue/1');
  assert.equal(second.args.expectedRevision, venue.revision + 1);
  list([expenses, venue]);
  second.succeed();
  await said(`Put “${venue.title}” back`).waitFor();
  await notification.getByRole('button', { name: 'Dismiss notification' }).click();
  assert.equal(await notification.count(), 0);
});

test('Tasks keeps Undo for the latest completion only, and offers none when completing added the next occurrence', { timeout: 120_000 }, async t => {
  const first = task('first', 'Renew the certificate', 'ready', 3);
  const second = task('second', 'Email the caterer', 'ready', 5);
  const weekly = task('weekly', 'Weekly review', 'ready', 9);
  const reopened = task('reopened', 'Water the plants', 'ready', 4);
  const { page, transport, notification, check, undo, said, complete } = await openUpcoming(t, [first, second, weekly, reopened]);

  // Two completions in a row: the second message takes the first one's place, and its Undo with it.
  await complete(first, { remaining: [second, weekly, reopened] });
  await undo.waitFor();
  await complete(second, { remaining: [weekly, reopened] });
  await said(`Completed “${second.title}”`).waitFor();
  assert.equal(await notification.count(), 1);
  await undo.click();
  const sent = await transport.undoWrites.next();
  assert.equal(sent.args.eventId, 'completed-second');
  assert.equal(sent.args.expectedRevision, second.revision + 1);
  sent.succeed();
  await said(`Put “${second.title}” back`).waitFor();
  assert.equal(transport.undoWrites.count, 1);

  // A repeating task: completing it also creates next week's, which the server does not take back.
  await complete(weekly, { remaining: [reopened], read: { plannedDate: '2026-12-07', repeat: 'weekly' } });
  await said(`Completed “${weekly.title}”. The next occurrence was added.`).waitFor();
  assert.equal(await undo.count(), 0);
  // One that already has its next occurrence adds nothing by being completed again, so it can be undone.
  await complete(reopened, { read: { plannedDate: '2026-12-01', repeat: 'daily', repeatSuccessorPublicId: 'next-watering' } });
  await said(`Completed “${reopened.title}”`).waitFor();
  await undo.waitFor();

  // Waiting lists the tasks as stored, so it needs no read to know one repeats.
  await openRoute(page, 'Waiting');
  await transport.queryAdded.next();
  const waiting = { ...task('standing', 'Chase the weekly report', 'waiting', 8), waitingPerson: 'Sam', plannedDate: '2026-12-01', repeat: 'weekly' };
  transport.publish([waiting]);
  await check(waiting).click();
  const write = await transport.writes.next();
  assert.equal(write.args.command.expectedRevision, waiting.revision);
  write.succeed([]);
  await said(`Completed “${waiting.title}”. The next occurrence was added.`).waitFor();
  assert.equal(await undo.count(), 0);
  assert.equal(transport.taskRequested.count, 4, 'only Upcoming read its tasks first');
});

test('an Undo that cannot be done says why and offers to open the task', { timeout: 120_000 }, async t => {
  const report = task('report', 'File the expense report', 'ready', 6);
  const { page, transport, notification, undo, said, complete } = await openUpcoming(t, [report], { viewport: { width: 1440, height: 900 } });

  // The task changed elsewhere after it was completed: the newer change is kept.
  await complete(report, { keyboard: true });
  await undo.and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Enter');
  const conflict = await transport.undoWrites.next();
  conflict.fail({ code: 'REVISION_CONFLICT', currentRevision: report.revision + 2 });
  await said(`“${report.title}” changed after you completed it, so it was not put back.`).waitFor();
  await page.getByRole('alert').filter({ hasText: 'changed after you completed it' }).waitFor({ state: 'attached' });
  assert.equal(await undo.count(), 0);
  // The message keeps the keyboard, on the way to the task itself.
  const open = notification.getByRole('button', { name: 'Open', exact: true });
  await open.and(page.locator(':focus')).waitFor();
  await snapshot(page, 'app-tasks-undo-conflict-desktop-dark');
  await page.keyboard.press('Enter');
  const detail = await transport.taskRequested.next();
  assert.equal(detail.args.publicId, report.publicId);
  detail.respond({ ...report, status: 'done', revision: report.revision + 2 });
  await page.getByRole('region', { name: 'Task details' }).waitFor();
  assert.equal(await notification.count(), 0);
});

test('an Undo with no answer can be sent again as the same operation, and waits for the connection when offline', { timeout: 120_000 }, async t => {
  const report = task('report', 'File the expense report', 'ready', 6);
  const { page, transport, undo, said, complete } = await openUpcoming(t, [report]);
  await complete(report);
  await undo.click();
  const lost = await transport.undoWrites.next();
  // No word from the server either way.
  lost.fail();
  await said(`Could not confirm that “${report.title}” was put back. Undo to try again.`).waitFor();

  // Offline: nothing is sent, and the message keeps Undo until the connection is back.
  await page.context().setOffline(true);
  await page.getByText('Offline. Task changes are paused.').waitFor();
  await undo.click();
  await said(`You are offline. Undo “${report.title}” when you reconnect.`).waitFor();
  await page.getByRole('alert').filter({ hasText: 'You are offline.' }).waitFor({ state: 'attached' });
  assert.equal(transport.undoWrites.count, 1);
  await page.context().setOffline(false);
  await page.getByText('Offline. Task changes are paused.').waitFor({ state: 'hidden' });
  await undo.click();
  const again = await transport.undoWrites.next();
  assert.deepEqual(again.args, lost.args);
  again.succeed();
  await said(`Put “${report.title}” back`).waitFor();
});

test('an Undo cut off by the end of the session is offered again after signing in', { timeout: 120_000 }, async t => {
  const report = task('report', 'File the expense report', 'ready', 6);
  const { page, transport, undo, said, complete } = await openUpcoming(t, [report]);
  await complete(report);
  await undo.click();
  const initial = await transport.undoWrites.next();
  transport.expire();
  await page.getByText(/session expired/i).waitFor();
  await signIn(page);
  (await transport.upcomingRequested.next()).respond([]);
  await said(`Your session ended before “${report.title}” was put back. Undo to try again.`).waitFor();
  await undo.click();
  const retry = await transport.undoWrites.next();
  assert.deepEqual(retry.args, initial.args);
  retry.succeed();
  await said(`Put “${report.title}” back`).waitFor();

  // A session that ends on the Undo itself hands control to sign-in as well.
  const second = await openUpcoming(t, [report]);
  await second.complete(report);
  await second.undo.click();
  (await second.transport.undoWrites.next()).fail('UNAUTHENTICATED');
  await second.page.getByText(/session expired/i).waitFor();
});

test('with a task open beside it, the Board can still check off another task', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/board', viewport: { width: 1440, height: 900 } });
  const card = (publicId, title) => ({ ...task(publicId, title, 'ready', 3), priority: 'normal', rank: 0 });
  transport.board = args => ({ from: args.from, columns: Array.from({ length: args.days }, (_, offset) => {
    const localDate = new Date(Date.parse(args.from + 'T00:00:00Z') + offset * 86_400_000).toISOString().slice(0, 10);
    return { localDate, partial: false, tasks: localDate !== args.today?.localDate ? []
      : [card('csv', 'Fix CSV export'), card('review', 'Review the sync window change')].map(item => ({ ...item, plannedDate: localDate })) };
  }) });
  await signIn(page);
  const board = page.getByRole('region', { name: 'Board', exact: true });
  await board.getByRole('button', { name: 'Fix CSV export', exact: true }).click();
  (await transport.taskRequested.next()).respond(card('csv', 'Fix CSV export'));
  const detail = page.getByRole('region', { name: 'Task details' });
  await detail.getByRole('button', { name: 'Complete task', exact: true }).waitFor();

  // Quick edit can reuse the live read for the open task without waiting for another server change.
  await board.getByRole('button', { name: 'Quick edit for Fix CSV export' }).click();
  const quick = page.getByRole('dialog', { name: 'Quick edit' });
  await quick.getByRole('button', { name: 'Ready', pressed: true }).waitFor();
  await quick.getByRole('button', { name: 'Close quick edit' }).click();
  assert.equal(transport.taskRequested.count, 1);

  const check = board.getByRole('button', { name: 'Mark “Review the sync window change” done', exact: true });
  assert.equal(await check.isEnabled(), true);
  await check.click();
  const write = await transport.writes.next();
  assert.deepEqual(write.args.command, { kind: 'task.update', publicId: 'review', expectedRevision: 3, patch: { status: 'done' } });
  // The open task stays open.
  assert.equal(await detail.getByRole('button', { name: 'Complete task', exact: true }).count(), 1);
});

test('clicking empty space beside an open task closes it; clicks inside it or a drag do not', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/board', viewport: { width: 1440, height: 900 } });
  const card = (publicId, title) => ({ ...task(publicId, title, 'ready', 3), priority: 'normal', rank: 0 });
  transport.board = args => ({ from: args.from, columns: Array.from({ length: args.days }, (_, offset) => {
    const localDate = new Date(Date.parse(args.from + 'T00:00:00Z') + offset * 86_400_000).toISOString().slice(0, 10);
    return { localDate, partial: false, tasks: localDate !== args.today?.localDate ? [] : [{ ...card('csv', 'Fix CSV export'), plannedDate: localDate }] };
  }) });
  await signIn(page);
  const board = page.getByRole('region', { name: 'Board', exact: true });
  await board.getByRole('button', { name: 'Fix CSV export', exact: true }).click();
  (await transport.taskRequested.next()).respond(card('csv', 'Fix CSV export'));
  const detail = page.getByRole('region', { name: 'Task details' });
  await detail.getByRole('button', { name: 'Complete task', exact: true }).waitFor();

  // Inside the panel, its own empty space keeps it open.
  await detail.click({ position: { x: 200, y: 8 } });
  // So does a drag that starts on empty space.
  const column = board.locator('.board-column').first();
  const box = await column.boundingBox();
  const x = box.x + box.width / 2, y = box.y + box.height - 40;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 60, y - 20, { steps: 4 });
  await page.mouse.up();
  assert.equal(await detail.count(), 1);
  assert.match(page.url(), /csv/);

  await page.mouse.click(x, y);
  await detail.waitFor({ state: 'detached' });
  assert.doesNotMatch(page.url(), /csv/);
  await board.getByRole('button', { name: 'Fix CSV export', exact: true }).waitFor();
});

// The three additions as the app shows them, signed in, at a phone's and a computer's size and in both themes.
for (const [size, viewport] of [['phone', { width: 390, height: 844 }], ['desktop', { width: 1440, height: 900 }]]) {
  for (const theme of ['dark', 'light']) {
    test(`Undo, the custom snooze and History work in the app on a ${theme} ${size}`, { timeout: 120_000 }, async t => {
      const { page, transport } = await openDevelopment(t, { hash: '#/board', viewport, theme, timezoneId: 'America/Chicago' });
      const shot = name => snapshot(page, `app-${name}-${size}-${theme}`);
      const go = hash => page.evaluate(next => { globalThis.location.hash = next; }, hash);
      const notification = page.getByRole('group', { name: 'Notification' });
      const said = text => notification.getByText(text, { exact: true }).first();
      const undo = notification.getByRole('button', { name: 'Undo', exact: true });
      const now = Date.now();
      const minute = 60_000, hour = 60 * minute, day = 24 * hour;

      // Board: today's column, with one card to complete.
      let reviewed = false;
      const card = (publicId, title, fields = {}) => ({ ...task(publicId, title, 'ready', 3), priority: 'normal', rank: 0, ...fields });
      transport.board = args => ({ from: args.from, columns: Array.from({ length: args.days }, (_, offset) => {
        const localDate = new Date(Date.parse(args.from + 'T00:00:00Z') + offset * day).toISOString().slice(0, 10);
        return { localDate, partial: false, tasks: localDate !== args.today?.localDate ? [] : [
          card('csv', 'Fix CSV export dropping time zones', { status: 'in_progress', priority: 'urgent', estimateMinutes: 90 }),
          card('review', 'Review the sync window change', { estimateMinutes: 45, ...(reviewed && { status: 'done', revision: 4 }) }),
          card('status', 'Send weekly status', { status: 'done', estimateMinutes: 15 }),
        ].map(item => ({ ...item, plannedDate: localDate })) };
      }) });
      // Reminders: two due, four coming up, and what became of earlier ones.
      const reminder = (publicId, title, dueAt, fields = {}) => {
        const row = { publicId, title, dueAt, timezone: 'America/Chicago', revision: 3, state: 'pending', priority: 'normal', dormant: false, ...fields };
        const open = ['pending', 'snoozed', 'fired'].includes(row.state);
        return { ...row, occurrence: open ? { publicId: 'o-' + publicId, reminderPublicId: publicId, reminderTitle: title, reminderRevision: row.revision,
          dueAt, triggerAt: row.snoozeUntil ?? dueAt, timezone: row.timezone, state: row.state, deliveryState: 'scheduled', updatedAt: dueAt } : null };
      };
      const permit = reminder('permit', 'Renew parking permit', now - 3 * hour, { state: 'fired' });
      const status = reminder('status', 'Send weekly status to team', now - 2 * minute, { recurrence: { kind: 'weekly', weekdays: [2] } });
      const reminders = [
        reminder('taxes', 'Pay quarterly taxes', now - day, { state: 'snoozed', snoozeUntil: now + 13 * day }), permit, status,
        reminder('dentist', 'Leave for the dentist', now + 30 * minute),
        reminder('recycling', 'Take out recycling', now + day, { recurrence: { kind: 'weekly', weekdays: [3] } }),
        reminder('entra', 'Ask IT about the Entra approval', now + 2 * day, { taskPublicId: 'entra-task' }),
      ];
      const was = (publicId, title, dueAt, state, fields = {}) => ({ publicId: 'o-' + publicId, reminderPublicId: publicId, reminderTitle: title,
        reminderRevision: 1, dueAt, triggerAt: dueAt, timezone: 'America/Chicago', state, deliveryState: 'accepted_by_provider', updatedAt: dueAt, ...fields });
      transport.dueReminders = () => [permit, status].map(item => ({ ...item, overdue: true }));
      transport.detailPages = { 'reminders:list': reminders };
      transport.reminder = args => reminders.find(item => item.publicId === args.publicId) ?? null;
      transport.reminderHistory = () => [...reminders.map(item => item.occurrence),
        was('taxes-first', 'Pay quarterly taxes', now - day, 'cancelled', { reminderPublicId: 'taxes' }),
        was('water', 'Water the plants', now - 3 * day, 'dismissed'),
        was('missed', 'Send weekly status to team', now - 8 * day, 'fired', { rolledOverAt: now - 7 * day, deliveryState: 'failed' }),
        was('movers', 'Book the movers', now - 12 * day, 'completed'),
        was('gym', 'Cancel the gym trial', now - 14 * day, 'cancelled'),
      ].toSorted((a, b) => b.dueAt - a.dueAt);

      await signIn(page);
      // The Board: a completed card stays in its column, and the message offers Undo.
      const board = page.getByRole('region', { name: 'Board', exact: true });
      await board.getByRole('button', { name: 'Mark “Review the sync window change” done', exact: true }).click();
      const write = await transport.writes.next();
      assert.deepEqual(write.args.command, { kind: 'task.update', publicId: 'review', expectedRevision: 3, patch: { status: 'done' } });
      reviewed = true;
      transport.publishBoard();
      write.succeed([{ publicId: 'review', revision: 4 }], { activityEventId: 'completed-review' });
      await said('Completed “Review the sync window change”').waitFor();
      await board.getByRole('button', { name: 'Mark “Review the sync window change” not done', exact: true }).waitFor();
      await undo.waitFor();
      const toast = await notification.boundingBox();
      assert.ok(toast.x >= 16 && toast.x + toast.width <= viewport.width - 16, `toast at ${JSON.stringify(toast)}`);
      await shot('board-undo');
      await undo.click();
      const boardUndo = await transport.undoWrites.next();
      assert.deepEqual({ ...boardUndo.args, operationId: undefined }, { workspaceId: 'personal-workspace', eventId: 'completed-review',
        expectedRevision: 4, operationId: undefined });
      reviewed = false;
      transport.publishBoard();
      boardUndo.succeed();
      await said('Put “Review the sync window change” back').waitFor();
      await board.getByRole('button', { name: 'Mark “Review the sync window change” done', exact: true }).waitFor();

      // Tasks: the completed task leaves its list, and Undo brings it back.
      await go('#/upcoming');
      const upcoming = await transport.upcomingRequested.next();
      const planned = task('expenses', 'File the expense report', 'ready', 6);
      const rows = list => list.map(item => ({ kind: 'planned', publicId: item.publicId, title: item.title, date: upcoming.args.from }));
      upcoming.respond(rows([planned, task('venue', 'Book the venue', 'ready', 2)]));
      await page.getByRole('button', { name: 'Mark “File the expense report” done', exact: true }).click();
      (await transport.taskRequested.next()).respond(planned);
      const completion = await transport.writes.next();
      upcoming.respond(rows([task('venue', 'Book the venue', 'ready', 2)]));
      completion.succeed([{ ...planned, revision: 7 }], { activityEventId: 'completed-expenses' });
      await said('Completed “File the expense report”').waitFor();
      await undo.waitFor();
      await shot('tasks-undo');
      await undo.click();
      const taskUndo = await transport.undoWrites.next();
      taskUndo.fail({ code: 'REVISION_CONFLICT', currentRevision: 9 });
      await said('“File the expense report” changed after you completed it, so it was not put back.').waitFor();
      await notification.getByRole('button', { name: 'Open', exact: true }).waitFor();
      await shot('tasks-undo-failed');
      await notification.getByRole('button', { name: 'Dismiss notification' }).click();

      // Reminders: the fourth answer on a due reminder, and History under the notifications row.
      await go('#/reminders');
      const due = page.getByRole('list', { name: 'Due' }).getByRole('listitem');
      await due.first().waitFor();
      assert.equal(await due.first().locator('.kp-sm').count(), 4);
      const custom = page.getByRole('button', { name: 'Snooze “Renew parking permit” until a time you choose', exact: true });
      // On a phone it is a clock that leaves the row of answers on one line; on a computer it has room for its word.
      assert.equal(await custom.locator('span').isVisible(), size === 'desktop');
      assert.equal(new Set(await due.first().locator('.kp-sm').evaluateAll(items => items.map(item => item.getBoundingClientRect().y))).size, 1);
      const historyRow = page.getByRole('button', { name: /^History/ });
      await historyRow.scrollIntoViewIfNeeded();
      await shot('reminders');

      await custom.click();
      const sheet = page.getByRole('dialog', { name: 'Snooze reminder', exact: true });
      const form = sheet.getByRole('form', { name: 'Snooze reminder' });
      const minutes = form.getByRole('spinbutton', { name: 'Minutes from now' });
      assert.equal(await minutes.inputValue(), '30');
      await form.getByText(/^Until today|^Until tomorrow/).waitFor();
      await shot('reminders-snooze');
      await form.getByRole('button', { name: 'Date and time', exact: true }).click();
      await form.getByLabel('Date and time', { exact: true }).fill('2020-01-01T09:00');
      await form.getByRole('button', { name: 'Snooze', exact: true }).click();
      await form.getByRole('alert').filter({ hasText: 'Choose a time that is still to come.' }).waitFor();
      await shot('reminders-snooze-error');
      assert.equal(transport.writes.count, 2, 'nothing was sent for a time in the past');
      await form.getByRole('button', { name: 'Minutes', exact: true }).click();
      await minutes.fill('20');
      await form.getByRole('button', { name: 'Snooze', exact: true }).click();
      const snooze = await transport.writes.next();
      assert.equal(snooze.name, 'reminders:snooze');
      assert.deepEqual([snooze.args.publicId, snooze.args.expectedRevision, snooze.args.occurrencePublicId], ['permit', 3, 'o-permit']);
      assert.ok(Math.abs(snooze.args.snoozeUntil - (Date.now() + 20 * minute)) < 15_000, `snoozed until ${snooze.args.snoozeUntil}`);
      snooze.succeed();
      await page.getByText(/^Snoozed “Renew parking permit” until /).first().waitFor();
      assert.equal(await page.getByRole('dialog').count(), 0);
      // On a phone the message floats over the end of the page until it goes away or is dismissed.
      await notification.getByRole('button', { name: 'Dismiss notification' }).click();

      await historyRow.click();
      await page.getByRole('heading', { level: 1, name: 'History', exact: true }).waitFor();
      const past = page.getByRole('list', { name: 'Past reminders' }).getByRole('listitem');
      await past.first().waitFor();
      // What is still to come is left out, and the occurrence a snooze replaced does not get a line of its own.
      assert.deepEqual(await past.locator('.kp-sub').allTextContents().then(lines => lines.map(line => line.replace(/ until .*/, ' until'))),
        ['Not answered yet', 'Not answered yet', 'Snoozed until', 'Dismissed', 'Not answered · notification failed', 'Done', 'Cancelled']);
      await shot('reminders-history');
      // The device's back button or gesture leaves History before it leaves Reminders.
      await page.goBack();
      await page.getByRole('heading', { level: 1, name: 'Reminders', exact: true }).waitFor();
      assert.equal(new URL(page.url()).hash, '#/reminders');
      await historyRow.click();
      await page.getByRole('button', { name: 'Back to Reminders', exact: true }).click();
      await page.getByRole('heading', { level: 1, name: 'Reminders', exact: true }).waitFor();
      await historyRow.and(page.locator(':focus')).waitFor();
    });
  }
}

for (const [tab, mainPath, deniedPath] of [
  ['Upcoming', 'agenda:upcomingPage', 'planning:getPreferences'],
  ['Waiting', 'tasks:list', 'tasks:list'],
  ['No date', 'agenda:unplannedCommitments', 'agenda:unplannedCommitments'],
]) {
  test(`${tab} keeps its tasks through a reconnect and clears them when the workspace is withdrawn`, { timeout: 60_000 }, async t => {
    const { page, transport } = await openDevelopment(t, { hash: '#/upcoming' });
    const reads = transport.controlOverviewReads();
    const lists = ['agenda:upcomingPage', 'tasks:list', 'agenda:unplannedCommitments'];
    const title = `Confirmed ${tab} task`;
    const row = page.getByRole('button', { name: title, exact: true });
    const offline = page.getByText('Offline. Task changes are paused.');
    function result(path, query, name) {
      const rows = path === mainPath ? [name] : [];
      if (path === 'agenda:upcomingPage') return { nextCursor: null, items: rows.map(item => ({ kind: 'planned', date: query.args.from,
        publicId: 'overview-task', title: item })) };
      if (path === 'tasks:list') return { page: rows.map(item => task('overview-task', item, 'waiting')), isDone: true, continueCursor: 'end' };
      return { nextCursor: null, items: rows.map(item => ({ publicId: 'overview-task', title: item, status: 'ready' })) };
    }
    /**
     * The page's reads on one socket. A new page reads Upcoming once it knows the time zone; a reopened socket
     * is sent every read again at once.
     */
    async function nextReads(zone) {
      const queries = { 'planning:getPreferences': await reads['planning:getPreferences'].next() };
      if (zone) queries['planning:getPreferences'].respond({ timezone: zone });
      for (const path of lists) queries[path] = await reads[path].next();
      return queries;
    }
    const answer = (queries, name) => { for (const path of lists) queries[path].respond(result(path, queries[path], name)); };

    await signIn(page);
    const initial = await nextReads('UTC');
    answer(initial, title);
    await openRoute(page, tab);
    await row.waitFor();

    await page.context().setOffline(true);
    await offline.waitFor();
    assert.ok(await row.isVisible());
    assert.ok(await page.getByRole('button', { name: `Mark “${title}” done` }).isDisabled(), 'nothing can be written while offline');
    await [...transport.sockets][0].disconnect();
    await page.context().setOffline(false);
    const rechecked = await nextReads();
    await offline.waitFor({ state: 'hidden' });
    assert.ok(await row.isVisible(), 'the confirmed rows stay while the new socket answers');
    assert.deepEqual(rechecked[mainPath].args, initial[mainPath].args);
    rechecked['planning:getPreferences'].respond({ timezone: 'UTC' });
    answer(rechecked, 'Revised ' + title);
    await page.getByRole('button', { name: 'Revised ' + title, exact: true }).waitFor();

    await [...transport.sockets][0].disconnect();
    const restored = await nextReads();
    restored[deniedPath].fail(deniedPath === 'tasks:list' ? 'FORBIDDEN' : 'WORKSPACE_UNAVAILABLE');
    // An answer that arrives after the denial must not bring the rows back.
    if (mainPath !== deniedPath) restored[mainPath].respond(result(mainPath, restored[mainPath], 'Late private task'));
    await page.getByRole('alert').filter({ hasText: 'This workspace is no longer available.' }).waitFor();
    for (const query of Object.values(restored)) await query.removed();
    assert.doesNotMatch(await page.locator('body').innerText(), /Confirmed .* task|Late private task/);
    assert.equal(await taskTablist(page).count(), 0);
  });
}

test('returning to Tasks waits for a fresh reply before presenting a cached SDK result', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/upcoming', viewport: { width: 1280, height: 800 } });
  const reads = transport.controlOverviewReads();
  await signIn(page);
  (await reads['planning:getPreferences'].next()).respond({ timezone: 'UTC' });
  const first = await reads['agenda:upcomingPage'].next();
  const value = { nextCursor: null, items: [{ kind: 'planned', date: first.args.from, publicId: 'summary', title: 'Original summary' }] };
  first.respond(value);
  const summary = page.getByRole('button', { name: 'Original summary', exact: true });
  await summary.waitFor();
  for (const offline of [true, false]) {
    const resume = [...transport.sockets][0].holdResponses();
    await page.context().setOffline(offline);
    // Pull requests reads none of what Tasks reads, so every Tasks subscription ends and starts again.
    await openRoute(page, 'Pull requests');
    await page.getByRole('heading', { level: 1, name: 'Pull requests', exact: true }).waitFor();
    await openRoute(page, 'Tasks');
    await page.getByRole('heading', { level: 1, name: 'Tasks', exact: true }).waitFor();
    const zone = await reads['planning:getPreferences'].next();
    // Allow the already-scheduled SDK callbacks to deliver their local values.
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
    assert.equal(await summary.count(), 0, 'a local replay has no confirmation for the newly opened page');
    await page.context().setOffline(false);
    resume();
    zone.respond({ timezone: 'UTC' });
    const again = await reads['agenda:upcomingPage'].next();
    assert.deepEqual(again.args, first.args);
    again.respond(value);
    await summary.waitFor();
  }
});

test('a reminder listed in Upcoming opens that reminder, and closing it leaves Reminders at its own address', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/upcoming', viewport: { width: 1280, height: 800 } });
  const dueAt = Date.now() + 2 * 86_400_000;
  const reminder = { publicId: 'bell/1', title: 'Call the depot', revision: 3, priority: 'normal', dueAt, timezone: 'UTC',
    state: 'pending', dormant: false, overdue: false, occurrence: { publicId: 'occurrence-1', reminderPublicId: 'bell/1',
      reminderTitle: 'Call the depot', reminderRevision: 3, dueAt, triggerAt: dueAt, timezone: 'UTC', state: 'pending', deliveryState: 'not_requested' } };
  transport.reminder = args => args.publicId === reminder.publicId ? reminder : null;
  await signIn(page);
  const upcoming = await transport.upcomingRequested.next();
  upcoming.respond([{ kind: 'reminder', publicId: reminder.publicId, title: reminder.title, date: upcoming.args.from, at: dueAt }]);
  await page.getByRole('link', { name: reminder.title, exact: true }).click();
  await page.waitForURL(url => url.hash === '#/reminders/bell%2F1');
  const sheet = page.getByRole('dialog', { name: reminder.title, exact: true });
  await sheet.getByRole('button', { name: 'Edit', exact: true }).waitFor();
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await page.waitForURL('**/#/reminders');
  await page.getByRole('heading', { level: 1, name: 'Reminders', exact: true }).waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
});

test('a remembered Backlog reads only while its phone sheet or desktop panel is open', { timeout: 45_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/board', viewport: { width: 390, height: 844 } });
  await page.evaluate(() => globalThis.localStorage.setItem('klaxon.board.panel', 'backlog'));
  const reads = transport.controlOverviewReads(['tasks:list'])['tasks:list'];
  await signIn(page);
  const button = page.getByRole('button', { name: /Backlog/ });
  await button.waitFor();
  await page.getByRole('region', { name: 'Today' }).waitFor();
  assert.equal(reads.count, 0);
  const respond = async title => {
    const pair = [await reads.next(), await reads.next()];
    assert.deepEqual(pair.map(read => read.args.filter.status).sort(), ['inbox', 'waiting']);
    for (const read of pair) {
      read.respond({ page: read.args.filter.status === 'inbox' ? [task('item', title, 'inbox')] : [], isDone: true, continueCursor: 'end' });
    }
    await page.getByText(title, { exact: true }).waitFor();
    return () => Promise.all(pair.map(read => read.removed()));
  };
  await button.click();
  const closed = await respond('First visit');
  await page.getByRole('dialog', { name: 'Backlog' }).getByRole('button', { name: 'Close' }).click();
  await closed();
  await button.click();
  const dismissed = await respond('Added since closing');
  await page.keyboard.press('Escape');
  await dismissed();
  await page.setViewportSize({ width: 1440, height: 900 });
  const narrowed = await respond('Desktop visit');
  await page.setViewportSize({ width: 390, height: 844 });
  await narrowed();
  await button.waitFor();
  assert.equal(reads.count, 6);
});

test('navigation badges pause when hidden and resume with fresh counts and the same PR list', { timeout: 45_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/board', viewport: { width: 390, height: 844 } });
  const reads = transport.controlOverviewReads(['agenda:navCounts', 'pullRequests:list', 'agentPlans:pending', 'deadlineProposals:pending']);
  const respond = async count => {
    const subscriptions = await Promise.all(Object.values(reads).map(read => read.next()));
    const [nav, prs, plans, deadlines] = subscriptions;
    nav.respond({ inbox: { count, partial: false }, waiting: { count: 0, partial: false } });
    assert.deepEqual(prs.args.paginationOpts, { cursor: null, numItems: 50 });
    prs.respond({ page: Array.from({ length: count }, () => ({ verification: 'verified',
      pullRequest: { state: 'open', followUp: 'checks_failed' } })), isDone: true, continueCursor: 'end' });
    plans.respond([]);
    deadlines.respond([]);
    await page.getByRole('button', { name: new RegExp('Backlog.*' + count + ' in the inbox') }).waitFor();
    await page.getByRole('link', { name: new RegExp('PRs.*' + count + ' need attention') }).waitFor();
    return subscriptions;
  };
  const visibility = state => page.evaluate(value => {
    Object.defineProperty(globalThis.document, 'visibilityState', { configurable: true, value });
    globalThis.document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  await signIn(page);
  const subscribed = await respond(2);
  await visibility('hidden');
  await Promise.all(subscribed.map(read => read.removed()));
  await visibility('visible');
  await respond(3);
  for (const read of Object.values(reads)) assert.equal(read.count, 2);
});

test('the reminder count reads only while the phone More sheet is visible', { timeout: 45_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/board', viewport: { width: 1440, height: 900 } });
  transport.board = ({ from }) => ({ from, columns: [{ localDate: from, partial: false, tasks: [] }] });
  const reads = [];
  transport.dueReminders = args => {
    reads.push(args);
    return Array.from({ length: reads.length }, (_, i) => ({ publicId: 'r' + i }));
  };
  await page.clock.install({ time: new Date('2027-02-24T17:00:10Z') });
  await signIn(page);
  const more = page.getByRole('button', { name: 'More', exact: true });
  const advance = async () => {
    // Supply traffic as the clock advances so the SDK does not treat the fixture as a stalled socket.
    for (let step = 0; step < 6; step++) {
      transport.publishBoard();
      await page.clock.fastForward(10_000);
    }
    await page.evaluate(() => new Promise(resolve => globalThis.requestAnimationFrame(() => resolve())));
  };
  await more.click();
  await advance();
  assert.equal(reads.length, 0, 'desktop More has no reminder count');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.planner-bottom').waitFor();
  await advance();
  assert.equal(reads.length, 0, 'idle phone');
  await more.click();
  const hint = page.getByRole('link', { name: 'Reminders', exact: true });
  await hint.getByText('1 due', { exact: true }).waitFor();
  await advance();
  await hint.getByText('2 due', { exact: true }).waitFor();
  assert.equal(reads[1].asOf - reads[0].asOf, 60_000);
  const visibility = state => page.evaluate(value => {
    Object.defineProperty(globalThis.document, 'visibilityState', { configurable: true, value });
    globalThis.document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  await visibility('hidden');
  await advance();
  assert.equal(reads.length, 2);
  await visibility('visible');
  await hint.getByText('3 due', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await advance();
  assert.equal(reads.length, 3, 'closed sheet');
  await more.click();
  await hint.getByText('4 due', { exact: true }).waitFor();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('banner').waitFor();
  await advance();
  assert.equal(reads.length, 4, 'return to desktop');
  assert.ok(reads.every(read => read.limit === 20));
});

test('the planner opens on the Board by default', { timeout: 120_000 }, async t => {
  const { page } = await openDevelopment(t, { hash: '', viewport: { width: 390, height: 760 } });
  await signIn(page);
  // Phones head the Board with the shown day, as in the approved mockup.
  await page.getByRole('region', { name: 'Board', exact: true }).getByRole('heading', { level: 1, name: 'Today', exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, '#/board');
  await page.getByRole('region', { name: 'Today', exact: true }).waitFor();
  const bar = page.getByRole('navigation', { name: 'Planner', exact: true });
  // The mockup's phone frame: no top bar, and a bottom bar of Today, Calendar, Backlog, PRs and More.
  assert.equal(await bar.getByRole('link', { name: 'Today', exact: true }).getAttribute('aria-current'), 'page');
  assert.deepEqual(await bar.locator('.planner-link-label').allTextContents(), ['Today', 'Calendar', 'Backlog', 'PRs', 'More']);
  assert.equal(await page.getByRole('banner').count(), 0);
  // The next-meeting card opens the day's schedule as a sheet over the Board. (The Board tests cover Backlog.)
  assert.equal(await bar.getByRole('link', { name: 'Calendar', exact: true }).getAttribute('href'), '#/calendar');
  await page.getByRole('button', { name: /Schedule$/ }).click();
  await page.getByRole('dialog', { name: /^Schedule · / }).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal(new URL(page.url()).hash, '#/board');
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'planner-board-phone.png') });
  // Search moved from the top bar into More, and still opens from there.
  await bar.getByRole('button', { name: 'More', exact: true }).click();
  const more = page.getByRole('region', { name: 'More' });
  await more.getByRole('link', { name: 'Tasks', exact: true }).waitFor();
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'planner-more-phone.png') });
  await more.getByRole('button', { name: 'Search and commands' }).click();
  await page.getByRole('dialog', { name: 'Search and commands' }).waitFor();
  await page.keyboard.press('Escape');
  // With More closed, Ctrl+K still reaches search.
  await more.getByRole('button', { name: 'Close', exact: true }).click();
  await page.keyboard.press('Control+K');
  await page.getByRole('dialog', { name: 'Search and commands' }).waitFor();
});

test('on phones the Calendar tab and the pages behind More open their phone layouts', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '', viewport: { width: 390, height: 844 } });
  await signIn(page);
  const bar = page.getByRole('navigation', { name: 'Planner', exact: true });
  const snap = name => process.env.KLAXON_SCREENSHOT_DIR
    ? page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, `planner-${name}-phone.png`) }) : undefined;
  // Calendar is the full calendar: a week strip over the day's hour grid.
  await bar.getByRole('link', { name: 'Calendar', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: 'Calendar', exact: true }).waitFor();
  await page.getByRole('group', { name: 'Days of this week' }).getByRole('button', { pressed: true }).waitFor();
  await page.getByRole('region', { name: 'To schedule' }).waitFor();
  assert.equal(await bar.getByRole('link', { name: 'Calendar', exact: true }).getAttribute('aria-current'), 'page');
  await snap('calendar');
  for (const name of ['Tasks', 'Projects', 'Notes', 'Reminders']) {
    await bar.getByRole('button', { name: 'More', exact: true }).click();
    await page.getByRole('region', { name: 'More' }).getByRole('link', { name, exact: true }).click();
    await page.getByRole('heading', { level: 1, name, exact: true }).waitFor();
    // Each is its own phone page: no desktop page header, and nothing wider than the screen.
    assert.equal(await page.locator('.k-pagehead').count(), 0, name);
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390, name);
    await snap(name.toLowerCase());
  }

  // Dot is a page of its own: today's briefing and whatever waits for a decision.
  await bar.getByRole('button', { name: 'More', exact: true }).click();
  const dotRow = page.getByRole('region', { name: 'More' }).getByRole('link', { name: 'Dot', exact: true });
  assert.equal(await dotRow.locator('.planner-sheet-hint').textContent(), 'No suggestions waiting');
  await dotRow.click();
  await page.getByRole('heading', { level: 1, name: 'Dot', exact: true }).waitFor();
  await page.getByText('Nothing waiting. Dot’s suggestions show up here.').or(page.getByText("Nothing waiting. Dot's suggestions show up here.")).waitFor();
  assert.equal(new URL(page.url()).hash, '#/dot');
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390, 'Dot');
  const pick = page.getByRole('region', { name: 'Next up' }).getByRole('button', { name: /Calibrate the probe/ });
  await pick.click();
  const open = await transport.taskRequested.next();
  assert.equal(open.args.publicId, 'bench/probe');
  open.respond(task('bench/probe', 'Calibrate the probe', 'ready'));
  await page.getByRole('region', { name: 'Task details' }).getByRole('button', { name: 'Close task' }).click();
  await pick.waitFor();
  assert.equal(new URL(page.url()).hash, '#/dot');
  await snap('dot');
  // Its last row opens the matching page of Settings, and Back shows the Settings list.
  await page.getByRole('link', { name: /^What Dot may do on its own/ }).click();
  await page.getByRole('heading', { level: 1, name: 'Dot and agents', exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, '#/settings');
  await page.getByRole('button', { name: 'Back to Settings', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: 'Settings', exact: true }).waitFor();
  assert.equal(await page.getByRole('group', { name: 'Theme' }).getByRole('button', { pressed: true }).count(), 1);
  for (const name of ['Connections', 'Dot and agents', 'Tags', 'Workspaces', 'Backup and restore']) {
    assert.equal(await page.getByRole('button', { name, exact: true }).count(), 1, name);
  }
  assert.equal(await page.getByRole('link', { name: 'Activity', exact: true }).getAttribute('href'), '#/activity');
  // The app's own sign-out control sits at the foot, with the release version.
  assert.match(await page.locator('.settings-version').textContent(), /^Klaxon Planner \d+\.\d+\.\d+$/);
  assert.equal(await page.locator('.settings-foot').getByRole('button', { name: 'Sign out', exact: true }).count(), 1);
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390, 'Settings');
  await snap('settings');
  // The back button closes what is open before it leaves a page: a Settings page, then the More sheet.
  await page.getByRole('button', { name: 'Connections', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: 'Connections', exact: true }).waitFor();
  await page.goBack();
  await page.getByRole('heading', { level: 1, name: 'Settings', exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, '#/settings');
  await bar.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('region', { name: 'More' }).getByRole('heading', { name: 'More' }).waitFor();
  await page.goBack();
  await page.getByRole('region', { name: 'More' }).waitFor({ state: 'hidden' });
  assert.equal(new URL(page.url()).hash, '#/settings');
  // A page opened from the More sheet takes the sheet's place in history: one step back returns to Settings.
  await bar.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('region', { name: 'More' }).getByRole('link', { name: 'Notes', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: 'Notes', exact: true }).waitFor();
  await page.goBack();
  await page.getByRole('heading', { level: 1, name: 'Settings', exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, '#/settings');
  assert.equal(await page.getByRole('region', { name: 'More' }).isVisible(), false);

  // With nothing unsaved, Sign out there signs out at once, back to the sign-in screen.
  await page.locator('.settings-foot').getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
  await snap('signed-out');
});

test('turning a wide phone keeps the phone page while it holds unsaved work', { timeout: 120_000 }, async t => {
  const { page } = await openDevelopment(t, { hash: '#/settings', viewport: { width: 390, height: 844 } });
  await signIn(page);
  // Settings is one of the pages with a layout of its own on phones: a list that opens one page at a time.
  const phoneBack = page.getByRole('button', { name: 'Back to Settings', exact: true });
  // A computer lists the sections beside the open one, and General there holds the shortcut list.
  const desktopOnly = page.getByRole('navigation', { name: 'Settings', exact: true });
  const shortcuts = page.getByRole('region', { name: 'Keyboard shortcuts', exact: true });
  await page.getByRole('heading', { level: 1, name: 'Settings', exact: true }).waitFor();
  await page.getByRole('list', { name: 'Planner', exact: true }).getByRole('button', { name: 'Dot and agents', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: 'Dot and agents', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Edit planning policy', exact: true }).click();
  const application = page.getByRole('combobox', { name: 'Plan application' });
  const other = await application.evaluate(select => [...select.options].find(option => !option.selected).value);
  await application.selectOption(other);
  // Landscape on a wide phone is wider than the phone layout's limit.
  await page.setViewportSize({ width: 900, height: 420 });
  await page.waitForTimeout(300);
  assert.equal(await application.inputValue(), other);
  assert.equal(await phoneBack.count(), 1);
  assert.equal(await desktopOnly.count(), 0);
  assert.equal(await shortcuts.count(), 0);
  // Once the draft is gone the desktop page takes over, on the section that was open.
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await desktopOnly.waitFor();
  assert.equal(await phoneBack.count(), 0);
  assert.equal(await desktopOnly.getByRole('button', { name: 'Dot and agents', exact: true }).getAttribute('aria-current'), 'page');
  await desktopOnly.getByRole('button', { name: 'General', exact: true }).click();
  await shortcuts.waitFor();
  // Without unsaved work the swap is immediate, both ways.
  await page.setViewportSize({ width: 390, height: 844 });
  await desktopOnly.waitFor({ state: 'detached' });
  await page.setViewportSize({ width: 900, height: 420 });
  await desktopOnly.waitFor();

  // Projects is one page at every width, so there is nothing to swap: what is typed stays through the turn.
  await page.evaluate(() => { globalThis.location.hash = '#/projects'; });
  await page.getByRole('heading', { level: 1, name: 'Projects', exact: true }).waitFor();
  await page.getByRole('button', { name: 'New project', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'New project' });
  await sheet.getByRole('textbox', { name: 'Name', exact: true }).fill('Garden shed');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  assert.equal(await sheet.getByRole('textbox', { name: 'Name', exact: true }).inputValue(), 'Garden shed');
  assert.equal(await page.getByRole('group', { name: 'Area', exact: true }).first().isVisible(), true);
});

test('task detail retries the original revision and operation after forced reauthentication', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/tasks/recover-detail' });
  const original = task('recover-detail', 'Original detail', 'inbox', 7);
  const detail = page.getByRole('region', { name: 'Task details' });
  await signIn(page);
  (await transport.taskRequested.next()).respond(original);
  await detail.getByLabel('Title', { exact: true }).fill('Private detail draft');
  // The edit saves by itself after a short pause.
  const initial = await transport.writes.next();
  assert.equal(initial.args.command.expectedRevision, 7);
  transport.expire();
  await page.getByText(/session expired/i).waitFor();
  assert.equal(await detail.count(), 0);
  async function checkOtherScope(username, workspaceId) {
    await signIn(page, 'inert-password', username);
    const requested = await transport.taskRequested.next();
    assert.equal(requested.args.workspaceId, workspaceId);
    requested.respond({ ...original, title: 'Different workspace detail' });
    assert.equal(await detail.getByLabel('Title', { exact: true }).inputValue(), 'Different workspace detail');
    assert.equal(await detail.getByRole('button', { name: 'Retry change' }).count(), 0);
    await signOut(page);
  }
  await checkOtherScope('test-other', 'other-personal-workspace');
  transport.changeOwnerWorkspace();
  await checkOtherScope('test-owner', 'replacement-workspace');
  transport.restoreOwnerWorkspace();
  await signIn(page);
  (await transport.taskRequested.next()).respond({ ...original, revision: 8 });
  assert.equal(await detail.getByLabel('Title', { exact: true }).inputValue(), 'Private detail draft');
  await detail.getByRole('button', { name: 'Retry change' }).click();
  assert.deepEqual((await transport.writes.next()).args, initial.args);
});

for (const view of [
  { route: 'calendar', edit: 'Scheduling preferences', field: 'Buffer (minutes)', value: '27',
    save: 'Save preferences', retry: 'Retry change', mutation: 'planning:updatePreferences' },
  { route: 'projects', edit: 'New project', field: 'Name', value: 'Recovered project',
    save: 'Create', retry: 'Try again', mutation: 'tasks:apply' },
]) {
  test(`${view.route} retries the original request after forced reauthentication`, { timeout: 120_000 }, async t => {
    const { page, transport } = await openDevelopment(t, { hash: `#/${view.route}` });
    transport.calendarTray = view.route === 'calendar';
    const field = page.getByLabel(view.field, { exact: true });
    await signIn(page);
    // The page's own area filter, not the same choice inside the New project dialog.
    const personalArea = page.getByRole('tablist', { name: 'Areas' }).getByRole('tab', { name: 'Personal', exact: true });
    if (view.route === 'projects') await personalArea.click();
    await page.getByRole('button', { name: view.edit, exact: true }).click();
    await field.fill(view.value);
    await page.getByRole('button', { name: view.save, exact: true }).click();
    const initial = await transport.writes.next();
    assert.equal(initial.name, view.mutation);
    if (view.route === 'calendar') assert.equal(initial.args.expectedRevision, 0);
    if (view.route === 'projects') assert.equal(initial.args.command.area, 'Personal');
    transport.expire();
    await page.getByText(/session expired/i).waitFor();
    assert.equal(await field.count(), 0);
    await signIn(page);
    assert.equal(await field.inputValue(), view.value);
    if (view.route === 'projects') assert.equal(await personalArea.getAttribute('aria-selected'), 'true');
    await page.getByRole('button', { name: view.retry, exact: true }).click();
    const retry = await transport.writes.next();
    assert.equal(retry.name, view.mutation);
    assert.deepEqual(retry.args, initial.args);
  });
}

// TODO(product bug): reminders/RemindersPhone.svelte drops a new reminder when the session expires while its save is
// unconfirmed. The desktop page it replaced (ReminderPanel) kept the draft and the request through recoverDraft and
// offered to retry it; the new page keeps neither, so after signing in again nothing says whether the reminder exists.
// This runs as a todo until the page recovers the draft; the Retry control's name is the one its sheet already uses.
test('reminders retries the original request after forced reauthentication', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/reminders' });
  await signIn(page);
  await page.getByRole('textbox', { name: 'Remind me to' }).fill('Recovered reminder');
  await page.getByRole('button', { name: 'More options', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'New reminder' });
  const field = sheet.getByLabel('Title', { exact: true });
  await sheet.getByLabel('Due date and time').fill('2099-03-08T10:30');
  await sheet.getByRole('button', { name: 'Save reminder', exact: true }).click();
  const initial = await transport.writes.next();
  assert.equal(initial.name, 'reminders:create');
  assert.equal(initial.args.reminder.title, 'Recovered reminder');
  transport.expire();
  await page.getByText(/session expired/i).waitFor();
  assert.equal(await field.count(), 0);
  await signIn(page);
  assert.equal(await field.inputValue(), 'Recovered reminder');
  await sheet.getByRole('button', { name: 'Retry', exact: true }).click();
  const retry = await transport.writes.next();
  assert.equal(retry.name, 'reminders:create');
  assert.deepEqual(retry.args, initial.args);
});

test('a quick reminder sent as the session ends is offered again after signing in', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/reminders' });
  await signIn(page);
  await page.getByRole('textbox', { name: 'Remind me to' }).fill('Call the dentist');
  await page.getByRole('button', { name: 'Tomorrow', exact: true }).click();
  const initial = await transport.writes.next();
  assert.equal(initial.name, 'reminders:create');
  transport.expire();
  await page.getByText(/session expired/i).waitFor();
  await signIn(page);
  await page.getByText('Your session ended before this change was confirmed. Retry to send it again.').first().waitFor();
  assert.equal(await page.getByRole('textbox', { name: 'Remind me to' }).inputValue(), 'Call the dentist');
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  const retry = await transport.writes.next();
  assert.deepEqual(retry.args, initial.args);
});

test('touch users can reach More, open a task from Today, complete it, and return to the planner', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, {
    hash: '#/capture', touch: true, viewport: { width: 320, height: 760 },
  });
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.clientWidth), 320);
  const item = { ...task('touch-today', 'Review the daily checklist'), priority: 'normal', rank: 0 };
  transport.board = args => ({ from: args.from, columns: Array.from({ length: args.days }, (_, offset) => {
    const localDate = new Date(Date.parse(args.from + 'T00:00:00Z') + offset * 86_400_000).toISOString().slice(0, 10);
    return { localDate, partial: false, tasks: offset === 0 ? [{ ...item, plannedDate: localDate }] : [] };
  }) });
  async function checkAction(action) {
    await action.waitFor();
    await action.scrollIntoViewIfNeeded();
    const bounds = await action.boundingBox();
    const width = await page.evaluate(() => globalThis.document.documentElement.clientWidth);
    assert.ok(bounds && bounds.width > 0 && bounds.x >= -1 && bounds.x + bounds.width <= width + 1,
      `Action exceeds the ${width}px viewport: ${JSON.stringify(bounds)}`);
    assert.ok(await action.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      return element.contains(globalThis.document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
    }), 'Action center should be reachable');
    assert.ok(await page.evaluate(() => {
      const rootElement = globalThis.document.documentElement;
      return rootElement.scrollWidth <= rootElement.clientWidth;
    }));
  }

  await page.getByLabel('Username').fill('test-owner');
  await page.getByLabel('Password').fill('inert-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).tap();

  const more = page.getByRole('button', { name: 'More', exact: true });
  await checkAction(more);
  await more.tap();
  const tasksLink = page.getByRole('link', { name: 'Tasks', exact: true });
  await checkAction(tasksLink);
  await tasksLink.focus();
  await page.keyboard.press('Escape');
  assert.ok(await more.evaluate(element => element === globalThis.document.activeElement));
  // Today in the bottom bar is the Board; its cards open tasks.
  const todayTab = page.getByRole('navigation', { name: 'Planner', exact: true }).getByRole('link', { name: 'Today', exact: true });
  await checkAction(todayTab);
  await todayTab.tap();
  await page.waitForURL('**/#/board');

  const opener = page.getByRole('button', { name: item.title, exact: true });
  const detail = page.getByRole('region', { name: 'Task details' });
  const complete = detail.getByRole('button', { name: 'Complete task', exact: true });
  const close = detail.getByRole('button', { name: 'Close task', exact: true });
  await checkAction(opener);
  await opener.tap();
  const request = await transport.taskRequested.next();
  assert.equal(request.args.publicId, item.publicId);
  request.respond(item);
  await checkAction(complete);
  await checkAction(close);
  await page.setViewportSize({ width: 1280, height: 800 });
  await checkAction(complete);
  await checkAction(close);
  await page.setViewportSize({ width: 320, height: 760 });

  await close.press('Enter');
  await page.waitForURL('**/#/board');
  await opener.and(page.locator(':focus')).waitFor();
  await opener.tap();
  const reopened = await transport.taskRequested.next();
  reopened.respond(item);
  await complete.tap();

  const write = await transport.writes.next();
  assert.equal(write.name, 'tasks:apply');
  assert.equal(write.args.command.kind, 'task.update');
  assert.equal(write.args.command.publicId, item.publicId);
  assert.equal(write.args.command.expectedRevision, item.revision);
  assert.deepEqual(write.args.command.patch, { status: 'done' });
  const completed = { ...item, status: 'done', revision: item.revision + 1 };
  write.succeed([completed]);
  reopened.respond(completed);
  await detail.getByText('Task completed.', { exact: true }).waitFor();
  await detail.getByRole('button', { name: 'Reopen task', exact: true }).waitFor();
  await close.tap();
  await page.waitForURL('**/#/board');
  await opener.waitFor();
});

test('a suspended rehearsal guards document unload until its owner recovers the original attempt', { timeout: 90_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
  await signIn(page);
  const button = name => page.getByRole('button', { name, exact: true });
  await openSettings(page, 'backup');
  const unloadGuarded = () => page.evaluate(() =>
    !globalThis.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  const { legacyImportFixture } = await import('../../backend/test/legacyImportFixture.ts');
  await page.getByLabel('Legacy export files').setInputFiles(Object.entries(legacyImportFixture).map(([key, text]) => ({
    name: key + '.json', mimeType: 'application/json', buffer: Buffer.from(text),
  })));
  await button('Review rehearsal').click();
  await button('Create rehearsal').click();
  const first = await transport.rehearsalWrites.next();
  first.fail();
  await button('Retry rehearsal').waitFor();
  transport.expire();
  await page.getByText(/session expired/i).waitFor();
  assert.ok(await unloadGuarded(), 'closing or reloading at the sign-in screen would discard the suspended retry');

  await signIn(page, 'inert-password', 'test-other');
  await openSettings(page, 'backup');
  await page.getByLabel('Legacy export files').waitFor();
  assert.equal(await button('Retry rehearsal').count(), 0);
  await openRoute(page, 'Inbox');
  await page.waitForURL('**/#/inbox');
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await openSettings(page, 'workspaces');
  await button('Browse workspaces').click();
  const prior = page.url();
  const [dialogType] = await Promise.all([
    page.waitForEvent('dialog').then(async dialog => {
      await dialog.dismiss();
      return dialog.type();
    }),
    page.getByRole('link', { name: /Prior copy/ }).click({ noWaitAfter: true }),
  ]);
  assert.equal(dialogType, 'beforeunload');
  assert.equal(page.url(), prior);
  await button('Sign out').click();
  await signIn(page);
  await openSettings(page, 'backup');
  await button('Retry rehearsal').click();
  const retry = await transport.rehearsalWrites.next();
  assert.match(first.args.operationId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(retry.args, first.args);
  retry.succeed();
  await page.getByRole('link', { name: 'Open the imported copy' }).waitFor();
  assert.equal(await unloadGuarded(), false);
});

test('the desktop top bar holds search, New task and Settings; signing out and the shortcut list are in Settings', { timeout: 60_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { viewport: { width: 1440, height: 900 } });
  await signIn(page);
  await transport.queryAdded.next();
  transport.publish([]);
  const controls = page.locator('.planner-header-controls');
  await controls.getByRole('button', { name: 'New task', exact: true }).waitFor();
  // Everything in the right of the bar that shows: three controls, in this order. While all is in sync there is no
  // status beside them, no workspace initial and no account button.
  const shown = await controls.locator('*').evaluateAll(all => all.filter(element => element.checkVisibility({ visibilityProperty: true })
    && (element.matches('a, button, output, [role="button"]') || element.matches('.workspace-avatar')))
    .map(element => element.getAttribute('aria-label') ?? element.textContent.trim()));
  assert.deepEqual(shown, ['Search and commands', 'New task', 'Settings']);
  assert.equal(await page.getByRole('button', { name: 'Sign out', exact: true }).count(), 0);
  assert.equal(await page.locator('.planner-header .workspace-avatar').count(), 0);

  const snap = name => process.env.KLAXON_SCREENSHOT_DIR
    ? page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, `planner-${name}-desktop.png`) }) : undefined;
  await snap('top-bar');
  await controls.getByRole('link', { name: 'Settings', exact: true }).click();
  // Settings opens on General, which holds the shortcut list: one line for each shortcut.
  await page.getByRole('heading', { level: 1, name: 'General', exact: true }).waitFor();
  assert.equal(await page.getByRole('navigation', { name: 'Settings', exact: true }).getByRole('button', { name: 'General', exact: true })
    .getAttribute('aria-current'), 'page');
  const shortcuts = page.getByRole('region', { name: 'Keyboard shortcuts', exact: true });
  for (const name of ['Search and commands', 'Complete the open task, or save a capture', 'Undo completing a task']) {
    assert.equal(await shortcuts.getByText(name, { exact: true }).count(), 1, name);
  }
  // The Windows hotkey is listed only in the Windows app.
  assert.equal(await shortcuts.getByText('Quick capture from any app', { exact: true }).count(), 0);
  await snap('settings-shortcuts');
  // Sign out and the version sit at the foot of the section list.
  const account = page.locator('.settings-side .settings-foot');
  assert.match(await account.innerText(), /Klaxon \d+\.\d+\.\d+/);
  await account.scrollIntoViewIfNeeded();
  await snap('settings-account');
  await account.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  assert.equal(transport.signOuts, 1);
});

test('Settings Appearance chooses Dark, Light or the system theme and the whole planner follows it', async t => {
  const { page } = await openDevelopment(t, { hash: '#/settings' });
  await signIn(page);
  // General is the section Settings opens on; Theme is three buttons, one of them pressed.
  const theme = page.getByRole('group', { name: 'Theme', exact: true });
  const choose = name => theme.getByRole('button', { name, exact: true }).click();
  const chosen = () => theme.getByRole('button', { pressed: true }).allTextContents();
  const scheme = () => page.getByRole('main').evaluate(element => globalThis.getComputedStyle(element).colorScheme);
  await theme.waitFor();
  assert.deepEqual(await theme.getByRole('button').allTextContents(), ['Dark', 'Light', 'System']);
  assert.deepEqual(await chosen(), ['Dark']);
  await choose('Light');
  assert.deepEqual(await chosen(), ['Light']);
  assert.equal(await scheme(), 'light');
  // The top bar has no theme button: Settings is the one place that changes it.
  assert.equal(await page.getByRole('button', { name: /^Switch to (light|dark) theme$/ }).count(), 0);
  await choose('Dark');
  assert.equal(await scheme(), 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await choose('System');
  assert.equal(await scheme(), 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  assert.equal(await scheme(), 'dark');
  await page.reload();
  await signIn(page).catch(() => {});
  await theme.waitFor();
  assert.deepEqual(await chosen(), ['System']);
});

test('a workspace without saved planning preferences adopts this device timezone once', async t => {
  // The Board, where the planner opens, is the page that adopts the zone.
  const { page, transport } = await openDevelopment(t, { hash: '#/board', timezoneId: 'America/Chicago' });
  const reads = transport.controlOverviewReads();
  await signIn(page);
  const defaults = { publicId: null, revision: 0, timezone: 'UTC', workHours: [], breaks: [], bufferMinutes: 0,
    discretionaryMinutes: 0, lockManuallyMovedBlocks: true };
  (await reads['planning:getPreferences'].next()).respond(defaults);
  const write = await transport.writes.next();
  assert.equal(write.name, 'planning:updatePreferences');
  assert.equal(write.args.expectedRevision, 0);
  assert.deepEqual(write.args.preferences, { timezone: 'America/Chicago', workHours: [], breaks: [], bufferMinutes: 0,
    discretionaryMinutes: 0, lockManuallyMovedBlocks: true });
  // A saved choice is never overwritten, even when it differs from this device.
  const second = await openDevelopment(t, { hash: '#/board', timezoneId: 'America/Chicago' });
  const secondReads = second.transport.controlOverviewReads();
  await signIn(second.page);
  (await secondReads['planning:getPreferences'].next()).respond({ ...defaults, publicId: 'saved', revision: 3, timezone: 'Europe/Berlin' });
  // The Board reads the day's schedule once it has the saved zone.
  assert.equal((await secondReads['calendar:list'].next()).args.timezone, 'Europe/Berlin');
  const extra = await Promise.race([second.transport.writes.next().then(() => 'write'),
    new Promise(resolve => setTimeout(() => resolve('none'), 800))]);
  assert.equal(extra, 'none');
});

for (const phone of [false, true]) {
  test('Quick edit completes a Backlog task on Today without planning it on ' + (phone ? 'phone' : 'desktop'), { timeout: 60_000 }, async t => {
    const { page, transport } = await openDevelopment(t, { hash: '#/board', touch: phone,
      viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      timezoneId: 'America/Chicago', now: '2027-02-25T05:30:00Z' });
    const item = task('backlog', 'File the receipt', 'inbox');
    const done = { ...item, status: 'done', revision: item.revision + 1 };
    let completed = false;
    transport.answer = (path, args) => {
      if (path === 'planning:getPreferences') return { timezone: 'America/Chicago', revision: 1 };
      if (path === 'tasks:list' && args.filter.status === 'waiting') return { page: [], isDone: true, continueCursor: 'end' };
    };
    transport.board = ({ from }) => ({ from, columns: [{ localDate: from, partial: false,
      tasks: completed && from === '2027-02-24' ? [done] : [] }] });
    await signIn(page);
    await page.getByRole(phone ? 'button' : 'tab', { name: /Backlog/ }).click();
    assert.deepEqual((await transport.queryAdded.next()).args.filter, { kind: 'backlog', status: 'inbox' });
    transport.publish([item]);
    const row = page.locator(phone ? '.board-backlog-title' : '.board-panel-title', { hasText: item.title });
    if (phone) {
      const cdp = await page.context().newCDPSession(page);
      const box = await row.boundingBox();
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + 10, y: box.y + 10, id: 1 }] });
      await page.getByRole('dialog', { name: 'Quick edit' }).waitFor();
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await cdp.detach();
    } else await row.click({ button: 'right' });
    const read = await transport.taskRequested.next();
    read.respond(item);
    const dialog = page.getByRole('dialog', { name: 'Quick edit' });
    await dialog.getByRole('button', { name: 'Done', exact: true }).click();
    const write = await transport.writes.next();
    assert.deepEqual(write.args.command, { kind: 'task.update', publicId: item.publicId,
      expectedRevision: item.revision, patch: { status: 'done' } });
    completed = true;
    read.respond(done);
    write.succeed([], { revision: done.revision });
    transport.publishBoard();
    await row.waitFor({ state: 'detached' });
    await dialog.getByRole('button', { name: 'Undo' }).waitFor();
    await dialog.getByRole('button', { name: 'Close quick edit' }).click();
    if (phone) {
      await page.getByRole('dialog', { name: 'Backlog' }).getByRole('button', { name: 'Close' }).click();
      await page.getByRole('img', { name: '1 of 1 done' }).waitFor();
    }
    const today = page.getByRole('region', { name: 'Today' });
    await today.locator('.board-card-done', { hasText: item.title }).waitFor();
    assert.match(await today.locator('.board-day').textContent(), /1 of 1 done/);
    assert.equal(transport.writes.count, 1);
  });
}

test('Quick edit updates only the deadline or status, keeps time, and undoes the latest change', { timeout: 60_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/board', viewport: { width: 1440, height: 900 },
    timezoneId: 'America/Chicago', now: '2026-12-14T19:00:00Z' });
  transport.answer = path => path === 'planning:getPreferences' ? { timezone: 'America/Chicago', revision: 1 } : undefined;
  let item = { ...task('release', 'Review release notes', 'ready'), plannedDate: '2026-12-14',
    deadline: { kind: 'instant', at: Date.parse('2026-12-15T22:00:00Z'), timezone: 'America/Chicago' } };
  transport.board = args => ({ from: args.from, columns: [{ localDate: args.from, partial: false, tasks: [item] }] });
  await signIn(page);
  const title = page.getByRole('button', { name: item.title, exact: true }).first();
  await title.waitFor();
  assert.equal(transport.taskRequested.count, 0);
  await title.click({ button: 'right' });
  const dialog = page.getByRole('dialog', { name: 'Quick edit' });
  const read = await transport.taskRequested.next();
  assert.equal(read.args.publicId, item.publicId);
  read.respond(item);
  const button = name => dialog.getByRole('button', { name });
  await button(/^Tomorrow/).waitFor();
  assert.equal(await button(/^Tomorrow/).getAttribute('aria-pressed'), 'true');
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'quick-desktop.png') });

  async function write(patch) {
    const sent = await transport.writes.next();
    assert.deepEqual(sent.args.command, { kind: 'task.update', publicId: item.publicId, expectedRevision: item.revision, patch });
    item = { ...item, ...patch, revision: item.revision + 1 };
    if (!item.deadline) delete item.deadline;
    read.respond(item);
    sent.succeed([], { revision: item.revision, activityEventId: 'edit-' + item.revision });
    await button('Undo').waitFor();
  }

  await button(/^Next Mon/).click();
  await write({ deadline: { ...item.deadline, at: Date.parse('2026-12-21T22:00:00Z') } });
  await button('In progress').click();
  await write({ status: 'in_progress' });
  await button('Undo').click();
  const undo = await transport.undoWrites.next();
  assert.equal(undo.args.eventId, 'edit-6');
  assert.equal(undo.args.expectedRevision, 6);
  item = { ...item, status: 'ready', revision: 7 };
  read.respond(item);
  undo.succeed();
  await dialog.getByText('Change undone').waitFor();
  await button('Clear date').click();
  await write({ deadline: null });
  await button('Pick date & time').click();
  await button('Next month').click();
  await button('January 4, 2027').click();
  await button('Add time').click();
  await dialog.getByLabel('Due time').fill('11:30');
  await button('Set date').click();
  await write({ deadline: { kind: 'instant', at: Date.parse('2027-01-04T17:30:00Z'), timezone: 'America/Chicago' } });
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.equal(new URL(page.url()).hash, '#/board');
});

test('Quick edit guards a changed task and pauses offline without losing the selected task', { timeout: 60_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { timezoneId: 'UTC', now: '2026-12-31T22:00:00Z' });
  await signIn(page);
  await transport.queryAdded.next();
  const item = task('new-year', 'Schedule follow-up');
  transport.publish([item]);
  await page.getByRole('link', { name: item.title }).press('Shift+F10');
  const read = await transport.taskRequested.next();
  read.respond(item);
  const dialog = page.getByRole('dialog', { name: 'Quick edit' });
  await dialog.getByText('Pick date & time').click();
  read.respond({ ...item, title: 'New title', revision: 5 });
  await dialog.getByText('New title').waitFor();
  await dialog.getByText('Set date').click();
  await dialog.getByRole('alert').filter({ hasText: 'changed' }).waitFor();
  assert.equal(transport.writes.count, 0);
  await page.context().setOffline(true);
  await dialog.getByText('Reconnect to edit this task.').waitFor();
  const tomorrow = dialog.getByRole('button', { name: /^Tomorrow/ });
  assert.ok(await tomorrow.isDisabled());
  await page.context().setOffline(false);
  await tomorrow.click();
  const write = await transport.writes.next();
  assert.deepEqual(write.args.command, { kind: 'task.update', publicId: item.publicId, expectedRevision: 5,
    patch: { deadline: { kind: 'date', date: '2027-01-01' } } });
  write.fail({ code: 'REVISION_CONFLICT', currentRevision: 6 });
  await dialog.getByRole('alert').filter({ hasText: 'another device' }).waitFor();
  await page.mouse.click(2, 2);
  await dialog.waitFor({ state: 'detached' });
});

test('Quick edit on a phone opens by hold or menu, ignores swipes and handles repeating tasks', { timeout: 60_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/board', touch: true, viewport: { width: 390, height: 844 } });
  const item = { ...task('repeat', 'Write weekly update', 'ready'), repeat: 'weekly', plannedDate: '2026-12-14' };
  transport.board = args => ({ from: args.from, columns: [{ localDate: args.from, partial: false, tasks: [item] }] });
  await signIn(page);
  const title = page.getByRole('button', { name: item.title, exact: true });
  const dialog = page.getByRole('dialog', { name: 'Quick edit' });
  const finger = (type, x) => title.dispatchEvent(type, { pointerType: 'touch', pointerId: 2, isPrimary: true, clientX: x, clientY: 250 });
  await finger('pointerdown', 100);
  await finger('pointermove', 80);
  await page.waitForTimeout(550);
  await finger('pointerup', 80);
  assert.equal(await dialog.count(), 0);
  const cdp = await page.context().newCDPSession(page);
  const box = await title.boundingBox();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + 10, y: box.y + 10, id: 1 }] });
  const read = await transport.taskRequested.next();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
  read.respond(item);
  await dialog.getByRole('button', { name: 'Done', exact: true }).waitFor();
  const bounds = await dialog.boundingBox();
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'quick-phone.png') });
  assert.ok(bounds.x >= 0 && bounds.width <= 390 && bounds.y + bounds.height <= 845);
  await dialog.getByRole('button', { name: 'Done', exact: true }).tap();
  const sent = await transport.writes.next();
  assert.deepEqual(sent.args.command.patch, { status: 'done' });
  read.respond({ ...item, status: 'done', revision: 5, repeatSuccessorPublicId: 'next' });
  sent.succeed([], { revision: 5 });
  await dialog.getByText(/Next occurrence added/).waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'Undo' }).count(), 0);
  await page.goBack();
  await dialog.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Quick edit for ' + item.title }).tap();
  await dialog.waitFor();
  await dialog.getByRole('button', { name: 'Close quick edit' }).tap();
  await dialog.waitFor({ state: 'detached' });
});

test('Workstream in Quick edit and details regroups a project without changing its lane, status or dates', { timeout: 45_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/projects', viewport: { width: 1340, height: 900 },
    now: '2027-03-01T18:00:00Z', theme: 'dark' });
  const answer = dartSchedule();
  const reads = transport.controlOverviewReads();
  const choices = ['Mechanical', 'Firmware', 'Customer'];
  transport.answer = (path, args) => {
    if (path === 'tasks:list' || path === 'tasks:get') return;
    const value = answer(path, args);
    if (path === 'projects:list') value.page[0].workstreams = choices;
    return value;
  };
  await signIn(page);
  const projectRead = await reads['tasks:list'].next();
  const tags = ['milestone', 'depends-on:housing'];
  let item = { ...task('chassis', 'Chassis design', 'in_progress'), projectId: 'project-dart', laneId: 'toolhub',
    plannedDate: '2027-03-02', deadline: { kind: 'date', date: '2027-03-19' }, tags: ['workstream:mechanical', ...tags] };
  const publish = () => projectRead.respond({ page: [item], isDone: true, continueCursor: 'end' });
  publish();
  await page.locator('[data-project="project-dart"]').click();
  const grouping = page.getByRole('combobox', { name: 'Group by' });
  await grouping.selectOption('workstream');
  const list = name => page.getByRole('list', { name, exact: true });
  await list('Mechanical').getByText(item.title).click({ button: 'right' });
  const quick = page.getByRole('dialog', { name: 'Quick edit' });
  const select = container => container.getByRole('combobox', { name: 'Workstream', exact: true });
  const read = await transport.taskRequested.next();
  assert.equal(read.args.includeProjectWorkstreams, true);
  read.respond({ ...item, projectWorkstreams: choices });
  assert.equal(await select(quick).inputValue(), 'Mechanical');
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'workstream-quick.png') });
  await select(quick).selectOption('Firmware');
  const assign = await transport.writes.next();
  assert.deepEqual(assign.args.command.patch, { workstream: 'Firmware', tags });
  item = { ...item, tags, workstream: 'Firmware', revision: item.revision + 1 };
  read.respond({ ...item, projectWorkstreams: choices });
  publish();
  assign.succeed([], { revision: item.revision, activityEventId: 'assign' });
  await quick.getByText('Workstream saved').waitFor();
  await quick.getByRole('button', { name: 'Close quick edit' }).click();
  const choose = name => page.getByRole('group', { name: 'Layout' }).getByRole('button', { name }).click();
  await choose('Board');
  assert.deepEqual(await page.locator('.kp-group').allTextContents(), ['Mechanical, 0', 'Firmware, 1', 'Customer, 0']);
  await list('Firmware').getByText('In progress').waitFor();
  await choose('Timeline');
  await page.locator('.stream h3', { hasText: 'Firmware' }).waitFor();
  await page.locator('.row', { hasText: item.title }).click();
  const detailRead = await transport.taskRequested.next();
  assert.equal(detailRead.args.includeProjectWorkstreams, true);
  detailRead.respond({ ...item, projectWorkstreams: choices });
  const detail = page.getByRole('region', { name: 'Task details' });
  await detail.locator('summary', { hasText: 'More options' }).click();
  assert.equal(await select(detail).inputValue(), 'Firmware');
  await select(detail).selectOption('');
  const clear = await transport.writes.next();
  assert.deepEqual(clear.args.command.patch, { workstream: null });
  delete item.workstream;
  item.revision++;
  detailRead.respond({ ...item, projectWorkstreams: choices });
  publish();
  clear.succeed([], { revision: item.revision });
  await detail.getByRole('button', { name: 'Close task' }).click();
  await page.locator('.stream h3', { hasText: 'ToolHub' }).waitFor();
  await choose('List');
  await list('Unassigned').getByText(item.title).waitFor();
  await grouping.selectOption('lanes');
  assert.equal(await page.locator('[data-move-task="chassis"]').inputValue(), 'toolhub');
  assert.equal(transport.writes.count, 2);
});

for (const board of [true, false]) {
  test('Workstream stays out of Quick edit and task details on ' + (board ? 'Day Board' : 'Inbox'), async t => {
    const { page, transport } = await openDevelopment(t, { hash: board ? '#/board' : '#/inbox', viewport: { width: 1280, height: 880 } });
    const item = { ...task('housing', 'Review design', board ? 'ready' : 'inbox'), projectId: 'p',
      workstream: 'Mechanical', projectWorkstreams: ['Mechanical', 'Firmware'] };
    if (board) transport.board = args => ({ from: args.from, columns: [{ localDate: args.from, partial: false, tasks: [item] }] });
    await signIn(page);
    if (!board) {
      await transport.queryAdded.next();
      transport.publish([item]);
    }
    const title = page.getByRole(board ? 'button' : 'link', { name: item.title, exact: true }).first();
    await title.click({ button: 'right' });
    const read = await transport.taskRequested.next();
    assert.equal(read.args.includeProjectWorkstreams, undefined);
    read.respond(item);
    const quick = page.getByRole('dialog', { name: 'Quick edit' });
    await quick.getByText('Pick date & time').waitFor();
    assert.equal(await quick.getByLabel('Workstream').count(), 0);
    await quick.getByRole('button', { name: 'Close quick edit' }).click();
    await title.click();
    const detailRead = await transport.taskRequested.next();
    assert.equal(detailRead.args.includeProjectWorkstreams, undefined);
    detailRead.respond(item);
    const detail = page.getByRole('region', { name: 'Task details' });
    await detail.locator('summary', { hasText: 'More options' }).click();
    await detail.getByLabel('Project', { exact: true }).waitFor();
    assert.equal(await detail.getByLabel('Workstream').count(), 0);
    assert.equal(await detail.getByRole('region', { name: 'Timeline' }).count(), 0);
    assert.equal(transport.writes.count, 0);
  });
}

for (const width of [1360, 390]) {
  test('Project Timeline editor separates tags, follows the deadline and picks predecessors by name at ' + width, async t => {
    const { page, transport } = await openDevelopment(t, { hash: '#/projects', viewport: { width, height: 900 },
      theme: width === 390 ? 'light' : 'dark', now: '2027-03-14T18:00:00Z' });
    const answer = dartSchedule();
    const legacy = ['workstream:Customer', 'start:2027-03-22', 'end:2027-03-24', 'depends-on:housing'];
    const item = { ...answer('tasks:get', { publicId: 'qualification' }), tags: ['DART', ...legacy],
      deadline: { kind: 'date', date: '2027-03-25' }, plannedDate: '2027-03-21' };
    transport.tags = ['DART', 'Code', 'Milestones', ...legacy, 'milestone', 'end:due'].map((name, rank) =>
      ({ name, rank, color: 'teal', publicId: String(rank), revision: 1 }));
    transport.answer = (path, args) => path === 'tasks:get' ? undefined : answer(path, args);
    await signIn(page);
    await page.locator('[data-project="project-dart"]').click();
    await page.getByRole('button', { name: 'Timeline', exact: true }).click();
    const view = page.getByRole('region', { name: 'Project timeline' });
    await view.locator(width < 600 ? '.compact button' : '.row').filter({ has: page.getByText(item.title, { exact: true }) }).first().click();
    const read = await transport.taskRequested.next();
    read.respond(item);
    const detail = page.getByRole('region', { name: 'Task details' });
    const editor = detail.getByRole('region', { name: 'Timeline' });
    const button = name => editor.getByRole('button', { name, exact: true });
    await button('Remove dependency Housing build').waitFor();
    assert.equal(await editor.getByLabel('Timeline start').inputValue(), '2027-03-22');
    assert.equal(await editor.getByLabel('Timeline end').inputValue(), '2027-03-24');
    await detail.getByRole('button', { name: 'Tags: DART' }).click();
    const tags = detail.getByRole('group', { name: 'Tags', exact: true });
    assert.deepEqual(await tags.locator('.task-detail-tag-option').allTextContents(), ['DART', 'Code', 'Milestones']);
    assert.equal(transport.writes.count, 0);
    await tags.getByRole('button', { name: 'Code' }).click();
    const save = async patch => {
      const write = await transport.writes.next();
      assert.deepEqual(write.args.command.patch, patch);
      Object.assign(item, patch, { revision: item.revision + 1 });
      if ('timeline' in patch) item.tags = ['DART', 'Code', 'workstream:Customer'];
      write.succeed([], { revision: item.revision });
      read.respond(item);
    };
    await save({ tags: ['DART', 'Code', ...legacy] });
    await detail.getByRole('button', { name: 'Tags: DART, Code' }).click();
    await button('Use due date as end').click();
    const timeline = { start: '2027-03-22', end: 'due', milestone: false, dependsOn: ['housing'] };
    await save({ timeline });
    await editor.getByText('Due Mar 25').waitFor();
    await button('Add task').click();
    assert.equal(await button(item.title).count(), 0);
    assert.equal(await button('Housing build').count(), 0);
    await editor.getByLabel('Find a dependency').fill('firmware');
    await button('Firmware validation').click();
    await save({ timeline: { ...timeline, dependsOn: ['housing', 'validation'] } });
    await button('Milestone').click();
    await save({ timeline: { ...timeline, milestone: true, dependsOn: ['housing', 'validation'] } });
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), width);
    assert.doesNotMatch(await detail.innerText(), /depends-on:|workstream:|start:2027|end:due/);
    if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'editor-' + width + '.png') });
    await button('Remove dependency Firmware validation').click();
    await save({ timeline: { ...timeline, milestone: true } });
    await button('Stop using due date').click();
    await editor.getByLabel('Timeline start').fill('2027-03-20');
    await editor.getByLabel('Timeline end').fill('2027-03-23');
    await save({ timeline: { ...timeline, milestone: true, start: '2027-03-20', end: '2027-03-23' } });
    await detail.getByRole('button', { name: 'Close task' }).click();
    await view.waitFor();
    assert.equal(transport.writes.count, 6);
  });
}

for (const phone of [false, true]) {
  test('a deadline alone reaches Dot through the ' + (phone ? 'phone' : 'desktop') + ' menus and expires on resume', async t => {
    const viewport = phone ? { width: 390, height: 844 } : { width: 1440, height: 940 };
    const { page, transport } = await openDevelopment(t, { hash: '#/board', touch: phone, viewport, now: '2027-02-25T05:30Z' });
    transport.answer = path => path === 'deadlineProposals:pending' ? [{
      publicId: 'proposal', revision: 1, reason: 'Check this date', agentLabel: 'Dot', timezone: 'America/Chicago',
      createdAt: Date.parse('2027-02-24T05:31Z'), expiresAt: Date.parse('2027-02-25T05:31Z'),
      items: [{ taskPublicId: 'fixture', title: 'Fixture task', status: 'ready', plannedDate: null, before: null,
        after: { kind: 'date', date: '2027-03-19' }, signals: ['no_deadline'], stale: false, recommended: false }],
    }] : undefined;
    await signIn(page);
    const more = page.getByRole('button', { name: 'More', exact: true });
    if (!phone) {
      await page.getByRole('button', { name: 'Dot has 1 suggestion' }).click();
      const panel = page.getByRole('region', { name: 'Agent plan proposals' });
      await panel.getByText('1 suggestion waiting for you').waitFor();
      assert.equal(await panel.getByRole('link', { name: /Review deadline changes/ }).getAttribute('href'), '#/dot');
      await page.getByRole('link', { name: 'Planning settings' }).click();
      await page.getByRole('heading', { name: 'Dot and agents', exact: true }).waitFor();
      const waiting = page.getByRole('region', { name: 'Waiting for you' });
      await waiting.getByText('1 suggestion waiting for you').waitFor();
      assert.equal(await waiting.getByText('No pending proposals.').count(), 0);
      await waiting.getByRole('link', { name: /Review deadline changes/ }).click();
      await page.getByText('Dot suggests a deadline change').waitFor();
      await openRoute(page, 'Board');
    }
    await more.click();
    const link = page.locator(phone ? '.planner-sheet-row[href="#/dot"]' : '.k-assistant-card');
    await link.getByText('1 suggestion waiting for you').waitFor();
    await link.click();
    await page.getByText('Dot suggests a deadline change').waitFor();
    await page.locator('main').getByText('1 suggestion waiting for you').waitFor();
    assert.equal(await page.getByText(/Nothing waiting/).count(), 0);
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), viewport.width);
    await page.clock.setFixedTime(new Date('2027-02-25T05:31:01Z'));
    await page.evaluate(() => globalThis.document.dispatchEvent(new Event('visibilitychange')));
    await page.getByText(/Nothing waiting/).waitFor();
    await more.click();
    await link.getByText('No suggestions waiting').waitFor();
  });
}

test('searching for Today opens Board and Tasks still opens the task views', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/board', viewport: { width: 1440, height: 940 } });
  transport.answer = (path, args) => path === 'tasks:list' ? { page: [], isDone: true, continueCursor: 'end' }
    : path === 'agenda:upcomingPage' ? { items: [], nextCursor: null, from: args.from, timezone: args.timezone } : undefined;
  await signIn(page);
  await page.getByRole('region', { name: 'Board', exact: true }).waitFor();
  for (const name of ['Tasks', 'Today']) {
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: 'Search and commands' });
    await palette.getByRole('searchbox').fill(name);
    await palette.getByRole('button', { name, exact: true }).click();
    if (name === 'Tasks') await page.getByRole('tablist', { name: 'Task views' }).waitFor();
    else await page.getByRole('region', { name: 'Board', exact: true }).waitFor();
  }
});
