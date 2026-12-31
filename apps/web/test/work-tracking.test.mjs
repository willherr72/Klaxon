import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorkTracker } from '../src/work-tracking.ts';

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

test('unchanged results skip duplicate writes but renew before the stale threshold', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const reports = [];
  const tracker = createWorkTracker(async () => result, async report => reports.push(report));
  await tracker.update([{ ...first, previousAttempt: 1_000_000,
    last: { state: 'running', sourceUpdatedAt: 1767225600000 } }]);
  t.after(tracker.stop);
  t.mock.timers.tick(120_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reports.length, 0);
  t.mock.timers.tick(120_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reports.length, 1);
});

test('an input request is sent even if the previous check was recent', async t => {
  const reports = [];
  const tracker = createWorkTracker(async () => ({ ...result, state: 'needs_input' }), async report => reports.push(report));
  t.after(tracker.stop);
  await tracker.update([{ ...first, previousAttempt: Date.now(), last: { state: 'running', sourceUpdatedAt: 1767225600000 } }]);
  assert.equal(reports[0].observation.state, 'needs_input');
});
