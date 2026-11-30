import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { activateFixtureConnection, assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';

test('a selected GitHub repository refreshes linked pull requests while the planner is closed', { timeout: 180_000 }, async t => {
  const output = await mkdtemp(join(root, '.verification-github-cadence-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'cadence-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const repository = 'fixture-org/planner';
    const manual = 'fixture-org/manual';
    const scope = await activateFixtureConnection({ url, adminKey, admin, owner, workspaceId }, {
      provider: 'github', accountId: 'fixture-cadence-installation', requestedScopes: ['pull_requests:read'], scopeIds: [repository, manual],
    });
    const paginationOpts = { numItems: 5, cursor: null };
    const connection = (await owner.query('connections:list', { workspaceId, paginationOpts })).page[0];
    const repositories = () => owner.query('connections:githubRepositories', { workspaceId, publicId: connection.publicId });
    const control = repo => ({ name: 'Automatic refresh for GitHub repository ' + repo, exact: true });
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const settings = await pageFor(browser, site, url);
      await settings.goto(entry + '#/settings');
      await signIn(settings, credentials.username, credentials.password);
      await settings.getByRole('button', { name: 'Sync details' }).click();
      const select = settings.getByRole('combobox', control(repository));
      assert.equal(await select.inputValue({ timeout: 5000 }), '0');
      assert.equal(await settings.getByRole('combobox', control(manual)).inputValue(), '0');
      const before = await repositories();
      const enabledAt = Date.now();
      await select.selectOption('1');
      await settings.getByText(/Next automatic refresh/).waitFor();
      const enabled = (await repositories()).find(row => row.repository === repository);
      assert.equal(enabled.cadence.intervalHours, 1);
      assert.ok(enabled.cadence.nextAt >= enabledAt + 3_600_000 && enabled.cadence.nextAt <= Date.now() + 3_600_000);
      await settings.context().close();
      assert.equal(browser.contexts().length, 0);

      // Both links are created after enrollment so only the later scheduled wake can observe the PR.
      const publicId = randomUUID();
      await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command: {
        kind: 'task.create', publicId, title: 'Confirm the release after review', status: 'waiting', waitingReason: 'Review',
      } });
      const task = () => owner.query('tasks:get', { workspaceId, publicId });
      const original = await task();
      for (const repo of [repository, manual]) {
        await owner.mutation('links:apply', { workspaceId, taskId: original._id, operationId: randomUUID(), command: {
          kind: 'link.add', publicId: randomUUID(), label: repo, url: 'https://github.com/' + repo + '/pull/71',
        } });
      }
      const links = async () => (await owner.query('links:list', { workspaceId, taskId: original._id, paginationOpts })).page;
      const initial = await links();
      assert.ok(initial.length === 2 && initial.every(link => !link.pullRequest));
      const dueAt = await admin.function('githubWakeFixture:bringForward', undefined, {
        connectionId: scope.connectionId, expectedNextAt: enabled.cadence.nextAt,
      });
      let after = await links();
      while (!after.find(link => link.label === repository)?.pullRequest && Date.now() < dueAt + 20_000) {
        await delay(200);
        after = await links();
      }
      const selected = after.find(link => link.label === repository);
      assert.equal(selected.pullRequest?.state, 'merged');
      assert.equal(selected.githubRefresh.lastResult, 'confirmed');
      assert.deepEqual(after.find(link => link.label === manual), initial.find(link => link.label === manual));
      const final = await repositories();
      assert.ok(final.find(row => row.repository === repository).cadence.nextAt >= dueAt + 3_600_000);
      assert.deepEqual(final.find(row => row.repository === manual), before.find(row => row.repository === manual));
      assert.deepEqual(await task(), original);

      const detail = await pageFor(browser, site, url);
      await detail.goto(entry + '#/tasks/' + publicId);
      await signIn(detail, credentials.username, credentials.password);
      const link = detail.getByRole('listitem').filter({ has: detail.getByRole('link', { name: repository, exact: true }) });
      await link.getByText('Review the task after merge.', { exact: true }).waitFor();
      assert.equal(await detail.getByRole('combobox', { name: 'Status', exact: true }).inputValue(), 'waiting');
    } finally {
      await browser.close();
    }
  }, 3594, { githubRefreshFixture: true });
});

