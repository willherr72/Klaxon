import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, disconnectPlanner, entry, pageFor, root, signIn } from './planner-fixture.mjs';

async function enroll(admin, url) {
  const credentials = { username: 'startup-' + randomUUID(), password: randomBytes(24).toString('base64url') };
  await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
  const client = new ConvexHttpClient(url, { logger: false });
  const session = await client.mutation('auth:signInWithUsernamePassword', credentials);
  assert.equal(session.status, 'complete');
  client.setAuth(session.tokens.accessToken);
  const personal = await client.mutation('workspaces:ensurePersonal', {});
  return { credentials, client, personal };
}

async function markInbox(client, workspaceId, title, publicId = randomUUID()) {
  await client.mutation('tasks:apply', { workspaceId, operationId: randomUUID(),
    command: { kind: 'task.create', publicId, title } });
  return publicId;
}

async function startupSettings(page) {
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await page.locator('[data-row="workspaces"]').click();
  const region = page.getByRole('region', { name: 'Startup workspace', exact: true });
  await region.getByRole('button', { name: 'Manage startup workspace' }).click();
  return region;
}

async function chooseCurrent(page, button) {
  const region = await startupSettings(page);
  await region.getByText('Another workspace opens at startup.', { exact: true }).waitFor();
  await region.getByRole('button', { name: button, exact: true }).click();
  await region.getByText('This workspace opens at startup.', { exact: true }).waitFor();
}

test('Settings saves an account startup workspace across sign-ins and keeps explicit links usable', { timeout: 180_000 }, async t => {
  const output = await mkdtemp(join(root, '.verification-startup-workspace-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    assert.equal(new URL(url).hostname, '127.0.0.1');
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const owner = await enroll(admin, url);
    const other = await enroll(admin, url);
    const { archive } = await owner.client.query('backups:exportWorkspace', { workspaceId: owner.personal._id });
    const restore = client => client.mutation('backups:restoreWorkspace', { archive, operationId: randomUUID() });
    const selected = await restore(owner.client);
    const otherSelected = await restore(other.client);
    const alternate = await restore(other.client);
    const personalTask = 'Owner personal inbox task';
    const otherTask = 'Second account personal inbox task';
    const selectedTask = 'Selected restored inbox task';
    const alternateTask = 'Alternate restored inbox task';
    await markInbox(owner.client, owner.personal._id, personalTask);
    const legacyTaskId = await markInbox(other.client, other.personal._id, otherTask);
    await markInbox(owner.client, selected.workspaceId, selectedTask);
    await markInbox(other.client, alternate.workspaceId, alternateTask);

    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      async function launch(account, workspace, hash = '') {
        const page = await pageFor(browser, site, url);
        const target = new URL(entry);
        if (workspace) target.searchParams.set('workspace', workspace.workspacePublicId);
        target.hash = hash;
        await page.goto(target.href);
        await signIn(page, account.credentials.username, account.credentials.password);
        return page;
      }
      async function checkInbox(page, title) {
        await page.getByRole('link', { name: 'Tasks', exact: true }).click();
        await page.getByRole('link', { name: title, exact: true }).waitFor();
      }
      async function returnToPersonal(page) {
        await page.getByRole('link', { name: 'Return to personal workspace' }).click();
        await signIn(page, owner.credentials.username, owner.credentials.password);
        await page.getByRole('link', { name: personalTask, exact: true }).waitFor();
      }

      const explicit = await launch(owner, selected);
      await checkInbox(explicit, selectedTask);
      await chooseCurrent(explicit, 'Use this workspace at startup');
      await explicit.context().close();

      const saved = await launch(owner);
      await checkInbox(saved, selectedTask);
      assert.equal(new URL(saved.url()).searchParams.get('workspace'), selected.workspacePublicId);
      const independent = await launch(other);
      await checkInbox(independent, otherTask);
      const initialSettings = await startupSettings(independent);
      await initialSettings.getByText('This workspace opens at startup.', { exact: true }).waitFor();
      await independent.context().close();

      await returnToPersonal(saved);
      await chooseCurrent(saved, 'Use Personal at startup');
      await saved.context().close();

      const reset = await launch(owner);
      await checkInbox(reset, personalTask);
      await reset.context().close();

      // Use the other account for scoped links and lost access. Each synthetic
      // account stays within the five sign-ins allowed by the local auth provider.
      const preference = await other.client.query('workspaces:getStartupPreference', { workspaceId: otherSelected.workspaceId });
      await other.client.mutation('workspaces:setStartupPreference', { workspaceId: otherSelected.workspaceId,
        expectedRevision: preference.revision, operationId: randomUUID() });
      const bypass = await launch(other, alternate);
      await checkInbox(bypass, alternateTask);
      await bypass.context().close();

      const legacy = await launch(other, undefined, '#/tasks/' + legacyTaskId);
      const detail = legacy.getByRole('region', { name: 'Task details' });
      assert.equal(await detail.getByLabel('Title', { exact: true }).inputValue(), otherTask);
      await legacy.context().close();

      const memberships = await admin.query('_system/cli/tableData', { table: 'memberships',
        order: 'asc', paginationOpts: { numItems: 10, cursor: null } });
      assert.ok(memberships.isDone);
      const revoked = memberships.page.filter(row => row.workspaceId === otherSelected.workspaceId);
      assert.equal(revoked.length, 1);
      assert.equal(revoked[0].userId, other.personal.ownerId);
      const deletion = await admin.mutation('_system/frontend/deleteDocuments', {
        toDelete: [{ id: revoked[0]._id, tableName: 'memberships' }],
      });
      assert.ok(deletion.success);
      const unavailable = await launch(other);
      await unavailable.getByRole('alert').getByText('Your startup workspace is no longer available.').waitFor();
      const recovery = unavailable.getByRole('link', { name: 'Return to personal workspace' });
      assert.equal(new URL(await recovery.getAttribute('href'), entry).searchParams.get('personal'), '1');
    } finally {
      await browser.close();
    }
  }, 3812);
});

