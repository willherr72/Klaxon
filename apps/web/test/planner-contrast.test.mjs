import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { deployment, interceptDevelopment, task } from './development-transport.mjs';

const entry = 'https://planner.test/fixture/';
let assets;
let browser;

before(async () => {
  const previous = process.env.KLAXON_PUBLIC_DEV_ORIGIN;
  process.env.KLAXON_PUBLIC_DEV_ORIGIN = deployment;
  try {
    const result = await build({
      root: fileURLToPath(new URL('..', import.meta.url)),
      mode: 'development', logLevel: 'error', build: { write: false },
    });
    assets = new Map(result.output.map(file => [file.fileName, file.source ?? file.code]));
  } finally {
    if (previous === undefined) delete process.env.KLAXON_PUBLIC_DEV_ORIGIN;
    else process.env.KLAXON_PUBLIC_DEV_ORIGIN = previous;
  }
  browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
});
after(() => browser?.close());

// Measure the text paint and its solid backdrop. Refuse unsupported paint effects.
function readPaint(element, pseudo) {
  const style = globalThis.getComputedStyle(element, pseudo);
  const layers = [];
  for (let node = element; node; node = node.parentElement) {
    const s = globalThis.getComputedStyle(node);
    if (s.opacity !== '1' || s.backgroundImage !== 'none' || s.filter !== 'none' ||
        s.mixBlendMode !== 'normal' || s.backdropFilter !== 'none') throw Error('Unsupported paint on ' + node.tagName);
    layers.unshift(s.backgroundColor);
  }
  if (style.textShadow !== 'none' || style.opacity !== '1') throw Error('Unsupported text paint');
  return { foreground: style.webkitTextFillColor, layers, size: parseFloat(style.fontSize), weight: Number(style.fontWeight) };
}

function composite(color, backdrop) {
  const parts = /^rgba?\(([^)]+)\)$/.exec(color);
  assert.ok(parts, 'Expected computed sRGB, got ' + color);
  const [r, g, b, a = 1] = parts[1].split(',').map(Number);
  if (a === 1) return [r, g, b];
  if (!backdrop) return undefined;
  return [r, g, b].map((v, i) => v * a + backdrop[i] * (1 - a));
}

