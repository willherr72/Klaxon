import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';

test('Upcoming pages through a crowded week and moves an undated commitment into its planned week', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-upcoming-pages-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const credentials = { username: 'upcoming-' + randomUUID(), password: randomBytes(24).toString('hex') };
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const { timezone } = await owner.query('planning:getPreferences', { workspaceId });
    const dateAfter = days => new Date(Date.now() + days * 86_400_000);
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
    const plannedDate = day.format(dateAfter(2));
    const expected = new Map();
    const createTask = async (title, fields) => {
      const publicId = randomUUID();
      await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(),
        command: { kind: 'task.create', publicId, title, status: 'ready', ...fields } });
      return publicId;
    };
    // Crossing a page boundary within one date and status exercises continuation inside one source.
    for (let i = 1; i <= 25; i++) {
      const title = 'Prepare checklist ' + i;
      expected.set(title, await createTask(title, { plannedDate }));
    }
    const later = day.format(dateAfter(4));
    const commitment = await createTask('Submit estimate', { deadline: { kind: 'date', date: later } });
    expected.set('Submit estimate', commitment);
    expected.set('Send dispatch', await createTask('Send dispatch', { deadline: { kind: 'instant', at: dateAfter(4).getTime() } }));
    expected.set('Request confirmation', await createTask('Request confirmation', { status: 'waiting', followUpDate: later }));
    const reminderTitle = 'Check equipment';
    await owner.mutation('reminders:create', { workspaceId, operationId: randomUUID(),
      reminder: { title: reminderTitle, dueAt: dateAfter(5).getTime(), timezone } });
    expected.set(reminderTitle, null);
    const nextWeekTitle = 'Review next shipment';
    await createTask(nextWeekTitle, { plannedDate: day.format(dateAfter(9)) });

    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const page = await pageFor(browser, site, url);
      await page.goto(entry + '#/upcoming');
      await signIn(page, credentials.username, credentials.password);
      const upcoming = page.getByRole('region', { name: 'Upcoming', exact: true });
      const rows = upcoming.getByRole('listitem');
      const pages = upcoming.getByRole('navigation', { name: 'Upcoming item pages' });
      const next = pages.getByRole('button', { name: 'Next page' });
      const previous = pages.getByRole('button', { name: 'Previous page' });
      const titles = async () => {
        await rows.first().waitFor();
        return (await rows.allInnerTexts()).map(row => {
          const title = row.split('\n').find(line => expected.has(line));
          assert.ok(title, 'Unexpected item in the crowded week: ' + row);
          return title;
        });
      };
      const first = await titles();
      await pages.waitFor();
      assert.ok(await previous.isDisabled());
      assert.ok(await next.isEnabled());

      const seen = [...first];
      const visited = [first];
      while (await next.isEnabled()) {
        const priorTitle = seen.at(-1);
        await next.click();
        await upcoming.getByText(priorTitle, { exact: true }).waitFor({ state: 'hidden' });
        const current = await titles();
        for (const title of current) {
          assert.ok(!seen.includes(title), 'Item appeared twice: ' + title);
          seen.push(title);
        }
        visited.push(current);
      }
      assert.deepEqual(seen.toSorted(), [...expected.keys()].toSorted());

      for (const earlier of visited.slice(0, -1).reverse()) {
        await previous.click();
        await upcoming.getByText(earlier[0], { exact: true }).waitFor();
        assert.deepEqual(await titles(), earlier);
      }
      await next.click();
      const second = visited[1];
      const taskTitle = second.find(title => expected.get(title));
      await upcoming.getByRole('button', { name: taskTitle, exact: true }).click();
      await page.waitForURL(entry + '#/tasks/' + expected.get(taskTitle));
      assert.equal(await page.getByRole('textbox', { name: 'Title', exact: true }).inputValue(), taskTitle);
      await page.getByRole('button', { name: 'Close task', exact: true }).click();
      await page.waitForURL(entry + '#/upcoming');
      await upcoming.getByText(taskTitle, { exact: true }).waitFor();
      assert.deepEqual(await titles(), second);

      await upcoming.getByRole('button', { name: 'Next week', exact: true }).click();
      await upcoming.getByRole('button', { name: nextWeekTitle, exact: true }).waitFor();
      assert.equal(await rows.count(), 1);
      await upcoming.getByRole('button', { name: 'Previous week', exact: true }).click();
      await upcoming.getByText(first[0], { exact: true }).waitFor();
      assert.deepEqual(await titles(), first);
      assert.ok(await previous.isDisabled());

      await next.click();
      await upcoming.getByText(second[0], { exact: true }).waitFor();
      await upcoming.getByRole('button', { name: 'Without a planned date', exact: true }).click();
      await upcoming.getByRole('button', { name: 'Submit estimate', exact: true }).click();
      await page.waitForURL(entry + '#/tasks/' + commitment);
      const detail = page.getByRole('region', { name: 'Task details' });
      const newDate = day.format(dateAfter(9));
      await detail.getByLabel('Planned date', { exact: true }).fill(newDate);
      await detail.getByRole('button', { name: 'Save task', exact: true }).click();
      await detail.getByText('Task saved.', { exact: true }).waitFor();
      const saved = await owner.query('tasks:get', { workspaceId, publicId: commitment });
      assert.equal(saved.plannedDate, newDate);
      assert.deepEqual(saved.deadline, { kind: 'date', date: later });
      await detail.getByRole('button', { name: 'Close task', exact: true }).click();
      await page.waitForURL(entry + '#/upcoming');
      await upcoming.getByRole('button', { name: 'Send dispatch', exact: true }).waitFor();
      await upcoming.getByRole('button', { name: 'Submit estimate', exact: true }).waitFor({ state: 'hidden' });
      await upcoming.getByRole('button', { name: 'By week', exact: true }).click();
      await upcoming.getByText(second[0], { exact: true }).waitFor();
      assert.deepEqual(await titles(), second);
      await upcoming.getByRole('button', { name: 'Next week', exact: true }).click();
      await upcoming.getByRole('button', { name: nextWeekTitle, exact: true }).waitFor();
      await upcoming.getByRole('button', { name: 'Submit estimate', exact: true }).waitFor();
      assert.equal(await rows.count(), 2);
    } finally {
      await browser.close();
    }
  }, Number(process.env.KLAXON_UPCOMING_PAGES_FIXTURE_PORT ?? 3538));
});
