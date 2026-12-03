import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { interceptDevelopment, task } from './development-transport.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const pinned = 'https://offline-proof-v2.convex.cloud';
const alternate = 'https://other-offline-proof.convex.cloud';

function build(output, origin, mode = 'browser-planner') {
  const env = { ...process.env, KLAXON_PUBLIC_DEV_ORIGIN: alternate };
  if (origin === undefined) delete env.KLAXON_PUBLIC_PLANNER_ORIGIN;
  else env.KLAXON_PUBLIC_PLANNER_ORIGIN = origin;
  const result = spawnSync(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build',
    '--mode', mode, '--outDir', output], { cwd: root, env, encoding: 'utf8', timeout: 90_000 });
  assert.ifError(result.error);
  return result;
}

async function outputDirectory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'klaxon-browser-planner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'dist');
}

test('browser planner requires its own canonical HTTPS deployment pin', async t => {
  const output = await outputDirectory(t);
  for (const mode of ['browser-planner', 'browser-planner-pwa']) {
    for (const invalid of [undefined, 'http://127.0.0.1:3230', pinned + '/path']) {
      const result = build(output, invalid, mode);
      assert.notEqual(result.status, 0, mode);
      assert.match(result.stderr, /KLAXON_PUBLIC_PLANNER_ORIGIN/);
      await assert.rejects(readdir(output), { code: 'ENOENT' });
    }
  }
});

async function openPinnedPlanner(t) {
  const output = await outputDirectory(t);
  const result = build(output, pinned);
  assert.equal(result.status, 0, result.stderr);
  const assets = new Map();
  for (const file of await readdir(output, { withFileTypes: true, recursive: true })) {
    if (!file.isFile()) continue;
    const path = join(file.parentPath, file.name);
    assets.set(relative(output, path).split(sep).join('/'), await readFile(path));
  }
  const index = assets.get('index.html').toString();
  assert.doesNotMatch(index, /klaxon-development-origin|rel="manifest"|data-klaxon-pwa/);
  assert.deepEqual([...assets.keys()].filter(name => name.startsWith('pwa-')), []);
  const entry = 'https://planner.example.invalid/klaxon/';
  const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const transport = await interceptDevelopment(context, t, entry, pinned);
  const types = { '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' };
  await context.route(entry + '**', route => {
    const path = new URL(route.request().url()).pathname.slice('/klaxon/'.length);
    if (!path) {
      // Simulate a stale hosting template with a different Development backend.
      const body = index.replace('</head>', `<meta name="klaxon-development-origin" content="${alternate}"></head>`);
      return route.fulfill({ body, contentType: 'text/html' });
    }
    const body = assets.get(path);
    return body ? route.fulfill({ body, contentType: types[extname(path)] }) : route.abort();
  });

  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(entry + '?origin=' + encodeURIComponent(alternate) + '#/inbox');
  return { page, context, transport };
}

