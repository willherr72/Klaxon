import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, disconnectPlanner, entry, pageFor, root, signIn, withdrawFixtureMembership, withHeldReconnect } from './planner-fixture.mjs';

test('a thought edit survives a revision conflict, promotion and restore into a second workspace', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-promoted-capture-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const credentials = { username: 'capture-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const captureId = randomUUID();
    const originalBody = 'Check the spindle clearance.';
    const originalTag = 'fabrication';
    const body = 'Measure the gantry clearance before mounting the fixture.';
    const tags = ['assembly', 'inspection'];
    const title = 'Check the new mounting position';
    await owner.mutation('captures:apply', { workspaceId, operationId: randomUUID(), command: {
      kind: 'capture.create', publicId: captureId, body: originalBody, tags: [originalTag],
    } });

    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      // Thoughts are the Notes page's second tab.
      async function openThoughts(workspacePublicId) {
        const thoughts = new URL(entry);
        if (workspacePublicId) thoughts.searchParams.set('workspace', workspacePublicId);
        thoughts.hash = '/thoughts';
        const page = await pageFor(browser, site, url);
        await page.goto(thoughts.href);
        await signIn(page, credentials.username, credentials.password);
        return page;
      }
      const captureRow = (page, text = body) => page.getByRole('list', { name: 'Thoughts' }).getByRole('listitem')
        .filter({ has: page.getByText(text, { exact: true }) });
      const writer = await openThoughts();
      const writerCaptures = writer.getByRole('region', { name: 'Thoughts', exact: true });
      await writerCaptures.getByLabel('Search thoughts').fill('spindle');
      await writerCaptures.getByRole('button', { name: 'Search', exact: true }).click();
      await captureRow(writer, originalBody).getByRole('button', { name: 'Edit', exact: true }).click();
      const textField = writer.getByLabel('Thought text');
      const tagField = writer.getByLabel('Tags', { exact: true });
      const saveChanges = writer.getByRole('button', { name: 'Save changes', exact: true });
      await tagField.fill(tags.join('\n'));
      await owner.mutation('captures:apply', { workspaceId, operationId: randomUUID(), command: {
        kind: 'capture.update', publicId: captureId, expectedRevision: 1, body,
      } });
      await writerCaptures.getByText('No matching thoughts.', { exact: true }).waitFor();
      await saveChanges.click();
      await writer.getByRole('alert').filter({ hasText: 'This thought changed elsewhere.' }).waitFor();
      const review = writer.locator('dl').filter({ has: writer.getByText('Latest saved text', { exact: true }) });
      await review.getByText(body, { exact: true }).waitFor();
      await review.getByText('Latest saved tags', { exact: true }).waitFor();
      await review.getByText(originalTag, { exact: true }).waitFor();
      assert.ok(await saveChanges.isDisabled());
      assert.equal(await textField.inputValue(), originalBody);
      assert.equal(await tagField.inputValue(), tags.join('\n'));

      await writer.getByRole('button', { name: 'Use latest revision' }).click();
      assert.equal(await textField.inputValue(), body);
      assert.equal(await tagField.inputValue(), tags.join('\n'));
      const beforeSave = await owner.query('captures:list', { workspaceId,
        paginationOpts: { cursor: null, numItems: 2 } });
      assert.equal(beforeSave.page[0].publicId, captureId);
      assert.deepEqual(beforeSave.page[0].tags, [originalTag]);
      await saveChanges.click();
      await writer.getByText('Thought updated.', { exact: true }).waitFor();
      await writerCaptures.getByRole('button', { name: 'Clear search', exact: true }).click();
      await captureRow(writer).getByRole('button', { name: 'Promote to task' }).click();
      await writer.getByLabel('Promoted task title').fill(title);
      await writer.getByRole('button', { name: 'Create task', exact: true }).click();
      await writer.getByRole('link', { name: 'Open created task', exact: true }).waitFor();
      await writer.context().close();

      const result = await owner.query('tasks:list', { workspaceId, filter: { kind: 'status', status: 'inbox' },
        paginationOpts: { cursor: null, numItems: 2 } });
      assert.equal(result.page.length, 1);
      const taskPublicId = result.page[0].publicId;
      const readTask = id => owner.query('tasks:get', { workspaceId: id, publicId: taskPublicId });

      async function reopenFromSearch(workspacePublicId) {
        const page = await openThoughts(workspacePublicId);
        const captures = page.getByRole('region', { name: 'Thoughts', exact: true });
        await captures.getByText('No thoughts yet.', { exact: true }).waitFor();
        await captures.getByLabel('Search thoughts').fill('gantry');
        await captures.getByRole('button', { name: 'Search', exact: true }).click();
        const row = captureRow(page);
        await row.waitFor();
        for (const tag of tags) assert.ok(await row.getByText(tag, { exact: true }).isVisible());
        const link = row.getByRole('link', { name: 'Open promoted task', exact: true });
        assert.equal(await link.count(), 1, 'A promoted capture search result must link to its task');
        const destination = new URL(entry);
        if (workspacePublicId) destination.searchParams.set('workspace', workspacePublicId);
        destination.hash = '/tasks/' + taskPublicId;
        assert.equal(new URL(await link.getAttribute('href'), page.url()).href, destination.href);
        await link.press('Enter');
        await page.waitForURL(destination.href);
        const detail = page.getByRole('region', { name: 'Task details' });
        assert.equal(await detail.getByLabel('Title', { exact: true }).inputValue(), title);
        assert.equal(await detail.getByLabel('Description / notes').inputValue(), body);
        return { page, detail, link };
      }
      const source = await reopenFromSearch();
      assert.deepEqual((await readTask(workspaceId)).tags, tags);
      await source.detail.getByRole('button', { name: 'Close task' }).click();
      await source.page.waitForURL(entry + '#/thoughts');
      assert.equal(await source.page.getByLabel('Search thoughts').inputValue(), 'gantry');
      await source.link.and(source.page.locator(':focus')).waitFor();
      await source.page.context().close();

      const { archive } = await owner.query('backups:exportWorkspace', { workspaceId });
      const copy = await owner.mutation('backups:restoreWorkspace', { archive, operationId: randomUUID() });
      const restored = await reopenFromSearch(copy.workspacePublicId);
      const copyTitle = 'Confirm clearance in the restored workspace';
      await restored.detail.getByLabel('Title', { exact: true }).fill(copyTitle);
      await restored.detail.getByText('Saved', { exact: true }).waitFor();
      const copiedTask = await readTask(copy.workspaceId);
      assert.equal(copiedTask.title, copyTitle);
      assert.deepEqual(copiedTask.tags, tags);
      assert.equal((await readTask(workspaceId)).title, title);
    } finally {
      await browser.close();
    }
  }, 3548);
});

