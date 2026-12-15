import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const origin = 'https://credentials.test';
let browser;
let assets;

before(async () => {
  const scratch = await mkdtemp(join(root, '.verification-credentials-'));
  try {
    await writeFile(join(scratch, 'index.html'), '<div id="app"></div><script type="module" src="./main.js"></script>');
    await writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
      import { ConvexError } from 'convex/values';
      import AgentCredentials from '../src/settings/AgentCredentials.svelte';
      const row = { publicId: 'fixture-id', label: 'Test grant', scopes: ['tasks:read'], expiresAt: Date.now() + 3600000,
        oauthBindingAvailable: true, oauthCandidate: { issuer: 'fixture-issuer', subject: 'fixture-account', clientId: 'fixture-client' } };
      const signedIn = { publicId: 'oauth-grant-id', label: 'ChatGPT (OAuth sign-in)', scopes: ['tasks:read', 'tasks:write'],
        expiresAt: Date.now() + 3600000, lastUsedAt: Date.now() - 60000,
        oauthGrant: { clientName: 'ChatGPT', redirectHost: 'chatgpt.com' } };
      const snapshot = { page: [row, signedIn], isDone: true, continueCursor: '',
        oauthPairing: { mcpUrl: 'https://fixture.convex.site/mcp' } };
      const writes = [];
      let publish, fail;
      const client = {
        onUpdate(ref, args, receive, reject) {
          const cached = publish ? snapshot : undefined;
          publish = () => receive(structuredClone(snapshot));
          fail = code => reject(code ? new ConvexError(code) : new Error('Offline'));
          queueMicrotask(() => receive(cached ?? structuredClone(snapshot)));
          return Object.assign(() => {}, { getCurrentValue: () => cached });
        },
        mutation(ref, args) {
          return new Promise((resolve, reject) => writes.push({ args,
            succeed: () => resolve(row), loseAck: () => reject(new Error('Lost response')) }));
        },
      };
      globalThis.fixture = { writes, snapshot, publish: () => publish(), fail: code => fail(code), expired: 0 };
      mount(AgentCredentials, { target: document.querySelector('#app'), props: {
        client, workspaceId: 'workspace', workspacePublicId: 'public-workspace', disabled: false,
        onDirtyChange: dirty => globalThis.fixture.dirty = dirty, onUnauthenticated: () => globalThis.fixture.expired++,
      }});`);
    const result = await build({ root: scratch, base: './', configFile: false, plugins: [svelte()], logLevel: 'silent',
      build: { write: false, modulePreload: false } });
    assets = new Map(result.output.map(file => ['/' + file.fileName, file.source ?? file.code]));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
});

after(() => browser?.close());

async function open(t) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    if (url.origin !== origin || !assets.has(path)) return route.abort();
    return route.fulfill({ body: assets.get(path),
      contentType: path.endsWith('.css') ? 'text/css' : path.endsWith('.js') ? 'text/javascript' : 'text/html' });
  });
  page.setDefaultTimeout(3000);
  await page.goto(origin);
  await page.getByText('Test grant', { exact: true }).waitFor();
  return page;
}

async function failList(page, code) {
  await page.evaluate(code => globalThis.fixture.fail(code), code);
  await page.getByText('Could not load agent credentials.').waitFor();
}

const openRow = (page, name) => page.getByRole('button', { name, exact: true }).click();
const dialog = page => page.getByRole('dialog');

async function issue(page, label = 'Test issuance', index = 0) {
  if (!await page.getByLabel('Credential label').count()) await openRow(page, 'Create a token');
  await page.getByLabel('Credential label').fill(label);
  await page.getByRole('button', { name: 'Issue credential' }).click();
  await page.waitForFunction(index => globalThis.fixture.writes.length > index, index);
}

test('a denied list clears one-time disclosure and requires a fresh authorized read to issue again', async t => {
  const page = await open(t);
  await issue(page);
  await page.evaluate(() => globalThis.fixture.writes[0].succeed());
  await page.getByLabel('Bearer token').waitFor();
  await failList(page, 'FORBIDDEN');
  assert.equal(await page.getByLabel('Bearer token').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Copy token' }).count(), 0);
  assert.equal(await page.evaluate(() => globalThis.fixture.dirty), false);
  await page.getByRole('button', { name: 'Retry loading credentials' }).click();
  await page.getByText('Loading agent credentials…').waitFor();
  assert.equal(await page.getByText('Test grant', { exact: true }).count(), 0);
  assert.equal(await page.getByLabel('Credential label').isEnabled(), false);
  await page.evaluate(() => globalThis.fixture.publish());
  await issue(page, 'Fresh issuance', 1);
});

test('workspace loss clears the selected OAuth principal and confirmation', async t => {
  const page = await open(t);
  await openRow(page, 'Test grant');
  await page.getByRole('button', { name: 'Enable OAuth for Test grant' }).click();
  await dialog(page).getByText('fixture-account', { exact: true }).waitFor();
  await failList(page, 'WORKSPACE_UNAVAILABLE');
  assert.equal(await dialog(page).count(), 0);
  await page.evaluate(() => globalThis.fixture.publish());
  await page.getByText('Test grant', { exact: true }).waitFor();
  assert.equal(await page.getByText('fixture-account', { exact: true }).count(), 0);
  assert.equal(await page.evaluate(() => globalThis.fixture.writes.length), 0);
});

test('a revocation acknowledgment after list denial cannot restore a success notice', async t => {
  const page = await open(t);
  await openRow(page, 'Test grant');
  await page.getByRole('button', { name: 'Revoke Test grant' }).click();
  await dialog(page).getByRole('button', { name: 'Revoke access' }).click();
  await failList(page, 'FORBIDDEN');
  await page.evaluate(() => globalThis.fixture.writes[0].succeed());
  assert.equal(await page.getByText('Credential revoked.').count(), 0);
});

test('an issuance acknowledgment after a denial cannot reveal its bearer', async t => {
  const page = await open(t);
  await issue(page);
  await failList(page, 'WORKSPACE_UNAVAILABLE');
  await page.evaluate(() => globalThis.fixture.writes[0].succeed());
  assert.equal(await page.getByLabel('Bearer token').count(), 0);
});

test('late issuance does not disclose or unlock a newer pending issuance after read access changes', async t => {
  const page = await open(t);
  await issue(page);
  await failList(page, 'WORKSPACE_UNAVAILABLE');
  assert.equal(await page.evaluate(() => globalThis.fixture.dirty), false);
  await page.evaluate(() => globalThis.fixture.publish());
  await issue(page, 'Fresh issuance', 1);
  await page.evaluate(() => globalThis.fixture.writes[0].succeed());
  assert.equal(await page.getByLabel('Bearer token').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Retry issuance' }).isEnabled(), false);
  await page.evaluate(() => globalThis.fixture.writes[1].succeed());
  await page.getByLabel('Bearer token').waitFor();
});

test('transport errors preserve the issuance retry while explicit denial clears it', async t => {
  const page = await open(t);
  await issue(page);
  await page.evaluate(() => globalThis.fixture.writes[0].loseAck());
  const retry = page.getByRole('button', { name: 'Retry issuance' });
  await retry.waitFor();
  await failList(page);
  await retry.click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 2);
  const args = await page.evaluate(() => globalThis.fixture.writes.map(write => write.args));
  assert.deepEqual(args[0], args[1]);
  await page.evaluate(() => globalThis.fixture.writes[1].loseAck());
  await failList(page, 'FORBIDDEN');
  assert.equal(await retry.count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Discard issuance retry' }).count(), 0);
  await failList(page, 'UNAUTHENTICATED');
  assert.equal(await page.evaluate(() => globalThis.fixture.expired), 1);
});

test('a grant from Klaxon OAuth sign-in shows its app, return host and last use, and revokes like any credential', async t => {
  const page = await open(t);
  await page.getByText(/^Signed in through Klaxon · chatgpt\.com · Read tasks, Write tasks · Last used .+ · Expires /u).waitFor();
  await page.getByText(/^Read tasks · Never used · Expires /u).waitFor();
  // Operator setup identifiers apply only to externally issued OAuth bindings.
  await openRow(page, 'Test grant');
  await page.getByRole('heading', { level: 1, name: 'Test grant', exact: true }).waitFor();
  assert.equal(await page.getByText('OAuth setup identifiers').count(), 1);
  await page.getByText('public-workspace', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Dot and agents' }).click();
  await openRow(page, 'ChatGPT');
  await page.getByText('Signed in through Klaxon by ChatGPT · returns to chatgpt.com').waitFor();
  assert.equal(await page.getByText('OAuth sign-in', { exact: true }).count(), 1);
  assert.equal(await page.getByText(/^Last used/u).count(), 1);
  assert.equal(await page.getByText('OAuth setup identifiers').count(), 0);
  await page.getByRole('button', { name: 'Revoke ChatGPT (OAuth sign-in)' }).click();
  await dialog(page).getByText('ChatGPT loses access to this workspace right away. This cannot be undone.').waitFor();
  await dialog(page).getByRole('button', { name: 'Revoke access' }).click();
  await page.waitForFunction(() => globalThis.fixture.writes.length > 0);
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.writes[0].args), { workspaceId: 'workspace', publicId: 'oauth-grant-id' });
});

test('expired OAuth access shows its last use and a route back to connection setup', async t => {
  const page = await open(t);
  await page.evaluate(() => {
    globalThis.fixture.snapshot.page[1].expiresAt = Date.now() - 1000;
    globalThis.fixture.publish();
  });
  await page.getByText(/^Expired .+ · Last used /u).waitFor();
  await openRow(page, 'ChatGPT');
  await page.getByText('Previous permissions').waitFor();
  await page.getByText('Under Add an agent, choose Connect an app.').waitFor();
  assert.equal(await page.getByRole('button', { name: /Revoke/ }).count(), 0);
  await page.evaluate(() => {
    delete globalThis.fixture.snapshot.oauthPairing;
    globalThis.fixture.publish();
  });
  await page.getByText('App sign-in is unavailable.').waitFor();
});

test('the owner opens a pairing window and copies the MCP URL to connect Dot', async t => {
  const page = await open(t);
  await page.getByText('ChatGPT, Gemini and other apps that sign in. Opens a 10-minute window.').waitFor();
  await openRow(page, 'Connect an app');
  const section = page.getByRole('region', { name: 'Connect an app' });
  assert.equal(await section.getByLabel('MCP URL').inputValue(), 'https://fixture.convex.site/mcp');
  await section.getByText('Closed', { exact: true }).waitFor();
  await section.getByRole('button', { name: 'Open connection window' }).click();
  await page.waitForFunction(() => globalThis.fixture.writes.length > 0);
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.writes[0].args), { workspaceId: 'workspace' });
  await page.evaluate(() => {
    globalThis.fixture.writes[0].succeed();
    globalThis.fixture.snapshot.oauthPairing.armedUntil = Date.now() + 600000;
    globalThis.fixture.publish();
  });
  await section.getByText(/^Open until/u).waitFor();
  await section.getByRole('button', { name: 'Restart the 10-minute window' }).waitFor();
});
