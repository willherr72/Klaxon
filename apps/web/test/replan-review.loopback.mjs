import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';

async function withReviewCalendar(t, port, check) {
  const output = await mkdtemp(join(root, '.verification-replan-review-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'review-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    owner.setAuth(session.tokens.accessToken);
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
      const write = (name, args) => owner.mutation(name, { workspaceId, operationId: randomUUID(), ...args });
      const openCalendar = async localDate => {
        const page = await pageFor(browser, site, url);
        await page.goto(entry + '#/calendar');
        await signIn(page, credentials.username, credentials.password);
        await page.getByLabel('Calendar date').fill(localDate);
        return page;
      };
      await check({ owner, workspaceId, write, openCalendar });
    } finally {
      await browser.close();
      await owner.mutation('auth:signOut', { refreshToken: session.tokens.refreshToken });
    }
  }, port);
}

test('Calendar shows the original and proposed times before applying an urgent replan', { timeout: 180_000 }, async t => {
  await withReviewCalendar(t, 3798, async ({ owner, workspaceId, write, openCalendar }) => {
    const tomorrow = new Date(Date.now() + 86_400_000);
    const localDate = tomorrow.toISOString().slice(0, 10);
    const at = hour => Date.parse(localDate + 'T' + hour + ':00:00Z');
    const weekday = (tomorrow.getUTCDay() + 6) % 7;
    await write('planning:updatePreferences', { expectedRevision: 0, preferences: {
      timezone: 'UTC', workHours: [{ weekday, startMinute: 540, endMinute: 660 }], breaks: [],
      bufferMinutes: 0, discretionaryMinutes: 0, lockManuallyMovedBlocks: true,
    } });
    const routine = { publicId: 'supplies', title: 'Sort workshop supplies', priority: 'low' };
    const urgent = { publicId: 'dispatch', title: 'Approve morning dispatch', priority: 'urgent',
      deadline: { kind: 'instant', at: at('10') } };
    const create = task => write('tasks:apply', { command: { kind: 'task.create', status: 'ready',
      plannedDate: localDate, estimateMinutes: 60, ...task } });
    await create(routine);
    const initial = await write('planning:preview', { localDate, taskPublicIds: [routine.publicId], expectedDayPlanRevision: null });
    await write('planning:apply', { publicId: initial.publicId, expectedRevision: initial.revision });
    await create(urgent);
    const blocks = async () => (await owner.query('calendar:list', { workspaceId, view: 'day', localDate })).blocks;
    const plan = () => owner.query('planning:getDayPlan', { workspaceId, localDate });
    const before = await blocks();
    assert.equal(before.length, 1);
    assert.partialDeepStrictEqual(before[0], { taskPublicId: routine.publicId, startAt: at('09'), endAt: at('10'), locked: false });
    const originalPlan = await plan();

    const page = await openCalendar(localDate);
    const grid = page.getByRole('region', { name: 'Day calendar' });
    const originalTime = '9:00 AM UTC–10:00 AM UTC';
    const proposedTime = '10:00 AM UTC–11:00 AM UTC';
    const block = task => grid.getByRole('group', { name: task.title, exact: true });
    await block(routine).getByText(originalTime, { exact: true }).waitFor();
    for (const task of [urgent, routine]) {
      await page.getByRole('checkbox', { name: 'Include ' + task.title + ' in plan', exact: true }).check();
    }
    await page.getByRole('button', { name: 'Preview day plan' }).click();
    const review = page.getByRole('region', { name: 'Review day plan' });
    await review.getByText('Add · ' + urgent.title + ' · ' + originalTime, { exact: true }).waitFor();
    await review.getByText('Move ' + routine.title + ' from ' + originalTime + ' to ' + proposedTime, { exact: true }).waitFor();
    assert.deepEqual(await blocks(), before);
    assert.deepEqual(await plan(), originalPlan);
    await review.getByRole('button', { name: 'Apply plan' }).click();
    await page.getByText('Day plan applied.', { exact: true }).waitFor();
    await block(urgent).getByText(originalTime, { exact: true }).waitFor();
    await block(routine).getByText(proposedTime, { exact: true }).waitFor();
    const applied = await blocks();
    assert.equal(applied.length, 2);
    assert.partialDeepStrictEqual(applied.find(row => row.taskPublicId === routine.publicId), {
      publicId: before[0].publicId, revision: before[0].revision + 1, startAt: at('10'), endAt: at('11'),
    });
    assert.partialDeepStrictEqual(applied.find(row => row.taskPublicId === urgent.publicId), {
      startAt: at('09'), endAt: urgent.deadline.at,
    });
    assert.equal((await plan()).revision, originalPlan.revision + 1);
  });
});

