import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';

test('browse owned workspaces on demand and discard links after access, connection or account changes', async t => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const scratch = await mkdtemp(join(root, '.verification-owned-workspaces-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await Promise.all([
    writeFile(join(scratch, 'index.html'), '<div id="app"></div><script type="module" src="./main.js"></script>'),
    writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
      import Fixture from './Fixture.svelte';
      mount(Fixture, {target: document.querySelector('#app')});`),
    writeFile(join(scratch, 'Fixture.svelte'), `<script>
      import { getFunctionName } from 'convex/server';
      import { ConvexError } from 'convex/values';
      import OwnedWorkspaces from '../src/settings/OwnedWorkspaces.svelte';
      const reads = [];
      function account() {
        return { onUpdate(ref, {paginationOpts}, receive, fail) {
          if (getFunctionName(ref) !== 'workspaces:list') throw new Error('Unexpected query');
          const read = {cursor: paginationOpts.cursor, receive, fail, closed: false};
          reads.push(read);
          return () => read.closed = true;
        }};
      }
      let client = $state.raw(account());
      let workspaceId = $state('current');
      let disabled = $state(false);
      globalThis.fixture = { reads, expired: 0, switchAccount: () => client = account(),
        setWorkspace: id => workspaceId = id, setDisabled: value => disabled = value,
        fail: (index, code) => reads[index].fail(new ConvexError(code)) };
    </script>
    <OwnedWorkspaces {client} {workspaceId} {disabled} onUnauthenticated={() => globalThis.fixture.expired++} />`),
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
    if (url.origin !== 'https://owned.test' || !url.pathname.startsWith('/app/')) return route.abort();
    const path = url.pathname.slice('/app/'.length) || 'index.html';
    const body = assets.get(path);
    return body === undefined ? route.abort() : route.fulfill({ body,
      contentType: path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html' });
  });
  await page.goto('https://owned.test/app/');
  const button = name => page.getByRole('button', { name, exact: true });
  const links = page.getByRole('link');
  const reads = () => page.evaluate(() => globalThis.fixture.reads.map(({cursor, closed}) => [cursor, closed]));
  const row = (id, role = 'owner') => ({ _id: id, publicId: 'public-' + id, name: 'Personal', role });
  const publish = (index, rows, cursor = '') => page.evaluate(([i, page, next]) =>
    globalThis.fixture.reads[i].receive({ page, isDone: !next, continueCursor: next }), [index, rows, cursor]);
  const browse = button('Browse workspaces');
  await browse.waitFor();
  assert.deepEqual(await reads(), []);
  await browse.click();
  await publish(0, [row('current'), row('member', 'planner'), row('viewer', 'reader')], 'page-two');
  assert.equal(await links.count(), 0);
  await button('Next').click();
  await publish(1, [row('a'), row('b')]);
  assert.deepEqual(await links.allTextContents().then(names => names.map(name => name.trim())),
    ['Personal public-a', 'Personal public-b']);
  assert.deepEqual(await links.evaluateAll(nodes => nodes.map(node => node.href)), [
    'https://owned.test/app/?workspace=public-a#/inbox', 'https://owned.test/app/?workspace=public-b#/inbox',
  ]);
  await publish(1, [row('b')]); // Membership for A revoked while browsing.
  assert.equal(await links.count(), 1);
  await button('Previous').click();
  await publish(1, [row('stale')]);
  assert.equal(await links.count(), 0);
  assert.deepEqual(await reads(), [[null, true], ['page-two', true], [null, false]]);
  await publish(2, [row('a')]);
  await page.evaluate(() => globalThis.fixture.fail(2, 'WORKSPACE_UNAVAILABLE'));
  await page.getByRole('alert').waitFor();
  assert.equal(await links.count(), 0);
  await button('Retry').click();
  await publish(3, [row('a')]);
  await page.evaluate(() => globalThis.fixture.setDisabled(true));
  await publish(3, [row('offline')]);
  assert.equal(await links.count(), 0);
  assert.ok(await browse.isDisabled());
  await page.evaluate(() => globalThis.fixture.setDisabled(false));
  await browse.click();
  await publish(4, [row('a')]);
  await page.evaluate(() => globalThis.fixture.switchAccount());
  await publish(4, [row('old-account')]);
  await browse.waitFor();
  assert.equal(await links.count(), 0);
  await browse.click();
  await page.evaluate(() => globalThis.fixture.setWorkspace('new'));
  await page.evaluate(() => globalThis.fixture.fail(5, 'UNAUTHENTICATED'));
  assert.equal(await page.evaluate(() => globalThis.fixture.expired), 0);
  await browse.click();
  await publish(6, [row('new'), row('current')]);
  assert.equal(await links.count(), 1);
  assert.match(await links.innerText(), /public-current/);
  await page.evaluate(() => globalThis.fixture.fail(6, 'UNAUTHENTICATED'));
  assert.equal(await links.count(), 0);
  assert.equal(await page.evaluate(() => globalThis.fixture.expired), 1);
  await button('Close workspace list').click();
  assert.deepEqual((await reads()).at(-1), [null, true]);
});
