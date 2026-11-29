import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn, withdrawFixtureMembership } from './planner-fixture.mjs';

test('Calendar keeps a disconnected block read-only until its revised lock arrives, and clears it on denial', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-calendar-reconnect-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'calendar-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const preferences = await owner.query('planning:getPreferences', { workspaceId });
    const timezone = preferences.timezone;
    const startAt = Date.UTC(new Date().getUTCFullYear() + 1, 2, 1, 16);
    const localDate = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(startAt);
    const publicId = 'review-window';
    const oldTitle = 'Review estimate';
    const newTitle = 'Approved inspection window';
    const taskTitle = 'Check the pressure log';
    await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command: {
      kind: 'task.create', publicId: 'pressure-log', title: taskTitle, status: 'ready', estimateMinutes: 15,
    } });
    const mutate = command => owner.mutation('calendar:apply', { workspaceId, operationId: randomUUID(), command });
    await mutate({ kind: 'block.create', publicId, title: oldTitle, startAt, endAt: startAt + 45 * 60_000, timezone });

    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const connection = { offline: false };
      const page = await pageFor(browser, site, url, connection);
      await page.goto(entry + '#/calendar');
      await signIn(page, credentials.username, credentials.password);
      await page.getByLabel('Calendar date').fill(localDate);
      const grid = page.getByRole('region', { name: 'Day calendar' });
      const block = title => grid.getByRole('group', { name: title, exact: true });
      const button = name => page.getByRole('button', { name, exact: true });
      const stale = page.getByRole('status').filter({ hasText: /calendar last confirmed/i });
      async function disconnect() {
        connection.offline = true;
        await page.context().setOffline(true);
        connection.disconnect();
        await stale.locator('time').waitFor({ timeout: 7_000 });
        const stamp = await stale.locator('time').getAttribute('datetime');
        assert.ok(Number.isFinite(Date.parse(stamp)));
        return stamp;
      }
      async function reconnect(inspect) {
        const release = Promise.withResolvers();
        let sawFrame = false;
        connection.beforeForward = () => { sawFrame = true; return release.promise; };
        try {
          connection.offline = false;
          await page.context().setOffline(false);
          await t.waitFor(() => assert.ok(sawFrame), { timeout: 15_000 });
          await page.getByText('Offline. Task changes are paused.', { exact: true }).waitFor({ state: 'hidden' });
          await page.evaluate(() => new Promise(resolve => globalThis.requestAnimationFrame(resolve)));
          await inspect();
        } finally {
          delete connection.beforeForward;
          release.resolve();
        }
      }
      async function assertStillCached(title, stamp) {
        assert.ok(await block(title).isVisible());
        assert.equal(await stale.locator('time').getAttribute('datetime'), stamp);
        assert.ok(await button('Lock block').isDisabled());
        assert.ok(await button('Remove block').isDisabled());
      }

      await button('Edit block: ' + oldTitle).click();
      await button('Lock block').and(page.locator(':enabled')).waitFor();
      const initial = await disconnect();
      await assertStillCached(oldTitle, initial);
      await mutate({ kind: 'block.update', publicId, title: newTitle, expectedRevision: 1 });
      await mutate({ kind: 'block.lock', publicId, expectedRevision: 2 });
      await reconnect(() => assertStillCached(oldTitle, initial));
      await block(newTitle).getByText('Locked', { exact: true }).waitFor();
      await button('Reload block').click();
      await button('Unlock block').and(page.locator(':enabled')).waitFor();

      const updated = await disconnect();
      assert.ok(Date.parse(updated) > Date.parse(initial));
      await reconnect(async () => {
        assert.ok(await button('Unlock block').isDisabled());
        assert.equal(await stale.locator('time').getAttribute('datetime'), updated);
      });
      await button('Unlock block').and(page.locator(':enabled')).waitFor();
      await button('Cancel').click();
      assert.deepEqual(await owner.query('planning:getDayPlan', { workspaceId, localDate, envelope: true }), { plan: null });
      const include = page.getByRole('checkbox', { name: 'Include ' + taskTitle + ' in plan' });
      await include.check();
      const preview = button('Preview day plan');
      await preview.and(page.locator(':enabled')).waitFor();
      await disconnect();
      await reconnect(async () => assert.ok(await preview.isDisabled()));
      await preview.and(page.locator(':enabled')).waitFor();
      await include.uncheck();
      await button('Edit block: ' + newTitle).click();
      await disconnect();
      await withdrawFixtureMembership(admin, workspaceId);
      await reconnect(async () => assert.ok(await button('Unlock block').isDisabled()));
      await page.getByText('This workspace is no longer available.', { exact: true }).waitFor();
      assert.equal(await block(newTitle).count(), 0);
      assert.equal(await page.getByRole('form', { name: 'Edit time block' }).count(), 0);
      assert.equal(await stale.count(), 0);
    } finally {
      await browser.close();
    }
  }, 3646);
});
