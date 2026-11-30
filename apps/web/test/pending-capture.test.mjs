import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';

let assets, browser;
before(async () => {
  const dir = await mkdtemp(join(fileURLToPath(new URL('..', import.meta.url)), '.verification-pending-capture-'));
  try {
    await Promise.all([
      writeFile(join(dir, 'index.html'), '<div id="app"></div><script type="module" src="./main.js"></script>'),
      writeFile(join(dir, 'main.js'), `import { mount } from 'svelte'; import Fixture from './Fixture.svelte';
        mount(Fixture, { target: document.querySelector('#app') });`),
      writeFile(join(dir, 'Fixture.svelte'), `<script>
        import Captures from '../src/inbox/Captures.svelte';
        import { ConvexError } from 'convex/values';
        let connected = $state(true), generation = $state(1), disabled = $state(false), mode = $state('capture'), draft = $state(), mount = $state(0);
        let scope = $state.raw({ userId: 'user', workspaceId: 'ws', workspacePublicId: 'personal' });
        const writes = [], calls = [];
        const f = globalThis.fixture = {
          writes, calls, slot: null, confirmed: true, accessLost: 0,
          connect(value) { if (value && !connected) generation++; connected = value; }, disable(value) { disabled = value; },
          remount() { mount++; },
          view(value) { mode = value; }, setScope(value) { scope = value; },
          invoke(command, args) {
            calls.push({command, args});
            const platform = globalThis.__KLAXON_NATIVE_DEVELOPMENT__.androidLoopback ? 'android' : 'windows';
            if (command === platform + '_pending_capture_save') {
              if (f.occupiedElsewhere) return Promise.reject('pending-capture-exists');
              if (f.slot !== null) throw Error('Occupied');
              f.slot = args.entry;
              if (f.suspendSave) return new Promise(resolve => f.finishSave = resolve);
            } else if (command === platform + '_pending_capture_read') {
              if (f.failRead) throw Error('Unavailable');
              return f.slot;
            } else if (command === platform + '_pending_capture_clear') {
              if (f.failClear || f.slot?.operationId !== args.operationId) throw Error('Could not clear');
              f.slot = null;
            } else throw Error('Unexpected command');
          },
          respond(receipt) { writes.at(-1).resolve(receipt); },
          drop() { writes.at(-1).reject(Error('Dropped')); },
          deny() { writes.at(-1).reject(new ConvexError('WORKSPACE_UNAVAILABLE')); }
        };
        const client = {
          connectionState() { return { isWebSocketConnected: connected, connectionCount: generation }; },
          onUpdate(ref, args, update) {
            update({ page: [{ publicId: 'existing', body: 'Existing capture', revision: 1, tags: [] }],
              isDone: true, continueCursor: '' });
            return () => {};
          },
          mutation(ref, args) { return new Promise((resolve, reject) => writes.push({args, resolve, reject})); }
        };
      </script>
      {#key mount}
        <Captures {client} {mode} {connected} connectionCount={connected ? generation : undefined} {disabled} workspaceId="ws" bind:draft offlineScope={scope}
          confirmOfflineScope={async () => f.confirmed} onWorkspaceUnavailable={() => f.accessLost++}
          onUnauthenticated={() => {}} onOpenTask={() => {}} />
      {/key}`),
    ]);
    const result = await build({ root: dir, configFile: fileURLToPath(new URL('../vite.config.mjs', import.meta.url)), mode: 'native-development',
      logLevel: 'silent', build: { write: false, modulePreload: false } });
    assets = new Map(result.output.map(file => [file.fileName, file.source ?? file.code]));
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
  browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
});
after(() => browser?.close());

async function visit(t, androidLoopback = false) {
  const page = await browser.newPage();
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  page.setDefaultTimeout(4_000);
  await page.addInitScript(android => {
    globalThis.__KLAXON_NATIVE_DEVELOPMENT__ = { origin: 'http://127.0.0.1:3230', userId: 'user', platform: android ? 'android' : 'windows', androidLoopback: android };
    globalThis.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => globalThis.fixture.invoke(cmd, args) };
  }, androidLoopback);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const name = url.pathname.slice(1) || 'index.html';
    return url.origin === 'http://tauri.localhost' && assets.has(name)
      ? route.fulfill({body: assets.get(name), contentType: name.endsWith('.js') ? 'text/javascript'
        : name.endsWith('.css') ? 'text/css' : 'text/html'}) : route.abort();
  });
  await page.goto('http://tauri.localhost/');
  await page.getByLabel('Capture text').waitFor();
  return { page, button: name => page.getByRole('button', { name, exact: true }) };
}

