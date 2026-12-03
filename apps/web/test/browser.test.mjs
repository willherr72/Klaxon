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
import { capture, interceptDevelopment, deployment, task } from './development-transport.mjs';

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

async function openDevelopment(t, { native = false, hash = '#/inbox', viewport, touch = false, timezoneId } = {}) {
  const output = await (developmentBuild ??= buildDevelopment());
  const entry = (await serveDist(t, output)) + mount;
  const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block', viewport, isMobile: touch, hasTouch: touch, timezoneId });
  const transport = await interceptDevelopment(context, t, entry);
  if (native) await context.addInitScript(() => Object.defineProperty(globalThis, '__TAURI_INTERNALS__', { value: {} }));
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'runtime errors'));
  page.setDefaultTimeout(5_000);
  await page.goto(entry + hash);
  return { page, transport };
}

/**
 * Follow a planner link, opening the More menu first when the route is not in the top or bottom bar.
 * Today, Upcoming and Waiting are tabs of the Tasks page, which More lists once.
 */
async function openRoute(page, name) {
  if (['Today', 'Upcoming', 'Waiting'].includes(name)) {
    const tabs = page.getByRole('navigation', { name: 'Tasks', exact: true });
    if (!await tabs.isVisible()) await openRoute(page, 'Tasks');
    await tabs.getByRole('link', { name, exact: true }).click();
    return;
  }
  const link = page.getByRole('link', { name, exact: true });
  if (!await link.count()) await page.getByRole('button', { name: 'More', exact: true }).click();
  // The phone More sheet is short; pages it leaves out are opened by their address.
  if (!await link.count() && directRoutes[name]) {
    await page.keyboard.press('Escape');
    await page.evaluate(hash => { globalThis.location.hash = hash; }, directRoutes[name]);
    return;
  }
  await link.click();
}
const directRoutes = { Inbox: '#/inbox', Calendar: '#/calendar', Capture: '#/capture', Activity: '#/activity' };

async function signIn(page, password = 'inert-password', username = 'test-owner') {
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

test('Settings handles a denied export and cancels a pending export on navigation', { timeout: 60_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
  const downloads = [];
  page.on('download', file => downloads.push(file.suggestedFilename()));
  await signIn(page);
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
  await page.getByRole('button', {name:'Browse workspaces'}).click();
  await page.getByRole('link', {name:/Prior copy/}).click();
  await page.getByText('Save or discard your draft before leaving this view.').waitFor();
  await page.getByRole('button', {name:'Sign out', exact:true}).click();
  await page.getByText('The new workspace may already exist. Signing out discards this retry.').waitFor();
  await page.getByRole('button', {name:'Stay signed in'}).click();
  transport.expire();
  await signIn(page, 'inert-password', 'test-other');
  await file.waitFor();
  assert.equal(await page.getByText(name, {exact:true}).count(), 0);
  assert.equal(await page.getByRole('button', { name:'Retry restore' }).count(), 0);
  await page.getByRole('button', { name:'Sign out' }).click();
  await signIn(page);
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
  const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
  await signIn(page);
  (await transport.connectionReads.next()).respond([]);
  const integrations = page.getByRole('region', { name: 'Integrations' });
  const button = name => integrations.getByRole('button', { name, exact: true });
  await button('Add connection').click();
  return { page, transport, integrations, button };
}

test('Settings connection consent clears provider selections and restores least-privilege defaults', async t => {
  const { integrations, button, transport } = await openConnectionConsent(t);
  await integrations.getByRole('heading', { name: 'Connection consent', exact: true }).and(integrations.locator(':focus')).waitFor();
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
  await button('Add connection').and(integrations.locator(':focus')).waitFor();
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
  (await transport.connectionReads.next()).respond([]);
  await button('Add connection').waitFor();
  assert.equal(await button('Retry consent').count(), 0);
  assert.ok(!(await integrations.innerText()).includes('calendar-owner'));
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await signIn(page);
  const ownerConnections = await transport.connectionReads.next();
  await integrations.getByText('Loading connections…').waitFor();
  assert.equal(await button('Retry consent').count(), 0);
  assert.ok(!(await integrations.innerText()).includes('calendar-owner'));
  ownerConnections.respond([]);
  await button('Retry consent').click();
  const retry = await transport.connectionWrites.next();
  assert.equal(retry.name, first.name);
  assert.deepEqual(retry.args, first.args);
  retry.succeed();
  await button('Add connection').waitFor();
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
  await button('Add connection').waitFor();
});

test('Settings reads saved consent only for the chosen row and hides its selectors on switch or disconnect', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
  await signIn(page);
  const integrations = page.getByRole('region', { name: 'Integrations' });
  const feed = await transport.connectionReads.next();
  const github = { publicId: 'github-choice-1', revision: 2, state: 'active', provider: 'github',
    metadataPolicy: 'minimal', resourceCount: 1, requestedScopes: ['pull_requests:read'], grantedScopes: ['pull_requests:read'],
    updatedAt: 1700000000000, purgeComplete: false };
  const outlook = { ...github, publicId: 'outlook-choice-2', provider: 'outlook', metadataPolicy: 'busy_only',
    requestedScopes: ['Calendars.ReadBasic'], grantedScopes: [], state: 'reauthorization_required' };
  const savedOutlook = { accountId: 'calendar-account', scopeIds: ['private-calendar'], requestedScopes: outlook.requestedScopes,
    metadataPolicy: 'busy_only' };
  feed.respond([github, outlook]);
  const row = name => integrations.getByRole('article').filter({ has: page.getByRole('heading', { name }) });
  const githubButton = row(/GitHub/).getByRole('button', { name: 'Review saved consent' });
  const outlookButton = row(/Outlook/).getByRole('button', { name: 'Review saved consent' });
  const details = integrations.getByRole('region', { name: 'Saved connection consent' });
  await outlookButton.waitFor();
  assert.equal(transport.connectionReads.count, 1);
  assert.equal(await details.count(), 0);
  await outlookButton.click();
  const first = await transport.connectionReads.next();
  assert.equal(first.name, 'connections:consentDetails');
  assert.deepEqual(first.args, { workspaceId: 'personal-workspace', publicId: outlook.publicId });
  first.respond(savedOutlook);
  await details.getByText('private-calendar', { exact: true }).waitFor();
  await githubButton.click();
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
  await githubButton.and(integrations.locator(':focus')).waitFor();
  assert.ok(!(await integrations.innerText()).includes('repository-account'));
  await outlookButton.click();
  const reopened = await transport.connectionReads.next();
  reopened.respond(savedOutlook);
  await details.getByText('private-calendar', { exact: true }).waitFor();
  await page.context().setOffline(true);
  await page.getByText('Offline. Task changes are paused.').waitFor();
  await details.waitFor({ state: 'hidden' });
  assert.ok(await outlookButton.isDisabled());
  await page.context().setOffline(false);
  await page.getByText('Offline. Task changes are paused.').waitFor({ state: 'hidden' });
  assert.equal(await details.count(), 0);
  assert.ok(!(await integrations.innerText()).includes('private-calendar'));
  await outlookButton.click();
  (await transport.connectionReads.next()).respond(savedOutlook);
  await details.getByText('private-calendar', { exact: true }).waitFor();
  feed.respond([github, { ...outlook, state: 'disconnected', revision: 3, resourceCount: 0, requestedScopes: [] }]);
  await details.waitFor({ state: 'hidden' });
  assert.equal(await outlookButton.count(), 0);
  assert.ok(!(await integrations.innerText()).includes('private-calendar'));
  assert.equal(transport.connectionWrites.count, 0);
});

test('Settings shows bounded connection health and separates disconnect from confirmed metadata purge', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
  await signIn(page);
  const section = page.getByRole('region', { name: 'Integrations' });
  const button = name => section.getByRole('button', { name, exact: true });
  await section.waitFor();
  const feed = await transport.connectionReads.next();
  assert.deepEqual(feed.args.paginationOpts, { cursor: null, numItems: 10 });
  const row = { publicId: 'sample-connector', provider: 'linear', revision: 3, state: 'active',
    resourceCount: 2, grantedScopes: ['read'], requestedScopes: ['read'], updatedAt: 1700000000000, purgeComplete: false,
    accountId: 'never-render-account', secretRef: 'never-render-secret' };
  const hold = section.getByText('Automatic provider refreshes are on hold to reduce deployment usage.', { exact: true });
  feed.respond([row], 'next-page', { automaticImportsDeferred: true });
  await hold.waitFor();
  feed.respond([row], 'next-page');
  await hold.waitFor({ state: 'detached' });
  await button('Next connections').click();
  const next = await transport.connectionReads.next();
  assert.equal(next.args.paginationOpts.cursor, 'next-page');
  next.respond([]);
  await button('Previous connections').click();
  const first = await transport.connectionReads.next();
  first.respond([row]);
  await button('Sync details').click();
  const health = await transport.connectionReads.next();
  assert.equal(health.args.publicId, row.publicId);
  const stream = { publicId: 'sample-checkpoint', revision: 7, state: 'exhausted', retryAt: null,
    hasError: true, lastSuccessAt: 1700000000000, lastErrorAt: 1700000001000, cursor: 'never-render-cursor' };
  health.respond([{ ...stream, retryAt: Date.now() + 600_000 }]);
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
  assert.equal(await button('Pause').isDisabled(), true);
  first.respond([{ ...row, revision: 4 }]);
  await button('Pause').click();
  const pause = await transport.connectionWrites.next();
  assert.equal(pause.name, 'connections:pause');
  pause.fail();
  await button('Retry change').click();
  const retry = await transport.connectionWrites.next();
  assert.deepEqual(retry.args, pause.args);
  retry.succeed();
  first.respond([{ ...row, revision: 5, state: 'paused' }]);
  await button('Resume').click();
  const resume = await transport.connectionWrites.next();
  assert.equal(resume.name, 'connections:resume');
  resume.succeed();
  first.respond([{ ...row, revision: 6 }]);
  await button('Disconnect').click();
  await button('Confirm disconnect').click();
  const disconnect = await transport.connectionWrites.next();
  assert.equal(disconnect.name, 'connections:disconnect');
  disconnect.succeed();
  first.respond([{ ...row, state: 'disconnected', revision: 7 }]);
  await button('Remove imported metadata').click();
  await button('Cancel').click();
  await button('Remove imported metadata').click();
  await button('Confirm removal').click();
  const purge = await transport.connectionWrites.next();
  assert.equal(purge.name, 'connections:purgePage');
  assert.equal(purge.args.expectedRevision, 7);
  purge.succeed();
  first.respond([{ ...row, state: 'disconnected', revision: 8, purgeComplete: true }]);
  await section.getByText('Imported metadata removed.').waitFor();
  assert.ok(!(await section.innerText()).includes('never-render-'));
});

