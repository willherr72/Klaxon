import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';

test('Today and Upcoming show a waiting follow-up on the dates saved in Task Detail', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-upcoming-followup-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const credentials = { username: 'followup-' + randomUUID(), password: randomBytes(24).toString('hex') };
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const { timezone } = await owner.query('planning:getPreferences', { workspaceId });
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit',
      day: '2-digit' }).format(new Date());
    const dateAfter = days => {
      const date = new Date(today + 'T12:00:00Z');
      date.setUTCDate(date.getUTCDate() + days);
      return date.toISOString().slice(0, 10);
    };
    const oldDate = dateAfter(2);
    const missedDate = dateAfter(-2);
    const newDate = dateAfter(9);
    const publicId = randomUUID();
    const title = 'Request inspection findings';
    const anchorTitle = 'Prepare inspection checklist';
    const create = fields => owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(),
      command: { kind: 'task.create', ...fields } });
    await create({ publicId, title, status: 'waiting', followUpDate: missedDate,
      waitingPerson: 'Site inspector', waitingReason: 'Report needs approval' });
    await create({ publicId: randomUUID(), title: anchorTitle, status: 'ready', plannedDate: oldDate });

    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const page = await pageFor(browser, site, url);
      const dayLabel = new Intl.DateTimeFormat('en-US', {
        timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric',
      });
      await page.goto(entry + '#/today');
      await signIn(page, credentials.username, credentials.password);
      const todayView = page.getByRole('region', { name: 'Today', exact: true });
      await todayView.getByRole('heading', { name: 'Follow up', exact: true }).waitFor();
      const followUp = todayView.getByRole('listitem').filter({ hasText: 'Site inspector' });
      await followUp.getByText(/Report needs approval/).waitFor();
      const date = followUp.locator('time');
      assert.equal(await date.getAttribute('datetime'), missedDate);
      assert.equal(await date.innerText(), dayLabel.format(new Date(missedDate + 'T12:00:00Z')));
      await followUp.getByRole('button', { name: title, exact: true }).click();
      const field = page.getByLabel('Follow-up date', { exact: true });
      assert.equal(await field.inputValue(), missedDate);
      await field.fill(oldDate);
      await page.getByRole('button', { name: 'Save task', exact: true }).click();
      await page.getByText('Task saved.', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Close task', exact: true }).click();
      await page.waitForURL(entry + '#/today');
      await todayView.getByRole('heading', { name: 'Unplanned', exact: true }).waitFor();
      await todayView.getByRole('heading', { name: 'Follow up', exact: true }).waitFor({ state: 'detached' });
      await page.getByRole('link', { name: 'Upcoming', exact: true }).click();
      const upcoming = page.getByRole('region', { name: 'Upcoming', exact: true });
      const openTask = upcoming.getByRole('button', { name: title, exact: true });
      const row = upcoming.getByRole('listitem').filter({ has: page.getByRole('button', { name: title, exact: true }) });
      const checkFollowUp = async date => {
        await row.getByText(/\bFollow-up\b/).waitFor();
        assert.ok((await row.innerText()).includes(dayLabel.format(new Date(date + 'T12:00:00Z'))));
      };
      await checkFollowUp(oldDate);
      await openTask.click();
      await page.waitForURL(entry + '#/tasks/' + publicId);
      assert.equal(await page.getByRole('textbox', { name: 'Title', exact: true }).inputValue(), title);
      assert.equal(await field.inputValue(), oldDate);
      await field.fill(newDate);
      await page.getByRole('button', { name: 'Save task', exact: true }).click();
      await page.getByText('Task saved.', { exact: true }).waitFor();
      const saved = await owner.query('tasks:get', { workspaceId, publicId });
      assert.equal(saved.status, 'waiting');
      assert.equal(saved.followUpDate, newDate);
      assert.equal(saved.waitingPerson, 'Site inspector');
      assert.equal(saved.waitingReason, 'Report needs approval');
      assert.equal(saved.plannedDate, undefined);
      assert.equal(saved.deadline, undefined);

      await page.getByRole('button', { name: 'Close task', exact: true }).click();
      await page.waitForURL(entry + '#/upcoming');
      await upcoming.getByRole('button', { name: anchorTitle, exact: true }).waitFor();
      await openTask.waitFor({ state: 'detached' });
      await upcoming.getByRole('button', { name: 'Next week', exact: true }).click();
      await checkFollowUp(newDate);
    } finally {
      await browser.close();
    }
  }, Number(process.env.KLAXON_UPCOMING_FOLLOWUP_FIXTURE_PORT ?? 3516));
});
