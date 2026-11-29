import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, disconnectPlanner, entry, pageFor, root, signIn, withdrawFixtureMembership, withHeldReconnect } from './planner-fixture.mjs';

async function withDayNotes(t, port, exercise) {
  const output = await mkdtemp(join(root, '.verification-day-notes-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'day-note-' + randomUUID(), password: randomBytes(24).toString('hex') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      await exercise({ admin, credentials, browser, site, url });
    } finally {
      await browser.close();
    }
  }, port);
}

test('a dated note opens in full from search, updates across planners and survives a portable restore', {
  timeout: 180_000,
}, async t => {
  await withDayNotes(t, 3486, async ({ credentials, browser, site, url }) => {
    const author = await pageFor(browser, site, url);
    await author.goto(entry + '#/today');
    await signIn(author, credentials.username, credentials.password);
    await author.getByRole('link', { name: 'Day notes', exact: true }).first().click();
    const date = '2028-02-29';
    await author.getByLabel('Note date', { exact: true }).fill(date);
    const datedUrl = entry + '#/day-notes/' + date;
    await author.waitForURL(datedUrl);
    const field = page => page.getByRole('textbox', { name: 'Day note', exact: true });
    const body = 'Folio: repair checklist\n' + 'Keep the original spacing.  '.repeat(16) + '\nEnd of field notes.';
    await field(author).fill(body);
    await author.getByRole('link', { name: 'Inbox', exact: true }).first().click();
    assert.equal(author.url(), datedUrl, 'a dirty note guards navigation');
    await author.getByRole('button', { name: 'Save note', exact: true }).click();

    const reader = await pageFor(browser, site, url);
    await reader.goto(entry + '#/inbox');
    await signIn(reader, credentials.username, credentials.password);
    await reader.getByRole('button', { name: 'Search and commands' }).click();
    await reader.getByLabel('Search workspace').fill('Folio');
    const match = reader.getByRole('dialog').getByRole('button', { name: date, exact: true });
    await match.click();
    await reader.waitForURL(datedUrl);
    await reader.waitForFunction(expected => globalThis.document.querySelector('textarea')?.value === expected, body);
    assert.equal(await field(reader).inputValue(), body);
    const draft = body + '\nStill checking.';
    await field(author).fill(draft);
    const revised = body + '\nOwner confirmed.';
    await field(reader).fill(revised);
    await reader.getByRole('button', { name: 'Save note', exact: true }).click();
    const review = author.getByRole('group', { name: 'Review changes' });
    await review.getByText(revised, { exact: true }).waitFor();
    assert.equal(await field(author).inputValue(), draft);
    assert.equal(await author.getByRole('button', { name: 'Save note', exact: true }).isDisabled(), true);
    await author.getByRole('button', { name: 'Discard draft', exact: true }).click();
    await author.waitForFunction(expected => globalThis.document.querySelector('textarea')?.value === expected, revised);

    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const { note: saved } = await owner.query('dayNotes:get', { workspaceId, localDate: date });
    assert.equal(saved.body, revised);
    assert.equal(saved.revision, 2);
    const { archive } = await owner.query('backups:exportWorkspace', { workspaceId });
    const copy = await owner.mutation('backups:restoreWorkspace', { archive, operationId: randomUUID() });
    const restored = await owner.query('dayNotes:get', { workspaceId: copy.workspaceId, localDate: date });
    assert.deepEqual(restored.note, saved);
    const taskId = randomUUID();
    await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command: {
      kind: 'task.create', publicId: taskId, title: 'Inspect the folio binding',
    } });
    await reader.getByRole('button', { name: 'Search and commands' }).click();
    await reader.getByLabel('Search workspace').fill('binding');
    await reader.getByRole('dialog').getByRole('button', { name: 'Inspect the folio binding' }).click();
    await reader.waitForURL(entry + '#/tasks/' + taskId);
    await reader.getByRole('button', { name: 'Close task', exact: true }).click();
    await reader.waitForURL(datedUrl);
    assert.equal(await field(reader).inputValue(), revised);
    await reader.getByRole('link', { name: 'Today', exact: true }).first().click();
    const todayNote = reader.getByRole('link', { name: 'Open today’s note' });
    const todayHref = await todayNote.getAttribute('href');
    assert.match(todayHref, /^#\/day-notes\/\d{4}-\d{2}-\d{2}$/);
    await todayNote.click();
    await reader.waitForURL(entry + todayHref);
    assert.equal(await reader.getByLabel('Note date', { exact: true }).inputValue(), todayHref.slice(-10));
  });
});

