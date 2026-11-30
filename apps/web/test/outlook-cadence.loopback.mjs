import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { activateFixtureConnection, assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';

// Observe scheduled wakeups and provider reads independently of the status that Settings presents.
// This read-only query runs on the disposable backend and returns no job arguments.
async function outlookJobs(url, adminKey) {
  const source = `import { query } from "convex:/_system/repl/wrappers.js";
    export default query({ handler: async ctx => {
      const rows = await ctx.db.system.query("_scheduled_functions").take(50);
      if (rows.length === 50) throw new Error("Fixture scheduler exceeded its read bound");
      return { wakes: rows.filter(job => job.name.endsWith(":wakeOutlookCadence"))
        .map(job => ({ id: job._id, state: job.state.kind, scheduledTime: Math.round(job.scheduledTime) })),
        reads: rows.filter(job => /outlookPoll(?:\\.js)?:(poll|recover)$/.test(job.name)).map(job => job._id) };
    } });`;
  const response = await fetch(new URL('/api/run_test_function', url), { method: 'POST', redirect: 'error',
    signal: AbortSignal.timeout(10_000), headers: { Authorization: 'Convex ' + adminKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ adminKey, args: {}, bundle: { path: 'testQuery.js', source }, format: 'convex_encoded_json' }) });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.status, 'success', result.errorMessage);
  return result.value;
}

