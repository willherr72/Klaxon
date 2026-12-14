import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn, openRoute } from './planner-fixture.mjs';

const { Client, StreamableHTTPClientTransport } = createRequire(new URL('../../backend/package.json', import.meta.url))('@modelcontextprotocol/client');

test('after agent revocation the owner can edit, schedule a task and see its due reminder', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-agent-unavailable-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'manual-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId, publicId: workspacePublicId } = await owner.mutation('workspaces:ensurePersonal', {});
    const mutate = (name, args) => owner.mutation(name, { workspaceId, operationId: randomUUID(), ...args });
    const query = (name, args) => owner.query(name, { workspaceId, ...args });

    const tomorrow = new Date();
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const localDate = tomorrow.toISOString().slice(0, 10);
    await mutate('planning:updatePreferences', { expectedRevision: 0, preferences: {
      timezone: 'UTC', workHours: [{ weekday: (tomorrow.getUTCDay() + 6) % 7, startMinute: 540, endMinute: 600 }],
      breaks: [], bufferMinutes: 0, discretionaryMinutes: 0, lockManuallyMovedBlocks: true,
    } });
    const publicId = randomUUID();
    const title = 'Review inspection checklist';
    const editedTitle = 'Review revised inspection checklist';
    await mutate('tasks:apply', { command: { kind: 'task.create', publicId, title, status: 'ready', estimateMinutes: 25 } });
    const reminderTitle = 'Start inspection';
    const dueAt = Date.now() - 60_000;
    const { targetPublicId: reminderId } = await mutate('reminders:create', {
      reminder: { title: reminderTitle, dueAt, timezone: 'UTC', taskPublicId: publicId },
    });
    const original = await query('reminders:get', { publicId: reminderId });
    assert.equal(original.occurrence.state, 'pending');

    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    const agent = new Client({ name: 'manual-fallback-fixture', version: '1.0' }, { versionNegotiation: { mode: 'legacy' } });
    try {
      const page = await pageFor(browser, site, url);
      await page.goto(entry + '#/settings');
      await signIn(page, credentials.username, credentials.password);
      const label = 'Synthetic read-only agent';
      await page.locator('[data-row="agents"]').click();
      await page.getByRole('button', { name: 'Create a token', exact: true }).click();
      await page.getByLabel('Credential label').fill(label);
      await page.getByLabel('Expires in').selectOption('1');
      const issuedAfter = Date.now();
      await page.getByRole('button', { name: 'Issue credential' }).click();
      const disclosure = page.getByLabel('Bearer token');
      const bearer = await disclosure.inputValue();
      await page.getByRole('button', { name: 'Hide token' }).click();
      await disclosure.waitFor({ state: 'detached' });
      const grants = () => query('agentCredentials:list', { paginationOpts: { cursor: null, numItems: 10 } });
      const issued = await grants();
      assert.equal(issued.page.length, 1);
      const [grant] = issued.page;
      assert.equal(grant.label, label);
      assert.deepEqual(grant.scopes, ['tasks:read']);
      assert.ok(grant.expiresAt >= issuedAfter + 3_600_000 && grant.expiresAt <= Date.now() + 3_600_000);
      const readAsAgent = () => fetch(new URL('/api/v1/tasks/list', siteUrl), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bearer },
        body: JSON.stringify({ workspacePublicId, filter: { kind: 'status', status: 'ready' }, limit: 5 }),
      });
      const active = await readAsAgent();
      assert.equal(active.status, 200);
      assert.deepEqual((await active.json()).items.map(task => task.publicId), [publicId]);
      let mcpStatus;
      await agent.connect(new StreamableHTTPClientTransport(new URL('/mcp', siteUrl), {
        requestInit: { headers: { Authorization: 'Bearer ' + bearer }, redirect: 'error' },
        fetch: async (input, init) => {
          const result = await fetch(input, init);
          mcpStatus = result.status;
          return result;
        },
      }));
      const readTask = () => agent.callTool({ name: 'get_task', arguments: { publicId } });
      await page.getByRole('button', { name: label, exact: true }).click();
      await page.getByRole('button', { name: 'Revoke ' + label }).click();
      const beforeConfirmation = await readTask();
      assert.ok(!beforeConfirmation.isError);
      assert.equal(beforeConfirmation.structuredContent.publicId, publicId);
      assert.equal(beforeConfirmation.structuredContent.title, title);
      await page.getByRole('dialog').getByRole('button', { name: 'Revoke access' }).click();
      await page.getByText('Credential revoked.', { exact: true }).waitFor();
      const revoked = await grants();
      assert.equal(revoked.page.length, 1);
      assert.equal(revoked.page[0].publicId, grant.publicId);
      assert.ok(revoked.page[0].revokedAt >= issuedAfter);
      mcpStatus = undefined;
      await assert.rejects(readTask());
      assert.equal(mcpStatus, 401);
      const denied = await readAsAgent();
      assert.equal(denied.status, 401);
      assert.deepEqual(await denied.json(), { error: { code: 'AGENT_UNAUTHORIZED' } });

      await page.goto(entry + '#/tasks/' + publicId);
      const detail = page.getByRole('region', { name: 'Task details' });
      await detail.getByLabel('Title', { exact: true }).fill(editedTitle);
      await detail.getByText('Saved', { exact: true }).waitFor();
      const edited = await query('tasks:get', { publicId });
      assert.equal(edited.title, editedTitle);
      assert.equal(edited.revision, 2);
      await detail.getByRole('button', { name: 'Close task' }).click();

      await page.getByRole('link', { name: 'Calendar', exact: true }).click();
      await page.getByLabel('Calendar date').fill(localDate);
      await page.getByRole('checkbox', { name: 'Include ' + editedTitle + ' in plan' }).check();
      await page.getByRole('button', { name: 'Preview day plan' }).click();
      const review = page.getByRole('region', { name: 'Review day plan' });
      await review.getByText('Add · ' + editedTitle + ' · 9:00 AM UTC–9:25 AM UTC', { exact: true }).waitFor();
      assert.equal(await query('planning:getDayPlan', { localDate }), null);
      await review.getByRole('button', { name: 'Apply plan' }).click();
      await page.getByText('Day plan applied.', { exact: true }).waitFor();
      const { blocks } = await query('calendar:list', { localDate, timezone: 'UTC', view: 'day' });
      assert.deepEqual(blocks.map(block => [block.taskPublicId, block.startAt, block.endAt]), [
        [publicId, Date.parse(localDate + 'T09:00:00Z'), Date.parse(localDate + 'T09:25:00Z')],
      ]);

      await openRoute(page, 'Reminders');
      await page.getByRole('button', { name: 'Due', exact: true }).click();
      const row = page.getByRole('listitem').filter({ has: page.getByRole('button', { name: reminderTitle, exact: true }) });
      await row.getByText('Pending', { exact: true }).waitFor();
      const target = { workspaceId, publicId: reminderId, expectedRevision: original.revision,
        occurrencePublicId: original.occurrence.publicId };
      const fire = () => admin.function('reminders:fireDue', undefined, target);
      const fired = await fire();
      assert.equal(fired.status, 'fired');
      assert.deepEqual(await fire(), { status: 'already_fired', firedAt: fired.firedAt });
      await row.getByText('Fired', { exact: true }).waitFor();
      const history = await query('reminders:history', { paginationOpts: { cursor: null, numItems: 10 } });
      assert.ok(history.isDone);
      assert.deepEqual(history.page.map(item => [item.publicId, item.reminderPublicId, item.dueAt, item.state]),
        [[target.occurrencePublicId, reminderId, dueAt, 'fired']]);
      assert.equal((await readAsAgent()).status, 401);
    } finally {
      try { await agent.close(); } finally { await browser.close(); }
    }
  }, 3550);
});