test('static browser planner signs in and reads the owner Inbox from its built-in deployment', { timeout: 120_000 }, async t => {
  const { page, transport } = await openPinnedPlanner(t);
  const policy = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
  const directives = policy.split(';').map(value => value.trim());
  assert.ok(directives.includes(`connect-src ${pinned} ${pinned.replace('https:', 'wss:')}`));
  assert.ok(directives.includes("worker-src 'none'"));
  await page.getByLabel('Username').fill('test-owner');
  await page.getByLabel('Password').fill('inert-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  assert.equal((await transport.queryAdded.next()).args.workspaceId, 'personal-workspace');
  const row = task('browser-task', 'Task from the pinned workspace');
  transport.publish([row]);
  const link = page.getByRole('link', { name: row.title, exact: true });
  await link.waitFor();
  assert.equal(await page.evaluate(async () => (await globalThis.navigator.serviceWorker.getRegistrations()).length), 0);
  await page.reload();
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  assert.equal(await link.count(), 0);
});

test('public signup and recovery confirm a private replacement code and use the pinned anonymous service', { timeout: 120_000 }, async t => {
  const { page, context, transport } = await openPinnedPlanner(t);
  const calls = [];
  let status = 'unavailable';
  await context.route(pinned + '/api/mutation', async route => {
    const request = route.request();
    const body = request.postDataJSON();
    if (!['auth:registerAccount', 'auth:recoverAccount'].includes(body.path)) return route.fallback();
    assert.equal(request.headers().authorization, undefined);
    calls.push({ path: body.path, ...body.args[0] });
    if (status === 'lost') return route.abort();
    return route.fulfill({ json: { status: 'success', value: { status }, logLines: [] } });
  });
  const register = page.getByRole('button', { name: 'Create account', exact: true });
  const recover = page.getByRole('button', { name: 'Recover account', exact: true });
  const signIn = page.getByRole('button', { name: 'Sign in', exact: true });
  await signIn.waitFor();
  assert.equal(await register.count(), 1);
  assert.equal(await recover.count(), 1);
  await context.setOffline(true);
  await t.waitFor(async () => assert.ok(await register.isDisabled()));
  assert.ok(await recover.isDisabled());
  await context.setOffline(false);
  await register.click();

  const username = page.getByLabel('Username', { exact: true });
  const password = page.getByLabel('New password', { exact: true });
  const generated = page.getByLabel('New recovery code', { exact: true });
  const saved = page.getByRole('checkbox', { name: /saved/i });
  await username.fill('test-owner');
  await password.fill('inert-password');
  const firstCode = await generated.inputValue();
  assert.match(firstCode, /^[0-9a-f]{64}$/);
  assert.ok(await register.isDisabled());
  await saved.check();
  await register.click();
  await page.getByRole('alert').filter({ hasText: /unavailable/i }).waitFor();
  assert.equal(await generated.inputValue(), firstCode);
  status = 'ok';
  await register.click();
  await signIn.waitFor();
  assert.equal(await username.inputValue(), 'test-owner');
  assert.equal(await page.getByLabel('Password', { exact: true }).inputValue(), '');
  assert.deepEqual(calls[1], { path: 'auth:registerAccount', username: 'test-owner', password: 'inert-password', recoveryCode: firstCode });
  await recover.click();
  await username.fill('test-owner');
  await password.fill('inert-password');
  await page.getByLabel('Saved recovery code', { exact: true }).fill(firstCode);
  const replacement = await generated.inputValue();
  assert.match(replacement, /^[0-9a-f]{64}$/);
  assert.notEqual(replacement, firstCode);
  assert.ok(await recover.isDisabled());
  await saved.check();
  await context.setOffline(true);
  await t.waitFor(async () => assert.ok(await recover.isDisabled()));
  await context.setOffline(false);
  status = 'rate_limited';
  await recover.click();
  await page.getByRole('alert').filter({ hasText: /try again later/i }).waitFor();
  status = 'invalid';
  await recover.click();
  await page.getByRole('alert').filter({ hasText: /check/i }).waitFor();
  status = 'lost';
  await recover.click();
  await signIn.waitFor();
  await page.getByRole('status').filter({ hasText: /could not confirm.*both recovery codes/i }).waitFor();
  assert.equal(await page.getByLabel('Password', { exact: true }).inputValue(), '');
  assert.deepEqual(calls[4], { path: 'auth:recoverAccount', username: 'test-owner', password: 'inert-password',
    recoveryCode: firstCode, newRecoveryCode: replacement });
  assert.equal(calls.length, 5);
  await recover.click();
  await password.fill('inert-password');
  await page.getByLabel('Saved recovery code', { exact: true }).fill(firstCode);
  const finalCode = await generated.inputValue();
  assert.notEqual(finalCode, replacement);
  await saved.check();
  status = 'ok';
  await recover.click();
  await signIn.waitFor();
  await page.getByRole('status').filter({ hasText: /password changed/i }).waitFor();
  assert.equal(await page.getByLabel('Password', { exact: true }).inputValue(), '');
  assert.deepEqual(calls[5], { path: 'auth:recoverAccount', username: 'test-owner', password: 'inert-password',
    recoveryCode: firstCode, newRecoveryCode: finalCode });
  assert.equal(transport.httpRequests, 0, 'account management does not open a web session');
  const storage = JSON.stringify(await context.storageState({ indexedDB: true })) + await page.evaluate(() => JSON.stringify(globalThis.sessionStorage));
  for (const secret of [firstCode, replacement, finalCode, 'inert-password']) assert.ok(!storage.includes(secret));
  await page.getByLabel('Password', { exact: true }).fill('inert-password');
  await signIn.click();
  assert.equal((await transport.queryAdded.next()).args.workspaceId, 'personal-workspace');
});
