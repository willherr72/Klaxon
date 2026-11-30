import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { before, after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const date = '2026-11-27';
const note = (revision, body) => ({ publicId: 'note', revision, localDate: date, body });
let assets, browser;

before(async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const dir = await mkdtemp(join(root, '.verification-day-note-'));
  try {
    await Promise.all([
      writeFile(join(dir, 'index.html'), '<div id="app"></div><script type="module" src="./main.js"></script>'),
      writeFile(join(dir, 'main.js'), `import { mount } from 'svelte'; import Fixture from './Fixture.svelte';
        mount(Fixture, { target: document.querySelector('#app') });`),
      writeFile(join(dir, 'Fixture.svelte'), `<script>
        import { tick } from 'svelte';
        import { getFunctionName } from 'convex/server';
        import { ConvexError } from 'convex/values';
        import { createDraftRecovery } from '../src/draft-recovery';
        import Editor from '../src/day-notes/DayNoteEditor.svelte';
        const recovery = createDraftRecovery(() => 'day-notes');
        let workspaceId = $state('first'), localDate = $state('2026-11-27'), dirty = $state(false);
        let connectionCount = $state(1), visible = $state(true), count = 1;
        const reads = [], writes = [];
        let cache, drafts;
        const client = {
          connectionState: () => ({ connectionCount: count, isWebSocketConnected: connectionCount !== undefined }),
          onUpdate(ref, args, receive, fail) {
            const read = { name: getFunctionName(ref), args, receive, fail, closed: false };
            reads.push(read);
            if (cache !== undefined) queueMicrotask(() => receive(cache));
            const stop = () => read.closed = true;
            stop.getCurrentValue = () => cache;
            return stop;
          },
          mutation(ref, args) {
            return new Promise((resolve, reject) => writes.push({ name: getFunctionName(ref), args, resolve, reject }));
          }
        };
        function expire() { drafts = recovery.capture(); visible = false; }
        globalThis.fixture = {
          reads, writes, expire,
          publish(note, index = reads.length - 1) { reads[index].receive({ note }); },
          readError(code) { reads.at(-1).fail(new ConvexError(code)); },
          reject(code) { writes.at(-1).reject(code ? new ConvexError(code) : new Error('Missing response')); },
          ack(revision) { writes.at(-1).resolve({ targetPublicId: 'note', revision, workspacePublicId: 'personal', activityEventId: 'event' }); },
          connect(value) { connectionCount = value; if (value) count = value; },
          switchScope(w, d) { workspaceId = w; localDate = d; },
          async restore(w = workspaceId, d = localDate) {
            workspaceId = w; localDate = d; await tick(); recovery.restore(drafts); visible = true;
          },
          cached(note) { cache = { note }; },
        };
      </script>
      <output aria-label="Draft state">{dirty ? 'Dirty' : 'Clean'}</output>
      {#if visible}
        <Editor {client} {workspaceId} {localDate} {connectionCount} disabled={connectionCount === undefined}
          onDirtyChange={value => dirty = value} onUnauthenticated={expire} />
      {/if}`),
    ]);
    const result = await build({ root: dir, base: './', configFile: false, plugins: [svelte()],
      logLevel: 'silent', build: { write: false, modulePreload: false } });
    assets = new Map(result.output.map(file => [file.fileName, file.source ?? file.code]));
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
  browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
});
after(() => browser?.close());

async function visit(t) {
  const page = await browser.newPage();
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  page.setDefaultTimeout(4000);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const path = url.pathname.slice(1) || 'index.html';
    return url.origin === 'https://notes.test' && assets.has(path)
      ? route.fulfill({ body: assets.get(path), contentType: path.endsWith('.js') ? 'text/javascript'
        : path.endsWith('.css') ? 'text/css' : 'text/html' }) : route.abort();
  });
  await page.goto('https://notes.test/');
  await page.waitForFunction(() => globalThis.fixture?.reads.length);
  return {
    page,
    body: page.getByRole('textbox', { name: 'Day note', exact: true }),
    button: name => page.getByRole('button', { name, exact: true }),
    publish: value => page.evaluate(value => globalThis.fixture.publish(value), value),
    writes: () => page.evaluate(() => globalThis.fixture.writes.map(({ name, args }) => [name, args])),
  };
}

