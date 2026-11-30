import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn, withdrawFixtureMembership } from './planner-fixture.mjs';

test('Calendar reviews an overbooked day and applies only the placement that fits', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-overbooked-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'calendar-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const mutate = (name, args) => owner.mutation(name, { workspaceId, operationId: randomUUID(), ...args });
    const query = (name, args) => owner.query(name, { workspaceId, ...args });

    // Next Monday stays in the future on both the browser and backend clocks.
    const monday = new Date();
    monday.setUTCDate(monday.getUTCDate() + 7 - (monday.getUTCDay() + 6) % 7);
    const localDate = monday.toISOString().slice(0, 10);
    const at = time => Date.parse(localDate + 'T' + time + ':00Z');
    const timezone = 'UTC';
    await mutate('planning:updatePreferences', { expectedRevision: 0, preferences: {
      timezone, workHours: [{ weekday: 0, startMinute: 540, endMinute: 630 }], breaks: [],
      bufferMinutes: 0, discretionaryMinutes: 0, lockManuallyMovedBlocks: true,
    } });
    const meeting = { publicId: 'handover', title: 'Shift handover', startAt: at('09:00'), endAt: at('09:30') };
    await mutate('calendar:apply', { command: { kind: 'block.create', ...meeting, timezone, locked: true } });
    const estimate = { publicId: 'estimate', title: 'Revise service estimate', estimateMinutes: 45,
      deadline: { kind: 'instant', at: at('12:00') } };
    const report = { publicId: 'report', title: 'Write inspection report', estimateMinutes: 30,
      deadline: { kind: 'instant', at: at('16:00') } };
    const reminders = [];
    for (const task of [estimate, report]) {
      await mutate('tasks:apply', { command: { kind: 'task.create', status: 'ready', ...task } });
      const { targetPublicId } = await mutate('reminders:create', { reminder: {
        taskPublicId: task.publicId, title: 'Check progress on ' + task.title,
        timezone, dueAt: task.deadline.at - 30 * 60_000,
      } });
      reminders.push(targetPublicId);
    }
    const tasks = () => Promise.all([estimate, report].map(({ publicId }) => query('tasks:get', { publicId })));
    const remindersWithOccurrences = () => Promise.all(reminders.map(publicId => query('reminders:get', { publicId })));
    const calendar = () => query('calendar:list', { localDate, timezone, view: 'day' });
    const plan = () => query('planning:getDayPlan', { localDate });
    const [originalTasks, originalReminders, originalCalendar] = await Promise.all([tasks(), remindersWithOccurrences(), calendar()]);
    assert.deepEqual(originalTasks.map(task => task.deadline), [estimate.deadline, report.deadline]);
    for (const [i, reminder] of originalReminders.entries()) {
      assert.equal(reminder.taskPublicId, originalTasks[i].publicId);
      assert.equal(reminder.occurrence.state, 'pending');
      assert.equal(reminder.nextTriggerAt, originalTasks[i].deadline.at - 30 * 60_000);
    }
    assert.equal(originalCalendar.blocks.length, 1);

    // Fill the first destination page before the selected task moves into it.
    for (let index = 0; index < 26; index++) {
      await mutate('tasks:apply', { command: { kind: 'task.create', publicId: randomUUID(),
        title: 'Existing work item ' + (index + 1), status: 'in_progress' } });
    }
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const page = await pageFor(browser, site, url);
      await page.goto(entry + '#/calendar');
      await signIn(page, credentials.username, credentials.password);
      await page.getByLabel('Calendar date').fill(localDate);
      const grid = page.getByRole('region', { name: 'Day calendar' });
      await grid.getByRole('group', { name: meeting.title, exact: true }).getByText('Locked').waitFor();
      const preview = page.getByRole('button', { name: 'Preview day plan' });
      const include = title => page.getByRole('checkbox', { name: 'Include ' + title + ' in plan', exact: true });
      await include(estimate.title).waitFor();
      const extra = { publicId: 'extra', title: 'Verify quote totals' };
      await mutate('tasks:apply', { command: { kind: 'task.create', ...extra, status: 'ready' } });
      await include(extra.title).check({ timeout: 10_000 });
      const revised = 'Confirm updated quote totals';
      await mutate('tasks:apply', { command: { kind: 'task.update', publicId: extra.publicId,
        expectedRevision: 1, patch: { title: revised, status: 'in_progress' } } });
      const firstPage = await query('tasks:list', { filter: { kind: 'status', status: 'in_progress' },
        paginationOpts: { cursor: null, numItems: 25 } });
      assert.equal(firstPage.isDone, false);
      assert.ok(firstPage.page.every(task => task.publicId !== extra.publicId));
      await include(revised).waitFor({ timeout: 10_000 });
      assert.ok(await include(revised).isChecked(), 'Selection follows the task to its new active status');
      assert.equal(await include(extra.title).count(), 0);
      await mutate('tasks:apply', { command: { kind: 'task.update', publicId: extra.publicId,
        expectedRevision: 2, patch: { status: 'done' } } });
      await include(revised).waitFor({ state: 'detached' });
      assert.ok(await preview.isDisabled(), 'Completing the only selected task clears the selection');
      for (const task of [estimate, report]) {
        await page.getByRole('checkbox', { name: 'Include ' + task.title + ' in plan' }).check();
      }
      await preview.click();
      const review = page.getByRole('region', { name: 'Review day plan' });
      const slot = '9:30 AM UTC–10:15 AM UTC';
      await review.getByText('Add · ' + estimate.title + ' · ' + slot, { exact: true }).waitFor();
      await review.getByRole('heading', { name: 'Unscheduled' }).waitFor();
      await review.getByText(report.title + ' · Insufficient capacity · 30 min remaining', { exact: true }).waitFor();
      assert.equal(await review.getByRole('listitem').count(), 2);
      assert.deepEqual(await calendar(), originalCalendar);
      assert.equal(await plan(), null);

      await review.getByRole('button', { name: 'Apply plan' }).click();
      await page.getByText('Day plan applied.', { exact: true }).waitFor();
      await grid.getByRole('group', { name: estimate.title, exact: true }).getByText(slot, { exact: true }).waitFor();
      assert.equal(await grid.getByRole('group', { name: report.title, exact: true }).count(), 0);

      const { blocks } = await calendar();
      assert.equal(blocks.length, 2);
      assert.deepEqual(blocks.find(block => block.publicId === meeting.publicId), originalCalendar.blocks[0]);
      const placed = blocks.find(block => block.taskPublicId === estimate.publicId);
      assert.ok(placed);
      assert.deepEqual([placed.startAt, placed.endAt], [at('09:30'), at('10:15')]);
      assert.ok(meeting.endAt <= placed.startAt);
      assert.deepEqual((await plan()).focusTaskIds, [originalTasks[0]._id]);
      assert.deepEqual(await tasks(), originalTasks);
      assert.deepEqual(await remindersWithOccurrences(), originalReminders);
      await page.getByRole('button', { name: 'New time block', exact: true }).click();
      const blockTitle = page.getByLabel('Block title', { exact: true });
      await blockTitle.fill('Unsubmitted block title');
      await withdrawFixtureMembership(admin, workspaceId);
      await page.getByText('This workspace is no longer available.', { exact: true }).waitFor({ timeout: 10_000 });
      assert.equal(await blockTitle.count(), 0);
      assert.equal(await grid.count(), 0);
    } finally {
      await browser.close();
    }
  }, Number(process.env.KLAXON_OVERBOOKED_FIXTURE_PORT ?? 3366));
});
