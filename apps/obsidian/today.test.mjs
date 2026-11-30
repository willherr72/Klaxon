import assert from 'node:assert/strict';
import test from 'node:test';
import { TodaySession, browserRequest, connection, dayWindow, projectView } from './today.ts';

const grant = connection('https://example.invalid', 'workspace', 'klaxon-reader');
const marker = 'klx_' + 'a'.repeat(64);
const now = () => new Date(2026, 11, 31, 23, 45);
const page = (title, nextCursor = null) => ({ status: 200, json: {
  items: [{ publicId: title, title, status: 'ready' }], nextCursor,
} });

test('accepts only a bare HTTPS origin and a complete explicit selection', () => {
  for (const origin of ['http://a.test', 'https://a.test/path', 'https://a.test/?target=b', 'https://user@a.test', 'https://a.test/#f']) {
    assert.throws(() => connection(origin, 'workspace', 'secret'));
  }
  assert.throws(() => connection(grant.origin, '', 'secret'));
  assert.throws(() => connection(grant.origin, 'workspace', ''));
  assert.deepEqual(dayWindow(now()), { kind: 'planned', from: '2026-12-31', until: '2027-01-01' });
});

test('browser transport blocks redirects and omits ambient credentials, referrer and cache', async t => {
  const url = grant.origin + '/api/v1/tasks/list';
  t.mock.method(globalThis, 'fetch', async (actual, options) => {
    assert.equal(actual, url);
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.mode, 'cors');
    return new Response(null, { status: 401 });
  });
  assert.equal((await browserRequest({ url, method: 'POST', headers: {}, body: '{}' })).status, 401);
});

test('pages the same workspace and date, sharing one request across refreshes', async () => {
  const calls = [];
  const session = new TodaySession(key => key === grant.secretName ? marker : null, async request => {
    calls.push(request);
    return calls.length === 1 ? page('First', 'next') : page('Second');
  }, now);
  session.connect(grant);
  await Promise.all([session.refresh(), session.refresh()]);
  assert.equal(calls.length, 2);
  for (const request of calls) {
    assert.equal(request.url, 'https://example.invalid/api/v1/tasks/list');
    assert.equal(request.method, 'POST');
    assert.ok(request.headers.Authorization === 'Bearer ' + marker);
    assert.deepEqual(JSON.parse(request.body).filter, dayWindow(now()));
    assert.equal(JSON.parse(request.body).workspacePublicId, 'workspace');
  }
  assert.equal(JSON.parse(calls[1].body).cursor, 'next');
  assert.deepEqual(session.snapshot.rows.map(row => row.label), ['First', 'Second']);
  assert.equal(session.snapshot.refreshedAt, now().getTime());
});

test('a read limit pauses all task views until one minute after the response', async () => {
  let time = now().getTime();
  let calls = 0;
  const session = new TodaySession(() => marker, async () => {
    calls++;
    if (calls === 2) {
      time += 2_000;
      return { status: 429 };
    }
    return page('Task ' + calls);
  }, () => new Date(time));
  session.connect(grant);
  await session.refresh();
  const confirmed = session.snapshot;
  await session.refresh();
  time += 59_999;
  await Promise.all([session.refresh(), session.refresh(projectView('a')), session.refresh('upcoming')]);
  assert.equal(calls, 2);
  assert.deepEqual(session.snapshot, { ...confirmed, state: 'limited' });
  assert.equal(session.snapshotFor(projectView('a')).state, 'limited');
  assert.equal(session.snapshotFor('upcoming').refreshedAt, undefined);
  time++;
  await session.refresh();
  assert.equal(calls, 3);
  assert.equal(session.snapshot.refreshedAt, time);
  assert.equal(session.snapshot.state, 'ready');
});

test('a changed credential clears cached rows during read cooldown and a new connection can read', async () => {
  let value = marker;
  let calls = 0;
  const session = new TodaySession(() => value, async () => ++calls === 2 ? { status: 429 } : page('Current task'), now);
  session.connect(grant);
  await session.refresh();
  await session.refresh();
  value = 'klx_' + 'b'.repeat(64);
  await session.refresh(projectView('a'));
  assert.equal(calls, 2);
  assert.equal(session.connected, false);
  assert.deepEqual(session.snapshot.rows, []);
  session.connect(grant);
  await session.refresh();
  assert.equal(session.snapshot.state, 'ready');
  assert.equal(calls, 3);
});