test('opening an absent date is read-only until save and clearing an existing note preserves its identity', async t => {
  const { page, body, button, publish, writes } = await visit(t);
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.reads.map(({ name, args }) => [name, args])), [
    ['dayNotes:get', { workspaceId: 'first', localDate: date }],
  ]);
  await publish(null);
  await page.getByText('No note for this date.').waitFor();
  const text = '  First line  \nSecond line\n';
  await body.fill(text);
  assert.deepEqual(await writes(), []);
  await button('Save note').click();
  const [[name, args]] = await writes();
  assert.equal(name, 'dayNotes:save');
  assert.deepEqual(args, { workspaceId: 'first', localDate: date, body: text, expectedRevision: 0,
    operationId: args.operationId });
  assert.match(args.operationId, /^[a-f\d-]{36}$/);
  await publish(note(1, text));
  await page.evaluate(() => globalThis.fixture.ack(1));
  await page.getByText('Clean', { exact: true }).waitFor();
  assert.equal(await body.inputValue(), text);
  await body.fill('');
  await button('Save note').click();
  assert.equal((await writes())[1][1].expectedRevision, 1);
  assert.equal((await writes())[1][1].body, '');
  await publish(note(2, ''));
  await page.evaluate(() => globalThis.fixture.ack(2));
  await page.getByText('Saved note is empty.').waitFor();
  assert.equal(await page.getByText('No note for this date.').count(), 0);
});

test('concurrent edits require reviewing the latest full body before an explicit save', async t => {
  const { page, body, button, publish, writes } = await visit(t);
  await publish(note(4, 'Original'));
  await body.fill('My draft');
  await button('Save note').click();
  await page.evaluate(() => globalThis.fixture.reject({ code: 'REVISION_CONFLICT', currentRevision: 6 }));
  await publish(note(5, 'An intermediate update'));
  assert.ok(await button('Save note').isDisabled());
  assert.ok(await button('Keep my draft').isDisabled());
  await publish(note(6, 'Other writer\nwith two lines'));
  assert.equal(await body.inputValue(), 'My draft');
  await page.getByText('Other writer with two lines', { exact: true }).waitFor();
  await button('Keep my draft').click();
  await publish(note(7, 'More changes'));
  assert.ok(await button('Save note').isDisabled());
  await button('Keep my draft').click();
  assert.equal((await writes()).length, 1);
  await button('Save note').click();
  assert.equal((await writes())[1][1].expectedRevision, 7);
  assert.equal((await writes())[1][1].body, 'My draft');
});

test('unconfirmed writes survive reauthentication and retry exactly once per click after a fresh read', async t => {
  const { page, body, button, publish, writes } = await visit(t);
  await publish(note(8, 'Before'));
  await body.fill('Updated');
  await button('Save note').click();
  await page.evaluate(() => globalThis.fixture.reject());
  await button('Retry save').waitFor();
  await page.evaluate(() => globalThis.fixture.readError('UNAUTHENTICATED'));
  await body.waitFor({ state: 'detached' });
  await page.evaluate(() => globalThis.fixture.restore());
  await publish(note(9, 'Updated'));
  assert.equal(await body.inputValue(), 'Updated');
  assert.ok(await body.isDisabled());
  await page.evaluate(() => globalThis.fixture.connect(undefined));
  assert.ok(await button('Retry save').isDisabled());
  await page.evaluate(() => globalThis.fixture.connect(2));
  assert.ok(await button('Retry save').isDisabled());
  await publish(note(10, 'After mine'));
  await button('Retry save').click();
  const requests = await writes();
  assert.deepEqual(requests[1], requests[0]);
  await page.evaluate(() => globalThis.fixture.ack(9));
  await page.getByText('Clean', { exact: true }).waitFor();
  assert.equal(await body.inputValue(), 'After mine');
});

