import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { withPushOwner } from '../../backend/test/push-owner-fixture.mjs';
import { assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';

async function setNotificationPermission(page, setting) {
  const cdp = await page.context().newCDPSession(page);
  const { targetInfo } = await cdp.send('Target.getTargetInfo');
  assert.ok(targetInfo.browserContextId);
  await cdp.send('Browser.setPermission', { browserContextId: targetInfo.browserContextId,
    origin: new URL(entry).origin, permission: { name: 'notifications' }, setting });
}

test('reopening Reminders with browser permission denied shows the current overdue occurrence and allows dismissal', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-reminder-denial-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withPushOwner(async ({ scope, client, credentials, url, change, status, admin }) => {
    const query = (name, args) => client.query(name, { ...scope, ...args });
    const paginationOpts = { numItems: 10, cursor: null };
    const occurrences = async () => (await query('reminders:history', { paginationOpts })).page;
    const assertNoAttempts = async () => {
      const delivery = await query('delivery:history', { paginationOpts });
      assert.deepEqual(delivery.page, []);
      assert.equal(delivery.isDone, true);
      for (const table of ['deliveryAttempts', 'pushSubscriptions']) {
        const rows = await admin.query('_system/cli/tableData', { table, order: 'asc', paginationOpts });
        assert.deepEqual(rows.page, [], table);
        assert.equal(rows.isDone, true);
      }
    };
    const title = 'Review the updated checklist';
    const earlierTitle = 'Review the first checklist';
    const minute = 60_000;
    const now = Math.floor(Date.now() / minute) * minute;
    const dueAt = now - minute;
    await client.mutation('delivery:setEnabled', { ...scope, ...change(0), enabled: true });
    assert.equal((await status()).available, true);
    assert.equal((await status()).enabled, true);
    const { targetPublicId: publicId } = await client.mutation('reminders:create', {
      ...scope, operationId: randomUUID(), reminder: { title: earlierTitle, dueAt: now - 2 * minute, timezone: 'UTC' },
    });
    const original = await query('reminders:get', { publicId });
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const first = await pageFor(browser, site, url);
      const context = first.context();
      await first.goto(entry + '#/reminders');
      await signIn(first, credentials.username, credentials.password);
      await first.getByRole('button', { name: earlierTitle, exact: true }).waitFor();
      await first.close();
      await client.mutation('reminders:update', { ...scope, ...change(original.revision), publicId,
        patch: { title, dueAt } });
      const current = await query('reminders:get', { publicId });
      assert.equal(current.revision, original.revision + 1);
      assert.notEqual(current.occurrence.publicId, original.occurrence.publicId);
      const before = await occurrences();
      assert.equal(before.length, 2);
      const active = before.find(row => row.publicId === current.occurrence.publicId);
      assert.equal(active.reminderPublicId, publicId);
      assert.equal(active.reminderRevision, current.revision);
      assert.equal(active.triggerAt, dueAt);
      assert.equal(active.state, 'pending');
      assert.equal(active.deliveryState, 'disabled');
      assert.equal(before.find(row => row.publicId === original.occurrence.publicId).state, 'cancelled');
      await assertNoAttempts();

      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      await setNotificationPermission(page, 'denied');
      await page.goto(entry + '#/reminders');
      await signIn(page, credentials.username, credentials.password);
      const button = name => page.getByRole('button', { name, exact: true });
      const rowFor = name => page.getByRole('listitem').filter({ has: button(name) });
      await button('Delivery settings').click();
      const denied = page.getByText('Notifications are blocked in this browser. Allow them in browser settings to enroll.', { exact: true });
      await denied.waitFor();
      assert.deepEqual(await page.evaluate(async () => [globalThis.Notification.permission,
        (await globalThis.navigator.permissions.query({ name: 'notifications' })).state]), ['denied', 'denied']);
      assert.equal(await button('Enable on this browser').count(), 0);
      await button('Due').click();
      await rowFor(title).getByText('Overdue', { exact: true }).waitFor();
      await button('Occurrence history').click();
      const historyRow = rowFor(title);
      const time = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
      await historyRow.getByText(time.format(dueAt) + ' · UTC · Pending', { exact: true }).waitFor();
      await historyRow.getByText('Overdue', { exact: true }).waitFor({ timeout: 4000 });
      assert.ok(await denied.isVisible());
      const superseded = rowFor(earlierTitle);
      await superseded.getByText(time.format(original.dueAt) + ' · UTC · Cancelled', { exact: true }).waitFor();
      assert.equal(await superseded.getByText('Overdue', { exact: true }).count(), 0);
      await historyRow.getByRole('button', { name: title, exact: true }).click();
      await button('Dismiss occurrence').click();
      await button('Confirm dismissal').click();
      await page.getByText('Occurrence dismissed.', { exact: true }).waitFor();
      await historyRow.getByText(time.format(dueAt) + ' · UTC · Dismissed', { exact: true }).waitFor();
      assert.equal(await historyRow.getByText('Overdue', { exact: true }).count(), 0);
      await button('Due').click();
      await page.getByText('No reminders due.', { exact: true }).waitFor();
      await button('Delivery history').click();
      await page.getByText('No delivery history yet.', { exact: true }).waitFor();
      const after = await occurrences();
      assert.equal(after.length, 2);
      const dismissed = after.find(row => row.publicId === active.publicId);
      assert.equal(dismissed.reminderPublicId, publicId);
      assert.equal(dismissed.reminderRevision, current.revision);
      assert.equal(dismissed.triggerAt, dueAt);
      assert.equal(dismissed.state, 'dismissed');
      assert.equal(dismissed.deliveryState, 'disabled');
      assert.equal((await query('reminders:get', { publicId })).revision, current.revision + 1);
      await assertNoAttempts();
    } finally {
      await browser.close();
    }
  }, 3660);
});

