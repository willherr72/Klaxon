import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';

const morning = {
  briefing: 'Start with the synthetic valve inspection.',
  task: 'Inspect the synthetic valve',
  meeting: 'Synthetic maintenance handover',
};
const revised = {
  briefing: 'Start with the synthetic pressure test.',
  task: 'Review the synthetic pressure reading',
  meeting: 'Synthetic pressure review',
};
const queuedTask = 'Await the synthetic maintenance report';

function afterCachedCallbacks(page) {
  // onUpdate schedules SDK cache callbacks on the next turn. Let the UI render them.
  return page.evaluate(() => new Promise(resolve => setTimeout(() => globalThis.requestAnimationFrame(resolve), 0)));
}

async function showsToday(today, summary) {
  await today.getByText(summary.briefing, { exact: true }).waitFor();
  await today.getByRole('region', { name: 'Tasks', exact: true })
    .getByRole('button', { name: summary.task, exact: true }).waitFor();
  await today.getByRole('region', { name: 'Schedule', exact: true })
    .getByText(summary.meeting, { exact: true }).waitFor();
}

async function beforeReconnectReplies(page, connection, inspect) {
  const incoming = Promise.withResolvers();
  const release = Promise.withResolvers();
  connection.beforeForward = () => { incoming.resolve(); return release.promise; };
  try {
    connection.offline = false;
    await page.context().setOffline(false);
    await incoming.promise;
    await inspect();
  } finally {
    release.resolve();
    delete connection.beforeForward;
  }
}

async function checkWaitingRemount(page, connection, rename) {
  const waiting = page.getByRole('region', { name: 'Waiting', exact: true });
  const oldRow = waiting.getByRole('button', { name: queuedTask, exact: true });
  const status = waiting.getByRole('status').filter({ hasText: /last confirmed/i });
  await oldRow.waitFor();
  connection.offline = true;
  await page.context().setOffline(true);
  connection.disconnect();
  const confirmed = await status.locator('time').getAttribute('datetime');
  await rename();
  await page.getByRole('link', { name: 'Calendar', exact: true }).click();
  await page.getByRole('heading', { name: 'Calendar', exact: true }).waitFor();
  await beforeReconnectReplies(page, connection, async () => {
    await page.getByRole('link', { name: 'Waiting', exact: true }).click();
    await waiting.waitFor();
    await afterCachedCallbacks(page);
    // The socket has reopened, but no server frame has reached the remounted overview.
    if (await oldRow.count()) {
      assert.ok(await status.isVisible(), 'The remounted overview marked an obsolete task current before its first server reply');
      assert.equal(await status.locator('time').getAttribute('datetime'), confirmed);
    }
    assert.equal(await waiting.getByText(morning.task, { exact: true }).count(), 0);
  });
  await waiting.getByRole('button', { name: morning.task, exact: true }).waitFor();
  await status.waitFor({ state: 'detached' });
  assert.equal(await oldRow.count(), 0);
}