test('offline preserves the last complete day, loss of access clears it', async () => {
  let response = page('Existing');
  const session = new TodaySession(() => marker, async () => {
    if (!response) throw Error('private upstream failure');
    return response;
  }, now);
  session.connect(grant);
  await session.refresh();
  response = null;
  await session.refresh();
  assert.equal(session.snapshot.state, 'offline');
  assert.deepEqual(session.snapshot.rows.map(row => row.label), ['Existing']);
  response = { status: 401 };
  await session.refresh();
  assert.equal(session.snapshot.state, 'denied');
  assert.deepEqual(session.snapshot.rows.map(row => row.label), []);
  assert.equal(session.connected, false);
});

test('disconnect during pagination prevents further calls and late display', async () => {
  let finish;
  let count = 0;
  const { promise: started, resolve: start } = Promise.withResolvers();
  const session = new TodaySession(() => marker, () => {
    count++;
    start();
    return new Promise(resolve => { finish = resolve; });
  }, now);
  session.connect(grant);
  const pending = session.refresh();
  await started;
  session.disconnect();
  finish(page('Late', 'next'));
  await pending;
  assert.equal(count, 1);
  assert.deepEqual(session.snapshot.rows.map(row => row.label), []);
  assert.equal(session.snapshot.state, 'disconnected');
});

test('requires fresh consent for a changed Keychain value, including during pagination', async () => {
  let value = marker;
  let sent = 0;
  const session = new TodaySession(() => value, async () => {
    sent++;
    value = 'klx_' + 'b'.repeat(64);
    return page('Transient', 'next');
  }, now);
  session.connect(grant);
  await session.refresh();
  assert.equal(sent, 1);
  assert.equal(session.connected, false);
  assert.deepEqual(session.snapshot.rows.map(row => row.label), []);
});

test('stops after four pages and labels the results partial', async () => {
  let count = 0;
  const session = new TodaySession(() => marker, async () => {
    count++;
    assert.ok(count <= 4);
    return page('Task ' + count, 'cursor' + count);
  }, now);
  session.connect(grant);
  await session.refresh();
  assert.equal(count, 4);
  assert.equal(session.snapshot.partial, true);
  assert.equal(session.snapshot.rows.length, 4);
});

test('rejects oversized pages and UTF-8 cursors without requesting another page', async () => {
  for (const body of [{ items: Array(51).fill({ title: 'A' }), nextCursor: null },
    { items: [], nextCursor: '雪'.repeat(1400) }]) {
    let count = 0;
    const session = new TodaySession(() => marker, async () => {
      count++;
      return { status: 200, json: body };
    }, now);
    session.connect(grant);
    await session.refresh();
    assert.equal(count, 1);
    assert.equal(session.snapshot.state, 'error');
    assert.deepEqual(session.snapshot.rows.map(row => row.label), []);
  }
});

test('a new local day drops yesterday’s snapshot even when the refresh fails', async () => {
  let date = now();
  let reachable = true;
  const session = new TodaySession(() => marker, async () => {
    if (!reachable) throw Error('Offline');
    return page('Yesterday');
  }, () => date);
  session.connect(grant);
  await session.refresh();
  date = new Date(2027, 0, 1, 0, 1);
  reachable = false;
  await session.refresh();
  assert.equal(session.snapshot.state, 'offline');
  assert.deepEqual(session.snapshot.rows.map(row => row.label), []);
  assert.equal(session.snapshot.refreshedAt, undefined);
});

test('a missing key never sends a request; an invalid page never replaces a good snapshot', async () => {
  let secret = marker;
  let valid = true;
  let requests = 0;
  const session = new TodaySession(() => secret, async () => {
    requests++;
    return valid ? page('Good') : page('Unfinished', 'loop');
  }, now);
  session.connect(grant);
  await session.refresh();
  valid = false;
  await session.refresh();
  assert.equal(session.snapshot.state, 'error');
  assert.deepEqual(session.snapshot.rows.map(row => row.label), ['Good']);
  secret = null;
  await session.refresh();
  assert.equal(requests, 3);
  assert.equal(session.snapshot.state, 'denied');
  assert.deepEqual(session.snapshot.rows.map(row => row.label), []);
});

test('losing access to Keychain clears cached task titles', async () => {
  let available = true;
  const session = new TodaySession(() => {
    if (!available) throw Error('Keychain unavailable');
    return marker;
  }, async () => page('Private task'), now);
  session.connect(grant);
  await session.refresh();
  available = false;
  await session.refresh();
  assert.deepEqual(session.snapshot, { state: 'denied', rows: [] });
});

