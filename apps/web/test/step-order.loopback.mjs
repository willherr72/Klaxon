import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';

const { Client, StreamableHTTPClientTransport } = createRequire(new URL('../../backend/package.json', import.meta.url))('@modelcontextprotocol/client');

test('Task Detail moves tied steps, reviews concurrent edits and tracks changes across loaded pages', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-step-order-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
    const credentials = { username: 'steps-' + randomUUID(), password: randomBytes(24).toString('hex') };
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const apply = command => owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command });
    const publicId = randomUUID();
    await apply({ kind: 'task.create', publicId, title: 'Inspect pump station' });
    const task = await owner.query('tasks:get', { workspaceId, publicId });
    const taskId = task._id;
    const titles = ['Read log', 'Inspect seal', 'Check gauge', 'Record pressure', 'File report'];
    for (let i = titles.length - 1; i >= 0; i--) {
      await apply({ kind: 'step.create', taskId, publicId: 'step-' + i,
        title: titles[i], completed: i === 1, rank: 0 });
    }
    const readSteps = async () => {
      const result = await owner.query('steps:list', { workspaceId, taskId, paginationOpts: { cursor: null, numItems: 25 } });
      assert.ok(result.isDone);
      return result.page;
    };
    const initial = await readSteps();
    assert.deepEqual(initial.map(step => step.title), titles);
    const summary = rows => rows.map(({ _id, publicId, title, completed, rank }) => ({ _id, publicId, title, completed, rank }));
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const openPlanner = async route => {
        const page = await pageFor(browser, site, url);
        await page.goto(entry + '#/' + route);
        await signIn(page, credentials.username, credentials.password);
        return page;
      };
      const move = async (page, direction, expected) => {
        const details = page.getByRole('region', { name: 'Task details' });
        const steps = details.getByRole('list', { name: 'Task steps' });
        const labels = steps.getByRole('listitem').locator('label');
        await steps.getByRole('checkbox', { name: 'Check gauge' }).waitFor();
        assert.deepEqual(await labels.allInnerTexts(), titles);
        // A step's actions sit behind its own button.
        if (!await steps.getByRole('group', { name: 'Actions for Check gauge' }).count()) {
          await steps.getByRole('button', { name: 'More for Check gauge', exact: true }).click();
        }
        await steps.getByRole('group', { name: 'Actions for Check gauge' })
          .getByRole('button', { name: 'Move ' + direction, exact: true }).click();
        await details.getByText('Step moved.', { exact: true }).waitFor();
        assert.deepEqual(await labels.allInnerTexts(), expected);
        assert.deepEqual((await readSteps()).map(step => step.title), expected);
      };
      const first = await openPlanner('tasks/' + publicId);
      await move(first, 'up', [titles[0], titles[2], titles[1], titles[3], titles[4]]);
      await first.context().close();

      const activity = await openPlanner('activity');
      const moved = activity.getByRole('listitem').filter({ hasText: 'Step moved' });
      await moved.getByRole('button', { name: 'Review undo' }).click();
      const review = activity.getByRole('region', { name: 'Undo review' });
      await review.getByText('step.move · step-2 · Revision 2', { exact: true }).waitFor();
      await review.getByRole('button', { name: 'Confirm undo' }).click();
      await activity.getByText('Change undone at revision 3.', { exact: true }).waitFor();
      assert.deepEqual(summary(await readSteps()), summary(initial));
      await activity.context().close();

      const fresh = await openPlanner('tasks/' + publicId);
      await move(fresh, 'down', [titles[0], titles[1], titles[3], titles[2], titles[4]]);
      assert.deepEqual(await owner.query('tasks:get', { workspaceId, publicId }), task);
      const openDetail = fresh.getByRole('region', { name: 'Task details' });
      if (!await openDetail.getByRole('group', { name: 'Actions for Check gauge' }).count()) {
        await openDetail.getByRole('button', { name: 'More for Check gauge', exact: true }).click();
      }
      await openDetail.getByRole('group', { name: 'Actions for Check gauge' })
        .getByRole('button', { name: 'Edit step' }).click();
      const draft = openDetail.getByLabel('Step title', { exact: true });
      const ownerTitle = 'Read the spare gauge';
      await draft.fill(ownerTitle);

      const reviewer = await openPlanner('activity');
      const latestMove = reviewer.getByRole('listitem').filter({ hasText: 'Step moved' }).first();
      await latestMove.getByRole('button', { name: 'Review undo' }).click();
      const staleReview = reviewer.getByRole('region', { name: 'Undo review' });
      const target = (await readSteps()).find(step => step.publicId === 'step-2');
      await staleReview.getByText('step.move · step-2 · Revision ' + target.revision, { exact: true }).waitFor();
      const bearer = 'klx_' + randomBytes(32).toString('hex');
      await owner.mutation('agentCredentials:issue', { workspaceId, label: 'Gauge inspection helper',
        scopes: ['tasks:write'], tokenHash: createHash('sha256').update(bearer).digest('hex'), expiresAt: Date.now() + 3_600_000 });
      const agent = new Client({ name: 'step-fixture', version: '1.0' }, { versionNegotiation: { mode: 'legacy' } });
      try {
        await agent.connect(new StreamableHTTPClientTransport(new URL('/mcp', siteUrl), {
          requestInit: { headers: { Authorization: 'Bearer ' + bearer }, redirect: 'error' },
        }));
        const receipt = await agent.callTool({ name: 'update_step', arguments: { publicId: target.publicId,
          taskPublicId: publicId, expectedRevision: target.revision, title: 'Read replacement gauge',
          operationId: randomUUID(), reason: 'The installed gauge has been replaced.' } });
        assert.ok(!receipt.isError);
      } finally { await agent.close(); }
      const afterEdit = await readSteps();
      assert.deepEqual(afterEdit.map(step => step.publicId), ['step-0', 'step-1', 'step-3', 'step-2', 'step-4']);
      assert.equal(afterEdit[3].title, 'Read replacement gauge');
      await openDetail.getByRole('checkbox', { name: 'Read replacement gauge', exact: true }).waitFor({ timeout: 8_000 });
      assert.equal(await draft.inputValue(), ownerTitle);
      const history = () => owner.query('activity:list', { workspaceId, paginationOpts: { cursor: null, numItems: 25 } });
      const beforeConfirmation = await history();
      assert.ok(beforeConfirmation.isDone);
      const remoteChanges = beforeConfirmation.page.filter(event => event.targetPublicId === target.publicId && event.origin === 'mcp');
      assert.deepEqual(remoteChanges.map(event => [event.action, event.actor, event.reason, event.revision]),
        [['step.update', 'Agent - Gauge inspection helper', 'The installed gauge has been replaced.', target.revision + 1]]);
      await staleReview.getByRole('button', { name: 'Confirm undo' }).click();
      const alert = reviewer.getByRole('alert');
      await alert.waitFor();
      assert.equal(await alert.textContent(), 'A newer edit prevented this undo. The current step order was preserved.');
      assert.deepEqual(await readSteps(), afterEdit);
      assert.deepEqual((await history()).page, beforeConfirmation.page);
      await openDetail.getByRole('button', { name: 'Save step' }).click();
      await openDetail.getByRole('button', { name: 'Review latest' }).click();
      await openDetail.getByText('Latest step Read replacement gauge · Open', { exact: true }).waitFor();
      await openDetail.getByRole('button', { name: 'Keep my edits' }).click();
      assert.equal(await draft.inputValue(), ownerTitle);
      assert.deepEqual(await readSteps(), afterEdit);
      await openDetail.getByRole('button', { name: 'Save step' }).click();
      await openDetail.getByText('Step saved.', { exact: true }).waitFor();
      const saved = (await readSteps()).find(step => step.publicId === target.publicId);
      assert.equal(saved.title, ownerTitle);
      assert.equal(saved.revision, target.revision + 2);

      const extraTitles = Array.from({ length: 22 }, (_, index) => 'Inspection point ' + (index + 1));
      for (const [index, title] of extraTitles.entries()) {
        await apply({ kind: 'step.create', taskId, publicId: 'point-' + index, title });
      }
      const list = openDetail.getByRole('list', { name: 'Task steps' });
      const more = openDetail.getByRole('button', { name: 'Load more steps' });
      const firstPage = await owner.query('steps:list', { workspaceId, taskId, paginationOpts: { cursor: null, numItems: 25 } });
      assert.equal(firstPage.isDone, false);
      await more.waitFor().catch(async error => {
        throw new Error('Expected pagination after remote inserts. Detail shows ' +
          await list.getByRole('listitem').count() + ' steps.', { cause: error });
      });
      assert.equal(await list.getByRole('checkbox', { name: extraTitles.at(-1), exact: true }).count(), 0);
      await more.click();
      await list.getByRole('checkbox', { name: extraTitles.at(-1), exact: true }).waitFor();
      const removedStep = afterEdit[0];
      await apply({ kind: 'step.delete', publicId: removedStep.publicId, expectedRevision: removedStep.revision });
      const lastTitle = 'Final inspection point';
      await apply({ kind: 'step.update', publicId: 'point-21', expectedRevision: 1, patch: { title: lastTitle } });
      await list.getByRole('checkbox', { name: removedStep.title, exact: true }).waitFor({ state: 'detached' });
      await list.getByRole('checkbox', { name: lastTitle, exact: true }).waitFor();
      const expected = afterEdit.slice(1).map(step => step.publicId === target.publicId ? ownerTitle : step.title);
      assert.deepEqual(await list.getByRole('listitem').locator('label').allInnerTexts(),
        [...expected, ...extraTitles.slice(0, -1), lastTitle]);
      assert.deepEqual(await owner.query('tasks:get', { workspaceId, publicId }), task);
    } finally {
      await browser.close();
    }
  }, 3544);
});
