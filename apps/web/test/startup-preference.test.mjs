import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
let assets, browser;
before(async () => {
  const scratch = await mkdtemp(join(root, '.verification-startup-preference-'));
  try {
    await writeFile(join(scratch, 'index.html'), '<main></main><script type="module" src="./main.js"></script>');
    await writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
      import Fixture from './Fixture.svelte';
      mount(Fixture, { target: document.querySelector('main') });`);
    await writeFile(join(scratch, 'Fixture.svelte'), `<script>
      import { getFunctionName } from 'convex/server';
      import { ConvexError } from 'convex/values';
      import { tick } from 'svelte';
      import { createDraftRecovery } from '../src/draft-recovery';
      import Settings from '../src/settings/Settings.svelte';
      import { settingsPage } from '../src/settings/settings-page.svelte';
      // 'reads' are the Startup workspace section's own; 'shown' are the reads behind the status line on Settings' list.
      const reads = [], shown = [], writes = [], recovery = createDraftRecovery(() => 'settings');
      function session() {
        return {
          onUpdate(ref, args, receive, reject) {
            if (getFunctionName(ref) !== 'workspaces:getStartupPreference') return () => {};
            const read = { args, receive, fail: code => reject(new ConvexError(code)), closed: false };
            reads.push(read);
            // Settings reads the same preference for display, through watchQuery, which asks for the cached value.
            return Object.assign(() => read.closed = true, { getCurrentValue() {
              const index = reads.indexOf(read);
              if (index !== -1) shown.push(...reads.splice(index, 1));
              return undefined;
            } });
          },
          mutation(ref, args) {
            return new Promise((resolve, reject) => writes.push({ name: getFunctionName(ref), args, resolve,
              fail: code => reject(code ? new ConvexError(code) : new Error('lost reply')) }));
          },
        };
      }
      let client = $state.raw(session()), workspaceId = $state('copy'), disabled = $state(false);
      // A remounted Settings opens on General; the tests stay on Workspaces.
      const stay = () => { settingsPage.request = 'workspaces'; };
      globalThis.fixture = { reads, shown, writes, expired: 0, disable: value => disabled = value,
        switchWorkspace: id => { stay(); workspaceId = id; }, switchSession: () => { stay(); client = session(); },
        async resume() {
          const drafts = recovery.capture();
          client = null;
          await tick();
          recovery.restore(drafts);
          stay();
          client = session();
        } };
    </script>
    {#if client}{#key client}{#key workspaceId}
      <Settings layout="desktop" {client} {workspaceId} workspacePublicId="example" workspaceName="Personal"
        legacyImport={false} {disabled} onDirtyChange={value => globalThis.fixture.dirty = value}
        onWorkspaceCreationUncertain={() => {}} onWorkspaceLink={() => {}}
        onStartupWritePending={value => globalThis.fixture.pending = value}
        onUnauthenticated={() => globalThis.fixture.expired++} />
    {/key}{/key}{/if}`);
    const bundle = await build({ root: scratch, configFile: false, plugins: [svelte()], logLevel: 'silent',
      build: { write: false, modulePreload: false } });
    assets = new Map(bundle.output.map(file => ['/' + file.fileName, file.source ?? file.code]));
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
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    if (url.origin !== 'https://settings.test' || !assets.has(path)) return route.abort();
    return route.fulfill({ body: assets.get(path), contentType:
      path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html' });
  });
  await page.goto('https://settings.test');
  // Settings opens on General; the startup workspace is under Workspaces.
  const nav = page.getByRole('navigation', { name: 'Settings' });
  await nav.getByRole('button', { name: 'Workspaces', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: 'Workspaces', exact: true }).waitFor();
  const region = page.getByRole('region', { name: 'Startup workspace' });
  const button = name => region.getByRole('button', { name, exact: true });
  const publish = (revision, isStartup, isPersonal = false) => page.evaluate(data =>
    globalThis.fixture.reads.at(-1).receive(data), { revision, isStartup, isPersonal });
  return { page, region, button, publish };
}

test('opening Settings is clean, and an explicit choice waits for the confirmed preference', async t => {
  const { page, region, button, publish } = await open(t);
  assert.equal(await page.evaluate(() => globalThis.fixture.reads.length), 0);
  // Settings itself reads the preference once, for the line under Workspaces on its list.
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.shown.map(read => read.args)), [{ workspaceId: 'copy' }]);
  await button('Manage startup workspace').click();
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.reads.map(read => read.args)), [{ workspaceId: 'copy' }]);
  await publish(0, false);
  await region.getByText('Another workspace opens at startup.').waitFor();
  assert.equal(await page.evaluate(() => globalThis.fixture.dirty), false);
  await button('Use this workspace at startup').evaluate(el => { el.click(); el.click(); });
  const writes = await page.evaluate(() => globalThis.fixture.writes.map(({ name, args }) => ({ name, args })));
  assert.equal(writes.length, 1);
  assert.match(writes[0].args.operationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(writes[0], { name: 'workspaces:setStartupPreference', args:
    { workspaceId: 'copy', expectedRevision: 0, operationId: writes[0].args.operationId } });
  await page.waitForFunction(() => globalThis.fixture.dirty);
  assert.equal(await page.evaluate(() => globalThis.fixture.pending), true);
  await page.evaluate(() => globalThis.fixture.writes[0].resolve({ revision: 1, isStartup: true, isPersonal: false }));
  assert.equal(await region.getByRole('button', { name: 'Use this workspace at startup', disabled: false }).count(), 0);
  await publish(1, true);
  await region.getByText('This workspace opens at startup.').waitFor();
  await page.waitForFunction(() => !globalThis.fixture.dirty);
  assert.equal(await page.evaluate(() => globalThis.fixture.pending), false);
  await publish(2, false);
  await button('Use this workspace at startup').waitFor();
  await button('Close startup settings').click();
  assert.ok(await page.evaluate(() => globalThis.fixture.reads[0].closed));
});

test('conflict requires a new confirmed revision, and an uncertain Personal reset replays the exact request', async t => {
  const { page, region, button, publish } = await open(t);
  await page.evaluate(() => globalThis.fixture.switchWorkspace('personal'));
  await button('Manage startup workspace').click();
  await publish(7, false, true);
  await button('Use Personal at startup').click();
  await page.evaluate(() => globalThis.fixture.writes[0].fail({ code: 'REVISION_CONFLICT', currentRevision: 8 }));
  await region.getByRole('alert').waitFor();
  assert.equal(await region.getByRole('button', { name: 'Use Personal at startup', disabled: false }).count(), 0);
  await publish(8, false, true);
  await button('Use Personal at startup').click();
  await page.evaluate(() => globalThis.fixture.writes[1].fail());
  await button('Retry startup change').waitFor();
  await page.evaluate(() => globalThis.fixture.disable(true));
  assert.ok(await button('Retry startup change').isDisabled());
  await page.evaluate(() => globalThis.fixture.disable(false));
  await publish(9, true, true);
  await page.evaluate(() => globalThis.fixture.resume());
  await publish(10, false, true);
  await button('Retry startup change').click();
  const requests = await page.evaluate(() => globalThis.fixture.writes.map(write => write.args));
  assert.notEqual(requests[0].operationId, requests[1].operationId);
  assert.equal(requests[1].expectedRevision, 8);
  assert.equal(requests[1].workspaceId, 'personal');
  assert.deepEqual(requests[2], requests[1]);
  await page.evaluate(() => globalThis.fixture.writes[2].resolve({ revision: 9, isStartup: true, isPersonal: true }));
  await region.getByText('Another workspace opens at startup.').waitFor();
  await button('Use Personal at startup').waitFor();
  await page.waitForFunction(() => !globalThis.fixture.dirty);
});

test('a late result cannot restore another workspace or expire a new session', async t => {
  const { page, button, publish } = await open(t);
  await button('Manage startup workspace').click();
  await publish(3, false);
  await button('Use this workspace at startup').click();
  await page.evaluate(() => globalThis.fixture.switchSession());
  await page.evaluate(() => {
    globalThis.fixture.reads[0].fail('UNAUTHENTICATED');
    globalThis.fixture.writes[0].fail('UNAUTHENTICATED');
  });
  await button('Manage startup workspace').waitFor();
  assert.equal(await page.evaluate(() => globalThis.fixture.expired), 0);
  assert.equal(await page.evaluate(() => globalThis.fixture.dirty), false);
  await button('Manage startup workspace').click();
  await page.evaluate(() => globalThis.fixture.switchWorkspace('other'));
  await page.evaluate(() => globalThis.fixture.reads[1].receive({ revision: 5, isStartup: true, isPersonal: true }));
  await button('Manage startup workspace').waitFor();
  await button('Manage startup workspace').click();
  await page.evaluate(() => globalThis.fixture.reads[2].fail('UNAUTHENTICATED'));
  assert.equal(await page.evaluate(() => globalThis.fixture.expired), 1);
});

test('an old reply after restored access cannot unlock a newer pending change', async t => {
  const { page, region, button, publish } = await open(t);
  await button('Manage startup workspace').click();
  await publish(3, false);
  await button('Use this workspace at startup').click();
  await page.evaluate(() => globalThis.fixture.reads[0].fail('WORKSPACE_UNAVAILABLE'));
  await region.getByRole('alert').waitFor();
  await button('Retry loading startup setting').click();
  await publish(4, false);
  await button('Use this workspace at startup').click();
  await page.evaluate(() => globalThis.fixture.writes[0].resolve({ revision: 4, isStartup: true, isPersonal: false }));
  assert.equal(await button('Retry startup change').count(), 0);
  assert.ok(await button('Saving startup change…').isDisabled());
  await publish(5, true);
  await page.evaluate(() => globalThis.fixture.writes[1].resolve({ revision: 5, isStartup: true, isPersonal: false }));
  await page.waitForFunction(() => !globalThis.fixture.pending);
});