test('Upcoming spans tomorrow through seven local days and shares only identical filters', async () => {
  const calls = [];
  const session = new TodaySession(() => marker, async request => {
    const { filter } = JSON.parse(request.body);
    calls.push(filter);
    return page(filter.projectPublicId ?? filter.from);
  }, now);
  session.connect(grant);
  const first = projectView('P1'), second = projectView('P2');
  await Promise.all(['today', 'upcoming', 'upcoming', first, first, second].map(view => session.refresh(view)));
  assert.equal(calls.length, 4);
  assert.ok(calls.some(filter => filter.kind === 'planned' && filter.from === '2027-01-01' && filter.until === '2027-01-08'));
  assert.deepEqual(session.snapshot.rows.map(row => row.label), ['2026-12-31']);
  assert.deepEqual(session.snapshotFor('upcoming').rows.map(row => row.label), ['2027-01-01']);
  assert.deepEqual(session.snapshotFor(first).rows.map(row => row.label), ['P1']);
  assert.deepEqual(session.snapshotFor(second).rows.map(row => row.label), ['P2']);
  assert.throws(() => projectView('not a public ID'));
  assert.throws(() => projectView(''));
  assert.throws(() => projectView('x'.repeat(129)));
});

test('revocation clears every view, aborts an outstanding project page and discards its late response', async () => {
  let deny = false;
  const project = projectView('P1');
  const late = Promise.withResolvers(), started = Promise.withResolvers();
  const session = new TodaySession(() => marker, async request => {
    const { filter } = JSON.parse(request.body);
    if (deny && filter.kind === 'project') {
      started.resolve(request.signal);
      return late.promise;
    }
    return deny ? { status: 401 } : page('Visible');
  }, now);
  session.connect(grant);
  await Promise.all(['today', 'upcoming', project].map(view => session.refresh(view)));
  deny = true;
  const pending = session.refresh(project);
  const signal = await started.promise;
  await session.refresh('upcoming');
  assert.equal(signal.aborted, true);
  late.resolve(page('Late'));
  await pending;
  for (const view of ['today', 'upcoming', project]) {
    assert.deepEqual(session.snapshotFor(view), { state: 'denied', rows: [] });
  }
});

test('a missing project clears its own stale data and leaves the workspace and other views available', async () => {
  let exists = true;
  const session = new TodaySession(() => marker, async () => exists ? page('Existing') :
    { status: 404, json: { error: { code: 'NOT_FOUND' } } }, now);
  session.connect(grant);
  const project = projectView('P1');
  await session.refresh();
  await session.refresh(project);
  exists = false;
  await session.refresh(project);
  assert.equal(session.connected, true);
  assert.deepEqual(session.snapshot.rows.map(row => row.label), ['Existing']);
  assert.deepEqual(session.snapshotFor(project), { state: 'missing', rows: [] });
});

test('Upcoming shows planned dates and deduplicates repeated task IDs across pages while preserving same-title tasks', async () => {
  const base = { publicId: 'first', title: 'Review', plannedDate: '2027-01-03' };
  const session = new TodaySession(() => marker, async request => JSON.parse(request.body).cursor
    ? { status: 200, json: { items: [base, { ...base, publicId: 'second' }], nextCursor: null } }
    : { status: 200, json: { items: [base], nextCursor: 'page2' } }, now);
  session.connect(grant);
  await session.refresh('upcoming');
  assert.deepEqual(session.snapshotFor('upcoming').rows.map(row => row.label), ['2027-01-03 · Review', '2027-01-03 · Review']);
});

test('only the final unmount releases a shared project read and ignores late data', async () => {
  const project = projectView('P1');
  const late = Promise.withResolvers(), started = Promise.withResolvers();
  const session = new TodaySession(() => marker, async request => {
    started.resolve(request.signal);
    return late.promise;
  }, now);
  session.connect(grant);
  const first = session.subscribe(() => {}, project);
  const last = session.subscribe(() => {}, project);
  const read = session.refresh(project);
  const signal = await started.promise;
  first();
  assert.equal(signal.aborted, false);
  last();
  assert.equal(signal.aborted, true);
  late.resolve(page('Late'));
  await read;
  assert.deepEqual(session.snapshotFor(project), { state: 'idle', rows: [] });
  assert.deepEqual(session.mountedViews, []);
});
