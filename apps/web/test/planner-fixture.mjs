import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// The browser sees a canonical Development origin. Redirect only its Convex API and
// socket to the disposable provider. The real browser SDK and backend handle every frame.
const deployment = 'https://p2-local-fixture.convex.cloud';
export const entry = 'https://planner.klaxon.test/fixture/';
export const root = fileURLToPath(new URL('..', import.meta.url));

/**
 * Follow a planner link, opening the More menu first when the route is not in the top or bottom bar.
 * Upcoming, Waiting and No date are tabs inside the Tasks page: the page is opened first, then its tab.
 * Today is the Board, which the phone bar calls Today and the desktop bar calls Board.
 */
export async function openRoute(page, name) {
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

export async function withdrawFixtureMembership(admin, workspaceId) {
  assert.equal(new URL(admin.url).hostname, '127.0.0.1');
  const memberships = await admin.query('_system/cli/tableData', { table: 'memberships',
    order: 'asc', paginationOpts: { numItems: 2, cursor: null } });
  assert.ok(memberships.isDone);
  assert.equal(memberships.page.length, 1);
  const [membership] = memberships.page;
  assert.equal(membership.workspaceId, workspaceId);
  const revoked = await admin.mutation('_system/frontend/deleteDocuments', {
    toDelete: [{ id: membership._id, tableName: 'memberships' }],
  });
  assert.ok(revoked.success);
}

export async function assets(output, origin = deployment, mode = 'development') {
  assert.ok(['development', 'browser-planner'].includes(mode));
  const setting = mode === 'browser-planner' ? 'KLAXON_PUBLIC_PLANNER_ORIGIN' : 'KLAXON_PUBLIC_DEV_ORIGIN';
  const build = spawnSync(
    process.execPath,
    [join(root, 'node_modules/vite/bin/vite.js'), 'build', '--mode', mode, '--outDir', output],
    {
      cwd: root,
      env: { ...process.env, [setting]: origin },
      encoding: 'utf8',
      timeout: 120_000,
    },
  );
  assert.equal(build.status, 0, build.stderr);
  const result = new Map();
  for (const file of await readdir(output, { withFileTypes: true, recursive: true })) {
    if (!file.isFile()) continue;
    const path = join(file.parentPath, file.name);
    result.set(entry + relative(output, path).split(sep).join('/'), await readFile(path));
  }
  result.set(entry, result.get(entry + 'index.html'));
  return result;
}

export async function pageFor(browser, site, url, connection) {
  const context = await browser.newContext({ serviceWorkers: 'block', locale: 'en-US' });
  // These suites work in the fields and links behind the task screen's More options, so it starts open.
  await context.addInitScript(() => globalThis.localStorage.setItem('klaxon.task.more', 'open'));
  await context.route('**/*', async (route) => {
    const request = route.request();
    const target = new URL(request.url());
    const asset = request.isNavigationRequest() ? target.origin + target.pathname : target.href;
    if (site.has(asset)) {
      const type = target.pathname.endsWith('.js')
        ? 'text/javascript'
        : target.pathname.endsWith('.css')
          ? 'text/css'
          : 'text/html';
      return route.fulfill({ contentType: type, body: site.get(asset) });
    }
    if (target.origin !== deployment || target.pathname !== '/api/mutation' || request.method() !== 'POST')
      return route.abort();
    const response = await fetch(url + '/api/mutation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: request.postData(),
      redirect: 'error',
    });
    return route.fulfill({
      status: response.status,
      contentType: 'application/json',
      body: await response.text(),
    });
  });
  await context.routeWebSocket('**/*', (route) => {
    const target = new URL(route.url());
    if (
      target.origin !== deployment.replace('https:', 'wss:') ||
      !/^\/api\/[^/]+\/sync$/.test(target.pathname) || connection?.offline
    ) {
      route.close();
      return;
    }
    const socket = new WebSocket(url.replace('http:', 'ws:') + target.pathname);
    if (connection) connection.disconnect = () => socket.close();
    const queue = [];
    socket.onopen = () => {
      for (const frame of queue.splice(0)) socket.send(frame);
    };
    socket.onmessage = async (event) => {
      if (connection?.beforeForward && await connection.beforeForward(event.data) === false) return;
      route.send(event.data);
    };
    socket.onerror = () => route.close();
    socket.onclose = () => route.close();
    route.onMessage((frame) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(frame);
      else if (socket.readyState === WebSocket.CONNECTING) queue.push(frame);
    });
    route.onClose(() => socket.close());
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  return page;
}

export async function signIn(page, username, password) {
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

/** Opens Connections in Settings and returns its panel. Choosing it again returns to the list of connections. */
export async function openConnections(page) {
  await page.locator('[data-row="connections"]').click();
  const panel = page.locator('section[aria-label="Connections"]');
  await panel.getByRole('button', { name: 'Connect another way', exact: true }).waitFor();
  return panel;
}

/** Opens the page of the connected (not disconnected) Linear, GitHub, Outlook or iCal connection. */
export async function openConnection(page, kind) {
  const panel = await openConnections(page);
  await panel.locator(`ul:not([aria-label="Disconnected"]) [data-connection="${kind}"]`).click();
  await panel.locator('.conn-head').waitFor();
  return panel;
}

/** The state shown beside an open connection's name: Connected, Paused, Needs you to sign in, or Disconnected. */
export function connectionState(panel, state) {
  return panel.locator('.conn-head .ks-pill').filter({ hasText: new RegExp('^' + state + '$') });
}

/** Disconnects the open connection and waits for the confirmation that it is gone. */
export async function disconnectOpenConnection(page, panel) {
  await panel.locator('.conn-head').getByRole('button', { name: 'Disconnect', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Disconnect', exact: true }).click();
  await panel.getByText('Connection disconnected.', { exact: true }).waitFor();
}

export async function disconnectPlanner(page, connection) {
  connection.offline = true;
  await page.context().setOffline(true);
  connection.disconnect();
  await page.getByText('Offline. Task changes are paused.', { exact: true }).waitFor();
}

export async function withHeldReconnect(t, page, connection, inspect) {
  const release = Promise.withResolvers();
  let received = false;
  connection.beforeForward = () => { received = true; return release.promise; };
  try {
    connection.offline = false;
    await page.context().setOffline(false);
    await t.waitFor(() => assert.ok(received), { timeout: 15_000 });
    await page.getByText('Offline. Task changes are paused.', { exact: true }).waitFor({ state: 'hidden' });
    await inspect();
  } finally {
    delete connection.beforeForward;
    release.resolve();
  }
}

export async function activateFixtureConnection(fixture, consent) {
  const { owner, workspaceId } = fixture;
  const { targetPublicId } = await owner.mutation('connections:consent', { workspaceId,
    ...consent, operationId: randomUUID() });
  return authorizeFixtureConnection(fixture, targetPublicId, consent);
}

export async function authorizeFixtureConnection({ url, adminKey, admin, workspaceId }, targetPublicId, consent) {
  const { provider, accountId, requestedScopes, scopeIds } = consent;
  // The owner-facing summary deliberately omits the internal id needed by the adapter.
  const { page, isDone } = await admin.query('_system/cli/tableData', { table: 'integrationConnections',
    order: 'asc', paginationOpts: { numItems: 3, cursor: null } });
  assert.ok(isDone);
  const row = page.find(connection => connection.publicId === targetPublicId);
  assert.ok(row);
  // Installing a fixture key is safe only when no other connection could use it.
  assert.ok(page.every(other => other === row || (other.state === 'disconnected' && !other.secretRef)));
  assert.equal(row.workspaceId, workspaceId);
  assert.equal(row.state, 'reauthorization_required');
  assert.equal(row.secretRef, undefined);
  assert.equal(row.provider, provider);
  assert.equal(row.accountId, accountId);
  assert.deepEqual(row.requestedScopes, [...requestedScopes].sort());
  assert.deepEqual(row.scopeIds, [...scopeIds].sort());

  const key = randomBytes(32);
  const response = await fetch(url + '/api/update_environment_variables', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { Authorization: 'Convex ' + adminKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ changes: [{ name: 'KLAXON_PROVIDER_STORAGE_KEY', value: key.toString('base64url') }] }),
  });
  assert.ok(response.ok, 'configure disposable provider storage key');
  // Simulate the adapter's encrypted callback without a provider login.
  const iv = randomBytes(12);
  const binding = ['klaxon-provider-v1', workspaceId, row._id, row.userId, provider, accountId,
    [...requestedScopes].sort(), [...scopeIds].sort(), row.metadataPolicy, 1];
  const aes = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv,
    additionalData: Buffer.from(JSON.stringify(binding)) }, aes,
    Buffer.from(JSON.stringify({ accessToken: 'inert-local-provider-fixture' })));
  const { connectionRevision } = await admin.function('integrationSecrets:store', undefined, {
    workspaceId, connectionId: row._id, expectedConnectionRevision: row.revision, expectedSecretRevision: 0,
    provider, accountId, grantedScopes: requestedScopes,
    iv: iv.toString('base64url'), sealed: Buffer.from(ciphertext).toString('base64url'),
  });
  return { workspaceId, connectionId: row._id, accountId, expectedConnectionRevision: connectionRevision };
}
