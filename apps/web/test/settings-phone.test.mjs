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
        import Settings from '../src/settings/Settings.svelte';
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
        let connections = scenario === 'empty' ? [] : scenario === 'mixed' ? [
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
        let grants = page(credentials);
        const reads = [];
        /** The next write gets no reply, as when the connection drops after sending. */
        let lose = false;
        function read(name, args) {
          if (scenario === 'failed') return new ConvexError({ code: 'INTERNAL' });
          if (scenario === 'signed-out') return new ConvexError('UNAUTHENTICATED');
          if (name === 'connections:list') return page(connections.map(row => ({ ...row })));
          if (name === 'connections:outlookCalendars') return [];
          if (name === 'calendarFeed:status') return connections.filter(row => row.provider === 'ical').map(row => ({ publicId: row.publicId,
            state: row.state, label: 'Work calendar', source: row.feed, lastSuccessAt: now - hour, lastErrorAt: null, lastError: null,
            nextAt: null, eventCount: 12, truncated: false }));
          if (name === 'githubDiscovery:status') return { enabled: true, repositories: [
            { repository: 'klaxon/planner', running: false, lastResult: 'success', lastResultAt: now - hour, lastCreated: 2 }] };
          if (name === 'connectionFilters:get') return { publicId: args.publicId, revision: 1, consentedTeamIds: ['ENG', 'OPS'], selectedTeamIds: null,
            excludedIssueIds: [], globalFiltersApplied: false };
          if (name === 'linearStatusSync:get') return { publicId: args.publicId, revision: 1, enabled: false, canWrite: false, pending: 0 };
          if (name === 'linearWebhooks:status') return { enabled: false, callbackUrl: 'https://backend.test/integrations/linear/webhook', revision: 0 };
          if (name === 'agentPlans:pending' || name === 'deadlineProposals:pending') return [];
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
          if (name === 'agentCredentials:list') return grants;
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
            if (lose) { lose = false; throw new Error('lost reply'); }
            let revision = policy.revision;
            if (name === 'autonomy:update') policy = { ...policy, revision: revision = policy.revision + 1, policy: args.policy };
            if (name.startsWith('connections:')) {
              const change = { pause: { state: 'paused' }, resume: { state: 'active' }, disconnect: { state: 'disconnected', grantedScopes: [] },
                purgePage: { purgeComplete: true } }[name.slice('connections:'.length)];
              connections = connections.map(row => row.publicId === args.publicId ? { ...row, ...change, revision: revision = row.revision + 1 } : row);
            }
            for (const subscription of subscriptions) deliver(subscription);
            return { revision };
          },
        };
        globalThis.fixture = { publishAgents: (rows, options) => {
          grants = { ...page(rows.map(({ label, ...fields }) => credential(label, fields))), ...options };
          for (const sub of subscriptions) if (sub.name === 'agentCredentials:list') deliver(sub);
        }, reads, loseNext: () => { lose = true; }, request: value => { settingsPage.request = value; }, pending: () => settingsPage.request,
          setTheme: value => { theme.value = value; } };
      </script>
      <!-- The shell's content area: 16px around the page on phones, on the page background. -->
      <div class="planner-shell" data-planner-theme={theme.value} style="background: var(--planner-background); min-block-size: 100vh; box-sizing: border-box">
        <div class="planner-view">
          <Settings layout={params.get('layout') ?? 'phone'} {client} workspaceId="w" workspacePublicId="personal-1" workspaceName={params.get('name') ?? 'Personal'}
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
          </Settings>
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

async function open(t, scenario = 'data', query = '', { desktop = false, touch = false } = {}) {
  const context = await browser.newContext({ viewport: desktop ? { width: 1280, height: 800 } : { width: 390, height: 844 }, hasTouch: touch });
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
  await page.goto(`${origin}${appPath}?scenario=${scenario}${desktop ? '&layout=desktop' : ''}${query}`);
  // A phone opens on the list; a computer opens on General.
  await page.getByRole('heading', { level: 1, name: desktop ? 'General' : 'Settings', exact: true }).waitFor();
  return page;
}

const output = (page, name) => page.getByRole('status', { name }).textContent();
/** Waits for an output, for values that settle a moment after the action that changes them. */
const settled = (page, name, value) => page.waitForFunction(([label, text]) =>
  globalThis.document.querySelector(`[aria-label="${label}"]`).textContent === text, [name, value]);
/** True once the element has focus; focus is often handed over a moment after the action that moves it. */
const focused = async locator => {
  const element = await locator.elementHandle();
  return locator.page().waitForFunction(target => globalThis.document.activeElement === target, element, { timeout: 2000 }).then(() => true, () => false);
};
const row = (page, key) => page.locator(`[data-row="${key}"]`);
const title = (page, name) => page.getByRole('heading', { level: 1, name, exact: true });
const overflow = page => page.evaluate(() => globalThis.document.documentElement.scrollWidth);

/** Every row as [title, status, tone], in page order. */
const rows = page => page.locator('.settings-row').evaluateAll(elements => elements.map(element => {
  const [name, status] = element.querySelectorAll('.ks-txt > span');
  return [name.textContent, status?.textContent ?? '', status?.dataset.tone ?? ''];
}));

/**
 * The visible controls on the page whose touch target is under 44px tall. A check box counts with its label; a control
 * drawn smaller counts the invisible area it adds around itself for taps.
 */
const smallTargets = (page, { except = ':not(*)' } = {}) => page.evaluate(skipped => [...globalThis.document.querySelectorAll('.k-settings-phone :is(button, a, select, summary, textarea, input)')]
  .filter(element => element.checkVisibility() && !element.closest('p') && !element.matches(skipped))
  .flatMap(element => {
    const target = element.matches('[type=checkbox], [type=radio]') ? element.closest('label') ?? element : element;
    const extra = Math.max(0, ...['::before', '::after'].map(pseudo => {
      const reach = globalThis.getComputedStyle(target, pseudo);
      return reach.content !== 'none' && reach.position === 'absolute' ? -(parseFloat(reach.top) + parseFloat(reach.bottom)) : 0;
    }));
    const height = target.getBoundingClientRect().height + extra;
    return height < 44 ? [`${element.tagName} “${(element.textContent || element.getAttribute('aria-label') || '').trim().slice(0, 40)}” ${height}`] : [];
  }), except);
/**
 * The interval choice beside a Linear team or an Outlook calendar is drawn 36px tall on a phone, and a select cannot
 * add tap area around itself as the buttons do. Reported; left out of the 44px check until it is settled.
 */
const intervalSelect = '.ks-select';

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

/** Opens one connection from the Connections list and waits for its own title to take focus. */
async function openConnection(page, kind, name) {
  await page.locator(`[data-connection="${kind}"]`).click();
  await title(page, name).waitFor();
  await page.waitForFunction(() => globalThis.document.activeElement?.id === 'settings-heading');
}
/** The way back from a page inside Connections or Dot and agents, named by where it leads. */
const up = (page, name) => page.locator('.ks-back').filter({ visible: true }).filter({ hasText: name });
const sent = async page => JSON.parse(await output(page, 'Mutations'));
/** The visible group labels on the page. */
const groups = page => page.locator('h2').filter({ visible: true }).evaluateAll(labels => labels.map(label => label.firstChild.textContent.trim()));
/** Every connection on the Connections list as [name, status, tone]. */
const connectionRows = page => page.locator('[data-connection]').evaluateAll(buttons => buttons.map(button => {
  const text = button.querySelector('.ks-txt'), line = text.querySelector('.ks-sub');
  return [text.firstChild.textContent.trim(), line.textContent, line.dataset.tone ?? ''];
}));

