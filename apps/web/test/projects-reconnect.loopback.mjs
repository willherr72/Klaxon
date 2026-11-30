import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn, withdrawFixtureMembership } from './planner-fixture.mjs';

test('a disconnected project board waits for changed and unchanged reads and clears on access loss', { timeout: 180_000 }, async t => {
  const build = await mkdtemp(join(root, '.verification-projects-reconnect-'));
  t.after(() => rm(build, { recursive: true, force: true }));
  const site = await assets(build);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'board-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const login = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    owner.setAuth(login.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const apply = command => owner.mutation('tasks:apply', { command, workspaceId, operationId: randomUUID() });
    await apply({ kind: 'project.create', name: 'Routine inspection', publicId: 'inspection' });
    const directory = await owner.query('projects:list', { workspaceId, paginationOpts: { cursor: null, numItems: 25 } });
    const projectId = directory.page[0]._id;
    const title = 'Inspect bearing';
    const revised = 'Replace bearing';
    await apply({ kind: 'task.create', publicId: 'bearing', projectId, title });
    await owner.mutation('organization:createLane', { operationId: randomUUID(), publicId: 'repair', workspaceId, projectId, name: 'Repair' });
    const { lanes } = await owner.query('organization:lanes', { workspaceId, projectId });
    const laneId = lanes.find(lane => lane.name === 'Repair')._id;

    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const connection = { offline: false };
      const page = await pageFor(browser, site, url, connection);
      await page.goto(entry + '#/projects');
      await signIn(page, credentials.username, credentials.password);
      const board = page.getByRole('region', { name: 'Projects', exact: true });
      const button = name => board.getByRole('button', { name, exact: true });
      const move = name => board.getByLabel('Move ' + name + ' to lane');
      const status = board.getByRole('status').filter({ hasText: /last confirmed/i });
      await button('Routine inspection').click();
      await button('Board').click();
      await move(title).and(page.locator(':enabled')).waitFor();

      async function disconnect() {
        connection.offline = true;
        await page.context().setOffline(true);
        connection.disconnect();
        await status.filter({ hasText: /offline/i }).waitFor();
        const timestamp = await status.locator('time').getAttribute('datetime');
        assert.ok(Number.isFinite(Date.parse(timestamp)));
        return timestamp;
      }
      async function reconnect(name, timestamp) {
        const release = Promise.withResolvers();
        let received = false;
        connection.beforeForward = () => { received = true; return release.promise; };
        try {
          connection.offline = false;
          await page.context().setOffline(false);
          await t.waitFor(() => assert.ok(received), { timeout: 15_000 });
          await status.filter({ hasText: /checking/i }).waitFor();
          assert.equal(await status.locator('time').getAttribute('datetime'), timestamp);
          assert.ok(await button(name).isVisible());
          assert.ok(await move(name).isDisabled());
          assert.ok(await button('New project').isDisabled());
          assert.ok(await button('New lane').isDisabled());
        } finally {
          delete connection.beforeForward;
          release.resolve();
        }
      }
      const first = await disconnect();
      await apply({ kind: 'task.update', publicId: 'bearing', expectedRevision: 1, patch: { title: revised } });
      await reconnect(title, first);
      await move(revised).and(page.locator(':enabled')).waitFor();
      await status.waitFor({ state: 'detached' });
      assert.equal(await button(title).count(), 0);
      const second = await disconnect();
      assert.ok(Date.parse(second) > Date.parse(first));
      await reconnect(revised, second);
      await move(revised).and(page.locator(':enabled')).waitFor();
      await move(revised).selectOption(laneId);
      await board.getByText('Task moved.', { exact: true }).waitFor();
      assert.partialDeepStrictEqual(await owner.query('tasks:get', { workspaceId, publicId: 'bearing' }), {
        laneId, projectId, revision: 3, title: revised,
      });
      await button('Edit project').click();
      await page.getByLabel('Project name', { exact: true }).fill('Unsubmitted new name');
      const third = await disconnect();
      await withdrawFixtureMembership(admin, workspaceId);
      await reconnect(revised, third);
      await page.getByText('This workspace is no longer available.', { exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: revised }).count(), 0);
      assert.equal(await page.getByLabel('Project name', { exact: true }).count(), 0);
      assert.equal(await status.count(), 0);
    } finally {
      await browser.close();
    }
  }, 3644);
});