test('Calendar adds only the extra half hour when a saved hour grows to ninety minutes', { timeout: 180_000 }, async t => {
  await withReviewCalendar(t, 3804, async ({ owner, workspaceId, write, openCalendar }) => {
    const date = new Date(Date.now() + 86_400_000);
    const localDate = date.toISOString().slice(0, 10);
    const at = time => Date.parse(localDate + 'T' + time + ':00Z');
    const weekday = (date.getUTCDay() + 6) % 7;
    await write('planning:updatePreferences', { expectedRevision: 0, preferences: {
      timezone: 'UTC', workHours: [
        { weekday, startMinute: 540, endMinute: 600 },
        { weekday, startMinute: 720, endMinute: 750 },
      ], breaks: [], bufferMinutes: 0, discretionaryMinutes: 0, lockManuallyMovedBlocks: true,
    } });
    const publicId = 'inspection';
    const title = 'Prepare inspection report';
    await write('tasks:apply', { command: { kind: 'task.create', publicId, title, status: 'ready',
      plannedDate: localDate, estimateMinutes: 60 } });
    const initial = await write('planning:preview', { localDate, taskPublicIds: [publicId], expectedDayPlanRevision: null });
    await write('planning:apply', { publicId: initial.publicId, expectedRevision: initial.revision });
    const blocks = async () => (await owner.query('calendar:list', { workspaceId, view: 'day', localDate })).blocks;
    const saved = await blocks();
    assert.equal(saved.length, 1);
    assert.partialDeepStrictEqual(saved[0], { taskPublicId: publicId, startAt: at('09:00'), endAt: at('10:00'),
      origin: 'automation', locked: false });
    const task = await owner.query('tasks:get', { workspaceId, publicId });
    await write('tasks:apply', { command: { kind: 'task.update', publicId, expectedRevision: task.revision,
      patch: { estimateMinutes: 90 } } });

    const page = await openCalendar(localDate);
    const grid = page.getByRole('region', { name: 'Day calendar' });
    const taskBlocks = grid.getByRole('group', { name: title, exact: true });
    const morning = '9:00 AM UTC–10:00 AM UTC';
    const noon = '12:00 PM UTC–12:30 PM UTC';
    await taskBlocks.getByText(morning, { exact: true }).waitFor();
    const include = page.getByRole('checkbox', { name: 'Include ' + title + ' in plan', exact: true });
    const preview = page.getByRole('button', { name: 'Preview day plan' });
    await include.check();
    await preview.click();
    const review = page.getByRole('region', { name: 'Review day plan' });
    await review.waitFor();
    assert.deepEqual(await review.getByRole('listitem').allTextContents(), ['Add · ' + title + ' · ' + noon]);
    assert.deepEqual(await blocks(), saved);
    await review.getByRole('button', { name: 'Apply plan' }).click();
    await page.getByText('Day plan applied.', { exact: true }).waitFor();
    await taskBlocks.getByText(noon, { exact: true }).waitFor();
    await taskBlocks.getByText(morning, { exact: true }).waitFor();
    const applied = await blocks();
    assert.equal(applied.length, 2);
    assert.deepEqual(applied.find(block => block.publicId === saved[0].publicId), saved[0]);
    assert.partialDeepStrictEqual(applied.find(block => block.publicId !== saved[0].publicId),
      { taskPublicId: publicId, startAt: at('12:00'), endAt: at('12:30') });

    await include.check();
    await preview.click();
    await review.getByText('No time block changes proposed.', { exact: true }).waitFor();
    assert.equal(await review.getByRole('heading', { name: 'Unscheduled' }).count(), 0);
    assert.deepEqual(await blocks(), applied);
  });
});

