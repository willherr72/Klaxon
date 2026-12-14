import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { exportArchive } from '../../backend/test/migration-capacity.fixture.mjs';
import { assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';

const cli = fileURLToPath(new URL('../../../tools/migration/export_legacy.py', import.meta.url));

test('a fresh planner resumes a committed batch and the full workspace matches its SQLite source', { timeout: 240_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'klaxon-batched-migration-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const build = await mkdtemp(join(root, '.verification-batched-migration-'));
  t.after(() => rm(build, { recursive: true, force: true }));
  const original = await exportArchive(directory, 2000, 330, 1024 * 1024);
  const manifestHash = createHash('sha256').update(original.manifest).digest('hex');
  const source = join(directory, 'export-2000');
  const site = await assets(build);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'batched-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const login = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    owner.setAuth(login.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const paginationOpts = { cursor: null, numItems: 5 };
    const pending = () => owner.query('imports:pendingRehearsals', { workspaceId, paginationOpts });
    const workspaces = () => owner.query('workspaces:list', { paginationOpts });
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      let responseLost = false;
      const transport = new EventEmitter();
      const first = await pageFor(browser, site, url, { beforeForward(frame) {
        const message = JSON.parse(frame);
        if (message.type === 'MutationResponse' && message.success && message.result?.completedBatches === 1) {
          responseLost = true;
          transport.emit('responseLost');
          return false;
        }
      } });
      await first.goto(entry + '#/settings');
      await signIn(first, credentials.username, credentials.password);
      await first.locator('[data-row="backup"]').click();
      await first.getByLabel('Legacy export files').setInputFiles(Object.keys(original).map(key => join(source, key + '.json')));
      await first.getByLabel('Rehearsal timezone').fill('America/Chicago');
      await first.getByRole('button', { name: 'Review rehearsal', exact: true }).click();
      await first.getByText(manifestHash, { exact: true }).waitFor();
      await first.getByRole('button', { name: 'Create rehearsal', exact: true }).click();
      if (!responseLost) await once(transport, 'responseLost', { signal: AbortSignal.timeout(30_000) });
      assert.ok(responseLost, 'one successful checkpoint response was withheld from the first tab');
      await first.context().close();

      const staged = await pending();
      assert.equal(staged.page.length, 1);
      const [job] = staged.page;
      assert.equal(job.manifestHash, manifestHash);
      assert.equal(job.completedBatches, 1);
      assert.equal((await workspaces()).page.length, 1);
      await assert.rejects(owner.query('workspaces:getOwned', { publicId: job.workspacePublicId }), /WORKSPACE_UNAVAILABLE/);
      const replay = await owner.mutation('imports:continueRehearsal', { workspaceId, operationId: job.operationId, expectedBatch: 0 });
      assert.equal(replay.completedBatches, 1);
      const advance = () => owner.mutation('imports:continueRehearsal',
        { workspaceId, operationId: job.operationId, expectedBatch: 1 }, { skipQueue: true });
      for (const result of await Promise.all([advance(), advance()])) assert.equal(result.completedBatches, 2);

      const resumed = await pageFor(browser, site, url);
      await resumed.goto(entry + '#/settings');
      await signIn(resumed, credentials.username, credentials.password);
      await resumed.locator('[data-row="backup"]').click();
      await resumed.getByRole('button', { name: 'Find unfinished rehearsals' }).click();
      await resumed.getByText(manifestHash, { exact: true }).waitFor();
      await resumed.getByRole('button', { name: 'Resume rehearsal', exact: true }).click();
      const open = resumed.getByRole('link', { name: 'Open the imported copy' });
      await open.waitFor({ timeout: 60_000 });
      assert.equal(new URL(await open.getAttribute('href'), entry).searchParams.get('workspace'), job.workspacePublicId);
      const target = await owner.query('workspaces:getOwned', { publicId: job.workspacePublicId });
      const run = await owner.query('imports:reviewSummary', { workspaceId: target._id });
      assert.equal(run.state, 'verified');
      assert.equal(run.archiveHash, manifestHash);
      assert.equal(run.counts.reduce((total, row) => total + row.imported, 0), 2000);
      assert.equal((await pending()).page.length, 0);
      assert.equal((await workspaces()).page.length, 2);

      await open.click();
      const exportButton = resumed.getByRole('button', { name: 'Export workspace', exact: true });
      await Promise.race([exportButton.waitFor(), resumed.getByLabel('Username').waitFor()]);
      if (await resumed.getByLabel('Username').isVisible()) await signIn(resumed, credentials.username, credentials.password);
      const [download] = await Promise.all([resumed.waitForEvent('download'), exportButton.click()]);
      assert.equal(await download.failure(), null);
      const copy = await readFile(await download.path(), 'utf8');
      const { payload } = JSON.parse(copy);
      assert.equal(payload.tasks.length, 330);
      assert.equal(payload.taskSteps.length, 660);
      const compared = execFileSync('python', ['-B', cli, 'compare', '--backup', await download.path(),
        '--output', source, '--timezone', 'America/Chicago'], { encoding: 'utf8', windowsHide: true });
      assert.match(compared, /^Destination differences: 0$/m);
      const restored = await owner.mutation('backups:restoreWorkspace', { archive: copy, operationId: randomUUID() });
      assert.notEqual(restored.workspaceId, target._id);
      assert.equal((await owner.query('backups:exportWorkspace', { workspaceId: restored.workspaceId })).archive, copy);
      t.diagnostic(`Reconciled 2000 entries in ${job.totalBatches} batches; portable archive ${Buffer.byteLength(copy)} bytes`);
    } finally {
      await browser.close();
    }
  }, 3624);
});