test('an owner refreshes a stored pull request and sees the provider retry time across links', { timeout: 180_000 }, async t => {
  const output = await mkdtemp(join(root, '.verification-github-refresh-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'github-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const repository = 'fixture-org/planner';
    const scope = await activateFixtureConnection({ url, adminKey, admin, owner, workspaceId }, {
      provider: 'github', accountId: 'fixture-installation', requestedScopes: ['pull_requests:read'], scopeIds: [repository],
    });
    const publicId = randomUUID();
    await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command: {
      kind: 'task.create', publicId, title: 'Ship the reviewed patch', status: 'waiting', waitingReason: 'Peer review',
    } });
    const task = () => owner.query('tasks:get', { workspaceId, publicId });
    const originalTask = await task();
    const taskId = originalTask._id;
    const chosen = { publicId: randomUUID(), label: 'Review patch', url: 'https://github.com/' + repository + '/pull/71/files#diff-fixture' };
    const sibling = { publicId: randomUUID(), label: 'Other patch', url: 'https://github.com/' + repository + '/pull/72' };
    const excluded = { publicId: randomUUID(), label: 'Unselected repository', url: 'https://github.com/fixture-org/unselected/pull/71' };
    for (const ref of [chosen, sibling, excluded]) {
      await owner.mutation('links:apply', { workspaceId, taskId, operationId: randomUUID(), command: { kind: 'link.add', ...ref } });
    }
    // The owner sees cached details before requesting a newer observation.
    await admin.function('githubSync:applyPage', undefined, { ...scope, repository, expectedCheckpointRevision: 0, cursor: 'background-1',
      records: [{ number: 71, state: 'open', review: 'required', sourceUpdatedAt: Date.UTC(2025, 0, 5) },
        { number: 72, state: 'open', review: 'changes_requested', sourceUpdatedAt: Date.UTC(2025, 0, 6) }] });
    const checkpoint = () => admin.function('integrationSync:read', undefined, { workspaceId, connectionId: scope.connectionId,
      expectedConnectionRevision: scope.expectedConnectionRevision, stream: 'pull_requests', scopeId: repository });
    const backgroundCheckpoint = await checkpoint();
    const links = async () => (await owner.query('links:list', { workspaceId, taskId, paginationOpts: { numItems: 10, cursor: null } })).page;
    const before = await links();
    const approved = (await owner.query('connections:list', { workspaceId, paginationOpts: { numItems: 3, cursor: null } })).page;
    assert.equal(approved.length, 1);
    assert.deepEqual(approved[0].grantedScopes, ['pull_requests:read']);
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const page = await pageFor(browser, site, url);
      await page.goto(entry + '#/tasks/' + publicId);
      await signIn(page, credentials.username, credentials.password);
      const region = page.getByRole('region', { name: 'External links' });
      const rowFor = ref => region.getByRole('listitem').filter({ has: page.getByRole('link', { name: ref.label, exact: true }) });
      const row = rowFor(chosen);
      const otherRow = rowFor(sibling);
      const otherRefresh = otherRow.getByRole('button', { name: 'Refresh pull request for ' + sibling.label, exact: true });
      const refreshed = row.getByRole('button', { name: 'Refresh pull request for ' + chosen.label, exact: true });
      await row.getByText('Arrange a pull request review.', { exact: true }).waitFor();
      assert.equal(before.find(link => link.publicId === chosen.publicId).githubRefresh.connectionPublicId, approved[0].publicId);
      assert.equal(await rowFor(excluded).getByRole('button', { name: /Refresh pull request/ }).count(), 0);
      await refreshed.click();
      await row.getByText('Review the task after merge.', { exact: true }).waitFor();
      assert.deepEqual(await row.locator('dd:not(:has(time))').allTextContents(), ['Merged', 'Approved', 'Review the task after merge.']);
      assert.equal(await row.getByRole('link', { name: chosen.label }).getAttribute('href'), chosen.url);
      await row.locator('time[datetime="2026-01-08T17:30:00.000Z"]').waitFor();
      assert.equal(await page.getByRole('combobox', { name: 'Status', exact: true }).inputValue(), 'waiting');
      const after = await links();
      for (const untouched of [sibling, excluded]) {
        assert.deepEqual(after.find(link => link.publicId === untouched.publicId), before.find(link => link.publicId === untouched.publicId));
      }
      const observed = after.find(link => link.publicId === chosen.publicId);
      assert.equal(observed.pullRequest.checks, undefined);
      assert.equal(observed.githubRefresh.lastResult, 'confirmed');
      const firstConfirmation = new Date(observed.githubRefresh.lastResultAt).toISOString();
      await row.locator('time[datetime="' + firstConfirmation + '"]').waitFor();

      await otherRefresh.click();
      await otherRow.getByText('GitHub rate limited this refresh.', { exact: true }).waitFor();
      await otherRow.getByText('Showing the last known pull request details.', { exact: true }).waitFor();
      await otherRow.getByText('Address the requested changes.', { exact: true }).waitFor();
      const throttled = await links();
      const first = throttled.find(link => link.publicId === chosen.publicId);
      const second = throttled.find(link => link.publicId === sibling.publicId);
      assert.deepEqual(first.pullRequest, observed.pullRequest);
      assert.deepEqual(second.pullRequest, before.find(link => link.publicId === sibling.publicId).pullRequest);
      assert.equal(first.githubRefresh.lastResult, 'confirmed');
      assert.equal(first.githubRefresh.lastResultAt, observed.githubRefresh.lastResultAt);
      assert.equal(second.githubRefresh.lastResult, 'rate_limited');
      assert.equal(first.githubRefresh.state, 'cooldown');
      assert.equal(second.githubRefresh.state, 'cooldown');
      const retryAt = second.githubRefresh.retryAt;
      assert.ok(retryAt >= second.githubRefresh.lastResultAt + 120_000);
      assert.equal(first.githubRefresh.retryAt, retryAt);
      const retryIso = new Date(retryAt).toISOString();
      for (const target of [row, otherRow]) await target.locator('time[datetime="' + retryIso + '"]').waitFor();
      assert.ok(await refreshed.isDisabled());
      assert.ok(await otherRefresh.isDisabled());
      await otherRow.locator('time[datetime="' + new Date(second.githubRefresh.lastResultAt).toISOString() + '"]').waitFor();
      assert.deepEqual(throttled.find(link => link.publicId === excluded.publicId), before.find(link => link.publicId === excluded.publicId));
      assert.deepEqual(await checkpoint(), backgroundCheckpoint);
      assert.deepEqual(await task(), originalTask);

      const settings = await pageFor(browser, site, url);
      await settings.goto(entry + '#/settings');
      await signIn(settings, credentials.username, credentials.password);
      const integrations = settings.getByRole('region', { name: 'Integrations' });
      await integrations.getByRole('button', { name: 'Disconnect', exact: true }).click();
      await integrations.getByRole('button', { name: 'Confirm disconnect', exact: true }).click();
      await integrations.getByText('Disconnected', { exact: true }).waitFor();
      await refreshed.waitFor({ state: 'detached' });
      await row.getByText('Merged', { exact: true }).waitFor({ state: 'detached' });
      assert.equal(await row.getByRole('link', { name: chosen.label }).getAttribute('href'), chosen.url);
      await assert.rejects(owner.mutation('githubRefresh:request', { workspaceId, taskId, linkPublicId: chosen.publicId,
        expectedRevision: observed.revision, connectionPublicId: observed.githubRefresh.connectionPublicId,
        expectedConnectionRevision: observed.githubRefresh.connectionRevision, operationId: randomUUID() }), /INTEGRATION_UNAVAILABLE/);
      assert.equal((await links()).length, 3);
      assert.deepEqual(await task(), originalTask);
    } finally {
      await browser.close();
    }
  }, 3454, { githubRefreshFixture: true });
});

