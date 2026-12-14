import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { exportArchive } from '../../backend/test/migration-capacity.fixture.mjs';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';

async function matchingRows(admin, table, matches) {
  let cursor = null;
  const rows = [];
  for (;;) {
    const page = await admin.query('_system/cli/tableData', {
      table, order: 'asc', paginationOpts: { cursor, numItems: 64 },
    });
    rows.push(...page.page.filter(matches));
    if (page.isDone) return rows;
    cursor = page.continueCursor;
  }
}

test('Settings resumes an interrupted discard and preserves the source and completed rehearsal', { timeout: 180_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'klaxon-discard-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const build = await mkdtemp(join(root, '.verification-discard-'));
  t.after(() => rm(build, { recursive: true, force: true }));
  const site = await assets(build);
  const small = await exportArchive(directory, 18, 1);
  const large = await exportArchive(directory, 1200, 160);

  await withLocalProvider(async ({ url, adminKey }) => {
    assert.equal(new URL(url).hostname, '127.0.0.1');
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'discard-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const login = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    owner.setAuth(login.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(),
      command: { kind: 'task.create', publicId: 'source-task', title: 'Keep original planning task' } });
    const timezone = 'America/Chicago';
    const published = await owner.mutation('imports:rehearse', { ...small, workspaceId, timezone, operationId: randomUUID() });
    const completed = await owner.query('workspaces:getOwned', { publicId: published.workspacePublicId });
    const archive = async id => (await owner.query('backups:exportWorkspace', { workspaceId: id })).archive;
    const sourceArchive = await archive(workspaceId);
    const completedArchive = await archive(completed._id);

    const address = { workspaceId, operationId: randomUUID() };
    const job = await owner.mutation('imports:beginRehearsal', { ...large, ...address, timezone });
    const advance = expectedBatch => owner.mutation('imports:continueRehearsal', { ...address, expectedBatch });
    await advance(0);
    await advance(1);
    const pending = async () => (await owner.query('imports:pendingRehearsals', {
      workspaceId, paginationOpts: { numItems: 10, cursor: null },
    })).page;
    const [stored] = await matchingRows(admin, 'legacyRehearsals', row => row.operationId === address.operationId);
    const inWorkspace = row => row.workspaceId === stored.destinationId;
    const inRun = row => row.runId === stored.runId;
    assert.ok((await matchingRows(admin, 'importMappings', inWorkspace)).length >= 400);
    assert.ok((await matchingRows(admin, 'legacyRehearsalParts', inRun)).length > 0);

    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      async function findJob(connection) {
        const page = await pageFor(browser, site, url, connection);
        await page.goto(entry + '#/settings');
        await signIn(page, credentials.username, credentials.password);
        await page.locator('[data-row="backup"]').click();
        await page.getByRole('button', { name: 'Find unfinished rehearsals' }).click();
        const row = page.getByRole('listitem').filter({ hasText: job.workspacePublicId });
        await row.waitFor();
        return { page, row };
      }
      const transport = new EventEmitter();
      let withheld = false;
      const first = await findJob({ beforeForward(frame) {
        const message = JSON.parse(frame);
        if (message.type === 'MutationResponse' && message.success && message.result?.cleanupStep === 1 && message.result.discarded === false) {
          withheld = true;
          transport.emit('withheld');
          return false;
        }
      } });
      const discard = first.row.getByRole('button', { name: 'Discard rehearsal', exact: true });
      await discard.click();
      await first.page.getByRole('button', { name: 'Keep rehearsal', exact: true }).click();
      assert.equal((await pending())[0].cleanupStep, undefined);
      await discard.click();
      await first.page.getByRole('button', { name: 'Confirm discard', exact: true }).click();
      if (!withheld) await once(transport, 'withheld', { signal: AbortSignal.timeout(30_000) });
      await first.page.context().close();
      const [interrupted] = await pending();
      assert.equal(interrupted.cleanupStep, 1);
      assert.equal(interrupted.completedBatches, 2);
      await assert.rejects(advance(2), /LEGACY_IMPORT_DISCARDED/);
      const retry = () => owner.mutation('imports:discardRehearsal', { ...address, expectedBatch: 2, expectedCleanupStep: 0 });
      assert.deepEqual(await retry(), { discarded: false, cleanupStep: 1 });

      const next = await findJob();
      assert.equal(await next.row.getByRole('button', { name: 'Resume rehearsal' }).count(), 0);
      await next.row.getByRole('button', { name: 'Continue discard', exact: true }).click();
      await next.page.getByText('Rehearsal discarded.', { exact: true }).waitFor({ timeout: 30_000 });
      assert.equal((await retry()).discarded, true);
      assert.deepEqual(await pending(), []);
      for (const table of ['lanes', 'tasks', 'taskSteps', 'reminders', 'captures', 'dayNotes', 'memberships', 'importRuns', 'importMappings']) {
        assert.deepEqual(await matchingRows(admin, table, inWorkspace), [], table);
      }
      assert.deepEqual(await matchingRows(admin, 'legacyRehearsalParts', inRun), []);
      assert.deepEqual(await matchingRows(admin, 'legacyRehearsals', row => row._id === stored._id), []);
      assert.deepEqual(await matchingRows(admin, 'workspaces', row => row._id === stored.destinationId), []);
      assert.equal(await archive(workspaceId), sourceArchive);
      assert.equal(await archive(completed._id), completedArchive);
    } finally {
      await browser.close();
    }
  }, 3636);
});
