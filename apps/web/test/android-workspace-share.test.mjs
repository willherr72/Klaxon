import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { interceptDevelopment } from './development-transport.mjs';

const entry = 'http://tauri.localhost/';
const origin = 'https://offline-proof-v2.convex.cloud';

async function buildPlanner() {
  const previous = process.env.KLAXON_PLANNER_ORIGIN;
  try {
    process.env.KLAXON_PLANNER_ORIGIN = origin;
    const result = await build({ root: fileURLToPath(new URL('..', import.meta.url)),
      mode: 'native-android-owner', logLevel: 'silent', build: { write: false } });
    return new Map(result.output.map(file => [file.fileName, file.source ?? file.code]));
  } finally {
    if (previous === undefined) delete process.env.KLAXON_PLANNER_ORIGIN;
    else process.env.KLAXON_PLANNER_ORIGIN = previous;
  }
}

test('an Android share offered to one open workspace cannot follow its owner into another', { timeout: 60_000 }, async t => {
  const assets = await buildPlanner();
  const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const transport = await interceptDevelopment(context, t, entry, origin);
  transport.androidOwner = true;
  await context.route(entry + '**', route => {
    const path = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    const body = assets.get(path);
    if (body === undefined) return route.abort();
    const contentType = path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html';
    return route.fulfill({ body, contentType });
  });

  // One Activity owns this warm slot across both WebView documents. An accepted
  // read arms the next delivery for its scope; rearming cannot retarget a share.
  let armedScope, pending;
  const priorScope = JSON.stringify([transport.nativeGrant.userId, 'another-workspace', 'another-copy']);
  const personalScope = JSON.stringify([transport.nativeGrant.userId, 'personal-workspace', 'personal-public']);
  let shareReads = 0, linkReads = 0, holdPersonal = false;
  const betweenReads = Promise.withResolvers();
  const releaseOldDocument = Promise.withResolvers();
  const personalWorkspaceRead = Promise.withResolvers();
  const personalLinkStarted = Promise.withResolvers();
  const releasePersonalLink = Promise.withResolvers();
  t.after(() => releaseOldDocument.resolve());
  t.after(() => releasePersonalLink.resolve());
  await context.exposeFunction('nativeCommand', async (command, args) => {
    switch (command) {
      case 'local_resume': return 'authenticated';
      case 'android_session_owner': return transport.nativeGrant.userId;
      case 'local_access': return transport.nativeGrant.accessToken;
      case 'android_pending_capture_read': return null;
      case 'take_android_share': {
        shareReads++;
        const offered = pending;
        pending = undefined;
        armedScope = args.accept ? args.scope : undefined;
        return args.accept && offered?.scope === armedScope ? offered?.text ?? null : null;
      }
      case 'take_android_task_link':
        linkReads++;
        if (armedScope === priorScope) {
          betweenReads.resolve();
          await releaseOldDocument.promise;
        } else if (armedScope === personalScope) {
          personalWorkspaceRead.resolve();
          if (holdPersonal) {
            personalLinkStarted.resolve();
            await releasePersonalLink.promise;
          }
        }
        return null;
      default: throw new Error('Unexpected native command ' + command);
    }
  });
  await context.addInitScript(origin => {
    globalThis.__KLAXON_NATIVE_OWNER_SESSION__ = Object.freeze({ origin, platform: 'android' });
    globalThis.__TAURI_INTERNALS__ = { invoke: globalThis.nativeCommand,
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } } };
  }, origin);
  const page = await context.newPage();
  await page.goto(entry + '?workspace=another-copy#/inbox');
  assert.equal((await transport.queryAdded.next()).args.workspaceId, 'another-workspace');
  await betweenReads.promise;
  pending = { text: 'Only for Prior copy', scope: armedScope };
  // The real workspace link opens a new document in the same Activity.
  await page.getByRole('link', { name: 'Return to personal workspace' }).click();
  releaseOldDocument.resolve();
  assert.equal((await transport.queryAdded.next()).args.workspaceId, 'personal-workspace');
  await personalWorkspaceRead.promise;
  assert.equal(new URL(page.url()).hash, '#/inbox', 'Old workspace share must not open Thoughts in Personal');
  assert.equal(transport.captureWrites.count, 0);
  const signal = () => page.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('klaxon-android-intent-ready')));
  const idle = [shareReads, linkReads];
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.deepEqual([shareReads, linkReads], idle, 'a quiet workspace makes no additional intent bridge calls');

  holdPersonal = true;
  await signal();
  await personalLinkStarted.promise;
  pending = { text: 'Only for Personal', scope: armedScope };
  await signal();
  await signal();
  await signal();
  assert.deepEqual([shareReads, linkReads], idle.map(count => count + 1), 'one drain at a time');
  holdPersonal = false;
  releasePersonalLink.resolve();
  // A share lands in Notes, on its Thoughts tab, in the composer: the text is there to read and save.
  await page.waitForURL(url => url.searchParams.get('personal') === '1' && url.hash === '#/thoughts');
  await page.getByRole('tab', { name: 'Thoughts', exact: true, selected: true }).waitFor();
  const composer = page.getByLabel('New thought');
  assert.equal(await composer.inputValue(), 'Only for Personal');
  await page.waitForFunction(() => globalThis.document.activeElement?.matches('textarea[data-quick-capture]'));
  assert.ok(await composer.isVisible());
  assert.equal(transport.captureWrites.count, 0);
  await t.waitFor(() => assert.equal(linkReads, idle[1] + 2), { timeout: 5000 });
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.deepEqual([shareReads, linkReads], idle.map(count => count + 2), 'signals during a drain share one follow-up read');
});
