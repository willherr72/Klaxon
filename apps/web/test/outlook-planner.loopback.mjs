import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { activateFixtureConnection, assets, connectionState, entry, openConnection, pageFor, root, signIn } from './planner-fixture.mjs';
import { configureProviderFixture } from './provider-authorization.fixture.mjs';

const calendarId = 'fixture-calendar';
const privateSubject = 'Synthetic confidential appointment';
const taskTitle = 'Prepare fixture estimate';
const minute = 60_000;

test('Today and Calendar reconcile a busy-only Outlook meeting around a saved locked task block', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-outlook-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'outlook-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId, publicId: workspacePublicId } = await owner.mutation('workspaces:ensurePersonal', {});
    const bearer = 'klx_' + randomBytes(32).toString('hex');
    const agent = await owner.mutation('agentCredentials:issue', { workspaceId, scopes: ['planning:read'],
      label: 'Local planning observer', expiresAt: Date.now() + 600_000, tokenHash: createHash('sha256').update(bearer).digest('hex') });
    const scope = await activateFixtureConnection({ url, adminKey, admin, owner, workspaceId }, {
      provider: 'outlook', accountId: 'fixture-account', scopeIds: [calendarId, 'first-sync', 'rolling-week', 'keep-week'],
      requestedScopes: ['Calendars.ReadBasic'], metadataPolicy: 'busy_only',
    });

    // Keep the planner in its local morning so the afternoon placement works on
    // any weekday, even when the machine runs this near midnight UTC.
    const now = new Date();
    const localDate = now.toISOString().slice(0, 10);
    const timezone = now.getUTCHours() < 12 ? 'UTC' : 'Etc/GMT+12';
    async function agentContext(date = localDate) {
      const response = await fetch(new URL('/api/v1/planning/context', siteUrl), { method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bearer },
        body: JSON.stringify({ workspacePublicId, date, timezone }), signal: AbortSignal.timeout(10_000) });
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.ok(!JSON.stringify(result).includes(privateSubject));
      return result;
    }
    const weekday = (now.getUTCDay() + 6) % 7;
    await owner.mutation('planning:updatePreferences', { workspaceId, operationId: randomUUID(), expectedRevision: 0,
      preferences: { timezone, workHours: [{ weekday, startMinute: 840, endMinute: 960 }], breaks: [],
        bufferMinutes: 0, discretionaryMinutes: 0, lockManuallyMovedBlocks: true } });
    const publicId = randomUUID();
    await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command: {
      kind: 'task.create', publicId, title: taskTitle, estimateMinutes: 30, status: 'ready',
    } });
    const schedule = () => owner.query('calendar:list', { workspaceId, timezone, localDate, view: 'day' });
    const plan = () => owner.query('planning:getDayPlan', { workspaceId, localDate });
    const task = () => owner.query('tasks:get', { workspaceId, publicId });
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      async function openPlanner(view) {
        const page = await pageFor(browser, site, url);
        await page.goto(entry + '#/' + view);
        await signIn(page, credentials.username, credentials.password);
        return page;
      }
      const calendar = await openPlanner('calendar');
      await calendar.getByRole('button', { name: 'Schedule ' + taskTitle }).click();
      const editor = calendar.getByRole('form', { name: 'New time block' });
      await editor.getByLabel('Start', { exact: true }).fill(localDate + 'T14:00');
      await editor.getByLabel('End', { exact: true }).fill(localDate + 'T14:30');
      await editor.getByRole('button', { name: 'Review placement' }).click();
      await editor.getByRole('button', { name: 'Save placement' }).click();
      await calendar.getByRole('button', { name: 'Edit block: ' + taskTitle }).click();
      await calendar.getByRole('button', { name: 'Lock block', exact: true }).click();
      const block = calendar.getByRole('group', { name: taskTitle, exact: true });
      await block.getByText('Locked', { exact: true }).waitFor();
      // Publish with the reservation already locked. Editing a published block
      // creates its own review reason independent of incoming meetings.
      await calendar.getByRole('checkbox', { name: 'Include ' + taskTitle + ' in plan' }).check();
      await calendar.getByRole('button', { name: 'Preview day plan' }).click();
      await calendar.getByRole('button', { name: 'Apply plan' }).click();
      await calendar.getByText('Day plan applied.', { exact: true }).waitFor();

      const today = await openPlanner('today');
      const timeline = today.getByRole('region', { name: 'Schedule', exact: true });
      const scheduledTask = timeline.getByRole('button', { name: taskTitle });
      await scheduledTask.waitFor();
      const saved = await schedule();
      assert.equal(saved.blocks.length, 1);
      assert.deepEqual(saved.events, []);
      const [locked] = saved.blocks;
      assert.equal(locked.locked, true);
      assert.equal(locked.taskPublicId, publicId);
      const originalTask = await task();
      const originalPlan = await plan();
      assert.equal(originalPlan.needsReplan, false);
      assert.deepEqual(originalPlan.focusTaskIds, [originalTask._id]);

      const todayWarning = today.getByText('Your schedule needs review.', { exact: true });
      const calendarWarning = calendar.getByText('This day plan needs review.', { exact: true });
      const todayBusy = timeline.getByText('Busy', { exact: true });
      const calendarBusy = calendar.getByRole('region', { name: 'Day calendar' }).getByText('Busy', { exact: true });
      const delta = 'https://graph.microsoft.com/v1.0/me/calendars/' + calendarId + '/calendarView/delta?$deltatoken=';
      const day = 86_400_000;
      const viewWindow = { startAt: saved.startAt, endAt: saved.startAt + 7 * day };
      const meeting = { id: 'fixture-meeting', type: 'singleInstance', isAllDay: false, isCancelled: false,
        showAs: 'busy', subject: privateSubject };
      const utc = ms => ({ dateTime: new Date(ms).toISOString().slice(0, -1), timeZone: 'UTC' });
      const preparePoll = revision => admin.function('outlookSync:preparePoll', undefined,
        { ...scope, calendarId, viewWindow, expectedCheckpointRevision: revision });
      async function applyPage(round, change) {
        const request = await preparePoll(round - 1);
        assert.equal(request.state, 'ready');
        assert.equal(request.cursor, round === 1 ? null : delta + (round - 1));
        if (round === 1) {
          const url = new URL(request.url);
          assert.equal(url.origin + url.pathname, 'https://graph.microsoft.com/v1.0/me/calendars/' + calendarId + '/calendarView/delta()');
          assert.equal(url.searchParams.get('startDateTime'), new Date(viewWindow.startAt).toISOString());
          assert.equal(url.searchParams.get('endDateTime'), new Date(viewWindow.endAt).toISOString());
        } else {
          assert.equal(request.url, request.cursor);
        }
        // Move, cancellation and reinstatement arrive one 100 ns tick apart.
        const version = now.toISOString().slice(0, -1) + String(round).padStart(4, '0') + 'Z';
        const event = { ...meeting, ...change, lastModifiedDateTime: version };
        assert.deepEqual(await admin.function('outlookSync:applyGraphPage', undefined, { ...scope, calendarId,
          expectedCheckpointRevision: round - 1, requestCursor: request.cursor, viewWindow,
          graphPage: { value: [event], '@odata.deltaLink': delta + round },
        }), { applied: 1, checkpointRevision: round });
      }
      async function checkViews(hasEvent, conflict) {
        for (const label of [calendarBusy, todayBusy]) await label.waitFor({ state: hasEvent ? 'visible' : 'hidden' });
        for (const warning of [calendarWarning, todayWarning]) await warning.waitFor({ state: conflict ? 'visible' : 'hidden' });
        assert.equal(await today.getByRole('list', { name: 'Tasks needing schedule review' }).count(), 0);
        for (const page of [calendar, today]) assert.ok(!(await page.content()).includes(privateSubject));
        await block.getByText('Locked', { exact: true }).waitFor();
        await scheduledTask.waitFor();
        const range = await schedule();
        assert.deepEqual(range.blocks, saved.blocks);
        assert.equal(range.events.length, hasEvent ? 1 : 0);
        assert.ok(!JSON.stringify(range.events).includes(privateSubject));
        assert.deepEqual(await plan(), { ...originalPlan, needsReplan: conflict });
        assert.deepEqual(await task(), originalTask);
        return range.events[0];
      }

      await checkViews(false, false);
      // Sharing just the end boundary must leave the saved plan clear.
      await applyPage(1, { start: utc(locked.endAt), end: utc(locked.endAt + 30 * minute) });
      const adjacent = await checkViews(true, false);
      await timeline.getByRole('listitem').filter({ hasText: 'Busy' }).getByText(/2:30.*3:00/).waitFor();
      await calendar.getByText(/2:30.*3:00.*Outlook/).waitFor();
      assert.equal(adjacent.startAt, locked.endAt);
      assert.equal(adjacent.availability, 'busy');
      assert.equal(adjacent.title, undefined);
      // Tokyo (UTC+09:00) and Kathmandu (UTC+05:45) describe a single half-hour
      // meeting even though the end's local clock shows an earlier time.
      const overlapStart = locked.endAt - 15 * minute;
      const overlapEnd = locked.endAt + 15 * minute;
      await applyPage(2, {
        start: { dateTime: new Date(overlapStart + 540 * minute).toISOString().slice(0, -1), timeZone: 'Tokyo Standard Time' },
        end: { dateTime: new Date(overlapEnd + 345 * minute).toISOString().slice(0, -1), timeZone: 'Asia/Kathmandu' },
      });
      const overlapping = await checkViews(true, true);
      await timeline.getByRole('listitem').filter({ hasText: 'Busy' }).getByText(/2:15.*2:45/).waitFor();
      await calendar.getByText(/2:15.*2:45.*Outlook/).waitFor();
      assert.equal(overlapping.publicId, adjacent.publicId);
      assert.equal(overlapping.startAt, overlapStart);
      assert.equal(overlapping.endAt, overlapEnd);
      assert.equal(overlapping.timezone, 'Asia/Tokyo');
      await applyPage(3, { isCancelled: true });
      await checkViews(false, false);
      await applyPage(4, { start: utc(locked.startAt), end: utc(locked.endAt) });
      const cached = await checkViews(true, true);
      assert.equal((await agentContext()).outlookMayBeStale, undefined);
      const settings = await openPlanner('settings');
      const integrations = await openConnection(settings, 'outlook');
      // The connection's page sums up its streams on the Sync history row; each stream's own state is one step in.
      const syncHistory = integrations.locator('[data-open="history"]');
      const ready = syncHistory.getByText('All up to date', { exact: true });
      await ready.waitFor();
      const connection = (await owner.query('connections:list', { workspaceId, paginationOpts: { numItems: 5, cursor: null } })).page[0];
      const health = async () => (await owner.query('connections:checkpoints', { workspaceId,
        publicId: connection.publicId, paginationOpts: { numItems: 5, cursor: null } })).page[0];
      const confirmed = await health();
      const nextTask = randomUUID();
      await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command: {
        kind: 'task.create', publicId: nextTask, title: 'Prepare a follow-up estimate', estimateMinutes: 15, status: 'ready',
      } });
      const preview = await owner.mutation('planning:preview', { workspaceId, operationId: randomUUID(), localDate,
        taskPublicIds: [nextTask], expectedDayPlanRevision: originalPlan.revision });
      assert.equal(preview.placements.length, 1);
      const expiredCursor = delta + '4';
      const refreshButton = id => integrations.getByRole('button', { name: 'Refresh calendar ' + id, exact: true });
      await refreshButton(calendarId).click();
      const warning = syncHistory.getByText(/needs attention$/);
      await warning.waitFor();
      const marked = await health();
      assert.equal(marked.state, 'resync_required');
      assert.equal(marked.revision, 5);
      await assert.rejects(owner.mutation('planning:apply', { workspaceId, operationId: randomUUID(),
        publicId: preview.publicId, expectedRevision: preview.revision }), /PLAN_CONTEXT_CHANGED/);
      const staleWarnings = [calendar, today].map(page => page.getByText('Outlook availability may be out of date. Check sync details in Settings.', { exact: true }));
      for (const notice of staleWarnings) await notice.waitFor();
      const outsideWindow = new Date(viewWindow.endAt + 3 * 86_400_000).toISOString().slice(0, 10);
      await calendar.getByRole('button', { name: 'New time block', exact: true }).click();
      await editor.getByLabel('Block title').fill('Review synthetic availability');
      const placementWarning = editor.getByText('Outlook availability may be out of date for this placement.', { exact: true });
      async function reviewSlot(day, start, end) {
        await editor.getByLabel('Start', { exact: true }).fill(day + 'T' + start);
        await editor.getByLabel('End', { exact: true }).fill(day + 'T' + end);
        await editor.getByRole('button', { name: 'Review placement' }).click();
      }
      await reviewSlot(localDate, '14:00', '14:30');
      await placementWarning.waitFor();
      await editor.getByText('Busy event', { exact: true }).waitFor();
      assert.equal(await editor.getByRole('button', { name: 'Save placement' }).count(), 0);
      assert.ok(!(await editor.textContent()).includes(privateSubject));
      await reviewSlot(localDate, '15:00', '15:30');
      await editor.getByText(/^No known conflicts ·/).waitFor();
      assert.ok(await placementWarning.isVisible());
      await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
      assert.equal((await health()).lastSuccessAt, confirmed.lastSuccessAt);
      await syncHistory.click();
      await integrations.getByText('Calendar refresh required', { exact: true }).waitFor();
      assert.equal(await integrations.getByRole('button', { name: 'Reset retry limit' }).count(), 0);
      await integrations.locator('.ks-back').click();
      await syncHistory.waitFor();
      assert.deepEqual(await checkViews(true, true), cached);
      const fresh = { ...meeting, id: 'replacement-meeting', lastModifiedDateTime: now.toISOString(),
        start: utc(locked.endAt), end: utc(locked.endAt + 30 * minute) };
      const next = delta.replace('$deltatoken=', '$skiptoken=') + 'replacement-page';
      const pages = [{ requestCursor: null, graphPage: { value: [fresh], '@odata.nextLink': next } }];
      const replace = () => admin.function('outlookSync:recoverGraphView', undefined, { ...scope, calendarId,
        expectedCheckpointRevision: marked.revision, expiredCursor, viewWindow, pages });
      await assert.rejects(replace());
      assert.deepEqual(await preparePoll(marked.revision), { state: 'resync_required', retryAt: null });
      assert.deepEqual(await checkViews(true, true), cached);
      const uncertain = await agentContext();
      assert.equal(uncertain.outlookMayBeStale, true);
      assert.equal(uncertain.dayPlan.needsReplan, true);
      assert.equal(uncertain.meetings.items[0].publicId, cached.publicId);
      assert.equal((await health()).revision, marked.revision);
      await warning.waitFor();
      await refreshButton(calendarId).click();
      await ready.waitFor();
      await warning.waitFor({ state: 'detached' });
      for (const notice of staleWarnings) await notice.waitFor({ state: 'detached' });
      const recovered = await checkViews(true, false);
      assert.equal(recovered.startAt, locked.endAt);
      assert.notEqual(recovered.publicId, cached.publicId);
      const reconciled = await agentContext();
      assert.equal(reconciled.outlookMayBeStale, undefined);
      assert.equal(reconciled.dayPlan.needsReplan, false);
      assert.equal(reconciled.meetings.items[0].publicId, recovered.publicId);
      const restoredHealth = await health();
      assert.ok(restoredHealth.lastSuccessAt > confirmed.lastSuccessAt);
      const resumed = await preparePoll(restoredHealth.revision);
      assert.equal(resumed.state, 'ready');
      assert.equal(resumed.url, delta + 'replacement-round');
      const requestRefresh = revision => owner.mutation('connections:refreshOutlook', {
        workspaceId, publicId: connection.publicId, expectedRevision: connection.revision, operationId: randomUUID(),
        calendarId, expectedCheckpointRevision: revision,
      });
      await assert.rejects(requestRefresh(marked.revision));
      assert.deepEqual(await checkViews(true, false), recovered);

      const nextDate = new Date(Date.parse(localDate + 'T00:00Z') + 86_400_000).toISOString().slice(0, 10);
      const midnight = date => ({ dateTime: date + 'T00:00:00', timeZone: 'Central Standard Time' });
      const holiday = { ...meeting, id: 'fixture-free-all-day', isAllDay: true, showAs: 'free',
        start: midnight(localDate), end: midnight(nextDate), lastModifiedDateTime: now.toISOString() };
      await admin.function('outlookSync:applyGraphPage', undefined, { ...scope, calendarId, viewWindow,
        expectedCheckpointRevision: restoredHealth.revision, requestCursor: resumed.cursor,
        graphPage: { value: [holiday], '@odata.deltaLink': delta + 'after-all-day' } });
      const calendarHoliday = calendar.locator('.calendar-all-day').filter({
        has: calendar.getByText('All day · Outlook', { exact: true }),
      });
      await calendarHoliday.getByText('Free', { exact: true }).waitFor();
      const todayHoliday = timeline.getByRole('listitem').filter({ has: today.getByText('All day', { exact: true }) });
      await todayHoliday.waitFor();
      assert.ok(await todayHoliday.getByText('Free', { exact: true }).isVisible(), await todayHoliday.innerText());
      for (const page of [calendar, today]) assert.ok(!(await page.content()).includes(privateSubject));
      const allDayRange = await schedule();
      assert.equal(allDayRange.events.length, 2);
      const free = allDayRange.events.find(event => event.allDay);
      assert.equal(free.timezone, 'America/Chicago');
      assert.equal(free.availability, 'free');
      assert.equal(free.title, undefined);
      assert.deepEqual(allDayRange.blocks, saved.blocks);
      assert.deepEqual(await plan(), originalPlan);

      // Dates outside the recovered window lack coverage. The all-day holiday leaves this slot available.
      await calendar.getByRole('button', { name: 'New time block', exact: true }).click();
      await editor.getByLabel('Block title').fill('Review another calendar date');
      await reviewSlot(outsideWindow, '15:00', '15:30');
      await placementWarning.waitFor();
      await editor.getByText(/^No known conflicts ·/).waitFor();
      await reviewSlot(localDate, '15:00', '15:30');
      await editor.getByText(/^Available ·/).waitFor();
      assert.equal(await placementWarning.count(), 0);
      await editor.getByRole('button', { name: 'Cancel', exact: true }).click();

      const streamPosition = selectedId => admin.function('integrationSync:read', undefined, {
        workspaceId, connectionId: scope.connectionId, expectedConnectionRevision: scope.expectedConnectionRevision,
        stream: 'calendar_events', scopeId: selectedId,
      });
      const firstStream = () => streamPosition('first-sync');
      const calendars = () => owner.query('connections:outlookCalendars', { workspaceId, publicId: connection.publicId });
      const statusFor = async selectedId => (await calendars()).find(row => row.calendarId === selectedId);
      const healthFor = async checkpointId => (await owner.query('connections:checkpoints', {
        workspaceId, publicId: connection.publicId, paginationOpts: { numItems: 5, cursor: null },
      })).page.find(row => row.publicId === checkpointId);
      assert.equal((await firstStream()).revision, 0);
      assert.equal((await calendars()).find(row => row.calendarId === 'first-sync').savedWindow, undefined);
      await refreshButton('first-sync').click();
      await calendar.getByText(/1:00.*1:30.*Outlook/).waitFor();
      const more = integrations.getByText('More meetings remain. Refresh to read the next page.', { exact: true });
      await more.waitFor();
      for (const notice of staleWarnings) await notice.waitFor();
      const first = await firstStream();
      assert.equal(first.revision, 1);
      assert.ok(first.cursor.endsWith('?$skiptoken=first-page'));
      assert.deepEqual(first.outlookWindow, { startAt: saved.startAt, endAt: saved.startAt + 7 * 86_400_000 });
      const afterFirst = await schedule();
      const appointment = afterFirst.events.find(event => event.startAt === saved.startAt + 60 * minute);
      assert.ok(appointment);
      assert.equal(appointment.availability, 'free');
      assert.equal(appointment.title, undefined);
      assert.deepEqual(afterFirst.blocks, saved.blocks);
      assert.equal((await agentContext()).outlookMayBeStale, true);
      const firstCalendar = (await calendars()).find(row => row.calendarId === 'first-sync');
      assert.equal(firstCalendar.hasMore, true);
      assert.deepEqual(firstCalendar.savedWindow, first.outlookWindow);
      await refreshButton('first-sync').click();
      await more.waitFor({ state: 'detached' });
      for (const notice of staleWarnings) await notice.waitFor({ state: 'detached' });
      const finalPosition = await firstStream();
      assert.equal(finalPosition.revision, 2);
      assert.ok(finalPosition.cursor.endsWith('?$deltatoken=first-round'));
      assert.deepEqual((await schedule()).events, afterFirst.events);
      assert.deepEqual(await plan(), originalPlan);
      assert.equal((await agentContext()).outlookMayBeStale, undefined);
      await t.test('Settings refreshes an upcoming Outlook week and retains the previous week across an interrupted read', async () => {
        const rollingId = 'rolling-week';
        const historic = { startAt: saved.startAt - 14 * day, endAt: saved.startAt - 7 * day };
        const upcoming = { startAt: saved.startAt, endAt: saved.startAt + 7 * day };
        const historicDate = new Date(Date.parse(localDate + 'T00:00Z') - 14 * day).toISOString().slice(0, 10);
        const archive = () => owner.query('calendar:list', { workspaceId, timezone, localDate: historicDate, view: 'day' });
        const prefix = 'https://graph.microsoft.com/v1.0/me/calendars/' + rollingId + '/calendarView/delta?$deltatoken=';
        const position = () => streamPosition(rollingId);
        const status = () => statusFor(rollingId);
        await admin.function('outlookSync:applyGraphPage', undefined, { ...scope, calendarId: rollingId,
          expectedCheckpointRevision: 0, requestCursor: null, viewWindow: historic,
          graphPage: { value: [{ ...meeting, id: 'historical-event', start: utc(historic.startAt + 60 * minute),
            end: utc(historic.startAt + 90 * minute), lastModifiedDateTime: new Date(historic.startAt).toISOString() },
            { ...meeting, id: 'upcoming-week-event', start: utc(historic.startAt + 120 * minute),
              end: utc(historic.startAt + 150 * minute), lastModifiedDateTime: new Date(historic.startAt).toISOString() }],
            '@odata.deltaLink': prefix + 'historic-week' } });
        const archivedEvents = (await archive()).events;
        assert.equal(archivedEvents.length, 2);
        const previousMeeting = archivedEvents.find(event => event.startAt === historic.startAt + 120 * minute);
        assert.ok(previousMeeting);
        const savedCalendar = await status();
        assert.deepEqual(savedCalendar.savedWindow, historic);
        const lastSuccess = (await healthFor(savedCalendar.checkpointPublicId)).lastSuccessAt;
        assert.equal((await position()).cursor, prefix + 'historic-week');
        // Today falls entirely outside the completed historical range.
        for (const notice of staleWarnings) await notice.waitFor();
        assert.equal((await agentContext()).outlookMayBeStale, true);

        await integrations.getByRole('button', { name: 'Refresh upcoming week ' + rollingId, exact: true }).click();
        for (const notice of staleWarnings) await notice.waitFor();
        const retry = refreshButton(rollingId);
        // The local reader returns page one, then a 429 on page two. The saved
        // position and visible events must survive until both pages succeed.
        const controls = integrations.getByRole('group', { name: 'Outlook calendar ' + rollingId, exact: true });
        await controls.getByText(/^Refresh available after /).waitFor();
        const paused = await status();
        assert.deepEqual(paused.savedWindow, historic);
        assert.deepEqual(paused.nextWindow, upcoming);
        const failed = await healthFor(savedCalendar.checkpointPublicId);
        assert.equal(failed.retryAt - failed.lastErrorAt, 31_000);
        assert.equal(failed.lastSuccessAt, lastSuccess);
        assert.ok(paused.retryAt > Date.now());
        assert.equal(await retry.isDisabled(), true);
        assert.equal((await position()).cursor, prefix + 'historic-week');
        assert.deepEqual((await archive()).events, archivedEvents);
        assert.deepEqual((await schedule()).events, afterFirst.events);
        assert.equal((await agentContext()).outlookMayBeStale, true);

        // Switch only the synthetic reader's second page to success, then let
        // the production retry deadline expire and the owner retry in Settings.
        const config = await fetch(url + '/api/update_environment_variables', { method: 'POST', redirect: 'error',
          signal: AbortSignal.timeout(10_000), headers: { Authorization: 'Convex ' + adminKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ changes: [{ name: 'KLAXON_FIXTURE_FINISH_OUTLOOK_WEEK', value: 'yes' }] }) });
        assert.ok(config.ok);
        await retry.click({ timeout: 45_000 });
        await calendar.getByText(/4:00.*4:30.*Outlook/).waitFor();
        for (const notice of staleWarnings) await notice.waitFor({ state: 'detached' });
        owner.clearAuth();
        const grant = await owner.mutation('auth:refreshSession', { refreshToken: session.tokens.refreshToken });
        assert.equal(grant.kind, 'rotated');
        owner.setAuth(grant.tokens.accessToken);
        assert.deepEqual((await status()).savedWindow, upcoming);
        assert.equal((await status()).nextWindow, undefined);
        const completed = await position();
        assert.equal(completed.cursor, prefix + 'upcoming-week');
        assert.deepEqual(completed.outlookWindow, upcoming);
        const past = await archive();
        assert.deepEqual(past.events, archivedEvents.filter(event => event.publicId !== previousMeeting.publicId));
        assert.equal(past.outlookMayBeStale, true);
        const range = await schedule();
        assert.equal(range.events.length, afterFirst.events.length + 1);
        const newMeeting = range.events.find(event => event.startAt === upcoming.startAt + 240 * minute);
        assert.ok(newMeeting);
        assert.equal(newMeeting.publicId, previousMeeting.publicId);
        assert.equal(newMeeting.endAt, upcoming.startAt + 270 * minute);
        assert.equal(newMeeting.availability, 'busy');
        assert.equal(newMeeting.title, undefined);
        assert.deepEqual(range.events.filter(event => event.publicId !== newMeeting.publicId), afterFirst.events);
        assert.deepEqual(range.blocks, saved.blocks);
        assert.deepEqual(await task(), originalTask);
        assert.deepEqual(await plan(), originalPlan);
        assert.equal((await agentContext()).outlookMayBeStale, undefined);
      });
      await t.test('Keep saved week cancels the target without shortening the provider retry delay', async () => {
        const keepId = 'keep-week';
        const prefix = 'https://graph.microsoft.com/v1.0/me/calendars/' + keepId + '/calendarView/delta?$deltatoken=';
        // All other calendars cover the upcoming week. This source ends at
        // tomorrow's midnight, isolating the two days' different warnings.
        const retained = { startAt: saved.startAt - 6 * day, endAt: saved.endAt };
        assert.equal((await agentContext(nextDate)).outlookMayBeStale, undefined);
        await admin.function('outlookSync:applyGraphPage', undefined, { ...scope, calendarId: keepId,
          expectedCheckpointRevision: 0, requestCursor: null, viewWindow: retained,
          graphPage: { value: [{ ...meeting, id: 'saved-week-meeting', start: utc(saved.startAt + 120 * minute),
            end: utc(saved.startAt + 150 * minute), lastModifiedDateTime: new Date(saved.startAt).toISOString() }],
            '@odata.deltaLink': prefix + 'retained' } });
        await calendar.getByText(/2:00.*2:30.*Outlook/).waitFor();
        const events = (await schedule()).events;
        assert.ok(events.some(event => event.startAt === saved.startAt + 120 * minute && event.title === undefined));
        const initial = await statusFor(keepId);
        const lastSuccess = (await healthFor(initial.checkpointPublicId)).lastSuccessAt;
        assert.equal((await agentContext()).outlookMayBeStale, undefined);
        assert.equal((await agentContext(nextDate)).outlookMayBeStale, true);

        await integrations.getByRole('button', { name: 'Refresh upcoming week ' + keepId, exact: true }).click();
        const controls = integrations.getByRole('group', { name: 'Outlook calendar ' + keepId, exact: true });
        await controls.getByText(/^Refresh available after /).waitFor();
        for (const notice of staleWarnings) await notice.waitFor();
        const pending = await statusFor(keepId);
        assert.deepEqual(pending.nextWindow, viewWindow);
        assert.deepEqual(pending.savedWindow, retained);
        const failed = await healthFor(initial.checkpointPublicId);
        assert.equal(failed.retryAt - failed.lastErrorAt, 120_000);
        assert.equal(failed.lastSuccessAt, lastSuccess);

        const keep = controls.getByRole('button', { name: 'Keep saved week ' + keepId, exact: true });
        await keep.click();
        await integrations.getByText('Saved week retained. The existing retry delay and limit still apply.', { exact: true }).waitFor();
        await keep.waitFor({ state: 'detached' });
        for (const notice of staleWarnings) await notice.waitFor({ state: 'detached' });
        const current = await statusFor(keepId);
        assert.equal(current.nextWindow, undefined);
        assert.equal(current.checkpointRevision, pending.checkpointRevision + 1);
        assert.equal(current.refreshState, 'deferred');
        assert.deepEqual(current.savedWindow, retained);
        assert.equal(current.retryAt, failed.retryAt);
        assert.ok(current.retryAt > Date.now());
        assert.equal(await refreshButton(keepId).isDisabled(), true);
        const position = await streamPosition(keepId);
        assert.equal(position.cursor, prefix + 'retained');
        assert.deepEqual(position.outlookWindow, retained);
        await assert.rejects(admin.function('outlookSync:applyMappedReplacement', undefined, {
          ...scope, calendarId: keepId, expectedCheckpointRevision: pending.checkpointRevision, viewWindow,
          expiredCursor: prefix + 'retained', cursor: prefix + 'obsolete', changes: [],
        }), /REVISION_CONFLICT|OUTLOOK_CHECKPOINT_CONFLICT/);
        assert.deepEqual(await streamPosition(keepId), position);
        assert.deepEqual(await healthFor(initial.checkpointPublicId), { ...failed, revision: current.checkpointRevision });
        assert.equal((await agentContext()).outlookMayBeStale, undefined);
        assert.equal((await agentContext(nextDate)).outlookMayBeStale, true);
        assert.deepEqual((await schedule()).events, events);
        assert.deepEqual((await schedule()).blocks, saved.blocks);
        assert.deepEqual(await plan(), originalPlan);
        assert.deepEqual(await task(), originalTask);
      });
    } finally {
      await browser.close();
      await owner.mutation('agentCredentials:revoke', { workspaceId, publicId: agent.publicId });
    }
  }, Number(process.env.KLAXON_OUTLOOK_FIXTURE_PORT ?? 3364), { outlookRecoveryFixture: true });
});

