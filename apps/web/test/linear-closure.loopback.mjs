import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { activateFixtureConnection, assets, entry, openConnection, pageFor, root, signIn } from './planner-fixture.mjs';

test('closing a Linear issue refreshes its source details and leaves personal verification open', { timeout: 180_000 }, async t => {
  const output = await mkdtemp(join(root, '.verification-linear-closure-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'closure-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const teamId = 'maintenance';
    const { connectionId, expectedConnectionRevision, accountId } = await activateFixtureConnection(
      { url, adminKey, admin, owner, workspaceId },
      { provider: 'linear', accountId: 'technician', requestedScopes: ['read'], scopeIds: [teamId] });
    const issue = { id: 'pump', team: { id: teamId }, assignee: { id: accountId }, identifier: 'FIX-17',
      url: 'https://linear.app/fixture/issue/FIX-17', title: 'Replace pump seal', priority: 3,
      state: { name: 'Open' }, dueDate: '2028-01-15', updatedAt: '2028-01-01T00:00:00Z',
      completedAt: null, archivedAt: null, canceledAt: null };
    function apply(expectedCheckpointRevision, node, connectionRevision = expectedConnectionRevision) {
      return admin.function('linearSync:applyGraphPage', undefined, { workspaceId, connectionId, teamId,
        expectedConnectionRevision: connectionRevision, expectedCheckpointRevision, requestCursor: null,
        graphPage: { data: { viewer: { id: accountId, assignedIssues: { nodes: [node],
          pageInfo: { hasNextPage: false, endCursor: null } } } } } });
    }
    const paginationOpts = { cursor: null, numItems: 10 };
    const inbox = async () => (await owner.query('tasks:list', { workspaceId, filter: { kind: 'status', status: 'inbox' }, paginationOpts })).page;
    const task = publicId => owner.query('tasks:get', { workspaceId, publicId });
    const links = async taskId => (await owner.query('links:list', { workspaceId, taskId, paginationOpts })).page;
    await apply(0, issue);
    const [mirror] = await inbox();
    const publicId = randomUUID();
    await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(),
      command: { kind: 'task.create', publicId, title: 'Verify the repaired pump under load', status: 'ready' } });
    const manual = await task(publicId);
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      async function openTask(id) {
        const page = await pageFor(browser, site, url);
        await page.goto(entry + '#/tasks/' + id);
        await signIn(page, credentials.username, credentials.password);
        return page.getByRole('region', { name: 'Task details' });
      }
      const verification = await openTask(publicId);
      const references = verification.getByRole('region', { name: 'External links' });
      await references.getByLabel(/HTTPS URL/).fill(issue.url);
      await references.getByLabel('Label (optional)').fill('Repair ticket');
      await references.getByRole('button', { name: 'Add link', exact: true }).click();
      const reference = references.getByRole('link', { name: 'Repair ticket' });
      await reference.waitFor();
      const manualLinks = await links(manual._id);
      assert.equal(manualLinks.length, 1);
      assert.equal(manualLinks[0].relationship, 'reference');

      const imported = await openTask(mirror.publicId);
      const source = imported.locator('dl[aria-label="Linear source"]');
      await source.getByText('Open', { exact: true }).waitFor();
      const closed = { ...issue, title: 'Pump seal replaced', state: { name: 'Resolved' }, priority: 4, dueDate: null,
        updatedAt: '2028-01-02T00:00:00Z', completedAt: '2028-01-02T00:00:00Z' };
      await apply(1, closed);
      await source.getByText('Resolved', { exact: true }).waitFor();
      const afterClose = await links(mirror._id);
      assert.equal(afterClose.length, 1);
      assert.equal(afterClose[0].linearIssue.title, closed.title);
      await source.getByText(closed.title, { exact: true }).waitFor();
      assert.equal(await source.getByText('low', { exact: true }).count(), 1);
      assert.equal(await source.getByText('Linear deadline').count(), 0);
      await apply(2, closed);
      await apply(3, issue);
      assert.deepEqual(await links(mirror._id), afterClose);
      assert.deepEqual(await inbox(), [mirror]);
      assert.equal(await imported.getByLabel('Title', { exact: true }).inputValue(), issue.title);
      assert.equal(await verification.getByRole('combobox', { name: 'Status', exact: true }).inputValue(), 'ready');
      assert.equal(await reference.getAttribute('href'), issue.url);
      assert.deepEqual(await links(manual._id), manualLinks);
      assert.deepEqual(await task(publicId), manual);

      const settings = await pageFor(browser, site, url);
      await settings.goto(entry + '#/settings');
      await signIn(settings, credentials.username, credentials.password);
      const integrations = await openConnection(settings, 'linear');
      await integrations.getByRole('button', { name: 'Edit import filters' }).click();
      const editor = settings.getByRole('region', { name: 'Linear import filters' });
      const policy = editor.getByRole('combobox');
      await policy.waitFor();
      assert.equal(await policy.inputValue(), 'keep');
      await policy.selectOption('waiting');
      await editor.getByRole('button', { name: 'Save filters' }).click();
      await editor.waitFor({ state: 'detached' });
      const [connection] = (await owner.query('connections:list', { workspaceId, paginationOpts })).page;
      const saved = await owner.query('connectionFilters:get', { workspaceId, publicId: connection.publicId });
      assert.equal(saved.inactiveIssueAction, 'waiting');
      // Changing the policy and replaying an old closure does not move an already closed task.
      await apply(4, closed, saved.revision);
      assert.deepEqual(await task(mirror.publicId), mirror);
      const reopened = { ...issue, updatedAt: '2028-01-03T00:00:00Z' };
      await apply(5, reopened, saved.revision);
      await source.getByText('Open', { exact: true }).waitFor();
      const newClosure = { ...closed, completedAt: '2028-01-04T00:00:00Z', updatedAt: '2028-01-04T00:00:00Z' };
      await apply(6, newClosure, saved.revision);
      await source.getByText('Resolved', { exact: true }).waitFor();
      const moved = await task(mirror.publicId);
      assert.equal(moved.status, 'waiting');
      assert.equal(moved.revision, mirror.revision + 1);
      assert.equal(await imported.getByRole('combobox', { name: 'Status', exact: true }).inputValue(), 'waiting');
      const activity = async () => (await owner.query('activity:list', { workspaceId, paginationOpts: { cursor: null, numItems: 50 } })).page;
      const history = await activity();
      assert.equal(history.filter(event => event.actor === 'Integration' && event.targetKind === 'task' &&
        event.targetPublicId === mirror.publicId && event.revision === moved.revision).length, 1);
      await apply(7, newClosure, saved.revision);
      await apply(8, reopened, saved.revision);
      assert.deepEqual(await activity(), history);
      assert.deepEqual(await task(mirror.publicId), moved);
      assert.deepEqual(await task(publicId), manual);
      assert.deepEqual(await links(manual._id), manualLinks);
      await settings.goto(entry + '#/activity');
      const movedEvent = settings.getByRole('listitem').filter({ hasText: 'Linear moved the imported task to Waiting' });
      await movedEvent.getByText(moved.waitingReason, { exact: true }).waitFor();
      await movedEvent.getByRole('button', { name: 'Review undo' }).click();
      await settings.getByRole('region', { name: 'Undo review' }).getByRole('button', { name: 'Confirm undo' }).click();
      await settings.getByText('Change undone at revision 3.', { exact: true }).waitFor();
      const restored = await task(mirror.publicId);
      assert.equal(restored.status, 'inbox');
      assert.equal(restored.waitingReason, mirror.waitingReason);
      await apply(9, { ...reopened, updatedAt: '2028-01-05T00:00:00Z' }, saved.revision);
      await apply(10, { ...newClosure, completedAt: '2028-01-06T00:00:00Z', updatedAt: '2028-01-06T00:00:00Z' }, saved.revision);
      assert.deepEqual(await task(mirror.publicId), restored);
      assert.deepEqual(await task(publicId), manual);
    } finally {
      await browser.close();
    }
  }, 3466);
});
