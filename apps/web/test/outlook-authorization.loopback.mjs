import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConvexHttpClient } from 'convex/browser';
import { chromium } from 'playwright-core';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { assets, entry, pageFor, root, signIn } from './planner-fixture.mjs';
import { configureProviderFixture, openProviderConsent, recordCallbacks, saveProviderConsent } from './provider-authorization.fixture.mjs';

const calendarId = 'cadence-calendar';
const permission = 'Calendars.ReadBasic';
const encodeJson = value => Buffer.from(JSON.stringify(value)).toString('base64url');

async function installMicrosoftFixture(context, { url, siteUrl, adminKey, tenant, clientId, currentMailbox, privateKey }) {
  const authority = 'https://login.microsoftonline.com/' + tenant;
  const redirect = siteUrl + '/integrations/outlook/callback';
  const responses = await recordCallbacks(context, redirect, 'Outlook');
  await context.route(authority + '/oauth2/v2.0/authorize?*', async route => {
    const params = new URL(route.request().url()).searchParams;
    const state = params.get('state'), nonce = params.get('nonce'), challenge = params.get('code_challenge');
    const scopes = (params.get('scope') ?? '').split(' ').sort().join(' ');
    const valid = params.get('client_id') === clientId && params.get('redirect_uri') === redirect &&
      scopes === ['https://graph.microsoft.com/' + permission, 'openid', 'profile'].sort().join(' ') &&
      params.get('response_type') === 'code' && params.get('code_challenge_method') === 'S256' &&
      [state, nonce, challenge].every(value => /^[A-Za-z0-9_-]{43}$/.test(value ?? ''));
    if (!valid) return route.fulfill({ status: 400, body: 'Unexpected authorization request' });
    const code = randomUUID();
    const iat = Math.floor(Date.now() / 1000);
    const unsigned = encodeJson({ alg: 'RS256', kid: 'fixture-signing-key', typ: 'JWT' }) + '.' +
      encodeJson({ iss: authority + '/v2.0', tid: tenant, aud: clientId, oid: currentMailbox(), sub: 'fixture-subject',
        nonce, iat, nbf: iat, exp: iat + 300 });
    const idToken = unsigned + '.' + sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url');
    await configureProviderFixture(url, adminKey, {
      KLAXON_FIXTURE_OUTLOOK_CODE_RESPONSE: JSON.stringify({ challenge, code, idToken }),
    });
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Fixture Microsoft consent</title>
      <form method="get" action="${redirect}"><input type="hidden" name="code" value="${code}">
      <input type="hidden" name="state" value="${state}"><button>Approve synthetic read</button></form>` });
  });

  return responses;
}

test('local Outlook token expiry preserves both selected calendars until each saved cursor is confirmed after sign-in',
  { timeout: 180_000 }, async t => {
    const calendarIds = ['selected-first', 'selected-second'];
    const paths = calendarIds.map(id => '/v1.0/me/calendars/' + id + '/calendarView/delta()');
    const cursors = paths.map((path, i) => path + '?%24deltaToken=saved-' + i + '%2B%2F%3D');
    const confirmed = paths.map((path, i) => path + '?%24deltaToken=confirmed-' + i);
    const graphOrigin = 'https://graph.microsoft.com';
    const reads = [];
    const graph = createServer((req, res) => {
      const generation = req.headers['x-fixture-generation'];
      reads.push({ method: req.method, url: req.url, generation });
      const url = new URL(req.url, graphOrigin);
      const i = paths.indexOf(url.pathname);
      const start = Date.parse(url.searchParams.get('startDateTime') ?? '');
      let page;
      if (req.method === 'GET' && i >= 0 && generation === 'first' && Number.isFinite(start)) {
        const stamp = minutes => new Date(start + minutes * 60_000).toISOString();
        page = { value: [{ id: 'event-' + i, type: 'singleInstance', isCancelled: false, isAllDay: false,
          subject: 'Private fixture subject', showAs: 'busy', lastModifiedDateTime: stamp(0),
          start: { dateTime: stamp(540 + i * 60).slice(0, -1), timeZone: 'UTC' },
          end: { dateTime: stamp(570 + i * 60).slice(0, -1), timeZone: 'UTC' } }],
          '@odata.deltaLink': graphOrigin + cursors[i] };
      } else if (req.method === 'GET' && i >= 0 && generation === 'second' && req.url === cursors[i]) {
        page = { value: [], '@odata.deltaLink': graphOrigin + confirmed[i] };
      }
      res.writeHead(page ? 200 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(page ?? { error: 'Unexpected synthetic calendar request' }));
    });
    await new Promise((resolve, reject) => graph.once('error', reject).listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { graph.close(resolve); graph.closeAllConnections(); }));
    const output = await mkdtemp(join(root, '.verification-outlook-expiry-'));
    t.after(() => rm(output, { recursive: true, force: true }));
    const site = await assets(output);
    await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
      const tenant = randomUUID(), clientId = randomUUID(), mailbox = randomUUID();
      const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      await configureProviderFixture(url, adminKey, {
        KLAXON_PROVIDER_STORAGE_KEY: randomBytes(32).toString('base64url'),
        KLAXON_OUTLOOK_CLIENT_ID: clientId, KLAXON_OUTLOOK_CLIENT_SECRET: randomBytes(32).toString('base64url'),
        KLAXON_OUTLOOK_TENANT_ID: tenant, KLAXON_OUTLOOK_REDIRECT_URI: siteUrl + '/integrations/outlook/callback',
        KLAXON_FIXTURE_OUTLOOK_PUBLIC_JWK: JSON.stringify({ ...publicKey.export({ format: 'jwk' }),
          kid: 'fixture-signing-key', use: 'sig', alg: 'RS256' }),
        KLAXON_FIXTURE_OUTLOOK_GRAPH_PORT: String(graph.address().port),
        KLAXON_FIXTURE_OUTLOOK_FIRST_TOKEN: randomBytes(32).toString('base64url'),
        KLAXON_FIXTURE_OUTLOOK_SECOND_TOKEN: randomBytes(32).toString('base64url'),
      });
      const credentials = { username: 'outlook-' + randomUUID(), password: randomBytes(24).toString('base64url') };
      const admin = new ConvexHttpClient(url, { logger: false });
      admin.setAdminAuth(adminKey);
      await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
      const owner = new ConvexHttpClient(url, { logger: false });
      const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
      owner.setAuth(session.tokens.accessToken);
      const { _id: workspaceId, publicId: workspacePublicId } = await owner.mutation('workspaces:ensurePersonal', {});
      const bearer = 'klx_' + randomBytes(32).toString('hex');
      const agent = await owner.mutation('agentCredentials:issue', { workspaceId, scopes: ['planning:read'],
        label: 'Outlook freshness observer', expiresAt: Date.now() + 600_000, tokenHash: createHash('sha256').update(bearer).digest('hex') });
      const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
        args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
      try {
        const settings = await pageFor(browser, site, url);
        const replies = await installMicrosoftFixture(settings.context(), { url, siteUrl, adminKey, tenant, clientId,
          currentMailbox: () => mailbox, privateKey });
        await settings.goto(entry + '#/settings');
        await signIn(settings, credentials.username, credentials.password);
        const panel = settings.getByRole('region', { name: 'Integrations' });
        const saved = await saveProviderConsent(panel, 'outlook', mailbox, 'Outlook calendar IDs', calendarIds.join('\n'));
        const consent = async row => {
          const popup = await openProviderConsent(settings, row, 'Sign in with Microsoft');
          await popup.approve.click();
          assert.deepEqual(replies.at(-1), { status: 200, fromCallback: true });
          await popup.provider.close();
        };
        await consent(saved);
        // The OAuth fixture issues the first bearer for 20 seconds. Use the completed callback
        // as a conservative upper bound so the subsequent click truly follows local expiry.
        const expiredBy = Date.now() + 20_050;
        const active = panel.getByRole('article').filter({ hasText: 'Granted scopes · Calendars.ReadBasic' });
        await active.getByRole('button', { name: 'Sync details' }).click();
        const refresh = i => active.getByRole('button', { name: 'Refresh calendar ' + calendarIds[i], exact: true }).click();
        const positions = async () => {
          const data = await admin.query('_system/cli/tableData', { table: 'syncCheckpoints', order: 'asc',
            paginationOpts: { numItems: 4, cursor: null } });
          assert.ok(data.isDone);
          assert.ok(data.page.every(row => row.workspaceId === workspaceId));
          return calendarIds.map(id => data.page.find(row => row.stream === 'calendar_events:' + id));
        };
        const waitCursor = (i, path) => t.waitFor(async () =>
          assert.equal((await positions())[i]?.cursor, graphOrigin + path), { timeout: 12_000 });
        for (const [i, cursor] of cursors.entries()) { await refresh(i); await waitCursor(i, cursor); }
        const initial = await positions();
        const localDate = new Date(initial[0].outlookWindow.startAt).toISOString().slice(0, 10);
        assert.deepEqual(initial[1].outlookWindow, initial[0].outlookWindow);
        const calendar = await pageFor(browser, site, url);
        await calendar.goto(entry + '#/calendar');
        await signIn(calendar, credentials.username, credentials.password);
        await calendar.getByLabel('Calendar date', { exact: true }).fill(localDate);
        const warning = calendar.getByText('Outlook availability may be out of date. Check sync details in Settings.', { exact: true });
        const busy = calendar.getByRole('region', { name: 'Day calendar' }).getByText('Busy', { exact: true });
        await busy.nth(1).waitFor();
        const schedule = () => owner.query('calendar:list', { workspaceId, view: 'day', timezone: 'UTC', localDate });
        const before = await schedule();
        assert.equal(before.events.length, 2);
        assert.ok(before.events.every(row => row.availability === 'busy' && row.title === undefined));
        const checkFreshness = async stale => {
          const expected = stale ? true : undefined;
          const current = await schedule();
          assert.equal(current.outlookMayBeStale, expected);
          assert.deepEqual(current.events.map(row => [row.publicId, row.startAt, row.endAt]),
            before.events.map(row => [row.publicId, row.startAt, row.endAt]));
          const response = await fetch(siteUrl + '/mcp', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
            headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json',
              'mcp-protocol-version': '2025-11-25', authorization: 'Bearer ' + bearer },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
              name: 'get_planning_context', arguments: { date: localDate, timezone: 'UTC' },
            } }) });
          assert.equal(response.status, 200);
          const raw = await response.text();
          const message = JSON.parse(response.headers.get('content-type')?.includes('text/event-stream')
            ? raw.split('\n').find(line => line.startsWith('data: ')).slice(6) : raw);
          assert.equal(message.result.structuredContent.workspacePublicId, workspacePublicId);
          assert.equal(message.result.structuredContent.outlookMayBeStale, expected);
          assert.ok(!raw.includes('Private fixture subject'));
          await warning.waitFor({ state: stale ? 'visible' : 'detached' });
          assert.equal(await busy.count(), 2);
        };
        await checkFreshness(false);
        const firstReads = [...reads];
        assert.deepEqual(firstReads.map(r => [r.generation, r.method, new URL(r.url, graphOrigin).pathname]),
          paths.map(path => ['first', 'GET', path]));
        await delay(Math.max(0, expiredBy - Date.now()));
        await refresh(0);
        const signInRequired = panel.getByRole('article').filter({ hasText: 'Sign-in required' });
        await signInRequired.getByRole('button', { name: 'Sign in with Microsoft', exact: true }).waitFor();
        await checkFreshness(true);
        assert.deepEqual(reads, firstReads);
        const savedPositions = rows => rows.map(row => [row._id, row.cursor, row.outlookWindow, row.lastSuccessAt]);
        assert.deepEqual(savedPositions(await positions()), savedPositions(initial));
        await configureProviderFixture(url, adminKey, { KLAXON_FIXTURE_OUTLOOK_REAUTHORIZATION: 'yes' });
        await consent(signInRequired);
        await active.getByText('Active', { exact: true }).waitFor();
        assert.deepEqual(savedPositions(await positions()), savedPositions(initial));
        await checkFreshness(true);
        for (const [i, cursor] of confirmed.entries()) {
          await refresh(i);
          await waitCursor(i, cursor);
          const rows = await positions();
          assert.deepEqual(rows[i].outlookWindow, initial[i].outlookWindow);
          assert.ok(rows[i].lastSuccessAt > initial[i].lastSuccessAt);
          if (i === 0) assert.deepEqual(savedPositions([rows[1]]), savedPositions([initial[1]]));
          await checkFreshness(i === 0);
        }
        assert.deepEqual(reads, [...firstReads, ...cursors.map(url => ({ generation: 'second', method: 'GET', url }))]);
        assert.equal(replies.length, 2);
      } finally {
        await browser.close();
        await owner.mutation('agentCredentials:revoke', { workspaceId, publicId: agent.publicId });
      }
    }, 3642, { outlookAuthorizationFixture: true, outlookRecoveryFixture: true });
  });
test('a verified Microsoft sign-in imports busy-only events and a renewed grant confirms an empty week after Graph rejects the old grant',
  { timeout: 180_000 }, async t => {
    const output = await mkdtemp(join(root, '.verification-outlook-authorization-'));
    t.after(() => rm(output, { recursive: true, force: true }));
    const site = await assets(output);
    await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
      const tenant = randomUUID(), clientId = randomUUID(), mailbox = randomUUID();
      const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      await configureProviderFixture(url, adminKey, {
        KLAXON_PROVIDER_STORAGE_KEY: randomBytes(32).toString('base64url'),
        KLAXON_OUTLOOK_CLIENT_ID: clientId, KLAXON_OUTLOOK_CLIENT_SECRET: randomBytes(32).toString('base64url'),
        KLAXON_OUTLOOK_TENANT_ID: tenant, KLAXON_OUTLOOK_REDIRECT_URI: siteUrl + '/integrations/outlook/callback',
        KLAXON_FIXTURE_OUTLOOK_PUBLIC_JWK: JSON.stringify({ ...publicKey.export({ format: 'jwk' }),
          kid: 'fixture-signing-key', use: 'sig', alg: 'RS256' }),
      });
      const credentials = { username: 'outlook-' + randomUUID(), password: randomBytes(24).toString('base64url') };
      const admin = new ConvexHttpClient(url, { logger: false });
      admin.setAdminAuth(adminKey);
      await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
      const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
      try {
        const page = await pageFor(browser, site, url);
        let signedMailbox = randomUUID();
        const responses = await installMicrosoftFixture(page.context(), { url, siteUrl, adminKey, tenant, clientId,
          currentMailbox: () => signedMailbox, privateKey });
        await page.goto(entry + '#/settings');
        await signIn(page, credentials.username, credentials.password);
        const panel = page.getByRole('region', { name: 'Integrations' });
        const connect = async () => openProviderConsent(page,
          await saveProviderConsent(panel, 'outlook', mailbox, 'Outlook calendar IDs', calendarId), 'Sign in with Microsoft');
        const mismatch = await connect();
        await mismatch.approve.click();
        assert.deepEqual(responses, [{ status: 400, fromCallback: true }], 'a freshly signed ID for a different mailbox must fail');
        await mismatch.provider.close();
        await mismatch.saved.getByText('Sign-in required', { exact: true }).waitFor();
        assert.equal(await panel.getByText('Granted scopes · Calendars.ReadBasic', { exact: true }).count(), 0);
        signedMailbox = mailbox;
        const pending = await openProviderConsent(page, mismatch.saved, 'Sign in with Microsoft');
        await pending.saved.getByRole('button', { name: 'Disconnect', exact: true }).click();
        await panel.getByRole('button', { name: 'Confirm disconnect', exact: true }).click();
        await panel.getByText('Disconnected', { exact: true }).waitFor();
        await pending.approve.click();
        assert.deepEqual(responses[1], { status: 400, fromCallback: true });
        await pending.provider.close();

        const confirmed = await connect();
        await confirmed.approve.click();
        assert.deepEqual(responses[2], { status: 200, fromCallback: true });
        await confirmed.provider.reload();
        assert.deepEqual(responses[3], { status: 400, fromCallback: true });
        await confirmed.provider.close();
        const active = panel.getByRole('article').filter({ hasText: 'Granted scopes · Calendars.ReadBasic' });
        await active.getByText(/Busy time only/).waitFor();
        await active.getByRole('button', { name: 'Sync details' }).click();
        await active.getByRole('button', { name: 'Refresh calendar ' + calendarId, exact: true }).click();
        await active.getByText(/^Saved window in UTC/).waitFor();

        const owner = new ConvexHttpClient(url, { logger: false });
        const session = await owner.mutation('auth:signInWithUsernamePassword', credentials);
        owner.setAuth(session.tokens.accessToken);
        const { _id: workspaceId } = await owner.mutation('workspaces:ensurePersonal', {});
        const { page: rows } = await owner.query('connections:list', { workspaceId, paginationOpts: { numItems: 10, cursor: null } });
        assert.deepEqual(rows.map(row => row.state).sort(), ['active', 'disconnected']);
        const connection = rows.find(row => row.state === 'active');
        assert.equal(connection.metadataPolicy, 'busy_only');
        const calendars = await owner.query('connections:outlookCalendars', { workspaceId, publicId: connection.publicId });
        assert.deepEqual(calendars.map(row => row.calendarId), [calendarId]);
        const startAt = calendars[0].savedWindow.startAt + 9 * 3_600_000;
        const localDate = new Date(startAt).toISOString().slice(0, 10);
        const { events } = await owner.query('calendar:list', { workspaceId, view: 'day', timezone: 'UTC', localDate });
        assert.equal(events.length, 1);
        assert.partialDeepStrictEqual(events[0], { provider: 'outlook', availability: 'busy', startAt, endAt: startAt + 30 * 60_000 });
        assert.equal(events[0].title, undefined);
        const calendar = await pageFor(browser, site, url);
        await calendar.goto(entry + '#/calendar');
        await signIn(calendar, credentials.username, credentials.password);
        await calendar.getByRole('region', { name: 'Day calendar' }).getByText('Busy', { exact: true }).waitFor();
        assert.equal(await calendar.getByText('Synthetic cadence meeting', { exact: true }).count(), 0);

        const refresh = active.getByRole('button', { name: 'Refresh calendar ' + calendarId, exact: true });
        const stale = calendar.getByText('Outlook availability may be out of date. Check sync details in Settings.', { exact: true });
        const empty = calendar.getByText('No blocks or events.', { exact: true });
        const schedule = () => owner.query('calendar:list', { workspaceId, view: 'day', timezone: 'UTC', localDate });
        const checkpoint = async () => {
          const result = await admin.query('_system/cli/tableData', { table: 'syncCheckpoints', order: 'asc',
            paginationOpts: { numItems: 5, cursor: null } });
          assert.ok(result.isDone);
          assert.equal(result.page.length, 1);
          const [row] = result.page;
          assert.equal(row.workspaceId, workspaceId);
          assert.equal(row.stream, 'calendar_events:' + calendarId);
          return row;
        };
        await configureProviderFixture(url, adminKey, { KLAXON_FIXTURE_OUTLOOK_REAUTHORIZATION: 'yes' });
        await refresh.click();
        await empty.waitFor();
        const confirmedEmpty = await checkpoint();
        assert.equal(confirmedEmpty.cursor, 'https://graph.microsoft.com/v1.0/me/calendars/' + calendarId +
          '/calendarView/delta()?%24deltaToken=confirmed-empty-week%2B%2F%3D');
        assert.deepEqual(confirmedEmpty.outlookWindow, calendars[0].savedWindow);
        assert.equal((await schedule()).outlookMayBeStale, undefined);
        assert.equal(await stale.count(), 0);

        await refresh.click();
        const signInRequired = panel.getByRole('article').filter({ hasText: 'Sign-in required' });
        await signInRequired.getByRole('button', { name: 'Sign in with Microsoft', exact: true }).waitFor();
        await stale.waitFor();
        assert.ok(await empty.isVisible());
        const rejected = await checkpoint();
        assert.equal(rejected.cursor, confirmedEmpty.cursor);
        assert.equal(rejected.lastSuccessAt, confirmedEmpty.lastSuccessAt);
        assert.deepEqual(rejected.outlookWindow, confirmedEmpty.outlookWindow);
        assert.equal((await schedule()).outlookMayBeStale, true);

        const reconnect = await openProviderConsent(page, signInRequired, 'Sign in with Microsoft');
        await reconnect.approve.click();
        assert.deepEqual(responses[4], { status: 200, fromCallback: true });
        await reconnect.provider.close();
        await active.getByText('Active', { exact: true }).waitFor();
        const signedInAgain = await owner.query('connections:get', { workspaceId, publicId: connection.publicId });
        assert.equal(signedInAgain.state, 'active');
        assert.deepEqual(signedInAgain.grantedScopes, [permission]);
        assert.equal((await checkpoint()).cursor, confirmedEmpty.cursor);
        assert.equal((await schedule()).outlookMayBeStale, true, 'sign-in alone cannot confirm the saved week');
        assert.ok(await stale.isVisible());
        await refresh.click();
        await stale.waitFor({ state: 'detached' });
        const verified = await checkpoint();
        assert.match(verified.cursor, /\$deltatoken=reauthorized-week$/);
        assert.ok(verified.lastSuccessAt > confirmedEmpty.lastSuccessAt);
        assert.deepEqual(verified.outlookWindow, confirmedEmpty.outlookWindow);
        const fresh = await schedule();
        assert.equal(fresh.outlookMayBeStale, undefined);
        assert.deepEqual(fresh.events, []);
        assert.ok(await empty.isVisible());
      } finally {
        await browser.close();
      }
    }, 3642, { outlookAuthorizationFixture: true, outlookRecoveryFixture: true });
  });