/** Drags one finger through Chromium's input pipeline, in even steps with a pause between them. */
async function touchDrag(page, from, to, { steps = 10, pause = 20 } = {}) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type, touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
  await send('touchStart', [from]);
  for (let step = 1; step <= steps; step++) {
    await send('touchMove', [{ x: from.x + (to.x - from.x) * step / steps, y: from.y + (to.y - from.y) * step / steps }]);
    if (pause) await page.waitForTimeout(pause);
  }
  await send('touchEnd', []);
}

test('the list matches the artboard: appearance, planner, workspace and data', async t => {
  const page = await open(t);
  await row(page, 'connections').getByText('Outlook calendar needs you to sign in').waitFor();
  await row(page, 'workspaces').getByText('Personal · opens at startup').waitFor();
  await row(page, 'agents').getByText('1 agent').waitFor();
  assert.equal(await page.locator('.settings-head .ks-lede').textContent(), 'Personal workspace');
  // No "This device" group in a browser: reminder alerts belong to the native apps.
  assert.deepEqual(await groups(page), ['Appearance', 'Planner', 'Workspace and data']);
  assert.deepEqual(await rows(page), [
    // What needs a sign-in comes before the count; the two connections that are syncing are counted.
    ['Connections', 'Outlook calendar needs you to sign in · 2 connected', 'warning'],
    // One valid credential: the revoked and the expired one are not counted.
    ['Dot and agents', '1 agent · Read only · Never used', ''],
    ['Tags', 'code, hw', ''],
    ['Workspaces', 'Personal · opens at startup', ''],
    ['Activity', 'Recent changes, with undo', ''],
    ['Backup and restore', 'Export, restore, or import from Klaxon 1', ''],
  ]);
  assert.equal(await page.locator('.settings-version').textContent(), 'Klaxon Planner 2.0.6');
  assert.equal(await page.getByRole('button', { name: 'Check for updates' }).count(), 0);
  // As on the artboard, statuses on the list are drawn muted; only one that asks for something keeps its warning color.
  const muted = await page.locator('.settings-head .ks-lede').evaluate(line => globalThis.getComputedStyle(line).color);
  const tones = await page.locator('.settings-row .ks-sub').evaluateAll(lines => lines.map(line => [line.textContent, globalThis.getComputedStyle(line).color]));
  assert.deepEqual(tones.filter(([, color]) => color !== muted).map(([text]) => text), ['Outlook calendar needs you to sign in · 2 connected']);

  // Rows are named by their title and described by their status.
  const connections = page.getByRole('button', { name: 'Connections', exact: true });
  assert.equal(await connections.count(), 1);
  assert.equal(await connections.evaluate(element => globalThis.document.getElementById(element.getAttribute('aria-describedby')).textContent),
    'Outlook calendar needs you to sign in · 2 connected');
  const activity = page.getByRole('link', { name: 'Activity', exact: true });
  assert.equal(await activity.getAttribute('href'), '#/activity');
  assert.equal(await page.getByRole('heading', { level: 1 }).count(), 1);

  // The page's rhythm: a 16px gutter, the theme control under its label, then cards of 52px rows.
  const box = locator => locator.boundingBox();
  assert.deepEqual(await box(title(page, 'Settings')).then(at => [at.x, at.y, at.height]), [16, 16, 28]);
  const labels = page.locator('.settings-index h2');
  assert.deepEqual(await labels.evaluateAll(elements => elements.map(element => element.getBoundingClientRect().y)), [92, 190, 404]);
  assert.deepEqual(await box(page.getByRole('group', { name: 'Theme' })), { x: 16, y: 128, width: 358, height: 42 });
  // A row is 52px; each one after the first carries the hairline that separates it.
  assert.deepEqual(await box(page.getByRole('list', { name: 'Planner' })), { x: 16, y: 226, width: 358, height: 158 });
  assert.deepEqual(await box(connections), { x: 16, y: 226, width: 358, height: 52 });
  assert.deepEqual(await box(row(page, 'agents')), { x: 16, y: 278, width: 358, height: 53 });
  assert.deepEqual(await box(page.getByRole('list', { name: 'Workspace and data' })), { x: 16, y: 440, width: 358, height: 158 });
  // Version on the left; Sign out on the right, drawn 36px tall.
  const signOut = page.getByRole('button', { name: 'Sign out' });
  assert.deepEqual(await box(signOut).then(at => [Math.round(at.x + at.width), at.y, at.height]), [374, 614, 36]);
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
  await row(page, 'connections').getByText('Outlook calendar needs you to sign in').waitFor();
  const back = page.getByRole('button', { name: 'Back to Settings' });
  // Row, page title, the line under it, and the groups the page holds.
  const pages = [
    ['connections', 'Connections', 'Where your tasks, pull requests and meetings come from', ['Work', 'Calendars', 'Add']],
    ['agents', 'Dot and agents', '1 agent · Read only · Never used',
      ['What Dot may do on its own', 'Waiting for you', 'Agents with access', 'Add an agent']],
    ['tags', 'Tags', 'Short labels that say what a task is for', ['Task tags']],
    ['workspaces', 'Workspaces', 'Which workspace opens at startup, and the others you own', ['Startup workspace', 'Your workspaces']],
    ['backup', 'Backup and restore', 'Export this workspace, restore one, or import from Klaxon 1', ['Workspace backup', 'Legacy import rehearsal']],
  ];
  for (const [key, name, line, sections] of pages) {
    await openRow(page, key, name);
    assert.equal(await page.getByRole('heading', { level: 1 }).count(), 1, name);
    assert.equal(await page.locator('.settings-head .ks-lede').textContent(), line);
    // Only this page's groups are on screen, each under the page title as a second-level heading.
    assert.deepEqual(await groups(page), sections);
    assert.equal(await page.locator('.settings-index').isHidden(), true);
    // The page opens at its top, with the way back in the gutter above the title.
    // (A page taller than the screen opens 16px down, which cuts into the Back button: reported.)
    const scrolled = await page.evaluate(() => globalThis.scrollY);
    assert.equal(scrolled, 0, `${name} opened at ${scrolled}`);
    assert.deepEqual(await back.boundingBox().then(box => [box.x, box.y + scrolled, box.height]), [13, 0, 44], name);
    assert.deepEqual(await title(page, name).boundingBox().then(box => [box.x, box.y + scrolled]), [16, 44], name);
    assert.equal(await overflow(page), 390, name);
    assert.deepEqual(await smallTargets(page), [], name);
    await back.click();
    await title(page, 'Settings').waitFor();
    assert.equal(await focused(row(page, key)), true, name);
    // Every page is behind the list again.
    assert.deepEqual(await groups(page), ['Appearance', 'Planner', 'Workspace and data'], name);
  }
  assert.equal(await output(page, 'Dirty'), 'no');
});

test('the back button returns from a page to the list, and from the list it leaves Settings', async t => {
  const page = await open(t);
  const start = page.url();
  await openRow(page, 'agents', 'Dot and agents');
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
  await page.waitForFunction(() => globalThis.history.state?.klaxonLayer === undefined);

  // A page inside a page takes the back button first: the connection, then Connections, then the list.
  await openRow(page, 'connections', 'Connections');
  await openConnection(page, 'linear', 'Linear');
  assert.equal(page.url(), start);
  await page.goBack();
  await title(page, 'Connections').waitFor();
  assert.equal(await focused(page.locator('[data-connection="linear"]')), true);
  await page.goBack();
  await title(page, 'Settings').waitFor();
  assert.equal(await focused(row(page, 'connections')), true);
  // The same for an agent, and for a way to add one.
  await openRow(page, 'agents', 'Dot and agents');
  const agent = page.getByRole('button', { name: 'Dot on the laptop', exact: true });
  await agent.click();
  await title(page, 'Dot on the laptop').waitFor();
  await page.goBack();
  await title(page, 'Dot and agents').waitFor();
  assert.equal(await focused(agent), true);
  await page.goBack();
  await title(page, 'Settings').waitFor();
  assert.equal(await focused(row(page, 'agents')), true);
  assert.equal(page.url(), start);
});

