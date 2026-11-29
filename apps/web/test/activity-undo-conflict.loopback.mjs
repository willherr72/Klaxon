import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, disconnectPlanner, entry, pageFor, root, signIn, withHeldReconnect, withdrawFixtureMembership } from './planner-fixture.mjs';

const { Client, StreamableHTTPClientTransport } = createRequire(new URL('../../backend/package.json', import.meta.url))('@modelcontextprotocol/client');

async function createOwner(url, adminKey) {
  const credentials = { username: 'undo-' + randomUUID(), password: randomBytes(24).toString('base64url') };
  const admin = new ConvexHttpClient(url, { logger: false });
  admin.setAdminAuth(adminKey);
  const userId = await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
  const owner = new ConvexHttpClient(url, { logger: false });
  const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
  assert.equal(session.status, 'complete');
  owner.setAuth(session.tokens.accessToken);
  const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
  return { admin, credentials, owner, userId, workspaceId };
}

test('Activity surfaces a conflict when another planner saves after undo review', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-undo-conflict-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
    const { admin, owner, credentials, workspaceId } = await createOwner(url, adminKey);
    const publicId = 'fixture-estimate';
    const reviewedTitle = 'Review revised estimate';
    const newerTitle = 'Review approved estimate';
    const apply = command => owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command });
    const task = () => owner.query('tasks:get', { workspaceId, publicId });
    const history = async () => {
      const result = await owner.query('activity:list', { workspaceId, paginationOpts: { cursor: null, numItems: 25 } });
      assert.ok(result.isDone, 'The audit comparison includes the full fixture history');
      return result.page;
    };
    await apply({ kind: 'task.create', publicId, title: 'Review initial estimate' });
    const bearer = 'klx_' + randomBytes(32).toString('hex');
    const agentLabel = 'Estimate reviewer';
    await owner.mutation('agentCredentials:issue', { workspaceId, label: agentLabel, scopes: ['tasks:write'],
      tokenHash: createHash('sha256').update(bearer).digest('hex'), expiresAt: Date.now() + 3_600_000 });
    const agent = new Client({ name: 'estimate-review-fixture', version: '1.0' }, { versionNegotiation: { mode: 'legacy' } });
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const connection = { offline: false };
      const reviewer = await pageFor(browser, site, url, connection);
      await reviewer.goto(entry + '#/activity');
      await signIn(reviewer, credentials.username, credentials.password);
      await reviewer.getByRole('listitem').filter({ hasText: 'task · create' }).waitFor();
      await agent.connect(new StreamableHTTPClientTransport(new URL('/mcp', siteUrl), {
        requestInit: { headers: { Authorization: 'Bearer ' + bearer }, redirect: 'error' },
      }));
      const reason = 'Incorporate the latest inspection estimate';
      const change = { name: 'update_task', arguments: { publicId, expectedRevision: 1, patch: { title: reviewedTitle },
        operationId: randomUUID(), reason } };
      const receipt = await agent.callTool(change);
      assert.ok(!receipt.isError);
      const reviewed = await task();
      assert.equal(reviewed.title, reviewedTitle);
      assert.equal(reviewed.revision, 2);
      const updates = reviewer.getByRole('listitem').filter({ hasText: 'task · update' });
      await updates.getByText(reason, { exact: true }).waitFor();
      await updates.getByText('Agent - ' + agentLabel + ' · mcp ·', { exact: false }).waitFor();
      await updates.getByRole('button', { name: 'Review undo' }).click();
      const review = reviewer.getByRole('region', { name: 'Undo review' });
      const reviewedRevision = review.getByText('task.update · ' + publicId + ' · Revision 2', { exact: true });
      await reviewedRevision.waitFor();
      const confirm = review.getByRole('button', { name: 'Confirm undo' });
      const lastConfirmed = reviewer.getByRole('status').filter({ hasText: /last confirmed/i }).locator('time');
      await disconnectPlanner(reviewer, connection);
      assert.ok(await confirm.isDisabled());

      const editor = await pageFor(browser, site, url);
      const permalink = entry + '#/tasks/' + publicId;
      await editor.goto(permalink);
      await signIn(editor, credentials.username, credentials.password);
      const detail = editor.getByRole('region', { name: 'Task details' });
      const title = detail.getByLabel('Title', { exact: true });
      assert.equal(await title.inputValue(), reviewedTitle);
      await title.fill(newerTitle);
      await detail.getByRole('button', { name: 'Save task', exact: true }).click();
      await detail.getByText('Task saved.', { exact: true }).waitFor();
      const saved = await task();
      assert.equal(saved._id, reviewed._id);
      assert.equal(saved.publicId, publicId);
      assert.equal(saved.title, newerTitle);
      assert.equal(saved.revision, 3);
      const savedHistory = await history();
      const events = savedHistory.filter(row => row.targetKind === 'task' && row.targetPublicId === publicId);
      assert.deepEqual(events.map(row => [row.action, row.revision, row.actor, row.origin]), [
        ['task.update', 3, 'You', 'app'], ['task.update', 2, 'Agent - ' + agentLabel, 'mcp'], ['task.create', 1, 'You', 'app'],
      ]);
      assert.equal(events[1].reason, reason);
      const replay = await agent.callTool(change);
      assert.ok(!replay.isError);
      assert.deepEqual(replay.structuredContent, receipt.structuredContent);

      // Until the new socket confirms the page, the review still describes the offline snapshot.
      const undoWasPaused = async () => {
        assert.ok(await confirm.isDisabled(), 'a connected socket alone cannot authorize the reviewed undo');
        assert.ok(await reviewedRevision.isVisible());
        assert.ok(await updates.getByText(reason, { exact: true }).isVisible());
        const confirmed = await lastConfirmed.getAttribute('datetime');
        assert.ok(Number.isFinite(Date.parse(confirmed)));
        return confirmed;
      };
      await withHeldReconnect(t, reviewer, connection, undoWasPaused);
      await updates.nth(1).waitFor();
      await reviewedRevision.waitFor();
      await confirm.and(reviewer.locator(':enabled')).waitFor();
      // The next reconnect returns the same page. A fresh unchanged reply must also release the review.
      await disconnectPlanner(reviewer, connection);
      const stamp = await undoWasPaused();
      await withHeldReconnect(t, reviewer, connection, async () => assert.equal(await undoWasPaused(), stamp));
      await confirm.click();
      const alert = reviewer.getByRole('alert');
      await alert.waitFor();
      assert.equal(await alert.textContent(), 'A newer edit prevented this undo. The latest task was preserved.');
      assert.equal(await review.count(), 0);
      assert.deepEqual(await task(), saved);
      assert.deepEqual(await history(), savedHistory);

      await updates.first().getByRole('button', { name: 'Open task' }).click();
      await reviewer.waitForURL(permalink);
      assert.equal(await reviewer.getByRole('region', { name: 'Task details' }).getByLabel('Title', { exact: true }).inputValue(),
        newerTitle);
      await reviewer.getByRole('button', { name: 'Close task', exact: true }).click();
      await updates.nth(1).getByRole('button', { name: 'Review undo' }).click();
      await reviewedRevision.waitFor();
      await disconnectPlanner(reviewer, connection);
      await withdrawFixtureMembership(admin, workspaceId);
      await withHeldReconnect(t, reviewer, connection, undoWasPaused);
      await reviewer.getByText('This workspace is no longer available.', { exact: true }).waitFor();
      assert.equal(await review.count(), 0);
      assert.equal(await reviewer.getByText(reason, { exact: true }).count(), 0);
      await reviewer.getByRole('button', { name: 'Sign out', exact: true }).click();
      assert.equal(await reviewer.getByRole('button', { name: 'Sign out and discard' }).count(), 0);
      await reviewer.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
    } finally {
      try { await agent.close(); } finally { await browser.close(); }
    }
  }, Number(process.env.KLAXON_UNDO_FIXTURE_PORT ?? 3372));
});

