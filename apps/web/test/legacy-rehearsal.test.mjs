import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { legacyImportFixture, legacyImportMalformedCandidateFixture } from '../../backend/test/legacyImportFixture.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
let browser;
let assets;
before(async () => {
  const scratch = await mkdtemp(join(root, '.verification-legacy-rehearsal-'));
  try {
    await Promise.all([
      writeFile(join(scratch, 'index.html'), '<div id="app"></div><script type="module" src="./main.js"></script>'),
      writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
        import Fixture from './Fixture.svelte';
        mount(Fixture, { target: document.querySelector('#app') });`),
      writeFile(join(scratch, 'Fixture.svelte'), `<script>
        import { tick } from 'svelte';
        import { getFunctionName } from 'convex/server';
        import { ConvexError } from 'convex/values';
        import { createDraftRecovery } from '../src/draft-recovery';
        import LegacyRehearsal from '../src/settings/LegacyRehearsal.svelte';
        let mounted = $state(true);
        let disabled = $state(false);
        let workspaceId = $state('source');
        let dirty = $state(false);
        let uncertain = $state(false);
        const recovery = createDraftRecovery(() => '#/settings');
        const writes = [];
        const reads = [];
        let complete, fail;
        const makeClient = () => ({ mutation(ref, args) {
          writes.push({ name: getFunctionName(ref), args });
          return new Promise((resolve, reject) => { complete = resolve; fail = reject; });
        }, onUpdate(ref, args, receive, reject) {
          const read = { name: getFunctionName(ref), args, receive, reject, closed: false };
          reads.push(read);
          return () => { read.closed = true; };
        }});
        let client = $state.raw(makeClient());
        globalThis.fixture = { writes, reads, complete: value => complete(value ?? {workspacePublicId: 'copy', runPublicId: 'run'}),
          fail: code => fail(code ? new ConvexError(code) : new Error('disconnected')),
          disabled: value => disabled = value, account: () => client = makeClient(),
          workspace: () => workspaceId = 'other', expired: 0,
          recover: async () => {
            const snapshot = recovery.capture();
            mounted = false;
            await tick();
            recovery.restore(snapshot);
            mounted = true;
          },
        };
      </script>
      {#if mounted}
        <LegacyRehearsal {client} {workspaceId} {disabled} onUnauthenticated={() => globalThis.fixture.expired++}
          onDirtyChange={(d, u) => {dirty = d; uncertain = u}} onWorkspaceLink={event => event.preventDefault()} />
      {/if}
      <output aria-label="Draft">{dirty ? 'dirty' : 'clean'} {uncertain ? 'uncertain' : 'idle'}</output>`),
    ]);
    const result = await build({ root: scratch, base: './', configFile: false, plugins: [svelte()],
      logLevel: 'silent', build: { write: false, modulePreload: false } });
    assets = new Map(result.output.map(file => [file.fileName, file.source ?? file.code]));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
});
after(() => browser?.close());

async function open(t) {
  const page = await browser.newPage();
  t.after(() => page.close());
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
  return page;
}

const artifacts = { ...legacyImportFixture, manifest: legacyImportFixture.manifest + '\r\n' };
const exportFiles = archive => Object.entries(archive).map(([key, text]) => ({
  name: key + '.json', mimeType: 'application/json', buffer: Buffer.from(text),
}));
const files = exportFiles(artifacts);
const button = (page, name) => page.getByRole('button', { name, exact: true });
const picker = page => page.getByLabel('Legacy export files');
const writes = page => page.evaluate(() => globalThis.fixture.writes);
async function review(page) {
  await picker(page).setInputFiles(files.toReversed());
  await page.getByLabel('Rehearsal timezone').fill('America/Chicago');
  await button(page, 'Review rehearsal').click();
}

test('only explicit confirmation transfers exact file contents; a recovered retry reuses the original request', async t => {
  const page = await open(t);
  // A browser has no native side to open a Klaxon 1 backup, so the exported files are its only source.
  assert.equal(await page.getByLabel('Klaxon 1 backup').count() + await page.getByLabel('Backup passphrase').count(), 0);
  assert.equal(await button(page, 'Use a Klaxon 1 backup instead').count(), 0);
  await review(page);
  for (const file of files) await page.getByText(file.name, { exact: true }).waitFor();
  await page.getByText('America/Chicago', { exact: true }).waitFor();
  const manifestHash = createHash('sha256').update(artifacts.manifest).digest('hex');
  await page.getByText(manifestHash, { exact: true }).waitFor();
  assert.deepEqual(await writes(page), []);
  await button(page, 'Create rehearsal').click();
  await page.getByText('dirty uncertain').waitFor();
  const [attempt] = await writes(page);
  assert.equal(attempt.name, 'imports:rehearse');
  assert.match(attempt.args.operationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(attempt.args, { workspaceId: 'source', operationId: attempt.args.operationId,
    timezone: 'America/Chicago', ...artifacts });
  await page.evaluate(() => globalThis.fixture.fail());
  await page.getByRole('alert').waitFor();
  await page.evaluate(() => globalThis.fixture.recover());
  await button(page, 'Retry rehearsal').waitFor();
  await page.getByText(manifestHash, { exact: true }).waitFor();
  await page.evaluate(() => globalThis.fixture.disabled(true));
  assert.equal(await button(page, 'Retry rehearsal').isDisabled(), true);
  await page.evaluate(() => globalThis.fixture.disabled(false));
  assert.deepEqual(await writes(page), [attempt]);
  await button(page, 'Retry rehearsal').click();
  assert.deepEqual(await writes(page), [attempt, attempt]);
  await page.evaluate(() => globalThis.fixture.complete());
  const link = page.getByRole('link', { name: 'Open the imported copy' });
  await link.waitFor();
  assert.equal(await link.getAttribute('href'), '?workspace=copy#/settings');
  await page.getByText('clean idle').waitFor();
});

test('checks both artifact hashes before review and accepts a corrected selection', async t => {
  const page = await open(t);
  const unfinished = { ...JSON.parse(artifacts.manifest), status: 'writing' };
  await picker(page).setInputFiles(exportFiles({ ...artifacts, manifest: JSON.stringify(unfinished) }));
  await page.getByRole('alert').filter({ hasText: 'completed legacy export' }).waitFor();
  assert.ok(await button(page, 'Review rehearsal').isDisabled());
  for (const key of ['report', 'projection']) {
    await picker(page).setInputFiles(exportFiles({ ...artifacts, [key]: artifacts[key] + '\n' }));
    await page.getByRole('alert').filter({ hasText: key + '.json checksum differs' }).waitFor({ timeout: 2500 });
    assert.ok(await button(page, 'Review rehearsal').isDisabled());
    assert.deepEqual(await writes(page), []);
  }
  await review(page);
  assert.ok(await button(page, 'Create rehearsal').isEnabled());
  assert.deepEqual(await writes(page), []);
});

test('a checksum that finishes after a workspace switch cannot offer the previous files for review', async t => {
  const page = await open(t);
  await page.evaluate(() => {
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let calls = 0;
    crypto.subtle.digest = async (...args) => {
      const hash = await digest(...args);
      if (++calls === 2) await new Promise(resolve => { globalThis.finishChecksum = resolve; });
      return hash;
    };
  });
  await picker(page).setInputFiles(files);
  await page.waitForFunction(() => Boolean(globalThis.finishChecksum));
  await page.evaluate(() => globalThis.fixture.workspace());
  await page.getByText('clean idle').waitFor();
  await page.evaluate(() => globalThis.finishChecksum());
  await page.evaluate(() => new Promise(resolve => globalThis.requestAnimationFrame(resolve)));
  assert.ok(await button(page, 'Review rehearsal').isDisabled());
  assert.deepEqual(await writes(page), []);
});

test('rejects incomplete, oversized and non-UTF-8 file sets; validation errors return focus to the picker', async t => {
  const page = await open(t);
  const input = picker(page);
  await input.setInputFiles([files[0]]);
  await page.getByRole('alert').filter({ hasText: 'manifest.json' }).waitFor();
  await input.setInputFiles([{ ...files[0], buffer: Buffer.alloc(1024 * 1024) }, ...files.slice(1)]);
  await page.getByRole('alert').filter({ hasText: '1 MiB' }).waitFor();
  await input.setInputFiles([{ ...files[0], buffer: Buffer.from([0xff]) }, ...files.slice(1)]);
  await page.getByRole('alert').filter({ hasText: 'UTF-8' }).waitFor();
  await input.setInputFiles(files);
  await page.getByLabel('Rehearsal timezone').fill('Mars/West');
  await button(page, 'Review rehearsal').click();
  await page.getByRole('alert').filter({ hasText: 'timezone' }).waitFor();
  assert.deepEqual(await writes(page), []);
  await page.getByLabel('Rehearsal timezone').fill('UTC');
  await button(page, 'Review rehearsal').click();
  await button(page, 'Cancel rehearsal').click();
  assert.ok(await input.evaluate(el => el === el.ownerDocument.activeElement));
  assert.deepEqual(await writes(page), []);
  await review(page);
  await button(page, 'Create rehearsal').click();
  await page.evaluate(() => globalThis.fixture.fail('LEGACY_IMPORT_CHECKSUM'));
  await page.getByRole('alert').filter({ hasText: 'checksum' }).waitFor();
  assert.ok(await input.evaluate(el => el === el.ownerDocument.activeElement));
  assert.equal(await button(page, 'Retry rehearsal').count(), 0);
  await page.getByText('clean idle').waitFor();
});

test('ignores an old account or workspace response, including authentication failures', async t => {
  for (const swap of ['account', 'workspace']) {
    const page = await open(t);
    await review(page);
    await button(page, 'Create rehearsal').click();
    await page.evaluate(key => globalThis.fixture[key](), swap);
    await page.getByText('clean idle').waitFor();
    await page.evaluate(() => globalThis.fixture.fail('UNAUTHENTICATED'));
    assert.equal(await page.evaluate(() => globalThis.fixture.expired), 0);
    assert.equal(await page.getByRole('alert').count(), 0);
    assert.equal(await page.getByRole('link').count(), 0);
  }
});

// This export has 9 projected rows, 1 tombstone, 10 issues, 4 divergences and
// 7 candidate variants. One candidate came from two origins.
function capacityArchive(extraIssues, sourceCount) {
  const manifest = JSON.parse(legacyImportMalformedCandidateFixture.manifest);
  const projection = JSON.parse(legacyImportMalformedCandidateFixture.projection);
  const report = JSON.parse(legacyImportMalformedCandidateFixture.report);
  const emptyCounts = Object.fromEntries(Object.keys(manifest.sources.alpha.counts).map(key => [key, 0]));
  for (let i = 2; i < sourceCount; i++) {
    const origin = 'private-source-' + i;
    manifest.sources[origin] = { counts: emptyCounts, states: { tasks: {}, reminders: {} }, sha256: 'a'.repeat(64) };
    projection.observedOrder[origin] = { lanes: [], tasksByLane: {}, stepsByTask: {} };
  }
  const issue = { code: 'unknown_settings', count: 1, origin: 'alpha', severity: 'review' };
  report.issues.push(...Array(extraIssues).fill(issue));
  report.issueCounts.unknown_settings = extraIssues;
  const data = { projection: JSON.stringify(projection), report: JSON.stringify(report) };
  for (const [key, text] of Object.entries(data)) {
    manifest.artifacts[key + '.json'] = createHash('sha256').update(text).digest('hex');
  }
  return { ...data, manifest: JSON.stringify(manifest) };
}

test('shows exceeded entry and source limits locally and accepts a replacement at both limits', async t => {
  const page = await open(t);
  const input = picker(page);
  const over = capacityArchive(1970, 9);
  await input.setInputFiles(exportFiles(over));
  const alert = page.getByRole('alert');
  await alert.waitFor();
  const message = await alert.innerText();
  assert.match(message.replaceAll(',', ''), /2001.*2000/s);
  assert.match(message, /9 source labels.*8/s);
  assert.doesNotMatch(await page.locator('body').innerText(), /private-source|[a-f0-9]{64}|\[broken/);
  assert.equal(await button(page, 'Review rehearsal').isDisabled(), true);
  assert.deepEqual(await writes(page), []);
  await input.setInputFiles(exportFiles(capacityArchive(969, 9)));
  await alert.filter({ hasText: /9 source labels/ }).waitFor();
  assert.doesNotMatch(await alert.innerText(), /1,?000/);
  assert.equal(await button(page, 'Review rehearsal').isDisabled(), true);
  await input.setInputFiles(exportFiles(capacityArchive(1970, 8)));
  await alert.filter({ hasText: /2,?001/ }).waitFor();
  assert.doesNotMatch(await alert.innerText(), /source labels/);
  assert.equal(await button(page, 'Review rehearsal').isDisabled(), true);
  const supported = capacityArchive(1969, 8);
  await input.setInputFiles(exportFiles(supported));
  await button(page, 'Review rehearsal').click();
  assert.equal(await alert.count(), 0);
  assert.deepEqual(await writes(page), []);
  await button(page, 'Create rehearsal').click();
  const [attempt] = await writes(page);
  assert.equal(attempt.name, 'imports:beginRehearsal');
  assert.equal(attempt.args.report, supported.report);
});

test('reports the combined UTF-8 byte count when the selection is one byte over', async t => {
  const page = await open(t);
  const baseBytes = files.reduce((n, file) => n + file.buffer.length, 0);
  const padded = { ...artifacts, manifest: artifacts.manifest + ' '.repeat(1048576 - baseBytes) };
  await picker(page).setInputFiles(exportFiles(padded));
  await button(page, 'Review rehearsal').click();
  await button(page, 'Cancel rehearsal').click();
  await picker(page).setInputFiles(exportFiles({ ...padded, manifest: padded.manifest + ' ' }));
  const message = await page.getByRole('alert').innerText();
  assert.match(message.replaceAll(',', ''), /1048577 bytes/);
  assert.match(message, /1 MiB/);
  assert.equal(await button(page, 'Review rehearsal').isDisabled(), true);
  assert.deepEqual(await writes(page), []);
});

test('an empty source list requires a fresh selection and a server limit keeps the evidence intact', async t => {
  const page = await open(t);
  const manifest = JSON.parse(artifacts.manifest);
  manifest.sources = {};
  await picker(page).setInputFiles(exportFiles({ ...artifacts, manifest: JSON.stringify(manifest) }));
  const alert = page.getByRole('alert');
  await alert.filter({ hasText: /0 source labels/ }).waitFor();
  assert.equal(await button(page, 'Review rehearsal').isDisabled(), true);
  assert.deepEqual(await writes(page), []);
  await review(page);
  await button(page, 'Create rehearsal').click();
  await page.evaluate(() => globalThis.fixture.fail('LEGACY_IMPORT_LIMIT'));
  await alert.filter({ hasText: /limit/ }).waitFor();
  assert.doesNotMatch(await alert.innerText(), /smaller|split/i);
  assert.equal(await picker(page).isEnabled(), true);
});

test('a replaced or out-of-scope file read cannot restore an old capacity warning', async t => {
  for (const changeScope of [false, true]) {
    const page = await open(t);
    await page.evaluate(() => {
      const read = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = async function () {
        if (this.name === 'report.json') {
          File.prototype.arrayBuffer = read;
          await new Promise(resolve => { globalThis.finishRead = resolve; });
        }
        return read.call(this);
      };
    });
    await picker(page).setInputFiles(exportFiles(capacityArchive(970, 2)));
    await page.waitForFunction(() => globalThis.finishRead !== undefined);
    if (changeScope) await page.evaluate(() => globalThis.fixture.workspace());
    await picker(page).setInputFiles(files);
    await button(page, 'Review rehearsal').click();
    await page.evaluate(() => globalThis.finishRead());
    await button(page, 'Create rehearsal').click();
    assert.equal(await page.getByRole('alert').count(), 0);
    assert.equal((await writes(page))[0].args.report, artifacts.report);
  }
});

const progress = (done, total = 3) => ({ workspacePublicId: 'copy', runPublicId: 'run',
  completedBatches: done, totalBatches: total, complete: done === total });
const answer = (page, value) => page.evaluate(data => globalThis.fixture.complete(data), value);

test('a large reviewed selection advances checkpoints in order and retries uncertain writes explicitly', async t => {
  const page = await open(t);
  const large = capacityArchive(970, 2);
  await picker(page).setInputFiles(exportFiles(large));
  await button(page, 'Review rehearsal').click();
  await page.getByText(/saved in batches/).waitFor();
  assert.deepEqual(await writes(page), []);
  await button(page, 'Create rehearsal').click();
  const [begin] = await writes(page);
  assert.equal(begin.name, 'imports:beginRehearsal');
  assert.equal(begin.args.report, large.report);
  await page.evaluate(() => globalThis.fixture.fail());
  await button(page, 'Retry rehearsal').click();
  assert.deepEqual((await writes(page))[1], begin);
  const next = expectedBatch => ({ name: 'imports:continueRehearsal',
    args: { operationId: begin.args.operationId, workspaceId: 'source', expectedBatch } });
  await answer(page, progress(0));
  assert.deepEqual((await writes(page))[2], next(0));
  await answer(page, progress(1));
  assert.deepEqual((await writes(page))[3], next(1));
  await page.evaluate(() => globalThis.fixture.fail());
  await page.evaluate(() => globalThis.fixture.recover());
  await button(page, 'Resume rehearsal').click();
  assert.deepEqual((await writes(page))[4], next(1));
  await page.evaluate(() => globalThis.fixture.disabled(true));
  await answer(page, progress(2));
  await page.evaluate(() => globalThis.fixture.disabled(false));
  assert.equal((await writes(page)).length, 5);
  await button(page, 'Resume rehearsal').click();
  assert.deepEqual((await writes(page))[5], next(1));
  await answer(page, progress(2));
  assert.deepEqual((await writes(page))[6], next(2));
  await answer(page, progress(3));
  await page.getByRole('link', { name: 'Open the imported copy' }).waitFor();
  await page.getByText('clean idle').waitFor();
});

test('uses the atomic route at both old limits and starts a batch for one additional byte', async t => {
  const archive = capacityArchive(969, 2);
  const baseBytes = exportFiles(archive).reduce((n, file) => n + file.buffer.length, 0);
  for (const bytes of [524288, 524289]) {
    const page = await open(t);
    await picker(page).setInputFiles(exportFiles({ ...archive, manifest: archive.manifest + ' '.repeat(bytes - baseBytes) }));
    await button(page, 'Review rehearsal').click();
    await button(page, 'Create rehearsal').click();
    assert.equal((await writes(page))[0].name, bytes === 524288 ? 'imports:rehearse' : 'imports:beginRehearsal');
  }
});

test('a refused checkpoint returns to the saved-run lookup instead of retrying that checkpoint', async t => {
  const page = await open(t);
  await picker(page).setInputFiles(exportFiles(capacityArchive(970, 2)));
  await button(page, 'Review rehearsal').click();
  await button(page, 'Create rehearsal').click();
  await answer(page, progress(1));
  await page.evaluate(() => globalThis.fixture.fail('LEGACY_IMPORT_CHECKPOINT'));
  await page.getByRole('alert').filter({ hasText: /Find unfinished rehearsals/ }).waitFor();
  assert.equal(await button(page, 'Resume rehearsal').count(), 0);
  assert.ok(await button(page, 'Find unfinished rehearsals').isEnabled());
  assert.equal((await writes(page)).length, 2);
});

test('a reopened Settings view resumes a selected pending run without files and fences scope changes', async t => {
  const page = await open(t);
  const row = { ...progress(2), operationId: 'specific-operation', manifestHash: 'b'.repeat(64), timezone: 'America/Chicago' };
  const publish = (index, rows, cursor = '') => page.evaluate(([i, records, next]) =>
    globalThis.fixture.reads[i].receive({ page: records, isDone: !next, continueCursor: next }), [index, rows, cursor]);
  assert.equal(await page.evaluate(() => globalThis.fixture.reads.length), 0);
  await button(page, 'Find unfinished rehearsals').click();
  await page.waitForFunction(() => globalThis.fixture.reads.length === 1);
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.reads[0].name), 'imports:pendingRehearsals');
  await publish(0, [], 'next');
  await button(page, 'Next').click();
  await page.waitForFunction(() => globalThis.fixture.reads.length === 2);
  assert.equal(await page.evaluate(() => globalThis.fixture.reads[1].args.paginationOpts.cursor), 'next');
  await publish(1, [row]);
  await page.getByText(row.manifestHash, { exact: true }).waitFor();
  assert.deepEqual(await writes(page), []);
  await button(page, 'Resume rehearsal').click();
  assert.deepEqual(await writes(page), [{ name: 'imports:continueRehearsal', args: {
    workspaceId: 'source', operationId: row.operationId, expectedBatch: 2,
  } }]);
  await page.evaluate(() => globalThis.fixture.account());
  await page.getByText('clean idle').waitFor();
  await answer(page, progress(3));
  await publish(1, [row]);
  assert.equal(await page.getByText(row.manifestHash, { exact: true }).count(), 0);
  assert.equal(await page.getByRole('link').count(), 0);
});

test('resuming another run removes the previous completion link', async t => {
  const page = await open(t);
  await review(page);
  await button(page, 'Create rehearsal').click();
  await page.evaluate(() => globalThis.fixture.complete());
  await page.getByRole('link', { name: 'Open the imported copy' }).waitFor();
  await button(page, 'Find unfinished rehearsals').click();
  await page.waitForFunction(() => globalThis.fixture.reads.length === 1);
  const row = { ...progress(1), workspacePublicId: 'another', operationId: 'second', manifestHash: 'c'.repeat(64), timezone: 'UTC' };
  await page.evaluate(row => globalThis.fixture.reads[0].receive({ page: [row], isDone: true, continueCursor: '' }), row);
  await button(page, 'Resume rehearsal').click();
  await page.getByRole('heading', { name: 'Rehearsal progress' }).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Open the imported copy' }).count(), 0);
});

const pending = { ...progress(2), operationId: '920cf82c-173b-4f84-ab22-99ee2b4b0b80',
  manifestHash: 'e'.repeat(64), timezone: 'America/Chicago' };
const pendingRows = (page, rows) => page.evaluate(records =>
  globalThis.fixture.reads.at(-1).receive({ page: records, isDone: true, continueCursor: '' }), rows);
async function lookup(page, rows) {
  await button(page, 'Find unfinished rehearsals').click();
  await page.waitForFunction(() => globalThis.fixture.reads.length > 0 && !globalThis.fixture.reads.at(-1).closed);
  await pendingRows(page, rows);
}
const discardWrite = expectedCleanupStep => ({ name: 'imports:discardRehearsal',
  args: { workspaceId: 'source', operationId: pending.operationId, expectedBatch: 2, expectedCleanupStep } });

test('discard confirms the destination, restores focus on cancel, and advances only the reviewed run', async t => {
  const page = await open(t);
  await lookup(page, [pending]);
  const discard = button(page, 'Discard rehearsal');
  await discard.click();
  const confirm = page.getByRole('group', { name: 'Discard unfinished rehearsal' });
  assert.ok((await confirm.innerText()).includes(pending.manifestHash));
  assert.ok((await confirm.innerText()).includes(pending.workspacePublicId));
  const keep = button(page, 'Keep rehearsal');
  assert.equal(await keep.evaluate(el => el === globalThis.document.activeElement), true);
  await keep.click();
  assert.equal(await discard.evaluate(el => el === globalThis.document.activeElement), true);
  assert.deepEqual(await writes(page), []);
  await discard.click();
  await button(page, 'Confirm discard').click();
  await pendingRows(page, [{ ...pending, cleanupStep: 1 }]);
  assert.equal(await button(page, 'Resume rehearsal').count(), 0);
  assert.deepEqual(await writes(page), [discardWrite(0)]);
  await answer(page, { discarded: false, cleanupStep: 1 });
  assert.deepEqual(await writes(page), [discardWrite(0), discardWrite(1)]);
  await pendingRows(page, []);
  await answer(page, { discarded: true, cleanupStep: 2 });
  await page.getByText('Rehearsal discarded.', { exact: true }).waitFor();
});

test('discard stops at an uncertain result and reopens at the saved cleanup step', async t => {
  const page = await open(t);
  await lookup(page, [{ ...pending, cleanupStep: 1 }]);
  assert.equal(await button(page, 'Resume rehearsal').count(), 0);
  await button(page, 'Continue discard').click();
  await page.evaluate(() => globalThis.fixture.fail());
  await page.getByRole('alert').waitFor();
  assert.deepEqual(await writes(page), [discardWrite(1)]);
  await page.evaluate(() => globalThis.fixture.recover());
  await lookup(page, [{ ...pending, cleanupStep: 2 }]);
  await button(page, 'Continue discard').click();
  assert.deepEqual(await writes(page), [discardWrite(1), discardWrite(2)]);
  await answer(page, { discarded: true, cleanupStep: 3 });
  await page.getByText('Rehearsal discarded.', { exact: true }).waitFor();
});

test('discard stops across offline, workspace, client and unmount boundaries', async t => {
  for (const change of ['disabled', 'workspace', 'account', 'recover']) {
    const page = await open(t);
    await lookup(page, [{ ...pending, cleanupStep: 0 }]);
    await button(page, 'Continue discard').click();
    await page.evaluate(async name => { await globalThis.fixture[name](true); }, change);
    await answer(page, { discarded: false, cleanupStep: 1 });
    if (change === 'disabled') await page.evaluate(() => globalThis.fixture.disabled(false));
    await button(page, 'Find unfinished rehearsals').waitFor();
    assert.deepEqual(await writes(page), [discardWrite(0)]);
    assert.equal(await page.getByText(pending.manifestHash).count(), 0);
  }
});

test('a live checkpoint change invalidates an open discard confirmation', async t => {
  const page = await open(t);
  await lookup(page, [{ ...pending, completedBatches: 1 }]);
  await button(page, 'Discard rehearsal').click();
  await pendingRows(page, [pending]);
  assert.ok(await button(page, 'Confirm discard').isDisabled());
  await button(page, 'Keep rehearsal').click();
  assert.deepEqual(await writes(page), []);
  await button(page, 'Discard rehearsal').click();
  await button(page, 'Confirm discard').click();
  assert.deepEqual((await writes(page))[0], discardWrite(0));
  await page.evaluate(() => globalThis.fixture.fail('LEGACY_IMPORT_CHECKPOINT'));
  await page.getByRole('alert').filter({ hasText: /checkpoint/ }).waitFor();
  await button(page, 'Refresh unfinished rehearsals').click();
  await page.waitForFunction(() => globalThis.fixture.reads.length === 2);
  await pendingRows(page, [{ ...pending, cleanupStep: 1 }]);
  await button(page, 'Continue discard').click();
  assert.deepEqual((await writes(page))[1], discardWrite(1));
  await answer(page, { discarded: true, cleanupStep: 2 });
  await page.getByText('Rehearsal discarded.', { exact: true }).waitFor();
});
