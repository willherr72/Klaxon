import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const origin = 'https://planner-shell.test';
const appPath = '/klaxon/';
let browser;
let assets;

before(async () => {
  const scratch = await mkdtemp(join(webRoot, '.verification-planner-shell-'));
  try {
    await Promise.all([
      writeFile(join(scratch, 'index.html'), `<!doctype html><html lang="en"><head>
        <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Planner shell</title><style>body { margin: 0 }</style></head>
        <body><div id="app"></div><script type="module" src="./main.js"></script></body></html>`),
      writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
        import Fixture from './Fixture.svelte';
        mount(Fixture, { target: document.querySelector('#app') });`),
      writeFile(join(scratch, 'Fixture.svelte'), `<script>
        import PlannerShell from '../src/planner-shell/PlannerShell.svelte';
        const destinations = ['settings', 'calendar', 'waiting', 'inbox', 'today', 'board', 'capture', 'projects', 'dot'].map(id => ({
          id, href: '?route=' + id,
        }));
        const params = new URLSearchParams(location.search);
        let active = $state(params.get('route') ?? 'board');
        let showDetail = $state(false);
        let allowNavigation = $state(true);
        function navigate(destination) {
          if (!allowNavigation || active === destination.id) return;
          history.pushState(null, '', destination.href);
          active = destination.id;
          showDetail = false;
        }
      </script>
      <PlannerShell {destinations} {active} routeKey={showDetail ? active + '/detail' : active}
        onNavigate={params.has('native') ? undefined : navigate} detail={showDetail ? detail : undefined}>
        {#snippet status()}<output aria-label="Sync">Offline</output>{/snippet}
        <h1>{active}</h1>
        <button onclick={() => showDetail = true}>Open task</button>
        <label><input type="checkbox" bind:checked={allowNavigation}> Allow navigation</label>
        <div style="height: 130vh"></div>
        <button>End of view</button>
      </PlannerShell>
      {#snippet detail()}<button onclick={() => showDetail = false}>Close task</button>{/snippet}`),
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

async function open(t, { width = 1200, colorScheme = 'light', query = '', touch = false } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 720 }, colorScheme, hasTouch: touch });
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
  await page.goto(`${origin}${appPath}${query}`);
  return page;
}

test('desktop links show supplied routes in planner order and hand focus to accepted content', async t => {
  const page = await open(t);
  const main = page.getByRole('main');
  const navigation = page.getByRole('navigation', { name: 'Planner', exact: true });
  assert.deepEqual(await navigation.getByRole('link').allTextContents(), ['Board', 'Projects', 'Calendar']);
  // Settings is a top-bar icon; less frequent places wait in the More menu until it opens.
  assert.equal(await page.getByRole('link', { name: 'Settings', exact: true }).count(), 1);
  assert.equal(await page.getByRole('link', { name: 'Waiting', exact: true }).count(), 0);
  assert.equal(await page.getByRole('link', { name: 'Tasks', exact: true }).count(), 0);
  assert.equal(await page.getByRole('status', { name: 'Sync' }).textContent(), 'Offline');
  // Scrolling areas and the page use a thin, themed scrollbar instead of the system's.
  for (const target of [main, page.locator('html')]) {
    const bar = await target.evaluate(element => { const style = globalThis.getComputedStyle(element); return [style.scrollbarWidth, style.scrollbarColor]; });
    assert.equal(bar[0], 'thin');
    assert.match(bar[1], / rgba\(0, 0, 0, 0\)$/);
  }
  await page.keyboard.press('Tab');
  assert.equal(await page.locator(':focus').textContent(), 'Skip to content');
  await page.keyboard.press('Enter');
  assert.equal(await main.evaluate(element => globalThis.document.activeElement === element), true);
  const projects = navigation.getByRole('link', { name: 'Projects', exact: true });
  await page.getByRole('checkbox', { name: 'Allow navigation' }).uncheck();
  await projects.press('Enter');
  assert.equal(await projects.evaluate(element => globalThis.document.activeElement === element), true);
  assert.equal(await navigation.getByRole('link', { name: 'Board', exact: true }).getAttribute('aria-current'), 'page');
  await page.getByRole('checkbox', { name: 'Allow navigation' }).check();
  await projects.press('Enter');
  assert.match(page.url(), /\?route=projects$/);
  assert.equal(await projects.getAttribute('aria-current'), 'page');
  assert.equal(await main.evaluate(element => globalThis.document.activeElement === element), true);
  await page.getByRole('button', { name: 'Open task' }).click();
  const detail = page.getByRole('region', { name: 'Task details' });
  assert.equal(await detail.evaluate(element => globalThis.document.activeElement === element), true);
  // Desktop details open as a drawer docked at the right of the frame (8px inside the window), over the plan.
  await detail.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
  const detailBox = await detail.boundingBox();
  const viewportEdge = await page.evaluate(() => globalThis.document.documentElement.clientWidth);
  assert.ok(Math.abs(detailBox.x + detailBox.width - (viewportEdge - 8)) <= 1, `drawer ends at ${detailBox.x + detailBox.width}, viewport ${viewportEdge}`);
  assert.ok(detailBox.width <= 441 && detailBox.width >= 400);
  assert.equal(await main.getByRole('heading', { level: 1 }).isVisible(), true);
  await detail.getByRole('button', { name: 'Close task' }).click();
  assert.equal(await main.evaluate(element => globalThis.document.activeElement === element), true);
});

test('desktop More menu lists the remaining routes, closes on Escape and marks the active route', async t => {
  const page = await open(t);
  const more = page.getByRole('button', { name: 'More', exact: true });
  assert.equal(await more.getAttribute('aria-expanded'), 'false');
  await more.click();
  const menu = page.getByRole('navigation', { name: 'More planner destinations' });
  assert.deepEqual(await menu.getByRole('link').allTextContents(), ['Inbox', 'Tasks', 'Thoughts']);
  assert.equal(await menu.getByRole('link', { name: 'Inbox', exact: true }).evaluate(element => globalThis.document.activeElement === element), true);
  await page.keyboard.press('Escape');
  assert.equal(await menu.count(), 0);
  assert.equal(await more.evaluate(element => globalThis.document.activeElement === element), true);
  await more.click();
  await menu.getByRole('link', { name: 'Inbox', exact: true }).click();
  assert.match(page.url(), /\?route=inbox$/);
  assert.equal(await menu.count(), 0);
  assert.equal(await more.getAttribute('data-active'), 'true');
  await more.click();
  assert.equal(await menu.getByRole('link', { name: 'Inbox', exact: true }).getAttribute('aria-current'), 'page');
  // Moving focus out of the menu closes it.
  await page.getByRole('button', { name: 'Open task' }).focus();
  assert.equal(await menu.count(), 0);

  // All three task views mark More and its Tasks entry as current.
  const waiting = await open(t, { query: '?route=waiting' });
  const waitingMenu = waiting.getByRole('button', { name: 'More', exact: true });
  assert.equal(await waitingMenu.getAttribute('data-active'), 'true');
  await waitingMenu.click();
  assert.equal(await waiting.getByRole('navigation', { name: 'More planner destinations', exact: true })
    .getByRole('link', { name: 'Tasks', exact: true }).getAttribute('aria-current'), 'page');
});

test('phones follow the mockup: no top bar, a five-tab bottom bar, and everything else through More', async t => {
  const page = await open(t, { width: 320 });
  const navigation = page.getByRole('navigation', { name: 'Planner', exact: true });
  // Today is the Board and Calendar is the full calendar. Backlog opens a sheet over the Board, so it is a button;
  // the fixture supplies no Pull requests route.
  assert.deepEqual(await navigation.getByRole('link').allTextContents(), ['Today', 'Calendar']);
  assert.deepEqual(await navigation.getByRole('button').allTextContents(), ['Backlog', 'More']);
  assert.equal(await navigation.getByRole('link', { name: 'Today' }).getAttribute('aria-current'), 'page');
  assert.equal(await page.getByRole('banner').count(), 0, 'phones have no top bar');
  for (const tab of [...await navigation.getByRole('link').all(), ...await navigation.getByRole('button').all()]) {
    const box = await tab.boundingBox();
    assert.ok(box.height === 56 && box.width >= 44 && box.y + box.height <= 720, `tab ${box.width}x${box.height}`);
  }
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 320);
  await page.getByRole('checkbox', { name: 'Allow navigation' }).press('Tab');
  const end = page.getByRole('button', { name: 'End of view' });
  assert.equal(await end.evaluate(element => globalThis.document.activeElement === element), true);
  const [endBox, navBox] = await Promise.all([end.boundingBox(), navigation.boundingBox()]);
  assert.ok(endBox.y + endBox.height <= navBox.y);
  const more = navigation.getByRole('button', { name: 'More', exact: true });
  assert.equal(await more.getAttribute('aria-expanded'), 'false');
  const tasks = page.getByRole('link', { name: 'Tasks', exact: true });
  assert.equal(await tasks.count(), 0);
  await more.press('Enter');
  assert.equal(await tasks.count(), 1);
  assert.equal(await page.getByRole('link', { name: 'Waiting', exact: true }).count(), 0);
  // More stays short: each row is a name with a few words under it. Inbox, Calendar and Capture are reached elsewhere.
  const moreRows = page.getByRole('navigation', { name: 'More planner destinations' });
  assert.deepEqual(await moreRows.locator('.planner-link-label').allTextContents(), ['Tasks', 'Projects', 'Dot', 'Settings']);
  assert.equal(await moreRows.getByRole('link', { name: 'Tasks', exact: true }).locator('.planner-sheet-hint').textContent(), 'Upcoming, waiting and no date');
  await tasks.press('Escape');
  assert.equal(await tasks.count(), 0);
  assert.equal(await more.evaluate(element => globalThis.document.activeElement === element), true);
  await more.press('Enter');
  await tasks.press('Enter');
  const main = page.getByRole('main');
  assert.match(page.url(), /\?route=today$/);
  assert.equal(await tasks.count(), 0);
  assert.equal(await main.evaluate(element => globalThis.document.activeElement === element), true);
  await more.press('Enter');
  assert.equal(await tasks.getAttribute('aria-current'), 'page');
  await more.press('Escape');
  await page.getByRole('button', { name: 'Open task' }).click();
  const detail = page.getByRole('region', { name: 'Task details' });
  assert.equal(await detail.isVisible(), true);
  assert.equal(await main.getByRole('heading').count(), 0);
  assert.equal(await detail.evaluate(element => globalThis.document.activeElement === element), true);
});

test('on phones Calendar opens the calendar, Backlog leads to the Board, and More is a short list with full-size targets', async t => {
  const page = await open(t, { width: 390, query: '?route=settings' });
  const navigation = page.getByRole('navigation', { name: 'Planner', exact: true });
  await navigation.getByRole('link', { name: 'Calendar' }).click();
  await page.getByRole('heading', { level: 1, name: 'calendar' }).waitFor();
  assert.equal(await navigation.getByRole('link', { name: 'Calendar' }).getAttribute('aria-current'), 'page');
  // The Backlog sheet lives on the Board, so its tab goes there first.
  await navigation.getByRole('button', { name: 'Backlog' }).click();
  await page.getByRole('heading', { level: 1, name: 'board' }).waitFor();
  assert.equal(await navigation.getByRole('link', { name: 'Today' }).getAttribute('aria-current'), 'page');

  const more = navigation.getByRole('button', { name: 'More', exact: true });
  const sheet = page.getByRole('region', { name: 'More' });
  assert.equal(await sheet.count(), 0);
  await more.click();
  await sheet.getByRole('heading', { name: 'More' }).waitFor();
  // The theme switch lives in Settings now, not here.
  assert.equal(await sheet.getByRole('button', { name: /theme/ }).count(), 0);
  // Dot is a page of its own, with what is waiting said under its name.
  const dot = sheet.getByRole('link', { name: 'Dot', exact: true });
  assert.equal(await dot.locator('.planner-sheet-hint').textContent(), 'Briefing and suggestions');
  assert.equal(await dot.getAttribute('href'), '?route=dot');
  for (const control of [...await sheet.getByRole('link').all(), ...await sheet.getByRole('button').all()]) {
    const box = await control.boundingBox();
    assert.ok(box.height >= 44 && box.width >= 44, `sheet control ${box.width}x${box.height}`);
  }
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  assert.equal(await sheet.count(), 0);
  assert.equal(await more.evaluate(element => globalThis.document.activeElement === element), true);
});

test('task details use the full content column at the default Windows width', async t => {
  const page = await open(t, { width: 720 });
  await page.getByRole('button', { name: 'Open task' }).click();
  const details = page.getByRole('region', { name: 'Task details' });
  const workspace = page.getByRole('main');
  assert.ok(await details.isVisible());
  assert.equal(await workspace.getByRole('heading').count(), 0);
  assert.ok(Math.abs((await details.boundingBox()).width - (await workspace.boundingBox()).width) < 0.5);
});

test('native links keep their supplied URL when the parent does not intercept navigation', async t => {
  const page = await open(t, { query: '?native' });
  await page.getByRole('link', { name: 'Calendar', exact: true }).click();
  assert.match(page.url(), /\/klaxon\/\?route=calendar$/);
  assert.equal(await page.getByRole('heading', { level: 1 }).textContent(), 'calendar');
});

test('theme defaults to the dark reference design and follows the choice Settings saves', async t => {
  const page = await open(t, { colorScheme: 'light' });
  const main = page.getByRole('main');
  const scheme = () => main.evaluate(element => globalThis.getComputedStyle(element).colorScheme);
  const background = () => page.evaluate(() => globalThis.getComputedStyle(globalThis.document.querySelector('.planner-shell')).backgroundColor);
  // The shell has no theme control of its own: Settings saves the choice and the shell follows it.
  assert.equal(await page.getByRole('combobox', { name: 'Theme' }).count(), 0, 'the theme choice lives in Settings');
  assert.equal(await page.getByRole('button', { name: /^Switch to (light|dark) theme$/ }).count(), 0);
  const save = value => page.evaluate(theme => globalThis.localStorage.setItem('klaxon.planner.theme', theme), value);
  assert.equal(await scheme(), 'dark');
  const darkBackground = await background();
  await save('light');
  await page.reload();
  assert.equal(await scheme(), 'light');
  assert.notEqual(await background(), darkBackground);
  await save('dark');
  await page.reload();
  assert.equal(await scheme(), 'dark');
  assert.equal(await background(), darkBackground);
  // Settings can save "system"; the shell then follows the operating system.
  await save('system');
  await page.reload();
  assert.equal(await scheme(), 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  assert.equal(await scheme(), 'dark');
});

/** Drags one finger through Chromium's input pipeline, in even steps with a pause between them. */
async function touchDrag(page, from, to, { steps = 10, pause = 20, hold } = {}) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type, touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
  await send('touchStart', [from]);
  for (let step = 1; step <= steps; step++) {
    await send('touchMove', [{ x: from.x + (to.x - from.x) * step / steps, y: from.y + (to.y - from.y) * step / steps }]);
    if (pause) await page.waitForTimeout(pause);
  }
  if (hold) await hold();
  await send('touchEnd', []);
}

test('on phones the More sheet follows a drag down from its grabber and closes past a quarter of its height', async t => {
  const page = await open(t, { width: 390, touch: true });
  const more = page.getByRole('navigation', { name: 'Planner', exact: true }).getByRole('button', { name: 'More', exact: true });
  const sheet = page.getByRole('region', { name: 'More' });
  await more.click();
  await sheet.getByRole('heading', { name: 'More' }).waitFor();
  const opened = () => sheet.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
  await opened();
  const box = await sheet.boundingBox();
  const head = { x: box.x + box.width / 2, y: box.y + 30 };
  // A short drag springs back.
  await touchDrag(page, head, { x: head.x, y: head.y + 50 }, { hold: () => page.waitForTimeout(150) });
  await page.waitForFunction(() => {
    const element = globalThis.document.querySelector('.planner-sheet');
    return !element.dataset.sheetDrag && !element.style.transform;
  });
  assert.equal(await sheet.count(), 1);
  assert.equal(Math.round((await sheet.boundingBox()).y), Math.round(box.y));
  // Past a quarter: it slides down and closes, handing focus back to More as Close does.
  const shots = process.env.KLAXON_SCREENSHOT_DIR;
  await touchDrag(page, head, { x: head.x, y: head.y + box.height * 0.45 }, {
    hold: shots ? () => page.screenshot({ path: join(shots, 'more-sheet-drag.png') }) : undefined });
  await sheet.waitFor({ state: 'detached' });
  assert.equal(await more.getAttribute('aria-expanded'), 'false');
  assert.equal(await more.evaluate(element => globalThis.document.activeElement === element), true);
  // It opens in place again.
  await more.click();
  await sheet.getByRole('heading', { name: 'More' }).waitFor();
  await opened();
  assert.equal(Math.round((await sheet.boundingBox()).y), Math.round(box.y));
});
