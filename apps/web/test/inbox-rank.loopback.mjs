import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';

test('a saved rank moves a task across Inbox pages and survives a fresh planner sign-in', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-inbox-rank-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const credentials = { username: 'rank-' + randomUUID(), password: randomBytes(24).toString('hex') };
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const titles = [];
    const targetId = randomUUID();
    const targetTitle = 'Inspect compressor first';
    for (let rank = 1; rank <= 27; rank++) {
      const last = rank === 27;
      const title = last ? targetTitle : 'Inspect station ' + rank;
      titles.push(title);
      await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(),
        command: { kind: 'task.create', publicId: last ? targetId : randomUUID(), title, status: 'inbox', rank } });
    }
    for (const [title, rank] of [['Await final invoice', 10], ['Await site access', 2]]) {
      await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(),
        command: { kind: 'task.create', publicId: randomUUID(), title, status: 'waiting', rank } });
    }
    const readTarget = () => owner.query('tasks:get', { workspaceId, publicId: targetId });
    const before = await readTarget();
    assert.equal(before.rank, 27);
    assert.equal(before.revision, 1);

    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const openPlanner = async route => {
        const page = await pageFor(browser, site, url);
        await page.goto(entry + '#/' + route);
        await signIn(page, credentials.username, credentials.password);
        return page;
      };
      const checkTitles = async (page, expected) => {
        const links = page.getByRole('list', { name: 'Inbox tasks' }).getByRole('link');
        await links.first().waitFor();
        assert.deepEqual(await links.allTextContents(), expected);
      };
      const page = await openPlanner('inbox');
      await checkTitles(page, titles.slice(0, 25));
      const observer = await openPlanner('inbox');
      await checkTitles(observer, titles.slice(0, 25));
      const observerLoadedAt = await observer.evaluate(() => globalThis.performance.timeOrigin);
      const pager = page.getByRole('navigation', { name: 'Task pages' });
      // Paging is a quiet text control: no fill or border, but still a full pointer target.
      const next = pager.getByRole('button', { name: 'Next page', exact: true });
      const look = await next.evaluate(element => {
        const style = globalThis.getComputedStyle(element);
        return { background: style.backgroundColor, border: style.borderTopColor, height: element.getBoundingClientRect().height };
      });
      assert.equal(look.background, 'rgba(0, 0, 0, 0)');
      assert.equal(look.border, 'rgba(0, 0, 0, 0)');
      assert.ok(look.height >= 44, 'pager keeps a 44px target');
      const prev = pager.getByRole('button', { name: 'Previous page', exact: true });
      assert.ok(await prev.isDisabled());
      for (const colorScheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme });
        const textColor = element => globalThis.getComputedStyle(element).color;
        assert.notEqual(await prev.evaluate(textColor), await next.evaluate(textColor), colorScheme);
      }
      await next.click();
      await checkTitles(page, titles.slice(25));
      await page.getByRole('link', { name: targetTitle, exact: true }).click();
      await page.waitForURL(entry + '#/tasks/' + targetId);
      const details = page.getByRole('region', { name: 'Task details' });
      const rank = details.getByRole('spinbutton', { name: 'Rank', exact: true });
      assert.equal(await rank.inputValue(), '27');
      await rank.fill('-1');
      await details.getByRole('button', { name: 'Save task', exact: true }).click();
      await details.getByText('Task saved.', { exact: true }).waitFor();
      const after = await readTarget();
      assert.deepEqual(after, { ...before, rank: -1, revision: 2, updatedAt: after.updatedAt });
      const reordered = [targetTitle, ...titles.slice(0, -1)];
      const firstPage = reordered.slice(0, 25);
      await observer.getByRole('link', { name: targetTitle, exact: true }).waitFor();
      // A live Convex page can retain its original end cursor when a task moves into it.
      const observed = await observer.getByRole('list', { name: 'Inbox tasks' }).getByRole('link').allTextContents();
      assert.ok(observed.length === 25 || observed.length === 26);
      assert.deepEqual(observed, reordered.slice(0, observed.length));
      assert.equal(await observer.evaluate(() => globalThis.performance.timeOrigin), observerLoadedAt);
      await observer.getByRole('navigation', { name: 'Task pages' }).getByRole('button', { name: 'Next page' }).click();
      await checkTitles(observer, reordered.slice(observed.length));
      await observer.context().close();
      await page.getByRole('button', { name: 'Close task', exact: true }).click();
      await page.waitForURL(entry + '#/inbox');
      await pager.getByRole('button', { name: 'Previous page' }).click();
      await checkTitles(page, firstPage);
      await page.context().close();

      const fresh = await openPlanner('inbox');
      await checkTitles(fresh, firstPage);
      await fresh.getByRole('navigation', { name: 'Task pages' }).getByRole('button', { name: 'Next page' }).click();
      await checkTitles(fresh, titles.slice(24, 26));
      await fresh.context().close();

      const waiting = await openPlanner('waiting');
      const waitingTasks = waiting.getByRole('region', { name: 'Waiting', exact: true }).getByRole('listitem').getByRole('button');
      await waitingTasks.first().waitFor();
      assert.deepEqual(await waitingTasks.allTextContents(), ['Await site access', 'Await final invoice']);
    } finally {
      await browser.close();
    }
  }, 3542);
});
