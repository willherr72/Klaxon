import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn, openRoute } from './planner-fixture.mjs';

const cli = fileURLToPath(new URL('../../../tools/migration/export_legacy.py', import.meta.url));

async function exportFixtures(directory, { firedWeeklyReminder = false, conflictingSnooze = false } = {}) {
  const desktop = join(directory, 'desktop.db'), mobile = join(directory, 'mobile.db');
  const seed = [
    'import json, sqlite3, sys', 'from pathlib import Path', 'from probe import schema_scripts, seed_fixture',
    'seed_fixture(Path(sys.argv[1]))',
    'with sqlite3.connect(sys.argv[1]) as db:',
    '    if sys.argv[3] == "fired":',
    '        db.execute("UPDATE reminders SET state=?,repeat_rule=? WHERE id=?",',
    '                   ("fired", json.dumps({"kind":"weekly","weekdays":[0]}), "r"))',
    '    db.execute("UPDATE thoughts SET id=?, body=? WHERE id=?", ("held-capture", "Initial note", "c"))',
    '    db.execute("UPDATE reminders SET title=?, task_sort_key=? WHERE id=?", ("Réviser le devis 📋", 1.75, "u"))',
    '    db.execute("UPDATE task_steps SET task_id=? WHERE task_id=?", ("phone-task", "t"))',
    '    db.execute("DELETE FROM reminders WHERE id=?", ("t",))',
    '    db.executemany("INSERT INTO task_lanes VALUES (?, ?, 4, 0, 1, 2)", [(s, s) for s in ("Review", "File")])',
    '    db.execute("UPDATE task_lanes SET created_at=1, updated_at=2 WHERE is_default=1")',
    'with sqlite3.connect(sys.argv[2]) as db:',
    '    db.execute("CREATE TABLE schema_version(version INTEGER PRIMARY KEY)")',
    '    for version, migration in enumerate(schema_scripts()[:16], start=1):',
    '        db.executescript(f"BEGIN;{migration};INSERT INTO schema_version VALUES({version});COMMIT;")',
    '    db.executemany("INSERT INTO task_lanes VALUES (?, ?, 4, 0, 1, 2)", [(s, s) for s in ("Draft", "Review")])',
    '    db.execute("INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,silent,task_lane_id,task_sort_key) VALUES (?,?,?,?,?,?,?,?,?,?)",',
    '               ("phone-task","Phone task with desktop steps",0,2,"completed",1,2,1,"work",1.2345678901234566e17))',
    '    db.execute("UPDATE task_lanes SET created_at=1, updated_at=2 WHERE is_default=1")',
    '    db.executemany("INSERT INTO thoughts VALUES(?,?,?,?,?)", [("held-capture", "Competing note", "[]", 1, 2),',
    '        ("phone-only", "Packed on the phone", "[]", 2, 3)])',
    'if sys.argv[4] == "conflict":',
    '    for path, until in [(sys.argv[1], 240), (sys.argv[2], 360)]:',
    '        with sqlite3.connect(path) as db:',
    '            db.execute("INSERT INTO reminders(id,title,due_at,snooze_until,state,priority,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",',
    '                       ("held-snooze", "Confirm collection time", 99, until, "snoozed", 1, 1, 2))',
  ].join('\n');
  execFileSync('python', ['-B', '-c', seed, desktop, mobile, firedWeeklyReminder ? 'fired' : 'pending',
    conflictingSnooze ? 'conflict' : ''], {
    cwd: fileURLToPath(new URL('../../../spikes/migration/', import.meta.url)), windowsHide: true,
  });
  const fingerprints = () => Promise.all([desktop, mobile].map(async path =>
    createHash('sha256').update(await readFile(path)).digest('hex')));
  const before = await fingerprints();
  return { desktop, mobile, before, fingerprints, ...await exportSnapshots(desktop, mobile, join(directory, 'export')) };
}

async function exportSnapshots(desktop, mobile, output) {
  const sources = ['--source', 'desktop=' + desktop, '--source-v16', 'mobile=' + mobile];
  execFileSync('python', ['-B', cli, 'export', ...sources, '--output', output], { windowsHide: true });
  const verified = execFileSync('python', ['-B', cli, 'verify', ...sources, '--output', output], { encoding: 'utf8', windowsHide: true });
  const manifestHash = createHash('sha256').update(await readFile(join(output, 'manifest.json'))).digest('hex');
  assert.ok(verified.split(/\r?\n/).includes('Source manifest SHA-256: ' + manifestHash));
  return { output, files: ['manifest.json', 'projection.json', 'report.json'].map(name => join(output, name)), manifestHash };
}

