import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { withPushOwner } from '../../backend/test/push-owner-fixture.mjs';
import { assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';

const selectedTitle = 'Check the migrated delivery';
const controlTitle = 'Leave this reminder dormant';

async function exportReminders(directory, dueAt, rule = null, snoozeUntil = null) {
  const db = join(directory, 'v1.db');
  const output = join(directory, 'export');
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const seed = [
    'import sqlite3, sys', 'from pathlib import Path', 'from probe import seed_fixture',
    'seed_fixture(Path(sys.argv[1]))',
    'with sqlite3.connect(sys.argv[1]) as db:',
    '    db.execute("UPDATE reminders SET title=?, due_at=?, repeat_rule=? WHERE id=?", (sys.argv[3], int(sys.argv[2]), sys.argv[5] or None, "r"))',
    '    if sys.argv[6]:',
    '        db.execute("UPDATE reminders SET state=?, snooze_until=? WHERE id=?", ("snoozed", int(sys.argv[6]), "r"))',
    '    db.execute("INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at) VALUES(?,?,?,1,?,1,2)",',
    '               ("control", sys.argv[4], int(sys.argv[2]), "pending"))',
  ].join('\n');
  execFileSync(python, ['-B', '-c', seed, db, String(dueAt), selectedTitle, controlTitle, rule ? JSON.stringify(rule) : '',
    snoozeUntil === null ? '' : String(snoozeUntil)],
    { cwd: join(root, '../../spikes/migration'), windowsHide: true });
  execFileSync(python, ['-B', join(root, '../../tools/migration/export_legacy.py'), 'export',
    '--source', 'desktop=' + db, '--output', output], { windowsHide: true });
  const [manifest, projection, report] = await Promise.all(['manifest', 'projection', 'report'].map(name =>
    readFile(join(output, name + '.json'), 'utf8')));
  return { manifest, projection, report, timezone: 'America/Chicago' };
}

async function rehearse(client, scope, archive) {
  const run = await client.mutation('imports:rehearse', { ...scope, ...archive, operationId: randomUUID() });
  const workspace = await client.query('workspaces:getOwned', { publicId: run.workspacePublicId });
  return workspace._id;
}

test('an imported day-31 reminder shows the UTC day used by its next occurrence', { timeout: 180_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'klaxon-monthly-reminder-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const site = await assets(join(directory, 'web'));
  await withPushOwner(async ({ scope, client, change, credentials, url }) => {
    const year = new Date().getUTCFullYear() + 1;
    const dueAt = Date.UTC(year, 6, 31, 0, 30);
    const rule = { kind: 'monthly', day: 31 };
    const workspaceId = await rehearse(client, scope, await exportReminders(directory, dueAt, rule));
    await client.mutation('workspaces:setStartupPreference', { workspaceId, ...change(0) });
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
    try {
      const page = await pageFor(browser, site, url);
      await page.goto(entry + '#/reminders');
      await signIn(page, credentials.username, credentials.password);
      await page.getByRole('button', { name: selectedTitle, exact: true }).click();
      await page.getByRole('button', { name: 'Dismiss occurrence' }).click();
      await page.getByRole('button', { name: 'Confirm dismissal' }).click();
      await page.getByText('Occurrence dismissed.', { exact: true }).waitFor();
      const { page: rows } = await client.query('reminders:list', {
        workspaceId, paginationOpts: { numItems: 10, cursor: null },
      });
      const current = rows.find(row => row.title === selectedTitle);
      assert.equal(current.dueAt, Date.UTC(year, 7, 28, 0, 30));
      assert.deepEqual(current.recurrence, rule);
      assert.equal(current.recurrenceBasis, 'legacy_utc');
      assert.equal(current.dormant, true);
      const detail = page.getByRole('region', { name: 'Reminder details' });
      assert.equal(await detail.getByText('Monthly on day 28 UTC (v1 rule saved as day 31)').count(), 1);
      await detail.getByRole('button', { name: 'Edit reminder' }).click();
      const form = page.getByRole('form', { name: 'Edit reminder' });
      assert.equal(await form.getByLabel('Day of month').inputValue(), '31');
      await form.getByText('This v1 schedule repeats on day 28 UTC when the saved day is 29, 30, or 31.').waitFor();
      await form.getByLabel('Title').fill('Monthly inspection');
      await form.getByRole('button', { name: 'Save reminder' }).click();
      await detail.getByRole('heading', { name: 'Monthly inspection' }).waitFor();
      const saved = await client.query('reminders:get', { workspaceId, publicId: current.publicId });
      assert.deepEqual(saved.recurrence, rule);
      assert.equal(saved.recurrenceBasis, current.recurrenceBasis);
      assert.equal(saved.dueAt, current.dueAt);
      assert.equal(saved.dormant, true);
    } finally {
      await browser.close();
    }
  }, 3894);
});

test('renaming a snoozed v1 reminder preserves the second Chicago hour and its UTC repeat', { timeout: 180_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'klaxon-fall-reminder-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const site = await assets(join(directory, 'web'));
  await withPushOwner(async ({ scope, client, change, credentials, url }) => {
    const dueAt = Date.parse('2026-11-01T07:30:24.120Z');
    const snoozeUntil = dueAt + 45 * 60_000;
    const rule = { kind: 'weekly', weekdays: [6] };
    const workspaceId = await rehearse(client, scope, await exportReminders(directory, dueAt, rule, snoozeUntil));
    await client.mutation('workspaces:setStartupPreference', { workspaceId, ...change(0) });
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
    try {
      const page = await pageFor(browser, site, url);
      await page.goto(entry + '#/reminders');
      await signIn(page, credentials.username, credentials.password);
      await page.getByRole('button', { name: selectedTitle, exact: true }).click();
      await page.getByRole('button', { name: 'Edit reminder' }).click();
      const form = page.getByRole('form', { name: 'Edit reminder' });
      assert.equal(await form.getByLabel('Time occurrence').inputValue(), '1');
      assert.equal(await form.getByLabel('Time zone').inputValue(), 'America/Chicago');
      await form.getByLabel('Title').fill('Renamed fall inspection');
      await form.getByRole('button', { name: 'Save reminder' }).click();
      await page.getByRole('heading', { name: 'Renamed fall inspection' }).waitFor();
      const detail = page.getByRole('region', { name: 'Reminder details' });
      const shownTime = label => detail.getByText(label, { exact: false }).locator('time');
      assert.equal(await shownTime('Originally due').getAttribute('datetime'), new Date(dueAt).toISOString());
      assert.equal(await shownTime('Snoozed until').getAttribute('datetime'), new Date(snoozeUntil).toISOString());
      assert.match(await shownTime('Originally due').innerText(), /1:30:24\.120 AM GMT-6/);
      assert.match(await shownTime('Snoozed until').innerText(), /2:15:24\.120 AM GMT-6/);
      const { page: rows } = await client.query('reminders:list', { workspaceId, paginationOpts: { cursor: null, numItems: 10 } });
      const saved = rows.find(row => row.title === 'Renamed fall inspection');
      assert.equal(saved.dueAt, dueAt);
      assert.equal(saved.snoozeUntil, snoozeUntil);
      assert.equal(saved.state, 'snoozed');
      assert.equal(saved.dormant, true);
      assert.equal(saved.nextTriggerAt, undefined);
      assert.equal(saved.recurrenceAnchorAt, dueAt);
      assert.equal(saved.recurrenceBasis, 'legacy_utc');
      assert.deepEqual(saved.recurrence, rule);
      const history = await client.query('reminders:history', { workspaceId, paginationOpts: { cursor: null, numItems: 10 } });
      assert.deepEqual(history.page, []);
      await page.getByRole('button', { name: 'Edit reminder' }).click();
      const days = form.getByRole('group', { name: 'Repeat on (UTC)', exact: true });
      assert.equal(await days.count(), 1, 'The editor identifies which timezone governs the weekdays');
      assert.ok(await days.getByLabel('Sunday').isChecked());
      await form.getByLabel('Time occurrence').selectOption('0');
      await form.getByRole('button', { name: 'Save reminder' }).click();
      await form.waitFor({ state: 'hidden' });
      const rescheduled = await client.query('reminders:get', { workspaceId, publicId: saved.publicId });
      assert.equal(rescheduled.revision, saved.revision + 1);
      assert.equal(rescheduled.dueAt, Date.parse('2026-11-01T06:30:24.120Z'));
      assert.equal(rescheduled.recurrenceAnchorAt, rescheduled.dueAt);
      assert.equal(rescheduled.state, 'pending');
      assert.equal(rescheduled.snoozeUntil, undefined);
      assert.equal(rescheduled.dormant, true);
      assert.deepEqual(rescheduled.recurrence, rule);
      assert.equal(rescheduled.recurrenceBasis, 'legacy_utc');
      await detail.getByText(/1:30:24\.120 AM GMT-5/).waitFor();
    } finally {
      await browser.close();
    }
  }, 3898);
});

test('activating one v1 reminder from the startup workspace delivers only that copy', { timeout: 180_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'klaxon-reminder-cutover-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const site = await assets(join(directory, 'web'));
  await withPushOwner(async ({ scope, request, change, client, credentials, url, refresh }) => {
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const dueAt = Date.now() + 35_000;
      const archive = await exportReminders(directory, dueAt);
      const selected = await rehearse(client, scope, archive);
      const other = await rehearse(client, scope, archive);
      assert.notEqual(selected, other);
      await client.mutation('workspaces:setStartupPreference', { workspaceId: selected, ...change(0) });
      // Both workspaces have eligible synthetic routes at the same deadline.
      for (const workspaceId of [selected, other]) {
        await client.mutation('delivery:setEnabled', { workspaceId, ...change(0), enabled: true });
        await client.mutation('delivery:register', { ...request, workspaceId, ...change(0), deviceId: randomUUID(),
          subscription: { ...request.subscription, endpoint: 'https://fcm.googleapis.com/fcm/send/fixture-' + randomUUID() } });
      }
      const pageRows = async (name, workspaceId) => {
        const result = await client.query(name, { workspaceId, paginationOpts: { numItems: 10, cursor: null } });
        assert.ok(result.isDone);
        return result.page;
      };
      const initial = await pageRows('reminders:list', selected);
      assert.deepEqual(initial.map(row => row.title).sort(), [selectedTitle, controlTitle].sort());
      assert.ok(initial.every(row => row.dormant && row.dueAt === dueAt));
      const chosen = initial.find(row => row.title === selectedTitle);
      const control = initial.find(row => row.title === controlTitle);
      const otherBefore = await pageRows('reminders:list', other);
      assert.deepEqual(otherBefore.map(row => row.publicId).sort(), initial.map(row => row.publicId).sort());
      assert.ok(otherBefore.every(row => row.dormant));

      const page = await pageFor(browser, site, url);
      await page.goto(entry + '#/reminders');
      await signIn(page, credentials.username, credentials.password);
      await page.getByRole('button', { name: selectedTitle, exact: true }).click();
      await page.getByRole('button', { name: 'Activate reminder', exact: true }).click();
      for (const workspaceId of [selected, other]) {
        assert.deepEqual(await pageRows('reminders:history', workspaceId), []);
        assert.deepEqual(await pageRows('delivery:history', workspaceId), []);
      }
      await page.getByRole('button', { name: 'Confirm activation', exact: true }).click();
      await page.getByText('Reminder activated.', { exact: true }).waitFor();
      const [pending] = await pageRows('reminders:history', selected);
      assert.equal(pending.reminderPublicId, chosen.publicId);
      assert.equal(pending.state, 'pending');
      assert.equal(pending.triggerAt, dueAt);
      assert.equal(pending.deliveryState, 'scheduled');

      await delay(Math.max(0, dueAt - Date.now()));
      await refresh();
      let attempts;
      do {
        attempts = await pageRows('delivery:history', selected);
        if (attempts.some(row => row.status === 'accepted_by_provider')) break;
        await delay(250);
      } while (Date.now() < dueAt + 25_000);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].status, 'accepted_by_provider');
      assert.equal(attempts[0].providerStatus, 201);
      assert.equal(attempts[0].occurrencePublicId, pending.publicId);
      const history = await pageRows('reminders:history', selected);
      assert.equal(history.length, 1);
      assert.equal(history[0].publicId, pending.publicId);
      assert.equal(history[0].state, 'fired');
      assert.ok(history[0].firedAt >= dueAt);
      assert.deepEqual(await client.query('reminders:get', { workspaceId: selected, publicId: control.publicId }), control);
      assert.deepEqual(await pageRows('reminders:list', other), otherBefore);
      assert.deepEqual(await pageRows('reminders:history', other), []);
      assert.deepEqual(await pageRows('delivery:history', other), []);
    } finally {
      await browser.close();
    }
  }, 3892, { syntheticPush: true });
});

