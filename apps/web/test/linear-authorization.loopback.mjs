import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';
import { configureProviderFixture, openProviderConsent, recordCallbacks, saveProviderConsent } from './provider-authorization.fixture.mjs';

// Only this browser context sees the simulated provider. The normal callback
// receives the synthetic code over the registered Convex HTTP route.
async function installProviderPage(context, siteUrl, clientId) {
  const redirect = siteUrl + '/integrations/linear/callback';
  await context.route('https://linear.app/oauth/authorize?*', async route => {
    const params = new URL(route.request().url()).searchParams;
    const state = params.get('state');
    const challenge = params.get('code_challenge');
    const valid = params.get('client_id') === clientId && params.get('redirect_uri') === redirect &&
      params.get('scope') === 'read' && params.get('response_type') === 'code' &&
      params.get('code_challenge_method') === 'S256' && /^[A-Za-z0-9_-]{43}$/.test(state ?? '') &&
      /^[A-Za-z0-9_-]{43}$/.test(challenge ?? '');
    if (!valid) return route.fulfill({ status: 400, body: 'Invalid synthetic authorization request.' });
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Fixture Linear consent</title>
      <form method="get" action="${redirect}"><input type="hidden" name="code" value="fixture-${challenge}">
      <input type="hidden" name="state" value="${state}"><button>Approve synthetic read</button></form>` });
  });
  return recordCallbacks(context, redirect, 'Linear');
}

async function consentAndOpen(page) {
  const panel = page.getByRole('region', { name: 'Integrations' });
  const row = await saveProviderConsent(panel, 'linear', 'technician', 'Linear team IDs', 'maintenance');
  return openProviderConsent(page, row, 'Sign in with Linear');
}

test('Linear consent, sign-in and scheduled imports survive access rotation and preserve edits after revocation',
  { timeout: 160_000 }, async t => {
    const output = await mkdtemp(join(root, '.verification-linear-authorization-'));
    t.after(() => rm(output, { recursive: true, force: true }));
    const site = await assets(output);
    await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
      assert.equal(new URL(siteUrl).hostname, '127.0.0.1');
      const clientId = 'fixture-client';
      await configureProviderFixture(url, adminKey, {
        KLAXON_PROVIDER_STORAGE_KEY: randomBytes(32).toString('base64url'),
        KLAXON_LINEAR_CLIENT_ID: clientId, KLAXON_LINEAR_CLIENT_SECRET: randomBytes(32).toString('base64url'),
        KLAXON_LINEAR_REDIRECT_URI: siteUrl + '/integrations/linear/callback',
      });
      const admin = new ConvexHttpClient(url, { logger: false });
      admin.setAdminAuth(adminKey);
      const credentials = { username: 'linear-' + randomUUID(), password: randomBytes(24).toString('base64url') };
      await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
      const owner = new ConvexHttpClient(url, { logger: false });
      const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
      owner.setAuth(session.tokens.accessToken);
      const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
      const paginationOpts = { numItems: 10, cursor: null };
      const inbox = async () => (await owner.query('tasks:list', { workspaceId, filter: { kind: 'status', status: 'inbox' }, paginationOpts })).page;
      const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
      try {
        const page = await pageFor(browser, site, url);
        const responses = await installProviderPage(page.context(), siteUrl, clientId);
        await page.goto(entry + '#/settings');
        await signIn(page, credentials.username, credentials.password);
        const withdrawn = await consentAndOpen(page);
        await withdrawn.saved.getByRole('button', { name: 'Disconnect', exact: true }).click();
        await page.getByRole('button', { name: 'Confirm disconnect', exact: true }).click();
        await page.getByText('Disconnected', { exact: true }).waitFor();
        await withdrawn.approve.click();
        assert.deepEqual(responses, [{ status: 400, fromCallback: true }], 'withdrawn consent must reach the callback rejection');
        await withdrawn.provider.close();
        assert.deepEqual(await inbox(), []);

        const active = await consentAndOpen(page);
        await active.approve.click();
        assert.deepEqual(responses[1], { status: 200, fromCallback: true });
        await active.provider.reload();
        assert.deepEqual(responses[2], { status: 400, fromCallback: true });
        await active.provider.close();
        const row = page.getByRole('article').filter({ hasText: 'Granted scopes · read' });
        await row.waitFor();
        assert.deepEqual(await inbox(), []);
        await row.getByRole('button', { name: 'Sync details' }).click();
        // The initial synthetic access token is valid for one second.
        await delay(1100);
        const cadenceControl = { name: 'Automatic refresh for Linear team maintenance', exact: true };
        await row.getByRole('combobox', cadenceControl).selectOption('1');
        await row.getByRole('button', { name: 'Load next page for Linear team maintenance', exact: true }).waitFor();
        const tasks = await inbox();
        assert.equal(tasks.length, 1);
        assert.equal(tasks[0].title, 'Inspect intake seal');
        const history = await owner.query('connections:list', { workspaceId, paginationOpts });
        const [connection] = history.page.filter(item => item.state === 'active');
        assert.ok(connection);
        assert.equal(history.page.filter(item => item.state === 'disconnected').length, 1);
        const table = async name => (await admin.query('_system/cli/tableData', { table: name, order: 'asc',
          paginationOpts: { numItems: 5, cursor: null } })).page;
        const connectionId = (await table('integrationConnections')).find(c => c.publicId === connection.publicId)._id;
        const revision = async () => (await table('integrationSecrets')).find(s => s.connectionId === connectionId)?.revision;
        assert.equal(await revision(), 2, 'the first due poll rotated the expired sign-in token');
        const team = async () => (await owner.query('connections:linearTeams', { workspaceId, publicId: connection.publicId }))[0];
        const saved = await team();
        assert.equal(saved.checkpointRevision, 1);
        assert.equal(saved.cadence.intervalHours, 1);
        await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command: { kind: 'task.update',
          publicId: tasks[0].publicId, expectedRevision: tasks[0].revision, patch: { title: 'Inspect before startup' } } });
        const task = () => owner.query('tasks:get', { workspaceId, publicId: tasks[0].publicId });
        const edited = await task();
        await page.context().close();
        assert.equal(browser.contexts().length, 0);
        // The next hourly wake sees an early 401; only its timing is shortened.
        await configureProviderFixture(url, adminKey, { KLAXON_FIXTURE_REJECT_LINEAR_SUCCESSOR: 'true' });
        const due = await admin.function('linearWakeFixture:bringForward', undefined,
          { connectionId, expectedNextAt: saved.cadence.nextAt });
        let finished = await team();
        while (finished.checkpointRevision === 1 && Date.now() < due + 20_000) {
          await delay(250);
          finished = await team();
        }
        assert.equal(finished.checkpointRevision, 2);
        assert.equal(finished.hasNextPage, false);
        assert.ok(finished.lastCompleteScanAt > saved.lastSuccessAt);
        assert.ok(finished.cadence.nextAt >= due + 3_600_000);
        assert.equal(await revision(), 3);
        assert.equal((await owner.query('connections:get', { workspaceId, publicId: connection.publicId })).revision, connection.revision);
        assert.deepEqual((await inbox()).map(t => t.title).sort(), ['Check spare coupling', 'Inspect before startup']);
        assert.deepEqual(await task(), edited);

        await configureProviderFixture(url, adminKey, {
          KLAXON_FIXTURE_REVOKE_LINEAR_ACCESS: 'true', KLAXON_FIXTURE_LIMIT_LINEAR_RENEWAL: 'true',
        });
        const resumed = await pageFor(browser, site, url);
        await resumed.goto(entry + '#/settings');
        await signIn(resumed, credentials.username, credentials.password);
        await resumed.getByRole('article').filter({ hasText: 'Granted scopes · read' }).getByRole('button', { name: 'Sync details' }).click();
        const refreshTeam = resumed.getByRole('button', { name: 'Refresh Linear team maintenance', exact: true });
        await refreshTeam.click();
        await resumed.getByText(/^Refresh available after/).waitFor();
        const limited = await team();
        assert.equal(limited.lastCompleteScanAt, finished.lastCompleteScanAt);
        assert.equal((await owner.query('connections:get', { workspaceId, publicId: connection.publicId })).state, 'active');
        assert.equal(await revision(), 3);
        await configureProviderFixture(url, adminKey, { KLAXON_FIXTURE_LIMIT_LINEAR_RENEWAL: 'false' });
        await delay(Math.max(0, limited.retryAt - Date.now()) + 100);
        await refreshTeam.click();
        await resumed.getByRole('button', { name: 'Sign in with Linear', exact: true }).waitFor();
        assert.equal((await owner.query('connections:get', { workspaceId, publicId: connection.publicId })).state, 'reauthorization_required');
        assert.equal((await inbox()).length, 2);
        assert.deepEqual(await task(), edited);
      } finally {
        await browser.close();
      }
    }, 3612, { linearRefreshFixture: true, linearAuthorizationFixture: true });
  });
