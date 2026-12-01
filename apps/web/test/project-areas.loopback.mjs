import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn, withdrawFixtureMembership } from './planner-fixture.mjs';

test('Work and Personal filter the project directory while Today shows planned tasks from both areas', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-project-areas-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'areas-' + randomUUID(), password: randomBytes(24).toString('hex') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const login = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(login.status, 'complete');
    owner.setAuth(login.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const apply = command => owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command });
    const work = { name: 'Workshop maintenance', area: 'wOrK', task: 'Calibrate the drill press' };
    const personal = { name: 'Home garden', area: 'Personal', task: 'Plant the herb bed' };
    const club = { name: 'Book club', area: 'Community' };
    for (const { name, area } of [work, personal, club]) {
      await apply({ kind: 'project.create', publicId: randomUUID(), name, area });
    }
    const followUp = 'Workshop follow-up';
    await apply({ kind: 'project.create', publicId: randomUUID(), name: followUp, area: 'Work', rank: 1 });
    const workPage = cursor => owner.query('projects:list', { workspaceId, area: 'work', paginationOpts: { cursor, numItems: 1 } });
    const first = await workPage(null);
    assert.deepEqual(first.page.map(row => row.name), [work.name]);
    assert.equal(first.isDone, false);
    const second = await workPage(first.continueCursor);
    assert.deepEqual(second.page.map(row => row.name), [followUp]);
    const { page: projects } = await owner.query('projects:list', { workspaceId,
      paginationOpts: { cursor: null, numItems: 25 } });
    // Keep the workspace day away from midnight for the duration of this check.
    const now = new Date();
    const timezone = now.getUTCHours() < 12 ? 'Asia/Tokyo' : 'America/Los_Angeles';
    const plannedDate = new Intl.DateTimeFormat('en-CA', { timeZone: timezone,
      year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    await owner.mutation('planning:updatePreferences', { workspaceId, operationId: randomUUID(), expectedRevision: 0,
      preferences: { timezone, workHours: [], breaks: [], bufferMinutes: 0,
        discretionaryMinutes: 0, lockManuallyMovedBlocks: true } });
    for (const { name, task } of [work, personal]) {
      const projectId = projects.find(project => project.name === name)._id;
      await apply({ kind: 'task.create', publicId: randomUUID(), title: task, projectId, plannedDate,
        status: 'ready', priority: 'high' });
    }

    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const page = await pageFor(browser, site, url);
      await page.goto(entry + '#/projects');
      await signIn(page, credentials.username, credentials.password);
      const project = name => page.getByRole('button', { name, exact: true });
      const task = title => page.getByRole('list', { name: 'Project tasks' })
        .getByRole('button', { name: title, exact: true });
      const area = page.getByRole('group', { name: 'Project area', exact: true });
      const areaButton = label => area.getByRole('button', { name: label, exact: true });
      for (const { name } of [work, personal, club]) await project(name).waitFor();
      assert.equal(await areaButton('All areas').getAttribute('aria-pressed'), 'true');

      await areaButton('Work').click();
      await project(personal.name).waitFor({ state: 'hidden' });
      await project(work.name).click();
      await task(work.task).waitFor();
      assert.equal(await project(personal.name).count(), 0);
      assert.equal(await project(club.name).count(), 0);
      assert.equal(await task(personal.task).count(), 0);

      await project('All projects').click();
      await areaButton('Personal').click();
      await project(personal.name).waitFor();
      assert.equal(await project(work.name).count(), 0);
      assert.equal(await project(club.name).count(), 0);
      assert.equal(await task(work.task).count(), 0);
      await project(personal.name).click();
      await task(personal.task).waitFor();
      assert.equal(await task(work.task).count(), 0);

      await page.getByRole('button', { name: 'New project', exact: true }).click();
      assert.equal(await page.getByLabel('Area', { exact: true }).inputValue(), 'Personal');
      await page.getByLabel('Project name', { exact: true }).fill('Home repairs');
      await page.getByRole('button', { name: 'Create project', exact: true }).click();
      await page.getByText('Project created.', { exact: true }).waitFor();
      await project('All projects').click();
      await project('Home repairs').waitFor();
      assert.equal(await areaButton('Personal').getAttribute('aria-pressed'), 'true');

      await page.getByRole('link', { name: 'Today', exact: true }).click();
      const today = page.getByRole('region', { name: 'Today', exact: true })
        .getByRole('region', { name: 'Tasks', exact: true });
      await today.getByRole('heading', { name: 'Planned for today', exact: true }).waitFor();
      for (const { task: title } of [work, personal]) {
        await today.getByRole('button', { name: title, exact: true }).waitFor();
      }
      // Withdraw the disposable owner's membership during a project edit.
      await page.getByRole('link', { name: 'Projects', exact: true }).click();
      await project(work.name).click();
      await task(work.task).waitFor();
      await page.getByRole('button', { name: 'Edit project', exact: true }).click();
      const nameDraft = page.getByLabel('Project name', { exact: true });
      await nameDraft.fill('Unconfirmed workshop rename');
      await withdrawFixtureMembership(admin, workspaceId);
      await page.getByText('This workspace is no longer available.', { exact: true }).waitFor({ timeout: 10_000 });
      await nameDraft.waitFor({ state: 'detached', timeout: 10_000 });
      assert.equal(await page.getByText(work.name, { exact: true }).count(), 0);
      assert.equal(await task(work.task).count(), 0);
      assert.equal(await page.getByRole('button', { name: 'New project', exact: true }).and(page.locator(':enabled')).count(), 0);
    } finally {
      await browser.close();
      await owner.mutation('auth:signOut', { refreshToken: login.tokens.refreshToken });
    }
  }, 3496);
});