test('the owner can stop scheduled workspace push from a browser that cannot store an installation ID', { timeout: 180_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'klaxon-reminder-rollback-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const site = await assets(join(directory, 'web'));
  await withPushOwner(async ({ scope, request, change, client, credentials, url, refresh }) => {
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const page = await pageFor(browser, site, url);
      await page.addInitScript(() => {
        const save = globalThis.Storage.prototype.setItem;
        globalThis.Storage.prototype.setItem = function (key, value) {
          if (this === globalThis.localStorage) throw new globalThis.DOMException('Storage full', 'QuotaExceededError');
          return save.call(this, key, value);
        };
      });
      const dueAt = Date.now() + 30_000;
      const workspaceId = await rehearse(client, scope, await exportReminders(directory, dueAt));
      await client.mutation('workspaces:setStartupPreference', { workspaceId, ...change(0) });
      await client.mutation('delivery:setEnabled', { ...scope, ...change(0), enabled: true });
      await client.mutation('delivery:setEnabled', { workspaceId, ...change(0), enabled: true });
      await client.mutation('delivery:register', { ...request, workspaceId });
      const paginationOpts = { cursor: null, numItems: 10 };
      const { page: reminders } = await client.query('reminders:list', { workspaceId, paginationOpts });
      const imported = reminders.find(row => row.title === selectedTitle);
      assert.ok(imported.dormant);
      const target = { workspaceId, publicId: imported.publicId };
      await client.mutation('reminders:activate', { ...target, ...change(imported.revision) });
      const scheduled = await client.query('reminders:get', target);
      assert.equal(scheduled.occurrence.deliveryState, 'scheduled');

      await page.goto(entry + '#/reminders');
      await signIn(page, credentials.username, credentials.password);
      const delivery = page.getByRole('region', { name: 'Reminder delivery' });
      await delivery.getByRole('button', { name: 'Delivery settings', exact: true }).click();
      await delivery.getByText(/Browser storage is unavailable/).waitFor();
      const optOut = delivery.getByRole('button', { name: 'Turn off workspace Web Push' });
      await optOut.click();
      const device = { workspaceId, deviceId: request.deviceId };
      assert.equal((await client.query('delivery:status', device)).device.active, true);
      await delivery.getByRole('button', { name: 'Confirm workspace opt-out' }).click();
      await delivery.getByText('Workspace Web Push is off.', { exact: true }).waitFor();
      const disabled = await client.query('delivery:status', device);
      assert.equal(disabled.enabled, false);
      assert.equal(disabled.device.active, false);
      assert.equal(disabled.grantRevision, 2);
      assert.ok(Date.now() < dueAt, 'workspace opt-out must commit before the armed deadline');

      await delay(Math.max(0, dueAt - Date.now()));
      await refresh();
      let current;
      do {
        current = await client.query('reminders:get', target);
        if (current.occurrence.deliveryState === 'disabled') break;
        await delay(250);
      } while (Date.now() < dueAt + 25_000);
      assert.equal(current.occurrence.publicId, scheduled.occurrence.publicId);
      assert.equal(current.occurrence.deliveryState, 'disabled');
      assert.equal(current.occurrence.firedAt, undefined);
      assert.deepEqual((await client.query('delivery:history', { workspaceId, paginationOpts })).page, []);
      assert.equal((await client.query('delivery:status', { ...scope, deviceId: request.deviceId })).enabled, true);
    } finally {
      await browser.close();
    }
  }, 3892, { syntheticPush: true });
});