test('a late background page reconciles two Task Details after one owner refresh', { timeout: 180_000 }, async t => {
  const output = await mkdtemp(join(root, '.verification-github-order-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const credentials = { username: 'order-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    assert.equal(session.status, 'complete');
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const repository = 'fixture-org/planner';
    const scope = await activateFixtureConnection({ url, adminKey, admin, owner, workspaceId }, {
      provider: 'github', accountId: 'order-installation', requestedScopes: ['pull_requests:read'], scopeIds: [repository],
    });
    const readTask = publicId => owner.query('tasks:get', { workspaceId, publicId });
    const addLinkedTask = async (title, followUpDate) => {
      const publicId = randomUUID();
      await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command: {
        kind: 'task.create', publicId, title, status: 'waiting', waitingReason: 'PR review', followUpDate,
      } });
      const task = await readTask(publicId);
      await owner.mutation('links:apply', { workspaceId, taskId: task._id, operationId: randomUUID(), command: {
        kind: 'link.add', publicId: randomUUID(), label: 'Release PR', url: 'https://github.com/' + repository + '/pull/71',
      } });
      return task;
    };
    // Create the sibling first so the older equal-version disagreement is visited first.
    const sibling = await addLinkedTask('Coordinate release notes', '2026-12-03');
    const selected = await addLinkedTask('Review release approval', '2026-12-08');
    const readLink = async task => {
      const links = await owner.query('links:list', { workspaceId, taskId: task._id, paginationOpts: { numItems: 2, cursor: null } });
      assert.equal(links.page.length, 1);
      return links.page[0];
    };
    const backgroundPage = (expectedCheckpointRevision, cursor, record) =>
      admin.function('githubSync:applyPage', undefined, { ...scope, repository, expectedCheckpointRevision, cursor,
        records: [{ number: 71, ...record }] });
    const checkpoint = () => admin.function('integrationSync:read', undefined, { workspaceId, connectionId: scope.connectionId,
      expectedConnectionRevision: scope.expectedConnectionRevision, stream: 'pull_requests', scopeId: repository });
    const old = { state: 'open', review: 'required', sourceUpdatedAt: Date.UTC(2025, 0, 5) };
    await backgroundPage(0, 'initial', old);
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const openDetail = async task => {
        const page = await pageFor(browser, site, url);
        await page.goto(entry + '#/tasks/' + task.publicId);
        await signIn(page, credentials.username, credentials.password);
        const row = page.getByRole('region', { name: 'External links' }).getByRole('listitem');
        await row.getByText('Arrange a pull request review.', { exact: true }).waitFor();
        return { page, row, task };
      };
      const selectedDetail = await openDetail(selected);
      const siblingDetail = await openDetail(sibling);
      await selectedDetail.row.getByRole('button', { name: 'Refresh pull request for Release PR', exact: true }).click();
      await selectedDetail.row.getByText('Approved', { exact: true }).waitFor();
      const confirmed = await readLink(selected);
      assert.equal(confirmed.githubRefresh.lastResult, 'confirmed');
      assert.equal((await readLink(sibling)).pullRequest.review, 'required');

      const result = await backgroundPage(1, 'late', { ...old, review: 'changes_requested' });
      assert.deepEqual(result, { revision: 2, updatedLinks: 1 });
      const afterLate = await checkpoint();
      assert.equal(afterLate.cursor, 'late');
      assert.equal(afterLate.revision, 2);
      const newestAt = '2026-01-08T17:30:00.000Z';
      for (const { page, row, task } of [selectedDetail, siblingDetail]) {
        await row.getByText('Review the task after merge.', { exact: true }).waitFor();
        await row.getByText('Merged', { exact: true }).waitFor();
        await row.getByText('Approved', { exact: true }).waitFor();
        await row.locator('time[datetime="' + newestAt + '"]').waitFor();
        assert.equal(await page.getByRole('combobox', { name: 'Status', exact: true }).inputValue(), 'waiting');
        assert.equal(await page.getByLabel('Follow-up date', { exact: true }).inputValue(), task.followUpDate);
      }

      await assert.rejects(backgroundPage(2, 'competing', {
        state: 'merged', review: 'changes_requested', sourceUpdatedAt: Date.parse(newestAt),
      }), /GITHUB_VERSION_CONFLICT/);
      assert.deepEqual(await checkpoint(), afterLate);
      const selectedAfter = await readLink(selected);
      const siblingAfter = await readLink(sibling);
      assert.deepEqual(selectedAfter.pullRequest, confirmed.pullRequest);
      assert.deepEqual(siblingAfter.pullRequest, confirmed.pullRequest);
      assert.equal(selectedAfter.githubRefresh.lastResult, 'confirmed');
      assert.equal(selectedAfter.githubRefresh.lastResultAt, confirmed.githubRefresh.lastResultAt);
      assert.equal(selectedAfter.revision, confirmed.revision);
      for (const task of [selected, sibling]) assert.deepEqual(await readTask(task.publicId), task);
    } finally {
      await browser.close();
    }
  }, 3576, { githubRefreshFixture: true });
});