function luminance(rgb) {
  const [r, g, b] = rgb.map(channel => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

for (const width of [1280, 390]) {
  for (const theme of ['light', 'dark']) {
    test(`Development planner text contrast at ${width}px in ${theme} mode`, { timeout: 60_000 }, async t => {
      const context = await browser.newContext({
        viewport: { width, height: 850 }, colorScheme: theme === 'dark' ? 'light' : 'dark', serviceWorkers: 'block',
      });
      t.after(() => context.close());
      const fixture = await interceptDevelopment(context, t, entry);
      await context.route(entry + '**', route => {
        const file = route.request().url().slice(entry.length) || 'index.html';
        assert.ok(assets.has(file), 'missing local asset ' + file);
        const contentType = file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'text/html';
        return route.fulfill({ body: assets.get(file), contentType });
      });
      // Phones choose the theme in Settings, which saves this value; desktop uses the top-bar toggle below.
      if (width === 390) await context.addInitScript(value => globalThis.localStorage.setItem('klaxon.planner.theme', value), theme);
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      await page.goto(entry + '#/today');
      await page.getByLabel('Username').fill('test-owner');
      await page.getByLabel('Password').fill('inert-password');
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      const item = { ...task('contrast', 'Check the instrument'), estimateMinutes: 15, description: 'Inspect the housing.' };
      const phone = width === 390;
      // Phones show the Tasks page on this route (Upcoming first); desktop shows Today.
      if (phone) {
        const upcoming = await fixture.upcomingRequested.next();
        upcoming.respond([{ date: upcoming.args.from, publicId: item.publicId, title: item.title, kind: 'deadline' }]);
      } else {
        (await fixture.agendaRequested.next()).respond({ planned: [item] });
      }
      const more = page.getByRole('button', { name: 'More', exact: true });
      if (width !== 390) {
        const toggle = page.getByRole('button', { name: /^Switch to (light|dark) theme$/ });
        if (await toggle.getAttribute('aria-label') !== `Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`) await toggle.click();
      }
      assert.equal(await page.getByRole('main').evaluate(el => globalThis.getComputedStyle(el).colorScheme), theme);
      const failures = [];
      async function check(name, locator, pseudo = null) {
        await locator.scrollIntoViewIfNeeded();
        assert.ok(await locator.isVisible(), name);
        assert.ok(await locator.isEnabled(), name);
        const { foreground, layers, size, weight } = await locator.evaluate(readPaint, pseudo);
        const background = layers.reduce((backdrop, layer) => composite(layer, backdrop), undefined);
        assert.ok(background, 'Missing opaque backdrop for ' + name);
        const ink = composite(foreground, background);
        const [lo, hi] = [luminance(ink), luminance(background)].sort((a, b) => a - b);
        const ratio = (hi + 0.05) / (lo + 0.05);
        const threshold = size >= 24 || (weight >= 700 && size >= 14 * 96 / 72) ? 3 : 4.5;
        const line = `${name} ${ink} on ${background}, ${size}px/${weight}, ${ratio.toFixed(3)}:1 (AA ${threshold})`;
        t.diagnostic(line);
        if (ratio < threshold) failures.push(line);
      }
      t.diagnostic('Chromium ' + browser.version());
      if (phone) {
        await check('Tasks heading', page.getByRole('heading', { name: 'Tasks', exact: true, level: 1 }));
        await check('Page subtitle', page.getByText('Everything beyond today', { exact: true }));
        await check('Selected tab', page.getByRole('tab', { name: 'Upcoming', exact: true }));
        await check('Other tab', page.getByRole('tab', { name: /^Waiting/ }));
        await check('Day label', page.getByRole('heading', { level: 2 }).first());
        await check('Due label', page.getByText('Due', { exact: true }));
      } else {
        await check('Today heading', page.getByRole('heading', { name: 'Today', exact: true }));
        await check('Today tab', page.getByRole('navigation', { name: 'Tasks', exact: true }).getByRole('link', { name: 'Today', exact: true }));
        await check('Upcoming tab', page.getByRole('navigation', { name: 'Tasks', exact: true }).getByRole('link', { name: 'Upcoming', exact: true }));
      }
      if (phone) {
        // Tasks, which holds Today, is in the More sheet, with the workspace card and Sign out at its foot.
        await more.click();
        const active = page.getByRole('region', { name: 'More' }).getByRole('link', { name: 'Tasks', exact: true });
        assert.equal(await active.getAttribute('aria-current'), 'page');
        await check('Tasks active navigation', active);
        await check('Workspace status', page.getByRole('region', { name: 'More' }).getByText('Personal', { exact: true }));
        await check('Sign out', page.getByRole('button', { name: 'Sign out', exact: true }));
        await more.click();
      } else {
        // Desktop keeps Tasks in the top bar, on the darker window chrome; the workspace is its avatar there.
        const bar = page.getByRole('navigation', { name: 'Planner', exact: true });
        const active = bar.getByRole('link', { name: 'Tasks', exact: true });
        assert.equal(await active.getAttribute('aria-current'), 'page');
        await check('Tasks active navigation', active);
        await check('Other navigation', bar.getByRole('link', { name: 'Calendar', exact: true }));
        await check('More menu', more);
        await check('Search field', page.getByRole('button', { name: 'Search and commands' }));
        await check('Workspace avatar', page.locator('.planner-header-workspace .workspace-avatar'));
        await check('Sign out', page.getByRole('button', { name: 'Sign out', exact: true }));
      }
      if (width === 390) {
        const bar = page.getByRole('navigation', { name: 'Planner', exact: true });
        await check('Bottom tab', bar.getByRole('link', { name: 'Calendar', exact: true }));
        await check('Current bottom tab', more);
      }
      const open = page.getByRole('button', { name: item.title, exact: true });
      await check('Task name', open);
      if (!phone) await check('Task estimate', page.getByText('15 min', { exact: true }));
      await open.click();
      (await fixture.taskRequested.next()).respond(item);
      const detail = page.getByRole('region', { name: 'Task details' });
      const title = detail.getByLabel('Title', { exact: true });
      await title.waitFor();
      if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.KLAXON_SCREENSHOT_DIR}/task-${width}-${theme}.png` });
      await check('Detail heading', detail.getByRole('heading', { name: 'Task details' }));
      await check('Title input', title);
      await check('Description', detail.getByLabel('Description / notes'));
      // The quick chips draw their value as text over an invisible control.
      await check('Planned date chip', detail.locator('.task-detail-chip').filter({ has: page.getByLabel('Planned date') }).locator('span').first());
      await check('Estimate chip', detail.locator('.task-detail-chip').filter({ has: page.getByLabel('Estimate') }).locator('span').first());
      await check('Notes label', detail.locator('.task-detail-kicker'));
      await detail.getByText('More options', { exact: true }).click();
      await check('More options hint', detail.getByText('Source', { exact: true }));
      await check('Status select', detail.getByRole('combobox', { name: /^Status\b/ }));
      await detail.getByLabel('Deadline type').selectOption('instant');
      const zone = detail.getByPlaceholder('America/Chicago');
      assert.ok(await zone.evaluate(el => el.matches(':placeholder-shown')));
      await check('Deadline timezone placeholder', zone, '::placeholder');
      if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.KLAXON_SCREENSHOT_DIR}/task-more-${width}-${theme}.png`, fullPage: true });
      assert.deepEqual(failures, []);
    });
  }
}
