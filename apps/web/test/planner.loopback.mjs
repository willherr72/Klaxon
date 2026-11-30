import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { activateFixtureConnection, assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';

async function disconnectPlanner(page, connection) {
  connection.offline = true;
  await page.context().setOffline(true);
  connection.disconnect();
  await page.getByText('Offline. Task changes are paused.', { exact: true }).waitFor();
}

async function reconnectPlanner(page, connection) {
  connection.offline = false;
  await page.context().setOffline(false);
}

async function reconnectUnchangedInbox(page, connection, title) {
  const row = page.getByRole('link', { name: title, exact: true });
  const edit = page.getByRole('button', { name: 'Edit ' + title, exact: true });
  const tasks = page.getByRole('region', { name: 'Tasks', exact: true });
  const freshness = tasks.locator('time');
  await row.waitFor();
  // A confirmed page carries no freshness stamp; it appears only while the page may be stale.
  await freshness.waitFor({ state: 'hidden' });
  await disconnectPlanner(page, connection);
  await freshness.waitFor();
  const before = await freshness.getAttribute('datetime');
  assert.ok(await row.isVisible());
  assert.ok(await edit.isDisabled());
  await reconnectPlanner(page, connection);
  // No task changed while disconnected. A fresh subscription must still confirm
  // the current page before the user can edit the same row again.
  assert.ok(before);
  await freshness.waitFor({ state: 'hidden', timeout: 20_000 });
  assert.ok(await edit.isEnabled());
}

test('Settings downloads a workspace archive and restores it into a separate owner workspace', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-browser-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const credentials = { username: 'export-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const control = new ConvexHttpClient(url, { logger: false });
    const session = await control.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    control.setAuth(session.tokens.accessToken);
    const { _id: workspaceId, publicId: sourceWorkspace } = await control.mutation('workspaces:ensurePersonal', {});
    const publicId = randomUUID();
    const title = 'Review résumé — 金曜日';
    await control.mutation('tasks:apply', { workspaceId, operationId: randomUUID(),
      command: { kind: 'task.create', publicId, title, status: 'inbox' } });
    const reminderTitle = 'Call the supplier';
    const dueAt = Date.now() + 86_400_000;
    const snoozeUntil = dueAt + 3_600_000;
    const created = await control.mutation('reminders:create', { workspaceId, operationId: randomUUID(),
      reminder: { title: reminderTitle, dueAt, timezone: 'UTC', taskPublicId: publicId } });
    const reminder = id => control.query('reminders:get', { workspaceId: id, publicId: created.targetPublicId });
    const original = await reminder(workspaceId);
    await control.mutation('reminders:snooze', { workspaceId, operationId: randomUUID(), publicId: original.publicId,
      expectedRevision: original.revision, occurrencePublicId: original.occurrence.publicId, snoozeUntil });
    const history = async id => (await control.query('reminders:history', {
      workspaceId: id, paginationOpts: { numItems: 10, cursor: null },
    })).page;
    const sourceHistory = await history(workspaceId);
    const noteDate = '2028-02-29';
    await control.mutation('dayNotes:save', { workspaceId, operationId: randomUUID(),
      localDate: noteDate, expectedRevision: 0, body: 'First note for this date' });
    const { archive } = await control.query('backups:exportWorkspace', { workspaceId });

    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
    try {
      const page = await pageFor(browser, site, url);
      await page.goto(entry + '#/settings');
      await signIn(page, credentials.username, credentials.password);
      const button = page.getByRole('button', { name: 'Export workspace', exact: true });
      await button.waitFor();
      const downloads = [];
      page.on('download', item => downloads.push(item));
      const [download] = await Promise.all([page.waitForEvent('download'), button.click()]);
      assert.match(download.suggestedFilename(), /^klaxon-workspace-.*\.json$/);
      assert.equal(await download.failure(), null);
      const bytes = await readFile(await download.path());
      assert.deepEqual(bytes, Buffer.from(archive, 'utf8'));
      const verifyDownload = async (workspace, downloaded, data) => {
        const backup = page.getByRole('region', { name: 'Workspace backup' });
        await backup.getByText('Download details', { exact: true }).click({ timeout: 5_000 });
        await backup.getByText(workspace, { exact: true }).waitFor();
        const digest = backup.getByText(createHash('sha256').update(data).digest('hex'), { exact: true });
        await digest.waitFor();
        await backup.getByText(downloaded.suggestedFilename(), { exact: true }).waitFor();
        const instant = await backup.locator('time').getAttribute('datetime');
        assert.ok(downloaded.suggestedFilename().includes(instant.replaceAll(':', '-')));
        const save = backup.getByRole('button', { name: 'Save download details', exact: true });
        assert.equal(await save.count(), 1, 'the recorded workspace and checksum can be saved with the archive');
        assert.equal(downloads.at(-1), downloaded, 'exporting the archive downloads only that file');
        const [record] = await Promise.all([page.waitForEvent('download'), save.click()]);
        assert.equal(record.suggestedFilename(), downloaded.suggestedFilename().replace(/\.json$/, '.details.json'));
        const path = await record.path();
        const fields = JSON.parse(await readFile(path, 'utf8'));
        assert.deepEqual(fields, { format: 'klaxon-workspace-download', version: 1, workspacePublicId: workspace,
          requestedAt: instant, filename: downloaded.suggestedFilename(), sha256: await digest.innerText() });
        return { archivePath: await downloaded.path(), detailsPath: path, sha256: fields.sha256 };
      };
      const sourceRecord = await verifyDownload(sourceWorkspace, download, bytes);
      const file = page.getByLabel('Workspace backup file');
      const restore = page.getByRole('button', { name: 'Restore as new workspace', exact: true });
      const select = buffer => file.setInputFiles({ name: download.suggestedFilename(), mimeType: 'application/json', buffer });
      const workspaces = async () => (await control.query('workspaces:list', {paginationOpts:{numItems:5, cursor:null}})).page;
      await select(bytes);
      await page.getByRole('button', { name: 'Cancel restore' }).click();
      assert.equal((await workspaces()).length, 1);
      const damaged = JSON.parse(archive);
      damaged.checksum = '0'.repeat(64);
      await select(Buffer.from(JSON.stringify(damaged)));
      await restore.click();
      await page.getByText('The backup checksum does not match its contents.').waitFor();
      assert.equal((await workspaces()).length, 1);
      const invalidTime = JSON.parse(archive);
      invalidTime.payload.tasks[0].updatedAt = 8_640_000_000_000_001;
      invalidTime.checksum = createHash('sha256').update(JSON.stringify(invalidTime.payload)).digest('hex');
      await select(Buffer.from(JSON.stringify(invalidTime)));
      await restore.click();
      await page.getByRole('alert').filter({ hasText: 'tasks[0].updatedAt is outside the supported date range' }).waitFor();
      assert.equal((await workspaces()).length, 1);
      const ambiguous = JSON.parse(archive);
      const [note] = ambiguous.payload.dayNotes;
      // The exported payload already has canonical keys. Preserve their order in the copied row.
      ambiguous.payload.dayNotes.push({ ...note, publicId: randomUUID(), body: 'Second note for this date' });
      ambiguous.checksum = createHash('sha256').update(JSON.stringify(ambiguous.payload)).digest('hex');
      await select(Buffer.from(JSON.stringify(ambiguous)));
      await restore.click();
      await page.getByText(`This backup contains multiple day notes for ${noteDate}. Keep the original file and choose a reconciled backup.`).waitFor();
      assert.equal((await workspaces()).length, 1);
      await select(bytes);
      await restore.click();
      const open = page.getByRole('link', { name: 'Open restored workspace' });
      await open.waitFor();
      const copies = (await workspaces()).filter(workspace => workspace._id !== workspaceId);
      assert.equal(copies.length, 1);
      const [copy] = copies;
      assert.equal(new URL(await open.getAttribute('href'), page.url()).searchParams.get('workspace'), copy.publicId);
      await page.getByRole('button', { name: 'Browse workspaces' }).click();
      const listed = page.getByRole('region', { name: 'Your workspaces' }).getByRole('link');
      await listed.waitFor();
      assert.ok((await listed.innerText()).includes(copy.publicId));
      assert.equal(await listed.getAttribute('href'), await open.getAttribute('href'));
      assert.equal((await control.query('tasks:get', { workspaceId: copy._id, publicId })).title, title);
      await open.click();
      const copiedTask = page.getByRole('link', { name: title, exact: true });
      await Promise.race([copiedTask.waitFor(), page.getByLabel('Username').waitFor()]);
      if (await page.getByLabel('Username').isVisible()) await signIn(page, credentials.username, credentials.password);
      await page.getByText('Workspace ID ' + copy.publicId, { exact: true }).waitFor();
      await page.getByRole('link', { name: 'Settings', exact: true }).click();
      const [copyDownload] = await Promise.all([page.waitForEvent('download'), button.click()]);
      const copyBytes = await readFile(await copyDownload.path());
      assert.deepEqual(copyBytes, bytes, 'restored portable content is identical');
      assert.notEqual(copyDownload.suggestedFilename(), download.suggestedFilename());
      const baselineRecord = await verifyDownload(copy.publicId, copyDownload, copyBytes);
      assert.equal(baselineRecord.sha256, sourceRecord.sha256);
      await page.getByRole('link', { name: 'Tasks', exact: true }).click();
      await copiedTask.click();
      const titleInput = page.getByRole('region', { name: 'Task details' }).getByLabel('Title', { exact: true });
      await titleInput.fill('Reviewed restored copy');
      await page.getByRole('link', { name: 'Return to personal workspace' }).click();
      assert.equal(new URL(page.url()).searchParams.get('workspace'), copy.publicId);
      assert.equal(await titleInput.inputValue(), 'Reviewed restored copy');
      await page.getByRole('button', { name: 'Save task', exact: true }).click();
      await page.getByText('Task saved.', { exact: true }).waitFor();
      assert.equal((await control.query('tasks:get', { workspaceId: copy._id, publicId })).title, 'Reviewed restored copy');
      assert.equal((await control.query('tasks:get', { workspaceId, publicId })).title, title);
      await page.getByRole('button', { name: 'Close task', exact: true }).click();
      await page.getByRole('link', { name: 'Settings', exact: true }).click();
      const [frozen] = await Promise.all([page.waitForEvent('download'), button.click()]);
      const frozenPath = await frozen.path();
      const frozenRecord = await verifyDownload(copy.publicId, frozen, await readFile(frozenPath));
      assert.notEqual(frozenRecord.sha256, baselineRecord.sha256);
      assert.equal(downloads.length, 6, 'three archives and three explicitly saved detail files');
      const compare = (baseline, frozen) => spawnSync(process.platform === 'win32' ? 'python' : 'python3', [
        '-B', join(root, '../../tools/migration/export_legacy.py'), 'rollback-diff',
        '--baseline', baseline.archivePath, '--frozen', frozen.archivePath, '--workspace-public-id', copy.publicId,
        '--baseline-details', baseline.detailsPath, '--frozen-details', frozen.detailsPath,
      ], { encoding: 'utf8' });
      const differentWorkspace = compare(sourceRecord, frozenRecord);
      assert.equal(differentWorkspace.status, 1, differentWorkspace.stderr);
      assert.doesNotMatch(differentWorkspace.stdout, /changed tasks/);
      const reversed = compare(frozenRecord, baselineRecord);
      assert.equal(reversed.status, 1, 'reversed downloads from the same workspace must be refused');
      assert.equal(reversed.stdout, '', 'refusal must precede portable-difference output');
      const comparison = compare(baselineRecord, frozenRecord);
      assert.equal(comparison.status, 2, comparison.stderr);
      assert.match(comparison.stdout, /changed tasks baseline\[0\] frozen\[0\] fields=[^\n]*\btitle\b/);
      await page.getByRole('link', { name: 'Upcoming', exact: true }).click();
      const row = page.getByRole('listitem').filter({ hasText: reminderTitle });
      await row.getByText(reminderTitle, { exact: true }).waitFor();
      const dormant = row.getByText('Dormant · Activate in Reminders', { exact: true });
      await dormant.waitFor();
      assert.equal((await reminder(copy._id)).snoozeUntil, snoozeUntil);
      assert.deepEqual(await history(copy._id), []);

      const reminders = await pageFor(browser, site, url);
      const route = new URL(page.url());
      route.hash = '/reminders';
      await reminders.goto(route.href);
      await signIn(reminders, credentials.username, credentials.password);
      await reminders.getByRole('button', { name: reminderTitle, exact: true }).click();
      await reminders.getByRole('button', { name: 'Activate reminder', exact: true }).click();
      assert.deepEqual(await history(copy._id), []);
      await reminders.getByRole('button', { name: 'Confirm activation', exact: true }).click();
      await reminders.getByText('Reminder activated.', { exact: true }).waitFor();
      await dormant.waitFor({ state: 'detached' });
      assert.ok(await row.isVisible());
      const activated = await reminder(copy._id);
      assert.equal(activated.dormant, false);
      assert.equal(activated.occurrence.triggerAt, snoozeUntil);
      assert.equal((await history(copy._id)).length, 1);
      assert.deepEqual(await history(workspaceId), sourceHistory);
    } finally {
      await browser.close();
    }
  }, 3292);
});