test('Android Capture uses its own device slot and waits for confirmation before syncing', async t => {
  const { page, button } = await visit(t, true);
  await page.evaluate(() => globalThis.fixture.connect(false));
  await page.getByLabel('Capture text').fill('Synthetic Android field note');
  await button('Save on this device').click();
  await page.getByText('Pending capture on this device.', { exact: true }).waitFor();
  await page.evaluate(() => { globalThis.fixture.remount(); globalThis.fixture.connect(true); });
  await page.getByText('Synthetic Android field note', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => globalThis.fixture.writes.length), 0);
  await button('Sync pending capture').click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 1);
  const { slot, request } = await page.evaluate(() => ({ slot: globalThis.fixture.slot, request: globalThis.fixture.writes[0].args }));
  assert.deepEqual(request, { workspaceId: 'ws', operationId: slot.operationId,
    command: { kind: 'capture.create', publicId: slot.publicId, body: slot.body } });
  await page.evaluate(publicId => globalThis.fixture.respond({ workspacePublicId: 'personal', targetPublicId: publicId,
    revision: 1, activityEventId: 'fixture-event' }), slot.publicId);
  await page.getByText('Capture synced.', { exact: true }).waitFor();
  const commands = await page.evaluate(() => globalThis.fixture.calls.map(call => call.command));
  assert.deepEqual(new Set(commands), new Set(['android_pending_capture_read', 'android_pending_capture_save', 'android_pending_capture_clear']));
});

test('a denied pending capture sync hides the local entry and preserves its protected copy', async t => {
  const { page, button } = await visit(t, true);
  await page.evaluate(() => globalThis.fixture.connect(false));
  await page.getByLabel('Capture text').fill('Keep this device copy');
  await button('Save on this device').click();
  const text = page.getByText('Keep this device copy', { exact: true });
  await text.waitFor();
  const original = await page.evaluate(() => globalThis.fixture.slot);
  await page.evaluate(() => globalThis.fixture.connect(true));
  await button('Sync pending capture').click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 1);
  await page.evaluate(() => globalThis.fixture.deny());
  await text.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => globalThis.fixture.accessLost), 1);
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.slot), original);
  assert.equal(await page.evaluate(() => globalThis.fixture.calls.some(call => call.command.endsWith('_clear'))), false);
});

test('an occupied install keeps the new offline draft and explains where to free the slot', async t => {
  const { page, button } = await visit(t, true);
  await page.evaluate(() => { globalThis.fixture.occupiedElsewhere = true; globalThis.fixture.connect(false); });
  const body = page.getByLabel('Capture text');
  await body.fill('Draft in the second workspace');
  await button('Save on this device').click();
  await page.getByRole('alert').filter({ hasText: 'original workspace' }).waitFor();
  assert.equal(await body.inputValue(), 'Draft in the second workspace');
  assert.equal(await button('Sync pending capture').count(), 0);
  assert.equal(await page.evaluate(() => globalThis.fixture.writes.length), 0);
});

