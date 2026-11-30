import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { activateFixtureConnection, assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';

test('signed Linear events reconcile an assigned issue without moving the polling cursor or closing local work', { timeout: 150_000 }, async t => {
  const output = await mkdtemp(join(root, '.verification-linear-webhook-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'webhook-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const accountId = randomUUID(), teamId = randomUUID(), issueId = randomUUID(), organizationId = randomUUID(), webhookId = randomUUID();
    const auth = await activateFixtureConnection({ url, adminKey, admin, owner, workspaceId }, {
      provider: 'linear', accountId, scopeIds: [teamId], requestedScopes: ['read'],
    });
    const pageArgs = { workspaceId, connectionId: auth.connectionId, expectedConnectionRevision: auth.expectedConnectionRevision, teamId };
    const initialTime = Date.now() - 60_000;
    const version = n => new Date(initialTime + n * 1000).toISOString();
    const issue = { id: issueId, assignee: { id: accountId }, team: { id: teamId }, identifier: 'OPS-18',
      title: 'Check replacement gasket', state: { name: 'Open' }, priority: 2, dueDate: null,
      archivedAt: null, canceledAt: null, completedAt: null, updatedAt: version(0), url: 'https://linear.app/fixture/issue/OPS-18' };
    const poll = (revision, cursor, edges, endCursor) => admin.function('linearSync:applyGraphPage', undefined, {
      ...pageArgs, expectedCheckpointRevision: revision, requestCursor: cursor, graphPage: { data: { viewer: {
        id: accountId, assignedIssues: { nodes: edges, pageInfo: { hasNextPage: endCursor !== null, endCursor } },
      } } },
    });
    await poll(0, null, [issue], 'fixture-continuation');
    await poll(1, 'fixture-continuation', [], null);
    const checkpoint = () => admin.function('integrationSync:read', undefined, { workspaceId, connectionId: auth.connectionId,
      expectedConnectionRevision: auth.expectedConnectionRevision, scopeId: teamId, stream: 'assigned_issues' });
    const savedCursor = await checkpoint();
    const paginationOpts = { numItems: 20, cursor: null };
    const [imported] = (await owner.query('tasks:list', { workspaceId, filter: { kind: 'status', status: 'inbox' }, paginationOpts })).page;
    const task = () => owner.query('tasks:get', { workspaceId, publicId: imported.publicId });
    await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command: { kind: 'task.update',
      publicId: imported.publicId, expectedRevision: imported.revision, patch: { title: 'Verify gasket after installation' } } });
    const edited = await task();
    const links = async () => (await owner.query('links:list', { workspaceId, taskId: edited._id, paginationOpts })).page;
    const events = async () => (await owner.query('activity:list', { workspaceId, paginationOpts })).page;
    const key = randomBytes(32).toString('hex');
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const settings = await pageFor(browser, site, url);
      await settings.goto(entry + '#/settings');
      await signIn(settings, credentials.username, credentials.password);
      await settings.getByRole('button', { name: 'Sync details' }).click();
      await settings.getByRole('button', { name: 'Manage issue webhook' }).click();
      const target = await settings.getByLabel('Callback URL', { exact: true }).inputValue();
      assert.equal(target, siteUrl + '/integrations/linear/webhook');
      await settings.getByLabel('Webhook ID', { exact: true }).fill(webhookId);
      await settings.getByLabel('Organization ID', { exact: true }).fill(organizationId);
      await settings.getByLabel('Signing secret', { exact: true }).fill(key);
      await settings.getByRole('button', { name: 'Register webhook', exact: true }).click();
      const remove = settings.getByRole('button', { name: 'Remove webhook', exact: true });
      await remove.waitFor();
      const detail = await pageFor(browser, site, url);
      await detail.goto(entry + '#/tasks/' + imported.publicId);
      await signIn(detail, credentials.username, credentials.password);
      const source = detail.locator('dl[aria-label="Linear source"]');
      await source.getByText('Open', { exact: true }).waitFor();
      const data = { id: issueId, assigneeId: accountId, teamId, title: issue.title, identifier: issue.identifier,
        priority: 2, state: { name: 'Open' }, completedAt: null, canceledAt: null, archivedAt: null, dueDate: null };
      function delivery(action, n, changes = {}) {
        return { action, type: 'Issue', webhookId, organizationId, webhookTimestamp: Date.now(), createdAt: version(n),
          url: issue.url, data: { ...data, updatedAt: version(n), ...changes } };
      }
      async function deliver(message, secret = key, deliveryId = randomUUID()) {
        const body = JSON.stringify(message);
        const response = await fetch(target, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000), body,
          headers: { 'Content-Type': 'application/json', 'Linear-Event': 'Issue', 'Linear-Delivery': deliveryId,
            'Linear-Timestamp': String(message.webhookTimestamp), 'Linear-Signature': createHmac('sha256', secret).update(body).digest('hex') } });
        return response.status;
      }
      const revised = delivery('update', 1, { title: 'Gasket inspection ready' });
      assert.equal(await deliver(revised), 200);
      await source.getByText('Gasket inspection ready', { exact: true }).waitFor();
      assert.deepEqual(await task(), edited);
      const transferred = delivery('update', 2, { assigneeId: randomUUID(), title: 'Unrelated assignee private title' });
      const transferId = randomUUID();
      assert.equal(await deliver(transferred, 'invalid-fixture-key'), 401);
      assert.equal((await links())[0].linearIssue.status, 'Open');
      assert.equal(await deliver(transferred, key, transferId), 200);
      await source.getByText('Unassigned', { exact: true }).waitFor();
      assert.equal(await source.getByText('Unrelated assignee private title', { exact: true }).count(), 0);
      const unassigned = await links(), history = await events();
      assert.equal(await deliver(transferred, key, transferId), 200);
      assert.equal(await deliver(revised), 200);
      assert.deepEqual(await links(), unassigned);
      assert.deepEqual(await events(), history);
      const deleted = delivery('remove', 3, { updatedAt: version(2) });
      assert.equal(await deliver(deleted), 200);
      await source.getByText('Deleted', { exact: true }).waitFor();
      const last = await links();
      assert.deepEqual(await task(), edited);
      assert.deepEqual(await checkpoint(), savedCursor);
      await remove.click();
      await settings.getByRole('button', { name: 'Confirm removal', exact: true }).click();
      await settings.getByRole('button', { name: 'Register webhook', exact: true }).waitFor();
      assert.equal(await deliver(delivery('update', 4, { title: 'Delivery after removal' })), 401);
      assert.deepEqual(await links(), last);
      assert.deepEqual(await task(), edited);
    } finally {
      await browser.close();
    }
  }, 3662);
});