test('Today refreshes warm summaries after reconnect and clears them when the browser session is revoked', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-today-reconnect-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'today-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    const userId = await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const login = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(login.status, 'complete');
    owner.setAuth(login.tokens.accessToken);
    const listSessions = () => admin.function('public:listSessions', 'auth', { userId });
    const controlSessions = await listSessions();
    assert.equal(controlSessions.length, 1);
    const controlId = controlSessions[0].sessionId;
    const { _id: workspaceId, publicId: workspacePublicId } = await owner.mutation('workspaces:ensurePersonal', {});
    const mutate = (name, args) => owner.mutation(name, { workspaceId, operationId: randomUUID(), ...args });
    const archive = () => owner.query('backups:exportWorkspace', { workspaceId });

    // Keep this fixture several hours away from local midnight throughout both outages.
    const now = new Date();
    const timezone = now.getUTCHours() < 12 ? 'Asia/Tokyo' : 'America/Los_Angeles';
    const localDate = new Intl.DateTimeFormat('en-CA', { timeZone: timezone,
      year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    await mutate('planning:updatePreferences', { expectedRevision: 0, preferences: { timezone, workHours: [],
      breaks: [], bufferMinutes: 0, discretionaryMinutes: 0, lockManuallyMovedBlocks: true } });
    const taskId = randomUUID();
    const meetingId = randomUUID();
    await mutate('tasks:apply', { command: { kind: 'task.create', publicId: taskId, title: queuedTask, status: 'waiting' } });
    await mutate('calendar:apply', { command: { kind: 'block.create', publicId: meetingId, title: morning.meeting,
      startAt: now.getTime(), endAt: now.getTime() + 1_800_000, timezone } });
    const tokenHash = randomBytes(32).toString('hex');
    const grant = await owner.mutation('agentCredentials:issue', { workspaceId, tokenHash,
      label: 'Synthetic briefing publisher', scopes: ['planning:apply'], expiresAt: now.getTime() + 3_600_000 });
    const publish = (briefing, expectedDayPlanRevision) => admin.function('agentLifecycle:publishBriefing', undefined, {
      workspacePublicId, tokenHash, localDate, briefing, expectedDayPlanRevision, operationId: randomUUID(),
      reason: 'Prepare the synthetic maintenance briefing',
    });
    await publish(morning.briefing, null);

    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const connection = { offline: false };
      const page = await pageFor(browser, site, url, connection);
      await page.goto(entry + '#/waiting');
      await signIn(page, credentials.username, credentials.password);
      await checkWaitingRemount(page, connection, () => mutate('tasks:apply', { command: { kind: 'task.update',
        publicId: taskId, expectedRevision: 1, patch: { title: morning.task } } }));
      await page.getByRole('link', { name: 'Today', exact: true }).click();
      const today = page.getByRole('region', { name: 'Today', exact: true });
      const stale = today.getByRole('status').filter({ hasText: /last confirmed/i });
      async function disconnect() {
        connection.offline = true;
        await page.context().setOffline(true);
        connection.disconnect();
        await stale.filter({ hasText: /offline/i }).waitFor();
        const timestamp = await stale.locator('time').getAttribute('datetime');
        assert.ok(Number.isFinite(Date.parse(timestamp)));
        return timestamp;
      }
      async function reconnect() {
        connection.offline = false;
        await page.context().setOffline(false);
      }

      await showsToday(today, morning);
      const firstStamp = await disconnect();
      await publish(revised.briefing, 1);
      await mutate('tasks:apply', { command: { kind: 'task.update', publicId: taskId,
        expectedRevision: 2, patch: { title: revised.task } } });
      await mutate('calendar:apply', { command: { kind: 'block.update', publicId: meetingId,
        expectedRevision: 1, title: revised.meeting } });
      await showsToday(today, morning);
      assert.equal(await stale.locator('time').getAttribute('datetime'), firstStamp);
      await page.getByRole('link', { name: 'Waiting', exact: true }).click();
      await page.getByRole('heading', { name: 'Waiting', exact: true }).waitFor();
      await page.getByRole('link', { name: 'Today', exact: true }).click();
      await today.waitFor();
      await afterCachedCallbacks(page);
      if (await today.getByText(morning.briefing, { exact: true }).count()) {
        await showsToday(today, morning);
        assert.equal(await stale.locator('time').getAttribute('datetime'), firstStamp,
          'Returning to Today offline must preserve its actual server confirmation');
      } else {
        assert.equal(await today.getByText(morning.task, { exact: true }).count(), 0);
        assert.equal(await today.getByText(morning.meeting, { exact: true }).count(), 0);
        assert.equal(await stale.count(), 0);
      }
      await reconnect();
      await showsToday(today, revised);
      await stale.waitFor({ state: 'detached' });
      for (const value of Object.values(morning)) {
        assert.equal(await page.getByText(value, { exact: true }).count(), 0);
      }

      const beforeRevocation = await archive();
      const secondStamp = await disconnect();
      assert.ok(Date.parse(secondStamp) > Date.parse(firstStamp));
      const sessions = await listSessions();
      assert.equal(sessions.length, 2);
      assert.ok(sessions.some(session => session.sessionId === controlId));
      const browserId = sessions.find(session => session.sessionId !== controlId).sessionId;
      assert.deepEqual(await admin.function('public:revokeSessions', 'auth', { sessionIds: [browserId] }), [browserId]);
      assert.deepEqual((await listSessions()).map(session => session.sessionId), [controlId]);
      await showsToday(today, revised);
      assert.equal(await stale.locator('time').getAttribute('datetime'), secondStamp);
      await reconnect();
      await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
      await page.getByRole('alert').filter({ hasText: /session/i }).waitFor();
      assert.equal(await today.count(), 0);
      for (const value of [...Object.values(morning), ...Object.values(revised)]) {
        assert.equal(await page.getByText(value, { exact: true }).count(), 0);
      }
      assert.deepEqual(await archive(), beforeRevocation);
    } finally {
      await browser.close();
      await owner.mutation('agentCredentials:revoke', { workspaceId, publicId: grant.publicId });
      await owner.mutation('auth:signOut', { refreshToken: login.tokens.refreshToken });
    }
  }, 3474);
});