test('explicit retries replay one capture after a dropped response, invalid receipt, and failed local clear', async t => {
  const { page, button } = await visit(t);
  const body = page.getByLabel('Capture text');
  await page.evaluate(() => globalThis.fixture.connect(false));
  await page.waitForFunction(() => !globalThis.document.querySelector('textarea').disabled);
  const longBody = '界'.repeat(32_768);
  await body.fill(longBody);
  await button('Save on this device').click();
  await page.getByText('Pending capture on this device.').waitFor();
  const entry = await page.evaluate(() => globalThis.fixture.slot);
  assert.ok(entry.body === longBody);
  assert.ok(entry.operationId && entry.publicId);
  assert.ok(await body.isDisabled());
  await page.evaluate(() => { globalThis.fixture.view('inbox'); globalThis.fixture.connect(true); });
  await page.getByText(entry.body, { exact: true }).waitFor();
  const sync = button('Sync pending capture');
  assert.equal(await page.evaluate(() => globalThis.fixture.writes.length), 0);
  const receipt = { workspacePublicId: 'personal', targetPublicId: entry.publicId, revision: 1, activityEventId: 'event' };
  for (const response of ['drop', { ...receipt, targetPublicId: 'other' }, { ...receipt, workspacePublicId: 'other' },
    { ...receipt, revision: 2 }, { ...receipt, activityEventId: '' }, 'clear-failure', 'success']) {
    await sync.click();
    await page.waitForFunction(() => globalThis.fixture.writes.length > (globalThis.fixture.handled ?? 0));
    await page.evaluate(({ response, receipt }) => {
      const f = globalThis.fixture;
      f.handled = f.writes.length;
      f.failClear = response === 'clear-failure';
      if (response === 'drop') f.drop();
      else f.respond(typeof response === 'object' ? response : receipt);
    }, { response, receipt });
    if (response === 'success') {
      await page.getByText('Capture synced.').waitFor();
    } else {
      await page.getByRole('alert').waitFor();
      assert.deepEqual(await page.evaluate(() => globalThis.fixture.slot), entry);
    }
  }
  assert.equal(await page.evaluate(() => globalThis.fixture.slot), null);
  const writes = await page.evaluate(() => globalThis.fixture.writes.map(write => write.args));
  assert.equal(writes.length, 7);
  for (const write of writes) assert.deepEqual(write, { workspaceId: 'ws', operationId: entry.operationId,
    command: { kind: 'capture.create', publicId: entry.publicId, body: entry.body } });
});

test('missing scope, read failures, and failed online reconfirmation hide pending content', async t => {
  const { page, button } = await visit(t);
  const f = 'Confidential synthetic fixture';
  await page.evaluate(body => {
    const f = globalThis.fixture;
    f.setScope(undefined); f.connect(false);
    f.slot = { operationId: crypto.randomUUID(), publicId: crypto.randomUUID(), body };
  }, f);
  assert.ok(await page.getByLabel('Capture text').isDisabled());
  assert.equal(await page.getByText(f, {exact:true}).count(), 0);
  await page.evaluate(() => {
    const f = globalThis.fixture;
    f.failRead = true; f.connect(true); f.confirmed = false;
    f.setScope({ userId: 'user', workspaceId: 'ws', workspacePublicId: 'personal' });
  });
  await button('Retry loading pending capture').waitFor();
  assert.ok(await button('Save capture').isDisabled());
  await page.evaluate(() => globalThis.fixture.failRead = false);
  await button('Retry loading pending capture').click();
  await page.waitForFunction(() => globalThis.fixture.calls.filter(c => c.command === 'windows_pending_capture_read').length >= 3);
  assert.equal(await page.getByText(f, {exact:true}).count(), 0);
  await page.evaluate(() => globalThis.fixture.confirmed = true);
  await button('Retry loading pending capture').click();
  await page.getByText(f, {exact:true}).waitFor();
  await page.evaluate(() => globalThis.fixture.disable(true));
  assert.equal(await page.getByText(f, {exact:true}).count(), 0);
});

test('Inbox can edit another capture while a local create is waiting or its slot cannot be read', async t => {
  const { page, button } = await visit(t);
  await page.evaluate(() => {
    const f = globalThis.fixture;
    f.slot = { operationId: crypto.randomUUID(), publicId: crypto.randomUUID(), body: 'Local capture' };
    f.connect(false); f.view('inbox');
  });
  await page.getByText('Pending capture on this device.').waitFor();
  await page.evaluate(() => globalThis.fixture.connect(true));
  await page.getByText('Local capture', {exact:true}).waitFor();
  await button('Edit capture').click();
  await page.getByLabel('Capture text').fill('Revised capture');
  await button('Save changes').click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 1);
  assert.ok(await button('Sync pending capture').isDisabled());
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.writes[0].args.command), {
    kind: 'capture.update', publicId: 'existing', expectedRevision: 1, body: 'Revised capture',
  });
  await page.evaluate(() => {
    const f = globalThis.fixture;
    f.respond({}); f.failRead = true; f.connect(false);
  });
  await page.evaluate(() => globalThis.fixture.connect(true));
  await button('Retry loading pending capture').waitFor();
  assert.ok(await button('Edit capture').isEnabled());
});

