import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorkTracker } from '../src/work-tracking.ts';
import { createDispatcher } from '../src/automatic-assignment.ts';

const first = { publicId: 'one', revision: 4, canonicalUrl: 'https://app.t3.codes/threads/local/one', previousAttempt: null };
const second = { ...first, publicId: 'two', canonicalUrl: 'https://app.t3.codes/threads/local/two', previousAttempt: 25 };
const result = { state: 'running', updatedAt: '2026-01-01T00:00:00.000Z', messages: ['private'] };

test('a remote session is skipped, a failed read is reported and one bad session cannot block the others', async t => {
  const reports = [];
  const tracker = createWorkTracker(async url => {
    if (url === first.canonicalUrl) throw 'remote';
    if (url === second.canonicalUrl) throw new Error('Do not upload this');
    return result;
  }, async report => reports.push(report));
  t.after(tracker.stop);
  const rows = [first, second, { ...first, publicId: 'three', canonicalUrl: 'https://app.t3.codes/threads/local/three' }];
  await tracker.update(rows);
  await tracker.update(rows);
  assert.deepEqual(reports, [
    { publicId: 'two', expectedRevision: 4, previousAttempt: 25, observation: null },
    { publicId: 'three', expectedRevision: 4, previousAttempt: null,
      observation: { state: 'running', sourceUpdatedAt: 1767225600000 } },
  ]);
});

test('a late read after handback or sign-out cannot write or start another check', async () => {
  for (const signOut of [false, true]) {
    const gate = Promise.withResolvers();
    const reports = [];
    const tracker = createWorkTracker(() => gate.promise, async report => reports.push(report));
    const pending = tracker.update([first, second]);
    if (signOut) tracker.stop();
    else await tracker.update([]);
    gate.resolve(result);
    await pending;
    tracker.stop();
    assert.deepEqual(reports, []);
  }
});

test('checking continues in the background without overlap and stops on disconnect', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 });
  const reports = [];
  const tracker = createWorkTracker(async () => result, async report => reports.push(report));
  await tracker.update([first]);
  assert.equal(reports.length, 1);
  await tracker.update([{ ...first, previousAttempt: 42 }]);
  assert.equal(reports.length, 1);
  t.mock.timers.tick(120_000);
  await new Promise(resolve => setImmediate(resolve));
  tracker.stop();
  assert.equal(reports[1].previousAttempt, 42);
  t.mock.timers.tick(120_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reports.length, 2);
});

test('a slow first check does not starve the rest of the tracked tasks', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 });
  const reports = [];
  const tracker = createWorkTracker(async () => {
    if (reports.length === 0) t.mock.timers.tick(150_000);
    return result;
  }, async report => reports.push(report.publicId));
  await tracker.update([first, second]);
  tracker.stop();
  assert.deepEqual(reports, ['one', 'two']);
});

test('five constantly changing T3 timestamps and a day of local checks cause no recurring reports', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const reports = [];
  let checks = 0;
  const tracker = createWorkTracker(async () => {
    checks++;
    return { ...result, updatedAt: new Date(1767225600000 + checks).toISOString() };
  }, async report => reports.push(report));
  t.after(tracker.stop);
  await tracker.update(Array.from({ length: 5 }, (_, i) => ({ ...first, publicId: String(i),
    previousAttempt: 1_000_000, last: { state: 'running', sourceUpdatedAt: 1767225600000 } })));
  for (let i = 0; i < 720; i++) {
    t.mock.timers.tick(120_000);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(checks, 3605);
  assert.equal(reports.length, 0);
});

test('completed threads share a local resume check and only the resumed thread restarts polling', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const checks = [], reports = [], scans = [];
  const tracker = createWorkTracker(async url => {
    checks.push(url);
    return { ...result, state: scans.length ? 'running' : 'completed', projectId: 'bench' };
  }, async report => reports.push(report), async (project, sessions) => {
    scans.push({ project, urls: sessions.map(s => s.url) });
    return scans.length === 1 ? [] : [second.canonicalUrl];
  });
  t.after(tracker.stop);
  const rows = [first, second].map(row => ({ ...row, previousAttempt: 1_000_000,
    last: { state: 'completed', sourceUpdatedAt: 1767225600000 } }));
  await tracker.update(rows);
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  await tick(120_000);
  await tick(180_000);
  assert.deepEqual(checks, [first.canonicalUrl, second.canonicalUrl]);
  assert.deepEqual(scans, [{ project: 'bench', urls: [first.canonicalUrl, second.canonicalUrl] }]);
  assert.deepEqual(reports, []);
  await tick(300_000);
  assert.deepEqual(checks, [first.canonicalUrl, second.canonicalUrl, second.canonicalUrl]);
  assert.deepEqual(reports.map(r => [r.publicId, r.observation.state]), [['two', 'running']]);
  await tracker.update([]);
  await tick(300_000);
  assert.equal(scans.length, 2);
});

