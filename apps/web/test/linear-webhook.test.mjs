import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

const root = fileURLToPath(new URL('..', import.meta.url));
const origin = 'https://planner.test';
const callback = 'https://backend.test/integrations/linear/webhook';
const webhookId = '11111111-1111-4111-8111-111111111111';
const organizationId = '22222222-2222-4222-8222-222222222222';
const secret = 'synthetic-signing-secret';
const registered = { callbackUrl: callback, enabled: true, revision: 1, webhookId, organizationId };
let assets, browser;

before(async () => {
  const scratch = await mkdtemp(join(root, '.verification-linear-webhook-'));
  try {
    await writeFile(join(scratch, 'index.html'), '<main></main><script type="module" src="./main.js"></script>');
    await writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
      import Fixture from './Fixture.svelte';
      mount(Fixture, { target: document.querySelector('main') });`);
    await writeFile(join(scratch, 'Fixture.svelte'), `<script>
      import { getFunctionName } from 'convex/server';
      import { ConvexError } from 'convex/values';
      import IntegrationSettings from '../src/settings/IntegrationSettings.svelte';
      import { createDraftRecovery } from '../src/draft-recovery';
      const recovery = createDraftRecovery(() => 'settings');
      const reads = [], writes = [];
      let row = { publicId: 'linear-1', revision: 3, provider: 'linear', state: 'active',
        grantedScopes: ['read'], requestedScopes: ['read'], resourceCount: 1, purgeComplete: false };
      let status = globalThis.initialStatus ?? { enabled:false, callbackUrl:${JSON.stringify(callback)}, revision:0 };
      const page = items => ({page:items, isDone:true, continueCursor:''});
      function send(kind, ref, args) {
        return new Promise((resolve,reject) => writes.push({kind, name:getFunctionName(ref), args, resolve,
          fail: code => reject(code ? new ConvexError(code) : new Error())}));
      }
      const client = {
        onUpdate(ref, args, receive, fail) {
          const name = getFunctionName(ref);
          reads.push({name, args, receive, fail: code => fail(new ConvexError(code))});
          const values = {'connections:list':page([row]), 'connections:checkpoints':page([]),
            'connections:linearTeams':[{teamId:'team-fixture',refreshState:'ready',checkpointRevision:0}],
            'connections:outlookCalendars':[], 'linearWebhooks:status':status,
            // The connection's own page also shows what it imports and its status sync.
            'connectionFilters:get':{consentedTeamIds:['team-fixture'], selectedTeamIds:null, excludedIssueIds:[], globalFiltersApplied:false},
            'linearStatusSync:get':{publicId:'linear-1', revision:1, enabled:false, canWrite:false, pending:0} };
          queueMicrotask(() => receive(values[name]));
          return () => {};
        },
        action:(ref,args) => send('action',ref,args), mutation:(ref,args) => send('mutation',ref,args),
      };
      const last = name => reads.filter(read => read.name === name).at(-1);
      globalThis.fixture = { reads, writes, expired:0, drafts:() => [...recovery.capture()],
        update: data => { row = {...row,...data}; last('connections:list').receive(page([row])); },
        publish: data => { status = data; last('linearWebhooks:status').receive(data); },
        deny:code => last('linearWebhooks:status').fail(code) };
    </script>
    <IntegrationSettings {client} workspaceId="workspace" workspaceName="Test" workspacePublicId="test" disabled={false}
      onDirtyChange={dirty => globalThis.fixture.dirty = dirty} onUnauthenticated={() => globalThis.fixture.expired++} />`);
    const built = await build({ root: scratch, configFile: false, plugins: [svelte()], logLevel: 'silent',
      build: { write: false, modulePreload: false } });
    assets = new Map(built.output.map(file => ['/' + file.fileName, file.source ?? file.code]));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  browser = await chromium.launch({channel:process.env.KLAXON_BROWSER_CHANNEL});
});
after(() => browser?.close());

async function open(t) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    if (url.origin !== origin || !assets.has(path)) return route.abort();
    return route.fulfill({body:assets.get(path), contentType:
      path.endsWith('.css') ? 'text/css' : path.endsWith('.js') ? 'text/javascript' : 'text/html'});
  });
  page.setDefaultTimeout(3000);
  await page.goto(origin);
  const button = name => page.getByRole('button', {name, exact:true});
  // The webhook is managed on the connection's own page.
  const connection = () => page.locator('[data-connection-id="linear-1"]').click();
  await connection();
  return {page, button, connection};
}

async function fill(page) {
  await page.getByLabel('Webhook ID', {exact:true}).fill(webhookId);
  await page.getByLabel('Organization ID', {exact:true}).fill(organizationId);
  await page.getByLabel('Signing secret', {exact:true}).fill(secret);
}

test('explicit registration shows the backend URL, guards edits and clears the secret before acknowledgment', async t => {
  const {page, button, connection} = await open(t);
  await button('Manage issue webhook').waitFor();
  assert.equal(await page.evaluate(() => globalThis.fixture.reads.some(read => read.name === 'linearWebhooks:status')), false);
  await button('Manage issue webhook').click();
  assert.equal(await page.getByLabel('Callback URL').inputValue(), callback);
  assert.equal(await page.getByLabel('Signing secret').getAttribute('type'), 'password');
  await fill(page);
  await page.waitForFunction(() => globalThis.fixture.dirty);
  // Unsaved webhook details hold the page: no way back to the list, and no other editor.
  assert.ok(await button('Connections').isDisabled());
  assert.ok(await button('Edit import filters').isDisabled());
  assert.ok(await page.locator('[data-open="history"]').isDisabled());
  const saved = await page.evaluate(() => JSON.stringify([globalThis.fixture.drafts(), localStorage, sessionStorage]));
  assert.equal(saved.includes(secret), false);
  const submit = button('Register webhook');
  await submit.evaluate(el => { el.click(); el.click(); });
  assert.equal(await page.getByLabel('Signing secret').inputValue(), '');
  const writes = await page.evaluate(() => globalThis.fixture.writes.map(({kind, name, args}) => ({kind, name, args})));
  assert.equal(writes.length, 1);
  assert.match(writes[0].args.operationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(writes[0], {kind:'action',name:'linearWebhooks:register',args:{
    workspaceId:'workspace',publicId:'linear-1',expectedRevision:3,expectedHookRevision:0,
    operationId:writes[0].args.operationId, webhookId, organizationId, signingSecret:secret}});
  await page.evaluate(() => globalThis.fixture.writes[0].resolve({revision:3}));
  assert.ok(await submit.isDisabled());
  await page.evaluate(status => globalThis.fixture.publish(status), registered);
  await button('Remove webhook').waitFor();
  await page.waitForFunction(() => !globalThis.fixture.dirty);
  assert.equal(await page.getByLabel('Signing secret').count(), 0);
  await page.addInitScript(status => { globalThis.initialStatus = status; }, registered);
  await page.reload();
  await connection();
  await button('Manage issue webhook').click();
  await page.getByText(webhookId, {exact:true}).waitFor();
  await page.getByText(organizationId, {exact:true}).waitFor();
  assert.equal(await page.getByLabel('Signing secret').count(), 0);
  await button('Remove webhook').click();
  await button('Cancel removal').click();
  assert.equal(await page.evaluate(() => globalThis.fixture.writes.length), 0);
  await button('Remove webhook').click();
  await button('Confirm removal').evaluate(el => { el.click(); el.click(); });
  const [removed] = await page.evaluate(() => globalThis.fixture.writes.map(({kind,name,args}) => ({kind,name,args})));
  assert.deepEqual(removed, {kind:'mutation',name:'linearWebhooks:remove',args:{workspaceId:'workspace',
    publicId:'linear-1',expectedRevision:3,expectedHookRevision:1,operationId:removed.args.operationId}});
  assert.equal(await page.evaluate(() => globalThis.fixture.writes.length), 1);
  await page.evaluate(url => {
    globalThis.fixture.publish({callbackUrl:url,enabled:false,revision:2});
    globalThis.fixture.writes[0].resolve({revision:3});
  }, callback);
  await button('Register webhook').waitFor();
  await page.waitForFunction(() => !globalThis.fixture.dirty);
});

test('permission loss fences outstanding requests and obsolete status callbacks', async t => {
  const {page, button} = await open(t);
  await button('Manage issue webhook').click();
  await fill(page);
  await button('Register webhook').click();
  await page.evaluate(() => globalThis.fixture.deny('FORBIDDEN'));
  await page.getByRole('alert').filter({hasText:/owner/}).waitFor();
  await page.evaluate(status => {
    globalThis.fixture.publish(status);
    globalThis.fixture.writes[0].fail('UNAUTHENTICATED');
  }, registered);
  assert.equal(await page.evaluate(() => globalThis.fixture.expired), 0);
  assert.equal(await button('Remove webhook').count(), 0);
  assert.equal(await page.getByLabel('Signing secret').count(), 0);
  await page.waitForFunction(() => !globalThis.fixture.dirty);
});

test('disconnect clears the form and access changes fence a late status response', async t => {
  const {page, button} = await open(t);
  await button('Manage issue webhook').click();
  await fill(page);
  await page.evaluate(() => globalThis.fixture.update({state:'disconnected'}));
  await button('Manage issue webhook').waitFor({state:'detached'});
  await page.evaluate(status => globalThis.fixture.publish(status), registered);
  assert.equal(await page.getByLabel('Signing secret').count(), 0);
  await page.waitForFunction(() => !globalThis.fixture.dirty);
  for (const patch of [{state:'paused'}, {state:'reauthorization_required'}, {state:'active',grantedScopes:[]},
    {state:'active',provider:'outlook',grantedScopes:['Calendars.ReadBasic']}]) {
    await page.evaluate(data => globalThis.fixture.update(data), patch);
    assert.equal(await button('Manage issue webhook').count(), 0);
  }
});

test('a rejected signing secret must be re-entered and a lost response requires checking the registration', async t => {
  const {page, button} = await open(t);
  await button('Manage issue webhook').click();
  await page.getByLabel('Signing secret').fill(secret);
  await page.waitForFunction(() => globalThis.fixture.dirty);
  assert.ok(await button('Register webhook').isDisabled());
  await button('Discard webhook changes').click();
  await page.waitForFunction(() => !globalThis.fixture.dirty);
  await button('Manage issue webhook').click();
  assert.equal(await page.getByLabel('Signing secret').inputValue(), '');
  await fill(page);
  await button('Register webhook').click();
  await page.evaluate(() => globalThis.fixture.writes[0].fail('LINEAR_WEBHOOK_INVALID'));
  await page.getByRole('alert').filter({hasText:/enter the signing secret/}).waitFor();
  assert.equal(await page.getByLabel('Webhook ID').inputValue(), webhookId);
  assert.equal(await page.getByLabel('Signing secret').inputValue(), '');
  assert.ok(await button('Register webhook').isDisabled());
  await page.getByLabel('Signing secret').fill(secret);
  await button('Register webhook').click();
  await page.evaluate(() => globalThis.fixture.writes[1].fail());
  await page.getByRole('alert').filter({hasText:/unconfirmed/}).waitFor();
  assert.equal(await button('Register webhook').count(), 0);
  await page.evaluate(status => globalThis.fixture.publish(status), registered);
  await button('Reload webhook status').click();
  await button('Remove webhook').waitFor();
  assert.equal(await page.evaluate(() => globalThis.fixture.writes.length), 2);
  await page.evaluate(() => globalThis.fixture.deny('UNAUTHENTICATED'));
  await page.waitForFunction(() => globalThis.fixture.expired === 1);
  assert.equal(await button('Remove webhook').count(), 0);
});