test('Settings shows an expired Outlook sync position until the calendar refresh completes', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
  await signIn(page);
  const section = page.getByRole('region', { name: 'Integrations' });
  const feed = await transport.connectionReads.next();
  feed.respond([{ publicId: 'outlook-connection', revision: 1, provider: 'outlook', state: 'active',
    resourceCount: 1, requestedScopes: ['Calendars.Read'], grantedScopes: ['Calendars.Read'], purgeComplete: false }]);
  await section.getByRole('button', { name: 'Sync details' }).click();
  const health = await transport.connectionReads.next();
  const stream = { publicId: 'calendar-stream', revision: 2, state: 'resync_required', retryAt: null,
    lastSuccessAt: Date.UTC(2023, 5, 7), lastErrorAt: Date.UTC(2024, 5, 7), hasError: true };
  health.respond([stream]);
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
  const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
  await signIn(page);
  const section = page.getByRole('region', { name: 'Integrations' });
  const feed = await transport.connectionReads.next();
  const row = { publicId: 'outlook-owner', revision: 3, provider: 'outlook', state: 'active',
    resourceCount: 2, requestedScopes: ['Calendars.ReadBasic'], grantedScopes: ['Calendars.ReadBasic'], purgeComplete: false };
  feed.respond([row]);
  await section.getByText('Active', { exact: true }).waitFor();
  assert.equal(transport.outlookCalendarReads.count, 0);
  await section.getByRole('button', { name: 'Sync details' }).click();
  const history = await transport.connectionReads.next();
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
  assert.ok(await section.getByRole('heading', { name: 'Integrations' }).evaluate(node => node === globalThis.document.activeElement));
  for (const refreshState of ['queued', 'exhausted', 'unavailable']) {
    calendars.respond([fresh, { ...work, refreshState }]);
    await section.getByText(new RegExp('^refresh[^.]*' + refreshState, 'i')).waitFor();
    assert.ok(await refresh(work.calendarId).isDisabled());
    assert.ok(await refresh(fresh.calendarId).isEnabled());
    if (refreshState === 'exhausted') {
      history.respond([{ ...stream, retryExhausted: true }]);
      await section.getByRole('group', { name: 'Sync history for work-selected', exact: true })
        .getByRole('button', { name: 'Reset retry limit' }).waitFor();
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
  const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
  await signIn(page);
  const section = page.getByRole('region', { name: 'Integrations' });
  const connection = { publicId: 'outlook-automatic', revision: 4, provider: 'outlook', state: 'active', resourceCount: 2,
    requestedScopes: ['Calendars.ReadBasic'], grantedScopes: ['Calendars.ReadBasic'], purgeComplete: false };
  const connections = await transport.connectionReads.next();
  connections.respond([connection]);
  await section.getByRole('button', { name: 'Sync details' }).click();
  (await transport.connectionReads.next()).respond([]);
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
  connections.respond([connection], null, { automaticImportsDeferred: true });
  await section.getByText('Automatic provider refreshes are on hold to reduce deployment usage.').waitFor();
  await section.getByText(/Next automatic check/).waitFor();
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
  const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
  await signIn(page);
  const section = page.getByRole('region', { name: 'Integrations' });
  (await transport.connectionReads.next()).respond([{ publicId: 'outlook-automatic', revision: 4, provider: 'outlook', state: 'active',
    resourceCount: 1, requestedScopes: ['Calendars.ReadBasic'], grantedScopes: ['Calendars.ReadBasic'], purgeComplete: false }]);
  await section.getByRole('button', { name: 'Sync details' }).click();
  (await transport.connectionReads.next()).respond([]);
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
  const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
  await signIn(page);
  const section = page.getByRole('region', { name: 'Integrations' });
  const connection = { publicId: 'outlook-automatic', revision: 4, provider: 'outlook', state: 'active', resourceCount: 1,
    requestedScopes: ['Calendars.ReadBasic'], grantedScopes: ['Calendars.ReadBasic'], purgeComplete: false };
  (await transport.connectionReads.next()).respond([connection]);
  await section.getByRole('button', { name: 'Sync details' }).click();
  (await transport.connectionReads.next()).respond([]);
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
  (await transport.connectionReads.next()).respond([]);
  await section.getByText('No connections on this page.').waitFor();
  assert.equal(await retry.count(), 0);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  await signIn(page);
  (await transport.connectionReads.next()).respond([{ ...connection, revision: 5 }]);
  await retry.click();
  const replay = await transport.connectionWrites.next();
  assert.equal(replay.name, 'connections:setOutlookCadence');
  assert.deepEqual(replay.args, change.args);
  replay.succeed();
  await section.getByText('Automatic refresh updated.').waitFor();
});

test('Settings refreshes the upcoming Outlook week and keeps the saved dates until the new week finishes', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
  await signIn(page);
  const section = page.getByRole('region', { name: 'Integrations' });
  const connection = { publicId: 'outlook-weeks', revision: 4, provider: 'outlook', state: 'active', resourceCount: 5,
    requestedScopes: ['Calendars.ReadBasic'], grantedScopes: ['Calendars.ReadBasic'], purgeComplete: false };
  (await transport.connectionReads.next()).respond([connection]);
  await section.getByRole('button', { name: 'Sync details' }).click();
  (await transport.connectionReads.next()).respond([]);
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
  const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
  await signIn(page);
  const section = page.getByRole('region', { name: 'Integrations' });
  const connection = { publicId: 'outlook-weeks', revision: 4, provider: 'outlook', state: 'active', resourceCount: 1,
    requestedScopes: ['Calendars.ReadBasic'], grantedScopes: ['Calendars.ReadBasic'], purgeComplete: false };
  (await transport.connectionReads.next()).respond([connection]);
  await section.getByRole('button', { name: 'Sync details' }).click();
  (await transport.connectionReads.next()).respond([]);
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
  (await transport.connectionReads.next()).respond([]);
  await section.getByText('No connections on this page.').waitFor();
  assert.equal(await retry.count(), 0);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  await signIn(page);
  (await transport.connectionReads.next()).respond([connection]);
  await retry.click();
  const replay = await transport.connectionWrites.next();
  assert.equal(replay.name, first.name);
  assert.deepEqual(replay.args, first.args);
  replay.succeed();
  await section.getByRole('status').filter({ hasText: /saved week.*retry/i }).waitFor();
  await section.getByRole('button', { name: 'Sync details' }).click();
  (await transport.connectionReads.next()).respond([]);
  await page.clock.install({ time: new Date(retryAt - 3_000) });
  const deferred = { ...saved, refreshState: 'deferred', retryAt, advanceAvailableAt: retryAt, checkpointRevision: 10 };
  (await transport.outlookCalendarReads.next()).respond([deferred,
    { ...deferred, calendarId: 'blocked', refreshState: 'unavailable' },
    { ...deferred, calendarId: 'out-of-retries', refreshState: 'exhausted' }]);
  const work = section.locator('.stream').filter({ has: page.getByRole('button', { name: 'Refresh calendar work', exact: true }) });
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
    const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
    await signIn(page);
    const section = page.getByRole('region', { name: 'Integrations' });
    const connection = { publicId: 'outlook-pair', revision: 2, provider: 'outlook', state: 'active',
      resourceCount: 1, requestedScopes: ['Calendars.ReadBasic'], grantedScopes: ['Calendars.ReadBasic'], purgeComplete: false };
    (await transport.connectionReads.next()).respond([connection]);
    await section.getByRole('button', { name: 'Sync details' }).click();
    (await transport.connectionReads.next()).respond([]);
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
    (await transport.connectionReads.next()).respond([]);
    await section.getByText('No connections on this page.').waitFor();
    assert.equal(await retry.count(), 0);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
    await signIn(page);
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
  const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
  await signIn(page);
  const section = page.getByRole('region', { name: 'Integrations' });
  const button = name => section.getByRole('button', { name, exact: true });
  const row = { publicId: 'linear-owner', revision: 3, provider: 'linear', state: 'active',
    resourceCount: 2, requestedScopes: ['read'], grantedScopes: ['read'], purgeComplete: false };
  const feed = await transport.connectionReads.next();
  feed.respond([row]);
  await button('Sync details').waitFor();
  assert.equal(transport.linearTeamReads.count, 0);
  await button('Sync details').click();
  (await transport.connectionReads.next()).respond([]);
  const teams = await transport.linearTeamReads.next();
  assert.deepEqual(teams.args, { workspaceId: 'personal-workspace', publicId: row.publicId });
  const first = { teamId: 'team-a', checkpointRevision: 0, refreshState: 'ready', hasNextPage: false };
  const other = { ...first, teamId: 'team-b', refreshState: 'unavailable' };
  const team = section.getByRole('group', { name: 'Linear team team-a', exact: true });
  const pageStatus = team.getByText(/^Last successful page/);
  const scanStatus = team.getByText(/^Last complete team scan/);
  const saved = team.getByText(/next page pending/i);
  const refresh = button('Refresh Linear team team-a');
  const next = button('Load next page for Linear team team-a');
  teams.respond([first, other]);
  await refresh.waitFor();
  assert.match(await pageStatus.innerText(), /none recorded/i);
  assert.match(await scanStatus.innerText(), /not yet confirmed/i);
  assert.equal(await button('Refresh Linear team team-b').count(), 0);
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
  const continued = { ...first, checkpointRevision: 7, hasNextPage: true, lastSuccessAt: Date.UTC(2025, 1, 3) };
  teams.respond([{ ...continued, refreshState: 'queued' }, other]);
  await section.getByText(/refresh queued/i).waitFor();
  assert.equal(await refresh.count(), 0);
  assert.ok(await saved.isVisible());
  assert.match(await scanStatus.innerText(), /not yet confirmed/i);
  const priorScan = { ...continued, lastCompleteScanAt: Date.UTC(2025, 1, 1) };
  teams.respond([{ ...priorScan, refreshState: 'exhausted' }, other]);
  await section.getByText(/retries exhausted/i).waitFor();
  assert.equal(await next.count(), 0);
  assert.ok(await saved.isVisible());
  assert.equal(await scanStatus.locator('time').getAttribute('datetime'), '2025-02-01T00:00:00.000Z');
  teams.respond([{ ...priorScan, refreshState: 'deferred', retryAt: Date.now() + 1500 }, other]);
  await section.getByText(/available after/i).waitFor();
  assert.equal(await next.count(), 0);
  assert.ok(await saved.isVisible());
  await next.waitFor();
  assert.equal(await pageStatus.locator('time').getAttribute('datetime'), '2025-02-03T00:00:00.000Z');
  assert.equal(transport.connectionWrites.count, 2);
  await next.click();
  const continuation = await transport.connectionWrites.next();
  assert.equal(continuation.name, start.name);
  assert.notEqual(continuation.args.operationId, start.args.operationId);
  assert.deepEqual(continuation.args, { ...start.args, operationId: continuation.args.operationId, expectedCheckpointRevision: 7 });
  continuation.succeed();
  teams.respond([{ ...first, checkpointRevision: 8, lastSuccessAt: Date.UTC(2025, 1, 5), lastCompleteScanAt: Date.UTC(2025, 1, 5) }, other]);
  await refresh.waitFor();
  assert.equal(await scanStatus.locator('time').getAttribute('datetime'), '2025-02-05T00:00:00.000Z');
  assert.equal(await saved.count(), 0);
  teams.respond([{ ...first, checkpointRevision: 8, lastSuccessAt: Date.UTC(2025, 1, 5) }, other]);
  await team.getByText(/Last complete team scan.*not yet confirmed/i).waitFor();
  feed.respond([{ ...row, state: 'paused', revision: 4 }]);
  await teams.removed();
  assert.equal(await next.count(), 0);
});

test('Settings schedules one selected Linear team, blocks offline changes and replays an uncertain interval change', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
  await signIn(page);
  const section = page.getByRole('region', { name: 'Integrations' });
  const button = name => section.getByRole('button', { name, exact: true });
  const select = id => section.getByRole('combobox', { name: 'Automatic refresh for Linear team ' + id, exact: true });
  const connection = { publicId: 'linear-automatic', revision: 5, provider: 'linear', state: 'active', resourceCount: 2,
    requestedScopes: ['read'], grantedScopes: ['read'], purgeComplete: false };
  const feed = await transport.connectionReads.next();
  feed.respond([connection]);
  await button('Sync details').click();
  (await transport.connectionReads.next()).respond([]);
  const teams = await transport.linearTeamReads.next();
  const work = { teamId: 'maintenance', checkpointRevision: 8, refreshState: 'ready', hasNextPage: true };
  const other = { teamId: 'docs', checkpointRevision: 0, refreshState: 'ready', hasNextPage: false };
  teams.respond([work, other]);
  const interval = select('maintenance');
  await interval.waitFor();
  assert.equal(await interval.inputValue(), '0');
  assert.deepEqual(await interval.getByRole('option').allTextContents(), ['Off', 'Every hour', 'Every 6 hours', 'Every 24 hours']);
  await section.getByText(/one page of assigned issues.*planner is closed/i).waitFor();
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
  await section.getByText('Automatic refresh deferred to reduce deployment usage.', { exact: true }).waitFor({ timeout: 3000 });
  assert.equal(await interval.inputValue(), '6');
  assert.ok(await button('Load next page for Linear team maintenance').isEnabled());
  teams.respond([enabled, other]);
  await section.getByText(/Next automatic refresh/).waitFor();
  assert.equal(await section.locator('time[datetime="2028-01-03T14:00:00.000Z"]').count(), 1);
  assert.equal(await interval.inputValue(), '6');
  assert.equal(await select('docs').inputValue(), '0');
  assert.ok(await button('Load next page for Linear team maintenance').isEnabled());
  await interval.selectOption('0');
  const off = await transport.connectionWrites.next();
  assert.deepEqual(off.args, { ...first.args, operationId: off.args.operationId, expectedCheckpointRevision: 9,
    expectedCadenceRevision: 1, intervalHours: 0 });
  off.succeed();
  teams.respond([{ ...work, cadence: { revision: 2, intervalHours: 0 } }, other]);
  await section.getByText(/Next automatic refresh/).waitFor({ state: 'detached' });
  teams.respond([{ ...work, cadence: { revision: 4, intervalHours: 0, stopReason: 'read_failed' } }, other]);
  await section.getByText(/automatic refresh stopped.*scheduled read failed/i).waitFor();
  assert.equal(await interval.inputValue(), '0');
  assert.ok(await interval.isEnabled());
  feed.respond([{ ...connection, state: 'paused', revision: 6 }]);
  await section.getByText(/choose an interval again after resuming/i).waitFor();
  assert.equal(await interval.count(), 0);
});