async function reviewedSnapshots(directory, archive) {
  const report = JSON.parse(await readFile(join(archive.output, 'report.json'), 'utf8'));
  const decision = report.divergences.find(item => item.kind === 'captures' && item.legacyId === 'held-capture');
  assert.equal(decision.outcome, 'unresolved_version');
  assert.deepEqual(Object.fromEntries(decision.candidates.map(candidate =>
    [candidate.origins[0], candidate.record.body])), { desktop: 'Initial note', mobile: 'Competing note' });
  const desktop = join(directory, 'reviewed-desktop.db');
  await copyFile(archive.desktop, desktop);
  // Model a later owner save in a fresh fixture snapshot. Keep both originals for comparison.
  const update = [
    'import sqlite3, sys',
    'with sqlite3.connect(sys.argv[1]) as db:',
    '    row = db.execute("UPDATE thoughts SET body=?, updated_at=? WHERE id=? AND updated_at=?",',
    '                     ("Reviewed combined note", 3, "held-capture", 2))',
    '    assert row.rowcount == 1',
  ].join('\n');
  execFileSync('python', ['-B', '-c', update, desktop], { windowsHide: true });
  return exportSnapshots(desktop, archive.mobile, join(directory, 'reviewed-export'));
}

async function downloadWorkspace(page) {
  await page.locator('[data-row="backup"]').click();
  const backup = page.getByRole('region', { name: 'Workspace backup' });
  const [download] = await Promise.all([
    page.waitForEvent('download'), backup.getByRole('button', { name: 'Export workspace', exact: true }).click(),
  ]);
  assert.equal(await download.failure(), null);
  const details = backup.locator('details').filter({ hasText: 'Download details' });
  if (await details.getAttribute('open') === null) await details.locator('summary').click();
  const [record] = await Promise.all([
    page.waitForEvent('download'), details.getByRole('button', { name: 'Save download details' }).click(),
  ]);
  assert.equal(await record.failure(), null);
  return { archivePath: await download.path(), detailsPath: await record.path() };
}

function compareDownload({ archivePath, detailsPath }, archiveDirectory, workspacePublicId, sourceManifestHash) {
  const run = spawnSync('python', ['-B', cli, 'compare', '--output', archiveDirectory, '--backup', archivePath,
    '--timezone', 'America/Chicago', '--workspace-public-id', workspacePublicId, '--backup-details', detailsPath,
    '--source-manifest-sha256', sourceManifestHash],
  { encoding: 'utf8', windowsHide: true });
  assert.equal(run.error, undefined);
  return run;
}

function reportWithSourceHold(run) {
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stdout, /Source issues requiring review: [1-9]\d*/);
  return run.stdout;
}