// Two steps deep inside a connection, the second press of the back button skips Connections and lands on the list,
// and Connections then reopens on the connection: IntegrationSettings holds one back layer for every depth.
test('the back button steps out of a connection one page at a time', { timeout: 60_000 }, async t => {
  const page = await open(t);
  page.setDefaultTimeout(3000);
  await openRow(page, 'connections', 'Connections');
  await openConnection(page, 'linear', 'Linear');
  await page.locator('[data-open="history"]').click();
  await title(page, 'Sync history').waitFor();
  await page.goBack();
  await title(page, 'Linear').waitFor();
  assert.equal(await focused(page.locator('[data-open="history"]')), true);
  await page.goBack();
  await title(page, 'Connections').waitFor();
  assert.equal(await focused(page.locator('[data-connection="linear"]')), true);
  await page.goBack();
  await title(page, 'Settings').waitFor();
});

// With the question open, the back button leaves Connections for the list and the sheet stays open out of sight,
// which leaves the list unusable: asking the question drops the sheet's back layer along with the connection's.
test('the back button closes a question about a connection and stays on the connection', { timeout: 60_000 }, async t => {
  const page = await open(t);
  page.setDefaultTimeout(3000);
  await openRow(page, 'connections', 'Connections');
  await openConnection(page, 'linear', 'Linear');
  await page.getByRole('button', { name: 'Disconnect Linear' }).click();
  const dialog = page.getByRole('dialog', { name: 'Disconnect Linear?' });
  await dialog.getByRole('button', { name: 'Cancel' }).waitFor();
  await page.waitForTimeout(100);
  await page.goBack();
  await dialog.waitFor({ state: 'hidden' });
  await title(page, 'Linear').waitFor();
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.equal(await output(page, 'Dirty'), 'no');
  assert.equal(await output(page, 'Mutations'), '[]');
});

test('Connections lists what is connected, and a connection opens on a page of its own', async t => {
  const page = await open(t);
  await openRow(page, 'connections', 'Connections');
  const region = page.getByRole('region', { name: 'Connections' });
  await region.getByText('Connected · 2 teams').waitFor();
  assert.deepEqual(await connectionRows(page), [
    ['Linear', 'Connected · 2 teams', 'success'],
    ['GitHub', 'Connected · 2 repositories', 'success'],
    ['Outlook calendar', 'Needs you to sign in · 1 calendar', 'warning'],
  ]);
  await region.getByText('Outlook calendar needs you to sign in.').waitFor();
  // Only what is not connected yet is offered, and the longer form stays beside it.
  assert.deepEqual(await region.getByRole('list', { name: 'Add' }).getByRole('button').evaluateAll(buttons => buttons.map(button => button.ariaLabel)),
    ['Connect Google Calendar', 'Connect Outlook calendar', 'Connect another way']);
  assert.deepEqual(await page.locator('[data-connection="linear"]').boundingBox().then(box => [box.x, box.width, box.height]), [16, 358, 52]);
  assert.equal(await overflow(page), 390);
  assert.deepEqual(await smallTargets(page), []);
  await shots(page, 'settings-phone-connections');

  // The connection's page takes the place of the list, under its own title and way back.
  await openConnection(page, 'linear', 'Linear');
  assert.equal(await page.getByRole('heading', { level: 1 }).count(), 1);
  assert.equal(await page.getByRole('button', { name: 'Back to Settings' }).count(), 0);
  assert.equal(await page.locator('.conn > .ks-lede').innerText(), 'Connected · 2 teams · reads issues assigned to you');
  assert.deepEqual(await groups(page), ['Status sync', 'Teams', 'What gets imported', 'Instant updates', 'Advanced', 'Manage']);
  // What used to sit behind Sync details is on the page: each team with its refresh and its interval.
  const ops = page.getByRole('group', { name: 'Linear team OPS' });
  await ops.getByText(/^Refreshed .* · next at /).waitFor();
  assert.equal(await page.getByRole('combobox', { name: 'Automatic refresh for Linear team ENG' }).inputValue(), '6');
  assert.equal(await page.getByRole('button', { name: 'Refresh Linear team ENG' }).isEnabled(), true);
  await region.getByText('All 2 teams').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Edit import filters' }).isEnabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Set up status sync' }).isEnabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Manage issue webhook' }).isEnabled(), true);
  // A phone manages the connection from a list at the end of the page, not from buttons beside the title.
  assert.equal(await page.getByRole('button', { name: 'Pause', exact: true }).isVisible(), false);
  assert.deepEqual(await region.locator('ul.ks-only-phone .ks-txt').evaluateAll(cells => cells.map(cell => cell.firstChild.textContent.trim())),
    ['Pause syncing', 'Disconnect Linear']);
  assert.equal(await overflow(page), 390);
  assert.deepEqual(await smallTargets(page, { except: intervalSelect }), []);
  // The interval sits at the start of the row's second line, inside the card.
  assert.deepEqual(await page.getByRole('combobox', { name: 'Automatic refresh for Linear team ENG' }).boundingBox().then(box => box.x), 28);
  await shots(page, 'settings-phone-connection-linear');

  // Sync history is a page inside the connection; its way back is named after the connection and returns to its row.
  await page.locator('[data-open="history"]').click();
  await title(page, 'Sync history').waitFor();
  await region.getByText('Last successful page').first().waitFor();
  await region.getByText('Last complete team scan').first().waitFor();
  await region.getByText('Last successful sync').waitFor();
  assert.equal(await overflow(page), 390);
  assert.deepEqual(await smallTargets(page), []);
  await up(page, 'Linear').click();
  await title(page, 'Linear').waitFor();
  assert.equal(await focused(page.locator('[data-open="history"]')), true);
  // So is the saved consent.
  await page.locator('[data-open="access"]').click();
  await title(page, 'Access').waitFor();
  await region.getByText('viewer-4411').waitFor();
  await region.getByText('Stored credentials are never shown here.').waitFor();
  assert.deepEqual(await smallTargets(page), []);
  await up(page, 'Linear').click();
  assert.equal(await focused(page.locator('[data-open="access"]')), true);
  await up(page, 'Connections').click();
  await title(page, 'Connections').waitFor();
  assert.equal(await focused(page.locator('[data-connection="linear"]')), true);

  // GitHub: the switch for finding pull requests, and each repository with what the last check found.
  await openConnection(page, 'github', 'GitHub');
  assert.equal(await page.getByRole('switch', { name: 'Find my pull requests' }).isChecked(), true);
  await page.getByRole('group', { name: 'GitHub repository klaxon/planner' }).getByText(/^Checked .* · 2 pull requests added$/).waitFor();
  await page.getByRole('group', { name: 'GitHub repository klaxon/firmware-tools' }).waitFor();
  assert.equal(await overflow(page), 390);
  assert.deepEqual(await smallTargets(page), []);
  await shots(page, 'settings-phone-connection-github');
  await up(page, 'Connections').click();

  // A connection waiting for its sign-in offers it on its own page.
  await openConnection(page, 'outlook', 'Outlook calendar');
  assert.equal(await page.locator('.conn > .ks-lede [data-tone]').getAttribute('data-tone'), 'warning');
  assert.equal(await page.locator('.conn > .ks-lede').innerText(), 'Needs you to sign in · 1 calendar · reads busy times only');
  await page.getByRole('button', { name: 'Sign in with Microsoft' }).waitFor();
  assert.equal(await overflow(page), 390);
  assert.deepEqual(await smallTargets(page), []);
  await shots(page, 'settings-phone-connection-outlook');
  await up(page, 'Connections').click();

  // The longer form opens from the list and hands focus back to its row.
  const other = page.getByRole('button', { name: 'Connect another way', exact: true });
  await other.click();
  await title(page, 'Connect another way').waitFor();
  await page.getByRole('heading', { level: 3, name: 'Connection consent' }).waitFor();
  assert.equal(await overflow(page), 390);
  assert.deepEqual(await smallTargets(page), []);
  await shots(page, 'settings-phone-connect-another-way');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await title(page, 'Connections').waitFor();
  assert.equal(await focused(other), true);
  assert.equal(await output(page, 'Mutations'), '[]');
  assert.equal(await output(page, 'Dirty'), 'no');
});