test('Remounted Task Detail and Inbox wait for confirmed revisions before enabling edits', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-remounted-editors-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'editor-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const login = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(login.status, 'complete');
    owner.setAuth(login.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const publicId = randomUUID();
    const apply = command => owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command });
    const titles = ['Inspect fixture', 'Inspect replacement fixture', 'Record fixture results'];
    await apply({ kind: 'task.create', publicId, title: titles[0], status: 'inbox' });
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const connection = { offline: false };
      const page = await pageFor(browser, site, url, connection);
      const link = name => page.getByRole('link', { name, exact: true });
      const edit = title => page.getByRole('button', { name: 'Edit ' + title, exact: true });
      const detail = page.getByRole('region', { name: 'Task details' });
      const title = detail.getByLabel('Title', { exact: true });
      async function renameOffline(revision) {
        connection.offline = true;
        await page.context().setOffline(true);
        connection.disconnect();
        await page.getByText('Offline. Task changes are paused.', { exact: true }).waitFor();
        await apply({ kind: 'task.update', publicId, expectedRevision: revision, patch: { title: titles[revision] } });
      }
      await page.goto(entry + '#/inbox');
      await signIn(page, credentials.username, credentials.password);
      await link(titles[0]).click();
      await title.and(page.locator(':enabled')).waitFor();
      await renameOffline(1);
      assert.ok(await title.isDisabled());
      await detail.getByRole('button', { name: 'Close task', exact: true }).click();
      await detail.waitFor({ state: 'detached' });
      let detailWasEditable;
      await beforeReconnectReplies(page, connection, async () => {
        await link(titles[0]).click();
        await detail.waitFor();
        await afterCachedCallbacks(page);
        detailWasEditable = await title.and(page.locator(':enabled')).count() > 0;
      });
      await title.and(page.locator(':enabled')).waitFor();
      await t.waitFor(async () => assert.equal(await title.inputValue(), titles[1]), { timeout: 15_000 });
      await detail.getByRole('button', { name: 'Close task', exact: true }).click();
      await edit(titles[1]).and(page.locator(':enabled')).waitFor();
      await renameOffline(2);
      await link('Calendar').click();
      await page.getByRole('heading', { name: 'Calendar', exact: true }).waitFor();
      let inboxWasEditable;
      await beforeReconnectReplies(page, connection, async () => {
        await link('Inbox').click();
        await page.getByRole('heading', { name: 'Inbox', exact: true }).waitFor();
        await afterCachedCallbacks(page);
        inboxWasEditable = await edit(titles[1]).and(page.locator(':enabled')).count() > 0;
      });
      await edit(titles[2]).and(page.locator(':enabled')).waitFor();
      const task = await owner.query('tasks:get', { workspaceId, publicId });
      assert.deepEqual([task.title, task.revision], [titles[2], 3]);
      assert.deepEqual({ detailWasEditable, inboxWasEditable }, { detailWasEditable: false, inboxWasEditable: false });
    } finally {
      await browser.close();
      await owner.mutation('auth:signOut', { refreshToken: login.tokens.refreshToken });
    }
  }, 3474);
});