test('Settings schedules a selected GitHub repository and retains the exact unconfirmed change', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
  await signIn(page);
  const section = page.getByRole('region', { name: 'Integrations' });
  const button = name => section.getByRole('button', { name, exact: true });
  const interval = repo => section.getByRole('combobox', { name: 'Automatic refresh for GitHub repository ' + repo });
  const connection = { publicId: 'github-automatic', revision: 4, provider: 'github', state: 'active',
    resourceCount: 2, requestedScopes: ['pull_requests:read'], grantedScopes: ['pull_requests:read'], purgeComplete: false };
  const feed = await transport.connectionReads.next();
  feed.respond([connection]);
  assert.equal(transport.githubRepositoryReads.count, 0);
  await button('Sync details').click();
  (await transport.connectionReads.next()).respond([]);
  const read = await transport.githubRepositoryReads.next();
  assert.deepEqual(read.args, { workspaceId: 'personal-workspace', publicId: 'github-automatic' });
  const repo = { repository: 'sample/planner', refreshState: 'ready', checkpointRevision: 2 };
  const other = { repository: 'sample/notes', refreshState: 'unavailable', checkpointRevision: 0 };
  read.respond([repo, other]);
  const selected = interval(repo.repository);
  await selected.waitFor();
  assert.equal(await selected.inputValue(), '0');
  assert.deepEqual(await selected.getByRole('option').allTextContents(), ['Off', 'Every hour', 'Every 6 hours', 'Every 24 hours']);
  assert.ok(await interval(other.repository).isDisabled());
  await page.context().setOffline(true);
  await page.getByText('Offline. Task changes are paused.').waitFor();
  assert.ok(await selected.isDisabled());
  await page.context().setOffline(false);
  await selected.selectOption('6');
  const first = await transport.connectionWrites.next();
  assert.equal(first.name, 'connections:setGithubCadence');
  assert.match(first.args.operationId, /^[0-9a-f-]{36}$/i);
  assert.deepEqual(first.args, { ...read.args, repository: 'sample/planner', expectedRevision: 4,
    expectedCheckpointRevision: 2, expectedCadenceRevision: 0, intervalHours: 6, operationId: first.args.operationId });
  assert.equal(await selected.inputValue(), '0');
  first.fail();
  await button('Retry change').click();
  const retry = await transport.connectionWrites.next();
  assert.equal(retry.name, first.name);
  assert.deepEqual(retry.args, first.args);
  retry.succeed();
  const nextAt = Date.UTC(2028, 0, 3, 14);
  await page.clock.install({ time: new Date(nextAt - 3_000) });
  read.respond([{ ...repo, refreshState: 'cooldown', retryAt: nextAt, checkpointRevision: 3,
    cadence: { revision: 1, intervalHours: 6, nextAt, usageDeferred: true } }, other]);
  await section.getByText('Automatic refresh deferred to reduce deployment usage.', { exact: true }).waitFor();
  await section.getByText(/GitHub rate limit/i).waitFor();
  await page.clock.fastForward(3_000);
  await section.getByText(/GitHub rate limit/i).waitFor({ state: 'detached', timeout: 3000 });
  assert.equal(await selected.inputValue(), '6');
  assert.equal(await interval(other.repository).inputValue(), '0');
  await selected.selectOption('0');
  const off = await transport.connectionWrites.next();
  assert.deepEqual(off.args, { ...first.args, operationId: off.args.operationId, expectedCheckpointRevision: 3,
    expectedCadenceRevision: 1, intervalHours: 0 });
  off.succeed();
  feed.respond([{ ...connection, state: 'paused', revision: 5 }]);
  await section.getByText(/choose an interval again after resuming/i).waitFor();
  assert.equal(await selected.count(), 0);
  await read.removed();
});

test('Settings Linear filters narrow selected teams, reject duplicate exclusions and preserve an uncertain save', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
  await signIn(page);
  const feed = await transport.connectionReads.next();
  const row = { publicId: 'linear-filter-connection', revision: 3, provider: 'linear', state: 'paused', resourceCount: 2,
    requestedScopes: ['read'], grantedScopes: ['read'], purgeComplete: false };
  feed.respond([row]);
  await page.getByRole('button', { name: 'Edit import filters' }).click();
  const read = await transport.connectionReads.next();
  assert.deepEqual(read.args, { workspaceId: 'personal-workspace', publicId: row.publicId });
  const saved = { publicId: row.publicId, revision: 3, consentedTeamIds: ['team-a', 'team-b'],
    selectedTeamIds: null, excludedIssueIds: [], globalFiltersApplied: true };
  read.respond(saved);
  const editor = page.getByRole('region', { name: 'Linear import filters' });
  const action = editor.getByRole('combobox', { name: 'When an assigned issue closes or becomes unassigned' });
  assert.equal(await action.inputValue(), 'keep');
  await action.selectOption('waiting');
    await editor.getByText('Saving turns off any automatic refresh for this connection. Choose team intervals again in Sync details.').waitFor();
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
  (await transport.connectionReads.next()).respond([]);
  await page.getByText('No connections on this page.').waitFor();
  assert.equal(await editor.count(), 0);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  await signIn(page);
  for (let i = 0; i < 2; i++) {
    const query = await transport.connectionReads.next();
    if (query.name === 'connectionFilters:get') query.respond({ ...saved, revision: 4 });
    else query.respond([{ ...row, revision: 4 }]);
  }
  await editor.getByRole('button', { name: 'Retry filter change' }).waitFor();
  assert.equal(await action.inputValue(), 'waiting');
  assert.ok(await action.isDisabled());
  await editor.getByRole('button', { name: 'Retry filter change' }).click();
  const retry = await transport.connectionWrites.next();
  assert.deepEqual(retry.args, first.args);
  retry.succeed();
  await page.getByRole('region', { name: 'Integrations' }).getByText('Import filters saved.').waitFor();
});

