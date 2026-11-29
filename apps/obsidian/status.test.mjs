import assert from 'node:assert/strict';
import test from 'node:test';
import { TodaySession, connection } from './today.ts';

const marker = 'klx_' + 'c'.repeat(64);
const bind = (writes = false) => connection('https://example.invalid', 'workspace', 'reader', writes);
const record = (status = 'ready', revision = 4) => ({ publicId: 'task-1', title: 'Review', status, revision });
const receipt = input => ({ status: 200, json: { publicId: input.publicId, workspacePublicId: input.workspacePublicId,
  revision: input.expectedRevision + 1, activityEventPublicId: 'event' } });
function fixture() {
  const data = { row: record(), reads: 0, writes: [], secret: marker, at: new Date(), listStatus: 200,
    send: (input, operation) => {
      data.row = record(operation === 'complete' ? 'done' : 'ready', input.expectedRevision + 1);
      return receipt(input);
    } };
  const session = new TodaySession(() => data.secret, async req => {
    const input = JSON.parse(req.body);
    const path = new URL(req.url).pathname;
    if (path === '/api/v1/tasks/list') {
      data.reads++;
      return { status: data.listStatus, json: { items: [data.row], nextCursor: null } };
    }
    assert.ok(['/api/v1/tasks/complete', '/api/v1/tasks/reopen'].includes(path));
    data.writes.push({ path, body: req.body, signal: req.signal });
    return data.send(input, path.split('/').at(-1));
  }, () => data.at);
  return { data, session, row: () => session.snapshot.rows[0] };
}

test('a status change invalidates a hidden pane and reads it again only after it is visible', async () => {
  const { data, session, row } = fixture();
  let projectVisible = true;
  const project = 'project:work';
  session.subscribe(() => {}, 'today');
  session.subscribe(() => {}, project, () => projectVisible);
  session.connect(bind(true));
  await Promise.all([session.refresh(), session.refresh(project)]);
  assert.equal(data.reads, 2);
  projectVisible = false;
  await session.changeStatus('today', row());
  assert.equal(data.reads, 3);
  assert.equal(row().status, 'done');
  assert.deepEqual(session.snapshotFor(project).rows, []);
  projectVisible = true;
  assert.ok(session.visibleViews.includes(project));
  await session.refresh(project);
  assert.equal(session.snapshotFor(project).rows[0].status, 'done');
});

test('hiding the originating pane before the write receipt defers its follow-up read', async () => {
  const { data, session, row } = fixture();
  let visible = true;
  session.subscribe(() => {}, 'today', () => visible);
  session.connect(bind(true));
  await session.refresh();
  const started = Promise.withResolvers(), response = Promise.withResolvers();
  data.send = input => { started.resolve(input); return response.promise; };
  const pending = session.changeStatus('today', row());
  const input = await started.promise;
  visible = false;
  response.resolve(receipt(input));
  await pending;
  assert.equal(session.writeFeedback.kind, 'success');
  assert.equal(data.reads, 1);
  assert.deepEqual(session.snapshot.rows, []);
});

test('writes require opt-in, known mutable status, a fresh current row and a supported revision', async () => {
  const { data, session, row } = fixture();
  session.connect(bind());
  await session.refresh();
  await session.changeStatus('today', row());
  session.connect(bind(true));
  for (const bad of [record('archived'), { ...record(), archivedAt: 0 }, record('unknown'), record('ready', 0),
    { ...record(), publicId: '' }]) {
    data.row = bad;
    await session.refresh();
    await session.changeStatus('today', row());
  }
  data.row = record();
  await session.refresh();
  const retired = row();
  await session.refresh();
  await session.changeStatus('today', retired);
  data.at = new Date(data.at.getTime() + 6 * 60_000);
  await session.changeStatus('today', row());
  await session.refresh();
  data.listStatus = 503;
  await session.refresh();
  await session.changeStatus('today', row());
  assert.equal(data.writes.length, 0);
});