test('one outage is reported once, and recovery is reported even if the run state did not change', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const reports = [];
  let online = false;
  const tracker = createWorkTracker(async () => {
    if (!online) throw 'unavailable';
    return result;
  }, async report => reports.push(report));
  t.after(tracker.stop);
  await tracker.update([{ ...first, previousAttempt: 1, last: { state: 'running', sourceUpdatedAt: 1767225600000 } }]);
  await tracker.update([{ ...first, previousAttempt: 2, last: null }]);
  for (const available of [false, true]) {
    online = available;
    t.mock.timers.tick(120_000);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(reports.map(r => r.observation?.state ?? null), [null, 'running']);
});

test('an input request is sent even if the previous check was recent', async t => {
  const reports = [];
  const tracker = createWorkTracker(async () => ({ ...result, state: 'needs_input' }), async report => reports.push(report));
  t.after(tracker.stop);
  await tracker.update([{ ...first, previousAttempt: Date.now(), last: { state: 'running', sourceUpdatedAt: 1767225600000 } }]);
  assert.equal(reports[0].observation.state, 'needs_input');
});

test('a large project checks every completed assignment once per interval, in bounded batches', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const scans = [];
  const tracker = createWorkTracker(async () => ({ ...result, state: 'completed', projectId: 'bench' }),
    async () => {}, async (_projectId, sessions) => {
      scans.push(sessions.map(s => s.url));
      if (scans.length === 3) tracker.stop();
      return [];
    });
  t.after(tracker.stop);
  const rows = Array.from({ length: 101 }, (_, i) => ({ ...first, publicId: String(i), canonicalUrl: first.canonicalUrl + i,
    previousAttempt: 1_000_000, last: { state: 'completed', sourceUpdatedAt: 1767225600000 } }));
  await tracker.update(rows);
  t.mock.timers.tick(300_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(scans.map(batch => batch.length), [100, 1]);
  assert.equal(new Set(scans.flat()).size, 101);
});

test('confirmation arriving just after the write still suspends the next individual check', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  let checks = 0;
  const tracker = createWorkTracker(async () => {
    checks++;
    return { ...result, state: 'completed', projectId: 'bench' };
  }, async () => {}, async () => []);
  t.after(tracker.stop);
  await tracker.update([first]);
  await tracker.update([{ ...first, previousAttempt: 1_000_000,
    last: { state: 'completed', sourceUpdatedAt: 1767225600000 } }]);
  t.mock.timers.tick(120_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(checks, 1);
});

test('a short follow-up completed between scans reports one new result without sharing the run ID', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const reports = [], scanned = [];
  let runId = 'local-run-one';
  const tracker = createWorkTracker(async () => ({
    state: 'completed', projectId: 'bench', runId, updatedAt: '2026-01-01T00:05:00Z',
  }), async row => reports.push(row), async (_project, sessions) => {
    scanned.push(sessions);
    return [first.canonicalUrl];
  });
  t.after(tracker.stop);
  await tracker.update([{ ...first, previousAttempt: 1_000_000, last: { state: 'completed', sourceUpdatedAt: 1767225600000 } }]);
  runId = 'local-run-two';
  t.mock.timers.tick(300_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reports, [{ publicId: 'one', expectedRevision: 4, previousAttempt: 1_000_000,
    newRun: true, observation: { state: 'completed', sourceUpdatedAt: 1767225900000 } }]);
  assert.deepEqual(scanned, [[{ url: first.canonicalUrl, runId: 'local-run-one' }]]);
});

test('a local CLI behind the shared snapshot cannot generate repeated stale mutations', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const reports = [];
  const tracker = createWorkTracker(async () => result, async row => reports.push(row));
  t.after(tracker.stop);
  await tracker.update([{ ...first, previousAttempt: 900_000, last: { state: 'waiting', sourceUpdatedAt: 1767225700000 } }]);
  t.mock.timers.tick(120_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reports.length, 0);
});