test('old scope callbacks and cached absent results cannot unlock or leak the previous editor', async t => {
  const { page, body, button, publish, writes } = await visit(t);
  await publish(note(2, 'Private to the first scope'));
  await body.fill('Private draft');
  await button('Save note').click();
  await page.evaluate(() => { globalThis.fixture.cached(null); globalThis.fixture.switchScope('second', '2026-11-28'); });
  await page.waitForFunction(() => globalThis.fixture.reads.length === 2);
  await page.evaluate(() => {
    globalThis.fixture.publish({ publicId: 'old', revision: 3, localDate: '2026-11-27', body: 'Late old result' }, 0);
    globalThis.fixture.reject('UNAUTHENTICATED');
  });
  assert.ok(await body.count() === 0 || await body.isDisabled());
  assert.equal(await page.getByText('No note for this date.').count(), 0);
  await publish(null);
  await body.fill('Second workspace');
  await button('Save note').click();
  assert.equal((await writes())[1][1].workspaceId, 'second');
  assert.equal((await writes())[1][1].localDate, '2026-11-28');
  assert.equal((await writes())[1][1].expectedRevision, 0);
});

test('duplicate imported dates explain how to inspect both originals and preserve a copyable draft', async t => {
  const { page, body, button, publish, writes } = await visit(t);
  await publish(note(3, 'Imported'));
  await body.fill('Unsent changes');
  await button('Save note').click();
  await page.evaluate(() => globalThis.fixture.reject('DAY_NOTE_DATE_CONFLICT'));
  await page.getByRole('alert').filter({ hasText: /workspace export in Settings/i }).waitFor();
  assert.equal(await body.inputValue(), 'Unsent changes');
  assert.ok(await button('Save note').isDisabled());
  await page.evaluate(() => globalThis.fixture.readError('DAY_NOTE_DATE_CONFLICT'));
  await button('Discard draft').click();
  await page.getByText('Clean', { exact: true }).waitFor();
  assert.equal(await body.count(), 0);
  assert.equal((await writes()).length, 1);
});

test('a recovered draft can be discarded when the new session cannot load the date', async t => {
  const { page, body, button, publish, writes } = await visit(t);
  await publish(note(3, 'Original'));
  await body.fill('Unsent changes');
  await page.evaluate(() => globalThis.fixture.readError('UNAUTHENTICATED'));
  await body.waitFor({ state: 'detached' });
  await page.evaluate(() => globalThis.fixture.restore());
  await page.waitForFunction(() => globalThis.fixture.reads.length === 2);
  await page.evaluate(() => globalThis.fixture.readError('TEMPORARY_FAILURE'));
  await page.getByRole('alert').waitFor();
  assert.equal(await body.count(), 0);
  await button('Discard draft').click();
  await page.getByText('Clean', { exact: true }).waitFor();
  assert.deepEqual(await writes(), []);
});

test('last-confirmed time follows accepted reads and survives failures and cached replays', async t => {
  const { page, body, button, publish } = await visit(t);
  await page.clock.setFixedTime(new Date('2026-11-27T09:00:00Z'));
  await publish(note(1, 'Retained note'));
  await page.evaluate(() => globalThis.fixture.connect(undefined));
  const stamp = page.locator('time');
  await stamp.waitFor();
  assert.equal(await stamp.getAttribute('datetime'), '2026-11-27T09:00:00.000Z');
  await page.clock.setFixedTime(new Date('2026-11-27T10:00:00Z'));
  await page.evaluate(() => {
    globalThis.fixture.connect(2);
    globalThis.fixture.readError('TEMPORARY_FAILURE');
    globalThis.fixture.cached({ publicId: 'note', localDate: '2026-11-27', revision: 1, body: 'Retained note' });
  });
  assert.equal(await stamp.getAttribute('datetime'), '2026-11-27T09:00:00.000Z');
  await button('Retry loading note').click();
  await page.waitForFunction(() => globalThis.fixture.reads.length === 2);
  assert.equal(await stamp.getAttribute('datetime'), '2026-11-27T09:00:00.000Z');
  assert.ok(await body.isDisabled());
  await publish(note(1, 'Retained note'));
  await stamp.waitFor({ state: 'detached' });
  await page.evaluate(() => globalThis.fixture.connect(undefined));
  assert.equal(await stamp.getAttribute('datetime'), '2026-11-27T10:00:00.000Z');
});
