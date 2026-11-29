import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, disconnectPlanner, entry, pageFor, root, signIn, withdrawFixtureMembership, withHeldReconnect } from './planner-fixture.mjs';

async function withOpenReminders(t, port, exercise) {
  const output = await mkdtemp(join(root, '.verification-reminder-due-reconnect-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'due-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const connection = { offline: false };
      const page = await pageFor(browser, site, url, connection);
      await page.goto(entry + '#/reminders');
      await signIn(page, credentials.username, credentials.password);
      const panel = page.getByRole('region', { name: 'Reminders', exact: true });
      const button = name => panel.getByRole('button', { name, exact: true });
      const status = panel.getByRole('status').filter({ hasText: /last confirmed/i });
      const staleTime = status.locator('time');
      const disconnect = () => disconnectPlanner(page, connection);
      const reconnect = inspect => withHeldReconnect(t, page, connection, inspect);
      async function confirmationTime() {
        await staleTime.waitFor();
        const confirmed = await staleTime.getAttribute('datetime');
        assert.ok(Number.isFinite(Date.parse(confirmed)));
        return confirmed;
      }
      await exercise({ page, panel, button, status, staleTime, confirmationTime, disconnect, reconnect, owner, admin, workspaceId });
    } finally {
      await browser.close();
      await owner.mutation('auth:signOut', { refreshToken: session.tokens.refreshToken });
    }
  }, port);
}

test('All reminders preserves an edit across reconnect and history actions use the current occurrence', {
  timeout: 180_000,
}, async t => {
  await withOpenReminders(t, 3656, async ({ page, panel, button, confirmationTime, disconnect,
    reconnect, owner, admin, workspaceId }) => {
    const title = 'Review inspection readings';
    const renamed = 'Review the revised readings';
    const description = 'Check both gauges before signing off.';
    const dueAt = Math.ceil(Date.now() / 60_000) * 60_000 + 86_400_000;
    const { targetPublicId: publicId } = await owner.mutation('reminders:create', {
      workspaceId, operationId: randomUUID(), reminder: { title, dueAt, timezone: 'UTC' },
    });
    const read = () => owner.query('reminders:get', { workspaceId, publicId });
    const original = await read();
    const details = panel.getByRole('region', { name: 'Reminder details' });
    const edit = panel.getByRole('form', { name: 'Edit reminder' });
    await button(title).click();
    await button('Edit reminder').click();
    await edit.getByLabel('Description').fill(description);
    const save = button('Save reminder');
    await save.and(page.locator(':enabled')).waitFor();
    await disconnect();
    await owner.mutation('reminders:update', { workspaceId, operationId: randomUUID(), publicId,
      expectedRevision: original.revision, patch: { title: renamed } });
    await reconnect(async () => {
      assert.ok(await save.isDisabled(), 'a newly opened socket cannot authorize saving the old draft');
      assert.equal(await edit.getByLabel('Description').inputValue(), description);
      await confirmationTime();
    });
    await button('Review latest reminder').and(page.locator(':enabled')).waitFor();
    assert.ok(await save.isDisabled());
    await button('Review latest reminder').click();
    assert.equal(await edit.getByLabel('Title').inputValue(), renamed);
    assert.equal(await edit.getByLabel('Description').inputValue(), description);
    await save.click();
    await details.getByText(description, { exact: true }).waitFor();
    const edited = await read();
    assert.equal(edited.title, renamed);
    assert.equal(edited.description, description);
    assert.equal(edited.revision, original.revision + 2);
    assert.notEqual(edited.occurrence.publicId, original.occurrence.publicId);

    await button('Close reminder').click();
    await button('Occurrence history').click();
    // Select the cancelled occurrence by its old title. Actions belong to the current reminder.
    await button(title).click();
    await details.getByRole('heading', { name: renamed }).waitFor();
    await button('Snooze reminder').click();
    const confirm = button('Confirm snooze');
    await confirm.and(page.locator(':enabled')).waitFor();
    await disconnect();
    const stamp = await confirmationTime();
    await reconnect(async () => {
      assert.ok(await confirm.isDisabled());
      assert.equal(await confirmationTime(), stamp);
    });
    await confirm.and(page.locator(':enabled')).click();
    await details.getByText(/Snoozed/).waitFor();
    const snoozed = await read();
    assert.equal(snoozed.state, 'snoozed');
    assert.equal(snoozed.revision, edited.revision + 1);
    assert.equal(snoozed.snoozeUntil, dueAt + 15 * 60_000);
    const history = await owner.query('reminders:history', { workspaceId, paginationOpts: { cursor: null, numItems: 20 } });
    assert.equal(history.page.filter(item => item.state === 'snoozed').length, 1);
    await disconnect();
    await withdrawFixtureMembership(admin, workspaceId);
    await reconnect(async () => assert.ok(await button('Complete reminder').isDisabled()));
    await page.getByText('This workspace is no longer available.', { exact: true }).waitFor();
    assert.equal(await panel.count(), 0);
  });
});