test('Settings Linear filters preserve the current inactive issue action across conflicts and filter-only saves', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/settings' });
  await signIn(page);
  const row = { publicId: 'linear-inactive-policy', revision: 3, provider: 'linear', state: 'active', resourceCount: 1,
    requestedScopes: ['read'], grantedScopes: ['read'], purgeComplete: false };
  (await transport.connectionReads.next()).respond([row]);
  await page.getByRole('button', { name: 'Edit import filters' }).click();
  const read = await transport.connectionReads.next();
  const saved = { publicId: row.publicId, revision: 3, consentedTeamIds: ['team-a'], selectedTeamIds: null,
    excludedIssueIds: [], globalFiltersApplied: false, inactiveIssueAction: 'waiting' };
  read.respond(saved);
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
  await page.getByRole('button', { name: 'Edit import filters' }).click();
  (await transport.connectionReads.next()).respond({ ...saved, revision: 5, excludedIssueIds: ['skip-1'] });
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
  await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Settings', exact: true }).getAttribute('aria-current'), 'page');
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
  await page.getByRole('button', { name: 'Hide token' }).click();
  await disclosure.waitFor({ state: 'detached' });
  await page.getByText('OAuth setup identifiers', { exact: true }).click();
  await page.getByText('personal-public', { exact: true }).waitFor();
  await page.getByText(row.publicId, { exact: true }).waitFor();
  assert.equal(await page.getByText(issue.args.tokenHash, { exact: true }).count(), 0);
  assert.equal(await page.getByText(issue.args.workspaceId, { exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Enable OAuth for Task helper' }).click();
  const review = page.getByRole('region', { name: 'Credential access confirmation' });
  for (const value of Object.values(principal)) await review.getByText(value, { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Confirm OAuth access' }).click();
  const grant = await transport.agentWrites.next();
  assert.equal(grant.name, 'agentCredentials:bindOAuth');
  assert.deepEqual(grant.args, { workspaceId: issue.args.workspaceId, publicId: row.publicId, expectedPrincipal: principal });
  grant.succeed({ ...row, oauthBound: true });
  await page.getByText('OAuth enabled', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Revoke Task helper' }).click();
  await page.getByRole('button', { name: 'Confirm revocation' }).click();
  const revoke = await transport.agentWrites.next();
  assert.equal(revoke.name, 'agentCredentials:revoke');
  assert.equal(revoke.args.publicId, row.publicId);
  revoke.succeed({ ...row, oauthBound: false, revokedAt: Date.now() });
  await page.getByText('Revoked', { exact: true }).waitFor();
  assert.equal(await page.getByText('OAuth enabled', { exact: true }).count(), 0);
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
  await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor();
  late.succeed({ ...row, label: late.args.label, publicId: 'credential-2' });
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
  await page.waitForURL('**/#/capture');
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
    filter: { kind: 'rankedStatus', status: 'inbox' },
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
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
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
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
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

test('sign-out asks for explicit confirmation while a save outcome is unknown', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t);
  await signIn(page);
  await transport.queryAdded.next();
  transport.publish([]);
  await page.getByLabel('New task title').fill('Unconfirmed task');
  await page.getByRole('button', { name: 'Add task' }).click();
  const write = await transport.writes.next();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.getByRole('alert').getByText(/may already have been applied/i).waitFor();
  assert.equal(transport.signOuts, 0);
  await page.getByRole('button', { name: 'Stay signed in' }).click();
  write.fail();
  await page.getByRole('button', { name: 'Retry change' }).waitFor();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out and discard' }).click();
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
  assert.equal(await page.getByLabel('Capture text').count(), 0);
});

test('Capture saves a free-text thought and Inbox searches, edits, and promotes it with one operation', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/capture', viewport: { width: 390, height: 760 } });
  await signIn(page);
  const body = page.getByLabel('Capture text');
  await body.fill('Follow up with the crew');
  assert.equal(transport.activeQueries(), 0);
  await page.getByRole('button', { name: 'Save capture' }).click();
  const creation = await transport.captureWrites.next();
  assert.deepEqual(creation.args.command, {
    kind: 'capture.create', publicId: creation.args.command.publicId, body: 'Follow up with the crew',
  });
  creation.succeed();
  await page.getByText('Capture saved.').waitFor();
  assert.equal(await body.inputValue(), '');
  await openRoute(page, 'Inbox');
  const { args: list } = await transport.captureQueries.next();
  assert.deepEqual(list, { workspaceId: 'personal-workspace', paginationOpts: { cursor: null, numItems: 25 } });
  const created = capture(creation.args.command.publicId, creation.args.command.body);
  const thought = capture('old-thought', 'A thought from the old app', { kind: 'legacy', source: 'thoughts' });
  transport.publishCaptures([created, thought]);
  await page.getByText(thought.body, { exact: true }).waitFor();
  await page.getByText('Legacy thought', { exact: true }).waitFor();
  await page.getByLabel('Search captures').fill('follow up');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  assert.deepEqual((await transport.captureQueries.next()).args, { ...list, text: 'follow up' });
  transport.publishCaptures([created], 'search-next');
  await page.getByRole('button', { name: 'Next capture page' }).click();
  assert.deepEqual((await transport.captureQueries.next()).args, {
    ...list, paginationOpts: { cursor: 'search-next', numItems: 25 }, text: 'follow up',
  });
  transport.publishCaptures([]);
  await page.getByText('No matching captures.').waitFor();
  await page.getByRole('button', { name: 'Previous capture page' }).click();
  await transport.captureQueries.next();
  transport.publishCaptures([created]);

  await page.getByRole('button', { name: 'Edit capture' }).click();
  await page.getByLabel('Capture text').fill('Follow up with the west crew');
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
  await page.getByRole('button', { name: 'Retry capture change' }).click();
  const retry = await transport.captureWrites.next();
  assert.deepEqual(retry.args, promotion.args);
  retry.succeed([{ ...edited, revision: 3, promotedTaskId: 'internal-task-id' }]);
  const createdTask = await page.getByRole('link', { name: 'Open created task' }).getAttribute('href');
  assert.equal(createdTask, `#/tasks/${encodeURIComponent(promotion.args.command.taskPublicId)}`);
  await page.getByText('Promoted to task', { exact: true }).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Open promoted task' }).count(), 0);
  transport.publishCaptures([thought]);
  await page.getByRole('button', { name: 'Archive capture' }).click();
  const archive = await transport.captureWrites.next();
  assert.deepEqual(archive.args.command, { kind: 'capture.archive', publicId: thought.publicId, expectedRevision: 1 });
  archive.succeed([{ ...thought, archivedAt: 2, revision: 2 }]);
  await page.getByText('Capture archived.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Archive capture' }).count(), 0);
});

test('Inbox capture triage waits for its search page on reconnect and fences retries', { timeout: 60_000 }, async t => {
  const { page, transport } = await openDevelopment(t);
  await signIn(page);
  await transport.captureQueries.next();
  const original = capture('capture-reconnect', 'Searchable saved capture');
  transport.publishCaptures([original]);
  const region = page.getByRole('region', { name: 'Captures', exact: true });
  const button = name => region.getByRole('button', { name, exact: true });
  await region.getByLabel('Search captures').fill('Searchable');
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
  for (const name of ['Edit capture', 'Promote to task', 'Archive capture']) {
    assert.ok(await button(name).isDisabled(), name + ' must wait for the capture search response');
  }
  const time = region.locator('time');
  const firstConfirmation = await time.getAttribute('datetime');
  assert.ok(await region.getByText(original.body, { exact: true }).isVisible());
  assert.equal(transport.captureWrites.count, 0);
  transport.publishCaptures([original]);
  await button('Edit capture').click();
  // The confirmed page no longer needs its stale stamp.
  assert.ok(firstConfirmation);
  assert.equal(await time.count(), 0);
  await region.getByLabel('Capture text').fill('My reviewed edit');
  await button('Save changes').click();
  const write = await transport.captureWrites.next();
  write.fail();
  const retry = button('Retry capture change');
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
  assert.equal(await page.getByLabel('Capture text').count(), 0);
});

for (const touch of [false, true]) {
  test(`capture actions ${touch ? 'stay visible on touch' : 'reserve no row space for a mouse'} at a narrow window`, { timeout: 60_000 }, async t => {
    const { page, transport } = await openDevelopment(t, { touch, viewport: { width: 720, height: 640 } });
    await signIn(page);
    await transport.captureQueries.next();
    transport.publishCaptures([capture('layout', 'Idea: label the breaker panel')]);
    const region = page.getByRole('region', { name: 'Captures', exact: true });
    const row = region.getByRole('listitem').filter({ hasText: 'Idea: label the breaker panel' });
    const edit = row.getByRole('button', { name: 'Edit capture' });
    await edit.waitFor();
    // Sign-in leaves the pointer where its button was; park it so a row under that spot is not hovered.
    if (!touch) await page.mouse.move(0, 0);
    const body = await row.locator('.capture-body').boundingBox();
    const actions = await row.locator('.row-actions').boundingBox();
    const opacity = () => row.locator('.row-actions').evaluate(element => globalThis.getComputedStyle(element).opacity);
    if (touch) {
      // Touch has no hover: the actions are a visible row below the text with full targets.
      assert.equal(await opacity(), '1');
      assert.ok(actions.y >= body.y + body.height - 1, 'touch actions sit below the capture text');
      assert.ok((await edit.boundingBox()).height >= 44, 'touch actions keep a full target');
      await edit.tap();
    } else {
      // A mouse sees the actions only on hover or keyboard focus, floated over the row end.
      assert.equal(await opacity(), '0');
      assert.ok((await row.boundingBox()).height < body.height + 32, 'hidden actions leave no gap beneath the text');
      await edit.focus();
      assert.equal(await opacity(), '1');
      await region.getByLabel('Search captures').hover();
      await row.hover();
      assert.equal(await opacity(), '1');
      await edit.click();
    }
    await region.getByLabel('Capture text').waitFor();
  });
}

test('a capture moved off the page needs a fresh conflict read after reconnect', { timeout: 60_000 }, async t => {
  const { page, transport } = await openDevelopment(t);
  await signIn(page);
  await transport.captureQueries.next();
  const original = capture('moved', 'Inspection before reconnect');
  transport.publishCaptures([original]);
  const region = page.getByRole('region', { name: 'Captures', exact: true });
  await region.getByRole('button', { name: 'Edit capture' }).click();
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

test('capture conflict review keeps a newer body when the local edit only changed tags', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t);
  await signIn(page);
  await transport.captureQueries.next();
  const original = capture('crew', 'Meet at the east entrance');
  transport.publishCaptures([original]);
  await page.getByRole('button', { name: 'Edit capture' }).click();
  await page.getByLabel('Tags', { exact: true }).fill('handover');
  await page.getByRole('button', { name: 'Save changes' }).click();
  const first = await transport.captureWrites.next();
  const latest = { ...original, revision: 2, body: 'Meet at the west entrance', tags: ['site'] };
  transport.publishCaptures([latest]);
  first.fail({ code: 'REVISION_CONFLICT', currentRevision: 2 });
  const conflict = page.getByText('This capture changed elsewhere.', { exact: true }).locator('..');
  await conflict.getByText(latest.body, { exact: true }).waitFor();
  await conflict.getByText('site', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Use latest revision' }).click();
  assert.equal(await page.getByLabel('Capture text').evaluate(element => element.matches(':focus')), true);
  assert.equal(await page.getByLabel('Capture text').inputValue(), latest.body);
  assert.equal(await page.getByLabel('Tags', { exact: true }).inputValue(), 'handover');
  await page.getByRole('button', { name: 'Save changes' }).click();
  const revised = await transport.captureWrites.next();
  assert.deepEqual(revised.args.command, { kind: 'capture.update', publicId: original.publicId,
    expectedRevision: 2, body: latest.body, tags: ['handover'] });
  assert.notEqual(first.args.operationId, revised.args.operationId);
  revised.succeed([{ ...latest, revision: 3, tags: ['handover'] }]);
  await page.getByText('Capture updated.', { exact: true }).waitFor();
});

test('capture promotion keeps a whole character at the title limit and refreshes a suggested title after conflict', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t);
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

test('Capture pauses writes offline and resumes an unconfirmed write only for its signed-in owner', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/capture' });
  await signIn(page);
  const body = page.getByLabel('Capture text');
  const save = page.getByRole('button', { name: 'Save capture' });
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
  const retry = page.getByRole('button', { name: 'Retry capture change' });
  assert.equal(await retry.count(), 0);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();

  await signIn(page);
  await retry.click();
  const resumed = await transport.captureWrites.next();
  assert.deepEqual(resumed.args, write.args);
  resumed.succeed();
  await page.getByText('Capture saved.').waitFor();
  assert.equal(await body.inputValue(), '');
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
  await page.getByLabel('Capture text').fill('Keep this draft');
  await page.evaluate(() => globalThis.history.back());
  await page.getByRole('alert').getByText(/save or discard/i).waitFor();
  await page.waitForURL('**/#/capture');
  assert.equal(await page.getByLabel('Capture text').inputValue(), 'Keep this draft');
  await page.getByRole('button', { name: 'Discard capture draft' }).click();
  await page.evaluate(() => globalThis.history.back());
  await page.waitForURL('**/#/inbox');
  await page.getByRole('heading', { name: 'Inbox', exact: true, level: 1 }).waitFor();
  await page.evaluate(() => globalThis.history.forward());
  await page.waitForURL('**/#/capture');
  assert.equal(await page.getByLabel('Capture text').inputValue(), '');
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

const overviewToday = title => {
  const empty = { items: [], partial: false };
  return {
    planned: { items: [task('overview-task', title)], partial: false },
    focus: empty, overdue: empty, dueToday: empty, followUps: empty, unplanned: empty,
    briefing: 'Private briefing', needsReplan: true,
  };
};

test('Today shows an incomplete Focus section even when it has no visible tasks', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/today' });
  const reads = transport.controlOverviewReads();
  await signIn(page);
  (await reads['planning:getPreferences'].next()).respond({ timezone: 'UTC' });
  (await reads['calendar:list'].next()).respond({ blocks: [], events: [] });
  const agenda = await reads['agenda:today'].next();
  const summary = overviewToday('A planned task');
  const empty = { items: [], partial: false };
  const incomplete = { items: [], partial: true };
  const tasks = page.getByRole('region', { name: 'Tasks', exact: true });
  const focus = tasks.getByRole('heading', { name: 'Focus', exact: true });
  const partial = tasks.getByText('Only some tasks were checked.');
  const noTasks = tasks.getByText('No tasks for today.');

  agenda.respond({ ...summary, focus: incomplete, planned: empty });
  await partial.waitFor();
  assert.ok(await focus.isVisible());
  assert.ok(await noTasks.isHidden());

  agenda.respond({ ...summary, focus: incomplete });
  await tasks.getByRole('button', { name: 'A planned task' }).waitFor();
  assert.ok(await focus.isVisible());
  assert.ok(await partial.isVisible());

  agenda.respond({ ...summary, planned: empty });
  await noTasks.waitFor();
  assert.ok(await focus.isHidden());
  assert.ok(await partial.isHidden());
});

test('Today shows the original date of earlier planned work and opens its task', async t => {
  // Phones show the Tasks page here instead; the Today page is a desktop page.
  const { page, transport } = await openDevelopment(t, { hash: '#/today', viewport: { width: 1024, height: 760 } });
  const reads = transport.controlOverviewReads();
  await page.clock.setFixedTime(new Date('2027-01-01T12:00Z'));
  await signIn(page);
  (await reads['planning:getPreferences'].next()).respond({ timezone: 'America/Los_Angeles' });
  (await reads['calendar:list'].next()).respond({ blocks: [], events: [] });
  const agenda = await reads['agenda:today'].next();
  const empty = { items: [], partial: false };
  const summary = { ...overviewToday(''), planned: empty };
  const tasks = page.getByRole('region', { name: 'Tasks', exact: true });
  const heading = tasks.getByRole('heading', { name: 'Planned earlier' });
  const noTasks = tasks.getByText('No tasks for today.');
  const earlier = { ...task('earlier-review', 'Review the renewal'), plannedDate: '2026-12-31', status: 'ready' };

  agenda.respond(summary);
  await noTasks.waitFor();
  assert.ok(await heading.isHidden());
  agenda.respond({ ...summary, earlierPlanned: { items: [earlier], partial: true } });
  await heading.waitFor();
  const opener = tasks.getByRole('button', { name: earlier.title });
  const row = tasks.getByRole('listitem').filter({ has: page.getByRole('button', { name: earlier.title }) });
  const date = row.locator('time');
  assert.equal(await date.getAttribute('datetime'), earlier.plannedDate);
  assert.match(await date.innerText(), /Dec 31, 2026/);
  assert.ok(await tasks.getByText('Showing 1 task', { exact: true }).isVisible());
  await opener.click();
  const detailRead = await transport.taskRequested.next();
  assert.equal(detailRead.args.publicId, earlier.publicId);
  detailRead.respond(earlier);
  const detail = page.getByRole('region', { name: 'Task details' });
  assert.equal(await detail.getByLabel('Planned date', { exact: true }).inputValue(), earlier.plannedDate);
  await detail.getByRole('button', { name: 'Close task' }).click();
  await opener.waitFor();
  agenda.respond({ ...summary, earlierPlanned: empty });
  await noTasks.waitFor();
  assert.ok(await heading.isHidden());
});

test('Today pages earlier tasks with one agenda read and can return after an empty or failed page', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/today' });
  const reads = transport.controlOverviewReads();
  await signIn(page);
  (await reads['planning:getPreferences'].next()).respond({ timezone: 'UTC' });
  (await reads['calendar:list'].next()).respond({ blocks: [], events: [] });
  const pages = reads['agenda:today'];
  const first = await pages.next();
  assert.ok(!Object.hasOwn(first.args, 'earlierCursor'));
  const base = overviewToday('Keep today visible');
  const row = { ...task('older-1', 'Prepare prior estimate'), plannedDate: '2026-01-01' };
  const later = { ...task('older-9', 'Follow up prior estimate'), plannedDate: '2026-01-02' };
  const initial = { ...base, earlierPlanned: { items: [row], partial: true, nextCursor: 'after-eight' } };
  first.respond(initial);
  const tasks = page.getByRole('region', { name: 'Tasks', exact: true });
  const heading = tasks.getByRole('heading', { name: 'Planned earlier' });
  const pager = tasks.getByRole('navigation', { name: 'Earlier planned task pages' });
  const next = pager.getByRole('button', { name: 'Next page' });
  const previous = pager.getByRole('button', { name: 'Previous page' });
  await next.press('Enter');
  const second = await pages.next();
  assert.deepEqual(second.args, { ...first.args, earlierCursor: 'after-eight' });
  await first.removed();
  assert.ok(await tasks.getByRole('button', { name: base.planned.items[0].title }).isVisible());
  assert.ok(await heading.and(page.locator(':focus')).isVisible());
  assert.ok(await tasks.getByRole('button', { name: row.title }).isHidden());
  second.respond({ ...base, earlierPlanned: { items: [later], partial: false, nextCursor: null } });
  const opener = tasks.getByRole('button', { name: later.title });
  await opener.click();
  const detailRead = await transport.taskRequested.next();
  assert.equal(detailRead.args.publicId, later.publicId);
  detailRead.respond(later);
  await page.getByRole('region', { name: 'Task details' }).getByRole('button', { name: 'Close task' }).click();
  await opener.waitFor();
  assert.equal(pages.count, 2);
  second.respond({ ...base, earlierPlanned: { items: [], partial: false, nextCursor: null } });
  await tasks.getByText('No earlier planned tasks on this page.').waitFor();
  assert.ok(await next.isDisabled());
  await previous.press('Enter');
  const back = await pages.next();
  assert.deepEqual(back.args, first.args);
  back.respond(initial);
  await next.press('Enter');
  const retry = await pages.next();
  retry.fail('TEMPORARILY_UNAVAILABLE');
  await page.getByRole('alert').filter({ hasText: /previous page/i }).waitFor();
  assert.ok(await next.isDisabled());
  await previous.press('Enter');
  const recovered = await pages.next();
  assert.deepEqual(recovered.args, first.args);
  recovered.respond(initial);
  await tasks.getByRole('button', { name: row.title }).waitFor();
  assert.ok(await previous.isDisabled());
  assert.equal(reads['planning:getPreferences'].count, 1);
  assert.equal(reads['calendar:list'].count, 1);

  await next.press('Enter');
  (await pages.next()).respond({ ...base, earlierPlanned: { items: [later], partial: false, nextCursor: null } });
  await opener.waitFor();
  await page.clock.setFixedTime(new Date(first.args.asOf + 86_400_000));
  await page.evaluate(() => globalThis.window.dispatchEvent(new Event('focus')));
  const nextDay = await pages.next();
  assert.notEqual(nextDay.args.localDate, first.args.localDate);
  assert.ok(!Object.hasOwn(nextDay.args, 'earlierCursor'));
  nextDay.respond(initial);
  await tasks.getByRole('button', { name: row.title }).waitFor();
  assert.ok(await previous.isDisabled());
});

test('Today identifies tasks needing schedule review and opens the selected task', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/today' });
  const reads = transport.controlOverviewReads();
  await signIn(page);
  (await reads['planning:getPreferences'].next()).respond({ timezone: 'UTC' });
  (await reads['calendar:list'].next()).respond({ blocks: [], events: [] });
  const agenda = await reads['agenda:today'].next();
  const summary = overviewToday('Unrelated planned task');
  const today = page.getByRole('region', { name: 'Today', exact: true });
  const notice = today.getByRole('status').filter({ hasText: 'Your schedule needs review.' });
  const list = today.getByRole('list', { name: 'Tasks needing schedule review' });
  const additional = today.getByText(/additional schedule changes/i);
  const item = { publicId: 'review/task', title: 'Revise the handoff time' };

  agenda.respond(summary);
  await notice.waitFor();
  assert.equal(await list.count(), 0);
  agenda.respond({ ...summary, reviewTasks: { items: [item], partial: true } });
  const affected = list.getByRole('button', { name: item.title, exact: true });
  await affected.waitFor();
  assert.equal(await list.getByRole('button').count(), 1);
  assert.ok(await additional.isVisible());
  agenda.respond({ ...summary, reviewTasks: { items: [], partial: false } });
  await list.waitFor({ state: 'hidden' });
  assert.ok(await notice.isVisible());
  assert.ok(await additional.isHidden());
  agenda.respond({ ...summary, reviewTasks: { items: [item], partial: false } });
  await affected.press('Enter');
  const requested = await transport.taskRequested.next();
  assert.equal(requested.args.publicId, 'review/task');
  requested.respond(task(item.publicId, item.title));
  const detail = page.getByRole('region', { name: 'Task details' });
  assert.equal(await detail.getByLabel('Title', { exact: true }).inputValue(), item.title);
});

for (const [view, mainPath, deniedPath] of [
  ['Today', 'agenda:today', 'calendar:list'],
  ['Upcoming', 'agenda:upcomingPage', 'planning:getPreferences'],
  ['Waiting', 'tasks:list', 'tasks:list'],
]) {
  test(`${view} retains confirmed overview data through reconnect and clears it on workspace denial`, { timeout: 60_000 }, async t => {
    const { page, transport } = await openDevelopment(t, { hash: '#/' + view.toLowerCase() });
    const reads = transport.controlOverviewReads();
    const title = 'Confirmed ' + view + ' task';
    const region = page.getByRole('region', { name: view, exact: true });
    const row = region.getByRole('button', { name: title, exact: true });
    const freshness = region.getByRole('status').filter({ hasText: /last confirmed/i });
    const schedule = { blocks: [], events: [{ publicId: 'event', startAt: 1000, endAt: 2000,
      title: 'Private meeting', allDay: false }], outlookMayBeStale: true };
    function result(query, name) {
      if (view === 'Today') return { ...overviewToday(name), reviewTasks: {
        items: [{ publicId: 'changed', title: 'Private affected task' }], partial: false,
      } };
      if (view === 'Upcoming') return { nextCursor: null, items: [{ kind: 'planned', date: query.args.from,
        publicId: 'overview-task', title: name }] };
      return { page: [task('overview-task', name, 'waiting')], isDone: true, continueCursor: 'end' };
    }
    await signIn(page);
    const preferences = await reads['planning:getPreferences'].next();
    preferences.respond({ timezone: 'UTC' });
    const initial = await reads[mainPath].next();
    initial.respond(result(initial, title));
    if (view === 'Today') {
      (await reads['calendar:list'].next()).respond(schedule);
      await region.getByText('Private meeting').waitFor();
    }
    await row.waitFor();
    await page.context().setOffline(true);
    await page.getByText('Offline. Task changes are paused.').waitFor();
    await freshness.waitFor();
    const confirmed = await freshness.locator('time').getAttribute('datetime');
    assert.ok(await row.isVisible());
    await [...transport.sockets][0].disconnect();
    await page.context().setOffline(false);
    const recheckedPrefs = await reads['planning:getPreferences'].next();
    const rechecked = await reads[mainPath].next();
    const recheckedSchedule = view === 'Today' ? await reads['calendar:list'].next() : undefined;
    assert.deepEqual(rechecked.args, initial.args);
    await page.getByText('Offline. Task changes are paused.').waitFor({ state: 'hidden' });
    assert.equal(await freshness.locator('time').getAttribute('datetime'), confirmed);
    assert.ok(await row.isVisible());
    if (view === 'Today') assert.ok(await region.getByRole('button', { name: 'Private affected task' }).isVisible());
    recheckedPrefs.respond({ timezone: 'UTC' });
    rechecked.respond(result(rechecked, title));
    if (recheckedSchedule) {
      await region.getByText('Private meeting').waitFor();
      assert.ok(await freshness.isVisible(), 'schedule still needs a fresh server reply');
      recheckedSchedule.respond(schedule);
    }
    await freshness.waitFor({ state: 'hidden' });
    rechecked.respond(result(rechecked, 'Revised ' + title));
    await region.getByRole('button', { name: 'Revised ' + title }).waitFor();
    await [...transport.sockets][0].disconnect();
    const restored = {
      'planning:getPreferences': await reads['planning:getPreferences'].next(),
      [mainPath]: await reads[mainPath].next(),
    };
    if (view === 'Today') restored['calendar:list'] = await reads['calendar:list'].next();
    await freshness.waitFor();
    restored[deniedPath].fail(deniedPath === 'tasks:list' ? 'FORBIDDEN' : 'WORKSPACE_UNAVAILABLE');
    restored[mainPath].respond(result(restored[mainPath], 'Late private task'));
    await page.getByRole('alert').filter({ hasText: /workspace/i }).waitFor();
    for (const query of Object.values(restored)) await query.removed();
    assert.doesNotMatch(await page.locator('body').innerText(), /Confirmed .* task|Late private task|Private affected task|Private briefing|schedule needs review|Private meeting|Outlook availability may be out of date/i);
    assert.equal(reads[mainPath].count, 3, 'each socket subscribed to the active view once');
  });
}

test('Today refreshes when a timed deadline hidden by the preview limit becomes overdue', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/today' });
  const reads = transport.controlOverviewReads();
  const at = new Date(Math.floor(Date.now() / 60_000) * 60_000);
  await page.clock.setFixedTime(at);
  await signIn(page);
  (await reads['planning:getPreferences'].next()).respond({ timezone: 'UTC' });
  const initial = await reads['agenda:today'].next();
  const cutoff = initial.args.asOf;
  const dueToday = { partial: true, items: Array.from({ length: 8 }, (_, n) => ({
    ...task('priority-' + n, 'Date-only deadline ' + n), deadline: { kind: 'date', date: initial.args.localDate },
  })) };
  const snapshot = { ...overviewToday('Visible task'), dueToday };
  initial.respond({ ...snapshot, nextDeadlineAt: cutoff });
  (await reads['calendar:list'].next()).respond({ blocks: [], events: [] });
  await page.getByText('Showing 8 tasks', { exact: true }).waitFor();
  await page.clock.setFixedTime(new Date(cutoff + 1));
  await page.evaluate(() => globalThis.window.dispatchEvent(new Event('focus')));
  const refreshed = await reads['agenda:today'].next();
  assert.equal(refreshed.args.localDate, initial.args.localDate);
  assert.equal(refreshed.args.asOf, cutoff + 1);
  refreshed.respond({ ...snapshot, overdue: { partial: false, items: [task('timed', 'Call dispatch')] } });
  await page.getByRole('heading', { name: 'Overdue', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Call dispatch', exact: true }).waitFor();
  assert.equal(reads['calendar:list'].count, 1);
});

test('returning to Today waits for a fresh reply before presenting a cached SDK result', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/today' });
  const reads = transport.controlOverviewReads();
  await signIn(page);
  (await reads['planning:getPreferences'].next()).respond({ timezone: 'UTC' });
  const value = overviewToday('Original summary');
  (await reads['agenda:today'].next()).respond(value);
  (await reads['calendar:list'].next()).respond({ blocks: [], events: [] });
  const region = page.getByRole('region', { name: 'Today', exact: true });
  const summary = region.getByRole('button', { name: 'Original summary' });
  await summary.waitFor();
  for (const offline of [true, false]) {
    const resume = [...transport.sockets][0].holdResponses();
    await page.context().setOffline(offline);
    await openRoute(page, 'Waiting');
    await page.getByRole('heading', { name: 'Waiting', exact: true }).waitFor();
    await openRoute(page, 'Today');
    const again = await reads['agenda:today'].next();
    const schedule = await reads['calendar:list'].next();
    // Allow the already-scheduled SDK callback to deliver its local value.
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
    assert.equal(await summary.count(), 0, 'a local replay has no confirmation for the newly opened view');
    assert.doesNotMatch(await region.innerText(), /last confirmed|Private briefing/i);
    await page.context().setOffline(false);
    resume();
    again.respond(value);
    schedule.respond({ blocks: [], events: [] });
    await summary.waitFor();
  }
  assert.equal(reads['planning:getPreferences'].count, 1, 'the active preferences subscription survived every route change');
});

test('Today rechecks an elapsed deadline before confirming an unchanged reconnect reply', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/today' });
  const reads = transport.controlOverviewReads();
  const start = new Date('2026-11-27T12:00:00Z');
  await page.clock.setFixedTime(start);
  await signIn(page);
  const preferences = { timezone: 'UTC' };
  const calendar = { blocks: [], events: [] };
  (await reads['planning:getPreferences'].next()).respond(preferences);
  const initial = await reads['agenda:today'].next();
  const cutoff = +start + 60_000;
  const due = { ...task('cutoff', 'Deadline during disconnection'), deadline: { kind: 'instant', at: cutoff } };
  const before = { ...overviewToday('Still planned'), nextDeadlineAt: cutoff, dueToday: { items: [due], partial: false } };
  initial.respond(before);
  (await reads['calendar:list'].next()).respond(calendar);
  const region = page.getByRole('region', { name: 'Today', exact: true });
  await region.getByRole('heading', { name: 'Due today' }).waitFor();
  await page.context().setOffline(true);
  const stamp = region.getByRole('status').locator('time');
  const confirmed = await stamp.getAttribute('datetime');
  // A sleeping tab can miss every focus/interval tick during this outage.
  await page.clock.setFixedTime(new Date(cutoff + 1));
  await [...transport.sockets][0].disconnect();
  await page.context().setOffline(false);
  const restored = await reads['agenda:today'].next();
  assert.equal(restored.args.asOf, initial.args.asOf);
  (await reads['planning:getPreferences'].next()).respond(preferences);
  (await reads['calendar:list'].next()).respond(calendar);
  restored.respond(before);
  const current = await reads['agenda:today'].next();
  assert.equal(current.args.asOf, cutoff + 1);
  assert.equal(await stamp.getAttribute('datetime'), confirmed);
  const after = { ...before };
  delete after.nextDeadlineAt;
  current.respond({ ...after, dueToday: { items: [], partial: false }, overdue: { items: [due], partial: false } });
  await region.getByRole('heading', { name: 'Overdue' }).waitFor();
  await stamp.waitFor({ state: 'hidden' });
});

