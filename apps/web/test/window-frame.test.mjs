// The Windows app has no title bar: the planner draws the window's frame. These tests run the Windows build of the
// planner in a browser with a stand-in for the native side, so they cover the layout and the calls, not the dragging
// itself, which only the real window can do.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { interceptDevelopment, task } from './development-transport.mjs';

const entry = 'http://tauri.localhost/';
const origin = 'https://offline-proof-v2.convex.cloud';
let browser, bundle;

before(async () => {
  const previous = process.env.KLAXON_PLANNER_ORIGIN;
  process.env.KLAXON_PLANNER_ORIGIN = origin;
  try {
    const result = await build({ root: fileURLToPath(new URL('..', import.meta.url)), mode: 'native-windows-owner',
      logLevel: 'silent', build: { write: false } });
    bundle = new Map(result.output.map(file => [file.fileName, file.source ?? file.code]));
  } finally {
    if (previous === undefined) delete process.env.KLAXON_PLANNER_ORIGIN;
    else process.env.KLAXON_PLANNER_ORIGIN = previous;
  }
  browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
});
after(() => browser?.close());

const shot = (page, name) => process.env.KLAXON_SCREENSHOT_DIR
  ? page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, name) }) : undefined;
const rect = locator => locator.evaluate(element => {
  const { x, y, width, height, right, bottom } = element.getBoundingClientRect();
  return { x, y, width, height, right, bottom };
});
const region = locator => locator.evaluate(element => globalThis.getComputedStyle(element).getPropertyValue('app-region'));
/** The page as a whole has nowhere to scroll: the window is the frame. */
const pageScrolls = page => page.evaluate(() => {
  const root = globalThis.document.scrollingElement;
  return root.scrollHeight > root.clientHeight || root.scrollWidth > root.clientWidth;
});

async function open(t, viewport, { board } = {}) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport });
  t.after(() => context.close());
  const transport = await interceptDevelopment(context, t, entry, origin);
  if (board) transport.board = board;
  await context.route(entry + '**', route => {
    const path = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    const body = bundle.get(path);
    if (!body) return route.abort();
    return route.fulfill({ body, contentType: path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html' });
  });
  await context.route(origin + '/api/query', route => route.fulfill({ json: { status: 'success',
    value: { _id: 'personal-workspace', publicId: 'personal-public', ownerId: transport.nativeGrant.userId } } }));
  const windowCalls = [];
  let saved = false;
  let maximized = false;
  await context.exposeFunction('invokeOwner', (command, args) => {
    switch (command) {
      case 'windows_window':
        windowCalls.push(args.action);
        if (args.action === 'maximize') maximized = !maximized;
        return maximized;
      case 'windows_capture_ready': return false;
      case 'windows_take_task_link': return null;
      case 'windows_pending_capture_read': return null;
      case 'local_resume': return saved ? 'authenticated' : 'signed-out';
      case 'windows_sign_in': saved = true; return 'authenticated';
      case 'windows_session_owner': return transport.nativeGrant.userId;
      case 'local_access': return transport.nativeGrant.accessToken;
      default: throw new Error('Unexpected native command ' + command);
    }
  });
  await context.addInitScript(markerOrigin => {
    globalThis.__KLAXON_NATIVE_OWNER_SESSION__ = Object.freeze({ origin: markerOrigin, platform: 'windows' });
    globalThis.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } }, invoke: globalThis.invokeOwner,
    };
  }, origin);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'runtime errors'));
  page.setDefaultTimeout(5000);
  await page.goto(entry + '#/board');
  await page.getByLabel('Password').waitFor();
  return { page, transport, windowCalls, setMaximized: value => { maximized = value; } };
}

