import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const origin = 'https://pull-requests.test';
const appPath = '/klaxon/';
let browser;
let assets;

before(async () => {
  const scratch = await mkdtemp(join(webRoot, '.verification-pull-requests-'));
  try {
    await Promise.all([
      writeFile(join(scratch, 'index.html'), `<!doctype html><html lang="en"><head>
        <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Pull requests</title><style>body { margin: 0 }</style></head>
        <body><div id="app"></div><script type="module" src="./main.js"></script></body></html>`),
      writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
        import '../src/planner-shell/planner-shell.css';
        import Fixture from './Fixture.svelte';
        mount(Fixture, { target: document.querySelector('#app') });`),
      writeFile(join(scratch, 'Fixture.svelte'), `<script>
        import { ConvexError } from 'convex/values';
        import PullRequestsView from '../src/pull-requests/PullRequestsView.svelte';
        const scenario = new URLSearchParams(location.search).get('scenario') ?? 'data';
        const minute = 60_000;
        // One clock reading, so rows meant to share an update time sort by reference instead of by millisecond drift.
        const now = Date.now();
        const task = (publicId, title, status = 'ready') => ({ publicId, title, status });
        const verified = (n, label, pullRequest, taskRow) => ({ publicId: 'pr-' + n, label,
          canonicalUrl: 'https://github.com/Test-Org/Demo/pull/' + n, reference: 'Test-Org/Demo#' + n, repository: 'Test-Org/Demo',
          number: n, task: taskRow, verification: 'verified', pullRequest: { sourceUpdatedAt: now - 5 * minute, ...pullRequest } });
        const rows = [
          verified(11, 'Fix reboot recovery', { state: 'open', review: 'changes_requested', checks: 'failed', followUp: 'changes_requested', lane: 'review' }, task('t1', 'Review reboot recovery')),
          verified(12, undefined, { state: 'open', review: 'required', followUp: 'review_required' }, task('t2', 'Verify firmware changes')),
          verified(13, 'Ready to merge', { state: 'open', review: 'approved', checks: 'passed', followUp: null, lane: 'approved' }, task('t3', 'Ship shell', 'in_progress')),
          verified(17, 'Queue me', { state: 'open', review: 'approved', checks: 'pending', followUp: null, lane: 'merging' }, task('t7', 'Land queue', 'in_progress')),
          verified(18, 'Sketch', { state: 'open', followUp: null, lane: 'progress', draft: true }, task('t8', 'Draft work')),
          verified(14, 'Old redesign', { state: 'merged', review: 'approved', followUp: 'merged', sourceUpdatedAt: now - 3 * 24 * 60 * minute }, task('t4', 'Redesign the whole planner shell so it matches the new artboard on every screen size', 'done')),
          verified(15, 'Abandoned', { state: 'closed', followUp: 'closed' }, task('t5', 'Spike')),
          { publicId: 'pr-16', canonicalUrl: 'https://github.com/Other/Repo/pull/16', reference: 'Other/Repo#16', repository: 'Other/Repo',
            number: 16, task: task('t6', 'External fix', 'waiting'), verification: 'unverified' },
        ];
        let attempts = 0;
        let opened = $state('');
        let signedOut = $state(false);
        globalThis.refreshCalls = [];
        const client = {
          mutation(_ref, args) {
            globalThis.refreshCalls.push(args);
            // GitHub is slow to answer: each ask waits until the test lets it finish.
            if (scenario === 'slow-refresh') return new Promise(resolve => {
              globalThis.finishRefresh = () => resolve({ queued: 3, repositories: 1, recent: 0, off: 0 });
            });
            return Promise.resolve(scenario === 'refresh-off' ? { queued: 0, repositories: 0, recent: 0, off: 2 }
              : { queued: 3, repositories: 1, recent: 0, off: 0 });
          },
          onUpdate(_query, args, receive, fail) {
            attempts++;
            queueMicrotask(() => {
              if (scenario === 'error' && attempts === 1) fail(new ConvexError({ code: 'INTERNAL' }));
              else if (scenario === 'signed-out') fail(new ConvexError('UNAUTHENTICATED'));
              else receive({ page: scenario === 'empty' ? [] : rows, isDone: true, continueCursor: 'end' });
            });
            const stop = () => {};
            stop.getCurrentValue = () => undefined;
            return stop;
          },
        };
      </script>
      <div class="planner-shell" data-planner-theme="system" style="background: var(--planner-background); padding: 16px; min-height: 100vh; box-sizing: border-box">
        <PullRequestsView {client} workspaceId="w" connectionCount={scenario === 'offline' ? undefined : 1} disabled={false}
          onOpenTask={id => opened = id} onUnauthenticated={() => signedOut = true} onWorkspaceUnavailable={() => {}} />
        <output aria-label="Opened task">{opened}</output>
        <output aria-label="Signed out">{signedOut ? 'yes' : 'no'}</output>
      </div>`),
    ]);
    const result = await build({
      root: scratch, base: './', configFile: false, plugins: [svelte()], logLevel: 'silent',
      build: { write: false, modulePreload: false },
    });
    assets = new Map(result.output.map(file => [posix.join(appPath, file.fileName), file.source ?? file.code]));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
});

after(() => browser?.close());

async function open(t, { width = 1200, colorScheme = 'light', scenario = 'data', clock = false } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme });
  t.after(() => context.close());
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname === appPath ? `${appPath}index.html` : url.pathname;
    const body = assets.get(path);
    if (url.origin !== origin || body === undefined) return route.abort();
    const contentType = path.endsWith('.css') ? 'text/css' : path.endsWith('.js') ? 'text/javascript' : 'text/html';
    await route.fulfill({ body, contentType });
  });
  const page = await context.newPage();
  if (clock) await page.clock.install({ time: new Date('2026-12-04T15:04:00') });
  await page.goto(`${origin}${appPath}?scenario=${scenario}`);
  await page.getByRole('heading', { name: 'Pull requests', level: 1 }).waitFor();
  return page;
}

function panel(page, name) {
  return page.getByRole('region', { name, exact: true });
}

for (const colorScheme of ['light', 'dark']) {
  test(`sorts open PRs into MergeLane lanes with text status and safe links (${colorScheme})`, async t => {
    const page = await open(t, { colorScheme });
    await panel(page, 'In progress').waitFor();
    assert.deepEqual(await page.getByRole('heading', { level: 2 }).allTextContents(),
      ['In progress', 'In review', 'Approved', 'Merging', 'No live status', 'Recently merged or closed']);
    const titles = name => panel(page, name).locator('.card .title').allTextContents();
    // #12 has no lane facts, so its review decision (required) leaves it in progress.
    assert.deepEqual(await titles('In progress'), ['Verify firmware changes', 'Sketch']);
    assert.deepEqual(await titles('In review'), ['Fix reboot recovery']);
    assert.deepEqual(await titles('Approved'), ['Ready to merge']);
    assert.deepEqual(await titles('Merging'), ['Queue me']);
    // Each card states its checks, then its review, in words; the leading mark is decoration.
    const statuses = async (name, n = 0) => (await panel(page, name).locator('.card').nth(n).getByRole('list', { name: 'Status' })
      .getByRole('listitem').allTextContents()).map(text => text.replace(/^[✓●✗]/u, ''));
    assert.deepEqual(await statuses('In review'), ['Checks failing', 'Changes requested']);
    assert.deepEqual(await statuses('In progress'), ['Review required']);
    assert.deepEqual(await statuses('In progress', 1), ['No reviews yet']);
    assert.deepEqual(await statuses('Approved'), ['Checks pass', 'Approved']);
    assert.deepEqual(await statuses('Merging'), ['Queue checks running', 'Approved · in merge queue']);
    assert.match(await panel(page, 'In progress').locator('.card').nth(1).locator('.repo').textContent(), /^Demo #18\s*·\s*draft · updated 5 minutes ago$/);
    assert.match(await panel(page, 'In review').locator('time').first().textContent(), /^updated 5 minutes ago$/);
    assert.equal(await page.locator('.summary').textContent(), '5 open · 1 needs attention');
    // The title links to the pull request too.
    assert.equal(await panel(page, 'In review').getByRole('link', { name: 'Fix reboot recovery' }).getAttribute('href'),
      'https://github.com/Test-Org/Demo/pull/11');
    assert.equal(await panel(page, 'Merging').getByRole('link', { name: 'Open Test-Org/Demo#17 on GitHub (opens in a new tab)' })
      .textContent(), 'Open');
    assert.deepEqual(await panel(page, 'Recently merged or closed').locator('.title').allTextContents(), ['Abandoned', 'Old redesign']);
    const unverified = panel(page, 'No live status');
    assert.equal(await unverified.locator('time').count(), 0);
    const link = page.getByRole('link', { name: 'Open Test-Org/Demo#11 on GitHub (opens in a new tab)' });
    assert.equal(await link.getAttribute('href'), 'https://github.com/Test-Org/Demo/pull/11');
    assert.equal(await link.getAttribute('target'), '_blank');
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
    await page.getByRole('button', { name: 'Open task Verify firmware changes' }).click();
    assert.equal(await page.getByRole('status', { name: 'Opened task' }).textContent(), 't2');
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 1200);
    if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, `prs-${colorScheme}.png`), fullPage: true });
  });
}

test('phone layout keeps 44px targets and no horizontal scroll', async t => {
  const page = await open(t, { width: 375, colorScheme: 'dark' });
  await panel(page, 'In progress').waitFor();
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 375);
  // Android's larger system font sizes: a chip's hidden status, after a long clipped task title, must stay on screen.
  await page.evaluate(() => {
    const sizes = [...globalThis.document.querySelectorAll('.prs *')].map(e => [e, parseFloat(globalThis.getComputedStyle(e).fontSize)]);
    for (const [e, size] of sizes) e.style.fontSize = size * 1.4 + 'px';
  });
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 375);
  await page.evaluate(() => { for (const e of globalThis.document.querySelectorAll('.prs *')) e.style.fontSize = ''; });
  for (const control of [...await page.locator('.prs').getByRole('button').all(), ...await page.locator('.prs').getByRole('link').all()]) {
    await control.evaluate(element => element.scrollIntoView({ block: 'center' }));
    const box = await control.boundingBox();
    // Controls are drawn compact, as in the phone mockup; a tap 21px above or below the middle must still reach them.
    const missed = await control.evaluate((element, [x, y]) => [-21, 21].flatMap(offset => {
      const hit = globalThis.document.elementFromPoint(x, y + offset);
      return hit === element || element.contains(hit) ? [] : [`${offset}px reaches ${hit?.tagName}.${hit?.className}`];
    }), [box.x + box.width / 2, box.y + box.height / 2]);
    assert.ok(!missed.length && box.width >= 44, `target ${box.width}x${box.height} for “${(await control.textContent()).trim()}”: ${missed}`);
    // Panels clip overflow, so scrollWidth alone cannot catch a control pushed past the edge.
    assert.ok(box.x >= 16 && box.x + box.width <= 375 - 16, `control at ${box.x}+${box.width} is clipped`);
  }
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'prs-phone.png'), fullPage: true });
});

test('the repository filter narrows every lane and Lane rules explains the order', async t => {
  const page = await open(t, { colorScheme: 'dark' });
  await panel(page, 'In progress').waitFor();
  const filter = page.getByRole('group', { name: 'Repository filter' });
  assert.deepEqual(await filter.getByRole('button').allTextContents(), ['All repositories', 'Repo', 'Demo']);
  await filter.getByRole('button', { name: 'Repo', exact: true }).click();
  assert.equal(await filter.getByRole('button', { name: 'Repo', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('.card').count(), 0);
  assert.deepEqual(await panel(page, 'In progress').locator('.laneempty').allTextContents(), ['Nothing here']);
  assert.equal(await panel(page, 'Recently merged or closed').count(), 0);
  assert.equal(await panel(page, 'No live status').getByRole('listitem').count(), 1);
  await filter.getByRole('button', { name: 'All repositories' }).click();
  assert.equal(await page.locator('.card').count(), 5);

  const rules = page.getByRole('button', { name: 'Lane rules' });
  assert.equal(await rules.getAttribute('aria-expanded'), 'false');
  await rules.click();
  assert.deepEqual(await page.locator('#pr-lane-rules').getByRole('listitem').allTextContents(), [
    'Merging — has the mergify-queue label', 'Approved — human approval, no open change requests',
    'In review — a comment or review from another human', 'In progress — everything else']);
});

test('empty, failed, offline and signed-out reads each explain themselves', async t => {
  const empty = await open(t, { scenario: 'empty' });
  await empty.getByRole('heading', { name: 'No pull requests tracked yet' }).waitFor();
  assert.match(await empty.locator('.emptystate').textContent(), /add its GitHub pull request link in the task details[\s\S]*Connect GitHub in Settings/);
  if (process.env.KLAXON_SCREENSHOT_DIR) await empty.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'prs-empty.png') });

  const failed = await open(t, { scenario: 'error' });
  await failed.getByRole('alert').filter({ hasText: 'Could not load pull requests.' }).waitFor();
  await failed.getByRole('button', { name: 'Retry' }).click();
  await panel(failed, 'In progress').waitFor();
  assert.equal(await failed.getByRole('alert').count(), 0);

  const offline = await open(t, { scenario: 'offline' });
  assert.equal(await offline.getByRole('status').filter({ hasText: 'Offline. Pull requests load when you reconnect.' }).count(), 1);

  const signedOut = await open(t, { scenario: 'signed-out' });
  await signedOut.getByRole('status', { name: 'Signed out' }).filter({ hasText: 'yes' }).waitFor();
});

test('opening the page asks GitHub for updates, and Refresh asks again or says how to turn refresh on', async t => {
  const page = await open(t);
  const calls = () => page.evaluate(() => globalThis.refreshCalls);
  await page.waitForFunction(() => globalThis.refreshCalls.length === 1);
  assert.deepEqual(await calls(), [{ workspaceId: 'w' }]);
  // Opening asks quietly; only the button reports back.
  assert.equal(await page.getByText('Asked GitHub for updates').count(), 0);
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'Asked GitHub for updates. Changes appear here as they arrive.' }).waitFor();
  assert.equal((await calls()).length, 2);

  const off = await open(t, { scenario: 'refresh-off' });
  await off.getByRole('button', { name: 'Refresh', exact: true }).click();
  await off.getByRole('status').filter({ hasText: 'Turn on automatic refresh for a repository in Settings → GitHub' }).waitFor();

  const offline = await open(t, { scenario: 'offline' });
  assert.equal(await offline.getByRole('button', { name: 'Refresh', exact: true }).isDisabled(), true);
  assert.deepEqual(await offline.evaluate(() => globalThis.refreshCalls), []);
});

test('the automatic check says it is asking GitHub, then when it last asked, beside Refresh', async t => {
  const page = await open(t, { width: 390, colorScheme: 'dark', scenario: 'slow-refresh', clock: true });
  const line = page.locator('.prs .head').getByRole('status');
  await panel(page, 'In progress').waitFor();
  // Opening the page asks GitHub quietly; a small line says so while the answer is on its way.
  await line.filter({ hasText: 'Checking GitHub…' }).waitFor();
  const refresh = page.getByRole('button', { name: 'Refreshing…', exact: true });
  assert.equal(await refresh.isDisabled(), true);
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'prs-checking-phone.png') });
  await page.evaluate(() => globalThis.finishRefresh());
  await line.filter({ hasText: 'Checked just now' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Refresh', exact: true }).isEnabled(), true);
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, 'prs-checked-phone.png') });
  // A while later the line gives the time of the last check.
  await page.clock.fastForward('02:00');
  await line.filter({ hasText: /^Updated 3:04\sPM$/ }).waitFor();
  assert.match(await line.locator('time').getAttribute('datetime'), /^2026-12-0[45]T\d\d:04:00\.\d{3}Z$/);

  // Coming back to the app checks again, and says so again.
  await page.evaluate(() => globalThis.document.dispatchEvent(new Event('visibilitychange')));
  await line.filter({ hasText: 'Checking GitHub…' }).waitFor();
  await page.evaluate(() => globalThis.finishRefresh());
  await line.filter({ hasText: 'Checked just now' }).waitFor();
  assert.equal((await page.evaluate(() => globalThis.refreshCalls)).length, 2);
  // Refresh still asks, and reports in its own words.
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.evaluate(() => globalThis.finishRefresh());
  await page.getByRole('status').filter({ hasText: 'Asked GitHub for updates. Changes appear here as they arrive.' }).waitFor();
  assert.equal(await line.textContent(), 'Checked just now');
});

test('with no repository to check the line stays empty', async t => {
  const page = await open(t, { scenario: 'refresh-off' });
  await page.waitForFunction(() => globalThis.refreshCalls.length === 1);
  await panel(page, 'In progress').waitFor();
  assert.equal(await page.locator('.prs .head .checked').textContent(), '');
  assert.equal(await page.locator('.prs .head .checked').isVisible(), false);
});