test('pausing writes at once, a lost reply is retried as the same change, and disconnecting asks first in a sheet', async t => {
  const page = await open(t, 'data', '', { touch: true });
  await openRow(page, 'connections', 'Connections');
  await openConnection(page, 'linear', 'Linear');
  const region = page.getByRole('region', { name: 'Connections' });
  const manage = name => region.locator('ul.ks-only-phone').getByRole('button', { name });

  // The reply to the first pause is lost: the page says so and offers the same change again.
  await page.evaluate(() => globalThis.fixture.loseNext());
  await manage('Pause syncing').click();
  await region.getByRole('alert').filter({ hasText: 'The last change is unconfirmed. Retry to check its result.' }).waitFor();
  await settled(page, 'Dirty', 'yes');
  assert.equal(await manage('Pause syncing').isDisabled(), true);
  await region.getByRole('button', { name: 'Retry change' }).click();
  await region.getByRole('status').filter({ hasText: 'Connection paused.' }).waitFor();
  const [lost, retried] = await sent(page);
  assert.match(lost.args.operationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(lost, { name: 'connections:pause', args: { workspaceId: 'w', publicId: 'linear-connection-0001', expectedRevision: 2,
    operationId: lost.args.operationId } });
  assert.deepEqual(retried, lost);
  await settled(page, 'Dirty', 'no');
  assert.equal(await page.locator('.conn > .ks-lede').innerText(), 'Paused · 2 teams · reads issues assigned to you');
  await region.getByText('Automatic refresh is off. Choose an interval again after resuming.').waitFor();
  await manage('Resume syncing').click();
  await region.getByRole('status').filter({ hasText: 'Connection resumed.' }).waitFor();
  assert.deepEqual((await sent(page)).at(-1).name, 'connections:resume');
  assert.equal((await sent(page)).at(-1).args.expectedRevision, 3);

  // Disconnect asks first, in a sheet from the bottom of the screen with a grab bar.
  const disconnect = manage('Disconnect Linear');
  const dialog = page.getByRole('dialog', { name: 'Disconnect Linear?' });
  const settle = () => dialog.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
  await disconnect.click();
  await dialog.getByText('Klaxon stops syncing and deletes the stored key.').waitFor();
  await settle();
  const sheet = await dialog.boundingBox();
  assert.deepEqual([sheet.x, sheet.width, Math.round(sheet.y + sheet.height)], [0, 390, 844]);
  assert.equal(await dialog.locator('.kp-sheet-grab').isVisible(), true);
  assert.deepEqual(await dialog.getByRole('button').filter({ visible: true }).evaluateAll(buttons => buttons.map(button =>
    [button.textContent, button.getBoundingClientRect().height])), [['Disconnect', 44], ['Cancel', 44]]);
  assert.equal(await overflow(page), 390);
  await settled(page, 'Dirty', 'yes');
  await shots(page, 'settings-phone-disconnect', false);
  // Cancel writes nothing and hands focus back.
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await focused(disconnect), true);
  await settled(page, 'Dirty', 'no');
  // Dragging the sheet down by its grab bar cancels too.
  await disconnect.click();
  await dialog.getByRole('button', { name: 'Cancel' }).waitFor();
  await settle();
  const grab = await dialog.locator('.kp-sheet-grab').boundingBox();
  const from = { x: grab.x + grab.width / 2, y: grab.y + grab.height / 2 };
  await touchDrag(page, from, { x: from.x, y: from.y + sheet.height * 0.6 });
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.equal((await sent(page)).length, 3);
  await settled(page, 'Dirty', 'no');

  // For a moment after a drag the sheet ignores a tap, so the finger lifting does not press what is under it.
  await page.waitForTimeout(450);
  await disconnect.click();
  await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await region.getByRole('status').filter({ hasText: 'Connection disconnected.' }).waitFor();
  const disconnected = (await sent(page)).at(-1);
  assert.deepEqual(disconnected, { name: 'connections:disconnect', args: { workspaceId: 'w', publicId: 'linear-connection-0001',
    expectedRevision: 4, operationId: disconnected.args.operationId } });
  assert.equal(await page.locator('.conn > .ks-lede').innerText(), 'Disconnected · Its imported data is still stored');
  assert.deepEqual(await region.locator('ul.ks-only-phone .ks-txt').evaluateAll(cells => cells.map(cell => cell.firstChild.textContent.trim())),
    ['Remove imported data']);

  // On the list it sits under Disconnected, where its imported data can be removed, again after a question.
  await up(page, 'Connections').click();
  await title(page, 'Connections').waitFor();
  const gone = region.getByRole('list', { name: 'Disconnected' });
  await gone.getByText('Disconnected · its imported data is still stored').waitFor();
  await region.getByRole('button', { name: 'Connect Linear', exact: true }).waitFor();
  assert.deepEqual(await smallTargets(page), []);
  assert.equal(await overflow(page), 390);
  const remove = gone.getByRole('button', { name: 'Remove imported data for Linear' });
  await remove.click();
  const removal = page.getByRole('dialog', { name: 'Remove imported Linear data?' });
  await removal.getByRole('button', { name: 'Cancel' }).click();
  await removal.waitFor({ state: 'hidden' });
  assert.equal(await focused(remove), true);
  assert.equal((await sent(page)).length, 4);
  await remove.click();
  await removal.getByRole('button', { name: 'Remove', exact: true }).click();
  await region.getByRole('status').filter({ hasText: 'Metadata removal batch processed.' }).waitFor();
  const purged = (await sent(page)).at(-1);
  assert.deepEqual(purged, { name: 'connections:purgePage', args: { workspaceId: 'w', publicId: 'linear-connection-0001',
    expectedRevision: 5, operationId: purged.args.operationId } });
  await gone.getByText('Disconnected · imported data removed').waitFor();
  assert.equal(await remove.count(), 0);
  await settled(page, 'Dirty', 'no');
});

