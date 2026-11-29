import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';

test('owner reviews a rehearsal and pages through held records only while connected', async t => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const scratch = await mkdtemp(join(root, '.verification-legacy-review-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await Promise.all([
    writeFile(join(scratch, 'index.html'), '<div id="app"></div><script type="module" src="./main.js"></script>'),
    writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
      import Fixture from './Fixture.svelte';
      mount(Fixture, {target: document.querySelector('#app')});`),
    writeFile(join(scratch, 'Fixture.svelte'), `<script>
      import { getFunctionName } from 'convex/server';
      import { ConvexError } from 'convex/values';
      import Review from '../src/settings/LegacyImportReview.svelte';
      const reads = [];
      const account = () => ({ onUpdate(ref, args, receive, fail) {
        const read = { name: getFunctionName(ref), args, receive, fail, closed: false };
        reads.push(read);
        const cached = globalThis.fixture.cached;
        if (cached !== undefined) queueMicrotask(() => receive(cached));
        const stop = () => read.closed = true;
        stop.getCurrentValue = () => cached;
        return stop;
      }});
      let client = $state.raw(account());
      let workspaceId = $state('rehearsal');
      let disabled = $state(false);
      globalThis.fixture = { reads, expired: 0, switchAccount: () => client = account(),
        switchWorkspace: () => workspaceId = 'another', setDisabled: value => disabled = value,
        reject: (i, code) => reads[i].fail(new ConvexError(code)) };
    </script>
    <Review {client} {disabled} {workspaceId} onUnauthenticated={() => globalThis.fixture.expired++} />`),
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
    if (url.origin !== 'https://rehearsal.test' || body === undefined) return route.abort();
    return route.fulfill({ body, contentType: path.endsWith('.js') ? 'text/javascript' :
      path.endsWith('.css') ? 'text/css' : 'text/html' });
  });
  await page.goto('https://rehearsal.test/');
  const button = name => page.getByRole('button', { name, exact: true });
  const review = button('Review import results');
  const holds = button('Show held records');
  const reads = () => page.evaluate(() => globalThis.fixture.reads.map(({ name, args, closed }) => ({ name, args, closed })));
  const publish = (i, result) => page.evaluate(([i, data]) => globalThis.fixture.reads[i].receive(data), [i, result]);
  const run = { publicId: 'synthetic-run', archiveHash: 'synthetic-digest', state: 'needs_reconciliation',
    destinationTimezone: 'America/Chicago', counts: [{ sourceTable: 'reminders', extracted: 10, imported: 4,
      skipped: 3, rejected: 2, divergent: 1 }], errors: [{ code: 'invalid_parent', message: '2' }] };
  const held = { publicId: 'example', sourceTable: 'reminders', legacyId: 'synthetic-legacy-id',
    candidates: [{ issues: [{ code: 'candidate_issue' }] }, { issues: [{ code: 'second_issue' }] }] };
  await review.waitFor();
  assert.deepEqual(await reads(), []);
  await review.click();
  assert.deepEqual(await reads(), [{ name: 'imports:reviewSummary', args: { workspaceId: 'rehearsal' }, closed: false }]);
  await publish(0, null);
  await page.getByText('No import run has been recorded in this rehearsal.').waitFor();
  assert.equal(await holds.count(), 0);
  await publish(0, run);
  await page.getByText('Needs reconciliation', { exact: true }).waitFor();
  const counts = page.getByRole('table', { name: 'Import counts by table' });
  assert.deepEqual(await counts.locator('tbody tr').allInnerTexts(), ['reminders\t10\t4\t3\t2\t1']);
  await page.getByText('invalid_parent', { exact: true }).waitFor();
  await page.getByLabel('Held record state').selectOption('divergent');
  assert.equal((await reads()).length, 1);
  await holds.click();
  const first = (await reads()).at(-1);
  assert.equal(first.name, 'imports:listHolds');
  assert.deepEqual(first.args, { workspaceId: 'rehearsal', state: 'divergent', paginationOpts: { numItems: 25, cursor: null } });
  await publish(1, { page: [held], continueCursor: 'second', isDone: false });
  const heldTable = page.getByRole('table', { name: 'Held records' });
  for (const field of ['synthetic-legacy-id', 'candidate_issue', 'second_issue']) {
    await heldTable.getByText(field, { exact: true }).waitFor();
  }
  await button('Next page').click();
  assert.equal((await reads()).at(-1).args.paginationOpts.cursor, 'second');
  await publish(2, { page: [], continueCursor: '', isDone: true });
  assert.equal(await page.getByText('synthetic-legacy-id').count(), 0);
  assert.equal(await button('Next page').count(), 0);
  await button('Previous page').click();
  await publish(3, { page: [held], continueCursor: 'second', isDone: false });
  await page.evaluate(() => globalThis.fixture.setDisabled(true));
  assert.ok((await reads()).every(read => read.closed));
  await publish(0, run);
  await publish(3, { page: [held], continueCursor: '', isDone: true });
  assert.equal(await page.getByText('synthetic-legacy-id').count(), 0);
  assert.equal(await counts.count(), 0);
  assert.ok(await review.isDisabled());
  await page.evaluate(() => globalThis.fixture.setDisabled(false));
  await page.evaluate(cached => globalThis.fixture.cached = cached, run);
  await review.click();
  assert.equal(await counts.count(), 0, 'the client may replay a cached summary before the server replies');
  await page.evaluate(() => delete globalThis.fixture.cached);
  await publish(4, run);
  await page.evaluate(() => globalThis.fixture.switchAccount());
  await publish(4, run);
  assert.equal(await counts.count(), 0);
  await review.click();
  await page.evaluate(() => globalThis.fixture.switchWorkspace());
  await page.evaluate(() => globalThis.fixture.reject(5, 'UNAUTHENTICATED'));
  assert.equal(await page.evaluate(() => globalThis.fixture.expired), 0);
  await review.click();
  await publish(6, run);
  await holds.click();
  await page.evaluate(() => globalThis.fixture.reject(7, 'UNAUTHENTICATED'));
  assert.equal(await page.evaluate(() => globalThis.fixture.expired), 1);
  assert.equal(await counts.count(), 0);
});
