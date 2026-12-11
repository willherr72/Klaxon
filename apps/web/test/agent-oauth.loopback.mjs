import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';
import { configureProviderFixture } from './provider-authorization.fixture.mjs';

const backend = createRequire(new URL('../../backend/package.json', import.meta.url));
const { Client, StreamableHTTPClientTransport } = backend('@modelcontextprotocol/client');
const { generateKeyPair, exportJWK, SignJWT } = backend('jose');

test('owner consent binds a signed MCP principal and revocation stops the connected client', {
  timeout: 180_000,
}, async t => {
  const output = await mkdtemp(join(root, '.verification-agent-oauth-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const site = await assets(output);
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const issuer = 'https://issuer.example.test';
  const resource = 'https://planner.example.test/mcp';
  const principal = { issuer, subject: 'synthetic-owner-delegate', clientId: 'synthetic-planner' };
  const sign = scope => new SignJWT({ client_id: principal.clientId, scope })
    .setProtectedHeader({ alg: 'RS256', typ: 'at+jwt', kid: 'loopback' })
    .setIssuer(issuer).setAudience(resource).setSubject(principal.subject)
    .setIssuedAt().setExpirationTime('5m').sign(privateKey);

  await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
    const configure = variables => configureProviderFixture(url, adminKey, variables);
    await configure({ KLAXON_OAUTH_RESOURCE: resource, KLAXON_OAUTH_ISSUER: issuer, KLAXON_OAUTH_JWKS_URL: issuer + '/jwks' });
    const endpoint = new URL('/mcp', siteUrl);
    const challenge = await fetch(endpoint, { redirect: 'error' });
    assert.equal(challenge.status, 401);
    const metadataPath = '/.well-known/oauth-protected-resource/mcp';
    assert.equal(challenge.headers.get('www-authenticate'), 'Bearer resource_metadata="https://planner.example.test' + metadataPath + '"');
    const metadata = await fetch(new URL(metadataPath, siteUrl));
    assert.equal(metadata.status, 200);
    const discovery = await metadata.json();
    assert.equal(discovery.resource, resource);
    assert.deepEqual(discovery.authorization_servers, [issuer]);

    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: 'oauth-' + randomUUID(), password: randomBytes(24).toString('base64url') };
    await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
    const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    const client = new Client({ name: 'independent-oauth-reader', version: '1.0' }, { versionNegotiation: { mode: 'legacy' } });
    try {
      const page = await pageFor(browser, site, url);
      await page.goto(entry + '#/settings');
      await signIn(page, credentials.username, credentials.password);
      const label = 'Reviewed OAuth planner';
      await page.locator('[data-row="agents"]').click();
      await page.getByRole('button', { name: 'Create a token', exact: true }).click();
      await page.getByLabel('Credential label').fill(label);
      await page.getByLabel('Write tasks', { exact: true }).check();
      await page.getByRole('button', { name: 'Issue credential' }).click();
      await page.getByRole('button', { name: 'Hide token' }).click();
      // Hiding the token returns to the list; the identifiers are on the agent's own page.
      await page.getByRole('button', { name: label, exact: true }).click();
      await page.getByRole('heading', { name: 'OAuth setup identifiers', exact: true }).waitFor();
      const workspacePublicId = await page.locator('dt', { hasText: 'Workspace public ID' }).locator('+ dd').innerText();
      const credentialPublicId = await page.locator('dt', { hasText: 'Credential public ID' }).locator('+ dd').innerText();
      await configure({ KLAXON_OAUTH_BINDINGS: JSON.stringify([{ workspacePublicId, credentialPublicId, ...principal }]) });
      const enable = page.getByRole('button', { name: 'Enable OAuth for ' + label });
      await enable.click();
      const review = page.getByRole('dialog');
      await review.getByText(principal.subject, { exact: true }).waitFor();
      await configure({ KLAXON_OAUTH_ISSUER: 'https://other-issuer.example.test' });
      await enable.waitFor({ state: 'detached' });
      await review.waitFor({ state: 'hidden', timeout: 3000 });
      await page.getByRole('button', { name: 'Revoke ' + label }).waitFor();
      await configure({ KLAXON_OAUTH_ISSUER: issuer });
      await enable.click();
      for (const value of Object.values(principal)) await review.getByText(value, { exact: true }).waitFor();
      const writeToken = await sign('tasks:read tasks:write');
      let access = writeToken;
      const beforeConsent = await fetch(endpoint, { headers: { Authorization: 'Bearer ' + access }, redirect: 'error' });
      assert.equal(beforeConsent.status, 401);
      await review.getByRole('button', { name: 'Enable OAuth', exact: true }).click();
      await page.getByText('OAuth enabled', { exact: true }).waitFor();

      let lastStatus;
      await client.connect(new StreamableHTTPClientTransport(endpoint, {
        fetch: async (input, init) => {
          assert.equal(new URL(input instanceof Request ? input.url : input).href, endpoint.href);
          const headers = new Headers(init?.headers);
          headers.set('Authorization', 'Bearer ' + access);
          const response = await fetch(input, { ...init, headers, redirect: 'error' });
          lastStatus = response.status;
          return response;
        },
      }));
      const call = async (name, args) => {
        const result = await client.callTool({ name, arguments: args });
        assert.ok(!result.isError, name);
        return result.structuredContent;
      };
      const publicId = randomUUID();
      const ready = () => call('list_tasks', { filter: { kind: 'status', status: 'ready' }, limit: 5 });
      assert.deepEqual((await ready()).items, []);
      const create = { publicId, operationId: randomUUID(), task: { title: 'Review bridge plan', status: 'ready' },
        reason: 'Record the reviewed plan' };
      const created = await call('create_task', create);
      assert.equal(created.revision, 1);
      const title = 'Review revised bridge plan';
      const update = { publicId, operationId: randomUUID(), expectedRevision: created.revision,
        patch: { title }, reason: 'Reflect the approved revision' };
      const updated = await call('update_task', update);
      assert.equal(updated.revision, 2);
      assert.deepEqual(await call('update_task', update), updated);
      assert.deepEqual(await call('create_task', create), created);

      // A new access token on the same grant can carry fewer permissions.
      access = await sign('tasks:read');
      const names = (await client.listTools()).tools.map(tool => tool.name);
      assert.ok(names.includes('get_task') && !names.includes('create_task') && !names.includes('update_task'));
      await assert.rejects(client.callTool({ name: 'update_task', arguments: update }), /Tool update_task not found/);
      const assertStored = async () => {
        const task = await call('get_task', { publicId });
        assert.deepEqual([task.publicId, task.title, task.revision], [publicId, title, updated.revision]);
      };
      await page.getByRole('button', { name: 'Revoke ' + label }).click();
      await assertStored();
      assert.deepEqual((await ready()).items.map(task => task.publicId), [publicId]);
      await page.getByRole('dialog').getByRole('button', { name: 'Revoke access' }).click();
      await page.getByText('Credential revoked.', { exact: true }).waitFor();
      lastStatus = undefined;
      await assert.rejects(client.callTool({ name: 'get_task', arguments: { publicId } }));
      assert.equal(lastStatus, 401);
      access = writeToken;
      lastStatus = undefined;
      await assert.rejects(client.callTool({ name: 'update_task', arguments: update }));
      assert.equal(lastStatus, 401);
      await page.goto(entry + '#/activity');
      const actions = page.getByRole('listitem').filter({ hasText: 'Agent - ' + label + ' · mcp' });
      await actions.filter({ hasText: create.reason }).waitFor();
      await actions.filter({ hasText: update.reason }).waitFor();
      assert.equal(await actions.count(), 2);
      await actions.first().getByRole('button', { name: 'Open task' }).click();
      assert.equal(await page.getByRole('region', { name: 'Task details' }).getByLabel('Title', { exact: true }).inputValue(), title);
    } finally {
      try { await client.close(); } finally { await browser.close(); }
    }
  }, 3636, { agentOAuthPublicKey: await exportJWK(publicKey) });
});
