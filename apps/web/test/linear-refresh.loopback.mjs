import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { activateFixtureConnection, assets, entry, openConnection, pageFor, root, signIn } from './planner-fixture.mjs';

test('Linear team refresh preserves local edits and an opted-in schedule imports while planner tabs are closed', { timeout: 180_000 }, async t => {
  const output = await mkdtemp(join(root, '.verification-linear-refresh-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'linear-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const teamId = 'maintenance';
    const scope = await activateFixtureConnection({ admin, owner, workspaceId, url, adminKey }, {
      provider: 'linear', accountId: 'technician', requestedScopes: ['read'], scopeIds: [teamId, 'field'],
    });
    const checkpoint = () => admin.function('integrationSync:read', undefined, { workspaceId,
      connectionId: scope.connectionId, expectedConnectionRevision: scope.expectedConnectionRevision, stream: 'assigned_issues', scopeId: teamId });
    const paginationOpts = { numItems: 10, cursor: null };
    const inbox = async () => (await owner.query('tasks:list', { workspaceId, filter: { kind: 'status', status: 'inbox' }, paginationOpts })).page;
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const settings = await pageFor(browser, site, url);
      await settings.goto(entry + '#/settings');
      await signIn(settings, credentials.username, credentials.password);
      const integrations = await openConnection(settings, 'linear');
      const first = integrations.getByRole('button', { name: 'Refresh Linear team ' + teamId, exact: true });
      await first.waitFor();
      assert.deepEqual(await inbox(), []);
      const limitedTeam = integrations.getByRole('group', { name: 'Linear team field', exact: true });
      const limitedRefresh = limitedTeam.getByRole('button', { name: 'Refresh Linear team field' });
      await limitedRefresh.click();
      await limitedTeam.getByText(/can refresh again after/).waitFor();
      assert.equal(await limitedRefresh.count(), 0);
      const limited = await admin.function('integrationSync:read', undefined, { workspaceId, connectionId: scope.connectionId,
        expectedConnectionRevision: scope.expectedConnectionRevision, stream: 'assigned_issues', scopeId: 'field' });
      assert.equal(limited.state, 'deferred');
      assert.equal(limited.cursor, null);
      await first.click();
      const next = integrations.getByRole('button', { name: 'Load next page for Linear team ' + teamId, exact: true });
      await next.waitFor();
      const firstPageGroup = integrations.getByRole('group', { name: 'Linear team ' + teamId, exact: true });
      await firstPageGroup.getByText(/more issues to load/).waitFor();
      // The scan times are one step in, on the connection's Sync history page.
      await integrations.locator('[data-open="history"]').click();
      await integrations.locator('.ks-row').filter({ hasText: teamId }).getByText(/^Last complete team scan.*Not yet confirmed/).waitFor();
      await integrations.locator('.ks-back').click();
      await next.waitFor();
      const [task, ...others] = await inbox();
      assert.deepEqual(others, []);
      assert.equal(task.title, 'Inspect intake seal');
      assert.equal((await checkpoint()).cursor, 'fixture-next-page');
      const detail = await pageFor(browser, site, url);
      await detail.goto(entry + '#/tasks/' + task.publicId);
      await signIn(detail, credentials.username, credentials.password);
      const source = detail.getByRole('region', { name: 'External links' }).locator('dl[aria-label="Linear source"]');
      await source.getByText('Open', { exact: true }).waitFor();
      await detail.getByLabel('Title', { exact: true }).fill('Inspect seal before startup');
      await detail.getByText('Saved', { exact: true }).waitFor();
      const edited = await owner.query('tasks:get', { workspaceId, publicId: task.publicId });
      await next.click();
      await source.getByText('In progress', { exact: true }).waitFor();
      const importedDetailsTime = source.locator('time');
      const updatedAt = await importedDetailsTime.getAttribute('datetime');
      assert.ok(updatedAt);
      await first.waitFor();
      const final = await inbox();
      assert.deepEqual(final.map(row => row.title).sort(), ['Check spare coupling', 'Inspect seal before startup']);
      assert.deepEqual(await owner.query('tasks:get', { workspaceId, publicId: task.publicId }), edited);
      const position = await checkpoint();
      assert.equal(position.cursor, null);
      assert.equal(position.revision, 2);

      const connection = (await owner.query('connections:list', { workspaceId, paginationOpts })).page[0];
      const team = async () => (await owner.query('connections:linearTeams', { workspaceId, publicId: connection.publicId }))
        .find(item => item.teamId === teamId);
      const complete = await team();
      assert.equal(typeof complete.lastCompleteScanAt, 'number');
      assert.equal(complete.lastCompleteScanAt, complete.lastSuccessAt);
      const cadenceControl = { name: 'Automatic refresh for Linear team ' + teamId, exact: true };
      const cadence = integrations.getByRole('combobox', cadenceControl);
      assert.equal(await cadence.inputValue(), '0');
      const enabledAt = Date.now();
      await cadence.selectOption('1');
      await next.waitFor();
      const scheduled = await team();
      assert.equal(scheduled.checkpointRevision, 3);
      assert.equal(scheduled.lastCompleteScanAt, complete.lastCompleteScanAt);
      assert.ok(scheduled.lastSuccessAt > complete.lastCompleteScanAt);
      assert.equal(await importedDetailsTime.getAttribute('datetime'), updatedAt);
      assert.equal(scheduled.cadence.intervalHours, 1);
      assert.ok(scheduled.cadence.nextAt >= enabledAt + 3_600_000 && scheduled.cadence.nextAt <= Date.now() + 3_600_000);
      await detail.context().close();
      await settings.context().close();
      assert.equal(browser.contexts().length, 0);

      // Shorten only the wait for this disposable job. Its handler, token check and HTTP reader run normally.
      const dueAt = await admin.function('linearWakeFixture:bringForward', undefined, {
        connectionId: scope.connectionId, expectedNextAt: scheduled.cadence.nextAt,
      });
      let background = await team();
      while (background.checkpointRevision === 3 && Date.now() < dueAt + 20_000) {
        await delay(250);
        background = await team();
      }
      assert.equal(background.checkpointRevision, 4);
      assert.equal(background.hasNextPage, false);
      assert.equal(background.lastCompleteScanAt, background.lastSuccessAt);
      assert.ok(background.lastCompleteScanAt > scheduled.lastSuccessAt);
      assert.ok(background.cadence.nextAt >= dueAt + 3_600_000);
      assert.equal((await inbox()).length, 2);
      assert.deepEqual(await owner.query('tasks:get', { workspaceId, publicId: task.publicId }), edited);

      const reopened = await pageFor(browser, site, url);
      await reopened.goto(entry + '#/settings');
      await signIn(reopened, credentials.username, credentials.password);
      await openConnection(reopened, 'linear');
      const restoredControl = reopened.getByRole('combobox', cadenceControl);
      assert.equal(await restoredControl.inputValue(), '1');
      await restoredControl.selectOption('0');
      await reopened.getByText(/· next at /).waitFor({ state: 'detached' });
      assert.equal((await team()).cadence.intervalHours, 0);

      const pane = reopened.getByRole('group', { name: 'Linear team ' + teamId, exact: true });
      await pane.getByRole('button', { name: 'Refresh Linear team ' + teamId }).click();
      const continuation = pane.getByRole('button', { name: 'Load next page for Linear team ' + teamId });
      await continuation.waitFor();
      const pageRead = await team();
      assert.ok(pageRead.lastSuccessAt > background.lastCompleteScanAt);
      const failureSwitch = await fetch(url + '/api/update_environment_variables', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { Authorization: 'Convex ' + adminKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ changes: [{ name: 'KLAXON_FIXTURE_DEFER_LINEAR_CONTINUATION', value: 'true' }] }),
      });
      assert.ok(failureSwitch.ok);
      await continuation.click();
      // While the team waits to retry, its line shows only the retry time; the saved position is checked below.
      await pane.getByText(/can refresh again after/).waitFor();
      const interrupted = await team();
      assert.equal(interrupted.hasNextPage, true);
      assert.equal(interrupted.lastSuccessAt, pageRead.lastSuccessAt);
      assert.equal(interrupted.lastCompleteScanAt, background.lastCompleteScanAt);
      const reopenedPanel = reopened.locator('section[aria-label="Connections"]');
      await reopenedPanel.locator('[data-open="history"]').click();
      const teamHistory = reopenedPanel.locator('.ks-row').filter({ hasText: teamId });
      assert.equal(await teamHistory.getByText(/^Last successful page/).locator('time').getAttribute('datetime'),
        new Date(pageRead.lastSuccessAt).toISOString());
      assert.equal(await teamHistory.getByText(/^Last complete team scan/).locator('time').getAttribute('datetime'),
        new Date(background.lastCompleteScanAt).toISOString());
      assert.equal((await checkpoint()).cursor, 'fixture-next-page');
      assert.deepEqual(await owner.query('tasks:get', { workspaceId, publicId: task.publicId }), edited);

      await reopened.getByRole('link', { name: 'Tasks', exact: true }).click();
      const tasks = reopened.getByRole('list', { name: 'Inbox tasks' });
      const importedRow = tasks.getByRole('listitem').filter({ has: reopened.getByRole('link', { name: edited.title, exact: true }) });
      await importedRow.getByText('Imported by integration', { exact: true }).waitFor();
      await reopened.getByRole('textbox', { name: 'New task title' }).fill('Review maintenance log');
      await reopened.getByRole('button', { name: 'Add task', exact: true }).click();
      await reopened.getByText('Task added.', { exact: true }).waitFor();
      const manualRow = tasks.getByRole('listitem').filter({ has: reopened.getByRole('link', { name: 'Review maintenance log', exact: true }) });
      await manualRow.waitFor();
      assert.equal(await manualRow.getByText('Imported by integration').count(), 0);
    } finally {
      await browser.close();
    }
  }, 3484, { linearRefreshFixture: true });
});
