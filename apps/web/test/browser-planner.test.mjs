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

test('static browser planner signs in and reads the owner Inbox from its built-in deployment', { timeout: 120_000 }, async t => {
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
  const types = { '.js': 'text/javascript', '.css': 'text/css' };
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