const route = { url: first.canonicalUrl, target: { binding: 'local-only' }, guidance: 'Use revision D' };
const brief = { key: 'a', publicId: 'task-a', title: 'Pinout', checks: ['Verify pins'], description: 'Test', project: 'Controller' };
const active = { publicId: 'link', taskPublicId: brief.publicId, taskRevision: 1, title: brief.title, url: route.url, confirmed: false };
const worker = {
  inspect: async () => route.target,
  claim: async () => ({ publicId: active.publicId, taskRevision: 1, brief }),
  canSend: async () => true,
  send: async () => 'run',
  confirm: async () => {},
  notice: () => {},
};

test('a second assignment can start only after the first leaves the queue', async t => {
  const events = [];
  const controller = createDispatcher(route, {
    ...worker,
    claim: async key => {
      events.push(key);
      await controller.update({ active });
      return { publicId: active.publicId, taskRevision: 1, brief: { ...brief, key } };
    },
    send: async message => {
      assert.match(message, /Verify pins/);
      assert.match(message, /revision D/);
      events.push('send');
      return 'run';
    },
    confirm: async (id, key) => {
      events.push([id, key]);
      await controller.update({ active: { ...active, confirmed: true } });
    },
  });
  t.after(controller.stop);
  await controller.update({ next: brief });
  await controller.update({ active });
  await controller.update({ next: { ...brief, key: 'b' } });
  assert.deepEqual(events, ['a', 'send', ['link', 'run'], 'b', 'send', ['link', 'run']]);
});

test('a changed checkout, stale preview, pause or handback suppresses the send', async () => {
  for (const reason of ['binding', 'role', 'claim', 'paused', 'handback']) {
    const sends = [];
    const controller = createDispatcher(route, {
      ...worker,
      inspect: async () => reason === 'binding' ? { binding: 'other' } : reason === 'role' ? { ...route.target, captain: true } : route.target,
      claim: async () => {
        if (reason === 'paused') controller.stop();
        if (reason === 'handback') await controller.update({});
        return reason === 'claim' ? null : { publicId: 'link', taskRevision: 1, brief };
      },
      canSend: async () => { sends.push('unexpected check'); return true; },
      send: async message => sends.push(message),
    });
    await controller.update({ next: brief });
    assert.deepEqual(sends, [], reason);
    controller.stop();
  }
});

test('a delayed claim cannot send an obsolete task, even when the active reservation still matches', async t => {
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const calls = [];
  const controller = createDispatcher(route, {
    ...worker,
    claim: () => { entered.resolve(); return gate.promise; },
    canSend: async () => { calls.push('check'); return false; },
    send: async () => { calls.push('sent'); return 'run'; },
    confirm: async () => calls.push('confirmed'),
  });
  t.after(controller.stop);
  const pending = controller.update({ next: brief });
  await entered.promise;
  await controller.update({ active: { ...active, taskRevision: 2, title: 'Updated pinout' } });
  gate.resolve({ publicId: active.publicId, taskRevision: 1, brief });
  await pending;
  assert.deepEqual(calls, [], 'the known revision mismatch needs no server check');
});

test('a delayed final check cannot override a pause, handback, edit or receipt', async () => {
  for (const change of ['pause', 'handback', 'edit', 'receipt', 'replaced']) {
    const events = [];
    const controller = createDispatcher(route, {
      ...worker,
      canSend: async (publicId, key) => {
        events.push([publicId, key]);
        if (change === 'pause') controller.stop();
        if (change === 'handback') await controller.update({});
        if (change === 'edit') await controller.update({ active: { ...active, taskRevision: 2 } });
        if (change === 'receipt') await controller.update({ active: { ...active, confirmed: true } });
        if (change === 'replaced') await controller.update({ active: { ...active, publicId: 'other' } });
        return true;
      },
      send: async () => { events.push('sent'); return 'run'; },
      confirm: async () => events.push('confirmed'),
    });
    await controller.update({ next: brief });
    controller.stop();
    assert.deepEqual(events, [[active.publicId, brief.key]], change);
  }
});