test('Complete and Reopen each use the observed revision and a distinct UUID before re-reading', async () => {
  const { data, session, row } = fixture();
  session.connect(bind(true));
  await session.refresh();
  await Promise.all([session.changeStatus('today', row()), session.changeStatus('today', row())]);
  assert.equal(row().status, 'done');
  await session.changeStatus('today', row());
  assert.equal(row().status, 'ready');
  const [complete, reopen] = data.writes;
  assert.equal(data.writes.length, 2);
  const args = JSON.parse(complete.body);
  assert.match(args.operationId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(args, { publicId: 'task-1', workspacePublicId: 'workspace', expectedRevision: 4,
    reason: 'Marked complete in Obsidian', operationId: args.operationId });
  assert.equal(complete.path, '/api/v1/tasks/complete');
  assert.equal(reopen.path, '/api/v1/tasks/reopen');
  assert.equal(JSON.parse(reopen.body).expectedRevision, 5);
  assert.notEqual(JSON.parse(reopen.body).operationId, args.operationId);
});

test('an ambiguous write blocks new actions and only an explicit retry sends the exact original bytes', async () => {
  const { data, session, row } = fixture();
  session.connect(bind(true));
  await session.refresh();
  data.send = () => { throw Error('connection lost'); };
  await session.changeStatus('today', row());
  await session.refresh();
  await session.changeStatus('today', row());
  assert.equal(data.writes.length, 1);
  assert.equal(session.writeFeedback.kind, 'ambiguous');
  data.send = receipt;
  await session.retryStatus();
  assert.equal(data.writes.length, 2);
  assert.equal(data.writes[0].body, data.writes[1].body);
  assert.equal(data.writes[0].path, data.writes[1].path);
  assert.equal(session.writeFeedback.kind, 'success');
});

test('a revision conflict refreshes rows and requires a new explicit click', async () => {
  const { data, session, row } = fixture();
  session.connect(bind(true));
  await session.refresh();
  data.send = () => {
    data.row = record('ready', 6);
    return { status: 409, json: { error: { code: 'REVISION_CONFLICT', currentRevision: 6 } } };
  };
  const old = row();
  await session.changeStatus('today', old);
  assert.equal(session.writeFeedback.kind, 'conflict');
  assert.equal(row().revision, 6);
  await session.changeStatus('today', old);
  await session.retryStatus();
  assert.equal(data.writes.length, 1);
  await session.changeStatus('today', row());
  assert.equal(JSON.parse(data.writes[1].body).expectedRevision, 6);
  assert.notEqual(JSON.parse(data.writes[1].body).operationId, JSON.parse(data.writes[0].body).operationId);
});

test('disconnect cancels a pending operation and its late reply cannot affect the next workspace session', async () => {
  const { data, session, row } = fixture();
  const started = Promise.withResolvers(), late = Promise.withResolvers();
  session.connect(bind(true));
  await session.refresh();
  data.send = () => { started.resolve(); return late.promise; };
  const wait = session.changeStatus('today', row());
  await started.promise;
  session.disconnect();
  assert.equal(data.writes[0].signal.aborted, true);
  session.connect(bind());
  await session.refresh();
  late.resolve({ status: 401 });
  await wait;
  assert.equal(session.connected, true);
  assert.equal(session.writeFeedback, undefined);
  await session.retryStatus();
  assert.equal(data.writes.length, 1);
});

test('write scope and policy denials preserve read access', async () => {
  for (const code of ['FORBIDDEN', 'AUTONOMY_OUT_OF_SCOPE']) {
    const { data, session, row } = fixture();
    session.connect(bind(true));
    await session.refresh();
    data.send = () => ({ status: 403, json: { error: { code } } });
    await session.changeStatus('today', row());
    assert.equal(session.writeFeedback.kind, 'rejected');
    assert.equal(session.connected, true);
    assert.equal(row().label, 'Review');
    assert.equal(session.statusAction('today', row()), code === 'FORBIDDEN' ? undefined : 'complete');
  }
});

test('a malformed receipt stays ambiguous across reads and connection attempts until explicit disconnect', async () => {
  const { data, session, row } = fixture();
  session.connect(bind(true));
  await session.refresh();
  data.send = input => ({ status: 200, json: { ...receipt(input).json, workspacePublicId: 'wrong' } });
  await session.changeStatus('today', row());
  assert.equal(session.writeFeedback.kind, 'ambiguous');
  assert.equal(session.connect(bind(false)), false);
  await session.refresh();
  await session.retryStatus();
  assert.equal(data.writes.length, 2);
  assert.equal(data.writes[0].body, data.writes[1].body);
  session.disconnect();
  assert.equal(session.writeFeedback, undefined);
  await session.retryStatus();
  assert.equal(data.writes.length, 2);
});

test('replacement on an explicit retry clears every view without sending the replacement', async () => {
  const { data, session, row } = fixture();
  session.connect(bind(true));
  await Promise.all([session.refresh(), session.refresh('upcoming')]);
  data.send = () => ({ status: 503 });
  await session.changeStatus('today', row());
  data.secret = 'klx_' + 'd'.repeat(64);
  await session.retryStatus();
  assert.equal(data.writes.length, 1);
  assert.equal(session.connected, false);
  assert.equal(session.snapshotFor('upcoming').state, 'denied');
  assert.deepEqual(session.snapshot.rows, []);
  assert.equal(session.writeFeedback, undefined);
});

test('a newer revision observed in another mounted view retires an older action', async () => {
  const { data, session, row } = fixture();
  session.connect(bind(true));
  session.subscribe(() => {}, 'today');
  session.subscribe(() => {}, 'upcoming');
  await session.refresh();
  const retired = row();
  data.row = record('done', 5);
  await session.refresh('upcoming');
  assert.equal(session.statusAction('today', retired), undefined);
  await session.changeStatus('today', retired);
  assert.equal(data.writes.length, 0);
});