async function reconnectTaskChildren(writer, observer, connection) {
  await observer.getByRole('link', { name: 'Tasks', exact: true }).click();
  await observer.getByRole('link', { name: 'Review fixture estimate', exact: true }).click();
  const detail = writer.getByRole('region', { name: 'Task details' });
  const other = observer.getByRole('region', { name: 'Task details' });
  const step = 'Verify line items';
  const label = 'Quote worksheet';
  await other.getByLabel('New step', { exact: true }).fill(step);
  await other.getByRole('button', { name: 'Add step', exact: true }).click();
  await detail.getByRole('checkbox', { name: step, exact: true }).waitFor();
  await other.getByLabel(/HTTPS URL/).fill('https://example.invalid/quote');
  await other.getByLabel('Label (optional)').fill(label);
  await other.getByRole('button', { name: 'Add link', exact: true }).click();
  const link = detail.getByRole('link', { name: label, exact: true });
  await link.waitFor();
  const timestamp = detail.getByRole('status').filter({ hasText: 'Task last confirmed' }).locator('time');
  const before = await timestamp.getAttribute('datetime');
  await disconnectPlanner(writer, connection);
  await other.getByRole('button', { name: 'Edit step', exact: true }).click();
  await other.getByLabel('Step title', { exact: true }).fill('Verify revised line items');
  await other.getByRole('button', { name: 'Save step', exact: true }).click();
  await other.getByRole('checkbox', { name: 'Verify revised line items', exact: true }).waitFor();
  await other.getByRole('button', { name: 'Edit link ' + label, exact: true }).click();
  await other.getByLabel('Label (optional)').fill('Revised quote worksheet');
  await other.getByRole('button', { name: 'Save link', exact: true }).click();
  await other.getByRole('link', { name: 'Revised quote worksheet', exact: true }).waitFor();
  assert.ok(await detail.getByRole('checkbox', { name: step, exact: true }).isDisabled());
  assert.ok(await link.isVisible());
  assert.ok(await detail.getByRole('button', { name: 'Edit link ' + label, exact: true }).isDisabled());
  assert.equal(await timestamp.getAttribute('datetime'), before);
  await reconnectPlanner(writer, connection);
  await detail.getByRole('checkbox', { name: 'Verify revised line items', exact: true }).and(writer.locator(':enabled')).waitFor();
  await detail.getByRole('button', { name: 'Edit link Revised quote worksheet', exact: true }).and(writer.locator(':enabled')).waitFor();
  assert.equal(await detail.getByLabel('Title', { exact: true }).inputValue(), 'Review fixture estimate');
  assert.notEqual(await timestamp.getAttribute('datetime'), before);
}