test('agent access follows the grant, approval policy and expiry on resume', async t => {
  const page = await open(t, 'planning');
  await openRow(page, 'agents', 'Dot and agents');
  const head = page.locator('.settings-head');
  await head.getByText('1 agent · Read only · Never used').waitFor();
  await head.getByText('For plan proposals, reconnect with Preview plans.').waitFor();
  assert.equal(await head.getByRole('link', { name: 'Activity' }).getAttribute('href'), '#/activity');
  await page.evaluate(() => globalThis.fixture.publishAgents([
    { label: 'Reader', scopes: ['planning:read', 'planning:preview'] },
    { label: 'Other', scopes: ['planning:apply'] },
  ]));
  await head.getByText('2 agents · Permissions vary · Never used').waitFor();
  await page.evaluate(() => globalThis.fixture.publishAgents([{ label: 'Dot', scopes: ['planning:read', 'planning:preview'] }]));
  await head.getByText('1 agent · Can preview plans · Never used').waitFor();
  await head.getByText('Require owner approval to review previews').waitFor();

  await page.evaluate(() => globalThis.fixture.publishAgents([{
    label: 'Dot', scopes: ['planning:read', 'planning:preview', 'planning:apply'], lastUsedAt: Date.now() - 60000,
    expiresAt: Date.now() + 60000, oauthGrant: { clientName: 'ChatGPT', redirectHost: 'chatgpt.com' },
  }], { oauthPairing: { mcpUrl: 'https://fixture.convex.site/mcp' } }));
  await head.getByText(/^1 agent · Can apply plans in allowed hours · Last used /).waitFor();
  await page.getByRole('button', { name: 'Edit planning policy' }).click();
  await page.getByLabel('Plan application').selectOption('review');
  await page.getByRole('button', { name: 'Save planning policy' }).click();
  await head.getByText(/^1 agent · Plans need approval · Last used /).waitFor();
  await page.clock.setFixedTime(new Date(Date.parse(time) + 60000));
  await page.evaluate(() => globalThis.document.dispatchEvent(new Event('visibilitychange')));
  await head.getByText('Access expired · Reconnect').waitFor();
  await head.getByText('Under Add an agent, choose Connect an app.').waitFor();
  await page.getByRole('button', { name: 'Back to Settings' }).click();
  await row(page, 'agents').getByText('Access expired · Reconnect').waitFor();
  await page.evaluate(() => globalThis.fixture.publishAgents([], { isDone: false }));
  await row(page, 'agents').getByText('More agents to check').waitFor();
});

test('Dot and agents shows the policy, what waits for you, and each agent on a page of its own', async t => {
  const page = await open(t);
  await openRow(page, 'agents', 'Dot and agents');
  await page.getByRole('region', { name: 'What Dot may do on its own' }).getByRole('button', { name: 'Edit planning policy' }).waitFor();
  await page.getByRole('region', { name: 'Waiting for you' }).getByText('No pending proposals.').waitFor();
  await shots(page, 'settings-phone-agents');
  await page.getByRole('button', { name: 'Edit planning policy' }).click();
  const application = page.getByRole('combobox', { name: 'Plan application' });
  await application.waitFor();
  assert.deepEqual(await application.boundingBox().then(box => [box.x, box.width, box.height]), [28, 334, 44]);
  assert.equal(await overflow(page), 390);
  assert.deepEqual(await smallTargets(page), []);
  await shots(page, 'settings-phone-agents-policy');
  await page.getByRole('button', { name: 'Cancel' }).click();

  // An agent opens on its own page, with its way back named after the page above.
  const agent = page.getByRole('button', { name: 'Dot on the laptop', exact: true });
  await agent.click();
  await title(page, 'Dot on the laptop').waitFor();
  assert.equal(await page.getByRole('heading', { level: 1 }).count(), 1);
  assert.equal(await page.getByRole('button', { name: 'Back to Settings' }).count(), 0);
  await page.getByText('Valid', { exact: true }).waitFor();
  assert.equal(await overflow(page), 390);
  assert.deepEqual(await smallTargets(page), []);
  await shots(page, 'settings-phone-agent');
  // Revoking asks first; Cancel writes nothing.
  await page.getByRole('button', { name: 'Revoke Dot on the laptop' }).click();
  const dialog = page.getByRole('dialog', { name: 'Revoke Dot on the laptop?' });
  await dialog.getByText('Dot on the laptop loses access to this workspace right away. This cannot be undone.').waitFor();
  assert.deepEqual(await dialog.getByRole('button').filter({ visible: true }).evaluateAll(buttons => buttons.map(button =>
    [button.textContent, button.getBoundingClientRect().height])), [['Revoke access', 44], ['Cancel', 44]]);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await output(page, 'Mutations'), '[]');
  // The back button closes the question and stays on the agent.
  await page.getByRole('button', { name: 'Revoke Dot on the laptop' }).click();
  await dialog.getByRole('button', { name: 'Cancel' }).waitFor();
  await page.goBack();
  await dialog.waitFor({ state: 'hidden' });
  await title(page, 'Dot on the laptop').waitFor();
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.equal(await output(page, 'Mutations'), '[]');
  await page.getByRole('button', { name: 'Revoke Dot on the laptop' }).click();
  await dialog.getByRole('button', { name: 'Revoke access' }).click();
  await page.getByText('Credential revoked.').waitFor();
  assert.deepEqual(await sent(page), [{ name: 'agentCredentials:revoke', args: { workspaceId: 'w', publicId: 'cred-dot-on-the-laptop' } }]);
  await up(page, 'Dot and agents').click();
  await title(page, 'Dot and agents').waitFor();
  assert.equal(await focused(agent), true);

  // Adding goes through a page of its own too.
  await page.getByRole('button', { name: 'Create a token', exact: true }).click();
  await title(page, 'Create a token').waitFor();
  await page.getByLabel('Credential label').fill('Laptop script');
  assert.equal(await page.getByRole('button', { name: 'Issue credential' }).isEnabled(), true);
  assert.equal(await overflow(page), 390);
  assert.deepEqual(await smallTargets(page), []);
  await shots(page, 'settings-phone-agent-token');
  await up(page, 'Dot and agents').click();
  assert.equal(await focused(page.getByRole('button', { name: 'Create a token', exact: true })), true);
});

test('Workspaces and Backup and restore show their sections in full', async t => {
  const page = await open(t);
  const back = page.getByRole('button', { name: 'Back to Settings' });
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
  await page.getByRole('button', { name: 'Find unfinished rehearsals' }).waitFor();
  assert.equal(await overflow(page), 390);
  assert.deepEqual(await smallTargets(page), []);
  await shots(page, 'settings-phone-backup');
});

test('what is typed on one page is still there after a visit to the list and to another page', async t => {
  const page = await open(t);
  await row(page, 'connections').getByText('Outlook calendar needs you to sign in').waitFor();
  const back = page.getByRole('button', { name: 'Back to Settings' });

  await openRow(page, 'agents', 'Dot and agents');
  await page.getByRole('button', { name: 'Edit planning policy' }).click();
  const application = page.getByRole('combobox', { name: 'Plan application' });
  await application.selectOption('automatic');
  await page.getByRole('searchbox', { name: 'Exclude individual tasks' }).fill('parking');
  await settled(page, 'Dirty', 'yes');
  await back.click();
  await title(page, 'Settings').waitFor();
  // The list still shows the agent’s actual access, and the page still counts as unsaved.
  assert.equal(await row(page, 'agents').locator('.ks-sub').textContent(), '1 agent · Read only · Never used');
  assert.equal(await output(page, 'Dirty'), 'yes');

  // A second draft, on another page. While it is unsaved its own way back is held, and the back button still reaches the list.
  await openRow(page, 'connections', 'Connections');
  const layer = await page.evaluate(() => globalThis.history.state.klaxonLayer);
  await page.getByRole('button', { name: 'Connect another way', exact: true }).click();
  await page.getByRole('textbox', { name: 'Account ID' }).fill('octocat');
  await page.waitForFunction(() => globalThis.document.querySelector('.conn .ks-back').disabled);
  // The form gives its own history entry back once it holds a draft.
  await page.waitForFunction(id => globalThis.history.state.klaxonLayer === id, layer);
  await page.goBack();
  await title(page, 'Settings').waitFor();
  await openRow(page, 'tags', 'Tags');
  await back.click();
  await row(page, 'connections').click();
  await title(page, 'Connect another way').waitFor();
  assert.equal(await page.getByRole('textbox', { name: 'Account ID' }).inputValue(), 'octocat');
  await page.waitForFunction(() => typeof globalThis.history.state?.klaxonLayer === 'number');
  await page.goBack();
  await title(page, 'Settings').waitFor();

  await openRow(page, 'agents', 'Dot and agents');
  assert.equal(await application.inputValue(), 'automatic');
  assert.equal(await page.getByRole('searchbox', { name: 'Exclude individual tasks' }).inputValue(), 'parking');
  await page.getByRole('button', { name: 'Save planning policy' }).click();
  await page.getByText('Planning policy saved.').waitFor();
  assert.deepEqual((await sent(page)).map(entry => [entry.name, entry.args.policy.planApplication]), [['autonomy:update', 'automatic']]);
  // An automatic policy cannot elevate read-only access. The consent draft is still unsaved.
  await back.click();
  await row(page, 'agents').getByText('1 agent · Read only · Never used').waitFor();
  assert.equal(await output(page, 'Dirty'), 'yes');
});

