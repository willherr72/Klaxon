import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';

test('a relative agent move and undo preserve the order of the other tasks on the open project board', { timeout: 180_000 }, async t => {
  const output = await mkdtemp(join(root, '.verification-board-order-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
    const credentials = { username: 'board-' + randomUUID(), password: randomBytes(24).toString('hex') };
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId, publicId: workspacePublicId } = await owner.mutation('workspaces:ensurePersonal', {});
    const apply = command => owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command });
    await apply({ kind: 'project.create', publicId: 'workshop', name: 'Workshop' });
    const { page: [project] } = await owner.query('projects:list', { workspaceId, paginationOpts: { cursor: null, numItems: 2 } });
    const original = ['z-inspect', 'm-repair', 'a-confirm', 'x-file'];
    for (const publicId of original) {
      await apply({ kind: 'task.create', publicId, title: publicId.slice(2), projectId: project._id,
        rank: publicId === 'x-file' ? 5 : 0 });
    }
    const bearer = 'klx_' + randomBytes(32).toString('hex');
    const grant = await owner.mutation('agentCredentials:issue', { workspaceId, label: 'Workshop organizer',
      scopes: ['tasks:read', 'tasks:write', 'activity:undo'], expiresAt: Date.now() + 3_600_000,
      tokenHash: createHash('sha256').update(bearer).digest('hex') });
    const call = async (path, args) => {
      const response = await fetch(new URL('/api/v1/' + path, siteUrl), { method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bearer },
        body: JSON.stringify({ workspacePublicId, ...args }), signal: AbortSignal.timeout(10_000) });
      assert.equal(response.status, 200);
      return response.json();
    };
    const agentOrder = async () => {
      const args = { filter: { kind: 'project', projectPublicId: project.publicId }, limit: 3 };
      const first = await call('tasks/list', args);
      assert.ok(first.nextCursor);
      const second = await call('tasks/list', { ...args, cursor: first.nextCursor });
      assert.equal(second.nextCursor, null);
      return [...first.items, ...second.items].map(row => row.publicId);
    };
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const openBoard = async workspace => {
        const page = await pageFor(browser, site, url);
        const address = new URL(entry + '#/projects');
        if (workspace) address.searchParams.set('workspace', workspace);
        await page.goto(address.href);
        await signIn(page, credentials.username, credentials.password);
        if (workspace) await page.getByText('Workspace ID ' + workspace, { exact: true }).waitFor();
        await page.getByRole('button', { name: 'Workshop', exact: true }).click();
        await page.getByRole('button', { name: 'Board', exact: true }).click();
        return page.getByRole('region', { name: 'No lane', exact: true }).getByRole('button');
      };
      const checkBoard = async (buttons, ids) => {
        const titles = ids.map(id => id.slice(2));
        await buttons.nth(titles.indexOf('file')).filter({ hasText: /^file$/ }).waitFor();
        assert.deepEqual(await buttons.allInnerTexts(), titles);
      };
      assert.deepEqual(await agentOrder(), original);
      const board = await openBoard();
      await checkBoard(board, original);

      const move = { publicId: 'x-file', lanePublicId: null, beforePublicId: 'm-repair', expectedRevision: 1,
        reason: 'File the inspection before the repair.', operationId: randomUUID() };
      const receipt = await call('tasks/move', move);
      assert.equal(receipt.revision, 2);
      assert.deepEqual(await call('tasks/move', move), receipt);
      const reordered = ['z-inspect', 'x-file', 'm-repair', 'a-confirm'];
      assert.deepEqual(await agentOrder(), reordered);
      await checkBoard(board, reordered);

      await call('activity/undo', { eventPublicId: receipt.activityEventPublicId, expectedRevision: receipt.revision,
        reason: 'Restore the reviewed order.', operationId: randomUUID() });
      assert.deepEqual(await agentOrder(), original);
      await checkBoard(board, original);

      const backup = await owner.query('backups:exportWorkspace', { workspaceId });
      const copy = await owner.mutation('backups:restoreWorkspace', { archive: backup.archive, operationId: randomUUID() });
      assert.notEqual(copy.workspaceId, workspaceId);
      const restored = await openBoard(copy.workspacePublicId);
      await checkBoard(restored, original);
      assert.deepEqual(await owner.query('backups:exportWorkspace', { workspaceId: copy.workspaceId }), backup);
    } finally {
      await browser.close();
      await owner.mutation('agentCredentials:revoke', { workspaceId, publicId: grant.publicId });
    }
  }, 3578);
});