async function checkConcurrentEdit(writer, observer, username, password) {
  const proposedTitle = 'Review reconciled estimate';
  const detail = (page) => page.getByRole('region', { name: 'Task details' });
  const permalink = writer.url();
  assert.equal(observer.url(), permalink);

  const draftTitle = detail(writer).getByLabel('Title', { exact: true });
  await draftTitle.fill(proposedTitle);
  await detail(observer).getByLabel('Priority').selectOption('high');
  await detail(observer).getByRole('button', { name: 'Save task', exact: true }).click();
  await detail(observer).getByText('Task saved.', { exact: true }).waitFor();

  await detail(writer).getByRole('button', { name: 'Save task', exact: true }).click();
  await detail(writer).getByRole('button', { name: 'Review latest' }).click();
  assert.equal(await draftTitle.inputValue(), proposedTitle);
  await detail(writer).getByRole('button', { name: 'Keep my edits' }).click();
  assert.equal(await detail(writer).getByLabel('Priority').inputValue(), 'high');
  await detail(writer).getByRole('button', { name: 'Save task', exact: true }).click();
  await detail(writer).getByText('Task saved.', { exact: true }).waitFor();

  await observer.reload();
  await observer.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
  await signIn(observer, username, password);
  assert.equal(await detail(observer).getByLabel('Title', { exact: true }).inputValue(), proposedTitle);
  assert.equal(await detail(observer).getByLabel('Priority').inputValue(), 'high');
  assert.equal(observer.url(), permalink);
}

async function checkWeeklyReminder(writer, observer) {
  const first = new Date();
  first.setUTCDate(first.getUTCDate() + 7 - ((first.getUTCDay() + 6) % 7));
  first.setUTCHours(12, 0, 0, 0);
  const followingMonday = new Date(first);
  followingMonday.setUTCDate(first.getUTCDate() + 7);
  const title = 'Weekly fixture check';
  for (const page of [writer, observer]) {
    await page.getByRole('link', { name: 'Reminders', exact: true }).click();
    await page.getByRole('heading', { name: 'Reminders', exact: true }).waitFor();
  }
  await writer.getByRole('button', { name: 'New reminder' }).click();
  const form = writer.getByRole('form', { name: 'New reminder' });
  await form.getByLabel('Title').fill(title);
  await form.getByLabel('Time zone').fill('UTC');
  await form.getByLabel('Due date and time').fill(first.toISOString().slice(0, 16));
  await form.getByLabel('Repeat').selectOption('weekly');
  await form.getByLabel('Monday').check();
  await form.getByRole('button', { name: 'Save reminder' }).click();
  await writer.getByText('Reminder created.', { exact: true }).waitFor();
  await observer.getByRole('button', { name: title, exact: true }).click();
  await observer.getByRole('button', { name: 'Dismiss occurrence', exact: true }).click();
  await observer.getByRole('button', { name: 'Confirm dismissal', exact: true }).click();
  const nextDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' }).format(
    followingMonday,
  );
  await writer.getByText(nextDate, { exact: false }).first().waitFor();
  await observer.getByRole('button', { name: 'Complete reminder', exact: true }).click();
  await observer.getByRole('button', { name: 'Confirm completion', exact: true }).click();
  await writer.getByText('Completed', { exact: true }).first().waitFor();
}