test('Browser Back keeps the signed-in workspace and its draft after an account switch', { timeout: 180_000 }, async t => {
  const output = await mkdtemp(join(root, '.verification-startup-history-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    assert.equal(new URL(url).hostname, '127.0.0.1');
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const first = await enroll(admin, url);
    const second = await enroll(admin, url);
    const { archive } = await first.client.query('backups:exportWorkspace', { workspaceId: first.personal._id });
    const copy = await first.client.mutation('backups:restoreWorkspace', { archive, operationId: randomUUID() });
    await first.client.mutation('workspaces:setStartupPreference', { workspaceId: copy.workspaceId,
      expectedRevision: 0, operationId: randomUUID() });
    const copyTask = 'First owner in restored workspace';
    const personalTask = 'Second owner in Personal';
    const publicId = await markInbox(first.client, copy.workspaceId, copyTask);
    await markInbox(second.client, second.personal._id, personalTask, publicId);
    const sessions = () => admin.function('public:listSessions', 'auth', { userId: first.personal.ownerId });
    const [controlSession] = await sessions();
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const connection = { offline: false };
      const page = await pageFor(browser, site, url, connection);
      const inbox = page.getByRole('link', { name: 'Tasks', exact: true });
      const detail = page.getByRole('region', { name: 'Task details' });
      async function expireFirstOwnerSession() {
        await disconnectPlanner(page, connection);
        const browserSessions = (await sessions()).filter(row => row.sessionId !== controlSession.sessionId);
        assert.equal(browserSessions.length, 1);
        const sessionIds = [browserSessions[0].sessionId];
        assert.deepEqual(await admin.function('public:revokeSessions', 'auth', { sessionIds }), sessionIds);
        connection.offline = false;
        await page.context().setOffline(false);
      }
      await page.goto(entry);
      const documentTime = await page.evaluate(() => performance.timeOrigin);
      await signIn(page, first.credentials.username, first.credentials.password);
      await inbox.click();
      await page.getByRole('link', { name: copyTask, exact: true }).click();
      const title = detail.getByLabel('Title', { exact: true });
      assert.equal(await title.inputValue(), copyTask);
      const explicitUrl = page.url();
      await title.fill('First owner unsaved edit');
      await expireFirstOwnerSession();
      await signIn(page, first.credentials.username, first.credentials.password);
      assert.equal(await title.inputValue(), 'First owner unsaved edit');
      assert.equal(page.url(), explicitUrl);
      await title.fill(copyTask);
      await inbox.click();
      await page.getByRole('link', { name: copyTask, exact: true }).click();
      assert.equal(await title.inputValue(), copyTask);
      assert.equal(new URL(page.url()).searchParams.get('workspace'), copy.workspacePublicId);
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
      await signIn(page, second.credentials.username, second.credentials.password);
      await page.getByRole('link', { name: personalTask, exact: true }).waitFor();
      const currentUrl = page.url();
      assert.equal(new URL(currentUrl).searchParams.has('workspace'), false);
      assert.deepEqual({ hash: new URL(currentUrl).hash, details: await detail.count() }, { hash: '#/inbox', details: 0 });
      await page.goBack();
      await t.waitFor(() => assert.equal(page.url(), currentUrl), { timeout: 5000 });
      await page.goBack();
      await t.waitFor(async () => assert.deepEqual({
        url: page.url(),
        detailTitles: await detail.getByLabel('Title', { exact: true }).evaluateAll(inputs => inputs.map(input => input.value)),
      }, { url: currentUrl, detailTitles: [] }), { timeout: 5000 });

      const draft = page.getByLabel('New task title');
      const draftTitle = 'Draft for the second owner';
      await draft.fill(draftTitle);
      await page.goBack();
      await t.waitFor(() => assert.equal(page.url(), currentUrl), { timeout: 5000 });
      assert.equal(await draft.inputValue(), draftTitle);
      assert.equal(await page.evaluate(() => performance.timeOrigin), documentTime);
      await page.getByRole('button', { name: 'Add task' }).click();
      await page.getByRole('link', { name: draftTitle, exact: true }).waitFor();
      const titles = async (client, workspaceId) => (await client.query('tasks:list', { workspaceId,
        filter: { kind: 'status', status: 'inbox' }, paginationOpts: { numItems: 10, cursor: null } })).page.map(task => task.title);
      assert.deepEqual(await titles(first.client, copy.workspaceId), [copyTask]);
      assert.deepEqual((await titles(second.client, second.personal._id)).sort(), [personalTask, draftTitle].sort());

      // Both owners' Personal addresses omit the workspace query.
      await first.client.mutation('workspaces:setStartupPreference', { workspaceId: first.personal._id,
        expectedRevision: 1, operationId: randomUUID() });
      const firstPersonal = 'First owner in Personal';
      await markInbox(first.client, first.personal._id, firstPersonal, publicId);
      await page.getByRole('link', { name: personalTask, exact: true }).click();
      assert.equal(await title.inputValue(), personalTask);
      await inbox.click();
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
      await signIn(page, first.credentials.username, first.credentials.password);
      await page.getByRole('link', { name: firstPersonal, exact: true }).waitFor();
      await page.goBack();
      await t.waitFor(async () => assert.deepEqual({ url: page.url(), details: await detail.count() },
        { url: currentUrl, details: 0 }), { timeout: 5000 });

      await page.getByRole('link', { name: firstPersonal, exact: true }).click();
      assert.equal(await title.inputValue(), firstPersonal);
      await expireFirstOwnerSession();
      await signIn(page, second.credentials.username, second.credentials.password);
      await page.getByRole('link', { name: personalTask, exact: true }).waitFor();
      assert.deepEqual({ url: page.url(), details: await detail.count() }, { url: currentUrl, details: 0 });

      const explicit = await pageFor(browser, site, url);
      await explicit.goto(explicitUrl);
      await signIn(explicit, first.credentials.username, first.credentials.password);
      assert.equal(await explicit.getByRole('region', { name: 'Task details' }).getByLabel('Title', { exact: true }).inputValue(), copyTask);
      await explicit.getByRole('button', { name: 'Sign out', exact: true }).click();
      await signIn(explicit, second.credentials.username, second.credentials.password);
      await explicit.getByText('Could not open the selected workspace.', { exact: true }).waitFor();
      assert.equal(explicit.url(), explicitUrl);
    } finally {
      await browser.close();
    }
  }, 3834);
});