test('Task Detail refreshes same-head checks at an unchanged PR timestamp and retains them on a head mismatch', { timeout: 180_000 }, async t => {
  const output = await mkdtemp(join(root, '.verification-github-checks-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'checks-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const repository = 'fixture-org/planner';
    const scope = await activateFixtureConnection({ url, adminKey, admin, owner, workspaceId }, {
      provider: 'github', accountId: 'ci-installation', requestedScopes: ['pull_requests:read', 'checks:read'], scopeIds: [repository],
    });
    const publicId = randomUUID();
    await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command: {
      kind: 'task.create', publicId, title: 'Review release readiness', status: 'waiting', waitingReason: 'Build verification',
    } });
    const task = () => owner.query('tasks:get', { workspaceId, publicId });
    const initialTask = await task();
    const taskId = initialTask._id;
    const choices = [[73, 'Build jobs'], [74, 'Optional lint'], [75, 'Prior head']];
    for (const [number, label] of choices) {
      await owner.mutation('links:apply', { workspaceId, taskId, operationId: randomUUID(), command: {
        kind: 'link.add', publicId: randomUUID(), label, url: 'https://github.com/' + repository + '/pull/' + number,
      } });
    }
    const baselineDate = Date.UTC(2025, 0, 5);
    await admin.function('githubSync:applyPage', undefined, { ...scope, repository, expectedCheckpointRevision: 0, cursor: 'ci-background',
      records: choices.map(([number]) => ({ number, state: 'open', review: 'approved', checks: 'pending', sourceUpdatedAt: baselineDate })) });
    const checkpoint = () => admin.function('integrationSync:read', undefined, { workspaceId, connectionId: scope.connectionId,
      expectedConnectionRevision: scope.expectedConnectionRevision, stream: 'pull_requests', scopeId: repository });
    const initialCheckpoint = await checkpoint();
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const page = await pageFor(browser, site, url);
      await page.goto(entry + '#/tasks/' + publicId);
      await signIn(page, credentials.username, credentials.password);
      const region = page.getByRole('region', { name: 'External links' });
      for (const [number, label] of choices) {
        const row = region.getByRole('listitem').filter({ has: page.getByRole('link', { name: label, exact: true }) });
        await row.getByText('Pending', { exact: true }).waitFor();
        await row.getByRole('button', { name: 'Refresh pull request for ' + label, exact: true }).click();
        if (number === 75) {
          await row.getByText('GitHub could not confirm this pull request.', { exact: true }).waitFor();
          await row.getByText('Pending', { exact: true }).waitFor();
          await row.locator('time[datetime="' + new Date(baselineDate).toISOString() + '"]').waitFor();
        } else {
          await row.locator('time[datetime="2026-01-08T17:30:00.000Z"]').waitFor();
          if (number === 73) {
            await row.getByText('Failed', { exact: true }).waitFor();
            await row.getByText('Investigate the failed checks.', { exact: true }).waitFor();
          } else {
            assert.equal(await row.getByText('Checks', { exact: true }).count(), 0);
          }
        }
      }
      const { page: links } = await owner.query('links:list', { workspaceId, taskId, paginationOpts: { numItems: 10, cursor: null } });
      const observed = label => links.find(link => link.label === label);
      assert.equal(observed('Build jobs').pullRequest.checks, 'failed');
      assert.equal(observed('Optional lint').pullRequest.checks, undefined);
      assert.equal(observed('Optional lint').githubRefresh.lastResult, 'confirmed');
      assert.equal(observed('Prior head').pullRequest.checks, 'pending');
      assert.equal(observed('Prior head').githubRefresh.lastResult, 'unavailable');
      const build = region.getByRole('listitem').filter({ has: page.getByRole('link', { name: 'Build jobs', exact: true }) });
      const refreshBuild = async outcome => {
        const response = await fetch(new URL('/api/update_environment_variables', url), {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
          headers: { Authorization: 'Convex ' + adminKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ changes: [{ name: 'KLAXON_GITHUB_FIXTURE_BUILD', value: outcome }] }),
        });
        assert.ok(response.ok, 'set the synthetic CI result on the loopback backend');
        // A successful read starts the ordinary 30-second per-link cooldown.
        await build.getByRole('button', { name: 'Refresh pull request for Build jobs', exact: true }).click({ timeout: 45_000 });
      };
      await refreshBuild('passed');
      await build.getByText('Passed', { exact: true }).waitFor();
      await build.locator('time[datetime="2026-01-08T17:30:00.000Z"]').waitFor();
      assert.equal(await build.getByText('Investigate the failed checks.', { exact: true }).count(), 0);
      let refreshToken = session.tokens.refreshToken;
      const readBuild = async () => {
        // Two real cooldowns span the HTTP verification client's one-minute access token.
        owner.clearAuth();
        const grant = await owner.mutation('auth:refreshSession', { refreshToken });
        assert.equal(grant.kind, 'rotated');
        refreshToken = grant.tokens.refreshToken;
        owner.setAuth(grant.tokens.accessToken);
        const result = await owner.query('links:list', { workspaceId, taskId, paginationOpts: { numItems: 10, cursor: null } });
        return result.page.find(link => link.label === 'Build jobs');
      };
      const passed = await readBuild();
      assert.equal(passed.githubRefresh.lastResult, 'confirmed');
      assert.ok(passed.githubRefresh.lastResultAt > observed('Build jobs').githubRefresh.lastResultAt);
      await refreshBuild('mismatched');
      await build.getByText('GitHub could not confirm this pull request.', { exact: true }).waitFor();
      await build.getByText('Passed', { exact: true }).waitFor();
      const failed = await readBuild();
      assert.deepEqual(failed.pullRequest, passed.pullRequest);
      const displayedTime = label => build.locator('dt').filter({ hasText: label }).locator('+ dd time').getAttribute('datetime');
      assert.equal(await displayedTime('Last confirmed'), new Date(passed.githubRefresh.lastResultAt).toISOString());
      assert.equal(await displayedTime('Last refresh attempt'), new Date(failed.githubRefresh.lastResultAt).toISOString());
      assert.ok(failed.githubRefresh.lastResultAt > passed.githubRefresh.lastResultAt);
      const { archive } = await owner.query('backups:exportWorkspace', { workspaceId });
      const portable = JSON.parse(archive).payload.externalLinks.find(link => link.label === 'Build jobs');
      assert.equal(portable.canonicalUrl, 'https://github.com/' + repository + '/pull/73');
      assert.ok(!archive.includes('a'.repeat(40)), 'the private commit ID stays out of the planner backup');
      assert.deepEqual(await task(), initialTask);
      assert.deepEqual(await checkpoint(), initialCheckpoint);
    } finally {
      await browser.close();
    }
  }, 3454, { githubRefreshFixture: true });
});