test(
  'two browser planners sync tasks, undo, reconcile a concurrent edit and advance a weekly reminder on local Convex',
  { timeout: 240_000 },
  async () => {
    const output = await mkdtemp(join(root, '.verification-browser-'));
    try {
      const site = await assets(join(output, 'development'));
      const standaloneSite = await assets(join(output, 'standalone'), undefined, 'browser-planner');
      await withLocalProvider(async ({ url, adminKey }) => {
        const admin = new ConvexHttpClient(url, { logger: false });
        admin.setAdminAuth(adminKey);
        const username = 'p2-' + randomUUID();
        const password = randomBytes(24).toString('base64url');
        await admin.function('auth:enrollWithUsernamePassword', undefined, { username, password });
        const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
        try {
          const connection = { offline: false };
          const [writer, observer] = await Promise.all([
            pageFor(browser, site, url, connection),
            pageFor(browser, standaloneSite, url),
          ]);
          for (const [page, hash] of [
            [writer, 'capture'],
            [observer, 'inbox'],
          ]) {
            await page.goto(entry + '#/' + hash);
            await signIn(page, username, password);
            await page
              .getByRole('heading', { name: hash === 'capture' ? 'Capture' : 'Tasks', exact: true })
              .waitFor();
          }
          const longDraft = '界'.repeat(32_768);
          const captureText = writer.getByLabel('Capture text');
          // Exercise server rejection from a client that bypasses the current form limit.
          await captureText.evaluate(field => { field.maxLength += 1; });
          await captureText.fill(longDraft + 'X');
          await writer.getByRole('button', { name: 'Save capture' }).click();
          const rejection = writer.getByRole('alert');
          await rejection.waitFor();
          assert.match(await rejection.textContent(), /Shorten the capture/);
          assert.ok(await captureText.inputValue() === longDraft + 'X', 'The original draft must remain editable');
          await captureText.fill(longDraft);
          await writer.getByRole('button', { name: 'Save capture' }).click();
          await observer.getByRole('button', { name: 'Promote to task' }).click();
          await observer.getByLabel('Promoted task title').fill('Review fixture estimate');
          await observer.getByRole('button', { name: 'Create task', exact: true }).click();
          await writer.getByRole('link', { name: 'Tasks', exact: true }).click();
          await reconnectUnchangedInbox(writer, connection, 'Review fixture estimate');
          await writer.getByRole('link', { name: 'Review fixture estimate', exact: true }).click();
          const detail = writer.getByRole('region', { name: 'Task details' });
          const description = detail.getByLabel('Description / notes');
          await description.waitFor();
          assert.ok(await description.inputValue() === longDraft);
          await description.fill('改' + longDraft.slice(1));
          await detail.getByLabel('Title', { exact: true }).fill('Review revised estimate');
          await detail.getByRole('button', { name: 'Save task', exact: true }).click();
          await observer.getByRole('link', { name: 'Review revised estimate', exact: true }).waitFor();
          await detail.getByText('Task saved.', { exact: true }).waitFor();
          const title = detail.getByLabel('Title', { exact: true });
          const freshness = detail.getByRole('status').filter({ hasText: 'Task last confirmed' }).locator('time');
          const beforeUndo = await freshness.getAttribute('datetime');
          await disconnectPlanner(writer, connection);
          await observer.getByRole('link', { name: 'Activity', exact: true }).click();
          await observer.getByRole('button', { name: 'Review undo' }).first().click();
          await observer.getByRole('button', { name: 'Confirm undo' }).click();
          await observer.getByText(/Change undone at revision/).waitFor();
          assert.equal(await title.inputValue(), 'Review revised estimate');
          assert.ok(await title.isDisabled());
          assert.equal(await freshness.getAttribute('datetime'), beforeUndo);
          await reconnectPlanner(writer, connection);
          await title.and(writer.locator(':enabled')).waitFor();
          assert.equal(await title.inputValue(), 'Review fixture estimate');
          const afterUndo = await freshness.getAttribute('datetime');
          assert.notEqual(afterUndo, beforeUndo);

          // The task itself stays unchanged while the second session edits its children.
          await reconnectTaskChildren(writer, observer, connection);
          await checkConcurrentEdit(writer, observer, username, password);
          const writerDetail = writer.getByRole('region', { name: 'Task details' });
          const observerDetail = observer.getByRole('region', { name: 'Task details' });
          await writerDetail.press('Meta+Enter');
          await writerDetail.getByText('Task completed.', { exact: true }).waitFor();
          await observerDetail.getByRole('button', { name: 'Reopen task' }).waitFor();
          assert.equal(writer.url(), observer.url());
          await checkWeeklyReminder(writer, observer);
        } finally {
          await browser.close();
        }
      }, 3240);
    } finally {
      await rm(output, { recursive: true, force: true });
    }
  },
);

const chicago = 'America/Chicago';
const chicagoTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: chicago, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function chicagoMonthlySlot(year, month, day) {
  const dueAt = [14, 15].map(hour => Date.UTC(year, month, day, hour, 15))
    .find(instant => chicagoTime.format(instant) === '09:15');
  assert.ok(Number.isFinite(dueAt), 'Expected one Chicago 09:15 in daylight or standard time');
  const iso = new Date(dueAt).toISOString();
  return { dueAt, utcHour: iso.slice(11, 13), local: iso.slice(0, 10) + 'T09:15' };
}