test('Activity replays a committed undo after the same owner signs back in', { timeout: 180_000 }, async t => {
  const output = await mkdtemp(join(root, '.verification-undo-replay-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const { admin, owner, credentials, userId, workspaceId } = await createOwner(url, adminKey);
    const sessions = () => admin.function('public:listSessions', 'auth', { userId });
    const [control] = await sessions();
    const publicId = 'fixture-undo-replay';
    const originalTitle = 'Inspect the relay';
    const apply = command => owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command });
    await apply({ kind: 'task.create', publicId, title: originalTitle });
    await apply({ kind: 'task.update', publicId, expectedRevision: 1, patch: { title: 'Inspect the second relay' } });
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const connection = { offline: false };
      const page = await pageFor(browser, site, url, connection);
      await page.goto(entry + '#/activity');
      await signIn(page, credentials.username, credentials.password);
      const update = page.getByRole('listitem').filter({ hasText: 'task · update' });
      await update.getByRole('button', { name: 'Review undo' }).click();
      let committed;
      connection.beforeForward = frame => {
        const message = JSON.parse(frame);
        if (message.type === 'MutationResponse' && message.success && message.result?.targetPublicId === publicId &&
            message.result.revision === 3) {
          committed = message.result;
          return false;
        }
      };
      await page.getByRole('button', { name: 'Confirm undo' }).click();
      await t.waitFor(() => assert.ok(committed), { timeout: 15_000 });
      delete connection.beforeForward;
      const readTask = () => owner.query('tasks:get', { workspaceId, publicId });
      const readHistory = () => owner.query('activity:list', { workspaceId, paginationOpts: { numItems: 10, cursor: null } });
      const undone = await readTask();
      assert.equal(undone.revision, 3);
      assert.equal(undone.title, originalTitle);
      const history = await readHistory();
      assert.equal(history.page.filter(event => event.action === 'activity.undo').length, 1);
      assert.equal(history.page.find(event => event.revision === 2)?.undoEligible, false);
      // The committed undo has consumed its inverse. Only replaying the original operation can return success.
      await disconnectPlanner(page, connection);
      const others = (await sessions()).filter(({ sessionId }) => sessionId !== control.sessionId);
      assert.equal(others.length, 1);
      const ids = [others[0].sessionId];
      assert.deepEqual(await admin.function('public:revokeSessions', 'auth', { sessionIds: ids }), ids);
      connection.offline = false;
      await page.context().setOffline(false);
      await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
      await signIn(page, credentials.username, credentials.password);
      const retry = page.getByRole('button', { name: 'Retry undo' });
      await retry.click();
      await page.getByText('Change undone at revision 3.', { exact: true }).waitFor();
      assert.deepEqual(await readTask(), undone);
      assert.deepEqual(await readHistory(), history);
    } finally {
      await browser.close();
    }
  }, Number(process.env.KLAXON_UNDO_FIXTURE_PORT ?? 3372));
});