test('Today keeps the confirmed summary and timestamp when a refresh fails and accepts a later server update', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/today' });
  const reads = transport.controlOverviewReads();
  await signIn(page);
  (await reads['planning:getPreferences'].next()).respond({ timezone: 'UTC' });
  const agenda = await reads['agenda:today'].next();
  const schedule = await reads['calendar:list'].next();
  agenda.respond(overviewToday('Last successful summary'));
  schedule.respond({ blocks: [], events: [] });
  const region = page.getByRole('region', { name: 'Today', exact: true });
  const row = region.getByRole('button', { name: 'Last successful summary' });
  await row.waitFor();
  await page.context().setOffline(true);
  const stamp = region.getByRole('status').locator('time');
  const confirmed = await stamp.getAttribute('datetime');
  await page.context().setOffline(false);
  await stamp.waitFor({ state: 'hidden' });
  agenda.fail('TEMPORARY_READ_FAILURE');
  await region.getByRole('alert').filter({ hasText: /could not load tasks/i }).waitFor();
  assert.ok(await row.isVisible());
  assert.ok(await region.getByText('Private briefing').isVisible());
  assert.equal(await stamp.getAttribute('datetime'), confirmed);
  assert.doesNotMatch(await region.innerText(), /checking for updates/i);
  assert.match(await region.innerText(), /reload this page to try again/i);
  agenda.respond(overviewToday('Recovered summary'));
  await region.getByRole('button', { name: 'Recovered summary' }).waitFor();
  await stamp.waitFor({ state: 'hidden' });
  assert.equal(await region.getByRole('alert').count(), 0);
  assert.equal(reads['agenda:today'].count, 1);
  agenda.fail('TEMPORARY_READ_FAILURE');
  await region.getByRole('alert').waitFor();
  await page.reload();
  await signIn(page);
  (await reads['planning:getPreferences'].next()).respond({ timezone: 'UTC' });
  const retried = await reads['agenda:today'].next();
  assert.ok(await region.getByText('Private briefing').isHidden());
  retried.respond(overviewToday('Summary after reload'));
  await region.getByRole('button', { name: 'Summary after reload' }).waitFor();
});