async function verifyRepeatedHour(page, control, workspaceId) {
  const title = 'Second Chicago 01:30';
  // On Nov 7, 2027 Chicago repeats 01:30, first in CDT and then in CST.
  const early = Date.parse('2027-11-07T06:30:00Z');
  const late = Date.parse('2027-11-07T07:30:00Z');
  await page.getByRole('button', { name: 'New reminder' }).click();
  const form = page.getByRole('form', { name: 'New reminder' });
  await form.getByLabel('Title').fill(title);
  await form.getByLabel('Time zone').fill(chicago);
  await form.getByLabel('Due date and time').fill('2027-11-07T01:30');
  const folds = form.getByLabel('Time occurrence');
  await folds.waitFor();
  assert.equal(await folds.getByRole('option').count(), 2);
  await folds.selectOption('1');
  await form.getByRole('button', { name: 'Save reminder' }).click();
  await page.getByText('Reminder created.', { exact: true }).waitFor();

  await page.getByRole('button', { name: 'Edit reminder' }).click();
  const edit = page.getByRole('form', { name: 'Edit reminder' });
  assert.equal(await edit.getByLabel('Time occurrence').inputValue(), '1');
  const revisedTitle = title + ' revised';
  await edit.getByLabel('Title').fill(revisedTitle);
  await edit.getByRole('button', { name: 'Save reminder' }).click();
  await page.getByText('Reminder updated.', { exact: true }).waitFor();

  const dueAt = async asOf => (await control.query('reminders:due', { workspaceId, asOf }))
    .items.filter(row => row.title === revisedTitle);
  assert.deepEqual(await dueAt(early), []);
  assert.deepEqual(await dueAt(late - 1), []);
  const due = await dueAt(late);
  assert.equal(due.length, 1);
  assert.equal(due[0].occurrence.dueAt, late);
  const history = await control.query('reminders:history', { workspaceId, paginationOpts: { cursor: null, numItems: 25 } });
  assert.equal(history.isDone, true);
  assert.deepEqual(history.page.filter(row => row.reminderPublicId === due[0].publicId && row.state === 'pending'),
    [due[0].occurrence]);

  const firstTitle = 'First Chicago 01:30';
  await control.mutation('reminders:create', { workspaceId, operationId: randomUUID(),
    reminder: { title: firstTitle, timezone: chicago, dueAt: early } });
  const details = page.getByRole('region', { name: 'Reminder details' });
  assert.match(await details.innerText(), /1:30 AM GMT-6/);
  await details.getByRole('button', { name: 'Close reminder' }).click();
  for (const view of ['All reminders', 'Occurrence history']) {
    await page.getByRole('button', { name: view, exact: true }).click();
    for (const [name, expected] of [[firstTitle, /1:30 AM GMT-5/], [revisedTitle, /1:30 AM GMT-6/]]) {
      const row = page.getByRole('listitem').filter({ has: page.getByRole('button', { name, exact: true }) });
      await row.waitFor();
      assert.match(await row.innerText(), expected);
    }
  }

  await page.getByRole('button', { name: 'All reminders', exact: true }).click();
  for (const [choice, expectedDue] of [['Use saved time', late], ['Keep my time', early]]) {
    const original = await control.mutation('reminders:create', { workspaceId, operationId: randomUUID(),
      reminder: { title: choice, timezone: chicago, dueAt: early - 3_600_000, recurrence: { kind: 'daily' } } });
    const identity = { workspaceId, publicId: original.targetPublicId };
    await page.getByRole('button', { name: choice, exact: true }).click();
    await details.getByRole('button', { name: 'Edit reminder' }).click();
    const editor = page.getByRole('form', { name: 'Edit reminder' });
    await editor.getByLabel('Title').fill(choice + ' reviewed');
    await editor.getByLabel('Due date and time').fill('2027-11-07T01:30');
    assert.equal(await editor.getByLabel('Time occurrence').inputValue(), '0');
    await control.mutation('reminders:update', { ...identity, operationId: randomUUID(), expectedRevision: original.revision,
      patch: { dueAt: late, description: 'Saved from the other client' } });
    const conflict = page.getByRole('group', { name: 'Review reminder time' });
    await conflict.waitFor({ timeout: 5000 });
    assert.match(await conflict.innerText(), /1:30 AM GMT-5/);
    assert.match(await conflict.innerText(), /1:30 AM GMT-6/);
    const save = editor.getByRole('button', { name: 'Save reminder' });
    assert.equal(await save.isDisabled(), true);
    await conflict.getByRole('button', { name: choice, exact: true }).click();
    assert.equal(await editor.getByLabel('Time occurrence').inputValue(), expectedDue === late ? '1' : '0');
    assert.equal(await editor.getByLabel('Description').inputValue(), 'Saved from the other client');
    assert.equal((await control.query('reminders:get', identity)).revision, original.revision + 1);
    await save.click();
    await details.getByRole('heading', { name: choice + ' reviewed' }).waitFor();
    const saved = await control.query('reminders:get', identity);
    assert.equal(saved.revision, original.revision + 2);
    assert.equal(saved.dueAt, expectedDue);
    assert.deepEqual(saved.recurrence, { kind: 'daily' });
    assert.equal(saved.description, 'Saved from the other client');
    await details.getByRole('button', { name: 'Close reminder' }).click();
  }
}