test('an open day note confirms unchanged text, preserves a conflicting draft and clears on access loss after reconnect', {
  timeout: 180_000,
}, async t => {
  await withDayNotes(t, 3688, async ({ admin, credentials, browser, site, url }) => {
    const connection = { offline: false };
    const page = await pageFor(browser, site, url, connection);
    const localDate = '2028-02-29';
    await page.goto(entry + '#/day-notes/' + localDate);
    await signIn(page, credentials.username, credentials.password);
    const form = page.getByRole('form', { name: 'Day note editor' });
    const field = form.getByRole('textbox', { name: 'Day note', exact: true });
    const save = form.getByRole('button', { name: 'Save note', exact: true });
    const stamp = form.locator('time');
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const read = async () => (await owner.query('dayNotes:get', { workspaceId, localDate })).note;
    const draft = 'Verify the revised estimate.';
    async function reconnect(offlineAction = async () => {}) {
      const body = await field.inputValue();
      await disconnectPlanner(page, connection);
      await stamp.waitFor();
      const confirmed = await stamp.getAttribute('datetime');
      assert.ok(Number.isFinite(Date.parse(confirmed)));
      await offlineAction();
      await withHeldReconnect(t, page, connection, async () => {
        assert.equal(await field.inputValue(), body);
        assert.equal(await stamp.getAttribute('datetime'), confirmed);
        assert.ok(await field.isDisabled());
        assert.ok(await save.isDisabled());
      });
    }
    try {
      await form.getByText('No note for this date.', { exact: true }).waitFor();
      await reconnect();
      await field.and(page.locator(':enabled')).waitFor({ timeout: 5000 });
      await field.fill('Review the initial estimate.');
      await save.click();
      await t.waitFor(async () => assert.equal((await read())?.revision, 1));
      await field.fill(draft);
      const remote = 'The second planner updated the estimate.';
      await reconnect(() => owner.mutation('dayNotes:save', {
        workspaceId, localDate, body: remote, expectedRevision: 1, operationId: randomUUID(),
      }));
      const review = form.getByRole('group', { name: 'Review changes' });
      await review.getByText(remote, { exact: true }).waitFor();
      assert.equal(await field.inputValue(), draft);
      assert.ok(await save.isDisabled());
      await review.getByRole('button', { name: 'Keep my draft' }).click();
      await save.click();
      await t.waitFor(async () => assert.equal((await read())?.revision, 3));
      await reconnect();
      await field.and(page.locator(':enabled')).waitFor({ timeout: 5000 });
      assert.equal(await field.inputValue(), draft);
      const saved = await read();
      assert.equal(saved.body, draft);
      assert.equal(saved.revision, 3);
      await field.fill('This unsaved note must disappear on access loss.');
      await reconnect(() => withdrawFixtureMembership(admin, workspaceId));
      await field.waitFor({ state: 'detached' });
      await page.getByText('This workspace is no longer available.', { exact: true }).waitFor({ timeout: 4000 });
      assert.equal(await form.count(), 0);
      assert.equal(await page.getByText(draft, { exact: true }).count(), 0);
    } finally {
      await owner.mutation('auth:signOut', { refreshToken: session.tokens.refreshToken });
    }
  });
});