test('Today shows Outlook availability for both private and titled schedule entries', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/today' });
  const reads = transport.controlOverviewReads();
  await signIn(page);
  (await reads['planning:getPreferences'].next()).respond({ timezone: 'UTC' });
  const schedule = await reads['calendar:list'].next();
  const start = Date.parse(schedule.args.localDate + 'T00:00Z');
  const statuses = [
    ['free', 'Free'], ['tentative', 'Tentative'], ['busy', 'Busy'], ['out_of_office', 'Out of office'],
    ['working_elsewhere', 'Working elsewhere'], ['unknown', 'Availability unknown'],
  ];
  schedule.respond({ blocks: [], events: statuses.flatMap(([availability], index) => {
    const base = { availability, startAt: start + index * 3600000, endAt: start + (index + 1) * 3600000, allDay: false };
    return [{ ...base, publicId: 'private-' + index }, { ...base, publicId: 'named-' + index, title: 'Event ' + index }];
  }) });
  const timeline = page.getByRole('region', { name: 'Schedule' });
  for (const [index, [, label]] of statuses.entries()) {
    await timeline.getByText(label, { exact: true }).waitFor();
    const named = timeline.getByRole('listitem').filter({ has: page.getByText('Event ' + index, { exact: true }) });
    assert.ok((await named.innerText()).includes(label), 'named event shows ' + label);
  }
});

test('Today and Upcoming distinguish both occurrences of a repeated local time', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/today' });
  const reads = transport.controlOverviewReads();
  const date = '2027-11-07';
  const first = Date.parse(date + 'T06:30Z');
  const second = Date.parse(date + 'T07:30Z');
  await page.clock.setFixedTime(new Date(first));
  await signIn(page);
  (await reads['planning:getPreferences'].next()).respond({ timezone: 'America/Chicago' });
  const schedule = await reads['calendar:list'].next();
  assert.equal(schedule.args.localDate, date);
  schedule.respond({ events: [], blocks: [{ publicId: 'handover', title: 'Shift handover', startAt: first, endAt: second }] });
  const handover = page.getByRole('region', { name: 'Schedule' }).getByRole('listitem').filter({ hasText: 'Shift handover' });
  assert.match(await handover.innerText(), /1:30 AM GMT-5 – 1:30 AM GMT-6/);

  await openRoute(page, 'Upcoming');
  (await reads['agenda:upcomingPage'].next()).respond({ nextCursor: null, items: [first, second].map((at, index) => ({
    kind: 'reminder', date, at, publicId: 'bell-' + index, title: 'Bell ' + index,
  })) });
  const items = page.getByRole('group', { name: 'Upcoming items' }).getByRole('listitem');
  assert.match(await items.filter({ hasText: 'Bell 0' }).innerText(), /1:30 AM GMT-5/);
  assert.match(await items.filter({ hasText: 'Bell 1' }).innerText(), /1:30 AM GMT-6/);
});

test('Today clears confirmed tasks and schedule when the timezone or local day changes', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/today' });
  const reads = transport.controlOverviewReads();
  await page.clock.setFixedTime(new Date('2026-11-28T07:59:59Z'));
  await signIn(page);
  const preferences = await reads['planning:getPreferences'].next();
  preferences.respond({ timezone: 'UTC' });
  const region = page.getByRole('region', { name: 'Today', exact: true });
  for (const [timezone, localDate] of [
    ['UTC', '2026-11-28'], ['America/Los_Angeles', '2026-11-27'], ['America/Los_Angeles', '2026-11-28'],
  ]) {
    const agenda = await reads['agenda:today'].next();
    const schedule = await reads['calendar:list'].next();
    assert.equal(agenda.args.localDate, localDate);
    assert.equal(agenda.args.timezone, timezone);
    assert.equal(schedule.args.localDate, localDate);
    assert.equal(schedule.args.timezone, timezone);
    assert.doesNotMatch(await region.innerText(), /Scoped task|Private briefing|schedule needs review|Scoped meeting/i);
    agenda.respond(overviewToday('Scoped task'));
    schedule.respond({ events: [], blocks: [{ publicId: 'scope-block', startAt: 1000, endAt: 2000, title: 'Scoped meeting' }] });
    await region.getByText('Scoped task').waitFor();
    await region.getByText('Scoped meeting').waitFor();
    if (timezone === 'UTC') preferences.respond({ timezone: 'America/Los_Angeles' });
    else if (localDate === '2026-11-27') {
      await page.clock.setFixedTime(new Date('2026-11-28T08:00:01Z'));
      await page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
    }
  }
  assert.equal(reads['planning:getPreferences'].count, 1);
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
  const { page } = await openDevelopment(t, { hash: '', viewport: { width: 390, height: 844 } });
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
  await snap('dot');
  // Its last row opens the matching page of Settings, and Back shows the Settings list.
  await page.getByRole('link', { name: /^What Dot may do on its own/ }).click();
  await page.getByRole('heading', { level: 1, name: 'What Dot may do on its own', exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, '#/settings');
  await page.getByRole('button', { name: 'Back to Settings', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: 'Settings', exact: true }).waitFor();
  assert.equal(await page.getByRole('group', { name: 'Theme' }).getByRole('button', { pressed: true }).count(), 1);
  for (const name of ['Linear', 'GitHub', 'Outlook calendar', 'Agent access', 'Workspaces', 'Backup and restore']) {
    assert.equal(await page.getByRole('button', { name, exact: true }).count(), 1, name);
  }
  assert.equal(await page.getByRole('link', { name: 'Activity', exact: true }).getAttribute('href'), '#/activity');
  // The app's own sign-out control sits at the foot, with the release version.
  assert.match(await page.locator('.settings-version').textContent(), /^Klaxon Planner \d+\.\d+\.\d+$/);
  assert.equal(await page.locator('.settings-foot').getByRole('button', { name: 'Sign out', exact: true }).count(), 1);
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390, 'Settings');
  await snap('settings');
  // The back button closes what is open before it leaves a page: a Settings page, then the More sheet.
  await page.getByRole('button', { name: 'Linear', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: 'Linear', exact: true }).waitFor();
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
  const { page } = await openDevelopment(t, { hash: '', viewport: { width: 390, height: 844 } });
  await signIn(page);
  const bar = page.getByRole('navigation', { name: 'Planner', exact: true });
  await bar.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('region', { name: 'More' }).getByRole('link', { name: 'Reminders', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: 'Reminders', exact: true }).waitFor();
  await page.getByRole('textbox', { name: 'Remind me to' }).fill('Call the plumber');
  await page.getByRole('button', { name: 'More options' }).click();
  const sheet = page.getByRole('dialog', { name: 'New reminder' });
  await sheet.getByRole('textbox', { name: 'Title' }).fill('Call the plumber today');
  // Landscape on a wide phone is wider than the phone layout's limit.
  await page.setViewportSize({ width: 900, height: 420 });
  await page.waitForTimeout(300);
  assert.equal(await sheet.getByRole('textbox', { name: 'Title' }).inputValue(), 'Call the plumber today');
  assert.equal(await page.locator('.k-pagehead').count(), 0);
  // Once the draft is gone the desktop page takes over.
  await sheet.getByRole('button', { name: 'Cancel' }).click();
  await page.locator('.k-pagehead').waitFor();
  assert.equal(await page.getByRole('dialog', { name: 'New reminder' }).count(), 0);
  // Without unsaved work the swap is immediate, both ways.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.k-pagehead').waitFor({ state: 'detached' });
  await page.setViewportSize({ width: 900, height: 420 });
  await page.locator('.k-pagehead').waitFor();
});