test('Settings slows one calendar from hourly to daily Outlook reads, then switches it off', { timeout: 120_000 }, async t => {
  const output = await mkdtemp(join(root, '.verification-outlook-cadence-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'outlook-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const selected = 'cadence-calendar', manual = 'manual-calendar';
    const scope = await activateFixtureConnection({ url, adminKey, admin, owner, workspaceId }, { provider: 'outlook',
      accountId: 'cadence-account', scopeIds: [selected, manual], requestedScopes: ['Calendars.ReadBasic'], metadataPolicy: 'minimal' });
    const [connection] = (await owner.query('connections:list', { workspaceId, paginationOpts: { numItems: 5, cursor: null } })).page;
    const calendars = () => owner.query('connections:outlookCalendars', { workspaceId, publicId: connection.publicId });
    const checkpoint = () => admin.function('integrationSync:read', undefined, { workspaceId, connectionId: scope.connectionId,
      expectedConnectionRevision: scope.expectedConnectionRevision, stream: 'calendar_events', scopeId: selected });
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      async function openPlanner(route) {
        const page = await pageFor(browser, site, url);
        await page.goto(entry + '#/' + route);
        await signIn(page, credentials.username, credentials.password);
        return page;
      }
      async function showIntegrations(page) {
        const region = page.getByRole('region', { name: 'Integrations' });
        await region.getByRole('button', { name: 'Sync details' }).click();
        return region;
      }
      const settings = await openPlanner('settings');
      const integrations = await showIntegrations(settings);
      await integrations.getByRole('button', { name: 'Refresh calendar ' + selected, exact: true }).waitFor();
      const initial = await calendars();
      assert.ok(initial.every(row => (row.cadence?.intervalHours ?? 0) === 0 && row.checkpointRevision === 0));
      assert.deepEqual(await outlookJobs(url, adminKey), { wakes: [], reads: [] });

      const calendar = await openPlanner('calendar');
      await calendar.getByText('No blocks or events.', { exact: true }).waitFor();
      const control = integrations.getByRole('combobox', { name: 'Automatic refresh for ' + selected, exact: true });
      const other = integrations.getByRole('combobox', { name: 'Automatic refresh for ' + manual, exact: true });
      assert.ok(await integrations.getByText(/when Microsoft access expires, sign in again and choose an interval to resume/i).isVisible());
      assert.equal(await control.inputValue(), '0');
      assert.equal(await other.inputValue(), '0');
      const startedAt = Date.now();
      await control.selectOption('1');
      const next = integrations.getByText(/Next automatic refresh/);
      await next.waitFor();
      await calendar.getByText('Synthetic cadence meeting', { exact: true }).waitFor();
      const rows = await calendars();
      const active = rows.find(row => row.calendarId === selected);
      assert.equal(active.cadence.intervalHours, 1);
      assert.ok(active.cadence.nextAt >= startedAt + 3_600_000 && active.cadence.nextAt <= Date.now() + 3_600_000);
      assert.equal(await next.locator('time').getAttribute('datetime'), new Date(active.cadence.nextAt).toISOString());
      assert.equal(active.checkpointRevision, 1);
      assert.deepEqual(rows.find(row => row.calendarId === manual), initial.find(row => row.calendarId === manual));
      const position = await checkpoint();
      assert.equal(position.revision, 1);
      assert.equal(position.cursor, 'https://graph.microsoft.com/v1.0/me/calendars/cadence-calendar/calendarView/delta?$deltatoken=cadence-round');
      const localDate = new Date(position.outlookWindow.startAt + 9 * 3_600_000).toISOString().slice(0, 10);
      const events = async () => (await owner.query('calendar:list', { workspaceId, timezone: 'UTC', localDate, view: 'day' })).events;
      const cached = await events();
      assert.equal(cached.length, 1);
      const hourlyJobs = await outlookJobs(url, adminKey);
      assert.equal(hourlyJobs.reads.length, 1);
      const [wake, ...extra] = hourlyJobs.wakes;
      assert.deepEqual(extra, []);
      assert.ok(wake);
      assert.equal(wake.state, 'pending');
      assert.equal(wake.scheduledTime, active.cadence.nextAt);

      await settings.context().close();
      const reopened = await showIntegrations(await openPlanner('settings'));
      const restored = reopened.getByRole('combobox', { name: 'Automatic refresh for ' + selected, exact: true });
      assert.equal(await restored.inputValue(), '1');
      assert.deepEqual(await outlookJobs(url, adminKey), hourlyJobs);
      const changedAt = Date.now();
      await restored.selectOption('24');
      const nextRefresh = reopened.getByText(/Next automatic refresh/);
      await nextRefresh.locator('time[datetime="' + new Date(wake.scheduledTime).toISOString() + '"]').waitFor({ state: 'detached' });
      const dailyRows = await calendars();
      const daily = dailyRows.find(row => row.calendarId === selected);
      assert.equal(await restored.inputValue(), '24');
      assert.equal(daily.cadence.intervalHours, 24);
      assert.equal(daily.cadence.revision, active.cadence.revision + 1);
      assert.ok(daily.cadence.nextAt >= changedAt + 86_400_000 && daily.cadence.nextAt <= Date.now() + 86_400_000);
      assert.equal(await nextRefresh.locator('time').getAttribute('datetime'), new Date(daily.cadence.nextAt).toISOString());
      assert.deepEqual(dailyRows.find(row => row.calendarId === manual), initial.find(row => row.calendarId === manual));
      const dailyJobs = await outlookJobs(url, adminKey);
      assert.deepEqual(dailyJobs.reads, hourlyJobs.reads);
      assert.equal(dailyJobs.wakes.length, 2);
      assert.deepEqual(dailyJobs.wakes.find(job => job.id === wake.id), { ...wake, state: 'canceled' });
      const dailyWake = dailyJobs.wakes.find(job => job.id !== wake.id);
      assert.equal(dailyWake.state, 'pending');
      assert.equal(dailyWake.scheduledTime, daily.cadence.nextAt);
      assert.deepEqual(await checkpoint(), position);
      assert.deepEqual(await events(), cached);
      assert.equal(await calendar.getByText('Synthetic cadence meeting', { exact: true }).isVisible(), true);
      await restored.selectOption('0');
      await nextRefresh.waitFor({ state: 'detached' });
      const stoppedRows = await calendars();
      const stopped = stoppedRows.find(row => row.calendarId === selected);
      assert.equal(stopped.cadence.intervalHours, 0);
      assert.equal(stopped.cadence.nextAt, undefined);
      assert.equal(stopped.cadence.revision, daily.cadence.revision + 1);
      assert.deepEqual(stoppedRows.find(row => row.calendarId === manual), initial.find(row => row.calendarId === manual));
      const remaining = await outlookJobs(url, adminKey);
      assert.deepEqual(remaining.wakes, dailyJobs.wakes.map(job => ({ ...job, state: 'canceled' })));
      assert.deepEqual(remaining.reads, hourlyJobs.reads);
      assert.deepEqual(await checkpoint(), position);
      assert.deepEqual(await events(), cached);
      assert.equal(await calendar.getByText('Synthetic cadence meeting', { exact: true }).isVisible(), true);
    } finally {
      await browser.close();
    }
  }, Number(process.env.KLAXON_OUTLOOK_CADENCE_FIXTURE_PORT ?? 3450), { outlookRecoveryFixture: true });
});
