import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, connectionState, disconnectOpenConnection, entry, openConnections, pageFor, root, signIn } from './planner-fixture.mjs';
import { configureProviderFixture, openPendingConnection, openProviderConsent, recordCallbacks, saveProviderConsent } from './provider-authorization.fixture.mjs';

async function githubConsentPage(context, siteUrl, clientId) {
  const redirect = siteUrl + '/integrations/github/callback';
  await context.route('https://github.com/login/oauth/authorize?*', async route => {
    const params = new URL(route.request().url()).searchParams;
    const state = params.get('state'), challenge = params.get('code_challenge');
    if (params.get('client_id') !== clientId || params.get('redirect_uri') !== redirect || params.has('scope') ||
        params.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge ?? '') ||
        !/^[A-Za-z0-9_-]{43}$/.test(state ?? '')) return route.fulfill({ status: 400, body: 'Invalid fixture sign-in request' });
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>GitHub fixture</title>
      <form method="get" action="${redirect}"><input type="hidden" name="code" value="fixture-${challenge}">
      <input type="hidden" name="state" value="${state}"><button>Approve synthetic read</button></form>` });
  });
  return recordCallbacks(context, redirect, 'GitHub');
}

async function configureGithub(url, adminKey, siteUrl) {
  const clientId = 'Iv1.0123456789abcdef';
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  await configureProviderFixture(url, adminKey, {
    KLAXON_PROVIDER_STORAGE_KEY: randomBytes(32).toString('base64url'),
    KLAXON_GITHUB_CLIENT_ID: clientId, KLAXON_GITHUB_APP_ID: '731',
    KLAXON_GITHUB_CLIENT_SECRET: randomBytes(32).toString('hex'),
    KLAXON_GITHUB_PRIVATE_KEY: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    KLAXON_FIXTURE_GITHUB_PUBLIC_JWK: JSON.stringify(keys.publicKey.export({ format: 'jwk' })),
    KLAXON_GITHUB_REDIRECT_URI: siteUrl + '/integrations/github/callback',
  });
  return clientId;
}

test('a closed planner renews an expired installation token for a scheduled pull request read', { timeout: 180_000 }, async t => {
  const output = await mkdtemp(join(root, '.verification-github-installation-renewal-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'installation-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const paginationOpts = { numItems: 4, cursor: null };
    const clientId = await configureGithub(url, adminKey, siteUrl);
    const repository = 'fixture-org/planner';
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const settings = await pageFor(browser, site, url);
      await settings.goto(entry + '#/settings');
      await signIn(settings, credentials.username, credentials.password);
      const panel = await openConnections(settings);
      const pending = await saveProviderConsent(panel, 'github', '832', 'GitHub repositories', repository);
      const responses = await githubConsentPage(settings.context(), siteUrl, clientId);
      const consentPage = await openProviderConsent(settings, pending, 'Sign in with GitHub');
      const expiresAt = Date.now() + 12_000;
      await configureProviderFixture(url, adminKey, { KLAXON_FIXTURE_GITHUB_FIRST_EXPIRES_AT: String(expiresAt),
        KLAXON_FIXTURE_GITHUB_ADMIN: 'yes' });
      await consentPage.approve.click();
      assert.deepEqual(responses, [{ status: 200, fromCallback: true }]);
      assert.ok(Date.now() < expiresAt, 'the callback accepted the first token before its expiry');
      await consentPage.provider.close();
      await connectionState(panel, 'Connected').waitFor();
      const connection = async () => (await owner.query('connections:list', { workspaceId, paginationOpts })).page[0];
      const original = await connection();
      const rows = (await admin.query('_system/cli/tableData', { table: 'integrationConnections', order: 'asc', paginationOpts })).page;
      assert.equal(rows.length, 1);
      assert.equal(rows[0].publicId, original.publicId);
      const connectionId = rows[0]._id;
      const secretRevision = async () => {
        const { page, isDone } = await admin.query('_system/cli/tableData', { table: 'integrationSecrets', order: 'asc', paginationOpts });
        assert.ok(isDone && page.length === 1 && page[0].connectionId === connectionId);
        return page[0].revision;
      };
      const originalSecretRevision = await secretRevision();
      const schedule = async () => (await owner.query('connections:githubRepositories', { workspaceId, publicId: original.publicId }))[0];
      // The repository list is on the connection's own page, which the sign-in left open.
      await panel.getByRole('combobox', { name: 'Automatic refresh for GitHub repository ' + repository }).selectOption('1');
      await panel.getByText(/Next automatic refresh/).waitFor();
      const hourly = (await schedule()).cadence;
      assert.equal(hourly.intervalHours, 1);
      assert.ok(hourly.nextAt > expiresAt);
      await settings.context().close();
      assert.equal(browser.contexts().length, 0);

      // Create the task and its link after the initial repository scan. Only the saved wake can refresh it.
      const publicId = randomUUID();
      await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command: {
        kind: 'task.create', publicId, title: 'Confirm release readiness', status: 'waiting', waitingReason: 'Pull request review',
      } });
      const task = () => owner.query('tasks:get', { workspaceId, publicId });
      const originalTask = await task();
      await owner.mutation('links:apply', { workspaceId, taskId: originalTask._id, operationId: randomUUID(), command: {
        kind: 'link.add', publicId: randomUUID(), label: 'Release PR', url: 'https://github.com/' + repository + '/pull/71',
      } });
      const link = async () => (await owner.query('links:list', { workspaceId, taskId: originalTask._id, paginationOpts })).page[0];
      const initial = await link();
      assert.equal(initial.pullRequest, undefined);
      await delay(Math.max(0, expiresAt - Date.now() + 1));
      const dueAt = await admin.function('githubWakeFixture:bringForward', undefined, { connectionId, expectedNextAt: hourly.nextAt });
      assert.ok(dueAt > expiresAt);
      let observed = await link();
      while (observed.githubRefresh && observed.githubRefresh.lastResult === undefined && Date.now() < dueAt + 20_000) {
        await delay(200);
        observed = await link();
      }
      assert.equal(observed.githubRefresh?.lastResult, 'confirmed');
      assert.equal(observed.pullRequest?.state, 'merged');
      assert.equal(observed.publicId, initial.publicId);
      assert.equal(await secretRevision(), originalSecretRevision + 1);
      const confirmed = await connection();
      assert.equal(confirmed.state, 'active');
      assert.equal(confirmed.revision, original.revision);
      assert.deepEqual(confirmed.grantedScopes, ['pull_requests:read']);
      const continued = (await schedule()).cadence;
      assert.equal(continued.revision, hourly.revision);
      assert.equal(continued.intervalHours, 1);
      assert.ok(continued.nextAt >= dueAt + 3_600_000);
      assert.deepEqual(await task(), originalTask);
      const detail = await pageFor(browser, site, url);
      await detail.goto(entry + '#/tasks/' + publicId);
      await signIn(detail, credentials.username, credentials.password);
      await detail.getByText('Review the task after merge.', { exact: true }).waitFor();
      assert.equal(await detail.getByRole('combobox', { name: 'Status', exact: true }).inputValue(), 'waiting');
    } finally {
      await browser.close();
    }
  }, 3598, { githubRefreshFixture: true, githubAuthorizationFixture: true });
});

test('Settings records reviewed GitHub consent and the matching installation enables only the selected repository', { timeout: 180_000 }, async t => {
  const output = await mkdtemp(join(root, '.verification-connection-consent-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'consent-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const clientId = await configureGithub(url, adminKey, siteUrl);
    const connections = async () => (await owner.query('connections:list', { workspaceId, paginationOpts: { numItems: 5, cursor: null } })).page;
    const records = async table => {
      const result = await admin.query('_system/cli/tableData', { table, order: 'asc', paginationOpts: { numItems: 5, cursor: null } });
      assert.ok(result.isDone);
      return result.page;
    };
    const repository = 'fixture-org/planner';
    const consent = { provider: 'github', accountId: '832', requestedScopes: ['pull_requests:read'], scopeIds: [repository] };
    const publicId = randomUUID();
    await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command: {
      kind: 'task.create', publicId, title: 'Review connections for this task',
    } });
    const task = await owner.query('tasks:get', { workspaceId, publicId });
    for (const repo of [repository, 'fixture-org/outside']) {
      await owner.mutation('links:apply', { workspaceId, taskId: task._id, operationId: randomUUID(), command: {
        kind: 'link.add', publicId: randomUUID(), label: repo, url: 'https://github.com/' + repo + '/pull/71',
      } });
    }
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const settings = await pageFor(browser, site, url);
      await settings.goto(entry + '#/settings');
      await signIn(settings, credentials.username, credentials.password);
      const panel = await openConnections(settings);
      await panel.getByRole('button', { name: 'Connect another way', exact: true }).click();
      const form = panel.getByRole('region', { name: 'Connection consent', exact: true });
      await form.waitFor();
      await form.getByRole('combobox', { name: 'Provider', exact: true }).selectOption('github');
      await panel.getByLabel('Account ID', { exact: true }).fill(consent.accountId);
      await panel.getByLabel('GitHub repositories', { exact: true }).fill(repository);
      assert.equal(await panel.getByLabel('Include check status').isChecked(), false);
      await panel.getByRole('button', { name: 'Review consent', exact: true }).click();
      await panel.getByRole('heading', { name: 'Review connection consent', exact: true }).waitFor();
      assert.ok((await panel.innerText()).includes(repository));
      assert.deepEqual(await connections(), []);
      await panel.getByRole('button', { name: 'Save consent', exact: true }).click();
      const pending = panel.locator('[data-connection="github"]').filter({ hasText: 'Needs you to sign in' });
      await pending.waitFor();
      const [row] = await records('integrationConnections');
      assert.equal(row.state, 'reauthorization_required');
      assert.equal(row.workspaceId, workspaceId);
      assert.equal(row.accountId, consent.accountId);
      assert.deepEqual(row.requestedScopes, consent.requestedScopes);
      assert.deepEqual(row.scopeIds, [repository]);
      assert.equal(row.secretRef, undefined);
      assert.deepEqual(await records('integrationSecrets'), []);
      assert.deepEqual(await records('syncCheckpoints'), []);
      await settings.context().close();
      const reopened = await pageFor(browser, site, url);
      await reopened.goto(entry + '#/settings');
      await signIn(reopened, credentials.username, credentials.password);
      const saved = await openConnections(reopened);
      await openPendingConnection(saved, 'github');
      const inspect = saved.locator('[data-open="access"]');
      await inspect.waitFor();
      assert.equal((await saved.innerText()).includes(consent.accountId), false);
      await inspect.click();
      const selected = saved.getByRole('region', { name: 'Saved connection consent', exact: true });
      await selected.getByText(consent.accountId, { exact: true }).waitFor();
      await selected.getByText(repository, { exact: true }).waitFor();
      // Sign-in and Disconnect are on the connection's page, one step back from Access.
      await selected.getByRole('button', { name: 'Close saved consent', exact: true }).click();
      await selected.waitFor({ state: 'detached' });

      const detail = await pageFor(browser, site, url);
      await detail.goto(entry + '#/tasks/' + publicId);
      await signIn(detail, credentials.username, credentials.password);
      const links = detail.getByRole('region', { name: 'External links' });
      await links.getByRole('link', { name: repository, exact: true }).waitFor();
      assert.equal(await links.getByRole('button', { name: /Refresh pull request/ }).count(), 0);
      const denied = { workspaceId, connectionId: row._id, expectedConnectionRevision: row.revision, expectedSecretRevision: 0,
        provider: 'github', accountId: consent.accountId, grantedScopes: consent.requestedScopes, iv: 'unused', sealed: 'unused' };
      for (const mismatch of [{ accountId: 'other-installation' }, { grantedScopes: [...consent.requestedScopes, 'checks:read'] }]) {
        await assert.rejects(admin.function('integrationSecrets:store', undefined, { ...denied, ...mismatch }), /INTEGRATION_UNAVAILABLE/);
      }
      assert.deepEqual(await records('integrationSecrets'), []);
      const responses = await githubConsentPage(reopened.context(), siteUrl, clientId);
      const begin = () => openProviderConsent(reopened, saved, 'Sign in with GitHub');
      const unprivileged = await begin();
      await unprivileged.approve.click();
      assert.deepEqual(responses, [{ status: 400, fromCallback: true }]);
      await unprivileged.provider.close();
      assert.deepEqual(await records('integrationSecrets'), []);
      await configureProviderFixture(url, adminKey, { KLAXON_FIXTURE_GITHUB_ADMIN: 'yes' });
      const privileged = await begin();
      await privileged.approve.click();
      assert.deepEqual(responses[1], { status: 200, fromCallback: true });
      await privileged.provider.reload();
      assert.deepEqual(responses[2], { status: 400, fromCallback: true });
      await privileged.provider.close();
      await connectionState(saved, 'Connected').waitFor();
      const refresh = links.getByRole('button', { name: 'Refresh pull request for ' + repository, exact: true });
      await refresh.waitFor();
      assert.equal(await links.getByRole('button', { name: /Refresh pull request/ }).count(), 1);
      await refresh.click();
      await links.getByText('Review the task after merge.', { exact: true }).waitFor();
      assert.deepEqual((await connections())[0].grantedScopes, consent.requestedScopes);
      assert.deepEqual(await owner.query('tasks:get', { workspaceId, publicId }), task);
      await disconnectOpenConnection(reopened, saved);
      await connectionState(saved, 'Disconnected').waitFor();
      assert.equal(await inspect.count(), 0);
      assert.equal((await saved.innerText()).includes(consent.accountId), false);
      assert.equal(await owner.query('connections:consentDetails', { workspaceId, publicId: row.publicId }), null);
      await refresh.waitFor({ state: 'detached' });
    } finally {
      await browser.close();
    }
  }, 3492, { githubRefreshFixture: true, githubAuthorizationFixture: true });
});