test('even without a subscription update a refused or unavailable check holds the assignment without retrying', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const offline of [false, true]) {
    const events = [], notices = [];
    const controller = createDispatcher(route, {
      ...worker,
      canSend: async () => {
        events.push('check');
        if (offline) throw new Error('Private connection details');
        return false;
      },
      send: async () => { events.push('sent'); return 'run'; },
      confirm: async () => events.push('confirmed'),
      notice: message => notices.push(message),
    });
    await controller.update({ next: brief });
    await controller.update({ active });
    t.mock.timers.tick(600_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, ['check']);
    assert.match(notices.at(-1), /Stop tracking/);
    assert.doesNotMatch(notices.join(' '), /Private/);
    controller.stop();
  }
});

test('pausing after the local send begins still records its receipt', async () => {
  const receipts = [];
  const controller = createDispatcher(route, {
    ...worker,
    send: async () => { controller.stop(); return 'run'; },
    confirm: async (publicId, runKey) => receipts.push([publicId, runKey]),
  });
  await controller.update({ next: brief });
  assert.deepEqual(receipts, [[active.publicId, 'run']]);
});

test('only local readiness retries on a timer, an uncertain send cannot trigger a second attempt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  let attempts = 0, sends = 0;
  const notices = [];
  const controller = createDispatcher(route, {
    ...worker,
    notice: message => notices.push(message),
    inspect: async () => {
      if (!attempts++) throw new Error('busy');
      return route.target;
    },
    send: async () => { sends++; throw new Error('Private CLI error'); },
  });
  t.after(controller.stop);
  await controller.update({ next: brief });
  assert.equal(sends, 0);
  t.mock.timers.tick(120_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sends, 1);
  assert.match(notices.at(-1), /Delivery uncertain/);
  assert.doesNotMatch(notices.join(' '), /Private/);
  await controller.update({ active });
  t.mock.timers.tick(600_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sends, 1);
});

test('automatic work reports carry only the assigned run digest and the public status', async t => {
  const reports = [];
  const runKey = 'b'.repeat(64);
  const tracker = createWorkTracker(async (url, expected) => {
    assert.equal(url, first.canonicalUrl);
    assert.equal(expected, runKey);
    return { ...result, state: 'completed', runId: 'private', projectId: 'local' };
  }, async report => reports.push(report));
  t.after(tracker.stop);
  await tracker.update([{ ...first, runKey }]);
  assert.deepEqual(reports, [{ publicId: first.publicId, expectedRevision: first.revision, previousAttempt: null,
    runKey, observation: { state: 'completed', sourceUpdatedAt: 1767225600000 } }]);
});

test('only an opted-in assignment publishes the bounded question and subsequent changes wake the phone', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 });
  let question = { id: 'b'.repeat(64), text: 'Which board?', choices: ['A', 'B'] };
  const reports = [];
  const tracker = createWorkTracker(async () => ({ ...result, state: 'needs_input',
    question: { ...question, requestId: 'private', messages: ['private'] } }), async report => reports.push(report));
  t.after(tracker.stop);
  const row = { ...second, runKey: 'a'.repeat(64), captainQuestions: true };
  await tracker.update([first, row]);
  assert.equal(reports[0].observation.question, undefined);
  assert.deepEqual(reports[1].observation.question, question);
  assert.doesNotMatch(JSON.stringify(reports), /private/);
  await tracker.update([{ ...row, last: reports[1].observation, previousAttempt: 42 }]);
  t.mock.timers.tick(120_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reports.length, 2, 'unchanged questions never require another cloud write');
  question = { ...question, id: 'c'.repeat(64) };
  t.mock.timers.tick(120_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reports[2].observation.question, question);
});

test('a queued answer wakes the desktop even during a local check and an in-flight handback cancels it', async t => {
  const question = { id: 'first', text: 'Which revision?', choices: ['A', 'B'] };
  const row = { ...first, captainQuestions: true, runKey: 'a'.repeat(64),
    last: { state: 'needs_input', question, sourceUpdatedAt: 1 } };
  const read = Promise.withResolvers(), started = Promise.withResolvers(), claim = Promise.withResolvers();
  let sent = 0;
  const tracker = createWorkTracker(() => read.promise, async () => assert.fail('unchanged'), undefined,
    async (_row, q, current) => {
      assert.equal(q.id, question.id);
      started.resolve();
      await claim.promise;
      if (current()) sent++;
    });
  t.after(tracker.stop);
  const running = tracker.update([row]);
  await tracker.update([{ ...row, reply: { state: 'queued', choice: 'B' } }]);
  read.resolve({ ...result, state: 'needs_input', question });
  await started.promise;
  await tracker.update([]);
  claim.resolve();
  await running;
  assert.equal(sent, 0);
});