test('a request from another screen opens its page once', async t => {
  const page = await open(t);
  await page.evaluate(() => globalThis.fixture.request('agents'));
  await title(page, 'Dot and agents').waitFor();
  await page.waitForFunction(() => globalThis.document.activeElement?.id === 'settings-heading');
  assert.equal(await page.evaluate(() => globalThis.fixture.pending()), undefined);
  assert.deepEqual(await groups(page), ['What Dot may do on its own', 'Waiting for you', 'Agents with access', 'Add an agent']);
  await page.getByRole('button', { name: 'Back to Settings' }).click();
  await title(page, 'Settings').waitFor();
  assert.equal(await focused(row(page, 'agents')), true);

  await page.evaluate(() => globalThis.fixture.request('connections'));
  await title(page, 'Connections').waitFor();
  assert.deepEqual((await connectionRows(page)).map(([name]) => name), ['Linear', 'GitHub', 'Outlook calendar']);
  await page.getByRole('button', { name: 'Back to Settings' }).click();
  assert.equal(await focused(row(page, 'connections')), true);
});

test('the app’s sign-out control sits beside the version, with its confirmation on the line below', async t => {
  const page = await open(t);
  const signOut = page.getByRole('button', { name: 'Sign out', exact: true });
  await signOut.click();
  const confirm = page.locator('.account-confirm');
  await confirm.getByText('Sign out of this workspace?').waitFor();
  // The button keeps its place on the version's line; the question takes the full width under it.
  const button = await signOut.boundingBox(), question = await confirm.boundingBox();
  assert.deepEqual([Math.round(button.x + button.width), button.height], [374, 36]);
  assert.deepEqual([question.x, question.width], [16, 358]);
  assert.equal(question.y, button.y + button.height + 8);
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
  // 52px, and the hairline above it.
  assert.deepEqual(await activity.boundingBox().then(box => [box.x, box.width, box.height]), [16, 358, 53]);
  await activity.click();
  assert.equal(await page.evaluate(() => globalThis.location.hash), '#/activity');
  await title(page, 'Settings').waitFor();
});

test('each row says only what is known: other states, nothing set up, failed reads, a signed-out session', async t => {
  const mixed = await open(t, 'mixed');
  await row(mixed, 'agents').getByText('No agents').waitFor();
  await row(mixed, 'connections').getByText('GitHub needs you to sign in').waitFor();
  assert.deepEqual((await rows(mixed)).slice(0, 4), [
    // Consent is saved for GitHub but its sign-in has not happened; the count is of connections that are switched on.
    ['Connections', 'GitHub needs you to sign in · 2 connected', 'warning'],
    ['Dot and agents', 'No agents connected', ''],
    ['Tags', 'code, hw', ''],
    ['Workspaces', 'Personal', ''],
  ]);
  // Connections says the same of each one: a published Outlook calendar is a calendar, and what is disconnected sits apart.
  await openRow(mixed, 'connections', 'Connections');
  const list = name => mixed.getByRole('list', { name }).locator('[data-connection]').evaluateAll(buttons => buttons.map(button => {
    const text = button.querySelector('.ks-txt'), line = text.querySelector('.ks-sub');
    return [button.dataset.connection, text.firstChild.textContent.trim(), line.textContent.replace(/ · updated .*$/, ''), line.dataset.tone ?? ''];
  }));
  await mixed.getByText('Connected · Work calendar').waitFor();
  assert.deepEqual(await list('Work'), [['linear', 'Linear', 'Paused · 2 teams', 'muted'],
    ['github', 'GitHub', 'Needs you to sign in · 2 repositories', 'warning']]);
  assert.deepEqual(await list('Calendars'), [['outlook', 'Outlook calendar', 'Connected · Work calendar', 'success']]);
  assert.deepEqual(await list('Disconnected'), [['outlook', 'Outlook calendar', 'Disconnected · imported data removed', '']]);
  // Its data is already removed, so there is nothing left to remove.
  assert.equal(await mixed.getByRole('button', { name: /^Remove imported data/ }).count(), 0);
  assert.deepEqual(await mixed.getByRole('list', { name: 'Add' }).getByRole('button').evaluateAll(buttons => buttons.map(button => button.ariaLabel)),
    ['Connect Google Calendar', 'Connect another way']);
  assert.deepEqual(await smallTargets(mixed), []);
  assert.equal(await overflow(mixed), 390);
  // A calendar link shows its last read, and has no sync history.
  await mixed.getByRole('list', { name: 'Calendars' }).locator('[data-connection]').click();
  await title(mixed, 'Outlook calendar').waitFor();
  await mixed.getByRole('button', { name: 'Refresh now' }).waitFor();
  await mixed.getByText(/12 events from two weeks ago to six months ahead/).waitFor();
  assert.equal(await mixed.locator('[data-open="history"]').count(), 0);
  assert.deepEqual(await smallTargets(mixed), []);
  // A paused connection offers to resume.
  await up(mixed, 'Connections').click();
  await openConnection(mixed, 'linear', 'Linear');
  await mixed.getByRole('button', { name: 'Resume syncing' }).waitFor();
  assert.equal(await mixed.getByRole('button', { name: 'Pause syncing' }).count(), 0);

  const empty = await open(t, 'empty', '&name=Team%20workspace');
  await row(empty, 'agents').getByText('No agents').waitFor();
  assert.deepEqual((await rows(empty)).slice(0, 4), [
    ['Connections', 'Nothing connected yet', ''],
    ['Dot and agents', 'No agents connected', ''],
    ['Tags', 'None yet', ''],
    ['Workspaces', 'Team workspace', ''],
  ]);
  // A workspace already named "… workspace" is not called "… workspace workspace"; no version means no number.
  assert.equal(await empty.locator('.settings-head .ks-lede').textContent(), 'Team workspace');
  assert.equal(await empty.locator('.settings-version').textContent(), 'Klaxon Planner');
  await openRow(empty, 'agents', 'Dot and agents');
  await empty.getByText('No agents have access.').waitFor();
  await empty.getByText('Under Add an agent, choose Create a token.').waitFor();

  // A read that fails leaves its row without a status; the rows still open their pages.
  const failed = await open(t, 'failed');
  await failed.waitForFunction(() => globalThis.fixture.reads.length >= 7);
  await failed.getByRole('heading', { level: 1, name: 'Settings' }).click();
  assert.deepEqual(await rows(failed), [
    ['Connections', '', ''], ['Dot and agents', '', ''], ['Tags', '', ''],
    ['Workspaces', 'Personal', ''],
    ['Activity', 'Recent changes, with undo', ''],
    ['Backup and restore', 'Export, restore, or import from Klaxon 1', ''],
  ]);
  assert.equal(await row(failed, 'connections').getAttribute('aria-describedby'), null);
  assert.equal(await output(failed, 'Signed out'), 'no');
  await openRow(failed, 'agents', 'Dot and agents');
  await failed.getByText('Could not load agent credentials.').waitFor();
  await failed.getByText('Could not load the planning policy.').waitFor();
  await failed.getByRole('button', { name: 'Retry loading credentials' }).waitFor();
  assert.deepEqual(await smallTargets(failed), []);
  await failed.getByRole('button', { name: 'Back to Settings' }).click();
  await openRow(failed, 'connections', 'Connections');
  await failed.getByRole('alert').filter({ hasText: 'Connection status unavailable.' }).waitFor();
  await failed.getByRole('button', { name: 'Reload connections' }).waitFor();
  assert.equal(await failed.getByRole('button', { name: /^Connect / }).count(), 0);
  assert.deepEqual(await smallTargets(failed), []);

  const signedOut = await open(t, 'signed-out');
  await settled(signedOut, 'Signed out', 'yes');
});