test('History confirms a reminder that came due offline and excludes a rescheduled occurrence', {
  timeout: 180_000,
}, async t => {
  await withOpenReminders(t, 3674, async ({ page, panel, button, disconnect, reconnect, confirmationTime, owner, workspaceId }) => {
    await button('Occurrence history').click();
    const dueAt = Date.now() + 15_000;
    const create = async title => {
      const { targetPublicId: publicId } = await owner.mutation('reminders:create', {
        workspaceId, operationId: randomUUID(), reminder: { title, dueAt, timezone: 'UTC' },
      });
      return owner.query('reminders:get', { workspaceId, publicId });
    };
    const outstanding = await create('Record the inspection result');
    const rescheduled = await create('Review the first estimate');
    const revisedTitle = 'Review the revised estimate';
    const row = title => panel.getByRole('listitem').filter({ has: page.getByRole('button', { name: title, exact: true }) });
    const overdue = title => row(title).getByText('Overdue', { exact: true });
    await row(outstanding.title).waitFor();
    await row(rescheduled.title).waitFor();
    await disconnect();
    const confirmedAt = await confirmationTime();
    assert.ok(Date.now() < dueAt, 'both occurrences must still be in the future when the browser goes offline');
    await owner.mutation('reminders:update', { workspaceId, operationId: randomUUID(),
      publicId: rescheduled.publicId, expectedRevision: rescheduled.revision,
      patch: { title: revisedTitle, dueAt: dueAt + 86_400_000 } });
    await t.waitFor(() => assert.ok(Date.now() > dueAt), { timeout: 20_000, interval: 200 });
    await reconnect(async () => {
      assert.equal(await confirmationTime(), confirmedAt);
      assert.ok(await button(outstanding.title).isDisabled());
      assert.ok(await button(rescheduled.title).isDisabled());
    });
    await overdue(outstanding.title).waitFor();
    await row(rescheduled.title).getByText(/Cancelled$/).waitFor();
    await row(revisedTitle).getByText(/Pending$/).waitFor();
    assert.equal(await overdue(rescheduled.title).count(), 0);
    assert.equal(await overdue(revisedTitle).count(), 0);
    await button('Due').click();
    await overdue(outstanding.title).waitFor();
    assert.equal(await panel.getByRole('listitem').count(), 1);
    const due = await owner.query('reminders:due', { workspaceId, asOf: Date.now(), limit: 10 });
    assert.deepEqual(due.items.map(item => [item.publicId, item.occurrence.publicId, item.revision]),
      [[outstanding.publicId, outstanding.occurrence.publicId, outstanding.revision]]);
    assert.equal(due.deliveryEnabled, false);
  });
});

test('Due retains confirmed reminders through an offline focus refresh and clears them on workspace denial', {
  timeout: 180_000,
}, async t => {
  await withOpenReminders(t, 3582, async ({ page, panel, button, status, staleTime, confirmationTime,
    disconnect, reconnect, owner, admin, workspaceId }) => {
    async function createOverdue(title) {
      const { targetPublicId: publicId } = await owner.mutation('reminders:create', { workspaceId,
        operationId: randomUUID(), reminder: { title, dueAt: Date.now() - 120_000, timezone: 'UTC' } });
      const result = await owner.query('reminders:due', { workspaceId, asOf: Date.now(), limit: 2 });
      assert.equal(result.deliveryEnabled, false);
      assert.equal(result.items.length, 1);
      const item = result.items[0];
      assert.equal(item.publicId, publicId);
      assert.equal(item.occurrence.deliveryState, 'disabled');
      return item;
    }
    const first = await createOverdue('Inspect synthetic gauge');
    const row = title => panel.getByRole('listitem').filter({ has: page.getByRole('button', { name: title, exact: true }) });
    const actions = ['Edit reminder', 'Dismiss occurrence', 'Complete reminder', 'Snooze reminder', 'Remove reminder'];
    const frame = () => page.evaluate(() => new Promise(resolve => globalThis.requestAnimationFrame(resolve)));
    async function refreshDue() {
      await page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
      await frame();
    }
    async function readOnly(title, confirmed) {
      assert.ok(await row(title).isVisible(), 'The confirmed due row disappeared during an unanswered refresh');
      assert.equal(await staleTime.getAttribute('datetime'), confirmed);
      assert.ok(await button(title).isDisabled());
      for (const name of actions) assert.equal(await button(name).and(panel.locator(':enabled')).count(), 0, name);
    }
    await button('Due').click();
    await row(first.title).getByText('Overdue', { exact: true }).waitFor();
    await button(first.title).click();
    await button('Dismiss occurrence').and(panel.locator(':enabled')).waitFor();
    await disconnect();
    const firstStamp = await confirmationTime();
    await refreshDue();
    await readOnly(first.title, firstStamp);
    await owner.mutation('reminders:dismiss', { workspaceId, publicId: first.publicId, expectedRevision: first.revision,
      occurrencePublicId: first.occurrence.publicId, operationId: randomUUID() });
    await reconnect(async () => {
      await refreshDue();
      await readOnly(first.title, firstStamp);
    });
    await panel.getByText('No reminders due.', { exact: true }).waitFor();
    await status.waitFor({ state: 'detached' });
    await button('Close reminder').click();

    const second = await createOverdue('Review synthetic gauge calibration');
    await row(second.title).waitFor();
    await disconnect();
    const secondStamp = await confirmationTime();
    assert.ok(Date.parse(secondStamp) > Date.parse(firstStamp));
    await refreshDue();
    await withdrawFixtureMembership(admin, workspaceId);
    await reconnect(async () => {
      await refreshDue();
      await readOnly(second.title, secondStamp);
    });
    await page.getByText('This workspace is no longer available.', { exact: true }).waitFor();
    assert.equal(await panel.count(), 0);
    assert.equal(await page.getByText(second.title, { exact: true }).count(), 0);
  });
});