async function signIn(page) {
  await page.getByLabel('Username').fill('test-owner');
  await page.getByLabel('Password').fill('inert-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('region', { name: 'Board', exact: true }).waitFor();
}

const controls = page => page.getByRole('group', { name: 'Window', exact: true });

test('before signing in a strip at the top moves the window and holds minimize, maximize and close', async t => {
  const { page, windowCalls } = await open(t, { width: 1280, height: 800 });
  assert.equal(await page.evaluate(() => globalThis.CSS.supports('app-region', 'drag')), true);
  const group = controls(page);
  await group.waitFor();
  const strip = page.locator('.window-strip');
  assert.deepEqual(await rect(strip), { x: 0, y: 0, width: 1280, height: 32, right: 1280, bottom: 32 });
  assert.equal(await region(strip), 'drag');
  assert.equal(await region(group), 'no-drag');
  assert.deepEqual(await rect(group), { x: 1280 - 138, y: 0, width: 138, height: 32, right: 1280, bottom: 32 });
  // The sign-in card starts below the strip and the page has nowhere to scroll.
  assert.ok((await rect(page.locator('.k-auth-card'))).y >= 32);
  assert.equal(await pageScrolls(page), false);
  await shot(page, 'frame-sign-in.png');

  assert.deepEqual(await group.getByRole('button').evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label'))),
    ['Minimize', 'Maximize', 'Close']);
  await group.getByRole('button', { name: 'Maximize', exact: true }).click();
  await group.getByRole('button', { name: 'Restore', exact: true }).click();
  await group.getByRole('button', { name: 'Maximize', exact: true }).waitFor();
  await group.getByRole('button', { name: 'Minimize', exact: true }).click();
  await group.getByRole('button', { name: 'Close', exact: true }).click();
  await t.waitFor(() => assert.deepEqual(windowCalls, ['maximize', 'maximize', 'minimize', 'close']));
  // They are not stops for the Tab key: the first is the form's own field.
  await page.keyboard.press('Tab');
  assert.equal(await group.evaluate(element => element.contains(globalThis.document.activeElement)), false);
});

test('signed in, the top bar is the title bar: it moves the window, its controls still click, and only the page panel scrolls', async t => {
  const { page, windowCalls, setMaximized } = await open(t, { width: 1440, height: 900 });
  await signIn(page);
  const header = page.locator('.planner-header');
  const group = controls(page);
  assert.equal(await page.locator('.window-strip').evaluate(element => element.getBoundingClientRect().height), 0);
  assert.equal(await region(header), 'drag');
  assert.deepEqual(await rect(group), { x: 1440 - 138, y: 0, width: 138, height: 44, right: 1440, bottom: 44 });
  assert.equal((await rect(header)).height, 44);
  // Everything in the bar that takes a click is left out of the drag area, and nothing sits under the window buttons.
  for (const control of await header.locator('a, button, input, output').all()) {
    if (!await control.isVisible()) continue;
    assert.equal(await region(control), 'no-drag', await control.evaluate(element => element.outerHTML.slice(0, 80)));
    assert.ok((await rect(control)).right <= 1440 - 138, 'a top bar control sits under the window buttons');
  }
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('link', { name: 'Tasks', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: 'Tasks', exact: true }).waitFor();
  assert.equal(await pageScrolls(page), false);
  await shot(page, 'frame-shell.png');

  // The window was maximized by a double click on the bar or by snapping: the middle button follows.
  setMaximized(true);
  await page.setViewportSize({ width: 1600, height: 900 });
  await group.getByRole('button', { name: 'Restore', exact: true }).waitFor();
  assert.deepEqual(windowCalls, ['state']);
  assert.equal(await pageScrolls(page), false);
});

test('in a window narrow enough for the phone layout the strip sits above the page and the tab bar still ends at the window', async t => {
  const { page } = await open(t, { width: 420, height: 720 });
  await signIn(page);
  assert.equal(await page.locator('.planner-header').count(), 0);
  assert.deepEqual(await rect(page.locator('.window-strip')), { x: 0, y: 0, width: 420, height: 32, right: 420, bottom: 32 });
  assert.equal((await rect(page.locator('.planner-workspace'))).y, 32);
  assert.equal((await rect(page.getByRole('navigation', { name: 'Planner', exact: true }))).bottom, 720);
  // The page heading and its buttons clear the window buttons.
  assert.ok((await rect(page.getByRole('heading', { level: 1 }).first())).y >= 32);
  assert.equal(await pageScrolls(page), false);
  await shot(page, 'frame-phone.png');
});

test('a wide window shows more days instead of an empty stretch', async t => {
  const day = (from, offset) => new Date(Date.parse(from + 'T00:00:00Z') + offset * 86_400_000).toISOString().slice(0, 10);
  const board = args => ({ from: args.from, columns: Array.from({ length: args.days }, (_, offset) => {
    const localDate = day(args.from, offset);
    return { localDate, partial: false, tasks: offset % 3 === 2 ? [] : [
      { ...task(`w-${localDate}-a`, 'Review the release notes', 'ready'), priority: 'normal', rank: 0, plannedDate: localDate, estimateMinutes: 30 },
      { ...task(`w-${localDate}-b`, 'Answer the support queue', 'ready'), priority: 'high', rank: 1, plannedDate: localDate },
    ] };
  }) });
  const { page } = await open(t, { width: 3440, height: 1380 }, { board });
  await signIn(page);
  const columns = page.locator('.board-column');
  const area = page.locator('.board-columns');
  await t.waitFor(async () => assert.equal(await columns.count(), 10), { timeout: 5000 });
  const box = await rect(area);
  const widths = await columns.evaluateAll(all => all.map(column => column.getBoundingClientRect().width));
  assert.ok(widths.every(width => width >= 280 && width < 320 && width === widths[0]), JSON.stringify(widths));
  // The last column ends at the side panel, less the area's own padding, and nothing scrolls sideways.
  assert.ok(Math.abs(box.right - 14 - (await rect(columns.last())).right) < 10, 'the columns stop short of the side panel');
  assert.equal(await area.evaluate(element => element.scrollWidth > element.clientWidth), false);
  await shot(page, 'board-ultrawide.png');

  // At an ordinary width the board keeps its five days, which scroll sideways.
  await page.setViewportSize({ width: 1440, height: 900 });
  await t.waitFor(async () => assert.equal(await columns.count(), 5), { timeout: 5000 });
  assert.deepEqual(await columns.evaluateAll(all => all.map(column => column.getBoundingClientRect().width)), [280, 280, 280, 280, 280]);
  await shot(page, 'board-1440.png');
});

test('docking and scaling keep navigation and actions in one draggable Windows title bar', async t => {
  const { page, transport } = await open(t, { width: 1600, height: 900 });
  transport.navCounts = { inbox: { count: 39, partial: false }, waiting: { count: 0, partial: false } };
  transport.answer = name => name === 'pullRequests:list' ? {
    page: Array.from({ length: 12 }, () => ({ verification: 'verified', pullRequest: { state: 'open', followUp: 'checks_failed' } })),
    isDone: true, continueCursor: 'end',
  } : undefined;
  await signIn(page);
  const header = page.locator('.planner-header');
  await header.locator('.planner-count').getByText('12', { exact: true }).waitFor();
  await page.evaluate(() => globalThis.document.fonts.ready);
  const cdp = await page.context().newCDPSession(page);
  async function resize(width, deviceScaleFactor) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 760, deviceScaleFactor, mobile: false });
    await page.waitForFunction(w => globalThis.innerWidth === w, width);
    if (width <= 800) {
      await header.waitFor({ state: 'detached' });
      assert.equal((await rect(controls(page))).height, 32);
      return;
    }
    await header.waitFor();
    assert.equal((await rect(header)).height, 44, 'header height at ' + width);
    const windowButtons = await rect(controls(page));
    const targets = header.locator('.planner-header-brand, .planner-topnav > nav a, .planner-menu-button, .palette-trigger, .planner-primary-action button, .planner-settings-link');
    assert.equal(await targets.count(), 10);
    const groups = header.locator('.planner-header-brand, .planner-topnav, .planner-header-controls');
    const bounds = await groups.evaluateAll(items => items.map(e => e.getBoundingClientRect().toJSON()));
    assert.ok(bounds[2].x - bounds[1].right >= 12, 'leave space to drag the window');
    assert.equal(await groups.evaluateAll(items => items.every(e => e.scrollWidth <= e.clientWidth)), true, 'groups fit at ' + width);
    await header.getByRole('link', { name: /Pull requests.*12 items/ }).waitFor();
    let edge = 0;
    for (const target of await targets.all()) {
      const box = await rect(target);
      assert.ok(box.width > 0 && box.x >= edge && box.right <= windowButtons.x, 'overlap at ' + width + ' on ' + await target.textContent());
      assert.equal(box.y + box.height / 2, 22, 'vertical alignment at ' + width);
      edge = box.right;
    }
    assert.equal(await pageScrolls(page), false);
  }

  // Only the title bar is horizontal. More must keep every destination and Dot in separate rows.
  async function checkMore() {
    const menu = header.getByRole('region', { name: 'More', exact: true });
    await menu.getByRole('link', { name: /Inbox.*39 items/ }).waitFor();
    assert.equal(await menu.evaluate(el => el.scrollWidth <= el.clientWidth), true, 'More scrolls sideways');
    const box = await rect(menu);
    const links = await menu.getByRole('link').all();
    assert.equal(links.length, 6);
    let edge = box.y;
    for (const link of links) {
      const row = await rect(link);
      assert.ok(row.y >= edge && row.bottom <= box.bottom && row.x >= box.x && row.right <= box.right,
        'More should show a full row for ' + await link.textContent());
      edge = row.bottom;
    }
  }

  async function scaledShot(name) {
    if (!process.env.KLAXON_SCREENSHOT_DIR) return;
    const { data } = await cdp.send('Page.captureScreenshot');
    await writeFile(join(process.env.KLAXON_SCREENSHOT_DIR, name), Buffer.from(data, 'base64'));
  }

  // A 1510 physical pixel window at 150% scale has about 1007 CSS pixels.
  await resize(1007, 1.5);
  await scaledShot('frame-scaled.png');
  await header.getByRole('button', { name: 'More', exact: true }).click();
  await checkMore();
  await scaledShot('frame-more.png');
  await resize(801, 1.75);
  await checkMore();
  assert.ok((await rect(header.locator('.planner-menu'))).right <= 801);
  await page.keyboard.press('Escape');
  await header.getByRole('button', { name: 'Search and commands' }).click();
  await page.getByRole('dialog', { name: 'Search and commands' }).waitFor();
  await page.keyboard.press('Escape');
  await resize(800, 2);
  await resize(1600, 1);
  // Reconnection can add another label in the middle of a monitor change.
  await page.context().setOffline(true);
  await header.getByText('Offline', { exact: true }).waitFor();
  for (const width of [1160, 1101, 1076, 1024, 1016, 936, 900, 801, 1007]) await resize(width, 1.5);
  await page.context().setOffline(false);
  transport.refuseSockets = true;
  await [...transport.sockets][0].disconnect();
  await header.getByText('Reconnecting…', { exact: true }).waitFor();
  for (const width of [1160, 1076, 991, 936, 876, 801]) await resize(width, 1.25);
  transport.refuseSockets = false;
  await page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
  await header.locator('.planner-sync[data-tone="online"]').waitFor({ state: 'attached' });
  await resize(1600, 1);
  await header.getByRole('link', { name: 'Settings' }).click();
  await page.waitForURL(entry + '#/settings');
});