test('Calendar requires a fresh preview after a second session changes a selected task', { timeout: 180_000 }, async t => {
  await withReviewCalendar(t, 3806, async ({ owner, workspaceId, write, openCalendar }) => {
    const tomorrow = new Date(Date.now() + 86_400_000);
    const localDate = tomorrow.toISOString().slice(0, 10);
    const weekday = (tomorrow.getUTCDay() + 6) % 7;
    await write('planning:updatePreferences', { expectedRevision: 0, preferences: {
      timezone: 'UTC', workHours: [{ weekday, startMinute: 540, endMinute: 660 }], breaks: [],
      bufferMinutes: 0, discretionaryMinutes: 0, lockManuallyMovedBlocks: true,
    } });
    const publicId = 'inspection-report';
    const title = 'Draft inspection report';
    const updatedTitle = 'Draft and verify inspection report';
    await write('tasks:apply', { command: { kind: 'task.create', publicId, title, status: 'ready',
      plannedDate: localDate, estimateMinutes: 30 } });
    const readTask = () => owner.query('tasks:get', { workspaceId, publicId });
    const readPlan = () => owner.query('planning:getDayPlan', { workspaceId, localDate });
    const readBlocks = async () => (await owner.query('calendar:list', { workspaceId, view: 'day', localDate })).blocks;
    const history = async () => {
      const events = await owner.query('activity:list', { workspaceId, paginationOpts: { cursor: null, numItems: 25 } });
      assert.ok(events.isDone);
      return events.page;
    };

    const page = await openCalendar(localDate);
    const include = name => page.getByRole('checkbox', { name: 'Include ' + name + ' in plan', exact: true });
    await include(title).check();
    const preview = page.getByRole('button', { name: 'Preview day plan' });
    await preview.click();
    const review = page.getByRole('region', { name: 'Review day plan' });
    const apply = review.getByRole('button', { name: 'Apply plan' });
    const originalPlacement = review.getByText('Add · ' + title + ' · 9:00 AM UTC–9:30 AM UTC', { exact: true });
    await originalPlacement.waitFor();
    await apply.and(page.locator(':enabled')).waitFor();
    const previews = (await history()).filter(event => event.action === 'planning.preview');
    assert.equal(previews.length, 1);
    const [originalPreview] = previews;

    // The HTTP client and the Calendar browser signed in to separate owner sessions.
    const { revision } = await readTask();
    await write('tasks:apply', { command: { kind: 'task.update', publicId, expectedRevision: revision,
      patch: { title: updatedTitle, estimateMinutes: 75 } } });
    const updatedTask = await readTask();
    assert.partialDeepStrictEqual(updatedTask, { revision: revision + 1, title: updatedTitle, estimateMinutes: 75 });
    await review.getByRole('status').filter({ hasText: /changed since this preview/i }).filter({ hasText: title }).waitFor();
    assert.ok(await originalPlacement.isVisible());
    assert.ok(await apply.isDisabled());
    await assert.rejects(write('planning:apply', { publicId: originalPreview.targetPublicId,
      expectedRevision: originalPreview.revision }), error => error.data?.code === 'PLAN_CONTEXT_CHANGED');
    assert.equal(await readPlan(), null);
    assert.deepEqual(await readBlocks(), []);
    assert.deepEqual(await readTask(), updatedTask);

    await review.getByRole('button', { name: 'Discard preview' }).click();
    await review.waitFor({ state: 'detached' });
    await include(updatedTitle).check();
    await preview.click();
    const updatedSlot = '9:00 AM UTC–10:15 AM UTC';
    await review.getByText('Add · ' + updatedTitle + ' · ' + updatedSlot, { exact: true }).waitFor();
    assert.equal(await readPlan(), null);
    assert.deepEqual(await readBlocks(), []);
    await apply.click();
    await page.getByText('Day plan applied.', { exact: true }).waitFor();
    await page.getByRole('region', { name: 'Day calendar' }).getByRole('group', { name: updatedTitle, exact: true })
      .getByText(updatedSlot, { exact: true }).waitFor();
    const blocks = await readBlocks();
    assert.equal(blocks.length, 1);
    assert.partialDeepStrictEqual(blocks[0], { taskPublicId: publicId, taskTitle: updatedTitle,
      startAt: Date.parse(localDate + 'T09:00:00Z'), endAt: Date.parse(localDate + 'T10:15:00Z') });
    assert.partialDeepStrictEqual(await readPlan(), { revision: 1, focusTaskIds: [updatedTask._id] });
    assert.deepEqual(await readTask(), updatedTask);
    const events = await history();
    const applied = events.filter(event => event.action === 'planning.apply');
    assert.equal(applied.length, 1);
    const previewIds = events.filter(event => event.action === 'planning.preview').map(event => event.targetPublicId);
    assert.deepEqual(previewIds, [applied[0].targetPublicId, originalPreview.targetPublicId]);
    assert.notEqual(applied[0].targetPublicId, originalPreview.targetPublicId);
  });
});