test('the owner rehearses two legacy snapshots in Settings and reviews a held identity in the isolated workspace', { timeout: 180_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'klaxon-legacy-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = await mkdtemp(join(root, '.verification-legacy-settings-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const archive = await exportFixtures(directory, { conflictingSnooze: true });
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const { owner, credentials, workspaceId } = await rehearsalOwner(url, adminKey);
    await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command: {
      kind: 'task.create', publicId: randomUUID(), title: 'Keep in the personal workspace',
    } });
    const sourceExport = async () => (await owner.query('backups:exportWorkspace', { workspaceId })).archive;
    const original = await sourceExport();
    const paginationOpts = { numItems: 10, cursor: null };
    const workspaces = async () => (await owner.query('workspaces:list', { paginationOpts })).page;
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const page = await pageFor(browser, site, url);
      await page.goto(entry + '#/settings');
      await signIn(page, credentials.username, credentials.password);
      await page.locator('[data-row="backup"]').click();
      const form = page.getByRole('region', { name: 'Legacy import rehearsal', exact: true });
      const files = form.getByLabel('Legacy export files');
      const invalid = await Promise.all(archive.files.map(async path => {
        const buffer = await readFile(path);
        const name = basename(path);
        return { name, mimeType: 'application/json', buffer: name === 'report.json' ? Buffer.concat([buffer, Buffer.from(' ')]) : buffer };
      }));
      await files.setInputFiles(invalid);
      const create = form.getByRole('button', { name: 'Create rehearsal' });
      await form.getByRole('alert').filter({ hasText: 'report.json checksum differs' }).waitFor();
      assert.ok(await form.getByRole('button', { name: 'Review rehearsal' }).isDisabled());
      assert.equal(await create.count(), 0);
      assert.equal((await workspaces()).length, 1);
      assert.equal(await sourceExport(), original);
      await files.setInputFiles(archive.files);
      await form.getByLabel('Rehearsal timezone').fill('America/Chicago');
      await form.getByRole('button', { name: 'Review rehearsal' }).click();
      await create.waitFor();
      await form.getByText(archive.manifestHash, { exact: true }).waitFor();
      assert.equal((await workspaces()).length, 1);
      await create.click();
      const open = form.getByRole('link', { name: 'Open the imported copy' });
      await open.waitFor();
      const destinations = (await workspaces()).filter(row => row._id !== workspaceId);
      assert.equal(destinations.length, 1);
      const [destination] = destinations;
      assert.equal(new URL(await open.getAttribute('href'), page.url()).searchParams.get('workspace'), destination.publicId);
      const otherRehearsal = await owner.mutation('imports:rehearse', { workspaceId, operationId: randomUUID(), timezone: 'UTC',
        manifest: await readFile(archive.files[0], 'utf8') + '\n',
        projection: await readFile(archive.files[1], 'utf8'), report: await readFile(archive.files[2], 'utf8') });
      await page.reload();
      // Settings reopens on its first section; the list of workspaces is under Workspaces.
      const browse = page.getByRole('button', { name: 'Browse workspaces' });
      const workspacesSection = page.locator('[data-row="workspaces"]');
      await Promise.race([workspacesSection.waitFor(), page.getByLabel('Username').waitFor()]);
      if (await page.getByLabel('Username').isVisible()) await signIn(page, credentials.username, credentials.password);
      await workspacesSection.click();
      await browse.click();
      const saved = page.getByRole('listitem').filter({ hasText: archive.manifestHash });
      await saved.getByText('America/Chicago', { exact: true }).waitFor();
      const savedReview = saved.getByRole('link', { name: 'Review import results' });
      assert.equal(new URL(await savedReview.getAttribute('href'), page.url()).searchParams.get('workspace'), destination.publicId);
      await savedReview.click();
      // The link opens the imported copy's Settings; its review is under Backup and restore.
      await page.waitForURL(target => target.searchParams.get('workspace') === destination.publicId);
      const review = page.getByRole('region', { name: 'Legacy import review', exact: true });
      const backupSection = page.locator('[data-row="backup"]');
      await Promise.race([backupSection.waitFor(), page.getByLabel('Username').waitFor()]);
      if (await page.getByLabel('Username').isVisible()) await signIn(page, credentials.username, credentials.password);
      await backupSection.click();
      await review.getByRole('button', { name: 'Review import results' }).click();
      await review.getByRole('table', { name: 'Import counts by table' }).waitFor();
      const afterRecovery = await workspaces();
      assert.equal(afterRecovery.length, 3);
      assert.ok(afterRecovery.some(row => row.publicId === otherRehearsal.workspacePublicId));
      const summary = await owner.query('imports:reviewSummary', { workspaceId: destination._id });
      assert.equal(summary.archiveHash, archive.manifestHash);
      const recordedManifest = await review.locator('dt').filter({ hasText: /^Archive hash$/ }).locator('+ dd').innerText();
      assert.equal(recordedManifest, summary.archiveHash);
      assert.equal(summary.state, 'needs_reconciliation');
      assert.equal(summary.destinationTimezone, 'America/Chicago');
      assert.ok(summary.counts.some(row => row.sourceTable === 'thoughts' && row.divergent === 1 && row.imported === 1));
      await review.getByText('equal_timestamp_conflict', { exact: true }).waitFor();
      await review.getByLabel('Held record state').selectOption('divergent');
      await review.getByRole('button', { name: 'Show held records' }).click();
      const held = review.getByRole('table', { name: 'Held records' }).getByRole('row').filter({ hasText: 'held-capture' });
      await held.waitFor();
      assert.match(await held.innerText(), /thoughts/);
      assert.match(await held.innerText(), /unresolved_version/);
      const heldReminder = review.getByRole('table', { name: 'Held records' }).getByRole('row').filter({ hasText: 'held-snooze' });
      assert.match(await heldReminder.innerText(), /unresolved_version/);
      await review.getByText(/compare the versions in your local report\.json/i).waitFor();
      const due = await owner.query('reminders:due', { workspaceId: destination._id, asOf: 101 });
      assert.equal(due.items.length, 1);
      assert.equal(due.items[0].dormant, true);
      assert.deepEqual((await owner.query('reminders:history', { workspaceId: destination._id, paginationOpts })).page, []);
      const copied = JSON.parse((await owner.query('backups:exportWorkspace', { workspaceId: destination._id })).archive).payload;
      assert.deepEqual(copied.reminders.map(row => row.title), ['alarm']);
      assert.equal(copied.tasks.length, 2);
      const boardOrder = ['Draft', 'Review', 'File'];
      assert.deepEqual(copied.lanes.filter(lane => boardOrder.includes(lane.name))
        .toSorted((a, b) => a.rank - b.rank).map(lane => lane.name), boardOrder);
      assert.deepEqual(copied.captures.map(row => row.body), ['Packed on the phone']);
      const completedTask = copied.tasks.find(row => row.status === 'done');
      assert.ok(completedTask);
      assert.equal(completedTask.title, 'Phone task with desktop steps');
      assert.equal(completedTask.laneId, copied.lanes.find(lane => lane.name === 'Work').publicId);
      assert.deepEqual(copied.taskSteps.toSorted((a, b) => a.rank - b.rank).map(step =>
        [step.taskId, step.title, step.completed]), [
        [completedTask.publicId, 'earlier step', false], [completedTask.publicId, 'step', true],
      ]);
      await page.getByRole('link', { name: 'Tasks', exact: true }).click();
      await page.getByText('Packed on the phone', { exact: true }).waitFor();
      await page.getByRole('group', { name: 'Task status filter' }).getByRole('button', { name: 'Done', exact: true }).click();
      await page.getByRole('link', { name: completedTask.title, exact: true }).click();
      const steps = page.getByRole('list', { name: 'Task steps' });
      await steps.waitFor();
      assert.deepEqual(await steps.locator('label').allTextContents().then(labels => labels.map(label => label.trim())),
        ['earlier step', 'step']);
      assert.equal(await steps.getByRole('checkbox', { name: 'earlier step', exact: true }).isChecked(), false);
      assert.equal(await steps.getByRole('checkbox', { name: 'step', exact: true }).isChecked(), true);
      await page.getByRole('button', { name: 'Close task', exact: true }).click();
      await page.getByRole('link', { name: 'Settings', exact: true }).click();
      const baseline = await downloadWorkspace(page);
      const baselineBytes = await readFile(baseline.archivePath);
      const baselineHash = createHash('sha256').update(baselineBytes).digest('hex');
      const wrongManifest = compareDownload(baseline, archive.output, destination.publicId, baselineHash);
      assert.equal(wrongManifest.status, 1);
      assert.equal(wrongManifest.stdout, '');
      assert.match(wrongManifest.stderr, /source manifest SHA-256 does not match/);
      const match = reportWithSourceHold(compareDownload(baseline, archive.output, destination.publicId, recordedManifest));
      assert.match(match, /^Destination differences: 0$/m);
      assert.match(match, /^Source conflict in report\.json divergences\[\d+\] \(captures\) fields=body$/m);
      assert.match(match, /^Source conflict in report\.json divergences\[\d+\] \(reminders\) fields=snoozeUntil$/m);
      assert.doesNotMatch(match, /Initial note|Competing note|held-capture|held-snooze|Confirm collection time/);
      assert.ok(match.split(/\r?\n/).includes('Destination file SHA-256: ' + baselineHash));
      assert.ok(match.split(/\r?\n/).includes('Source manifest SHA-256: ' + summary.archiveHash));
      const task = copied.tasks.find(row => row.status === 'ready');
      const title = 'Revised only after import';
      await owner.mutation('tasks:apply', { workspaceId: destination._id, operationId: randomUUID(), command: {
        kind: 'task.update', publicId: task.publicId, expectedRevision: task.revision, patch: { title },
      } });
      const [reminder] = copied.reminders;
      await owner.mutation('reminders:remove', { workspaceId: destination._id, operationId: randomUUID(),
        publicId: reminder.publicId, expectedRevision: reminder.revision });
      await owner.mutation('tasks:apply', { workspaceId: destination._id, operationId: randomUUID(), command: {
        kind: 'project.create', publicId: randomUUID(), name: 'Project created after cutover',
      } });
      const frozen = await downloadWorkspace(page);
      const stale = compareDownload({ ...frozen, detailsPath: baseline.detailsPath }, archive.output, destination.publicId, recordedManifest);
      assert.equal(stale.status, 1, stale.stderr);
      assert.equal(stale.stdout, '', 'stale download details must be refused before a comparison report');
      const differences = reportWithSourceHold(compareDownload(frozen, archive.output, destination.publicId, recordedManifest));
      assert.match(differences, /^Destination differences: [1-9]\d*$/m);
      assert.ok(differences.includes(task.publicId) && differences.includes('title'));
      assert.ok(!differences.includes(title) && !differences.includes(task.title));
      const rollback = spawnSync('python', ['-B', cli, 'rollback-diff', '--baseline', baseline.archivePath,
        '--frozen', frozen.archivePath, '--workspace-public-id', destination.publicId,
        '--baseline-details', baseline.detailsPath, '--frozen-details', frozen.detailsPath], { encoding: 'utf8', windowsHide: true });
      assert.equal(rollback.error, undefined);
      assert.equal(rollback.status, 2, rollback.stderr);
      assert.match(rollback.stdout, /^Portable differences: 3$/m);
      assert.match(rollback.stdout, /^added projects frozen\[0\]$/m);
      assert.match(rollback.stdout, /^removed reminders baseline\[0\]$/m);
      const taskIndex = copied.tasks.findIndex(row => row.publicId === task.publicId);
      assert.ok(rollback.stdout.includes(`changed tasks baseline[${taskIndex}] frozen[${taskIndex}] fields=revision,title,updatedAt`));
      assert.ok(!rollback.stdout.includes(title) && !rollback.stdout.includes(task.publicId));
      await page.getByLabel('Workspace backup file').setInputFiles(baseline.archivePath);
      await page.getByRole('button', { name: 'Restore as new workspace' }).click();
      const restored = page.getByRole('link', { name: 'Open restored workspace' });
      const restoredId = new URL(await restored.getAttribute('href'), page.url()).searchParams.get('workspace');
      assert.ok(restoredId && restoredId !== destination.publicId);
      await restored.click();
      const restoredHeader = page.getByText('Workspace ID ' + restoredId, { exact: true });
      await Promise.race([restoredHeader.waitFor(), page.getByLabel('Username').waitFor()]);
      if (await page.getByLabel('Username').isVisible()) await signIn(page, credentials.username, credentials.password);
      await restoredHeader.waitFor();
      await page.getByRole('link', { name: 'Settings', exact: true }).click();
      const copy = await downloadWorkspace(page);
      assert.deepEqual(await readFile(copy.archivePath), baselineBytes, 'restoring the baseline reproduces its portable contents');
      assert.equal(JSON.parse(await readFile(copy.detailsPath, 'utf8')).workspacePublicId, restoredId);
      const wrongWorkspace = compareDownload(copy, archive.output, destination.publicId, recordedManifest);
      assert.equal(wrongWorkspace.status, 1, wrongWorkspace.stderr);
      assert.equal(wrongWorkspace.stdout, '', 'a byte-identical download from another workspace must not produce a report');
      assert.equal(await sourceExport(), original);
      assert.deepEqual(await archive.fingerprints(), archive.before);
    } finally {
      await browser.close();
    }
  }, 3494);
});

