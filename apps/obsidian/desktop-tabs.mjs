// Build the plugin first, then run node --test apps/obsidian/desktop-tabs.mjs on Windows.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { withDesktopBackend } from './desktop-loopback.mjs';
import { verifyDesktopNotes } from './desktop-notes.mjs';

test('retained Reading view tabs only fetch when visible in Windows Obsidian', async t => {
  const executable = process.env.KLAXON_TEST_OBSIDIAN_EXE;
  const bearer = 'klx_' + randomBytes(32).toString('hex');
  const reads = { today: 0, upcoming: 0 };
  const headers = { 'access-control-allow-origin': 'app://obsidian.md', 'access-control-allow-methods': 'POST',
    'access-control-allow-headers': 'authorization, content-type' };
  const backend = { fetch(endpoint, request) {
    assert.equal(endpoint, '/api/v1/tasks/list');
    assert.equal(request.headers.origin, 'app://obsidian.md');
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    assert.ok(request.headers.authorization === 'Bearer ' + bearer);
    const { workspacePublicId, filter } = JSON.parse(request.body);
    assert.equal(workspacePublicId, 'fixture-workspace');
    const view = filter.from === '2026-11-03' ? 'today' : 'upcoming';
    assert.deepEqual(filter, view === 'today' ? { kind: 'planned', from: '2026-11-03', until: '2026-11-04' } :
      { kind: 'planned', from: '2026-11-04', until: '2026-11-11' });
    const title = view + ' result ' + ++reads[view];
    return Response.json({ items: [{ title }], nextCursor: null }, { headers });
  } };
  let fixtureRoot;
  await withDesktopBackend(backend, async ({ origin, pin }) => {
    await verifyDesktopNotes(executable, async ({ page }) => {
      fixtureRoot = path.dirname(await page.evaluate(() => window.app.vault.adapter.getBasePath()));
      const reading = page.locator('.workspace-leaf.mod-active .markdown-reading-view');
      // Freeze the renderer date only. The host's rendering and layout timers keep running.
      const noon = await page.evaluate(() => new Date(2026, 10, 3, 12).getTime());
      await page.clock.setFixedTime(noon);
      for (const view of ['today', 'upcoming']) {
        await page.evaluate(async view => {
          const { vault, workspace } = window.app;
          const file = await vault.create(view + '.md', '```klaxon-' + view + '\n```');
          const leaf = workspace.getLeaf('tab');
          await leaf.openFile(file, { state: { mode: 'preview' } });
          await workspace.revealLeaf(leaf);
        }, view);
        await reading.getByText(view === 'today' ? 'Planned today' : /^Upcoming ·/).waitFor();
      }
      async function checkRetainedTab(hidden) {
        const state = await page.evaluate(hidden => {
          const { workspace, plugins } = window.app;
          const leaf = workspace.getLeavesOfType('markdown').find(leaf => leaf.view.file.basename === hidden);
          return { hidden: !leaf.containerEl.checkVisibility(),
            mounted: plugins.getPlugin('klaxon-today').session.mountedViews.sort() };
        }, hidden);
        assert.deepEqual(state, { hidden: true, mounted: ['today', 'upcoming'] });
      }
      await checkRetainedTab('today');
      await page.evaluate(secret => {
        Object.defineProperty(window.app, 'secretStorage', { configurable: true, value: {
          listSecrets: () => ['fixture-reader'], getSecret: name => name === 'fixture-reader' ? secret : null,
        } });
        window.app.commands.executeCommandById('klaxon-today:connect');
      }, bearer);
      await page.getByLabel('Klaxon HTTPS origin').fill(origin);
      await page.getByLabel('Workspace public ID').fill('fixture-workspace');
      await page.getByLabel('Keychain entry').selectOption('fixture-reader');
      await page.getByRole('button', { name: 'Connect for this session' }).click();
      async function checkReads(title, expected) {
        await reading.getByText(title, { exact: true }).waitFor();
        await page.waitForFunction(() => {
          const session = window.app.plugins.getPlugin('klaxon-today').session;
          return session.mountedViews.every(view => session.snapshotFor(view).state !== 'loading');
        });
        assert.deepEqual(reads, expected);
      }
      await checkReads('upcoming result 1', { today: 0, upcoming: 1 });
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await checkReads('upcoming result 2', { today: 0, upcoming: 2 });
      const tab = name => page.getByText(name, { exact: true }).and(page.locator('.workspace-tab-header-inner-title'));
      await tab('today').click();
      await checkReads('today result 1', { today: 1, upcoming: 2 });
      await checkRetainedTab('upcoming');
      await page.clock.setFixedTime(noon + 6 * 60_000);
      await tab('upcoming').click();
      await checkReads('upcoming result 3', { today: 1, upcoming: 3 });
      await checkRetainedTab('today');
    }, pin);
  });
  await assert.rejects(stat(fixtureRoot), { code: 'ENOENT' });
  t.diagnostic('Connect, online, first reveal and stale reveal read Today/Upcoming 0/1, 0/2, 1/2 and 1/3. Disposable profile and vault removed.');
});
