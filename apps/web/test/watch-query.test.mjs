import assert from 'node:assert/strict';
import { test } from 'node:test';
import { watchQuery } from '../src/watch-query.ts';

/** A ConvexClient stand-in that replays its cached result after subscribing, as the SDK does. */
function client({ connected, cached }) {
  return {
    connectionState: () => ({ isWebSocketConnected: connected, connectionCount: 1 }),
    onUpdate(_query, _args, receive) {
      if (cached !== undefined) queueMicrotask(() => receive(cached));
      const stop = () => {};
      stop.getCurrentValue = () => cached;
      return stop;
    },
  };
}

async function received(options, showCached) {
  const values = [];
  watchQuery(client(options), 'pullRequests:list', {}, value => values.push(value), assert.fail, { showCached });
  await Promise.resolve();
  return values;
}

test('a display read shows a result another view already holds while connected', async () => {
  const shared = { page: [{ publicId: 'pr-1' }] };
  assert.deepEqual(await received({ connected: true, cached: shared }, true), [shared]);
});

test('a display read waits for the server when the cache outlived a dropped connection', async () => {
  assert.deepEqual(await received({ connected: false, cached: { page: [] } }, true), []);
});

test('a read that confirms revisions always waits for the server', async () => {
  assert.deepEqual(await received({ connected: true, cached: { page: [] } }, false), []);
});