test('restoring the scoped draft after a lost native save reply cannot create a second capture', async t => {
  const { page, button } = await visit(t);
  await page.evaluate(() => { globalThis.fixture.suspendSave = true; globalThis.fixture.connect(false); });
  const body = page.getByLabel('Capture text');
  await body.fill('Restored draft');
  await button('Save on this device').click();
  await page.waitForFunction(() => Boolean(globalThis.fixture.slot));
  await page.evaluate(() => { globalThis.fixture.remount(); globalThis.fixture.connect(true); });
  await page.getByText('Pending capture on this device.').waitFor();
  assert.equal(await body.inputValue(), '');
  await page.evaluate(() => globalThis.fixture.finishSave());
  await button('Sync pending capture').click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 1);
  await page.evaluate(() => {
    const f = globalThis.fixture;
    f.respond({ workspacePublicId: 'personal', targetPublicId: f.slot.publicId, revision: 1, activityEventId: 'event' });
  });
  await page.getByText('Capture synced.').waitFor();
  assert.ok(await button('Save capture').isDisabled());
});

test('a disconnect during replay requires fresh verification before showing or clearing the pending entry', async t => {
  const { page, button } = await visit(t);
  await page.evaluate(() => globalThis.fixture.connect(false));
  const body = page.getByLabel('Capture text');
  await body.fill('Scope check during replay');
  await button('Save on this device').click();
  await page.getByText('Pending capture on this device.').waitFor();
  await page.evaluate(() => globalThis.fixture.connect(true));
  await button('Sync pending capture').click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 1);
  await page.evaluate(() => { globalThis.fixture.confirmed = false; globalThis.fixture.connect(false); });
  await page.evaluate(() => globalThis.fixture.connect(true));
  assert.equal(await page.getByText('Scope check during replay', { exact: true }).count(), 0);
  await page.evaluate(() => {
    const f = globalThis.fixture;
    f.respond({ workspacePublicId: 'personal', targetPublicId: f.slot.publicId, revision: 1, activityEventId: 'event' });
  });
  await button('Retry loading pending capture').waitFor();
  assert.ok(await page.evaluate(() => globalThis.fixture.slot !== null));
});

test('a user can cancel or confirm removal offline and use the empty slot without a workspace write', async t => {
  const { page, button } = await visit(t);
  await page.evaluate(() => globalThis.fixture.connect(false));
  const body = page.getByLabel('Capture text');
  await body.fill('Private device capture');
  await button('Save on this device').click();
  await button('Discard pending capture').click();
  await button('Keep pending capture').click();
  assert.equal(await page.evaluate(() => globalThis.fixture.slot.body), 'Private device capture');
  await page.evaluate(() => globalThis.fixture.failClear = true);
  await button('Discard pending capture').click();
  await button('Confirm discard').click();
  await page.getByRole('alert').waitFor();
  assert.equal(await page.evaluate(() => globalThis.fixture.slot.body), 'Private device capture');
  await page.evaluate(() => globalThis.fixture.failClear = false);
  await button('Discard pending capture').click();
  await button('Confirm discard').click();
  await page.getByText('Pending capture discarded.').waitFor();
  assert.equal(await page.evaluate(() => globalThis.fixture.slot), null);
  await body.fill('A new pending capture');
  await button('Save on this device').click();
  await page.getByText('Pending capture on this device.').waitFor();
  assert.equal(await page.evaluate(() => globalThis.fixture.slot.body), 'A new pending capture');
  assert.equal(await page.evaluate(() => globalThis.fixture.writes.length), 0);
});
