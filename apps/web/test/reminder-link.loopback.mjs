import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';

test('a reminder link survives sign-in and stays in its workspace after that reminder is deleted', { timeout: 180_000 }, async t => {
  const output = await mkdtemp(join(root, '.verification-reminder-link-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output, undefined, 'browser-planner');
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'reminder-link-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    owner.setAuth(session.tokens.accessToken);
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const personal = await owner.mutation('workspaces:ensurePersonal', {});
      const write = (name, workspaceId, args) => owner.mutation(name, { workspaceId, operationId: randomUUID(), ...args });
      const title = 'Check the restored schedule';
      const taskPublicId = randomUUID();
      const taskTitle = 'Review the schedule';
      await write('tasks:apply', personal._id, { command: { kind: 'task.create', publicId: taskPublicId, title: taskTitle } });
      const { targetPublicId: publicId } = await write('reminders:create', personal._id, {
        reminder: { title, timezone: 'UTC', dueAt: Date.now() + 86_400_000, taskPublicId },
      });
      const { archive } = await owner.query('backups:exportWorkspace', { workspaceId: personal._id });
      const copy = await owner.mutation('backups:restoreWorkspace', { operationId: randomUUID(), archive });
      const originalTitle = 'Check the personal schedule';
      await write('reminders:update', personal._id, { publicId, expectedRevision: 1, patch: { title: originalTitle } });
      await write('reminders:activate', copy.workspaceId, { publicId, expectedRevision: 1 });

      async function read(workspaceId) {
        const [reminder, history] = await Promise.all([
          owner.query('reminders:get', { workspaceId, publicId }),
          owner.query('reminders:history', { workspaceId, paginationOpts: { numItems: 10, cursor: null } }),
        ]);
        assert.ok(history.isDone);
        return { reminder, occurrences: history.page };
      }
      const personalBefore = await read(personal._id);
      const before = await read(copy.workspaceId);
      assert.equal(before.reminder.title, title);
      assert.equal(before.reminder.occurrence.state, 'pending');
      assert.equal(before.occurrences.length, 1);
      assert.equal(personalBefore.reminder.publicId, before.reminder.publicId);
      assert.notEqual(personalBefore.reminder.title, title);
      const link = new URL(entry);
      link.searchParams.set('workspace', copy.workspacePublicId);
      link.hash = '#/reminders/' + encodeURIComponent(publicId);
      const page = await pageFor(browser, site, url);
      await page.goto(link.href);
      await signIn(page, credentials.username, credentials.password);
      const details = page.getByRole('region', { name: 'Reminder details' });
      await details.getByRole('heading', { name: title, exact: true }).waitFor();
      assert.equal(page.url(), link.href);
      await details.getByRole('button', { name: 'Open ' + taskTitle, exact: true }).click();
      await page.waitForURL(u => u.hash === '#/tasks/' + taskPublicId && u.search === link.search);
      await page.getByRole('button', { name: 'Close task', exact: true }).click();
      await page.waitForURL(link.href);
      await details.getByRole('heading', { name: title, exact: true }).waitFor();
      const close = details.getByRole('button', { name: 'Close reminder' });
      await close.click();
      await page.waitForURL(u => u.hash === '#/reminders' && u.search === link.search);
      await page.getByRole('button', { name: title, exact: true }).waitFor();
      assert.deepEqual(await read(copy.workspaceId), before);

      await write('reminders:remove', copy.workspaceId, { publicId, expectedRevision: before.reminder.revision });
      const afterDeletion = await read(copy.workspaceId);
      assert.equal(afterDeletion.reminder, null);
      await page.goto(link.href);
      await details.getByText('This reminder is no longer available.', { exact: true }).waitFor();
      assert.equal(await page.getByText(originalTitle, { exact: true }).count(), 0);
      await close.click();
      await page.waitForURL(u => u.hash === '#/reminders' && u.search === link.search);
      await details.waitFor({ state: 'hidden' });
      assert.deepEqual(await read(copy.workspaceId), afterDeletion);
      assert.deepEqual(await read(personal._id), personalBefore);
    } finally {
      await browser.close();
      await owner.mutation('auth:signOut', { refreshToken: session.tokens.refreshToken });
    }
  }, 3794);
});