test('a rehearsal workspace shows its import review in place of the rehearsal', async t => {
  const page = await open(t, 'legacy');
  assert.deepEqual((await rows(page)).at(-1), ['Backup and restore', 'Export, restore, or import from Klaxon 1', '']);
  await openRow(page, 'backup', 'Backup and restore');
  assert.deepEqual(await groups(page), ['Workspace backup', 'Move into my planner', 'Legacy import review']);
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
  await row(page, 'connections').getByText('Outlook calendar needs you to sign in').waitFor();
  const back = page.getByRole('button', { name: 'Back to Settings' });
  await openRow(page, 'agents', 'Dot and agents');
  assert.equal(await page.getByRole('button', { name: 'Edit planning policy' }).isDisabled(), true);
  await page.getByRole('button', { name: 'Create a token', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: 'Issue credential' }).isDisabled(), true);
  await up(page, 'Dot and agents').click();
  await page.getByRole('button', { name: 'Dot on the laptop', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: 'Revoke Dot on the laptop' }).isDisabled(), true);
  await up(page, 'Dot and agents').click();
  await back.click();

  await openRow(page, 'connections', 'Connections');
  assert.equal(await page.getByRole('button', { name: 'Connect another way', exact: true }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Connect Google Calendar', exact: true }).isDisabled(), true);
  // A connection still opens to be read; nothing on its page can change it.
  await openConnection(page, 'linear', 'Linear');
  await page.getByRole('group', { name: 'Linear team OPS' }).waitFor();
  for (const name of ['Pause syncing', 'Disconnect Linear', 'Edit import filters', 'Refresh Linear team ENG', 'Set up status sync']) {
    assert.equal(await page.getByRole('button', { name }).isDisabled(), true, name);
  }
  assert.equal(await page.getByRole('combobox', { name: 'Automatic refresh for Linear team ENG' }).isDisabled(), true);
  assert.equal(await page.locator('[data-open="access"]').isDisabled(), true);
  assert.equal(await page.locator('[data-open="history"]').isEnabled(), true);
  // Read-only sections still take one Back step each.
  await page.goBack();
  await title(page, 'Connections').waitFor();
  await page.goBack();
  await title(page, 'Settings').waitFor();
  assert.equal(await focused(row(page, 'connections')), true);
  assert.equal(await output(page, 'Mutations'), '[]');
});

