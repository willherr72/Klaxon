import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';

async function openPolicy(t) {
  const webRoot = fileURLToPath(new URL('..', import.meta.url));
  const scratch = await mkdtemp(join(webRoot, '.verification-autonomy-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await Promise.all([
    writeFile(join(scratch, 'index.html'), '<!doctype html><title>Planning autonomy</title><div id="app"></div><script type="module" src="./main.js"></script>'),
    writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
      import Fixture from './Fixture.svelte';
      mount(Fixture, { target: document.querySelector('#app') });`),
    writeFile(join(scratch, 'Fixture.svelte'), `<script>
      import { getFunctionName } from 'convex/server';
      import { ConvexError } from 'convex/values';
      import AutonomyPolicy from '../src/settings/AutonomyPolicy.svelte';
      import { createDraftRecovery } from '../src/draft-recovery';
      const snapshot = { revision: 2, timezone: 'America/Chicago', taskNames: [], projectNames: [],
        policy: { planApplication: 'automatic', scope: { kind: 'all' }, schedule: [],
          excludedTaskPublicIds: [], excludedProjectPublicIds: [] } };
      globalThis.writes = [];
      let publish;
      let rejectRead;
      let reads = 0;
      globalThis.failRead = code => rejectRead(code ? new ConvexError(code) : new Error('Connection lost'));
      globalThis.confirmRead = () => publish(structuredClone(snapshot));
      let dirty = $state(false);
      let signedIn = $state(true);
      const recovery = createDraftRecovery(() => 'settings');
      let captured;
      function expire() {
        captured = recovery.capture();
        signedIn = false;
      }
      globalThis.restoreOwner = () => {
        recovery.restore(captured);
        signedIn = true;
      };
      const client = {
        onUpdate(ref, args, callback, onError) {
          const name = getFunctionName(ref);
          const values = {
            'autonomy:get': snapshot,
            'projects:list': { page: [{ publicId: 'test-project', name: 'Test project', area: 'Work' }], isDone: true },
            'autonomy:searchTasks': [{ publicId: 'test-task', name: args.title }],
          };
          if (name === 'autonomy:get') {
            publish = callback;
            rejectRead = onError;
            if (++reads > 1) {
              // The SDK can replay its cached value before the next server result.
              queueMicrotask(() => callback(snapshot));
              return Object.assign(() => {}, { getCurrentValue: () => snapshot });
            }
          }
          queueMicrotask(() => callback(values[name]));
          return () => {};
        },
        async mutation(ref, args) {
          globalThis.writes.push({ name: getFunctionName(ref), args });
          if (globalThis.writes.length === 1) {
            publish({ ...snapshot, revision: 3, policy: args.policy });
            throw new Error('Response lost');
          }
          return { revision: 3 };
        },
      };
    </script>
    <output aria-label="Draft state">{dirty ? 'Dirty' : 'Clean'}</output>
    {#if signedIn}
      <AutonomyPolicy {client} workspaceId="workspace" disabled={false}
        onDirtyChange={value => dirty = value} onUnauthenticated={expire} />
    {:else}<p>Session expired</p>{/if}`),
  ]);
  const result = await build({ root: scratch, base: './', configFile: false, plugins: [svelte()],
    logLevel: 'silent', build: { write: false, modulePreload: false } });
  const assets = new Map(result.output.map(file => [`/${file.fileName}`, file.source ?? file.code]));
  const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const origin = 'https://autonomy.test';
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    const body = assets.get(path);
    if (url.origin !== origin || body === undefined) return route.abort();
    await route.fulfill({ body, contentType: path.endsWith('.css') ? 'text/css' : path.endsWith('.js') ? 'text/javascript' : 'text/html' });
  });
  await page.goto(origin);
  return page;
}

test('owner edits review, project scope, task exclusions and hours, then retries an unconfirmed save', async t => {
  const page = await openPolicy(t);
  const button = name => page.getByRole('button', { name, exact: true });
  await page.getByText('When Dot may apply plans').waitFor();
  await page.getByText('Any time', { exact: true }).waitFor();
  await page.getByText('Set recurring runs in Dot.').waitFor();
  await button('Edit planning policy').click();
  await page.getByRole('group', { name: 'When Dot may apply plans' }).waitFor();
  await page.getByText('Leave empty to allow automatic plan changes at any time.').waitFor();
  await page.getByText('Dirty', { exact: true }).waitFor();
  await page.getByLabel('Plan application').selectOption('review');
  await page.getByLabel('Planning scope').selectOption('projects');
  await page.getByLabel('Include projects').selectOption('test-project');
  await page.getByLabel('Exclude individual tasks').fill('Skip weekly report');
  await button('Exclude Skip weekly report').click();
  await button('Add allowed hours').click();
  await page.getByRole('combobox', { name: 'Day', exact: true }).selectOption('4');
  await page.getByLabel('Start', { exact: true }).fill('10:15');
  await page.getByLabel('End', { exact: true }).fill('00:00');
  await button('Save planning policy').click();
  await button('Retry save').click();
  await page.getByText('Planning policy saved.').waitFor();
  await page.getByText('Only with your approval').waitFor();
  await page.getByText('Clean', { exact: true }).waitFor();
  const [first, retry] = await page.evaluate(() => globalThis.writes);
  assert.deepEqual(first, retry);
  assert.equal(first.name, 'autonomy:update');
  assert.equal(first.args.expectedRevision, 2);
  assert.deepEqual(first.args.policy, {
    planApplication: 'review',
    scope: { kind: 'projects', projectPublicIds: ['test-project'] },
    schedule: [{ weekday: 4, startMinute: 615, endMinute: 1440 }],
    excludedTaskPublicIds: ['test-task'],
    excludedProjectPublicIds: [],
  });
});

test('policy retries hide previous reads and recover edits only while access is retained', async t => {
  const page = await openPolicy(t);
  const button = name => page.getByRole('button', { name, exact: true });
  const taskName = 'Selected task title';
  const save = button('Save planning policy');
  const edit = button('Edit planning policy');
  const addDraft = async () => {
    await edit.click();
    await page.getByLabel('Exclude individual tasks').fill(taskName);
    await button('Exclude ' + taskName).click();
    await page.getByLabel('Plan application').selectOption('review');
  };

  await addDraft();
  for (const code of [undefined, 'UNAUTHENTICATED', 'FORBIDDEN', 'WORKSPACE_UNAVAILABLE']) {
    await page.evaluate(reason => globalThis.failRead(reason), code);
    if (code === 'UNAUTHENTICATED') {
      await page.getByText('Session expired').waitFor();
      await page.evaluate(() => globalThis.restoreOwner());
    } else {
      await page.getByText('Could not load the planning policy.').waitFor();
      await button('Retry loading policy').click();
    }
    await page.getByText('Loading planning policy…').waitFor();
    assert.equal(await page.getByText(taskName, { exact: true }).count(), 0);
    assert.equal(await save.count(), 0);
    assert.equal(await edit.count(), 0);
    await page.evaluate(() => globalThis.confirmRead());
    if (!code || code === 'UNAUTHENTICATED') {
      await page.getByText(taskName, { exact: true }).waitFor();
      assert.equal(await page.getByLabel('Plan application').inputValue(), 'review');
      assert.equal(await save.isEnabled(), true);
    } else {
      await edit.waitFor();
      await page.getByText('Clean', { exact: true }).waitFor();
      await edit.click();
      assert.equal(await page.getByText(taskName, { exact: true }).count(), 0);
      assert.equal(await page.getByLabel('Plan application').inputValue(), 'automatic');
      await button('Cancel').click();
      if (code === 'FORBIDDEN') await addDraft();
    }
  }
  assert.deepEqual(await page.evaluate(() => globalThis.writes), []);
});