test('Chicago recurrence and old action retries survive a browser planner restart across DST', {
  timeout: 240_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-browser-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const credentials = { username: 'a10-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const control = new ConvexHttpClient(url, { logger: false });
    const session = await control.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    control.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await control.mutation('workspaces:ensurePersonal', {});
    const pageArgs = { workspaceId, paginationOpts: { cursor: null, numItems: 25 } };
    assert.equal((await control.query('reminders:due', { workspaceId })).deliveryEnabled, false);
    await control.mutation('planning:updatePreferences', {
      workspaceId, operationId: randomUUID(), expectedRevision: 0,
      preferences: { timezone: chicago, workHours: [{ weekday: 0, startMinute: 540, endMinute: 1020 }],
        breaks: [], discretionaryMinutes: 0, bufferMinutes: 0, lockManuallyMovedBlocks: true },
    });

    // Start with a due occurrence so the first firing can actually claim it. Pick a
    // day away from today so setup cannot straddle the next monthly trigger.
    const now = new Date();
    const day = now.getUTCDate() <= 15 ? 20 : 5;
    const year = now.getUTCFullYear();
    const startMonth = now.getUTCMonth() - (day > now.getUTCDate() ? 1 : 0);
    const first = chicagoMonthlySlot(year, startMonth, day);
    const title = 'Synthetic Chicago inspection';
    const launch = () => chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
    async function openPlanner(browser) {
      const page = await pageFor(browser, site, url);
      const devtools = await page.context().newCDPSession(page);
      await devtools.send('Emulation.setTimezoneOverride', { timezoneId: 'Europe/London' });
      await page.goto(entry + '#/reminders');
      assert.equal(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone), 'Europe/London');
      await signIn(page, credentials.username, credentials.password);
      await page.getByRole('heading', { name: 'Reminders', exact: true }).waitFor();
      return page;
    }

    let browser = await launch();
    try {
      const planner = await openPlanner(browser);
      await planner.getByRole('button', { name: 'New reminder' }).click();
      const form = planner.getByRole('form', { name: 'New reminder' });
      await form.getByLabel('Title').fill(title);
      assert.equal(await form.getByLabel('Time zone').inputValue(), chicago);
      await form.getByLabel('Due date and time').fill(first.local);
      await form.getByLabel('Repeat').selectOption('monthly');
      await form.getByLabel('Day of month').fill(String(day));
      await form.getByRole('button', { name: 'Save reminder' }).click();
      await planner.getByText('Reminder created.', { exact: true }).waitFor();

      const { page: rows } = await control.query('reminders:list', pageArgs);
      assert.equal(rows.length, 1);
      let current = rows[0];
      const identity = { workspaceId, publicId: current.publicId };
      const target = row => ({ ...identity, expectedRevision: row.revision, occurrencePublicId: row.occurrence.publicId });
      const original = target(current);
      assert.equal(current.timezone, chicago);
      assert.equal(current.dueAt, first.dueAt);
      assert.equal(current.occurrence.deliveryState, 'disabled');
      const fire = () => admin.function('reminders:fireDue', undefined, original);
      const fired = await fire();
      assert.equal(fired.status, 'fired');
      assert.deepEqual(await fire(), { status: 'already_fired', firedAt: fired.firedAt });

      const dismissed = [];
      let prior = first;
      let next;
      for (let month = 1; month <= 12; month++) {
        next = chicagoMonthlySlot(year, startMonth + month, day);
        const args = { ...target(current), operationId: randomUUID() };
        const receipt = await control.mutation('reminders:dismiss', args);
        dismissed.push({ args, receipt });
        current = await control.query('reminders:get', identity);
        assert.equal(current.revision, original.expectedRevision + month);
        assert.equal(current.dueAt, next.dueAt);
        assert.equal(current.occurrence.dueAt, next.dueAt);
        if (next.utcHour !== prior.utcHour) break;
        prior = next;
      }
      assert.notEqual(prior.utcHour, next.utcHour, 'Two adjacent occurrences must span a UTC offset change');
      assert.equal(current.nextTriggerAt, next.dueAt);
      assert.equal(current.dormant, false);
      assert.equal(current.timezone, chicago);

      await browser.close();
      browser = await launch();
      const restarted = await openPlanner(browser);
      await restarted.getByRole('button', { name: title, exact: true }).click();
      await restarted.getByRole('button', { name: 'Edit reminder' }).click();
      const edit = restarted.getByRole('form', { name: 'Edit reminder' });
      assert.equal(await edit.getByLabel('Due date and time').inputValue(), next.local);
      assert.equal(await edit.getByLabel('Time zone').inputValue(), chicago);
      assert.equal(await edit.getByLabel('Repeat').inputValue(), 'monthly');
      assert.equal(await edit.getByLabel('Day of month').inputValue(), String(day));

      assert.deepEqual(await fire(), { status: 'stale' });
      for (const { args, receipt } of dismissed) {
        assert.deepEqual(await control.mutation('reminders:dismiss', args), receipt);
      }
      await assert.rejects(control.mutation('reminders:dismiss', { ...original, operationId: randomUUID() }),
        error => error?.data?.code === 'REVISION_CONFLICT');
      assert.deepEqual(await control.query('reminders:get', identity), current);
      const history = await control.query('reminders:history', pageArgs);
      assert.equal(history.isDone, true);
      assert.equal(history.page.length, dismissed.length + 1);
      assert.deepEqual(history.page.filter(row => row.state === 'pending'), [current.occurrence]);
      assert.deepEqual(history.page.filter(row => row.state === 'dismissed').map(row => row.publicId).sort(),
        dismissed.map(({ args }) => args.occurrencePublicId).sort());
      assert.ok(history.page.every(row => row.deliveryState === 'disabled'));
      const before = await control.query('reminders:due', { workspaceId, asOf: next.dueAt - 1 });
      const due = await control.query('reminders:due', { workspaceId, asOf: next.dueAt });
      assert.deepEqual(before.items, []);
      assert.deepEqual(due.items.map(row => row.occurrence.publicId), [current.occurrence.publicId]);
      assert.equal(due.deliveryEnabled, false);
      t.diagnostic(`${prior.local} (${prior.utcHour}:15Z) → ${next.local} (${next.utcHour}:15Z); ${dismissed.length} dismissals replayed`);
      await edit.getByRole('button', { name: 'Cancel', exact: true }).click();
      await verifyRepeatedHour(restarted, control, workspaceId);
    } finally {
      await browser.close();
    }
  }, 3284);
});

async function activateFixtureGitHub({ repository, ...fixture }) {
  const scope = await activateFixtureConnection(fixture, { provider: 'github', accountId: 'fixture-installation',
    requestedScopes: ['pull_requests:read'], scopeIds: [repository] });
  return { ...scope, repository };
}

async function checkSharedReference(links, owner, siteUrl, workspaceId, task) {
  await links.getByText('No links yet.', { exact: true }).waitFor();
  const bearer = 'klx_' + randomBytes(32).toString('hex');
  await owner.mutation('agentCredentials:issue', { workspaceId, label: 'Inspection references', scopes: ['tasks:write'],
    expiresAt: Date.now() + 3_600_000, tokenHash: createHash('sha256').update(bearer).digest('hex') });
  const { Client, StreamableHTTPClientTransport } = createRequire(new URL('../../backend/package.json', import.meta.url))('@modelcontextprotocol/client');
  const agent = new Client({ name: 'reference-fixture', version: '1.0' }, { versionNegotiation: { mode: 'legacy' } });
  const publicId = randomUUID();
  const url = 'https://example.invalid/inspection';
  const label = 'Inspection notes';
  try {
    await agent.connect(new StreamableHTTPClientTransport(new URL('/mcp', siteUrl), {
      requestInit: { headers: { Authorization: 'Bearer ' + bearer }, redirect: 'error' },
    }));
    const result = await agent.callTool({ name: 'link_external', arguments: { publicId, taskPublicId: task.publicId,
      expectedRevision: task.revision, operationId: randomUUID(), reason: 'Attach the reviewed inspection notes.', url, label } });
    assert.ok(!result.isError);
  } finally { await agent.close(); }
  const read = async () => (await owner.query('links:list', { workspaceId, taskId: task._id,
    paginationOpts: { cursor: null, numItems: 10 } })).page;
  const [row] = await read();
  assert.equal(row.publicId, publicId);
  const anchor = links.getByRole('link', { name: label, exact: true });
  await anchor.waitFor({ timeout: 8_000 });
  assert.equal(await anchor.getAttribute('href'), url);
  const change = command => owner.mutation('links:apply', { workspaceId, taskId: task._id, operationId: randomUUID(), command });
  const renamed = 'Reviewed inspection notes';
  await change({ kind: 'link.edit', publicId, expectedRevision: row.revision, url, label: renamed });
  await links.getByRole('link', { name: renamed, exact: true }).waitFor();
  const [edited] = await read();
  await change({ kind: 'link.remove', publicId, expectedRevision: edited.revision });
  await links.getByText('No links yet.', { exact: true }).waitFor();
  assert.deepEqual(await read(), []);
}

