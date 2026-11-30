import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';

test('the planner advances a repeating task once and a restored workspace can continue its own series', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-recurring-tasks-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const login = { username: 'repeat-' + randomUUID(), password: randomBytes(24).toString('hex') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, login);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', login);
    assert.equal(session.status, 'complete');
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const first = randomUUID();
    const apply = (scope, command, operationId = randomUUID()) =>
      owner.mutation('tasks:apply', { workspaceId: scope, operationId, command });
    const task = (scope, publicId) => owner.query('tasks:get', { workspaceId: scope, publicId });
    const backup = async scope => (await owner.query('backups:exportWorkspace', { workspaceId: scope })).archive;
    const due = { kind: 'date', date: '2027-03-08' };
    await apply(workspaceId, { kind: 'task.create', publicId: first, status: 'ready', title: 'Review stock levels',
      estimateMinutes: 25, tags: ['stockroom'], deadline: due });
    await owner.mutation('reminders:create', { workspaceId, operationId: randomUUID(), reminder: {
      taskPublicId: first, title: 'Check the initial stock count', dueAt: Date.UTC(2027, 2, 7, 16), timezone: 'America/Chicago',
    } });
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const page = await pageFor(browser, site, url);
      await page.goto(entry + '#/tasks/' + first);
      await signIn(page, login.username, login.password);
      const detail = page.getByRole('region', { name: 'Task details' });
      await detail.getByLabel('Planned date', { exact: true }).fill('2027-03-07');
      await detail.getByLabel('Repeat', { exact: true }).selectOption('weekly');
      await detail.getByRole('button', { name: 'Save task', exact: true }).click();
      await detail.getByText('Task saved.', { exact: true }).waitFor();
      await detail.getByRole('button', { name: 'Complete task', exact: true }).click();
      const nextLink = detail.getByRole('link', { name: 'Open next occurrence', exact: true });
      await nextLink.waitFor();
      const completed = await task(workspaceId, first);
      assert.equal(completed.status, 'done');
      assert.deepEqual(completed.deadline, due);
      const nextId = completed.repeatSuccessorPublicId;
      assert.ok(nextId && nextId !== first);
      await nextLink.click();
      await page.waitForURL(entry + '#/tasks/' + nextId);
      await detail.getByRole('button', { name: 'Complete task', exact: true }).waitFor();
      assert.equal(await detail.getByLabel('Planned date', { exact: true }).inputValue(), '2027-03-14');
      assert.equal(await detail.getByLabel('Repeat', { exact: true }).inputValue(), 'weekly');
      const next = await task(workspaceId, nextId);
      assert.equal(next.revision, 1);
      assert.equal(next.status, 'ready');
      assert.equal(next.estimateMinutes, 25);
      assert.deepEqual(next.tags, ['stockroom']);
      assert.equal(next.deadline, undefined);

      const archive = await backup(workspaceId);
      const payload = JSON.parse(archive).payload;
      assert.equal(payload.tasks.length, 2);
      assert.deepEqual(payload.reminders.map(reminder => reminder.taskId), [first]);
      const { workspaceId: copy } = await owner.mutation('backups:restoreWorkspace', { archive, operationId: randomUUID() });
      assert.equal(await backup(copy), archive);
      const reopened = await apply(copy, { kind: 'task.reopen', publicId: first, expectedRevision: completed.revision });
      await apply(copy, { kind: 'task.update', publicId: first, expectedRevision: reopened.revision, patch: { status: 'done' } });
      assert.equal((await task(copy, first)).repeatSuccessorPublicId, nextId);
      assert.equal((await task(copy, nextId)).revision, 1);
      const daily = await apply(copy, { kind: 'task.update', publicId: nextId, expectedRevision: 1, patch: { repeat: 'daily' } });
      const finish = { kind: 'task.update', publicId: nextId, expectedRevision: daily.revision, patch: { status: 'done' } };
      const operationId = randomUUID();
      const receipt = await apply(copy, finish, operationId);
      assert.deepEqual(await apply(copy, finish, operationId), receipt);
      const third = await task(copy, (await task(copy, nextId)).repeatSuccessorPublicId);
      assert.equal(third.plannedDate, '2027-03-15');
      assert.equal(third.repeat, 'daily');
      await apply(copy, { kind: 'task.update', publicId: third.publicId, expectedRevision: third.revision,
        patch: { repeat: null, status: 'done' } });
      assert.equal((await task(copy, third.publicId)).repeatSuccessorPublicId, undefined);
      assert.equal(JSON.parse(await backup(copy)).payload.tasks.length, 3);
      assert.equal(await backup(workspaceId), archive);
    } finally {
      await browser.close();
    }
  }, 3564);
});
