import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { interceptDevelopment, task } from './development-transport.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const pinned = 'https://offline-proof-v2.convex.cloud';
const mount = '/planner/offline-proof-v2/';
const wrongMount = '/planner/other-pin/';
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2' };

async function serve(output) {
  const assets = new Map();
  for (const entry of await readdir(output, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    assets.set(relative(output, path).split(sep).join('/'), await readFile(path));
  }
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    const base = [mount, wrongMount].find(prefix => path.startsWith(prefix));
    const file = base && (path.slice(base.length) || 'index.html');
    if (!assets.has(file)) return response.writeHead(404).end();
    response.writeHead(200, { 'Content-Type': types[extname(file)], 'Cache-Control': 'no-store' }).end(assets.get(file));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }),
  };
}

test('the deployment-pinned PWA installs under its mount and cold-opens only the signed-out shell offline', { timeout: 120_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'klaxon-pinned-pwa-'));
  let context, server;
  t.after(async () => {
    try { await context?.close(); }
    finally {
      try { await server?.close(); }
      finally { await rm(dir, { recursive: true, force: true }); }
    }
  });
  const output = join(dir, 'dist');
  const built = spawnSync(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build',
    '--mode', 'browser-planner-pwa', '--outDir', output], {
    cwd: root, env: { ...process.env, KLAXON_PUBLIC_PLANNER_ORIGIN: pinned }, timeout: 90_000, encoding: 'utf8',
  });
  assert.ifError(built.error);
  assert.equal(built.status, 0, built.stderr);
  const index = await readFile(join(output, 'index.html'), 'utf8');
  assert.match(index, /data-klaxon-pwa/);
  server = await serve(output);
  const entry = server.origin + mount;
  const profile = join(dir, 'profile');
  const options = { channel: process.env.KLAXON_BROWSER_CHANNEL,
    args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] };
  context = await chromium.launchPersistentContext(profile, options);
  const transport = await interceptDevelopment(context, t, server.origin + '/', pinned);
  const page = context.pages()[0];
  page.setDefaultTimeout(8000);
  await page.goto(server.origin + wrongMount);
  await page.getByText('Open this planner from its deployment path ending in /offline-proof-v2/.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Sign in' }).count(), 0);
  assert.equal(await page.evaluate(async () => !!await globalThis.navigator.serviceWorker.getRegistration()), false);
  const wrongWorker = await page.evaluate(async () => {
    let registration;
    try { registration = await globalThis.navigator.serviceWorker.register('./pwa-sw.js'); }
    catch { return 'rejected'; }
    const worker = registration.installing ?? registration.waiting ?? registration.active;
    if (!worker) return 'rejected';
    if (worker.state === 'installing') await new Promise(resolve => worker.addEventListener('statechange', resolve, { once: true }));
    return worker.state;
  });
  assert.ok(['rejected', 'redundant'].includes(wrongWorker), 'unexpected sibling worker state: ' + wrongWorker);

  await page.goto(entry + '#/inbox');
  await page.waitForFunction(() => globalThis.navigator.serviceWorker.controller !== null);
  const worker = await page.evaluate(async () => {
    const registration = await globalThis.navigator.serviceWorker.ready;
    return { scope: registration.scope, script: registration.active.scriptURL, state: registration.active.state };
  });
  assert.deepEqual(worker, { scope: entry, script: entry + 'pwa-sw.js', state: 'activated' });
  const directives = (await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content'))
    .split(';').map(value => value.trim());
  assert.ok(directives.includes('connect-src ' + pinned + ' ' + pinned.replace('https:', 'wss:')));
  assert.ok(directives.includes("worker-src 'self'"));
  const cdp = await context.newCDPSession(page);
  const app = await cdp.send('Page.getAppManifest');
  assert.equal(app.url, entry + 'pwa-manifest.webmanifest');
  assert.deepEqual(app.errors, []);
  const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
  assert.deepEqual(installabilityErrors, []);
  const manifest = JSON.parse(app.data);
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.name, 'Klaxon');
  for (const field of ['id', 'scope', 'start_url']) assert.equal(new URL(manifest[field], app.url).href, entry);
  for (const size of [192, 512]) {
    const icon = manifest.icons.find(icon => icon.type === 'image/png' && icon.sizes === size + 'x' + size);
    assert.ok(icon);
    const source = new URL(icon.src, app.url).href;
    assert.ok(source.startsWith(entry));
    const image = await page.request.get(source);
    assert.ok(image.ok());
    const png = await image.body();
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
  }
  await page.getByLabel('Username').fill('test-owner');
  await page.getByLabel('Password').fill('inert-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  assert.equal((await transport.queryAdded.next()).args.workspaceId, 'personal-workspace');
  const row = task('private-pwa-task', 'Task visible in the signed-in planner only');
  transport.publish([row]);
  await page.getByRole('link', { name: row.title }).waitFor();
  assert.equal(transport.httpRequests, 1);
  const urls = await page.evaluate(async () => {
    const names = await globalThis.caches.keys();
    const keys = await Promise.all(names.map(async name => (await globalThis.caches.open(name)).keys()));
    return keys.flat().map(key => key.url);
  });
  const shellFiles = new Set(['index.html', 'pwa-manifest.webmanifest', ...manifest.icons.map(icon => icon.src.replace(/^\.\//, ''))]);
  assert.ok(urls.includes(entry + 'index.html'));
  assert.ok(urls.some(url => url.startsWith(entry + 'assets/')));
  for (const url of urls) {
    assert.ok(url.startsWith(entry), url);
    const path = url.slice(entry.length);
    // The shell's own files only: its page, styles, scripts and the bundled typeface.
    assert.ok(shellFiles.has(path) || /^assets\/[\w.-]+\.(?:css|js|woff2)$/.test(path), 'unexpected cached URL: ' + url);
  }

  await context.close();
  context = undefined;
  await server.close();
  server = undefined;
  context = await chromium.launchPersistentContext(profile, { ...options, offline: true });
  const reopened = context.pages()[0];
  reopened.setDefaultTimeout(8000);
  await reopened.goto(entry + '#/inbox');
  await reopened.getByText('Offline. Reconnect to sign in.', { exact: true }).waitFor();
  assert.ok(await reopened.getByRole('button', { name: 'Sign in', exact: true }).isDisabled());
  assert.equal(await reopened.getByText(row.title, { exact: true }).count(), 0);
});