test('Today preserves its place around task details', { timeout: 120_000 }, async t => {
  // Phones show the Tasks page here instead; the Today page is a desktop page.
  const { page, transport } = await openDevelopment(t, { hash: '#/today', viewport: { width: 1024, height: 760 } });
  await signIn(page);
  await page.getByRole('heading', { name: 'Today', exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, '#/today');
  const today = await transport.agendaRequested.next();
  assert.equal(today.args.workspaceId, 'personal-workspace');
  assert.equal(today.args.timezone, 'UTC');
  const planned = { ...task('planned/today', 'Review the planned checklist'), plannedDate: today.args.localDate };
  const due = { ...task('due-today', 'Submit today’s report'), deadline: { kind: 'date', date: today.args.localDate } };
  today.respond({ planned: [planned], dueToday: [due] });

  const detail = page.getByRole('region', { name: 'Task details' });
  for (const item of [planned, due]) {
    await page.getByText(item.title, { exact: true }).click();
    const requested = await transport.taskRequested.next();
    assert.equal(requested.args.publicId, item.publicId);
    requested.respond(item);
    assert.equal(await detail.getByLabel('Title', { exact: true }).inputValue(), item.title);
    await detail.getByRole('button', { name: 'Close task' }).click();
    await page.waitForURL('**/#/today');
  }
});

test('Upcoming shows its selected week and opens planned task details from a direct route', { timeout: 120_000 }, async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/upcoming' });
  await signIn(page);
  await page.getByRole('heading', { name: 'Upcoming', exact: true }).waitFor();
  const upcoming = await transport.upcomingRequested.next();
  const original = task('fleet/check', 'Check the fleet');
  upcoming.respond([{ kind: 'planned', publicId: original.publicId, title: original.title, date: upcoming.args.from }]);
  await page.getByRole('button', { name: original.title }).click();
  const requested = await transport.taskRequested.next();
  assert.equal(requested.args.publicId, original.publicId);
  requested.respond(original);
  const detail = page.getByRole('region', { name: 'Task details' });
  assert.equal(await detail.getByLabel('Title', { exact: true }).inputValue(), original.title);
  await detail.getByRole('button', { name: 'Close task' }).click();
  await page.waitForURL('**/#/upcoming');
  assert.equal(await page.getByRole('button', { name: original.title }).count(), 1);

  await page.getByRole('button', { name: 'Next week' }).click();
  const next = await transport.upcomingRequested.next();
  assert.equal(Date.parse(next.args.from) - Date.parse(upcoming.args.from), 7 * 86_400_000);
  next.respond([]);
  await page.getByText('Nothing planned or due this week.').waitFor();
});

test('Upcoming pages commitments without a planned date across weeks and returns to the task opener', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/upcoming' });
  const reads = transport.controlOverviewReads();
  await signIn(page);
  const preferences = await reads['planning:getPreferences'].next();
  preferences.respond({ timezone: 'UTC' });
  const weeks = reads['agenda:upcomingPage'];
  const firstWeek = await weeks.next();
  firstWeek.respond({ items: [], nextCursor: null });
  const upcoming = page.getByRole('region', { name: 'Upcoming', exact: true });
  await upcoming.getByRole('button', { name: 'Next week' }).click();
  const selectedWeek = await weeks.next();
  selectedWeek.respond({ items: [], nextCursor: 'selected-week-page-two' });
  const pager = upcoming.getByRole('navigation', { name: 'Upcoming item pages' });
  await pager.getByRole('button', { name: 'Next page' }).click();
  const weekPageTwo = await weeks.next();
  weekPageTwo.respond({ items: [], nextCursor: null });
  const views = upcoming.getByRole('navigation', { name: 'Upcoming views' });
  const undated = views.getByRole('button', { name: 'Without a planned date', exact: true });
  await undated.click();
  await weekPageTwo.removed();
  await preferences.removed();
  const pages = reads['agenda:unplannedCommitments'];
  const first = await pages.next();
  assert.deepEqual(first.args, { workspaceId: selectedWeek.args.workspaceId, cursor: null });
  assert.equal(await upcoming.getByRole('navigation', { name: 'Upcoming weeks' }).count(), 0);
  assert.equal(await undated.getAttribute('aria-pressed'), 'true');
  await upcoming.getByText(/across all weeks/i).waitFor();
  first.respond({ items: [{ publicId: 'r1', title: 'First commitment', status: 'ready' }], nextCursor: 'more-undated' });
  await upcoming.getByText('Ready', { exact: true }).waitFor();
  await pager.getByRole('button', { name: 'Next page' }).click();
  const second = await pages.next();
  assert.equal(second.args.cursor, 'more-undated');
  const original = task('fleet/check', 'Ongoing inspection', 'in_progress');
  second.respond({ items: [original], nextCursor: null });
  await upcoming.getByText('In progress', { exact: true }).waitFor();
  const opener = upcoming.getByRole('button', { name: original.title, exact: true });
  await page.keyboard.press('Tab');
  assert.ok(await opener.evaluate(el => el === globalThis.document.activeElement));
  await opener.click();
  const request = await transport.taskRequested.next();
  assert.equal(request.args.publicId, original.publicId);
  request.respond(original);
  const detail = page.getByRole('region', { name: 'Task details' });
  await detail.getByRole('button', { name: 'Close task' }).click();
  await page.waitForFunction(title => globalThis.document.activeElement?.textContent === title, original.title);
  assert.equal(await undated.getAttribute('aria-pressed'), 'true');
  await pager.getByText('Page 2').waitFor();
  second.respond({ items: [], nextCursor: null });
  await upcoming.getByText('No tasks on this page.').waitFor();
  await views.getByRole('button', { name: 'By week', exact: true }).click();
  await second.removed();
  (await reads['planning:getPreferences'].next()).respond({ timezone: 'UTC' });
  const resumed = await weeks.next();
  assert.deepEqual(resumed.args, weekPageTwo.args);
  resumed.respond({ items: [], nextCursor: null });
  await upcoming.getByText('No upcoming items on this page.').waitFor();
  await pager.getByText('Page 2').waitFor();
  await undated.click();
  const restored = await pages.next();
  assert.deepEqual(restored.args, second.args);
  restored.respond({ items: [], nextCursor: null });
  await pager.getByRole('button', { name: 'Previous page' }).click();
  const back = await pages.next();
  assert.deepEqual(back.args, first.args);
  back.respond({ items: [], nextCursor: null });
  await upcoming.getByText('No commitments without a planned date.').waitFor();
});

for (const unplanned of [false, true]) {
  const mode = unplanned ? 'Without a planned date' : 'By week';
  test('Upcoming can recover a failed second page after returning to ' + mode, async t => {
    const { page, transport } = await openDevelopment(t, { hash: '#/upcoming' });
    const reads = transport.controlOverviewReads();
    await signIn(page);
    const zone = reads['planning:getPreferences'];
    (await zone.next()).respond({ timezone: 'UTC' });
    const weeks = reads['agenda:upcomingPage'];
    const undated = reads['agenda:unplannedCommitments'];
    const pages = unplanned ? undated : weeks;
    const overview = page.getByRole('region', { name: 'Upcoming', exact: true });
    const views = overview.getByRole('navigation', { name: 'Upcoming views' });
    const byWeek = views.getByRole('button', { name: 'By week', exact: true });
    const withoutDate = views.getByRole('button', { name: 'Without a planned date', exact: true });
    if (unplanned) {
      (await weeks.next()).respond({ items: [], nextCursor: null });
      await withoutDate.click();
    }
    const first = await pages.next();
    const result = { items: [], nextCursor: 'next-commitments' };
    first.respond(result);
    const pager = overview.getByRole('navigation', { name: 'Upcoming item pages' });
    const next = pager.getByRole('button', { name: 'Next page' });
    await next.click();
    const second = await pages.next();
    second.respond({ items: [], nextCursor: null });
    await pager.getByText('Page 2').waitFor();

    if (unplanned) {
      await byWeek.click();
      (await zone.next()).respond({ timezone: 'UTC' });
      (await weeks.next()).respond({ items: [], nextCursor: null });
      await withoutDate.click();
    } else {
      await withoutDate.click();
      (await undated.next()).respond({ items: [], nextCursor: null });
      await byWeek.click();
      (await zone.next()).respond({ timezone: 'UTC' });
    }
    const resumed = await pages.next();
    assert.deepEqual(resumed.args, second.args);
    resumed.fail('TEMPORARILY_UNAVAILABLE');
    const alert = overview.getByRole('alert');
    await alert.waitFor();
    assert.equal(await pager.count(), 1);
    assert.match(await alert.innerText(), /previous page/i);
    assert.ok(await next.isDisabled());
    const back = pager.getByRole('button', { name: 'Previous page' });
    await back.focus();
    await page.keyboard.press('Enter');
    const retryFirst = await pages.next();
    assert.deepEqual(retryFirst.args, first.args);
    retryFirst.respond(result);
    await next.click();
    const retrySecond = await pages.next();
    assert.deepEqual(retrySecond.args, second.args);
    retrySecond.respond({ items: [], nextCursor: null });
    await pager.getByText('Page 2').waitFor();
    assert.equal(await alert.count(), 0);
  });
}

test('Upcoming resets the item page when its date range or timezone changes', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/upcoming' });
  const reads = transport.controlOverviewReads();
  await signIn(page);
  const preferences = await reads['planning:getPreferences'].next();
  preferences.respond({ timezone: 'UTC' });
  const pages = reads['agenda:upcomingPage'];
  const upcoming = page.getByRole('region', { name: 'Upcoming', exact: true });
  const pager = upcoming.getByRole('navigation', { name: 'Upcoming item pages' });
  const first = await pages.next();
  const row = (title, date) => ({ kind: 'planned', publicId: title, title, date });
  first.respond({ items: [row('Prepare report', first.args.from)], nextCursor: 'after-first' });
  await pager.getByRole('button', { name: 'Next page' }).click({ timeout: 3000 });
  const second = await pages.next();
  assert.equal(second.args.cursor, 'after-first');
  second.respond({ items: [row('Send report', first.args.from)], nextCursor: null });
  await upcoming.getByRole('button', { name: 'Send report' }).waitFor();
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => globalThis.document.activeElement?.textContent?.trim()), 'Send report');
  await upcoming.getByRole('button', { name: 'Next week' }).click();
  const nextWeek = await pages.next();
  assert.equal(nextWeek.args.cursor, null);
  assert.notEqual(nextWeek.args.from, first.args.from);
  nextWeek.respond({ items: [row('Next inspection', nextWeek.args.from)], nextCursor: 'different-week' });
  await pager.getByRole('button', { name: 'Next page' }).click();
  const lastPage = await pages.next();
  assert.equal(lastPage.args.cursor, 'different-week');
  lastPage.respond({ items: [], nextCursor: null });
  await upcoming.getByText('No upcoming items on this page.').waitFor();
  assert.ok(await pager.getByRole('button', { name: 'Previous page' }).isEnabled());
  preferences.respond({ timezone: 'America/Chicago' });
  const shifted = await pages.next();
  assert.equal(shifted.args.timezone, 'America/Chicago');
  assert.equal(shifted.args.cursor, null);
  shifted.respond({ items: [row('New local week', shifted.args.from)], nextCursor: null });
  await upcoming.getByRole('button', { name: 'New local week' }).waitFor();
  assert.equal(await pager.count(), 0);
});

