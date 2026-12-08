import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const origin = 'https://settings-phone.test';
const appPath = '/klaxon/';
const time = '2026-12-02T10:00:00Z';
let browser;
let assets;

before(async () => {
  const scratch = await mkdtemp(join(webRoot, '.verification-settings-phone-'));
  try {
    await Promise.all([
      writeFile(join(scratch, 'index.html'), `<!doctype html><html lang="en"><head>
        <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Settings</title><style>body { margin: 0 }</style></head>
        <body><div id="app"></div><script type="module" src="./main.js"></script></body></html>`),
      writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
        import '../src/planner-shell/planner-shell.css';
        import Fixture from './Fixture.svelte';
        mount(Fixture, { target: document.querySelector('#app') });`),
      writeFile(join(scratch, 'Fixture.svelte'), `<script>
        import { getFunctionName } from 'convex/server';
        import { ConvexError } from 'convex/values';
        import SettingsPhone from '../src/settings/SettingsPhone.svelte';
        import { settingsPage } from '../src/settings/settings-page.svelte';
        import { theme } from '../src/ui/theme.svelte';
        const params = new URLSearchParams(location.search);
        const scenario = params.get('scenario') ?? 'data';
        const now = Date.now();
        const hour = 3_600_000;
        const scopes = { linear: 'read', github: 'pull_requests:read', outlook: 'Calendars.ReadBasic', ical: 'calendar:read' };
        const connection = (provider, state, fields = {}) => ({ publicId: provider + '-connection-0001', revision: 2, provider, state,
          resourceCount: 2, requestedScopes: [scopes[provider]], grantedScopes: state === 'active' ? [scopes[provider]] : [],
          metadataPolicy: provider === 'outlook' ? 'busy_only' : 'minimal', purgeComplete: false, ...fields });
        const connections = scenario === 'empty' ? [] : scenario === 'mixed' ? [
          connection('linear', 'paused'),
          // Consent is saved, but the provider sign-in has not happened yet.
          connection('github', 'active', { grantedScopes: [] }),
          connection('outlook', 'disconnected', { purgeComplete: true }),
          // A published Outlook calendar is read as a calendar link but counts on the Outlook row.
          connection('ical', 'active', { feed: 'outlook', resourceCount: 1 }),
        ] : [
          connection('linear', 'active'),
          connection('github', 'active'),
          connection('outlook', 'reauthorization_required', { resourceCount: 1 }),
        ];
        const credential = (label, fields = {}) => ({ publicId: 'cred-' + label.toLowerCase().replaceAll(' ', '-'), label,
          scopes: ['tasks:read', 'planning:read'], expiresAt: now + 72 * hour, ...fields });
        const credentials = scenario === 'empty' ? [] : scenario === 'mixed' ? [credential('Old laptop', { revokedAt: now - hour })]
          : [credential('Dot on the laptop'), credential('Old laptop', { revokedAt: now - hour }), credential('Trial run', { expiresAt: now - hour })];
        let policy = { revision: 3, timezone: 'America/Chicago', taskNames: [], projectNames: [], policy: {
          planApplication: scenario === 'data' || scenario === 'legacy' ? 'review' : 'automatic',
          schedule: scenario === 'empty' ? [] : [{ weekday: 0, startMinute: 540, endMinute: 1020 }],
          scope: { kind: 'all' }, excludedTaskPublicIds: [], excludedProjectPublicIds: [] } };
        const workspaces = [
          { _id: 'w', publicId: 'personal-1', name: 'Personal', role: 'owner', isStartup: true },
          { _id: 'w2', publicId: 'restored-copy-7f3a', name: 'Personal (restored)', role: 'owner' },
          { _id: 'w3', publicId: 'rehearsal-91bc', name: 'Legacy import rehearsal', role: 'owner',
            rehearsal: { manifestHash: 'c0ffee'.repeat(10) + 'beef', timezone: 'America/Chicago', createdAt: now - 48 * hour, state: 'verified' } },
        ];
        const refresh = { refreshState: 'ready', retryAt: null, checkpointRevision: 4,
          cadence: { revision: 1, intervalHours: 6, nextAt: now + 2 * hour } };
        const page = rows => ({ page: rows, isDone: true, continueCursor: 'end' });
        const reads = [];
        function read(name, args) {
          if (scenario === 'failed') return new ConvexError({ code: 'INTERNAL' });
          if (scenario === 'signed-out') return new ConvexError('UNAUTHENTICATED');
          if (name === 'connections:list') return page(connections);
          if (name === 'connections:linearTeams') return ['ENG', 'OPS'].map(teamId => ({ ...refresh, teamId, hasNextPage: false,
            lastSuccessAt: now - hour, lastCompleteScanAt: now - 5 * hour }));
          if (name === 'connections:githubRepositories') return ['klaxon/planner', 'klaxon/firmware-tools'].map(repository => ({ ...refresh, repository }));
          if (name === 'connections:checkpoints') return page([{ publicId: 'stream-' + args.publicId.slice(0, 6) + '-00a1', revision: 4, state: 'ready',
            retryAt: null, lastSuccessAt: now - hour, lastErrorAt: null, hasError: false }]);
          if (name === 'connections:consentDetails') return { accountId: 'viewer-4411', scopeIds: ['ENG', 'OPS'], requestedScopes: ['read'], metadataPolicy: 'minimal' };
          if (name === 'autonomy:get') return policy;
          if (name === 'projects:list') return page([{ _id: 'p1', publicId: 'klaxon', name: 'Klaxon', area: 'Work', rank: 0, revision: 1 },
            { _id: 'p2', publicId: 'house', name: 'House', area: 'Personal', rank: 1, revision: 1 }]);
          if (name === 'autonomy:searchTasks') return [{ publicId: 't1', name: 'Renew parking permit' }];
          if (name === 'agentCredentials:list') return page(credentials);
          if (name === 'workspaces:getStartupPreference') return { revision: 1, isStartup: scenario !== 'mixed' && scenario !== 'empty', isPersonal: true };
          if (name === 'workspaces:list') return page(workspaces);
          if (name === 'imports:reviewSummary') return { publicId: 'run-20261130-01', archiveHash: 'deadbeef'.repeat(8), state: 'needs_reconciliation',
            destinationTimezone: 'America/Chicago', errors: [{ code: 'REMINDER_TIME_AMBIGUOUS', message: '2 reminders fall in a repeated hour' }],
            counts: [{ sourceTable: 'tasks', extracted: 412, imported: 408, skipped: 2, rejected: 1, divergent: 1 },
              { sourceTable: 'reminders', extracted: 57, imported: 55, skipped: 0, rejected: 2, divergent: 0 }] };
          if (name === 'imports:listHolds') return page([{ publicId: 'hold-1', sourceTable: 'tasks', legacyId: 'task-00381',
            candidates: [{ issues: [{ code: 'TITLE_TOO_LONG' }] }] }]);
          if (name === 'imports:pendingRehearsals') return page([]);
          if (name === 'tags:list') return scenario === 'empty' ? [] : [{ publicId: 'tag-code', name: 'code', color: 'blue', rank: 0, revision: 1 },
            { publicId: 'tag-hw', name: 'hw', color: 'red', rank: 1, revision: 1 }];
          return undefined;
        }
        const subscriptions = new Set();
        function deliver(subscription) {
          const value = read(subscription.name, subscription.args);
          if (value instanceof Error) subscription.fail(value);
          else if (value !== undefined) subscription.receive(value);
        }
        let mutations = $state([]);
        let dirty = $state(false);
        let signedOut = $state(false);
        let confirming = $state(false);
        const client = {
          connectionState: () => ({ isWebSocketConnected: true, connectionCount: 1 }),
          onUpdate(query, args, receive, fail) {
            const subscription = { name: getFunctionName(query), args, receive, fail };
            reads.push({ name: subscription.name, args });
            subscriptions.add(subscription);
            queueMicrotask(() => { if (subscriptions.has(subscription)) deliver(subscription); });
            return Object.assign(() => subscriptions.delete(subscription), { getCurrentValue: () => undefined });
          },
          async mutation(fn, args) {
            const name = getFunctionName(fn);
            mutations = [...mutations, { name, args }];
            if (name === 'autonomy:update') policy = { ...policy, revision: policy.revision + 1, policy: args.policy };
            for (const subscription of subscriptions) deliver(subscription);
            return { revision: policy.revision };
          },
        };
        globalThis.fixture = { reads, request: value => { settingsPage.request = value; }, pending: () => settingsPage.request,
          setTheme: value => { theme.value = value; } };
      </script>
      <!-- The shell's content area: 16px around the page on phones, on the page background. -->
      <div class="planner-shell" data-planner-theme={theme.value} style="background: var(--planner-background); min-block-size: 100vh; box-sizing: border-box">
        <div class="planner-view">
          <SettingsPhone {client} workspaceId="w" workspacePublicId="personal-1" workspaceName={params.get('name') ?? 'Personal'}
            legacyImport={scenario === 'legacy'} disabled={scenario === 'read-only'} version={scenario === 'empty' ? undefined : '2.0.6'}
            onDirtyChange={value => dirty = value} onWorkspaceCreationUncertain={() => {}} onStartupWritePending={() => {}}
            onWorkspaceLink={() => {}} onUnauthenticated={() => signedOut = true}>
            {#snippet account()}
              <button disabled={confirming} onclick={() => confirming = true}>Sign out</button>
              {#if confirming}
                <div class="account-confirm">
                  <p role="alert">Sign out of this workspace?</p>
                  <div style="display: flex; flex-wrap: wrap; gap: 0.5rem">
                    <button onclick={() => confirming = false}>Stay signed in</button>
                    <button onclick={() => signedOut = true}>Sign out now</button>
                  </div>
                </div>
              {/if}
            {/snippet}
          </SettingsPhone>
        </div>
        <div style="position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%)">
          <output aria-label="Mutations">{JSON.stringify(mutations)}</output>
          <output aria-label="Dirty">{dirty ? 'yes' : 'no'}</output>
          <output aria-label="Signed out">{signedOut ? 'yes' : 'no'}</output>
        </div>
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

after(async () => {
  await browser?.close();
});

async function open(t, scenario = 'data', query = '') {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(() => context.close());
  await context.route(`${origin}/**`, async route => {
    const { pathname } = new URL(route.request().url());
    const body = assets.get(pathname === appPath ? posix.join(appPath, 'index.html') : pathname);
    if (body === undefined) return route.fulfill({ status: 404, body: 'Not found' });
    const type = pathname.endsWith('.js') ? 'text/javascript' : pathname.endsWith('.css') ? 'text/css'
      : pathname.endsWith('.woff2') ? 'font/woff2' : 'text/html';
    return route.fulfill({ status: 200, contentType: type, body });
  });
  const page = await context.newPage();
  await page.clock.setFixedTime(new Date(time));
  await page.goto(`${origin}${appPath}?scenario=${scenario}${query}`);
  await page.getByRole('heading', { level: 1, name: 'Settings' }).waitFor();
  return page;
}

const output = (page, name) => page.getByRole('status', { name }).textContent();
/** Waits for an output, for values that settle a moment after the action that changes them. */
const settled = (page, name, value) => page.waitForFunction(([label, text]) =>
  globalThis.document.querySelector(`[aria-label="${label}"]`).textContent === text, [name, value]);
const focused = locator => locator.evaluate(element => globalThis.document.activeElement === element);
const row = (page, key) => page.locator(`[data-row="${key}"]`);
const title = (page, name) => page.getByRole('heading', { level: 1, name, exact: true });
const overflow = page => page.evaluate(() => globalThis.document.documentElement.scrollWidth);

/** Every row as [title, status, tone], in page order. */
const rows = page => page.locator('.settings-row').evaluateAll(elements => elements.map(element => {
  const [name, status] = element.querySelectorAll('.settings-row-text > span');
  return [name.textContent, status?.textContent ?? '', status?.dataset.tone ?? ''];
}));

/** The visible controls on the page whose touch target is under 44px tall. A check box counts with its label. */
const smallTargets = page => page.evaluate(() => [...globalThis.document.querySelectorAll('.k-settings-phone :is(button, a, select, summary, textarea, input)')]
  .filter(element => element.checkVisibility() && !element.closest('p'))
  .flatMap(element => {
    const target = element.matches('[type=checkbox], [type=radio]') ? element.closest('label') ?? element : element;
    const reach = globalThis.getComputedStyle(target, '::before');
    const extra = reach.content !== 'none' && reach.position === 'absolute' ? -(parseFloat(reach.top) + parseFloat(reach.bottom)) : 0;
    const height = target.getBoundingClientRect().height + extra;
    return height < 44 ? [`${element.tagName} “${(element.textContent || element.getAttribute('aria-label') || '').trim().slice(0, 40)}” ${height}`] : [];
  }));

/** Opens a row's page and waits for its title to take focus. */
async function openRow(page, key, name) {
  await row(page, key).click();
  await title(page, name).waitFor();
  await page.waitForFunction(() => globalThis.document.activeElement?.id === 'settings-heading');
}

/** With KLAXON_SCREENSHOT_DIR set, saves the page in both themes: name.png dark and name-light.png. */
async function shots(page, name, fullPage = true) {
  const directory = process.env.KLAXON_SCREENSHOT_DIR;
  if (!directory) return;
  await page.evaluate(() => globalThis.document.activeElement?.blur());
  await page.screenshot({ path: join(directory, `${name}.png`), fullPage });
  await page.evaluate(() => globalThis.fixture.setTheme('light'));
  await page.screenshot({ path: join(directory, `${name}-light.png`), fullPage });
  await page.evaluate(() => globalThis.fixture.setTheme('dark'));
}

test('the list matches the artboard: appearance, connections, Dot, workspace and data', async t => {
  const page = await open(t);
  await row(page, 'outlook').getByText('Sign in again to keep syncing').waitFor();
  await row(page, 'workspaces').getByText('Personal · opens at startup').waitFor();
  assert.equal(await page.locator('.kp-title p').textContent(), 'Personal workspace');
  assert.deepEqual(await page.locator('.kp-group').allTextContents(), ['Appearance', 'Connections', 'Dot', 'Workspace and data']);
  assert.deepEqual(await rows(page), [
    ['Linear', 'Connected · 2 teams', 'success'],
    ['GitHub', 'Connected · 2 repositories', 'success'],
    ['Outlook calendar', 'Sign in again to keep syncing', 'warning'],
    ['Google Calendar', 'Not connected', ''],
    ['What Dot may do on its own', 'Asks before changing your plan', ''],
    // One valid credential: the revoked and the expired one are not counted.
    ['Agent access', '1 credential', ''],
    ['Tags', 'code, hw', ''],
    ['Workspaces', 'Personal · opens at startup', ''],
    ['Activity', 'Recent changes, with undo', ''],
    ['Backup and restore', 'Export this workspace or restore one', ''],
    ['Import from Klaxon 1', 'Rehearse and review an import', ''],
  ]);
  assert.equal(await page.locator('.settings-version').textContent(), 'Klaxon Planner 2.0.6');
  // As on the artboard, statuses on the list are drawn muted; only one that asks for something keeps its warning colour.
  const muted = await page.locator('.kp-title p').evaluate(line => globalThis.getComputedStyle(line).color);
  const tones = await page.locator('.settings-row .kp-sub').evaluateAll(lines => lines.map(line => [line.textContent, globalThis.getComputedStyle(line).color]));
  assert.deepEqual(tones.filter(([, colour]) => colour !== muted).map(([text]) => text), ['Sign in again to keep syncing']);

  // Rows are named by their title and described by their status.
  const linear = page.getByRole('button', { name: 'Linear', exact: true });
  assert.equal(await linear.count(), 1);
  assert.equal(await linear.evaluate(element => globalThis.document.getElementById(element.getAttribute('aria-describedby')).textContent),
    'Connected · 2 teams');
  const activity = page.getByRole('link', { name: 'Activity', exact: true });
  assert.equal(await activity.getAttribute('href'), '#/activity');
  assert.equal(await page.getByRole('heading', { level: 1 }).count(), 1);

  // The artboard's rhythm: title at 16px, the first label at 76px, the theme control at 104px, the first list at 190px.
  const box = locator => locator.boundingBox();
  assert.deepEqual(await box(page.locator('.kp-title')).then(at => [at.x, at.y, at.height]), [16, 16, 48]);
  const labels = page.locator('.kp-group');
  assert.deepEqual(await labels.evaluateAll(elements => elements.map(element => element.getBoundingClientRect().y)), [76, 162, 414, 562]);
  assert.deepEqual(await box(page.getByRole('group', { name: 'Theme' })), { x: 16, y: 104, width: 358, height: 42 });
  assert.deepEqual(await box(page.getByRole('list', { name: 'Connections' })), { x: 16, y: 190, width: 358, height: 208 });
  assert.deepEqual(await box(linear), { x: 16, y: 190, width: 358, height: 52 });
  assert.deepEqual(await box(row(page, 'github')), { x: 16, y: 242, width: 358, height: 52 });
  assert.deepEqual(await box(page.getByRole('list', { name: 'Workspace and data' })), { x: 16, y: 590, width: 358, height: 260 });
  // Version on the left; Sign out on the right, drawn 36px tall.
  const signOut = page.getByRole('button', { name: 'Sign out' });
  assert.deepEqual(await box(signOut).then(at => [Math.round(at.x + at.width), at.y, at.height]), [374, 866, 36]);
  assert.deepEqual(await page.locator('.settings-version').evaluate(element => [element.getBoundingClientRect().x,
    globalThis.getComputedStyle(element).fontSize]), [16, '12px']);

  assert.deepEqual(await smallTargets(page), []);
  assert.equal(await overflow(page), 390);
  await shots(page, 'settings-phone', false);

  // The list asks for the same first pages as the sections behind it, and for the startup setting.
  const reads = await page.evaluate(() => globalThis.fixture.reads);
  const first = (name, numItems) => reads.filter(read => read.name === name && JSON.stringify(read.args)
    === JSON.stringify(numItems ? { workspaceId: 'w', paginationOpts: { cursor: null, numItems } } : { workspaceId: 'w' })).length;
  assert.deepEqual([first('connections:list', 10), first('agentCredentials:list', 25), first('autonomy:get'), first('workspaces:getStartupPreference')],
    [2, 2, 2, 1]);
});

test('the theme control sets the theme and shows which one is on', async t => {
  const page = await open(t);
  const group = page.getByRole('group', { name: 'Theme' });
  const pressed = () => group.getByRole('button').evaluateAll(buttons => buttons.map(button => [button.textContent, button.ariaPressed]));
  assert.deepEqual(await pressed(), [['Dark', 'true'], ['Light', 'false'], ['System', 'false']]);
  const shell = page.locator('.planner-shell');
  const background = () => shell.evaluate(element => globalThis.getComputedStyle(element).backgroundColor);
  const dark = await background();

  await group.getByRole('button', { name: 'Light' }).click();
  assert.deepEqual(await pressed(), [['Dark', 'false'], ['Light', 'true'], ['System', 'false']]);
  assert.equal(await shell.getAttribute('data-planner-theme'), 'light');
  assert.equal(await page.evaluate(() => globalThis.localStorage.getItem('klaxon.planner.theme')), 'light');
  assert.notEqual(await background(), dark);

  await group.getByRole('button', { name: 'System' }).click();
  assert.deepEqual(await pressed(), [['Dark', 'false'], ['Light', 'false'], ['System', 'true']]);
  assert.equal(await page.evaluate(() => globalThis.localStorage.getItem('klaxon.planner.theme')), 'system');
  await group.getByRole('button', { name: 'Dark' }).click();
  assert.equal(await shell.getAttribute('data-planner-theme'), 'dark');
  assert.equal(await background(), dark);
});

test('each row opens its page, and Back returns to the row', async t => {
  const page = await open(t);
  await row(page, 'outlook').getByText('Sign in again to keep syncing').waitFor();
  const back = page.getByRole('button', { name: 'Back to Settings' });
  // Row, page title, the line under it, and the section the page holds.
  const pages = [
    ['linear', 'Linear', 'Connected · 2 teams', ['Integrations']],
    ['github', 'GitHub', 'Connected · 2 repositories', ['Integrations']],
    ['outlook', 'Outlook calendar', 'Sign in again to keep syncing', ['Integrations']],
    ['autonomy', 'What Dot may do on its own', 'Asks before changing your plan', ['Planning autonomy']],
    ['agents', 'Agent access', '1 credential', ['Agent credentials']],
    ['workspaces', 'Workspaces', 'Personal · opens at startup', ['Startup workspace', 'Your workspaces']],
    ['backup', 'Backup and restore', 'Export this workspace or restore one', ['Workspace backup']],
    ['import', 'Import from Klaxon 1', 'Rehearse and review an import', ['Legacy import rehearsal']],
  ];
  for (const [key, name, line, sections] of pages) {
    await openRow(page, key, name);
    assert.equal(await page.getByRole('heading', { level: 1 }).count(), 1, name);
    assert.equal(await page.locator('.kp-title p').textContent(), line);
    // Only this page's sections are on screen, each under the page title as a second-level heading.
    assert.deepEqual(await page.getByRole('heading', { level: 2 }).allTextContents(), sections);
    assert.equal(await page.locator('.settings-index').isHidden(), true);
    assert.equal(await page.evaluate(() => globalThis.scrollY), 0);
    assert.deepEqual(await back.boundingBox().then(box => [box.x, box.y, box.height]), [4, 8, 44]);
    assert.deepEqual(await page.locator('.kp-title').boundingBox().then(box => [box.x, box.y]), [16, 56]);
    assert.equal(await overflow(page), 390, name);
    assert.deepEqual(await smallTargets(page), [], name);
    await back.click();
    await title(page, 'Settings').waitFor();
    assert.equal(await focused(row(page, key)), true, name);
    assert.equal(await page.locator('.k-settings').isHidden(), true);
  }
  assert.equal(await output(page, 'Dirty'), 'no');
});

test('the back button returns from a page to the list, and from the list it leaves Settings', async t => {
  const page = await open(t);
  const start = page.url();
  await openRow(page, 'agents', 'Agent access');
  // The page holds one history entry at the same address.
  assert.equal(page.url(), start);
  await page.goBack();
  await title(page, 'Settings').waitFor();
  assert.equal(await focused(row(page, 'agents')), true);
  assert.equal(page.url(), start);
  // Leaving a page with its own Back button gives that entry back, so the next back does not stop on it.
  await openRow(page, 'backup', 'Backup and restore');
  await page.getByRole('button', { name: 'Back to Settings', exact: true }).click();
  await title(page, 'Settings').waitFor();
  await page.waitForFunction(() => globalThis.history.state?.klaxonLayer === undefined);
  await openRow(page, 'workspaces', 'Workspaces');
  await page.goBack();
  await title(page, 'Settings').waitFor();
});

test('a connection page shows that provider, and the other pages show their sections in full', async t => {
  const page = await open(t);
  await row(page, 'outlook').getByText('Sign in again to keep syncing').waitFor();
  const back = page.getByRole('button', { name: 'Back to Settings' });
  const connectionTitles = () => page.locator('article:visible h3').allTextContents();

  await openRow(page, 'linear', 'Linear');
  assert.deepEqual(await connectionTitles(), ['Linear · ion-0001']);
  assert.equal(await page.locator('.kp-title p').getAttribute('data-tone'), 'success');
  assert.notEqual(await page.locator('.kp-title p').evaluate(line => globalThis.getComputedStyle(line).color),
    await page.locator('.settings-back span').evaluate(crumb => globalThis.getComputedStyle(crumb).color));
  await page.getByRole('button', { name: 'Sync details' }).click();
  await page.getByRole('group', { name: 'Linear team OPS' }).waitFor();
  await page.getByText('Last successful sync').waitFor();
  assert.equal(await overflow(page), 390);
  assert.deepEqual(await smallTargets(page), []);
  // A field fills its card: 16px page gutter and 12px card padding on each side, then the 12px of its tinted block.
  assert.deepEqual(await page.getByRole('combobox', { name: 'Automatic refresh for Linear team ENG' }).boundingBox()
    .then(box => [box.x, box.width, box.height]), [40, 310, 44]);
  await shots(page, 'settings-phone-connections');
  await back.click();

  // Sync details stay open on Linear's row while another provider is on screen.
  await openRow(page, 'outlook', 'Outlook calendar');
  assert.deepEqual(await connectionTitles(), ['Outlook · ion-0001']);
  assert.equal(await page.locator('.kp-title p').getAttribute('data-tone'), 'warning');
  await page.getByRole('button', { name: 'Sign in with Microsoft' }).waitFor();
  assert.equal(await page.getByRole('group', { name: 'Linear team OPS' }).isHidden(), true);
  await page.getByRole('button', { name: 'Add connection' }).click();
  await page.getByRole('heading', { level: 3, name: 'Connection consent' }).waitFor();
  assert.equal(await overflow(page), 390);
  assert.deepEqual(await smallTargets(page), []);
  await shots(page, 'settings-phone-connections-outlook');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await back.click();

  await openRow(page, 'autonomy', 'What Dot may do on its own');
  await shots(page, 'settings-phone-autonomy');
  await page.getByRole('button', { name: 'Edit planning policy' }).click();
  await page.getByRole('combobox', { name: 'Plan application' }).waitFor();
  assert.deepEqual(await page.getByRole('combobox', { name: 'Plan application' }).boundingBox().then(box => [box.x, box.width, box.height]), [28, 334, 44]);
  assert.equal(await overflow(page), 390);
  assert.deepEqual(await smallTargets(page), []);
  await shots(page, 'settings-phone-autonomy-edit');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await back.click();

  await openRow(page, 'agents', 'Agent access');
  await page.getByText('Dot on the laptop').waitFor();
  // The main action is filled with the accent colour; the others are outlines 36px tall.
  const issue = page.getByRole('button', { name: 'Issue credential' });
  const revoke = page.getByRole('button', { name: 'Revoke Dot on the laptop' });
  const colours = locator => locator.evaluate(element => {
    const style = globalThis.getComputedStyle(element);
    return [style.backgroundColor, style.height, style.borderRadius];
  });
  const accent = await page.locator('.planner-shell').evaluate(element => {
    const probe = globalThis.document.createElement('i');
    probe.style.color = 'var(--planner-accent)';
    element.append(probe);
    const colour = globalThis.getComputedStyle(probe).color;
    probe.remove();
    return colour;
  });
  assert.deepEqual(await colours(issue), [accent, '36px', '8px']);
  assert.deepEqual(await colours(revoke), ['rgba(0, 0, 0, 0)', '36px', '8px']);
  assert.equal(await overflow(page), 390);
  await shots(page, 'settings-phone-agents');
  await back.click();

  await openRow(page, 'workspaces', 'Workspaces');
  await page.getByRole('button', { name: 'Manage startup workspace' }).click();
  await page.getByText('This workspace opens at startup.').waitFor();
  await page.getByRole('button', { name: 'Browse workspaces' }).click();
  await page.getByRole('link', { name: 'Review import results' }).waitFor();
  assert.equal(await overflow(page), 390);
  assert.deepEqual(await smallTargets(page), []);
  await shots(page, 'settings-phone-workspaces');
  await back.click();

  await openRow(page, 'backup', 'Backup and restore');
  await page.getByRole('heading', { level: 3, name: 'Restore a workspace' }).waitFor();
  await shots(page, 'settings-phone-backup');
  await back.click();

  await openRow(page, 'import', 'Import from Klaxon 1');
  await page.getByRole('button', { name: 'Find unfinished rehearsals' }).waitFor();
  await shots(page, 'settings-phone-import');
});

test('what is typed on one page is still there after a visit to the list and to another page', async t => {
  const page = await open(t);
  await row(page, 'outlook').getByText('Sign in again to keep syncing').waitFor();
  const back = page.getByRole('button', { name: 'Back to Settings' });

  await openRow(page, 'autonomy', 'What Dot may do on its own');
  await page.getByRole('button', { name: 'Edit planning policy' }).click();
  const application = page.getByRole('combobox', { name: 'Plan application' });
  await application.selectOption('automatic');
  await page.getByRole('searchbox', { name: 'Exclude individual tasks' }).fill('parking');
  await settled(page, 'Dirty', 'yes');
  await back.click();
  await title(page, 'Settings').waitFor();
  // The saved policy still shows on the list, and the page still counts as unsaved.
  assert.equal(await row(page, 'autonomy').locator('.kp-sub').textContent(), 'Asks before changing your plan');
  assert.equal(await output(page, 'Dirty'), 'yes');

  // A second draft, on another page.
  await openRow(page, 'github', 'GitHub');
  await page.getByRole('button', { name: 'Add connection' }).click();
  await page.getByRole('textbox', { name: 'Account ID' }).fill('octocat');
  await back.click();
  await openRow(page, 'linear', 'Linear');
  assert.equal(await page.getByRole('textbox', { name: 'Account ID' }).inputValue(), 'octocat');
  await back.click();

  await openRow(page, 'autonomy', 'What Dot may do on its own');
  assert.equal(await application.inputValue(), 'automatic');
  assert.equal(await page.getByRole('searchbox', { name: 'Exclude individual tasks' }).inputValue(), 'parking');
  await page.getByRole('button', { name: 'Save planning policy' }).click();
  await page.getByText('Planning policy saved.').waitFor();
  const sent = JSON.parse(await output(page, 'Mutations'));
  assert.deepEqual(sent.map(entry => [entry.name, entry.args.policy.planApplication]), [['autonomy:update', 'automatic']]);
  // The list follows the saved policy; the consent draft still counts as unsaved.
  await back.click();
  await row(page, 'autonomy').getByText('Applies plans on its own, in set hours').waitFor();
  assert.equal(await output(page, 'Dirty'), 'yes');
});

test('a request from another screen opens its page once', async t => {
  const page = await open(t);
  await page.evaluate(() => globalThis.fixture.request('autonomy'));
  await title(page, 'What Dot may do on its own').waitFor();
  await page.waitForFunction(() => globalThis.document.activeElement?.id === 'settings-heading');
  assert.equal(await page.evaluate(() => globalThis.fixture.pending()), undefined);
  assert.deepEqual(await page.getByRole('heading', { level: 2 }).allTextContents(), ['Planning autonomy']);
  await page.getByRole('button', { name: 'Back to Settings' }).click();
  await title(page, 'Settings').waitFor();
  assert.equal(await focused(row(page, 'autonomy')), true);

  // Asked for without a provider, Connections shows all three.
  await page.evaluate(() => globalThis.fixture.request('connections'));
  await title(page, 'Connections').waitFor();
  assert.deepEqual(await page.locator('article:visible h3').allTextContents(), ['Linear · ion-0001', 'GitHub · ion-0001', 'Outlook · ion-0001']);
  await page.getByRole('button', { name: 'Back to Settings' }).click();
  assert.equal(await focused(row(page, 'linear')), true);
});

test('the app’s sign-out control sits beside the version, with its confirmation on the line below', async t => {
  const page = await open(t);
  const signOut = page.getByRole('button', { name: 'Sign out', exact: true });
  await signOut.click();
  const confirm = page.locator('.account-confirm');
  await confirm.getByText('Sign out of this workspace?').waitFor();
  // The button keeps its place on the version's line; the question takes the full width under it.
  assert.deepEqual(await signOut.boundingBox().then(box => [Math.round(box.x + box.width), box.y, box.height]), [374, 775, 36]);
  assert.deepEqual(await confirm.boundingBox().then(box => [box.x, box.y, box.width]), [16, 819, 358]);
  assert.deepEqual(await smallTargets(page), []);
  assert.equal(await overflow(page), 390);
  await shots(page, 'settings-phone-sign-out');
  await confirm.getByRole('button', { name: 'Stay signed in' }).click();
  assert.equal(await confirm.count(), 0);
  assert.equal(await signOut.isEnabled(), true);
});

test('Activity is a link, not a page inside Settings', async t => {
  const page = await open(t);
  const activity = page.getByRole('link', { name: 'Activity', exact: true });
  assert.deepEqual(await activity.boundingBox().then(box => [box.x, box.width, box.height]), [16, 358, 52]);
  await activity.click();
  assert.equal(await page.evaluate(() => globalThis.location.hash), '#/activity');
  await title(page, 'Settings').waitFor();
});

test('each row says only what is known: other states, nothing set up, failed reads, a signed-out session', async t => {
  const mixed = await open(t, 'mixed');
  await row(mixed, 'agents').getByText('No active credentials').waitFor();
  assert.deepEqual((await rows(mixed)).slice(0, 8), [
    ['Linear', 'Paused', ''],
    ['GitHub', 'Sign in to finish connecting', 'warning'],
    ['Outlook calendar', 'Connected · 1 calendar', 'success'],
    ['Google Calendar', 'Not connected', ''],
    ['What Dot may do on its own', 'Applies plans on its own, in set hours', ''],
    ['Agent access', 'No active credentials', ''],
    ['Tags', 'code, hw', ''],
    ['Workspaces', 'Personal', ''],
  ]);

  const empty = await open(t, 'empty', '&name=Team%20workspace');
  await row(empty, 'agents').getByText('No credentials').waitFor();
  assert.deepEqual((await rows(empty)).slice(0, 8), [
    ['Linear', 'Not connected', ''], ['GitHub', 'Not connected', ''], ['Outlook calendar', 'Not connected', ''],
    ['Google Calendar', 'Not connected', ''],
    ['What Dot may do on its own', 'Applies plans on its own', ''],
    ['Agent access', 'No credentials', ''],
    ['Tags', 'None yet', ''],
    ['Workspaces', 'Team workspace', ''],
  ]);
  // A workspace already named "… workspace" is not called "… workspace workspace"; no version means no number.
  assert.equal(await empty.locator('.kp-title p').textContent(), 'Team workspace');
  assert.equal(await empty.locator('.settings-version').textContent(), 'Klaxon Planner');
  await openRow(empty, 'github', 'GitHub');
  assert.equal(await empty.locator('.kp-title p').textContent(), 'Not connected');
  await empty.getByText('No connections on this page.').waitFor();

  // A read that fails leaves its row without a status; the rows still open their pages.
  const failed = await open(t, 'failed');
  await failed.waitForFunction(() => globalThis.fixture.reads.length >= 7);
  await failed.getByRole('heading', { level: 1, name: 'Settings' }).click();
  assert.deepEqual(await rows(failed), [
    ['Linear', '', ''], ['GitHub', '', ''], ['Outlook calendar', '', ''], ['Google Calendar', '', ''],
    ['What Dot may do on its own', '', ''], ['Agent access', '', ''], ['Tags', '', ''],
    ['Workspaces', 'Personal', ''],
    ['Activity', 'Recent changes, with undo', ''],
    ['Backup and restore', 'Export this workspace or restore one', ''],
    ['Import from Klaxon 1', 'Rehearse and review an import', ''],
  ]);
  assert.equal(await row(failed, 'linear').getAttribute('aria-describedby'), null);
  assert.equal(await output(failed, 'Signed out'), 'no');
  await openRow(failed, 'agents', 'Agent access');
  await failed.getByText('Could not load agent credentials.').waitFor();
  assert.equal(await failed.locator('.kp-title p').count(), 0);

  const signedOut = await open(t, 'signed-out');
  await settled(signedOut, 'Signed out', 'yes');
});

test('a rehearsal workspace shows its import review in place of the import page', async t => {
  const page = await open(t, 'legacy');
  assert.deepEqual((await rows(page)).at(-1), ['Import review', 'Move it into your planner, or check what came in', '']);
  await openRow(page, 'import', 'Import review');
  assert.deepEqual(await page.getByRole('heading', { level: 2 }).allTextContents(), ['Move into my planner', 'Legacy import review']);
  await page.getByRole('button', { name: 'Review import results' }).click();
  await page.getByRole('table', { name: 'Import counts by table' }).waitFor();
  await page.getByRole('button', { name: 'Show held records' }).click();
  await page.getByRole('table', { name: 'Held records' }).waitFor();
  // A wide table scrolls inside its card; the page itself does not.
  assert.equal(await overflow(page), 390);
  assert.deepEqual(await smallTargets(page), []);
  await shots(page, 'settings-phone-import-review');
});

test('a locked page still opens every row and changes nothing', async t => {
  const page = await open(t, 'read-only');
  await row(page, 'outlook').getByText('Sign in again to keep syncing').waitFor();
  await openRow(page, 'autonomy', 'What Dot may do on its own');
  assert.equal(await page.getByRole('button', { name: 'Edit planning policy' }).isDisabled(), true);
  await page.getByRole('button', { name: 'Back to Settings' }).click();
  await openRow(page, 'agents', 'Agent access');
  assert.equal(await page.getByRole('button', { name: 'Issue credential' }).isDisabled(), true);
  assert.equal(await output(page, 'Mutations'), '[]');
});

test('with nothing connected, the Linear and GitHub pages lead with a one-step connect and Outlook keeps the form', async t => {
  const page = await open(t, 'empty');
  await openRow(page, 'linear', 'Linear');
  const connectLinear = page.getByRole('button', { name: 'Connect Linear', exact: true });
  await connectLinear.waitFor();
  // Each provider's page offers its own connect only.
  assert.equal(await page.getByRole('button', { name: 'Connect GitHub', exact: true }).isVisible(), false);
  await connectLinear.click();
  await page.getByLabel('Linear API key', { exact: true }).waitFor();
  assert.deepEqual(await smallTargets(page), []);
  assert.equal(await overflow(page), 390);
  await shots(page, 'settings-phone-connect-linear');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Back to Settings', exact: true }).click();

  await openRow(page, 'github', 'GitHub');
  await page.getByRole('button', { name: 'Connect GitHub', exact: true }).click();
  await page.getByLabel('GitHub personal access token', { exact: true }).waitFor();
  assert.equal(await overflow(page), 390);
  await shots(page, 'settings-phone-connect-github');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Back to Settings', exact: true }).click();

  await openRow(page, 'outlook', 'Outlook calendar');
  assert.equal(await page.getByRole('button', { name: /^Connect (Linear|GitHub)$/ }).filter({ visible: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Add connection', exact: true }).isVisible(), true);
});

test('the Tags page lists each tag in its colour, ready to rename, recolour or delete', async t => {
  const page = await open(t);
  await row(page, 'tags').getByText('code, hw').waitFor();
  await openRow(page, 'tags', 'Tags');
  const list = page.getByRole('list', { name: 'Tags' });
  assert.deepEqual(await list.locator('.tag-settings-swatch').evaluateAll(dots => dots.map(dot => dot.dataset.tagColor)), ['blue', 'red']);
  assert.deepEqual(await list.getByRole('combobox').evaluateAll(selects => selects.map(select => select.value)), ['blue', 'red']);
  // Each tag fits on one line at phone width: its colour, name, colour choice and delete.
  const rows = await list.getByRole('listitem').evaluateAll(items => items.map(item => Math.round(item.getBoundingClientRect().height)));
  assert.ok(rows.every(height => height <= 44), `rows wrap: ${rows}`);
  assert.deepEqual(await smallTargets(page), []);
  assert.equal(await overflow(page), 390);
  assert.equal(await page.getByRole('textbox', { name: 'Name of hw' }).inputValue(), 'hw');
  await page.getByRole('button', { name: 'Delete hw' }).click();
  await page.getByRole('group', { name: 'Delete hw?' }).getByText('Remove from every task?').waitFor();
  await page.getByRole('button', { name: 'Keep' }).click();
  await page.getByRole('textbox', { name: 'New tag' }).fill('school');
  await shots(page, 'settings-phone-tags');
});