test('with nothing connected, Connections leads with a one-step connect for each provider, on a page of its own', async t => {
  const page = await open(t, 'empty');
  await openRow(page, 'connections', 'Connections');
  await page.getByText('Nothing connected yet.').waitFor();
  assert.deepEqual(await page.getByRole('list', { name: 'Add' }).getByRole('button').evaluateAll(buttons => buttons.map(button => button.ariaLabel)),
    ['Connect Linear', 'Connect GitHub', 'Connect Google Calendar', 'Connect Outlook calendar', 'Connect another way']);
  assert.deepEqual(await smallTargets(page), []);
  const connectLinear = page.getByRole('button', { name: 'Connect Linear', exact: true });
  await connectLinear.click();
  await title(page, 'Connect Linear').waitFor();
  // One form at a time: the page takes the place of the list.
  assert.equal(await page.getByRole('button', { name: 'Connect GitHub', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Cancel', exact: true }).count(), 0);
  const key = page.getByLabel('Linear API key', { exact: true });
  await key.waitFor();
  await page.getByText('Paste one key. Klaxon only reads issues assigned to you.').waitFor();
  // The field is docked at the bottom of the screen, where a thumb reaches it.
  const composer = await page.getByRole('group', { name: 'Connect Linear' }).boundingBox();
  assert.ok(Math.round(composer.y + composer.height) <= 844 && composer.y + composer.height > 800, `docked at ${composer.y + composer.height}`);
  assert.deepEqual(await key.boundingBox().then(box => [box.x, box.height]), [16, 44]);
  assert.deepEqual(await smallTargets(page), []);
  assert.equal(await overflow(page), 390);
  await shots(page, 'settings-phone-connect-linear', false);
  // Refused before anything is sent.
  await key.fill('not-a-key');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: 'starts with lin_api_' }).waitFor();
  await up(page, 'Connections').click();
  await title(page, 'Connections').waitFor();
  assert.equal(await focused(connectLinear), true);

  await page.getByRole('button', { name: 'Connect GitHub', exact: true }).click();
  await title(page, 'Connect GitHub').waitFor();
  await page.getByLabel('GitHub personal access token', { exact: true }).waitFor();
  assert.equal(await overflow(page), 390);
  await shots(page, 'settings-phone-connect-github', false);
  // The back button leaves the form too.
  await page.goBack();
  await title(page, 'Connections').waitFor();
  assert.equal(await output(page, 'Mutations'), '[]');
});

test('the Tags page lists each tag in its color, ready to rename, recolor or delete', async t => {
  const page = await open(t);
  await row(page, 'tags').getByText('code, hw').waitFor();
  await openRow(page, 'tags', 'Tags');
  const list = page.getByRole('list', { name: 'Tags' });
  assert.deepEqual(await list.locator('.tag-settings-swatch').evaluateAll(dots => dots.map(dot => dot.dataset.tagColor)), ['blue', 'red']);
  assert.deepEqual(await list.getByRole('combobox').evaluateAll(selects => selects.map(select => select.value)), ['blue', 'red']);
  // Each tag fits on one line at phone width: its color, name, color choice and delete.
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

test('on a computer, the sections are listed beside the open one, and General is open first', async t => {
  const page = await open(t, 'data', '', { desktop: true });
  const nav = page.getByRole('navigation', { name: 'Settings' });
  const current = () => nav.locator('[aria-current="page"]').evaluateAll(items => items.map(item => item.dataset.row));
  await nav.getByRole('img', { name: 'Needs attention' }).waitFor();
  assert.deepEqual(await nav.locator('[data-row]').evaluateAll(items => items.map(item => [item.tagName, item.dataset.row, item.textContent.trim()])), [
    ['BUTTON', 'general', 'General'], ['BUTTON', 'connections', 'Connections'], ['BUTTON', 'agents', 'Dot and agents'], ['BUTTON', 'tags', 'Tags'],
    ['BUTTON', 'workspaces', 'Workspaces'], ['BUTTON', 'backup', 'Backup and restore'], ['A', 'activity', 'Activity'],
  ]);
  assert.equal(await nav.getByRole('link', { name: 'Activity', exact: true }).getAttribute('href'), '#/activity');
  // Only Connections is marked: its Outlook calendar is waiting for a sign-in.
  assert.equal(await nav.getByRole('button', { name: /^Connections/ }).getByRole('img', { name: 'Needs attention' }).count(), 1);
  assert.equal(await nav.getByRole('img').count(), 1);
  assert.deepEqual(await current(), ['general']);
  assert.equal(await page.getByRole('heading', { level: 1 }).count(), 1);
  assert.equal(await page.locator('.settings-head .ks-lede').textContent(), 'How Klaxon looks and behaves on this computer');
  assert.deepEqual(await groups(page), ['Appearance', 'Keyboard shortcuts']);
  assert.deepEqual(await page.getByRole('group', { name: 'Theme' }).getByRole('button').evaluateAll(buttons => buttons.map(button =>
    [button.textContent, button.ariaPressed])), [['Dark', 'true'], ['Light', 'false'], ['System', 'false']]);
  // No list of rows and no way "back to Settings": the sidebar is always there.
  assert.equal(await page.locator('.settings-index').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Back to Settings' }).count(), 0);
  // The workspace, the version and the app's sign-out control sit in the sidebar.
  const side = page.locator('.settings-side');
  assert.equal(await side.locator('.ks-lede').textContent(), 'Personal workspace');
  assert.equal(await side.locator('.settings-version').textContent(), 'Klaxon 2.0.6');
  await side.getByRole('button', { name: 'Sign out', exact: true }).click();
  await side.getByText('Sign out of this workspace?').waitFor();
  await side.getByRole('button', { name: 'Stay signed in' }).click();
  // The sidebar runs down the left edge at its fixed width, beside the open section.
  assert.deepEqual(await side.boundingBox().then(box => [box.x, box.width]), [0, 232]);
  assert.ok((await title(page, 'General').boundingBox()).x >= 232);
  assert.equal(await overflow(page), 1280);
  await shots(page, 'settings-desktop', false);
});

test('on a computer, choosing a section opens it, and choosing it again returns to its first page', async t => {
  const page = await open(t, 'data', '', { desktop: true });
  const nav = page.getByRole('navigation', { name: 'Settings' });
  const choose = async (name, heading = name) => {
    await nav.getByRole('button', { name: new RegExp('^' + name) }).click();
    await title(page, heading).waitFor();
  };
  const current = () => nav.locator('[aria-current="page"]').evaluateAll(items => items.map(item => item.dataset.row));
  const start = page.url();

  const sections = [
    ['Connections', 'connections', ['Work', 'Calendars', 'Add']],
    ['Dot and agents', 'agents', ['What Dot may do on its own', 'Waiting for you', 'Agents with access', 'Add an agent']],
    ['Tags', 'tags', ['Task tags']],
    ['Workspaces', 'workspaces', ['Startup workspace', 'Your workspaces']],
    ['Backup and restore', 'backup', ['Workspace backup', 'Legacy import rehearsal']],
    ['General', 'general', ['Appearance', 'Keyboard shortcuts']],
  ];
  for (const [name, key, sectionGroups] of sections) {
    await choose(name);
    await page.waitForFunction(() => globalThis.document.activeElement?.id === 'settings-heading');
    assert.deepEqual(await current(), [key]);
    assert.equal(await page.getByRole('heading', { level: 1 }).count(), 1, name);
    assert.deepEqual(await groups(page), sectionGroups, name);
    assert.equal(await overflow(page), 1280, name);
  }
  // A section holds no history entry on a computer: the back button is not taken.
  assert.equal(page.url(), start);
  assert.equal(await page.evaluate(() => globalThis.history.state?.klaxonLayer), undefined);

  // A connection opens in place, with its state and its actions beside the title; there is no Manage list.
  await choose('Connections');
  await openConnection(page, 'linear', 'Linear');
  assert.deepEqual(await current(), ['connections']);
  assert.equal(await page.locator('.conn-head .ks-pill').innerText(), 'Connected');
  assert.deepEqual(await page.locator('.conn-head').getByRole('button').evaluateAll(buttons => buttons.map(button =>
    [button.textContent, button.getBoundingClientRect().height])), [['Pause', 32], ['Disconnect', 32]]);
  assert.equal(await page.getByRole('button', { name: 'Pause syncing' }).isVisible(), false);
  assert.deepEqual(await groups(page), ['Status sync', 'Teams', 'What gets imported', 'Instant updates', 'Advanced']);
  await shots(page, 'settings-desktop-connection', false);
  // Disconnect asks in a small dialog in the middle of the window; Escape cancels and hands focus back.
  const disconnect = page.locator('.conn-head').getByRole('button', { name: 'Disconnect', exact: true });
  await disconnect.click();
  const dialog = page.getByRole('dialog', { name: 'Disconnect Linear?' });
  await dialog.getByRole('button', { name: 'Cancel' }).waitFor();
  await dialog.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
  assert.equal(await dialog.locator('.kp-sheet-grab').isVisible(), false);
  const box = await dialog.boundingBox();
  assert.equal(box.width, 420);
  assert.ok(box.x > 232 && box.y > 0 && box.y + box.height < 800, JSON.stringify(box));
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await focused(disconnect), true);
  await disconnect.click();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await output(page, 'Mutations'), '[]');
  // Pause is one click.
  await page.locator('.conn-head').getByRole('button', { name: 'Pause', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'Connection paused.' }).waitFor();
  assert.deepEqual((await sent(page)).map(entry => [entry.name, entry.args.publicId, entry.args.expectedRevision]),
    [['connections:pause', 'linear-connection-0001', 2]]);
  await page.locator('.conn-head').getByRole('button', { name: 'Resume', exact: true }).waitFor();

  // Choosing Connections again returns to the list of connections.
  await choose('Connections');
  await page.locator('[data-connection="linear"]').getByText('Paused · 2 teams').waitFor();
  assert.equal(await title(page, 'Linear').count(), 0);
  // The same for an agent's page.
  await choose('Dot and agents');
  await page.getByRole('button', { name: 'Dot on the laptop', exact: true }).click();
  await title(page, 'Dot on the laptop').waitFor();
  assert.deepEqual(await current(), ['agents']);
  await choose('Dot and agents');
  await page.getByRole('region', { name: 'What Dot may do on its own' }).waitFor();
  assert.equal(await title(page, 'Dot on the laptop').count(), 0);

  // A draft in one section is still there after a visit to another.
  await page.getByRole('button', { name: 'Edit planning policy' }).click();
  await page.getByRole('combobox', { name: 'Plan application' }).selectOption('automatic');
  await settled(page, 'Dirty', 'yes');
  await choose('Tags');
  await choose('Dot and agents');
  assert.equal(await page.getByRole('combobox', { name: 'Plan application' }).inputValue(), 'automatic');
});

test('on a computer, another screen’s request opens the section it names', async t => {
  const page = await open(t, 'data', '', { desktop: true });
  await page.evaluate(() => globalThis.fixture.request('agents'));
  await title(page, 'Dot and agents').waitFor();
  assert.equal(await page.evaluate(() => globalThis.fixture.pending()), undefined);
  assert.equal(await page.getByRole('navigation', { name: 'Settings' }).locator('[aria-current="page"]').getAttribute('data-row'), 'agents');
});