test('permission withdrawal disables just the previously enrolled browser when its service worker is missing', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-reminder-denial-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withPushOwner(async ({ credentials, scope, request, mutate, change, client, admin, url, status }) => {
    const grant = await mutate('delivery:setEnabled', { ...scope, ...change(0), enabled: true });
    // Register inert synthetic routes, with no reminders to arm or deliver.
    await mutate('delivery:register', request);
    const otherInstall = await status();
    assert.equal(otherInstall.device.active, true);
    assert.equal(otherInstall.device.permission, 'granted');
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const first = await pageFor(browser, site, url);
      const context = first.context();
      await setNotificationPermission(first, 'granted');
      await first.goto(entry + '#/reminders');
      await signIn(first, credentials.username, credentials.password);
      await first.getByRole('button', { name: 'Delivery settings', exact: true }).click();
      await first.getByText('Workspace Web Push is on.', { exact: true }).waitFor();
      // Chromium's headless shell can report Notification.permission as denied even
      // when the browser permission is granted. Verify the origin setting directly.
      assert.equal(await first.evaluate(async () =>
        (await globalThis.navigator.permissions.query({ name: 'notifications' })).state), 'granted');
      const deviceId = await first.evaluate(() => globalThis.localStorage.getItem('klaxon:web-push-device:v1'));
      assert.ok(deviceId);
      assert.notEqual(deviceId, request.deviceId);
      await first.close();
      // Seed a prior grant at the real registration endpoint for the planner's
      // stored ID. The disposable browser never subscribes to a push provider.
      const enrolled = await mutate('delivery:register', { ...request, ...change(0), deviceId,
        subscription: { ...request.subscription, endpoint: request.subscription.endpoint + '-missing-worker' } });
      const browserStatus = () => client.query('delivery:status', { ...scope, deviceId });
      assert.deepEqual((await browserStatus()).device, { active: true, permission: 'granted',
        publicId: enrolled.targetPublicId, revision: enrolled.revision });

      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      await setNotificationPermission(page, 'denied');
      await page.goto(entry + '#/reminders');
      await signIn(page, credentials.username, credentials.password);
      await page.getByRole('button', { name: 'Delivery settings', exact: true }).click();
      await page.getByText('Notifications are blocked in this browser. Allow them in browser settings to enroll.', { exact: true }).waitFor();
      assert.deepEqual(await page.evaluate(async () => ({
        permission: globalThis.Notification.permission,
        browserState: (await globalThis.navigator.permissions.query({ name: 'notifications' })).state,
        workers: (await globalThis.navigator.serviceWorker.getRegistrations()).length,
        deviceId: globalThis.localStorage.getItem('klaxon:web-push-device:v1'),
      })), { permission: 'denied', browserState: 'denied', workers: 0, deviceId });
      await page.getByRole('button', { name: 'Remove this browser' }).waitFor({ state: 'hidden', timeout: 4000 });
      const withdrawn = await browserStatus();
      assert.deepEqual(withdrawn.device, { active: false, permission: 'denied',
        publicId: enrolled.targetPublicId, revision: enrolled.revision + 1 });
      assert.equal(withdrawn.enabled, true);
      assert.equal(withdrawn.grantRevision, grant.revision);
      assert.deepEqual(await status(), otherInstall);
      assert.equal(await page.getByText('This browser is enrolled.', { exact: true }).count(), 0);
      assert.equal(await page.getByRole('button', { name: 'Retry delivery change' }).count(), 0);
      const rows = async table => (await admin.query('_system/cli/tableData', { table, order: 'asc',
        paginationOpts: { numItems: 10, cursor: null } })).page;
      const writes = (await rows('activityEvents')).filter(row => row.action === 'delivery.setPermission');
      assert.equal(writes.length, 1);
      assert.equal(writes[0].targetPublicId, enrolled.targetPublicId);
      assert.equal((await rows('deliveryAttempts')).length, 0);
      assert.equal((await rows('reminderOccurrences')).length, 0);
    } finally {
      await browser.close();
    }
  }, 3660);
});
