import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { deployment, interceptDevelopment, task, workingWeek } from './development-transport.mjs';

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
      // The theme is chosen in Settings, which saves this value.
      await context.addInitScript(value => globalThis.localStorage.setItem('klaxon.planner.theme', value), theme);
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      await page.goto(entry + '#/today');
      await page.getByLabel('Username').fill('test-owner');
      await page.getByLabel('Password').fill('inert-password');
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      const item = { ...task('contrast', 'Check the instrument'), estimateMinutes: 15, description: 'Inspect the housing.' };
      const phone = width === 390;
      // This route is the Tasks page at every width, with Upcoming first.
      const upcoming = await fixture.upcomingRequested.next();
      upcoming.respond([{ date: upcoming.args.from, publicId: item.publicId, title: item.title, kind: 'deadline' }]);
      const more = page.getByRole('button', { name: 'More', exact: true });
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
      await check('Tasks heading', page.getByRole('heading', { name: 'Tasks', exact: true, level: 1 }));
      await check('Page subtitle', page.getByText('Everything beyond today', { exact: true }));
      await check('Selected tab', page.getByRole('tab', { name: 'Upcoming', exact: true }));
      await check('Other tab', page.getByRole('tab', { name: /^Waiting/ }));
      await check('Week label', page.getByText('This week', { exact: true }));
      await check('Day label', page.getByRole('heading', { level: 2 }).first());
      await check('Due label', page.getByText('Due', { exact: true }));
      if (phone) {
        // Tasks is in the More sheet, with the workspace card and Sign out at its foot.
        await more.click();
        const active = page.getByRole('region', { name: 'More' }).getByRole('link', { name: 'Tasks', exact: true });
        assert.equal(await active.getAttribute('aria-current'), 'page');
        await check('Tasks active navigation', active);
        await check('Workspace status', page.getByRole('region', { name: 'More' }).getByText('Personal', { exact: true }));
        await check('Sign out', page.getByRole('button', { name: 'Sign out', exact: true }));
        await more.click();
      } else {
        const bar = page.getByRole('navigation', { name: 'Planner', exact: true });
        await check('Projects navigation', bar.getByRole('link', { name: 'Projects', exact: true }));
        await more.click();
        const active = page.getByRole('navigation', { name: 'More planner destinations' }).getByRole('link', { name: 'Tasks', exact: true });
        assert.equal(await active.getAttribute('aria-current'), 'page');
        await check('Tasks active navigation', active);
        await page.keyboard.press('Escape');
        await check('Other navigation', bar.getByRole('link', { name: 'Calendar', exact: true }));
        await check('More menu', more);
        await check('Search field', page.getByRole('button', { name: 'Search and commands' }));
        await check('New task', page.getByRole('button', { name: 'New task', exact: true }));
      }
      if (width === 390) {
        const bar = page.getByRole('navigation', { name: 'Planner', exact: true });
        await check('Bottom tab', bar.getByRole('link', { name: 'Calendar', exact: true }));
        await check('Current bottom tab', more);
      }
      const open = page.getByRole('button', { name: item.title, exact: true });
      await check('Task name', open);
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
      // An empty field's placeholder text: "Waiting for" shows Nobody until someone is named.
      const waiting = detail.getByPlaceholder('Nobody');
      assert.ok(await waiting.evaluate(el => el.matches(':placeholder-shown')));
      await check('Waiting for placeholder', waiting, '::placeholder');
      if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.KLAXON_SCREENSHOT_DIR}/task-more-${width}-${theme}.png`, fullPage: true });
      assert.deepEqual(failures, []);
    });
  }
}

/** Opens the signed-in planner at a route and returns a contrast check that collects failures. */
async function openPlanner(t, width, theme, hash) {
  const context = await browser.newContext({
    viewport: { width, height: 850 }, colorScheme: theme === 'dark' ? 'light' : 'dark', serviceWorkers: 'block',
  });
  t.after(() => context.close());
  const fixture = await interceptDevelopment(context, t, entry);
  fixture.answer = workingWeek();
  await context.route(entry + '**', route => {
    const file = route.request().url().slice(entry.length) || 'index.html';
    assert.ok(assets.has(file), 'missing local asset ' + file);
    const contentType = file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'text/html';
    return route.fulfill({ body: assets.get(file), contentType });
  });
  await context.addInitScript(value => globalThis.localStorage.setItem('klaxon.planner.theme', value), theme);
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  // Wednesday of the scripted week, mid-morning.
  await page.clock.setFixedTime(new Date('2026-12-02T10:40:00Z'));
  await page.goto(entry + hash);
  await page.getByLabel('Username').fill('test-owner');
  await page.getByLabel('Password').fill('inert-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const failures = [];
  async function check(name, locator, pseudo = null) {
    await locator.scrollIntoViewIfNeeded();
    assert.ok(await locator.isVisible(), name);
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
  return { page, check, failures };
}

for (const width of [1280, 390]) {
  for (const theme of ['light', 'dark']) {
    test(`Projects text contrast at ${width}px in ${theme} mode`, { timeout: 60_000 }, async t => {
      const { page, check, failures } = await openPlanner(t, width, theme, '#/projects');
      const card = page.locator('.kp-nav', { hasText: 'Klaxon' });
      await card.getByText('9 open · 1 waiting').waitFor();
      await check('Projects heading', page.getByRole('heading', { level: 1, name: 'Projects', exact: true }));
      await check('Project count', page.getByText('5 projects', { exact: true }));
      const areas = page.getByRole('tablist', { name: 'Areas' });
      await check('Chosen area', areas.getByRole('tab', { name: 'All', exact: true }));
      await check('Other area', areas.getByRole('tab', { name: 'Work', exact: true }));
      await check('Area label', page.getByRole('heading', { level: 2, name: 'Work', exact: true }));
      await check('Project name', card.locator('.kp-nav-text'));
      await check('Project counts', card.locator('.kp-sub'));
      await check('Project initial', card.locator('.kp-mark'));
      await check('Show archived', page.getByRole('button', { name: 'Show archived', exact: true }));
      await card.click();
      await page.getByRole('button', { name: 'Fix CSV export dropping time zones', exact: true }).waitFor();
      await check('Project title', page.getByRole('heading', { level: 1, name: 'Klaxon', exact: true }));
      await check('Project summary', page.getByText('Work · 9 open · 1 waiting', { exact: true }));
      await check('Back row label', page.locator('.projects-crumb'));
      await check('Add task placeholder', page.getByRole('textbox', { name: 'Add a task to Klaxon' }), '::placeholder');
      const grouping = page.getByRole('combobox', { name: 'Group by' });
      await check('Group by', grouping);
      await check('Status heading', page.getByRole('heading', { level: 2, name: /^Ready\b/ }));
      await check('Status count', page.locator('.projects-count').first());
      await grouping.selectOption('lanes');
      await check('Lane label', page.getByRole('heading', { level: 2, name: 'Now', exact: true }));
      await check('Task title', page.getByRole('button', { name: 'Fix CSV export dropping time zones', exact: true }));
      await check('Planned day', page.locator('.kp-card', { hasText: 'Fix CSV export' }).getByText('Today', { exact: true }));
      await check('In progress', page.getByText('In progress', { exact: true }));
      await check('Waiting on', page.getByText('Waiting on IT', { exact: true }));
      await check('Lane control', page.getByRole('combobox', { name: 'Move “Fix CSV export dropping time zones” to lane' }));
      await check('Show finished tasks', page.getByRole('button', { name: 'Show finished tasks', exact: true }));
      if (width > 800) {
        await page.getByRole('group', { name: 'Layout' }).getByRole('button', { name: 'Board', exact: true }).click();
        await check('Chosen layout', page.getByRole('group', { name: 'Layout' }).getByRole('button', { name: 'Board', exact: true }));
        await check('Other layout', page.getByRole('group', { name: 'Layout' }).getByRole('button', { name: 'List', exact: true }));
        await check('Lane count', page.locator('.projects-count').first());
        await check('New lane', page.getByRole('button', { name: 'New lane', exact: true }));
      }
      await page.getByRole('button', { name: 'Project options' }).click();
      const sheet = page.getByRole('dialog', { name: 'Project options' });
      await check('Sheet title', sheet.getByRole('heading', { name: 'Project options' }));
      await check('Field label', sheet.getByText('Name', { exact: true }));
      await check('Name field', sheet.getByRole('textbox', { name: 'Name', exact: true }));
      await check('Lane name', sheet.getByRole('list', { name: 'Lanes' }).getByText('Next', { exact: true }));
      await check('New lane placeholder', sheet.getByRole('textbox', { name: 'New lane' }), '::placeholder');
      await check('Project ID', sheet.getByRole('textbox', { name: 'Project ID' }));
      await check('Archive project', sheet.getByRole('button', { name: 'Archive project', exact: true }));
      assert.deepEqual(failures, []);
    });

    test(`Calendar text contrast at ${width}px in ${theme} mode`, { timeout: 60_000 }, async t => {
      const { page, check, failures } = await openPlanner(t, width, theme, '#/calendar');
      await check('Calendar heading', page.getByRole('heading', { level: 1, name: 'Calendar', exact: true }));
      const strip = page.getByRole('group', { name: 'Days of this week' });
      await check('Chosen day name', strip.getByRole('button', { pressed: true }).locator('.kp-day-name'));
      await check('Chosen day number', strip.getByRole('button', { pressed: true }).locator('.kp-day-number'));
      await check('Other day name', strip.getByRole('button', { name: /^Friday/ }).locator('.kp-day-name'));
      await check('Other day number', strip.getByRole('button', { name: /^Friday/ }).locator('.kp-day-number'));
      if (width > 800) {
        const today = page.getByRole('region', { name: 'Wednesday, December 2', exact: true });
        await today.getByText('Daily standup').waitFor();
        await check('Month and zone', page.getByText('December 2026 · UTC', { exact: true }));
        await check('Today button', page.getByRole('button', { name: 'Today', exact: true }));
        await check('Chosen view', page.getByRole('button', { name: 'Week', exact: true }));
        await check('Other view', page.getByRole('button', { name: 'Day', exact: true }));
        await check('New time block', page.getByRole('button', { name: 'New time block', exact: true }));
        await check('Hour label', page.locator('.cald-gutter span').nth(9));
        await check('All-day label', page.locator('.cald-allday-label'));
        await check('All-day entry', page.getByRole('list', { name: 'All day, Thursday, December 3' }).getByRole('listitem'));
        await check('Quiet all-day entry', page.getByRole('list', { name: 'All day, Wednesday, December 2' }).getByRole('listitem'));
        // Day view gives each item room for its second line.
        await page.getByRole('button', { name: 'Day', exact: true }).click();
        const block = today.locator('.cald-item', { hasText: 'Fix CSV export' });
        await check('Time block title', block.locator('b'));
        await check('Time block detail', block.locator('small'));
        const meeting = today.locator('.cald-item', { hasText: '1:1 with Sam' });
        await check('Meeting title', meeting.locator('b'));
        const side = page.getByRole('region', { name: 'To schedule', exact: true });
        await check('Side heading', side.getByRole('heading', { name: 'To schedule', exact: true }));
        await check('Side date', side.getByText('Wednesday, December 2', { exact: true }));
        await check('Side hint', side.getByText(/^Choose a task to give it a time/));
        await check('Task group label', side.getByRole('heading', { name: 'Planned for this day', exact: true }));
        await check('Task to schedule', side.getByRole('button', { name: 'Schedule Flaky Android login test' }));
        await check('Estimate', side.locator('.cal-dur [aria-hidden]').first());
        await page.getByRole('button', { name: 'Schedule Flaky Android login test' }).click();
        const form = page.getByRole('form', { name: 'New time block' });
        await check('Editor heading', form.getByRole('heading', { name: 'New time block' }));
        await check('Editor task', form.getByText('Flaky Android login test', { exact: true }));
        await check('Editor label', form.getByText('Start', { exact: true }));
        await check('Editor field', form.getByLabel('Start', { exact: true }));
        await check('Editor hint', form.getByText(/^Times in UTC/));
        await check('Review placement', form.getByRole('button', { name: 'Review placement', exact: true }));
        await check('Cancel', form.getByRole('button', { name: 'Cancel', exact: true }));
        // A quiet meeting, one that leaves the time free, on its own day.
        await form.getByRole('button', { name: 'Cancel', exact: true }).click();
        await strip.getByRole('button', { name: /^Thursday/ }).click();
        const quiet = page.getByRole('region', { name: 'Thursday, December 3', exact: true }).locator('.cald-item', { hasText: 'Lunch and learn' });
        await check('Quiet meeting title', quiet.locator('b'));
        await check('Quiet meeting detail', quiet.locator('small'));
      } else {
        const today = page.getByRole('group', { name: 'Schedule for Wednesday, December 2' });
        await today.getByText('Daily standup').waitFor();
        await check('Month', page.getByText('December 2026', { exact: true }));
        await check('Hour label', today.locator('.kp-cal-hour span').nth(2));
        const block = today.locator('.kp-cal-event', { hasText: 'Fix CSV export' });
        await check('Time block title', block.locator('b'));
        await check('Time block detail', block.locator('small'));
        await check('Meeting title', today.locator('.kp-cal-event', { hasText: '1:1 with Sam' }).locator('b'));
        const tray = page.getByRole('region', { name: 'To schedule' });
        await check('Tray title', tray.locator('.kp-cal-traytitle'));
        await check('Task to schedule', tray.locator('.kp-cal-pick > span').first());
        await check('Estimate', tray.locator('.kp-cal-dur [aria-hidden]').first());
      }
      assert.deepEqual(failures, []);
    });
  }
}
