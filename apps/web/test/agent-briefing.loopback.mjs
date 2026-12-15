import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn, openRoute } from './planner-fixture.mjs';

const { Client, StreamableHTTPClientTransport } = createRequire(new URL('../../backend/package.json', import.meta.url))('@modelcontextprotocol/client');

test('Settings approves a carried task and its placement, briefing, and focus in an already-open Today', { timeout: 180_000 }, async t => {
  const output = await mkdtemp(join(root, '.verification-agent-briefing-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'briefing-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId, publicId: workspacePublicId } = await owner.mutation('workspaces:ensurePersonal', {});
    // Choose a zone where it is morning so noon is always available on the real current day.
    const now = new Date();
    const offset = ((8 - now.getUTCHours() + 36) % 24) - 12;
    const timezone = offset === 0 ? 'UTC' : 'Etc/GMT' + (offset > 0 ? '-' : '+') + Math.abs(offset);
    const morning = new Date(now.getTime() + offset * 3_600_000);
    const localDate = morning.toISOString().slice(0, 10);
    const fromDate = new Date(morning.getTime() - 86_400_000).toISOString().slice(0, 10);
    const weekday = (morning.getUTCDay() + 6) % 7;
    await owner.mutation('planning:updatePreferences', { workspaceId, operationId: randomUUID(), expectedRevision: 0,
      preferences: { timezone, workHours: [{ weekday, startMinute: 720, endMinute: 840 }], breaks: [],
        bufferMinutes: 0, discretionaryMinutes: 0, lockManuallyMovedBlocks: true } });
    const keep = { publicId: randomUUID(), title: 'Inspect the pressure valve', briefing: 'Inspect the valve before lunch.' };
    const drop = { publicId: randomUUID(), title: 'Replace the gasket', briefing: 'Start by replacing the gasket.' };
    for (const task of [keep, drop]) {
      await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(),
        command: { kind: 'task.create', publicId: task.publicId, title: task.title, status: 'ready', estimateMinutes: 25,
          plannedDate: fromDate } });
    }
    const bearer = 'klx_' + randomBytes(32).toString('hex');
    const grant = await owner.mutation('agentCredentials:issue', { workspaceId, label: 'Synthetic briefing agent',
      scopes: ['planning:preview'], expiresAt: Date.now() + 3_600_000, tokenHash: createHash('sha256').update(bearer).digest('hex') });
    const readerBearer = 'klx_' + randomBytes(32).toString('hex');
    const reader = await owner.mutation('agentCredentials:issue', { workspaceId, label: 'Synthetic plan reader',
      scopes: ['planning:read'], expiresAt: Date.now() + 3_600_000, tokenHash: createHash('sha256').update(readerBearer).digest('hex') });
    async function agentContext() {
      const result = await fetch(new URL('/api/v1/planning/context', siteUrl), { method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + readerBearer },
        body: JSON.stringify({ workspacePublicId, date: localDate, timezone }), signal: AbortSignal.timeout(10_000) });
      assert.equal(result.status, 200);
      return result.json();
    }
    const agentDay = async () => (await agentContext()).dayPlan;
    const agent = new Client({ name: 'briefing-fixture', version: '1.0' }, { versionNegotiation: { mode: 'legacy' } });
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      await agent.connect(new StreamableHTTPClientTransport(new URL('/mcp', siteUrl), { authProvider: { token: async () => bearer } }));
      const candidates = (await agentContext()).tasks;
      assert.equal(candidates.partial, false);
      const byTitle = new Map(candidates.items.map(task => [task.title, task]));
      for (const expected of [keep, drop]) {
        const row = byTitle.get(expected.title);
        assert.ok(row, 'the planning reader must discover the earlier task without a known ID');
        assert.equal(row.publicId, expected.publicId);
        assert.equal(row.plannedDate, fromDate);
        assert.equal(row.revision, 1);
      }
      const requestPreview = task => {
        const found = byTitle.get(task.title);
        return agent.callTool({
          name: 'preview_plan',
          arguments: {
            localDate, briefing: task.briefing, taskPublicIds: [found.publicId], expectedDayPlanRevision: null,
            carryForwards: [{ taskPublicId: found.publicId, expectedRevision: found.revision,
              fromDate: found.plannedDate, toDate: localDate, expectedSourceDayPlanRevision: null, expectedTargetDayPlanRevision: null }],
            operationId: randomUUID(), reason: 'Review the maintenance schedule',
          },
        });
      };
      const propose = async task => {
        const result = await requestPreview(task);
        assert.ok(!result.isError, result.structuredContent?.error?.code);
        assert.deepEqual(result.structuredContent.focusTaskPublicIds, [task.publicId]);
        return result.structuredContent;
      };
      const todayPage = await pageFor(browser, site, url);
      await todayPage.goto(entry + '#/today');
      await signIn(todayPage, credentials.username, credentials.password);
      const today = todayPage.getByRole('region', { name: 'Today', exact: true });
      const earlier = today.getByRole('heading', { name: 'Planned earlier', exact: true }).locator('xpath=following-sibling::ul[1]');
      for (const task of [keep, drop]) {
        const row = earlier.getByRole('listitem').filter({ has: todayPage.getByRole('button', { name: task.title, exact: true }) });
        await row.locator('time[datetime="' + fromDate + '"]').waitFor();
      }
      const focus = today.getByRole('heading', { name: 'Focus', exact: true });
      const settings = await pageFor(browser, site, url);
      await settings.goto(entry + '#/settings');
      await signIn(settings, credentials.username, credentials.password);
      await settings.locator('[data-row="agents"]').click();
      const review = settings.getByRole('region', { name: 'Waiting for you' });
      await review.getByText('No pending proposals.', { exact: true }).waitFor();
      const rejectedProposal = await propose(drop);
      const excludedTask = () => owner.query('tasks:get', { workspaceId, publicId: drop.publicId });
      const originalExcludedTask = await excludedTask();
      const policy = settings.getByRole('region', { name: 'What Dot may do on its own' });
      await policy.getByRole('button', { name: 'Edit planning policy' }).click();
      await policy.getByLabel('Plan application').selectOption('review');
      await policy.getByLabel('Exclude individual tasks').fill(drop.title);
      await policy.getByRole('button', { name: 'Exclude ' + drop.title, exact: true }).click();
      await policy.getByRole('button', { name: 'Save planning policy' }).click();
      await policy.getByText('Require owner approval', { exact: true }).waitFor();
      const savedPolicy = await owner.query('autonomy:get', { workspaceId });
      assert.equal(savedPolicy.revision, 2);
      assert.deepEqual(savedPolicy.policy.excludedTaskPublicIds, [drop.publicId]);
      const denied = await requestPreview(drop);
      assert.equal(denied.isError, true);
      assert.equal(denied.structuredContent.error.code, 'AUTONOMY_OUT_OF_SCOPE');
      const acceptedProposal = await propose(keep);
      const proposalFor = task => review.getByRole('article').filter({ hasText: task.briefing });
      // Each waiting plan is one row; its review opens under the row, one plan at a time.
      const plans = review.getByRole('listitem').filter({ has: settings.getByRole('button', { name: /^(Review|Close)$/ }) });
      const openProposal = async (task, waiting) => {
        await plans.nth(waiting - 1).waitFor();
        for (let index = 0; index < waiting && !await proposalFor(task).count(); index++) {
          const open = plans.nth(index).getByRole('button', { name: 'Review', exact: true });
          if (await open.count()) await open.click();
        }
        return proposalFor(task);
      };
      const rejected = await openProposal(drop, 2);
      const accepted = proposalFor(keep);
      await rejected.getByText('Add ' + drop.title + ' to day focus.', { exact: true }).waitFor();
      await rejected.getByRole('button', { name: 'Approve', exact: true }).click();
      await rejected.getByRole('button', { name: 'Confirm approval', exact: true }).click();
      await rejected.getByText('This revision can no longer be applied.', { exact: true }).waitFor();
      assert.ok(await rejected.getByRole('button', { name: 'Approve', exact: true }).isDisabled());
      assert.equal(await owner.query('planning:getDayPlan', { workspaceId, localDate }), null);
      await rejected.getByRole('button', { name: 'Reject', exact: true }).click();
      await rejected.getByRole('button', { name: 'Confirm rejection', exact: true }).click();
      await review.getByText('Proposal rejected.', { exact: true }).waitFor();
      await openProposal(keep, 1);
      await accepted.getByText('Add ' + keep.title + ' to day focus.', { exact: true }).waitFor();
      await accepted.getByText(keep.title + ' · ' + fromDate + ' → ' + localDate, { exact: true }).waitFor();
      await accepted.getByRole('button', { name: 'Approve', exact: true }).click();
      const confirm = accepted.getByRole('button', { name: 'Confirm approval', exact: true });
      await confirm.waitFor();
      const stored = () => owner.query('planning:getDayPlan', { workspaceId, localDate });
      assert.equal(await stored(), null);
      assert.equal((await owner.query('tasks:get', { workspaceId, publicId: keep.publicId })).plannedDate, fromDate);
      assert.equal(await focus.count(), 0);
      for (const task of [keep, drop]) assert.equal(await today.getByText(task.briefing, { exact: true }).count(), 0);

      await confirm.click();
      await review.getByText('Proposal approved.', { exact: true }).waitFor();
      await today.getByText(keep.briefing, { exact: true }).waitFor();
      assert.equal(await today.getByText(drop.briefing, { exact: true }).count(), 0);
      const focusList = focus.locator('xpath=following-sibling::ul[1]');
      assert.deepEqual(await focusList.getByRole('button').allTextContents(), [keep.title]);
      assert.deepEqual(await earlier.getByRole('button').allTextContents(), [drop.title]);
      const plan = await stored();
      const keptTask = await owner.query('tasks:get', { workspaceId, publicId: keep.publicId });
      assert.equal(keptTask.plannedDate, localDate);
      assert.equal(keptTask.revision, 2);
      assert.equal((await agentDay()).needsReplan, false);
      assert.equal(await today.getByText('Your schedule needs review.', { exact: true }).count(), 0);
      assert.deepEqual(plan.focusTaskIds, [keptTask._id]);
      assert.equal(plan.briefing, keep.briefing);
      const calendar = async () => (await owner.query('calendar:list', { workspaceId, view: 'day', localDate })).blocks;
      const blocks = await calendar();
      assert.deepEqual(blocks.map(block => block.taskPublicId), [keep.publicId]);
      const history = async () => {
        const result = await admin.query('_system/cli/tableData', { table: 'activityEvents', order: 'asc',
          paginationOpts: { numItems: 32, cursor: null } });
        assert.ok(result.isDone);
        return result.page;
      };
      const events = await history();
      const previews = events.filter(row => row.action === 'planning.preview');
      assert.deepEqual(previews.map(row => row.targetPublicId).sort(), [acceptedProposal.publicId, rejectedProposal.publicId].sort());
      assert.ok(previews.every(row => row.origin === 'mcp' && row.actor.kind === 'agent'));
      assert.deepEqual(events.filter(row => row.action === 'planning.reject').map(row => row.targetPublicId), [rejectedProposal.publicId]);
      const approvals = events.filter(row => row.action === 'planning.approve');
      assert.equal(approvals.length, 1);
      assert.equal(approvals[0].actor.kind, 'user');
      assert.equal(approvals[0].targetPublicId, acceptedProposal.publicId);
      const replay = await owner.mutation('agentPlans:approve', { workspaceId, publicId: acceptedProposal.publicId,
        expectedRevision: acceptedProposal.revision, operationId: approvals[0].operationId });
      assert.equal(replay.publicId, acceptedProposal.publicId);
      assert.deepEqual(await history(), events);
      assert.deepEqual(await stored(), plan);
      assert.deepEqual(await calendar(), blocks);
      assert.deepEqual(await focusList.getByRole('button').allTextContents(), [keep.title]);

      await focusList.getByRole('button', { name: keep.title }).click();
      const details = todayPage.getByRole('region', { name: 'Task details' });
      await details.getByLabel('Priority').selectOption('urgent');
      await details.getByText('Saved', { exact: true }).waitFor();
      await details.getByRole('button', { name: 'Close task' }).click();
      const flagged = today.getByRole('list', { name: 'Tasks needing schedule review' });
      await flagged.getByRole('button', { name: keep.title }).click();
      assert.equal(await details.getByLabel('Title', { exact: true }).inputValue(), keep.title);
      await details.getByRole('button', { name: 'Close task' }).click();
      const marked = await agentDay();
      assert.equal(marked.needsReplan, true);
      assert.deepEqual(marked.reviewTasks, { items: [{ publicId: keep.publicId, title: keep.title }], partial: false });

      await openRoute(settings, 'Today');
      const reviewLink = settings.getByRole('link', { name: 'Review schedule in Calendar' });
      await reviewLink.press('Enter');
      await settings.waitForURL(entry + '#/calendar');
      await settings.getByText('This day plan needs review.', { exact: true }).waitFor();
      assert.deepEqual(await calendar(), blocks);
      await settings.getByRole('checkbox', { name: 'Include ' + keep.title + ' in plan' }).check();
      await settings.getByRole('button', { name: 'Preview day plan' }).click();
      const dayReview = settings.getByRole('region', { name: 'Review day plan' });
      await dayReview.getByRole('list', { name: 'Tasks keeping their scheduled time' }).getByText(keep.title, { exact: true }).waitFor();
      assert.deepEqual(await calendar(), blocks);
      assert.deepEqual((await agentDay()).reviewTasks, marked.reviewTasks);
      await dayReview.getByRole('button', { name: 'Apply plan' }).click();
      await settings.getByText('Day plan applied.', { exact: true }).waitFor();
      await flagged.waitFor({ state: 'detached' });
      assert.equal(await today.getByText('Your schedule needs review.', { exact: true }).count(), 0);
      assert.equal(await today.getByRole('link', { name: 'Review schedule in Calendar' }).count(), 0);
      assert.equal((await agentDay()).needsReplan, false);
      assert.deepEqual(await calendar(), blocks);
      const finalTask = await owner.query('tasks:get', { workspaceId, publicId: keep.publicId });
      assert.deepEqual(await excludedTask(), originalExcludedTask);
      assert.equal(finalTask.revision, keptTask.revision + 1);
      assert.equal(finalTask.priority, 'urgent');

      // Age the existing excluded task out of the first page without changing it.
      const olderDate = new Date(morning.getTime() - 2 * 86_400_000).toISOString().slice(0, 10);
      const olderTasks = [];
      for (let i = 0; i < 8; i++) {
        const task = { publicId: randomUUID(), title: 'Earlier inspection ' + (i + 1) };
        olderTasks.push(task);
        await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(),
          command: { kind: 'task.create', ...task, status: 'waiting', plannedDate: olderDate } });
      }
      const pages = today.getByRole('navigation', { name: 'Earlier planned task pages' });
      const nextPage = pages.getByRole('button', { name: 'Next page' });
      await nextPage.waitFor();
      assert.deepEqual((await earlier.getByRole('button').allTextContents()).sort(), olderTasks.map(task => task.title).sort());
      await nextPage.click();
      await earlier.getByRole('button', { name: drop.title }).waitFor();
      assert.deepEqual(await earlier.getByRole('button').allTextContents(), [drop.title]);
      await pages.getByRole('button', { name: 'Previous page' }).click();
      await earlier.getByRole('button', { name: olderTasks[0].title }).waitFor();

      async function earlierPage(cursor) {
        const response = await fetch(new URL('/api/v1/planning/earlier-tasks', siteUrl), { method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + readerBearer },
          body: JSON.stringify({ workspacePublicId, beforeDate: localDate, limit: 8, cursor }),
          redirect: 'error', signal: AbortSignal.timeout(10_000) });
        assert.equal(response.status, 200);
        return response.json();
      }
      const firstPage = await earlierPage();
      assert.deepEqual(firstPage.items.map(task => task.publicId).sort(), olderTasks.map(task => task.publicId).sort());
      assert.equal(typeof firstPage.nextCursor, 'string');
      const finalPage = await earlierPage(firstPage.nextCursor);
      assert.deepEqual(finalPage.items.map(({ publicId, plannedDate, revision }) => ({ publicId, plannedDate, revision })),
        [{ publicId: drop.publicId, plannedDate: fromDate, revision: originalExcludedTask.revision }]);
      assert.equal(finalPage.nextCursor, null);
      assert.deepEqual(await excludedTask(), originalExcludedTask);
    } finally {
      await browser.close();
      await agent.close();
      await owner.mutation('agentCredentials:revoke', { workspaceId, publicId: grant.publicId });
      await owner.mutation('agentCredentials:revoke', { workspaceId, publicId: reader.publicId });
    }
  }, 3466);
});
