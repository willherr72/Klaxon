import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';

test('the owner moves an imported copy into the planner in steps, and a stopped move can continue', async t => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const scratch = await mkdtemp(join(root, '.verification-move-into-planner-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await Promise.all([
    writeFile(join(scratch, 'index.html'), '<div id="app"></div><script type="module" src="./main.js"></script>'),
    writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
      import Fixture from './Fixture.svelte';
      mount(Fixture, {target: document.querySelector('#app')});`),
    writeFile(join(scratch, 'Fixture.svelte'), `<script>
      import { getFunctionName } from 'convex/server';
      import { ConvexError } from 'convex/values';
      import Move from '../src/settings/MoveIntoPlanner.svelte';
      const calls = [];
      const replies = [];
      const client = { mutation(ref, args) {
        calls.push({ name: getFunctionName(ref), args });
        const reply = replies.shift();
        return reply.error ? Promise.reject(new ConvexError(reply.error)) : Promise.resolve(reply);
      }};
      globalThis.fixture = { calls, replies, expired: 0, linked: 0 };
    </script>
    <Move {client} workspacePublicId="copy-id" disabled={false}
      onUnauthenticated={() => globalThis.fixture.expired++}
      onWorkspaceLink={event => { event.preventDefault(); globalThis.fixture.linked++; }} />`),
  ]);
  const result = await build({ root: scratch, base: './', configFile: false, plugins: [svelte()],
    logLevel: 'silent', build: { write: false, modulePreload: false } });
  const assets = new Map(result.output.map(file => [file.fileName, file.source ?? file.code]));
  const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const path = url.pathname.slice(1) || 'index.html';
    const body = assets.get(path);
    if (url.origin !== 'https://move.test' || body === undefined) return route.abort();
    return route.fulfill({ body, contentType: path.endsWith('.js') ? 'text/javascript' : 'text/html' });
  });
  await page.goto('https://move.test/');
  const reply = (...values) => page.evaluate(list => globalThis.fixture.replies.push(...list), values);
  const calls = () => page.evaluate(() => globalThis.fixture.calls);
  const step = (done, moved, skipped) => ({ done, moved, skipped, destinationPublicId: 'planner id' });
  const button = page.getByRole('button', { name: 'Move into my planner' });

  // A step that fails stops the move with a retry message; nothing else is called.
  await reply(step(false, 64, 0), { error: 'TRANSIENT' });
  await button.click();
  await page.getByRole('alert').getByText('The move stopped before it finished.').waitFor();
  assert.equal((await calls()).length, 2);
  // Choosing it again continues until the last step reports done.
  await reply(step(false, 70, 1), step(true, 70, 1));
  await button.click();
  const status = page.getByRole('status');
  await status.getByText('Moved into your planner: 70 moved, 1 already there or added to an existing note.').waitFor();
  assert.deepEqual((await calls()).map(call => call.args), Array(4).fill({ workspacePublicId: 'copy-id' }));
  assert.ok((await calls()).every(call => call.name === 'imports:moveIntoPlanner'));
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.equal(await button.count(), 0);
  const link = page.getByRole('link', { name: 'Open your planner' });
  assert.equal(await link.getAttribute('href'), '?workspace=planner%20id#/');
  assert.ok(await link.evaluate(element => element === globalThis.document.activeElement));
  await link.click();
  assert.equal(await page.evaluate(() => globalThis.fixture.linked), 1);
});

test('a refused move explains why and keeps the copy', async t => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const scratch = await mkdtemp(join(root, '.verification-move-refused-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await Promise.all([
    writeFile(join(scratch, 'index.html'), '<div id="app"></div><script type="module" src="./main.js"></script>'),
    writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
      import Fixture from './Fixture.svelte';
      mount(Fixture, {target: document.querySelector('#app')});`),
    writeFile(join(scratch, 'Fixture.svelte'), `<script>
      import { ConvexError } from 'convex/values';
      import Move from '../src/settings/MoveIntoPlanner.svelte';
      const codes = ['LEGACY_MOVE_UNSUPPORTED', 'UNAUTHENTICATED'];
      const client = { mutation: () => Promise.reject(new ConvexError(codes.shift())) };
      globalThis.fixture = { expired: 0 };
    </script>
    <Move {client} workspacePublicId="copy-id" disabled={false}
      onUnauthenticated={() => globalThis.fixture.expired++} onWorkspaceLink={() => {}} />`),
  ]);
  const result = await build({ root: scratch, base: './', configFile: false, plugins: [svelte()],
    logLevel: 'silent', build: { write: false, modulePreload: false } });
  const assets = new Map(result.output.map(file => [file.fileName, file.source ?? file.code]));
  const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const path = url.pathname.slice(1) || 'index.html';
    const body = assets.get(path);
    if (url.origin !== 'https://move.test' || body === undefined) return route.abort();
    return route.fulfill({ body, contentType: path.endsWith('.js') ? 'text/javascript' : 'text/html' });
  });
  await page.goto('https://move.test/');
  const button = page.getByRole('button', { name: 'Move into my planner' });
  await button.click();
  await page.getByRole('alert').getByText(/projects, plans, links or connections added after the import/).waitFor();
  await button.click();
  await page.waitForFunction(() => globalThis.fixture.expired === 1);
  assert.equal(await page.getByRole('link', { name: 'Open your planner' }).count(), 0);
});
