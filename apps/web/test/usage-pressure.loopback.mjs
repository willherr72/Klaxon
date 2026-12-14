import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { activateFixtureConnection, assets, entry, openConnection, openConnections, pageFor, root, signIn, openRoute } from './planner-fixture.mjs';

async function setPressure(url, adminKey, value) {
  const response = await fetch(new URL('/api/update_environment_variables', url), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { Authorization: 'Convex ' + adminKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ changes: [{ name: 'KLAXON_DEFER_AUTOMATIC_IMPORTS', value }] }),
  });
  assert.ok(response.ok, 'change usage pressure on the disposable deployment');
}

// Check scheduler history as well as the cursor so a queued, failed read cannot pass as a skipped read.
async function providerReads(url, adminKey) {
  const source = `import { query } from "convex:/_system/repl/wrappers.js";
    export default query({ handler: async ctx => {
      const jobs = await ctx.db.system.query("_scheduled_functions").take(50);
      if (jobs.length === 50) throw Error("Fixture scheduler exceeded its read bound");
      return jobs.filter(job => job.name.endsWith(":pollAssignedIssues")).map(job => job._id);
    } });`;
  const response = await fetch(new URL('/api/run_test_function', url), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { Authorization: 'Convex ' + adminKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ adminKey, args: {}, bundle: { path: 'testQuery.js', source }, format: 'convex_encoded_json' }),
  });
  assert.ok(response.ok);
  const result = await response.json();
  assert.equal(result.status, 'success', result.errorMessage);
  return result.value;
}