test('thought editing waits for its list on reconnect and closes after membership withdrawal', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-capture-reconnect-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const credentials = { username: 'capture-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const { tokens } = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    owner.setAuth(tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const publicId = randomUUID();
    const body = 'Measure clearance before assembly';
    const draft = 'Bring the gauge to the next inspection';
    const command = data => owner.mutation('captures:apply', { workspaceId, operationId: randomUUID(),
      command: { publicId, ...data } });
    await command({ kind: 'capture.create', body });
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const connection = { offline: false };
      const page = await pageFor(browser, site, url, connection);
      await page.goto(entry + '#/thoughts');
      await signIn(page, credentials.username, credentials.password);
      const captures = page.getByRole('region', { name: 'Thoughts', exact: true });
      // A thought can be changed only over a list read on the current connection.
      const edit = captures.getByRole('button', { name: 'Edit', exact: true });
      await edit.and(page.locator(':enabled')).waitFor();
      await disconnectPlanner(page, connection);
      await withHeldReconnect(t, page, connection, async () => assert.ok(await edit.isDisabled()));
      await edit.and(page.locator(':enabled')).waitFor({ timeout: 5000 });
      await edit.click();
      const text = captures.getByLabel('Thought text');
      const save = captures.getByRole('button', { name: 'Save changes' });
      await text.fill(draft);
      async function reconnect(offlineAction) {
        await disconnectPlanner(page, connection);
        assert.equal(await text.inputValue(), draft);
        assert.ok(await save.isDisabled());
        if (offlineAction) await offlineAction();
        await withHeldReconnect(t, page, connection, async () => {
          assert.equal(await text.inputValue(), draft);
          assert.ok(await save.isDisabled(), 'opening the WebSocket must not unlock the existing thought');
        });
      }
      await reconnect();
      await save.and(page.locator(':enabled')).waitFor();
      await reconnect(() => command({ kind: 'capture.update', expectedRevision: 1, body, tags: ['inspected'] }));
      await captures.getByText('inspected', { exact: true }).waitFor();
      await save.click();
      await captures.getByText('This thought changed elsewhere.', { exact: true }).waitFor();
      await captures.getByRole('button', { name: 'Use latest revision' }).click();
      assert.equal(await text.inputValue(), draft);
      assert.equal(await captures.getByLabel('Tags', { exact: true }).inputValue(), 'inspected');
      await reconnect(() => withdrawFixtureMembership(admin, workspaceId));
      await page.getByText('This workspace is no longer available.', { exact: true }).waitFor();
      assert.equal(await captures.count(), 0);
      const stored = await admin.query('_system/cli/tableData', { table: 'captures', order: 'asc',
        paginationOpts: { numItems: 2, cursor: null } });
      assert.deepEqual(stored.page.map(row => [row.publicId, row.body, row.tags, row.revision]),
        [[publicId, body, ['inspected'], 2]]);
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
      await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor({ timeout: 5000 });
    } finally {
      await browser.close();
      await owner.mutation('auth:signOut', { refreshToken: tokens.refreshToken });
    }
  }, 3692);
});
