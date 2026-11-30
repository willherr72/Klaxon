import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { activateFixtureConnection, assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';

test('Settings resets five exhausted retries and the planner keeps the local edit through the next Linear page', {
  // Production backoffs are 30, 60, 120 and 240 seconds.
  timeout: 660_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-provider-retry-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'retry-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    let refreshToken = session.tokens.refreshToken;
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const teamId = 'fixture-team';
    const { accountId, connectionId, expectedConnectionRevision } = await activateFixtureConnection(
      { url, adminKey, admin, owner, workspaceId },
      { provider: 'linear', accountId: 'fixture-viewer', scopeIds: [teamId], requestedScopes: ['read'] });
    const scope = { workspaceId, connectionId, expectedConnectionRevision };
    const stream = { stream: 'assigned_issues', scopeId: teamId };
    const checkpoint = () => admin.function('integrationSync:read', undefined, { ...scope, ...stream });
    const paginationOpts = { cursor: null, numItems: 10 };
    const connection = async () => (await owner.query('connections:list', { workspaceId, paginationOpts })).page[0];
    const { publicId } = await connection();
    const health = async () => (await owner.query('connections:checkpoints', { workspaceId, publicId, paginationOpts })).page[0];
    const savedCursor = 'fixture-next-page';
    const sourceTitle = 'Investigate pump';
    const nextSourceTitle = 'Inspect repaired pump';
    function apply(expectedCheckpointRevision, requestCursor, first = false) {
      const node = { id: 'fixture-issue', team: { id: teamId }, assignee: { id: accountId }, identifier: 'FIX-42',
        url: 'https://linear.app/fixture/issue/FIX-42', priority: 3, dueDate: null, completedAt: null, canceledAt: null,
        archivedAt: null, updatedAt: first ? '2026-01-01T00:00:00Z' : '2026-01-02T00:00:00Z',
        title: first ? sourceTitle : nextSourceTitle, state: { name: first ? 'Open' : 'In review' } };
      return admin.function('linearSync:applyGraphPage', undefined, { ...scope, teamId, expectedCheckpointRevision,
        requestCursor, graphPage: { data: { viewer: { id: accountId, assignedIssues: { nodes: [node],
          pageInfo: { hasNextPage: first, endCursor: first ? savedCursor : null } } } } } });
    }
    assert.deepEqual(await apply(0, null, true), { revision: 1 });
    const { lastSuccessAt } = await health();
    assert.ok(Number.isFinite(lastSuccessAt));
    const inbox = await owner.query('tasks:list', { workspaceId, filter: { kind: 'status', status: 'inbox' }, paginationOpts });
    assert.equal(inbox.page.length, 1);
    const [task] = inbox.page;
    const readTask = () => owner.query('tasks:get', { workspaceId, publicId: task.publicId });

    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      async function open(view) {
        const page = await pageFor(browser, site, url);
        await page.goto(entry + '#/' + view);
        await signIn(page, credentials.username, credentials.password);
        return page;
      }
      const settings = await open('settings');
      const integration = settings.getByRole('region', { name: 'Integrations' });
      await integration.getByRole('button', { name: 'Sync details' }).click();
      const success = integration.getByText(/^Last successful sync/);
      const successLabel = await success.innerText();
      assert.doesNotMatch(successLabel, /None recorded/);
      const error = integration.getByText(/^Last sync error/);
      const reset = integration.getByRole('button', { name: 'Reset retry limit' });
      const planner = await open('tasks/' + task.publicId);
      const detail = planner.getByRole('region', { name: 'Task details' });
      const source = detail.locator('dl[aria-label="Linear source"]');
      await source.getByText(sourceTitle, { exact: true }).waitFor();
      const refreshed = await source.locator('time').getAttribute('datetime');
      assert.ok(refreshed);

      for (let failure = 1; failure <= 5; failure++) {
        const { revision } = await admin.function('integrationSync:record', undefined, { ...scope, ...stream,
          expectedCheckpointRevision: failure, outcome: { kind: 'transient' } });
        assert.equal(revision, failure + 1);
        const position = await checkpoint();
        assert.equal(position.cursor, savedCursor);
        const status = await health();
        assert.equal(status.lastSuccessAt, lastSuccessAt);
        assert.equal(status.hasError, true);
        await error.waitFor();
        assert.equal(await success.innerText(), successLabel);
        if (failure < 5) {
          assert.equal(position.state, 'deferred');
          assert.equal(position.retryAt - status.lastErrorAt, [30_000, 60_000, 120_000, 240_000][failure - 1]);
          await integration.getByText('Waiting to retry', { exact: true }).waitFor();
          await integration.getByText(/^Retry available/).waitFor();
          assert.equal(await reset.count(), 0);
          await assert.rejects(apply(revision, savedCursor), /SYNC_DEFERRED/);
          await delay(Math.max(0, position.retryAt - Date.now() + 100));
          // The browser renews its own session. The HTTP verification client needs a fresh grant after each backoff.
          owner.clearAuth();
          const grant = await owner.mutation('auth:refreshSession', { refreshToken });
          assert.equal(grant.kind, 'rotated');
          refreshToken = grant.tokens.refreshToken;
          owner.setAuth(grant.tokens.accessToken);
        } else {
          assert.equal(position.state, 'exhausted');
          assert.equal(position.retryAt, null);
          await assert.rejects(apply(revision, savedCursor), /SYNC_EXHAUSTED/);
        }
      }
      await integration.getByText('Retries exhausted', { exact: true }).waitFor();
      assert.ok(await reset.isEnabled());
      await source.getByText(sourceTitle, { exact: true }).waitFor();
      assert.equal(await source.locator('time').getAttribute('datetime'), refreshed);
      const title = detail.getByLabel('Title', { exact: true });
      const localTitle = 'Order pump seal';
      await title.fill(localTitle);
      await detail.getByRole('button', { name: 'Save task', exact: true }).click();
      await detail.getByText('Task saved.', { exact: true }).waitFor();
      const savedTask = await readTask();
      assert.equal(savedTask.title, localTitle);
      assert.equal(savedTask.revision, task.revision + 1);

      await reset.click();
      await integration.getByText('Retry limit reset. The saved sync position was preserved.').waitFor();
      await integration.getByText('Ready', { exact: true }).waitFor();
      scope.expectedConnectionRevision = (await connection()).revision;
      assert.deepEqual(await checkpoint(), { state: 'ready', retryAt: null, revision: 7, cursor: savedCursor });
      assert.equal((await health()).lastSuccessAt, lastSuccessAt);
      await error.waitFor();
      assert.equal(await success.innerText(), successLabel);
      await assert.rejects(apply(7, null), /LINEAR_CHECKPOINT_CONFLICT/);
      assert.deepEqual(await apply(7, savedCursor), { revision: 8 });
      await source.getByText(nextSourceTitle, { exact: true }).waitFor();
      await error.waitFor({ state: 'detached' });
      assert.ok((await health()).lastSuccessAt > lastSuccessAt);
      assert.notEqual(await success.innerText(), successLabel);
      assert.deepEqual(await checkpoint(), { state: 'ready', retryAt: null, revision: 8, cursor: null });
      assert.equal(await title.inputValue(), localTitle);
      assert.deepEqual(await readTask(), savedTask);
    } finally {
      await browser.close();
    }
  }, 3388);
});