test('GitHub PR updates and Settings disconnect reach an open task detail on local Convex', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-browser-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'pr-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const repository = 'fixture-org/planner';
    const scope = await activateFixtureGitHub({ url, adminKey, admin, owner, workspaceId, repository });
    const publicId = randomUUID();
    await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command: {
      kind: 'task.create', publicId, title: 'Await fixture review', status: 'waiting', waitingReason: 'Peer review',
    } });
    const task = () => owner.query('tasks:get', { workspaceId, publicId });
    const before = await task();
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const detail = await pageFor(browser, site, url);
      await detail.goto(entry + '#/tasks/' + publicId);
      await signIn(detail, credentials.username, credentials.password);
      const links = detail.getByRole('region', { name: 'External links' });
      await checkSharedReference(links, owner, siteUrl, workspaceId, before);
      const prUrl = 'https://github.com/' + repository + '/pull/71/files#diff-fixture';
      const label = 'Review patch';
      await links.getByLabel(/HTTPS URL/).fill(prUrl);
      await links.getByLabel('Label (optional)').fill(label);
      await links.getByRole('button', { name: 'Add link', exact: true }).click();
      const anchor = links.getByRole('link', { name: label, exact: true });
      await anchor.waitFor();
      const row = links.getByRole('listitem').filter({ has: detail.getByRole('link', { name: label, exact: true }) });
      const status = detail.getByRole('combobox', { name: 'Status', exact: true });
      assert.equal(await row.getByText('Pull request', { exact: true }).count(), 0);
      const list = async () => (await owner.query('links:list', { workspaceId, taskId: before._id,
        paginationOpts: { cursor: null, numItems: 10 } })).page;
      const [manual] = await list();
      const openedAt = '2026-01-07T09:15:00.000Z';
      const mergedAt = '2026-01-08T17:30:00.000Z';
      const apply = (revision, snapshot) => admin.function('githubSync:applyPage', undefined, { ...scope,
        expectedCheckpointRevision: revision, cursor: String(revision + 1),
        records: [{ number: 71, sourceUpdatedAt: revision + 1, ...snapshot }] });
      const prView = (revision, requestCursor, state, reviewDecision, updatedAt) =>
        admin.function('githubSync:applyPrView', undefined, { ...scope, expectedCheckpointRevision: revision,
          requestCursor, cursor: String(revision + 1), observation: {
            url: 'https://github.com/' + repository + '/pull/71', number: 71, state, reviewDecision, updatedAt,
          } });
      await assert.rejects(apply(0, { state: 'open', checks: 'failed' }), /GITHUB_CHECKS_SCOPE/);
      assert.deepEqual(await prView(0, null, 'OPEN', 'CHANGES_REQUESTED', openedAt), { revision: 1, updatedLinks: 1 });
      await row.getByText('Address the requested changes.', { exact: true }).waitFor();
      assert.deepEqual(await row.locator('dd:not(:has(time))').allTextContents(), ['Open', 'Changes requested', 'Address the requested changes.']);
      assert.equal(await row.getByText('Updated on GitHub', { exact: true }).isVisible(), true);
      assert.equal(await row.locator('time').getAttribute('datetime'), openedAt);
      assert.deepEqual(await prView(1, '1', 'MERGED', 'APPROVED', mergedAt), { revision: 2, updatedLinks: 1 });
      await row.getByText('Review the task after merge.', { exact: true }).waitFor();
      assert.deepEqual(await row.locator('dd:not(:has(time))').allTextContents(), ['Merged', 'Approved', 'Review the task after merge.']);
      assert.equal(await row.locator('time').getAttribute('datetime'), mergedAt);
      assert.equal(await status.inputValue(), before.status);
      assert.deepEqual(await prView(2, '2', 'OPEN', 'CHANGES_REQUESTED', openedAt), { revision: 3, updatedLinks: 0 });
      assert.deepEqual(await prView(3, '3', 'MERGED', undefined, mergedAt), { revision: 4, updatedLinks: 0 });
      const confirmed = (await list())[0].pullRequest;
      assert.equal(confirmed.state, 'merged');
      assert.equal(confirmed.review, 'approved');
      assert.equal(await row.getByText('Approved', { exact: true }).isVisible(), true);
      assert.equal(await row.locator('time').getAttribute('datetime'), mergedAt);

      const settings = await pageFor(browser, site, url);
      await settings.goto(entry + '#/settings');
      await signIn(settings, credentials.username, credentials.password);
      const integrations = settings.getByRole('region', { name: 'Integrations' });
      await integrations.getByRole('button', { name: 'Disconnect', exact: true }).click();
      await integrations.getByRole('button', { name: 'Confirm disconnect', exact: true }).click();
      await integrations.getByText('Disconnected', { exact: true }).waitFor();
      await row.getByText('Pull request', { exact: true }).waitFor({ state: 'detached' });
      assert.equal(await row.locator('dl').count(), 0);
      assert.equal(await anchor.getAttribute('href'), prUrl);
      assert.ok(await row.getByRole('button', { name: 'Edit link ' + label }).isEnabled());
      assert.equal(await status.inputValue(), 'waiting');
      const after = await list();
      assert.equal(after.length, 1);
      const { githubRefresh: originalGrant, ...manualReference } = manual;
      assert.equal(originalGrant.state, 'ready');
      assert.deepEqual(after[0], { ...manualReference, revision: manual.revision + 2 });
      const replacement = await activateFixtureGitHub({ url, adminKey, admin, owner, workspaceId, repository });
      assert.notEqual(replacement.connectionId, scope.connectionId);
      const newSnapshot = { number: 71, state: 'open', review: 'required', sourceUpdatedAt: Date.parse(mergedAt) };
      assert.deepEqual(await admin.function('githubSync:applyPage', undefined, { ...replacement,
        cursor: 'new-consent', expectedCheckpointRevision: 0, records: [newSnapshot] }), { revision: 1, updatedLinks: 1 });
      await row.getByText('Arrange a pull request review.', { exact: true }).waitFor();
      const [reconnected] = await list();
      const { githubRefresh: replacementGrant, ...reconnectedReference } = reconnected;
      assert.equal(replacementGrant.state, 'ready');
      assert.notEqual(replacementGrant.connectionPublicId, originalGrant.connectionPublicId);
      assert.deepEqual(reconnectedReference, { ...manualReference, revision: after[0].revision + 1,
        pullRequest: { state: 'open', review: 'required', sourceUpdatedAt: newSnapshot.sourceUpdatedAt, followUp: 'review_required' } });
      const connections = await owner.query('connections:list', { workspaceId, paginationOpts: { numItems: 2, cursor: null } });
      const retired = connections.page.find(connection => connection.state === 'disconnected');
      await owner.mutation('connections:purgePage', { workspaceId, publicId: retired.publicId,
        expectedRevision: retired.revision, operationId: randomUUID() });
      assert.deepEqual(await list(), [reconnected]);
      assert.equal(await anchor.getAttribute('href'), prUrl);
      assert.deepEqual(await task(), before);

      // A review signal can prompt a personal follow-up. The date and task remain the owner's
      // when the PR merges or the owner disconnects GitHub.
      const { timezone } = await owner.query('planning:getPreferences', { workspaceId });
      const today = new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(new Date());
      await settings.getByRole('link', { name: 'Today', exact: true }).click();
      const todayView = settings.getByRole('region', { name: 'Today', exact: true });
      const followUp = todayView.getByRole('listitem').filter({ hasText: 'Arrange review with Casey' });
      await detail.getByLabel('Waiting for', { exact: true }).fill('Casey');
      await detail.getByLabel('Waiting reason', { exact: true }).fill('Arrange review with Casey');
      await detail.getByLabel('Follow-up date', { exact: true }).fill(today);
      await detail.getByRole('button', { name: 'Save task', exact: true }).click();
      await detail.getByText('Task saved.', { exact: true }).waitFor();
      await followUp.getByRole('button', { name: before.title, exact: true }).waitFor();
      assert.equal(await followUp.locator('time').getAttribute('datetime'), today);
      const saved = await task();
      assert.equal(saved.revision, before.revision + 1);
      assert.equal(saved.status, 'waiting');
      assert.equal(saved.followUpDate, today);
      await admin.function('githubSync:applyPage', undefined, { ...replacement,
        cursor: 'after-merge', expectedCheckpointRevision: 1, records: [
          { ...newSnapshot, sourceUpdatedAt: newSnapshot.sourceUpdatedAt + 1, state: 'merged', review: 'approved' },
        ] });
      await row.getByText('Review the task after merge.', { exact: true }).waitFor();
      assert.deepEqual(await task(), saved);
      assert.equal(await followUp.locator('time').getAttribute('datetime'), today);
      await settings.getByRole('link', { name: 'Settings', exact: true }).click();
      await integrations.getByRole('button', { name: 'Disconnect', exact: true }).click();
      await integrations.getByRole('button', { name: 'Confirm disconnect', exact: true }).click();
      await row.getByText('Pull request', { exact: true }).waitFor({ state: 'detached' });
      await settings.getByRole('link', { name: 'Today', exact: true }).click();
      await followUp.getByRole('button', { name: before.title, exact: true }).click();
      await settings.waitForURL(entry + '#/tasks/' + publicId);
      assert.equal(await settings.getByLabel('Follow-up date', { exact: true }).inputValue(), today);
      assert.deepEqual(await task(), saved);
    } finally {
      await browser.close();
    }
  }, 3356);
});