test('A failed saved-week refresh or pause keeps busy time and warns Calendar and placement until a terminal Outlook page', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-outlook-retry-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'outlook-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const selected = 'cadence-calendar';
    await activateFixtureConnection({ url, adminKey, admin, owner, workspaceId }, { provider: 'outlook',
      accountId: 'fixture-account', scopeIds: [selected], requestedScopes: ['Calendars.ReadBasic'], metadataPolicy: 'busy_only' });
    const [connection] = (await owner.query('connections:list', { workspaceId, paginationOpts: { numItems: 5, cursor: null } })).page;
    const health = async () => (await owner.query('connections:checkpoints', { workspaceId,
      publicId: connection.publicId, paginationOpts: { numItems: 5, cursor: null } })).page[0];
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const settings = await pageFor(browser, site, url);
      await settings.goto(entry + '#/settings');
      await signIn(settings, credentials.username, credentials.password);
      const integrations = await openConnection(settings, 'outlook');
      const refresh = integrations.getByRole('button', { name: 'Refresh calendar ' + selected, exact: true });
      await refresh.click();
      await integrations.getByText(/^Saved window in UTC/).waitFor();
      const [stream] = await owner.query('connections:outlookCalendars', { workspaceId, publicId: connection.publicId });
      const localDate = new Date(stream.savedWindow.startAt).toISOString().slice(0, 10);
      const schedule = () => owner.query('calendar:list', { workspaceId, view: 'day', timezone: 'UTC', localDate });
      const calendar = await pageFor(browser, site, url);
      await calendar.goto(entry + '#/calendar');
      await signIn(calendar, credentials.username, credentials.password);
      await calendar.getByLabel('Calendar date', { exact: true }).fill(localDate);
      const busy = calendar.getByRole('region', { name: 'Day calendar' }).getByText('Busy', { exact: true });
      await busy.waitFor();
      const confirmed = await health();
      const saved = await schedule();
      assert.equal(saved.outlookMayBeStale, undefined);
      assert.equal(saved.events.length, 1);
      assert.equal(saved.events[0].availability, 'busy');
      assert.equal(saved.events[0].title, undefined);
      const warning = calendar.getByText('Outlook availability may be out of date. Check sync details in Settings.', { exact: true });
      async function checkPlacement(stale) {
        await calendar.getByRole('button', { name: 'New time block', exact: true }).click();
        const editor = calendar.getByRole('form', { name: 'New time block' });
        await editor.getByLabel('Block title').fill('Review cached meeting');
        await editor.getByLabel('Start', { exact: true }).fill(localDate + 'T09:00');
        await editor.getByLabel('End', { exact: true }).fill(localDate + 'T09:30');
        await editor.getByRole('button', { name: 'Review placement' }).click();
        await editor.getByText('Busy event', { exact: true }).waitFor();
        assert.equal(await editor.getByText('Outlook availability may be out of date for this placement.', { exact: true }).isVisible(), stale);
        assert.equal(await editor.getByRole('button', { name: 'Save placement' }).count(), 0);
        await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
      }

      await refresh.click();
      // The calendar's own line gives the wait; the stream's "Waiting to retry" is on the Sync history page.
      await integrations.getByText(/^Refresh available after /).waitFor();
      const failed = await health();
      assert.equal(failed.revision, confirmed.revision + 1);
      assert.equal(failed.lastSuccessAt, confirmed.lastSuccessAt);
      assert.equal(failed.retryAt - failed.lastErrorAt, 31_000);
      assert.ok(await refresh.isDisabled());
      await assert.rejects(owner.mutation('connections:refreshOutlook', { workspaceId, publicId: connection.publicId,
        expectedRevision: connection.revision, operationId: randomUUID(), calendarId: selected,
        expectedCheckpointRevision: failed.revision }), /OUTLOOK_REFRESH_UNAVAILABLE/);
      assert.deepEqual(await schedule(), { ...saved, outlookMayBeStale: true });
      await warning.waitFor();
      assert.ok(await busy.isVisible());
      await checkPlacement(true);

      await configureProviderFixture(url, adminKey, { KLAXON_FIXTURE_RESUME_OUTLOOK_DELTA: 'yes' });
      await t.waitFor(async () => assert.ok(await refresh.isEnabled()), { timeout: 45_000 });
      owner.clearAuth();
      const grant = await owner.mutation('auth:refreshSession', { refreshToken: session.tokens.refreshToken });
      assert.equal(grant.kind, 'rotated');
      owner.setAuth(grant.tokens.accessToken);
      assert.equal((await schedule()).outlookMayBeStale, true);
      await refresh.click();
      const more = integrations.getByText('More meetings remain. Refresh to read the next page.', { exact: true });
      await more.waitFor();
      assert.deepEqual(await schedule(), { ...saved, outlookMayBeStale: true });
      assert.ok(await warning.isVisible());
      await checkPlacement(true);

      await refresh.click();
      await more.waitFor({ state: 'detached' });
      await warning.waitFor({ state: 'detached' });
      assert.deepEqual(await schedule(), saved);
      assert.ok(await busy.isVisible());
      await checkPlacement(false);

      await integrations.getByRole('button', { name: 'Pause', exact: true }).click();
      await connectionState(integrations, 'Paused').waitFor();
      assert.deepEqual(await schedule(), { ...saved, outlookMayBeStale: true,
        events: [{ ...saved.events[0], connectionState: 'paused' }] });
      await warning.waitFor();
      assert.ok(await busy.isVisible());
      await checkPlacement(true);

      await integrations.getByRole('button', { name: 'Resume', exact: true }).click();
      await connectionState(integrations, 'Connected').waitFor();
      assert.deepEqual(await schedule(), { ...saved, outlookMayBeStale: true });
      assert.ok(await warning.isVisible());
      assert.ok(await busy.isVisible());
      await checkPlacement(true);

      await refresh.click();
      await warning.waitFor({ state: 'detached' });
      assert.deepEqual(await schedule(), saved);
      assert.ok(await busy.isVisible());
      await checkPlacement(false);
    } finally {
      await browser.close();
    }
  }, Number(process.env.KLAXON_OUTLOOK_FIXTURE_PORT ?? 3364), { outlookRecoveryFixture: true });
});
