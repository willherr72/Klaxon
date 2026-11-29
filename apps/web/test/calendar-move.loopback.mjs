import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';

test('Calendar moves future work and schedules an elapsed task block again while preserving its history', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-calendar-move-'));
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

    const { publicId, revision, ...defaults } = await query('planning:getPreferences', {});
    assert.equal(publicId, null);
    assert.equal(defaults.lockManuallyMovedBlocks, true);
    const timezone = 'Asia/Tokyo';
    await mutate('planning:updatePreferences', { expectedRevision: revision, preferences: { ...defaults, timezone } });
    // Both starts fall on the same UTC day, but belong to different Tokyo day ranges.
    const dayMs = 24 * 60 * 60_000;
    const startOfWeek = Date.now() + 7 * dayMs;
    const oldDate = new Date(startOfWeek).toISOString().slice(0, 10);
    const newDate = new Date(startOfWeek + dayMs).toISOString().slice(0, 10);
    const at = (date, time) => Date.parse(date + 'T' + time + ':00+09:00');
    const title = 'Prepare inspection notes';
    const taskPublicId = 'inspection-notes';
    const blockId = 'inspection-session';
    const deadline = { kind: 'instant', at: at(newDate, '18:00') };
    const dueAt = at(oldDate, '17:00');
    const snoozeUntil = at(oldDate, '19:30');
    await mutate('tasks:apply', { command: { kind: 'task.create', publicId: taskPublicId, title, status: 'ready', deadline } });
    await mutate('calendar:apply', { command: { kind: 'block.create', publicId: blockId, taskPublicId, timezone,
      startAt: at(oldDate, '15:00'), endAt: at(oldDate, '15:45') } });
    const { targetPublicId: reminderId } = await mutate('reminders:create', { reminder: {
      taskPublicId, title: 'Ask for inspection readings', timezone, dueAt,
    } });
    const readReminder = () => query('reminders:get', { publicId: reminderId });
    const pending = await readReminder();
    await mutate('reminders:snooze', { publicId: reminderId, expectedRevision: pending.revision,
      occurrencePublicId: pending.occurrence.publicId, snoozeUntil });

    const readTask = () => query('tasks:get', { publicId: taskPublicId });
    const calendar = localDate => query('calendar:list', { localDate, view: 'day', timezone });
    const [originalTask, snoozed, source, destination] = await Promise.all([
      readTask(), readReminder(), calendar(oldDate), calendar(newDate),
    ]);
    assert.deepEqual(originalTask.deadline, deadline);
    assert.equal(snoozed.taskPublicId, taskPublicId);
    assert.equal(snoozed.dueAt, dueAt);
    assert.equal(snoozed.nextTriggerAt, snoozeUntil);
    assert.equal(snoozed.occurrence.state, 'snoozed');
    assert.equal(snoozed.occurrence.snoozeUntil, snoozeUntil);
    assert.ok(snoozed.occurrence.publicId);
    assert.equal(source.blocks.length, 1);
    const [block] = source.blocks;
    assert.equal(block.publicId, blockId);
    assert.equal(block.taskPublicId, taskPublicId);
    assert.equal(block.locked, false);
    assert.deepEqual(destination.blocks, []);

    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const page = await pageFor(browser, site, url);
      await page.goto(entry + '#/calendar');
      await signIn(page, credentials.username, credentials.password);
      const date = page.getByLabel('Calendar date');
      await date.fill(oldDate);
      const grid = page.getByRole('region', { name: 'Day calendar' });
      const scheduled = page.getByRole('list', { name: 'With a block on this day' });
      const unscheduled = page.getByRole('list', { name: 'Without a block on this day' });
      const scheduleButton = { name: 'Schedule ' + title, exact: true };
      await scheduled.getByRole('button', scheduleButton).waitFor();
      await grid.getByRole('button', { name: 'Edit block: ' + title }).click();
      const editor = page.getByRole('form', { name: 'Edit time block' });
      await editor.getByLabel('Start', { exact: true }).fill(newDate + 'T08:00');
      await editor.getByLabel('End', { exact: true }).fill(newDate + 'T08:45');
      await editor.getByRole('button', { name: 'Review placement' }).click();
      const dateLabel = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone, weekday: 'long', month: 'long', day: 'numeric',
      }).format(at(newDate, '08:00'));
      await editor.getByRole('status').filter({ hasText: 'Available · ' + dateLabel }).waitFor();
      assert.deepEqual(await calendar(oldDate), source);
      assert.deepEqual(await calendar(newDate), destination);
      await editor.getByRole('button', { name: 'Save placement' }).click();
      await page.getByText('Time block saved.', { exact: true }).waitFor();
      await page.getByText('No blocks or events.', { exact: true }).waitFor();
      await unscheduled.getByRole('button', scheduleButton).waitFor();
      await date.fill(newDate);
      await scheduled.getByRole('button', scheduleButton).waitFor();
      const moved = grid.getByRole('group', { name: title, exact: true });
      await moved.getByText('Locked', { exact: true }).waitFor();
      await moved.getByText(/8:00 AM.*–8:45 AM/).waitFor();

      const [afterSource, afterDestination] = await Promise.all([calendar(oldDate), calendar(newDate)]);
      assert.deepEqual(afterSource.blocks, []);
      assert.deepEqual(afterDestination.blocks, [{ ...block, revision: block.revision + 1, locked: true,
        localDate: newDate, startAt: at(newDate, '08:00'), endAt: at(newDate, '08:45') }]);
      const [saved] = afterDestination.blocks;
      assert.equal(saved.endAt - saved.startAt, block.endAt - block.startAt);
      assert.deepEqual(await readTask(), originalTask);
      assert.deepEqual(await readReminder(), snoozed);

      // An elapsed, locked session is part of the record of the earlier day.
      const pastDate = new Date(Date.now() - 3 * dayMs).toISOString().slice(0, 10);
      const elapsedId = 'original-inspection-session';
      await mutate('calendar:apply', { command: { kind: 'block.create', publicId: elapsedId,
        taskPublicId, timezone, locked: true, startAt: at(pastDate, '09:00'), endAt: at(pastDate, '09:45') } });
      const past = await calendar(pastDate);
      assert.equal(past.blocks[0].publicId, elapsedId);
      await date.fill(pastDate);
      await grid.getByRole('group', { name: title, exact: true }).getByText(/9:00 AM.*–9:45 AM/).waitFor();
      await grid.getByRole('button', { name: 'Edit block: ' + title }).click();
      await page.getByRole('button', { name: 'Schedule again', exact: true }).click();
      const again = page.getByRole('form', { name: 'Schedule again' });
      await again.getByLabel('Start', { exact: true }).fill(newDate + 'T08:00');
      await again.getByRole('button', { name: 'Review placement' }).click();
      await again.getByRole('status').filter({ hasText: 'Choose a time outside these reservations.' }).waitFor();
      assert.equal(await again.getByRole('button', { name: 'Save placement' }).count(), 0);
      await again.getByLabel('Start', { exact: true }).fill(newDate + 'T09:00');
      await again.getByRole('button', { name: 'Review placement' }).click();
      await again.getByRole('status').filter({ hasText: 'Available' }).waitFor();
      assert.deepEqual(await calendar(pastDate), past);
      assert.deepEqual(await calendar(newDate), afterDestination);
      await again.getByRole('button', { name: 'Save placement' }).click();
      await page.getByText('New time block scheduled.', { exact: true }).waitFor();

      assert.deepEqual(await calendar(pastDate), past);
      await date.fill(newDate);
      await grid.getByRole('group', { name: title, exact: true }).filter({ hasText: /9:00 AM.*–9:45 AM/ }).waitFor();
      assert.equal(await grid.getByRole('group', { name: title, exact: true }).count(), 2);
      const { blocks } = await calendar(newDate);
      assert.equal(blocks.length, 2);
      const next = blocks.find(row => row.publicId !== blockId);
      assert.ok(next);
      assert.notEqual(next.publicId, elapsedId);
      assert.deepEqual(next, { ...past.blocks[0], publicId: next.publicId, revision: 1, localDate: newDate,
        startAt: at(newDate, '09:00'), endAt: at(newDate, '09:45') });
      const { page: history } = await query('activity:list', { paginationOpts: { cursor: null, numItems: 25 } });
      const events = history.filter(row => row.action === 'block.continue');
      assert.equal(events.length, 1);
      assert.equal(events[0].targetPublicId, next.publicId);
      const reason = 'Continued from block ' + elapsedId + ' (' + new Date(past.blocks[0].startAt).toISOString()
        + ') to ' + new Date(next.startAt).toISOString();
      assert.equal(events[0].reason, reason);
      assert.deepEqual(await readTask(), originalTask);
      assert.deepEqual(await readReminder(), snoozed);
      await page.goto(entry + '#/activity');
      const activity = page.getByRole('listitem').filter({ hasText: 'Scheduled another block for unfinished work' });
      await activity.getByText(reason, { exact: true }).waitFor();
    } finally {
      await browser.close();
    }
  }, Number(process.env.KLAXON_CALENDAR_MOVE_FIXTURE_PORT ?? 3504));
});