test('GitHub sync rolls back 201 distinct links and accepts the same updates in bounded pages', {
  timeout: 180_000,
}, async () => {
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'pr-limit-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    owner.setAuth(session.tokens.accessToken);
    try {
      const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
      const repository = 'fixture-org/limit';
      const scope = await activateFixtureGitHub({ url, adminKey, admin, owner, workspaceId, repository });
      const publicId = randomUUID();
      await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(),
        command: { kind: 'task.create', publicId, title: 'Synthetic PR references', status: 'waiting' } });
      const task = await owner.query('tasks:get', { workspaceId, publicId });
      const numbers = [71, 72];
      for (let i = 0; i < 201; i++) {
        // The canonical URL matches both the derived PR key and the legacy URL index.
        const number = i < 200 ? numbers[0] : numbers[1];
        await owner.mutation('links:apply', { workspaceId, taskId: task._id, operationId: randomUUID(),
          command: { kind: 'link.add', publicId: randomUUID(), url: `https://github.com/${repository}/pull/${number}` } });
      }
      const records = numbers.map(number => ({ number, sourceUpdatedAt: 1000, state: 'merged' }));
      const apply = (expectedCheckpointRevision, batch) => admin.function('githubSync:applyPage', undefined, {
        ...scope, expectedCheckpointRevision, cursor: String(expectedCheckpointRevision + 1), records: batch,
      });
      const checkpoint = () => admin.function('integrationSync:read', undefined, { workspaceId,
        connectionId: scope.connectionId, expectedConnectionRevision: scope.expectedConnectionRevision,
        stream: 'pull_requests', scopeId: repository });
      async function storedLinks() {
        const rows = [];
        let cursor = null;
        do {
          const result = await owner.query('links:list', { workspaceId, taskId: task._id,
            paginationOpts: { numItems: 50, cursor } });
          rows.push(...result.page);
          cursor = result.isDone ? null : result.continueCursor;
        } while (cursor);
        assert.equal(rows.length, 201);
        return rows;
      }
      const before = await storedLinks();
      await assert.rejects(() => apply(0, records), /GITHUB_LINK_LIMIT/);
      assert.deepEqual(await storedLinks(), before);
      const rejected = await checkpoint();
      assert.equal(rejected.revision, 0);
      assert.equal(rejected.cursor, null);
      assert.deepEqual(await apply(0, records.slice(0, 1)), { revision: 1, updatedLinks: 200 });
      assert.deepEqual(await apply(1, records.slice(1)), { revision: 2, updatedLinks: 1 });
      assert.ok((await storedLinks()).every(link => link.pullRequest?.state === 'merged'));
      assert.deepEqual(await owner.query('tasks:get', { workspaceId, publicId }), task);
    } finally {
      owner.clearAuth();
      await owner.mutation('auth:signOut', { refreshToken: session.tokens.refreshToken });
    }
  }, 3356);
});