test('Upcoming rechecks undated commitments on reconnect and clears them on workspace denial', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/upcoming' });
  const reads = transport.controlOverviewReads();
  await signIn(page);
  (await reads['planning:getPreferences'].next()).respond({ timezone: 'UTC' });
  (await reads['agenda:upcomingPage'].next()).respond({ items: [], nextCursor: null });
  const upcoming = page.getByRole('region', { name: 'Upcoming', exact: true });
  await upcoming.getByRole('button', { name: 'Without a planned date' }).click();
  const pages = reads['agenda:unplannedCommitments'];
  const first = await pages.next();
  const title = 'Inspect the private fixture';
  first.respond({ items: [{ publicId: 'inspection', title, status: 'ready' }], nextCursor: null });
  const row = upcoming.getByRole('button', { name: title, exact: true });
  await row.waitFor();
  await page.context().setOffline(true);
  const freshness = upcoming.getByRole('status').filter({ hasText: /Last confirmed/ });
  await freshness.waitFor();
  assert.ok(await row.isVisible());
  await [...transport.sockets][0].disconnect();
  await page.context().setOffline(false);
  const resumed = await pages.next();
  assert.deepEqual(resumed.args, first.args);
  await page.getByText('Offline. Task changes are paused.').waitFor({ state: 'hidden' });
  assert.ok(await freshness.isVisible());
  resumed.fail('WORKSPACE_UNAVAILABLE');
  await page.getByRole('alert').filter({ hasText: /workspace/i }).waitFor();
  await resumed.removed();
  assert.equal(await page.getByText(title, { exact: true }).count(), 0);
  assert.equal(reads['agenda:upcomingPage'].count, 1);
  assert.equal(reads['planning:getPreferences'].count, 1);
});

test('Waiting can return to the previous page after a failed read using the keyboard', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/waiting' });
  const reads = transport.controlOverviewReads();
  await signIn(page);
  (await reads['planning:getPreferences'].next()).respond({ timezone: 'UTC' });
  const pages = reads['tasks:list'];
  const first = await pages.next();
  const row = task('waiting-for-estimate', 'Follow up on estimate', 'waiting');
  const firstPage = { page: [row], isDone: false, continueCursor: 'after-estimate' };
  first.respond(firstPage);
  const pager = page.getByRole('navigation', { name: 'Waiting task pages' });
  const next = pager.getByRole('button', { name: 'Next page' });
  await next.focus();
  await page.keyboard.press('Enter');
  const second = await pages.next();
  assert.equal(second.args.paginationOpts.cursor, 'after-estimate');
  second.fail('TEMPORARILY_UNAVAILABLE');
  await page.getByRole('alert').filter({ hasText: 'Could not load waiting' }).waitFor();
  assert.equal(await pager.count(), 1);
  assert.ok(await next.isDisabled());
  await page.keyboard.press('Tab');
  const previous = pager.getByRole('button', { name: 'Previous page' });
  assert.equal(await previous.evaluate(button => button === button.ownerDocument.activeElement), true);
  await page.keyboard.press('Enter');
  const back = await pages.next();
  assert.deepEqual(back.args, first.args);
  back.respond(firstPage);
  await page.getByRole('button', { name: row.title }).waitFor();
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => globalThis.document.activeElement?.textContent?.trim()), row.title);
  assert.equal(await page.getByRole('alert').count(), 0);
  await next.focus();
  await page.keyboard.press('Enter');
  const retry = await pages.next();
  assert.deepEqual(retry.args, second.args);
  const later = task('waiting-for-delivery', 'Check delivery date', 'waiting');
  retry.respond({ page: [later], isDone: true, continueCursor: '' });
  await page.getByRole('button', { name: later.title }).waitFor();
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => globalThis.document.activeElement?.textContent?.trim()), later.title);
  assert.ok(await next.isDisabled());
});

test('Waiting is reachable from More and opens a task with its follow-up context', { timeout: 120_000 }, async t => {
  // The phone Tasks page, with its own Waiting tab, is covered in phone-pages.test.mjs.
  const { page, transport } = await openDevelopment(t, { hash: '#/capture', viewport: { width: 1024, height: 760 } });
  await signIn(page);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('link', { name: 'Tasks', exact: true }).click();
  await page.getByRole('navigation', { name: 'Tasks', exact: true }).getByRole('link', { name: 'Waiting', exact: true }).click();
  await page.getByRole('heading', { name: 'Waiting', exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, '#/waiting');
  assert.deepEqual((await transport.queryAdded.next()).args, {
    workspaceId: 'personal-workspace', filter: { kind: 'rankedStatus', status: 'waiting' }, paginationOpts: { cursor: null, numItems: 25 },
  });
  const waiting = {
    ...task('waiting-task', 'Verify the delivery', 'waiting'), waitingPerson: 'Morgan',
    waitingReason: 'Awaiting tracking number', followUpDate: '2026-12-03',
  };
  transport.publish([waiting]);
  await page.getByText('Morgan · Awaiting tracking number').waitFor();
  await page.getByRole('button', { name: waiting.title }).click();
  const requested = await transport.taskRequested.next();
  assert.equal(requested.args.publicId, waiting.publicId);
  requested.respond(waiting);
  const detail = page.getByRole('region', { name: 'Task details' });
  assert.equal(await detail.getByLabel('Title', { exact: true }).inputValue(), waiting.title);
  await detail.getByRole('button', { name: 'Close task' }).click();
  await page.waitForURL('**/#/waiting');
  await page.getByRole('button', { name: waiting.title }).waitFor();
  await openRoute(page, 'Inbox');
  const inbox = await transport.queryAdded.next();
  assert.equal(inbox.args.filter.status, 'inbox');
  assert.equal(transport.activeQueries(), 1);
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
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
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
  { route: 'projects', edit: 'New project', field: 'Project name', value: 'Recovered project',
    save: 'Create project', retry: 'Retry project change', mutation: 'tasks:apply' },
  { route: 'reminders', edit: 'New reminder', field: 'Title', value: 'Recovered reminder',
    save: 'Save reminder', retry: 'Retry reminder change', mutation: 'reminders:create' },
]) {
  test(`${view.route} retries the original request after forced reauthentication`, { timeout: 120_000 }, async t => {
    const { page, transport } = await openDevelopment(t, { hash: `#/${view.route}` });
    transport.calendarTray = view.route === 'calendar';
    const field = page.getByLabel(view.field, { exact: true });
    await signIn(page);
    const personalArea = page.getByRole('group', { name: 'Project area', exact: true }).getByRole('button', { name: 'Personal', exact: true });
    if (view.route === 'projects') await personalArea.click();
    await page.getByRole('button', { name: view.edit, exact: true }).click();
    await field.fill(view.value);
    if (view.route === 'reminders') await page.getByLabel('Due date and time').fill('2099-03-08T10:30');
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
    if (view.route === 'projects') assert.equal(await personalArea.getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', { name: view.retry, exact: true }).click();
    const retry = await transport.writes.next();
    assert.equal(retry.name, view.mutation);
    assert.deepEqual(retry.args, initial.args);
  });
}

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
  await page.getByLabel('Legacy export files').waitFor();
  assert.equal(await button('Retry rehearsal').count(), 0);
  await openRoute(page, 'Inbox');
  await page.waitForURL('**/#/inbox');
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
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
  await button('Retry rehearsal').click();
  const retry = await transport.rehearsalWrites.next();
  assert.match(first.args.operationId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(retry.args, first.args);
  retry.succeed();
  await page.getByRole('link', { name: 'Open rehearsal' }).waitFor();
  assert.equal(await unloadGuarded(), false);
});

test('Today completes a task inline and offers Undo only when the change can be undone', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/today' });
  await signIn(page);
  const agenda = await transport.agendaRequested.next();
  const once = { ...task('inline-once', 'File the expense report', 'ready'), plannedDate: agenda.args.localDate };
  const daily = { ...task('inline-daily', 'Water the plants', 'ready'), plannedDate: agenda.args.localDate, repeats: true };
  agenda.respond({ planned: [once, daily] });
  const tasks = page.getByRole('region', { name: 'Tasks', exact: true });
  const completeButton = title => tasks.getByRole('listitem').filter({ hasText: title })
    .getByRole('button', { name: 'Complete task', exact: true });

  await completeButton(once.title).focus();
  await page.keyboard.press('Enter');
  const first = await transport.writes.next();
  assert.equal(first.args.command.publicId, once.publicId);
  assert.equal(first.args.command.expectedRevision, once.revision);
  assert.deepEqual(first.args.command.patch, { status: 'done' });
  first.succeed([{ ...once, status: 'done', revision: once.revision + 1 }]);
  const notification = page.getByRole('group', { name: 'Notification' });
  await notification.getByText(`Completed “${once.title}”`, { exact: true }).waitFor();
  await notification.getByRole('button', { name: 'Undo', exact: true }).waitFor();
  // The confirmation is announced through a live region that exists before the message arrives.
  await page.getByRole('status').filter({ hasText: `Completed “${once.title}”` }).first().waitFor({ state: 'attached' });

  await completeButton(daily.title).click();
  const second = await transport.writes.next();
  assert.equal(second.args.command.publicId, daily.publicId);
  second.succeed([{ ...daily, status: 'done', revision: daily.revision + 1 }]);
  await notification.getByText(`Completed “${daily.title}”. The next occurrence was added.`, { exact: true }).waitFor();
  assert.equal(await notification.getByRole('button', { name: 'Undo' }).count(), 0);
});

test('Settings Appearance chooses Dark, Light or the system theme and the top bar follows it', async t => {
  const { page } = await openDevelopment(t, { hash: '#/settings' });
  await signIn(page);
  const select = page.getByRole('region', { name: 'Appearance' }).getByRole('combobox', { name: 'Theme' });
  const scheme = () => page.getByRole('main').evaluate(element => globalThis.getComputedStyle(element).colorScheme);
  assert.equal(await select.inputValue(), 'dark');
  await select.selectOption('light');
  assert.equal(await scheme(), 'light');
  await page.getByRole('button', { name: 'Switch to dark theme' }).click();
  assert.equal(await select.inputValue(), 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await select.selectOption('system');
  assert.equal(await scheme(), 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  assert.equal(await scheme(), 'dark');
  await page.reload();
  await signIn(page).catch(() => {});
  assert.equal(await page.getByRole('region', { name: 'Appearance' }).getByRole('combobox', { name: 'Theme' }).inputValue(), 'system');
});

test('a workspace without saved planning preferences adopts this device timezone once', async t => {
  const { page, transport } = await openDevelopment(t, { hash: '#/today', timezoneId: 'America/Chicago' });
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
  const second = await openDevelopment(t, { hash: '#/today', timezoneId: 'America/Chicago' });
  const secondReads = second.transport.controlOverviewReads();
  await signIn(second.page);
  (await secondReads['planning:getPreferences'].next()).respond({ ...defaults, publicId: 'saved', revision: 3, timezone: 'Europe/Berlin' });
  await second.page.getByText('Central European', { exact: false }).first().waitFor();
  const extra = await Promise.race([second.transport.writes.next().then(() => 'write'),
    new Promise(resolve => setTimeout(() => resolve('none'), 800))]);
  assert.equal(extra, 'none');
});
