import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { activateFixtureConnection, assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';

test('workspace search in the Development planner', { timeout: 180_000 }, async t => {
  const output = await mkdtemp(join(root, '.verification-search-matches-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'search-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      async function openPlanner(subtest) {
        const page = await pageFor(browser, site, url);
        subtest.after(() => page.context().close());
        await page.goto(entry + '#/inbox');
        await signIn(page, credentials.username, credentials.password);
        return page;
      }
      async function search(page, text) {
        await page.getByRole('button', { name: 'Search and commands' }).click();
        const palette = page.getByRole('dialog', { name: 'Search and commands' });
        await palette.getByLabel('Search workspace').fill(text);
        return palette;
      }
      async function openResult(palette, page, title, publicId) {
        await palette.getByRole('button', { name: title, exact: true }).click();
        await page.waitForURL(entry + '#/tasks/' + publicId);
        const details = page.getByRole('region', { name: 'Task details' });
        assert.equal(await details.getByLabel('Title', { exact: true }).inputValue(), title);
      }

      await t.test('a description-only result can open its task among thirteen matching titles', async subtest => {
        const term = 'calibration';
        const title = 'Retrieve the field notebook';
        const publicId = randomUUID();
        for (let i = 1; i <= 13; i++) {
          await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(),
            command: { kind: 'task.create', publicId: randomUUID(), title: 'Calibration station ' + i } });
        }
        await owner.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command: {
          kind: 'task.create', publicId, title, description: 'Read the calibration procedure before starting.',
        } });
        const page = await openPlanner(subtest);
        const palette = await search(page, term);
        await palette.getByRole('button', { name: /^Calibration station / }).first().waitFor();
        assert.equal(await palette.getByRole('button', { name: title, exact: true }).count(), 1,
          'The description-only task must appear among the crowded title matches');
        await openResult(palette, page, title, publicId);
      });

      await t.test('the visible Linear identifier opens the imported task until disconnect', async subtest => {
        const teamId = 'maintenance';
        const { connectionId, expectedConnectionRevision, accountId } = await activateFixtureConnection(
          { url, adminKey, admin, owner, workspaceId },
          { provider: 'linear', accountId: 'inspector', requestedScopes: ['read'], scopeIds: [teamId] });
        const identifier = 'FIX-417';
        const issue = { id: randomUUID(), team: { id: teamId }, assignee: { id: accountId }, identifier,
          url: 'https://linear.app/fixture/issue/FIX-417', title: 'Inspect the flow meter', priority: 3,
          state: { name: 'Open' }, dueDate: null, updatedAt: '2028-01-01T00:00:00Z',
          completedAt: null, archivedAt: null, canceledAt: null };
        await admin.function('linearSync:applyGraphPage', undefined, { workspaceId, connectionId, teamId,
          expectedConnectionRevision, expectedCheckpointRevision: 0, requestCursor: null,
          graphPage: { data: { viewer: { id: accountId, assignedIssues: { nodes: [issue],
            pageInfo: { hasNextPage: false, endCursor: null } } } } } });
        const paginationOpts = { cursor: null, numItems: 25 };
        const inbox = await owner.query('tasks:list', { workspaceId, filter: { kind: 'status', status: 'inbox' }, paginationOpts });
        const mirror = inbox.page.find(task => task.title === issue.title);
        assert.ok(mirror);
        assert.ok(!(mirror.description ?? '').includes(identifier));
        const page = await openPlanner(subtest);
        const palette = await search(page, identifier);
        const hit = palette.getByRole('button', { name: issue.title, exact: true });
        const empty = palette.getByText('No matching tasks or day notes.', { exact: true });
        await hit.or(empty).waitFor();
        assert.equal(await hit.count(), 1, 'The human-readable source identifier should find its imported task');
        await openResult(palette, page, issue.title, mirror.publicId);
        await page.getByRole('button', { name: 'Close task', exact: true }).click();
        await search(page, identifier);
        await hit.waitFor();
        const [connection] = (await owner.query('connections:list', { workspaceId, paginationOpts })).page;
        await owner.mutation('connections:disconnect', { workspaceId, publicId: connection.publicId,
          expectedRevision: connection.revision, operationId: randomUUID() });
        await empty.waitFor();
        assert.equal(await hit.count(), 0);
      });

      await t.test('the day-note preview shows a matching phrase deep in the note', async subtest => {
        const localDate = '2028-01-15';
        const phrase = 'ultrasonic couplant';
        const body = 'The inspection started on time. '.repeat(16) + 'Order fresh ultrasonic couplant for Friday.';
        await owner.mutation('dayNotes:save', { workspaceId, operationId: randomUUID(), expectedRevision: 0,
          localDate, body });
        const page = await openPlanner(subtest);
        const palette = await search(page, phrase);
        const result = palette.getByRole('listitem').filter({
          has: page.getByRole('button', { name: localDate, exact: true }),
        });
        await result.waitFor();
        assert.ok((await result.innerText()).includes(phrase), 'The preview should show why this note matched');
      });
    } finally {
      await browser.close();
    }
  }, 3546);
});
