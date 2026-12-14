import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

const web = fileURLToPath(new URL('..', import.meta.url));
const planner = 'https://planner.test';
const provider = 'https://linear.app/oauth/authorize?state=synthetic';
const microsoft = 'https://login.microsoftonline.com/12345678-abcd-1234-abcd-123456789abc/oauth2/v2.0/authorize?' +
  new URLSearchParams({state:'synthetic',scope:'openid profile https://graph.microsoft.com/Calendars.ReadBasic'});
const github = 'https://github.com/login/oauth/authorize?' + new URLSearchParams({
  state:'synthetic', client_id:'fixture-client', redirect_uri:'https://planner.test/callback',
  code_challenge:'A'.repeat(43), code_challenge_method:'S256',
});
let assets, browser;

before(async () => {
  const scratch = await mkdtemp(join(web, '.verification-linear-sign-in-'));
  try {
    await writeFile(join(scratch, 'index.html'), '<main></main><script type="module" src="./main.js"></script>');
    await writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
      import { ConvexError } from 'convex/values';
      import { getFunctionName } from 'convex/server';
      import Integrations from '../src/settings/IntegrationSettings.svelte';
      const row = { publicId:'linear-test', provider:'linear', revision:3, state:'reauthorization_required',
        requestedScopes:['read'], grantedScopes:[], resourceCount:1, metadataPolicy:'minimal', purgeComplete:false };
      if (location.hash === '#outlook') Object.assign(row, {publicId:'outlook-test',provider:'outlook',
        requestedScopes:['Calendars.ReadBasic'],metadataPolicy:'busy_only'});
      if (location.hash === '#github') Object.assign(row, {publicId:'github-test',provider:'github',
        requestedScopes:['pull_requests:read','checks:read']});
      const writes = [];
      let publish;
      const none = {page:[],isDone:true,continueCursor:''};
      // What a connection's own page reads besides the list.
      const details = args => ({
        'connections:checkpoints':none, 'connections:linearTeams':[], 'connections:githubRepositories':[], 'connections:outlookCalendars':[],
        'connections:consentDetails':{accountId:'fixture-account',scopeIds:['fixture-resource'],requestedScopes:row.requestedScopes,metadataPolicy:row.metadataPolicy},
        'connectionFilters:get':{publicId:args.publicId,revision:1,consentedTeamIds:['team-fixture'],selectedTeamIds:null,excludedIssueIds:[],globalFiltersApplied:false},
        'linearStatusSync:get':{publicId:args.publicId,revision:1,enabled:false,canWrite:false,pending:0},
        'githubDiscovery:status':{enabled:true,repositories:[]}, 'calendarFeed:status':[],
      });
      const client = { onUpdate(ref, args, receive) {
        const name = getFunctionName(ref);
        if (name === 'connections:list') {
          // '#empty' is a workspace with no connections yet.
          publish = changes => receive({page:location.hash === '#empty' && !changes.provider ? [] : [{...row,...changes}],isDone:true,continueCursor:''});
          queueMicrotask(() => publish({}));
        } else {
          const value = details(args)[name];
          if (value !== undefined) queueMicrotask(() => receive(value));
        }
        return () => {};
      }, mutation(ref, args) {
        return new Promise((resolve,reject) => writes.push({name:getFunctionName(ref),args,
          url:authorizationUrl => resolve({authorizationUrl}), fail:code => reject(code ? new ConvexError(code) : new Error())}));
      }, action(ref, args) {
        return new Promise((resolve,reject) => writes.push({name:getFunctionName(ref),args,
          done:value => resolve(value ?? null), fail:data => reject(data ? new ConvexError(typeof data === 'string' ? {code:data} : data) : new Error())}));
      }};
      globalThis.fixture = {writes, publish: changes => publish(changes)};
      mount(Integrations, {target:document.querySelector('main'), props:{client,workspaceId:'workspace-a',
        workspaceName:'Test owner',workspacePublicId:'owner-a',disabled:false,onDirtyChange:()=>{},onUnauthenticated:()=>{}}});`);
    const result = await build({ root:scratch, base:'./', configFile:false, plugins:[svelte()], logLevel:'silent',
      build:{write:false, modulePreload:false} });
    assets = new Map(result.output.map(file => ['/' + file.fileName, file.source ?? file.code]));
  } finally {
    await rm(scratch, { recursive:true, force:true });
  }
  browser = await chromium.launch({ channel:process.env.KLAXON_BROWSER_CHANNEL });
});
after(() => browser?.close());

/** Opens Connections on its list, for the workspace the hash names. */
async function load(t, hash) {
  const context = await browser.newContext();
  t.after(() => context.close());
  const outside = [];
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    if ([provider, microsoft, github].includes(url.href)) return route.fulfill({ contentType:'text/html', body:'<h1>Fixture consent</h1>' });
    if (url.origin !== planner || !assets.has(path)) {
      outside.push(url.origin + path);
      return route.abort();
    }
    return route.fulfill({ body:assets.get(path), contentType:
      path.endsWith('.css') ? 'text/css' : path.endsWith('.js') ? 'text/javascript' : 'text/html' });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(3000);
  await page.goto(planner + '/#' + hash);
  return { context, page, outside };
}

/** The open connection's state, beside its name. */
const state = page => page.locator('.conn-head .ks-pill');
/** The rows of the connection's Access page as [label, value], read by opening it and coming back. */
async function access(page) {
  await page.locator('[data-open="access"]').click();
  await page.getByRole('heading', { level:1, name:'Access', exact:true }).waitFor();
  const rows = await page.locator('.ks-list > .ks-row .ks-txt').evaluateAll(cells => cells.map(cell =>
    [cell.firstChild.textContent.trim(), cell.querySelector('.ks-sub').textContent.replace(/\s+/g, ' ').trim()]));
  await page.locator('.ks-back').click();
  await page.locator('[data-open="access"]').waitFor();
  return rows;
}

/** Opens the one connection's own page, where its sign-in is. */
async function open(t, connection = 'linear') {
  const { context, page, outside } = await load(t, connection);
  await page.locator('[data-connection-id]').click();
  const names = {linear:'Linear', outlook:'Microsoft', github:'GitHub'};
  const button = page.getByRole('button', { name:'Sign in with ' + names[connection], exact:true });
  await button.waitFor();
  async function start(index) {
    const [tab] = await Promise.all([context.waitForEvent('page', { timeout:3000 }), button.click()]);
    await page.waitForFunction(i => globalThis.fixture.writes.length === i + 1, index);
    return tab;
  }
  return { page, button, start, outside };
}

test('saved Linear consent opens a separate tab and waits for the live grant', async t => {
  const { page, button, start, outside } = await open(t);
  const tab = await start(0);
  const write = await page.evaluate(() => {
    const {name, args} = globalThis.fixture.writes[0];
    return {name,args};
  });
  assert.match(write.args.operationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(write, {name:'linearAuthorization:start',args:{workspaceId:'workspace-a',publicId:'linear-test',
    expectedRevision:3,operationId:write.args.operationId}});
  await page.evaluate(url => globalThis.fixture.writes[0].url(url), provider);
  await tab.getByRole('heading', {name:'Fixture consent'}).waitFor();
  assert.equal(await tab.evaluate(() => globalThis.opener === null), true);
  assert.equal(new URL(page.url()).origin, planner);
  assert.equal(await state(page).innerText(), 'Needs you to sign in');
  assert.deepEqual((await access(page))[1], ['Requested scopes', 'read']);
  await page.evaluate(() => globalThis.fixture.publish({state:'active', revision:4, grantedScopes:['read']}));
  await state(page).getByText('Connected', {exact:true}).waitFor();
  await button.waitFor({ state:'detached' });
  assert.deepEqual((await access(page))[1], ['Granted scopes', 'read']);
  assert.deepEqual(outside, []);
});

test('authorization errors and unexpected destinations close the waiting tab; a withdrawn row fences a late result', async t => {
  const { page, button, start, outside } = await open(t);
  const first = await start(0);
  const firstClosed = first.waitForEvent('close');
  await page.evaluate(() => globalThis.fixture.writes[0].fail('LINEAR_AUTHORIZATION_UNAVAILABLE'));
  await firstClosed;
  await page.getByRole('alert').filter({ hasText:/sign-in is unavailable/i }).waitFor();
  const second = await start(1);
  const secondClosed = second.waitForEvent('close');
  await page.evaluate(() => globalThis.fixture.writes[1].url('https://example.test/oauth/authorize'));
  await secondClosed;
  const third = await start(2);
  const thirdClosed = third.waitForEvent('close');
  await page.evaluate(() => globalThis.fixture.publish({state:'disconnected', revision:4}));
  await thirdClosed;
  await page.evaluate(url => globalThis.fixture.writes[2].url(url), provider);
  await button.waitFor({state:'detached'});
  assert.equal(page.context().pages().length, 1);
  assert.deepEqual(outside, []);
});

test('a blocked popup sends no request and a retry after an ambiguous start reuses its operation', async t => {
  const { page, button, start } = await open(t);
  await page.evaluate(() => {
    globalThis.fixture.originalOpen = globalThis.open;
    globalThis.open = () => null;
  });
  await button.click();
  await page.getByRole('alert').filter({hasText:'Allow pop-ups'}).waitFor();
  assert.equal(await page.evaluate(() => globalThis.fixture.writes.length), 0);
  await page.evaluate(() => { globalThis.open = globalThis.fixture.originalOpen; });
  const first = await start(0);
  const closed = first.waitForEvent('close');
  await page.evaluate(() => globalThis.fixture.writes[0].fail());
  await closed;
  const second = await start(1);
  const [original, retry] = await page.evaluate(() => globalThis.fixture.writes.map(write => write.args));
  assert.deepEqual(retry, original);
  const againClosed = second.waitForEvent('close');
  await page.evaluate(() => globalThis.fixture.writes[1].fail('FORBIDDEN'));
  await againClosed;
  await page.getByRole('alert').filter({hasText:'workspace owner'}).waitFor();
});

test('an active Linear row without a confirmed scope still identifies the pending sign-in', async t => {
  const { page, button } = await open(t);
  await page.evaluate(() => globalThis.fixture.publish({state:'active', revision:4}));
  await page.getByRole('button', {name:'Pause', exact:true}).waitFor();
  assert.equal(await state(page).innerText(), 'Needs you to sign in');
  assert.deepEqual((await access(page))[1], ['Requested scopes', 'read']);
  assert.ok(await button.isEnabled());
  await page.evaluate(() => globalThis.fixture.publish({state:'paused',revision:5}));
  await state(page).getByText('Paused', {exact:true}).waitFor();
  assert.equal(await button.count(), 0);
});

test('Outlook sign-in explains identity and calendar permissions before opening the Microsoft tenant tab', async t => {
  const { page, button, start, outside } = await open(t, 'outlook');
  const row = page.getByRole('region', {name:'Connections'});
  await row.getByText(/openid.*profile.*mailbox/i).waitFor();
  await row.getByText(/Calendars\.ReadBasic.*only.*Graph/i).waitFor();
  await row.getByText('reads busy times only').waitFor();
  assert.deepEqual(await access(page), [['Selected', '1 resource · Busy time only'], ['Requested scopes', 'Calendars.ReadBasic']]);
  const tab = await start(0);
  const write = await page.evaluate(() => {
    const {name, args} = globalThis.fixture.writes[0];
    return {name, args};
  });
  assert.match(write.args.operationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(write, {name:'outlookAuthorization:start',args:{workspaceId:'workspace-a',publicId:'outlook-test',
    expectedRevision:3,operationId:write.args.operationId}});
  await page.evaluate(url => globalThis.fixture.writes[0].url(url), microsoft);
  await tab.getByRole('heading', {name:'Fixture consent'}).waitFor();
  assert.equal(await tab.evaluate(() => globalThis.opener === null), true);
  assert.equal(await state(page).innerText(), 'Needs you to sign in');
  await page.evaluate(() => globalThis.fixture.publish({state:'active',revision:4,grantedScopes:['Calendars.ReadBasic']}));
  await state(page).getByText('Connected', {exact:true}).waitFor();
  await button.waitFor({state:'detached'});
  assert.deepEqual((await access(page))[1], ['Granted scopes', 'Calendars.ReadBasic']);
  assert.deepEqual(outside, []);
});

test('Outlook uses the tenant authorization endpoint and closes an unstarted tab on consent withdrawal', async t => {
  const { page, button, start, outside } = await open(t, 'outlook');
  const rejected = [
    microsoft.replace('login.microsoftonline.com', 'login.microsoftonline.com.example.test'),
    microsoft.replace('https://', 'https://owner@'), microsoft.replace('https://', 'http://'),
    microsoft.replace('12345678-abcd-1234-abcd-123456789abc', 'common'),
    microsoft.replace('/authorize?', '/token?'), microsoft + '#external',
    microsoft + '+offline_access', microsoft + '&scope=Mail.Read',
  ];
  for (const [index,url] of rejected.entries()) {
    const tab = await start(index);
    const closed = tab.waitForEvent('close');
    await page.evaluate(({index,url}) => globalThis.fixture.writes[index].url(url), {index,url});
    await closed;
    await page.getByRole('alert').filter({hasText:'could not verify'}).waitFor();
  }
  const waiting = await start(rejected.length);
  const closed = waiting.waitForEvent('close');
  await page.evaluate(() => globalThis.fixture.publish({state:'disconnected',revision:4}));
  await closed;
  await page.evaluate(url => globalThis.fixture.writes.at(-1).url(url), microsoft);
  await button.waitFor({state:'detached'});
  assert.deepEqual(outside, []);
});

test('Outlook asks for fresh consent in the intended tenant when the saved consent cannot be used', async t => {
  const { page, start, outside } = await open(t, 'outlook');
  const tab = await start(0);
  const closed = tab.waitForEvent('close');
  await page.evaluate(() => globalThis.fixture.writes[0].fail('OUTLOOK_CONSENT_REQUIRED'));
  await closed;
  const row = page.getByRole('region', {name:'Connections'});
  const message = await row.getByRole('alert').innerText();
  assert.match(message, /disconnect this Outlook connection/i);
  assert.match(message, /save (fresh|new) consent.*intended Microsoft tenant/i);
  assert.ok(await row.getByRole('button', {name:'Disconnect', exact:true}).isEnabled());
  assert.deepEqual(outside, []);
});

test('GitHub sign-in opens the app authorization tab for saved consent and waits for confirmed repository permissions', async t => {
  const { page, button, start, outside } = await open(t, 'github');
  const description = await button.getAttribute('aria-describedby');
  const explanation = await page.locator('#' + description).innerText();
  assert.match(explanation, /repository administrator/i);
  assert.match(explanation, /personal access token.*GitHub App installation ID/i);
  assert.match(explanation, /keeps this read access/i);
  assert.match(explanation, /disconnect.*stop/i);
  assert.match(explanation, /selected repositories/i);
  assert.match(explanation, /pull requests/i);
  assert.match(explanation, /checks/i);
  const tab = await start(0);
  const {name, args} = await page.evaluate(() => {
    const {name, args} = globalThis.fixture.writes[0];
    return {name, args};
  });
  assert.match(args.operationId, /^[0-9a-f-]{36}$/);
  assert.equal(name, 'githubAuthorization:start');
  assert.deepEqual(args, {workspaceId:'workspace-a', publicId:'github-test', expectedRevision:3, operationId:args.operationId});
  await page.evaluate(url => globalThis.fixture.writes[0].url(url), github);
  await tab.getByRole('heading', {name:'Fixture consent'}).waitFor();
  assert.equal(await tab.evaluate(() => globalThis.opener === null), true);
  assert.equal(await state(page).innerText(), 'Needs you to sign in');
  await page.evaluate(() => globalThis.fixture.publish({state:'active',revision:4,grantedScopes:['pull_requests:read','checks:read']}));
  await state(page).getByText('Connected', {exact:true}).waitFor();
  await button.waitFor({state:'detached'});
  assert.deepEqual((await access(page))[1], ['Granted scopes', 'pull_requests:read, checks:read']);
  // Signed in, the page shows what GitHub adds on its own.
  assert.equal(await page.getByRole('switch', {name:'Find my pull requests'}).isChecked(), true);
  assert.deepEqual(outside, []);
});

test('GitHub sign-in rejects altered endpoints, scopes and incomplete or ambiguous S256 challenges', async t => {
  const { page, start, outside } = await open(t, 'github');
  const rejected = [
    github.replace('github.com', 'github.com.example.test'), github.replace('https://', 'https://owner@'),
    github.replace('https://', 'http://'), github.replace('/authorize?', '/access_token?'), github + '#unexpected',
    github + '&scope=repo', github + '&scope=', github.replace('S256', 'plain'), github + '&code_challenge_method=plain',
    github.replace('code_challenge_method=S256', ''), github.replace('A'.repeat(43), 'short'),
    github.replace('code_challenge=', 'other='), github + '&code_challenge=' + 'B'.repeat(43),
  ];
  for (const [index,url] of rejected.entries()) {
    const tab = await start(index);
    const closed = tab.waitForEvent('close');
    await page.evaluate(({index,url}) => globalThis.fixture.writes[index].url(url), {index,url});
    await closed;
    await page.getByRole('alert').filter({hasText:'could not verify'}).waitFor();
  }
  assert.deepEqual(outside, []);
});

test('GitHub sign-in explains how to replace legacy saved consent and closes pending sign-in on leaving its page', async t => {
  const { page, button, start, outside } = await open(t, 'github');
  const tab = await start(0);
  const closed = tab.waitForEvent('close');
  await page.evaluate(() => globalThis.fixture.writes[0].fail('GITHUB_CONSENT_REQUIRED'));
  await closed;
  const alert = page.getByRole('alert');
  assert.match(await alert.innerText(), /needs a GitHub App installation ID.*personal access token.*disconnect/i);
  const pending = await start(1);
  const cancelled = pending.waitForEvent('close');
  // The longer form is reached from the list, so the way there leaves the connection's page.
  await page.getByRole('button', {name:'Connections', exact:true}).click();
  await cancelled;
  await page.getByRole('button', {name:'Connect another way', exact:true}).click();
  await page.getByLabel('Provider', {exact:true}).selectOption('github');
  const accountHint = await page.getByLabel('Account ID', {exact:true}).getAttribute('aria-describedby');
  assert.match(await page.locator('#' + accountHint).innerText(), /GitHub username.*personal access token.*installation ID/i);
  await page.evaluate(url => globalThis.fixture.writes[1].url(url), github);
  assert.equal(await button.count(), 0);
  assert.equal(page.context().pages().length, 1);
  assert.deepEqual(outside, []);
});

test('a Linear personal API key connects the saved consent without a sign-in tab', async t => {
  const { page, outside } = await open(t);
  const key = 'lin_api_' + 'Fixture0'.repeat(5);
  await page.getByRole('button', { name:'Use a personal API key', exact:true }).click();
  const field = page.getByLabel('API key', { exact:true });
  assert.equal(await field.evaluate(element => globalThis.document.activeElement === element), true);
  assert.equal(await field.getAttribute('type'), 'password');
  const connect = page.getByRole('button', { name:'Connect', exact:true });
  await field.fill('not-a-key');
  await connect.click();
  await page.getByRole('alert').filter({ hasText:'starts with lin_api_' }).waitFor();
  assert.equal(await page.evaluate(() => globalThis.fixture.writes.length), 0);

  await field.fill(' ' + key + ' ');
  await connect.click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 1);
  await page.getByRole('status').filter({ hasText:'Checking the key with Linear' }).waitFor();
  assert.deepEqual(await page.evaluate(() => { const { name, args } = globalThis.fixture.writes[0]; return { name, args }; }),
    { name:'linearApiKey:connect', args:{ workspaceId:'workspace-a', publicId:'linear-test', expectedRevision:3, apiKey:key } });
  await page.evaluate(() => globalThis.fixture.writes[0].fail('LINEAR_API_KEY_ACCOUNT_MISMATCH'));
  await page.getByRole('alert').filter({ hasText:'different Linear account' }).waitFor();
  assert.equal(await field.inputValue(), ' ' + key + ' ');

  await connect.click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 2);
  await page.evaluate(() => globalThis.fixture.writes[1].done());
  await field.waitFor({ state:'detached' });
  await page.evaluate(() => globalThis.fixture.publish({ state:'active', revision:4, grantedScopes:['read'] }));
  await state(page).getByText('Connected', { exact:true }).waitFor();
  await page.getByRole('button', { name:'Use a personal API key', exact:true }).waitFor({ state:'detached' });
  assert.deepEqual((await access(page))[1], ['Granted scopes', 'read']);
  assert.equal(page.context().pages().length, 1);
  assert.deepEqual(outside, []);
});

test('a GitHub personal access token connects the saved consent and names the repository it cannot read', async t => {
  const { page, outside } = await open(t, 'github');
  const token = 'github_pat_' + 'Fixture0_'.repeat(5);
  await page.getByRole('button', { name:'Use a personal access token', exact:true }).click();
  const field = page.getByLabel('Personal access token', { exact:true });
  assert.equal(await field.evaluate(element => globalThis.document.activeElement === element), true);
  assert.equal(await field.getAttribute('type'), 'password');
  // The saved consent asks for check status, so the instructions name both read-only permissions.
  assert.match(await page.locator('#' + await field.getAttribute('aria-describedby')).innerText(),
    /Pull requests to Read-only and Commit statuses to Read-only/);
  const connect = page.getByRole('button', { name:'Connect', exact:true });
  await field.fill('lin_api_' + 'a'.repeat(40));
  await connect.click();
  await page.getByRole('alert').filter({ hasText:'starts with github_pat_ or ghp_' }).waitFor();
  assert.equal(await page.evaluate(() => globalThis.fixture.writes.length), 0);

  await field.fill(' ' + token + ' ');
  await connect.click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 1);
  await page.getByRole('status').filter({ hasText:'Checking the token with GitHub' }).waitFor();
  assert.deepEqual(await page.evaluate(() => { const { name, args } = globalThis.fixture.writes[0]; return { name, args }; }),
    { name:'githubToken:connect', args:{ workspaceId:'workspace-a', publicId:'github-test', expectedRevision:3, token } });
  await page.evaluate(() => globalThis.fixture.writes[0].fail({ code:'GITHUB_TOKEN_PERMISSION', repository:'acme/web', permission:'checks' }));
  await page.getByRole('alert').filter({ hasText:'cannot read check status in acme/web' }).waitFor();
  await connect.click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 2);
  await page.evaluate(() => globalThis.fixture.writes[1].fail({ code:'GITHUB_TOKEN_REPOSITORY', repository:'acme/api' }));
  await page.getByRole('alert').filter({ hasText:'cannot see acme/api' }).waitFor();
  await connect.click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 3);
  await page.evaluate(() => globalThis.fixture.writes[2].fail('GITHUB_TOKEN_SSO'));
  await page.getByRole('alert').filter({ hasText:'Configure SSO' }).waitFor();
  assert.equal(await field.inputValue(), ' ' + token + ' ');

  await connect.click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 4);
  await page.evaluate(() => globalThis.fixture.writes[3].done());
  await field.waitFor({ state:'detached' });
  await page.evaluate(() => globalThis.fixture.publish({ state:'active', revision:4, grantedScopes:['checks:read','pull_requests:read'] }));
  await state(page).getByText('Connected', { exact:true }).waitFor();
  await page.getByRole('button', { name:'Use a personal access token', exact:true }).waitFor({ state:'detached' });
  assert.deepEqual((await access(page))[1], ['Granted scopes', 'checks:read, pull_requests:read']);
  assert.equal(page.context().pages().length, 1);
  assert.deepEqual(outside, []);
});

async function openEmpty(t) {
  const { page, outside } = await load(t, 'empty');
  await page.getByText('Nothing connected yet.').waitFor();
  return { page, outside };
}

test('with no connections, Linear connects from one pasted key and says what it found', async t => {
  const { page, outside } = await openEmpty(t);
  const key = 'lin_api_' + 'Fixture0'.repeat(5);
  // Both one-step connects are offered; the longer form stays available beside them.
  await page.getByRole('button', { name:'Connect GitHub', exact:true }).waitFor();
  await page.getByRole('button', { name:'Connect another way', exact:true }).waitFor();
  await page.getByRole('button', { name:'Connect Linear', exact:true }).click();
  // One form at a time, on a page of its own.
  assert.equal(await page.getByRole('button', { name:'Connect GitHub', exact:true }).count(), 0);
  await page.getByRole('heading', { level:1, name:'Connect Linear', exact:true }).waitFor();
  await page.getByRole('button', { name:'Connections', exact:true }).waitFor();
  const field = page.getByLabel('Linear API key', { exact:true });
  // Focus moves into the new page: to its title, as on every Settings page, or to the field.
  await page.waitForFunction(() => globalThis.document.activeElement !== globalThis.document.body);
  assert.match(await page.evaluate(() => globalThis.document.activeElement.id || globalThis.document.activeElement.getAttribute('aria-label')),
    /^(settings-heading|Linear API key)$/);
  assert.equal(await field.getAttribute('type'), 'password');
  assert.equal(await page.getByRole('link', { name:/Linear.s key settings/ }).getAttribute('href'), 'https://linear.app/settings/account/security');
  const connect = page.getByRole('button', { name:'Connect', exact:true });
  await field.fill('not-a-key');
  await connect.click();
  await page.getByRole('alert').filter({ hasText:'starts with lin_api_' }).waitFor();
  assert.equal(await page.evaluate(() => globalThis.fixture.writes.length), 0);

  await field.fill(' ' + key + ' ');
  await connect.click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 1);
  await page.getByRole('status').filter({ hasText:'Checking the key with Linear' }).waitFor();
  const first = await page.evaluate(() => { const { name, args } = globalThis.fixture.writes[0]; return { name, args }; });
  assert.equal(first.name, 'linearApiKey:setup');
  assert.match(first.args.operationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(first.args, { workspaceId:'workspace-a', operationId:first.args.operationId, apiKey:key });
  // An unconfirmed attempt is retried as the same operation, so it cannot record a second consent.
  await page.evaluate(() => globalThis.fixture.writes[0].fail());
  await page.getByRole('alert').filter({ hasText:'could not check this key' }).waitFor();
  await connect.click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 2);
  assert.equal(await page.evaluate(() => globalThis.fixture.writes[1].args.operationId), first.args.operationId);
  // A refusal ends that attempt; the next one is new.
  await page.evaluate(() => globalThis.fixture.writes[1].fail('LINEAR_API_KEY_NO_TEAMS'));
  await page.getByRole('alert').filter({ hasText:'not a member of any team' }).waitFor();
  await connect.click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 3);
  assert.notEqual(await page.evaluate(() => globalThis.fixture.writes[2].args.operationId), first.args.operationId);
  await page.evaluate(() => globalThis.fixture.writes[2].done({ publicId:'linear-new', teams:3, moreTeams:false, created:true }));
  await field.waitFor({ state:'detached' });
  await page.getByRole('status').filter({ hasText:'Linear connected with 3 teams.' }).waitFor();
  // The new connection arrives in the list, and Linear's one-step connect steps aside for its row.
  await page.evaluate(() => globalThis.fixture.publish({ provider:'linear', publicId:'linear-new', state:'active', revision:2, grantedScopes:['read'], resourceCount:3 }));
  await page.locator('[data-connection-id="linear-new"]').getByText('Connected · 3 teams', { exact:true }).waitFor();
  assert.equal(await page.getByRole('button', { name:'Connect Linear', exact:true }).count(), 0);
  await page.getByRole('button', { name:'Connect GitHub', exact:true }).waitFor();
  assert.equal(page.context().pages().length, 1);
  assert.deepEqual(outside, []);
});

test('GitHub connects from one pasted token, explains single sign-on, and can be left without connecting', async t => {
  const { page, outside } = await openEmpty(t);
  const token = 'github_pat_' + 'A1b2C3d4E5'.repeat(4);
  const opener = page.getByRole('button', { name:'Connect GitHub', exact:true });
  await opener.click();
  const field = page.getByLabel('GitHub personal access token', { exact:true });
  await field.fill('gho_' + 'A'.repeat(36));
  await page.getByRole('button', { name:'Connect', exact:true }).click();
  await page.getByRole('alert').filter({ hasText:'starts with github_pat_ or ghp_' }).waitFor();
  assert.equal(await page.evaluate(() => globalThis.fixture.writes.length), 0);
  // Going back forgets what was typed and hands focus back.
  assert.equal(await page.getByRole('button', { name:'Cancel', exact:true }).count(), 0);
  await page.getByRole('button', { name:'Connections', exact:true }).click();
  await opener.waitFor();
  assert.equal(await opener.evaluate(element => globalThis.document.activeElement === element), true);
  await opener.click();
  assert.equal(await field.inputValue(), '');

  await field.fill(token);
  await page.getByRole('button', { name:'Connect', exact:true }).click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 1);
  const write = await page.evaluate(() => { const { name, args } = globalThis.fixture.writes[0]; return { name, args }; });
  assert.deepEqual(write, { name:'githubToken:setup', args:{ workspaceId:'workspace-a', operationId:write.args.operationId, token } });
  await page.evaluate(() => globalThis.fixture.writes[0].fail('GITHUB_TOKEN_SSO'));
  await page.getByRole('alert').filter({ hasText:'Configure SSO' }).waitFor();
  await page.getByRole('button', { name:'Connect', exact:true }).click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 2);
  await page.evaluate(() => globalThis.fixture.writes[1].done({ publicId:'github-new', repositories:2, moreRepositories:false, checks:false, created:true }));
  await page.getByRole('status').filter({ hasText:'GitHub connected with 2 repositories, without check status.' }).waitFor();
  await field.waitFor({ state:'detached' });
  assert.deepEqual(outside, []);
});

test('the connect form outlives the new connection appearing in the list, and reports how connecting ended', async t => {
  const { page } = await openEmpty(t);
  const token = 'github_pat_' + 'A1b2C3d4E5'.repeat(4);
  await page.getByRole('button', { name:'Connect GitHub', exact:true }).click();
  const field = page.getByLabel('GitHub personal access token', { exact:true });
  await field.fill(token);
  await page.getByRole('button', { name:'Connect', exact:true }).click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 1);
  // The consent is recorded partway through, so the list shows the connection before the action returns.
  await page.evaluate(() => globalThis.fixture.publish({ provider:'github', publicId:'github-new', state:'reauthorization_required', revision:1,
    requestedScopes:['pull_requests:read'], grantedScopes:[], resourceCount:2 }));
  await page.getByRole('status').filter({ hasText:'Checking the token with GitHub' }).waitFor();
  // The page cannot be left while the token is being checked.
  assert.equal(await page.getByRole('button', { name:'Connections', exact:true }).isDisabled(), true);
  assert.equal(await field.count(), 1);
  // A failure after that point is still reported in the form, with the retry kept as the same operation.
  await page.evaluate(() => globalThis.fixture.writes[0].fail());
  await page.getByRole('alert').filter({ hasText:'could not check this token' }).waitFor();
  await page.getByRole('button', { name:'Connect', exact:true }).click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 2);
  assert.equal(await page.evaluate(() => globalThis.fixture.writes[1].args.operationId === globalThis.fixture.writes[0].args.operationId), true);
  await page.evaluate(() => globalThis.fixture.writes[1].fail('PROVIDER_SECRET_UNAVAILABLE'));
  await page.getByRole('alert').filter({ hasText:'not set up to store provider keys' }).waitFor();
  await page.getByRole('button', { name:'Connect', exact:true }).click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 3);
  await page.evaluate(() => globalThis.fixture.writes[2].done({ publicId:'github-new', repositories:2, moreRepositories:false, checks:true, created:true }));
  await page.getByRole('status').filter({ hasText:'GitHub connected with 2 repositories.' }).waitFor();
  await field.waitFor({ state:'detached' });
  // With the form closed, GitHub is managed in its row and the other controls are back.
  await page.locator('[data-connection-id="github-new"]').getByText('Needs you to sign in · 2 repositories', { exact:true }).waitFor();
  assert.equal(await page.getByRole('button', { name:'Connect GitHub', exact:true }).count(), 0);
  await page.getByRole('button', { name:'Connect Linear', exact:true }).waitFor();
  await page.getByRole('button', { name:'Connect another way', exact:true }).waitFor();
});

test('a provider that already has a connection is managed in its row, not connected again', async t => {
  const { page } = await load(t, 'linear');
  await page.locator('[data-connection="linear"]').getByText('Needs you to sign in · 1 team', { exact:true }).waitFor();
  assert.equal(await page.getByRole('button', { name:'Connect Linear', exact:true }).count(), 0);
  await page.getByRole('button', { name:'Connect GitHub', exact:true }).waitFor();
});

test('Google Calendar connects from its secret iCal address and refuses any other link', async t => {
  const { page, outside } = await openEmpty(t);
  const address = 'https://calendar.google.com/calendar/ical/will%40gmail.com/private-0123456789abcdef0123456789abcdef/basic.ics';
  await page.getByRole('button', { name:'Connect Google Calendar', exact:true }).click();
  const field = page.getByLabel('Secret address in iCal format', { exact:true });
  // The public address and other sites are refused before anything is sent.
  for (const wrong of [address.replace('/private-', '/public-'), 'https://example.org/basic.ics']) {
    await field.fill(wrong);
    await page.getByRole('button', { name:'Connect', exact:true }).click();
    await page.getByRole('alert').filter({ hasText:'Paste the secret address in iCal format' }).waitFor();
  }
  assert.equal(await page.evaluate(() => globalThis.fixture.writes.length), 0);
  await field.fill(address);
  await page.getByRole('button', { name:'Connect', exact:true }).click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 1);
  const write = await page.evaluate(() => { const { name, args } = globalThis.fixture.writes[0]; return { name, args }; });
  assert.deepEqual(write, { name:'calendarFeed:connect', args:{ workspaceId:'workspace-a', operationId:write.args.operationId, url:address } });
  await page.evaluate(() => globalThis.fixture.writes[0].fail('CALENDAR_FEED_NOT_FOUND'));
  await page.getByRole('alert').filter({ hasText:'Google did not find a calendar at this address' }).waitFor();
  await page.getByRole('button', { name:'Connect', exact:true }).click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 2);
  await page.evaluate(() => globalThis.fixture.writes[1].done({ publicId:'feed-new', name:'Will Personal' }));
  await page.getByRole('status').filter({ hasText:'“Will Personal” connected. Its events appear on Calendar within a minute.' }).waitFor();
  await field.waitFor({ state:'detached' });
  assert.deepEqual(outside, []);
});

test('an Outlook calendar connects from its published ICS link, beside Google Calendar', async t => {
  const { page, outside } = await openEmpty(t);
  const address = 'https://outlook.office365.com/owa/calendar/0f1e2d3c4b5a69788796a5b4c3d2e1f0@example.com/a1b2c3d4e5f60718293a4b5c6d7e8f9012345678901234567/calendar.ics';
  await page.getByRole('button', { name:'Connect Google Calendar', exact:true }).waitFor();
  await page.getByRole('button', { name:'Connect Outlook calendar', exact:true }).click();
  await page.getByText('Publish a calendar', { exact:false }).first().waitFor();
  const field = page.getByLabel('Published calendar ICS link', { exact:true });
  // The HTML view of the same calendar and a Google address are refused here before anything is sent.
  for (const wrong of [address.replace('calendar.ics', 'calendar.html'),
    'https://calendar.google.com/calendar/ical/x/private-0123456789abcdef/basic.ics']) {
    await field.fill(wrong);
    await page.getByRole('button', { name:'Connect', exact:true }).click();
    await page.getByRole('alert').filter({ hasText:'Paste the ICS link of a published Outlook calendar' }).waitFor();
  }
  assert.equal(await page.evaluate(() => globalThis.fixture.writes.length), 0);
  await field.fill(address);
  await page.getByRole('button', { name:'Connect', exact:true }).click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 1);
  const write = await page.evaluate(() => { const { name, args } = globalThis.fixture.writes[0]; return { name, args }; });
  assert.deepEqual(write, { name:'calendarFeed:connect', args:{ workspaceId:'workspace-a', operationId:write.args.operationId, url:address } });
  await page.evaluate(() => globalThis.fixture.writes[0].fail('CALENDAR_FEED_NOT_FOUND'));
  await page.getByRole('alert').filter({ hasText:'Outlook did not find a published calendar at this link' }).waitFor();
  await page.getByRole('button', { name:'Connect', exact:true }).click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 2);
  await page.evaluate(() => globalThis.fixture.writes[1].done({ publicId:'feed-outlook', name:'Outlook calendar' }));
  await page.getByRole('status').filter({ hasText:'“Outlook calendar” connected. Its events appear on Calendar within a minute.' }).waitFor();
  await field.waitFor({ state:'detached' });
  assert.deepEqual(outside, []);
});