async function rehearsalOwner(url, adminKey) {
  const admin = new ConvexHttpClient(url, { logger: false });
  admin.setAdminAuth(adminKey);
  const credentials = { username: 'rehearsal-' + randomUUID(), password: randomBytes(24).toString('base64url') };
  await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
  const owner = new ConvexHttpClient(url, { logger: false });
  const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
  owner.setAuth(session.tokens.accessToken);
  const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
  return { owner, credentials, workspaceId };
}

test('a reviewed v1 Thought clears its hold in a new rehearsal and preserves the first run', { timeout: 180_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'klaxon-reviewed-thought-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = await mkdtemp(join(root, '.verification-reviewed-thought-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const archive = await exportFixtures(directory, { firedWeeklyReminder: true });
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const { owner, credentials, workspaceId } = await rehearsalOwner(url, adminKey);
    const [manifest, projection, report] = await Promise.all(archive.files.map(path => readFile(path, 'utf8')));
    const first = await owner.mutation('imports:rehearse', { workspaceId, operationId: randomUUID(),
      timezone: 'America/Chicago', manifest, projection, report });
    const firstWorkspace = await owner.query('workspaces:getOwned', { publicId: first.workspacePublicId });
    const firstSummary = () => owner.query('imports:reviewSummary', { workspaceId: firstWorkspace._id });
    const summary = await firstSummary();
    assert.equal(summary.state, 'needs_reconciliation');
    assert.equal(summary.archiveHash, archive.manifestHash);
    const backupFor = async id => (await owner.query('backups:exportWorkspace', { workspaceId: id })).archive;
    const [original, heldBackup] = await Promise.all([backupFor(workspaceId), backupFor(firstWorkspace._id)]);
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const resolved = await reviewedSnapshots(directory, archive);
      assert.notEqual(resolved.manifestHash, archive.manifestHash);
      const page = await pageFor(browser, site, url);
      await page.goto(entry + '#/settings');
      await signIn(page, credentials.username, credentials.password);
      await page.locator('[data-row="backup"]').click();
      const form = page.getByRole('region', { name: 'Legacy import rehearsal', exact: true });
      await form.getByLabel('Legacy export files').setInputFiles(resolved.files);
      await form.getByLabel('Rehearsal timezone').fill('America/Chicago');
      await form.getByRole('button', { name: 'Review rehearsal' }).click();
      await form.getByText(resolved.manifestHash, { exact: true }).waitFor();
      await form.getByRole('button', { name: 'Create rehearsal' }).click();
      const open = form.getByRole('link', { name: 'Open the imported copy' });
      const resolvedId = new URL(await open.getAttribute('href'), page.url()).searchParams.get('workspace');
      assert.ok(resolvedId && resolvedId !== first.workspacePublicId);
      // Keep Personal open in a second client while the owner chooses between the two rehearsals.
      const observer = await pageFor(browser, site, url);
      await observer.goto(entry + '#/settings');
      await signIn(observer, credentials.username, credentials.password);
      await observer.locator('[data-row="workspaces"]').click();
      const choices = observer.getByRole('region', { name: 'Your workspaces' });
      await choices.getByRole('button', { name: 'Browse workspaces' }).click();
      const previousRow = choices.getByRole('listitem').filter({ hasText: first.workspacePublicId });
      const verifiedRow = choices.getByRole('listitem').filter({ hasText: resolvedId });
      await previousRow.getByText('Needs reconciliation', { exact: true }).waitFor();
      await verifiedRow.getByText('Verified', { exact: true }).waitFor();
      await verifiedRow.getByText(resolved.manifestHash, { exact: true }).waitFor();
      assert.equal(await choices.getByText('Opens at startup', { exact: true }).count(), 0);
      await open.click();
      await page.waitForURL(target => target.searchParams.get('workspace') === resolvedId);
      const resolvedHeader = page.getByText('Workspace ID ' + resolvedId, { exact: true });
      await Promise.race([resolvedHeader.waitFor(), page.getByLabel('Username').waitFor()]);
      if (await page.getByLabel('Username').isVisible()) await signIn(page, credentials.username, credentials.password);
      await resolvedHeader.waitFor();
      await page.getByRole('link', { name: 'Tasks', exact: true }).click();
      await page.getByText('Reviewed combined note', { exact: true }).waitFor();
      await page.getByText('Packed on the phone', { exact: true }).waitFor();
      await page.getByRole('link', { name: 'Settings', exact: true }).click();
      await page.locator('[data-row="backup"]').click();
      const review = page.getByRole('region', { name: 'Legacy import review', exact: true });
      await review.getByRole('button', { name: 'Review import results' }).click();
      await review.getByText('Verified', { exact: true }).waitFor();
      const resolvedDigest = await review.locator('dt').filter({ hasText: /^Archive hash$/ }).locator('+ dd').innerText();
      const finalCheck = compareDownload(await downloadWorkspace(page), resolved.output, resolvedId, resolvedDigest);
      assert.equal(finalCheck.status, 0, finalCheck.stderr || finalCheck.stdout);
      assert.match(finalCheck.stdout, /^Source issues requiring review: 0$/m);
      assert.match(finalCheck.stdout, /^Destination differences: 0$/m);
      await page.locator('[data-row="workspaces"]').click();
      const startup = page.getByRole('region', { name: 'Startup workspace' });
      await startup.getByRole('button', { name: 'Manage startup workspace' }).click();
      await startup.getByRole('button', { name: 'Use this workspace at startup' }).click();
      await verifiedRow.getByText('Opens at startup', { exact: true }).waitFor();
      assert.equal(await choices.getByText('Opens at startup', { exact: true }).count(), 1);
      const fresh = await pageFor(browser, site, url);
      await fresh.goto(entry);
      await signIn(fresh, credentials.username, credentials.password);
      await fresh.getByText('Workspace ID ' + resolvedId, { exact: true }).waitFor();
      await fresh.getByRole('link', { name: 'Tasks', exact: true }).click();
      await fresh.getByText('Reviewed combined note', { exact: true }).waitFor();
      const selected = await owner.query('workspaces:getOwned', { publicId: resolvedId });
      const due = await owner.query('reminders:due', { workspaceId: selected._id, asOf: 101 });
      assert.equal(due.items.length, 1);
      assert.equal(due.items[0].dormant, true);
      assert.deepEqual((await owner.query('reminders:history', { workspaceId: selected._id,
        paginationOpts: { numItems: 5, cursor: null } })).page, []);
      await reviewFiredReminder(fresh, owner, selected._id, due.items[0]);
      assert.deepEqual(await firstSummary(), summary);
      assert.equal(await backupFor(workspaceId), original);
      assert.equal(await backupFor(firstWorkspace._id), heldBackup);
      assert.deepEqual(await archive.fingerprints(), archive.before);
    } finally {
      await browser.close();
    }
  }, 3494);
});