test('Deferring automatic imports preserves a Linear continuation, manual tasks and overdue reminders until the next permitted wake', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-usage-pressure-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'pressure-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const teamId = 'maintenance';
    const scope = await activateFixtureConnection({ admin, owner, workspaceId, url, adminKey }, {
      provider: 'linear', accountId: 'technician', requestedScopes: ['read'], scopeIds: [teamId],
    });
    const paginationOpts = { cursor: null, numItems: 10 };
    const [connection] = (await owner.query('connections:list', { workspaceId, paginationOpts })).page;
    const team = async () => (await owner.query('connections:linearTeams', { workspaceId, publicId: connection.publicId }))[0];
    const checkpoint = () => admin.function('integrationSync:read', undefined, { workspaceId, connectionId: scope.connectionId,
      expectedConnectionRevision: scope.expectedConnectionRevision, stream: 'assigned_issues', scopeId: teamId });
    const bringForward = expectedNextAt => admin.function('linearWakeFixture:bringForward', undefined, {
      connectionId: scope.connectionId, expectedNextAt,
    });
    const inbox = async () => (await owner.query('tasks:list', { workspaceId, paginationOpts,
      filter: { kind: 'status', status: 'inbox' } })).page;
    await setPressure(url, adminKey, 'true');
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const planner = await pageFor(browser, site, url);
      await planner.goto(entry + '#/settings');
      await signIn(planner, credentials.username, credentials.password);
      // The hold is announced above the list of connections; each team's own line repeats it.
      const integrations = await openConnections(planner);
      const banner = integrations.getByText('Automatic provider refreshes are on hold to reduce deployment usage.', { exact: true });
      await banner.waitFor();
      await openConnection(planner, 'linear');
      // A team's line gives its next check the way Settings formats a time on another day.
      const shown = time => planner.evaluate(value => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(value), time);
      const group = planner.getByRole('group', { name: 'Linear team ' + teamId, exact: true });
      const cadence = group.getByRole('combobox', { name: 'Automatic refresh for Linear team ' + teamId });
      const refresh = group.getByRole('button', { name: 'Refresh Linear team ' + teamId, exact: true });
      const continuation = group.getByRole('button', { name: 'Load next page for Linear team ' + teamId });
      const deferred = group.getByText(/on hold, next check at /);
      assert.equal(await cadence.inputValue(), '0');
      await refresh.click();
      await continuation.waitFor();
      const firstPage = await checkpoint();
      assert.equal(firstPage.cursor, 'fixture-next-page');
      assert.equal(firstPage.revision, 1);
      const manualReads = await providerReads(url, adminKey);
      assert.equal(manualReads.length, 1);

      const enrolledAt = Date.now();
      await cadence.selectOption('1');
      await deferred.waitFor();
      const enrolled = await team();
      assert.equal(enrolled.cadence.intervalHours, 1);
      assert.ok(enrolled.cadence.nextAt >= enrolledAt + 86_400_000);
      assert.equal(await cadence.inputValue(), '1');
      assert.ok((await deferred.innerText()).endsWith('on hold, next check at ' + await shown(enrolled.cadence.nextAt)));
      assert.ok(await continuation.isEnabled());
      assert.deepEqual(await checkpoint(), firstPage);
      assert.deepEqual(await providerReads(url, adminKey), manualReads);

      // Accelerate only the existing job. Its registered wake must schedule another check without reading a page.
      const dueAt = await bringForward(enrolled.cadence.nextAt);
      let deferredWake = await team();
      while (!(deferredWake.cadence?.nextAt > dueAt) && Date.now() < dueAt + 20_000) {
        await delay(200);
        deferredWake = await team();
      }
      assert.ok(deferredWake.cadence?.nextAt >= dueAt + 86_400_000);
      assert.equal(deferredWake.cadence.intervalHours, 1);
      await group.getByText('on hold, next check at ' + await shown(deferredWake.cadence.nextAt)).waitFor();
      assert.ok(await deferred.isVisible());
      assert.ok(await continuation.isEnabled());
      assert.deepEqual(await checkpoint(), firstPage);
      assert.deepEqual(await providerReads(url, adminKey), manualReads);

      const taskTitle = 'Review pump log';
      await planner.getByRole('link', { name: 'Tasks', exact: true }).click();
      await planner.getByLabel('New task title').fill(taskTitle);
      await planner.getByRole('button', { name: 'Add task' }).click();
      await planner.getByText('Task added.', { exact: true }).waitFor();
      assert.deepEqual((await inbox()).map(task => task.title).sort(), ['Inspect intake seal', taskTitle]);

      const reminderTitle = 'Check maintenance log';
      await openRoute(planner, 'Reminders');
      await planner.getByRole('button', { name: 'New reminder' }).click();
      const form = planner.getByRole('form', { name: 'New reminder' });
      await form.getByLabel('Title').fill(reminderTitle);
      await form.getByLabel('Time zone').fill('UTC');
      await form.getByLabel('Due date and time').fill(new Date(Date.now() - 3_600_000).toISOString().slice(0, 16));
      await form.getByRole('button', { name: 'Save reminder' }).click();
      await planner.getByText('Reminder created.', { exact: true }).waitFor();
      await planner.getByRole('button', { name: 'Due', exact: true }).click();
      await planner.getByRole('listitem').filter({ hasText: reminderTitle }).getByText('Overdue', { exact: true }).waitFor();

      await planner.getByRole('link', { name: 'Settings', exact: true }).click();
      await openConnection(planner, 'linear');
      await deferred.waitFor();
      assert.equal(await cadence.inputValue(), '1');
      assert.deepEqual(await providerReads(url, adminKey), manualReads);
      await setPressure(url, adminKey, null);
      const resumeAt = await bringForward(deferredWake.cadence.nextAt);
      await refresh.waitFor();
      await deferred.waitFor({ state: 'detached' });
      await integrations.locator('.ks-back').click();
      await integrations.getByRole('button', { name: 'Connect another way', exact: true }).waitFor();
      await banner.waitFor({ state: 'detached' });
      const resumed = await team();
      assert.equal(resumed.cadence.intervalHours, 1);
      assert.ok(resumed.cadence.nextAt >= resumeAt + 3_600_000 && resumed.cadence.nextAt <= Date.now() + 3_600_000);
      assert.equal(resumed.checkpointRevision, 2);
      assert.equal(resumed.hasNextPage, false);
      assert.equal((await checkpoint()).cursor, null);
      const reads = await providerReads(url, adminKey);
      assert.equal(reads.length, 2);
      assert.ok(reads.includes(manualReads[0]));
      assert.deepEqual((await inbox()).map(task => task.title).sort(), ['Check spare coupling', 'Inspect intake seal', taskTitle]);
    } finally {
      await browser.close();
    }
  }, Number(process.env.KLAXON_USAGE_PRESSURE_FIXTURE_PORT ?? 3520), { linearRefreshFixture: true });
});