async function reviewFiredReminder(page, owner, workspaceId, imported) {
  assert.equal(imported.state, 'fired');
  assert.equal(imported.recurrenceBasis, 'legacy_utc');
  const target = { workspaceId, publicId: imported.publicId };
  const history = async () => (await owner.query('reminders:history', {
    workspaceId, paginationOpts: { numItems: 5, cursor: null },
  })).page;
  await openRoute(page, 'Reminders');
  await page.getByRole('button', { name: imported.title, exact: true }).click();
  const button = name => page.getByRole('button', { name, exact: true });
  await button('Dismiss occurrence').waitFor();
  assert.equal(await button('Activate reminder').count(), 0);
  await page.getByText('Fired · Dormant', { exact: true }).waitFor();
  await button('Dismiss occurrence').click();
  await button('Confirm dismissal').click();
  await page.getByText('Occurrence dismissed.', { exact: true }).waitFor();
  const advanced = await owner.query('reminders:get', target);
  const expected = new Date(advanced.updatedAt);
  expected.setUTCHours(0, 0, 0, 100);
  expected.setUTCDate(expected.getUTCDate() + (8 - expected.getUTCDay()) % 7);
  if (+expected <= advanced.updatedAt) expected.setUTCDate(expected.getUTCDate() + 7);
  assert.equal(advanced.dueAt, +expected);
  assert.equal(advanced.state, 'pending');
  assert.equal(advanced.dormant, true);
  assert.equal(advanced.nextTriggerAt, undefined);
  const dismissed = await history();
  assert.deepEqual(dismissed.map(row => [row.publicId, row.state]), [[imported.occurrence.publicId, 'dismissed']]);
  await button('Activate reminder').click();
  await button('Confirm activation').click();
  await page.getByText('Reminder activated.', { exact: true }).waitFor();
  const active = await owner.query('reminders:get', target);
  assert.equal(active.dormant, false);
  assert.equal(active.nextTriggerAt, +expected);
  const occurrences = await history();
  assert.equal(occurrences.length, 2);
  assert.deepEqual(occurrences.filter(row => row.state === 'pending').map(row => row.dueAt), [+expected]);
}
