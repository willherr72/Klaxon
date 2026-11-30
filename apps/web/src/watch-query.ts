import type { ConvexClient } from 'convex/browser';
import type { FunctionArgs, FunctionReference, FunctionReturnType } from 'convex/server';

export function watchQuery<Query extends FunctionReference<'query'>>(
  client: ConvexClient, query: Query, args: FunctionArgs<Query>,
  receive: (value: FunctionReturnType<Query>) => void, fail: (error: Error) => void,
) {
  let cachedAtSubscribe: FunctionReturnType<Query> | undefined;
  const stop = client.onUpdate(query, args, value => {
    // A new listener may replay an SDK-cached object, even before the reopened
    // socket receives a reply. Equal server responses decode to new objects.
    // A null task clears the editor and has no object identity or revision.
    if (value === undefined || (value !== null && typeof value === 'object' && value === cachedAtSubscribe)) return;
    cachedAtSubscribe = undefined;
    receive(value);
  }, fail);
  try {
    cachedAtSubscribe = stop.getCurrentValue();
  } catch {
    // onUpdate delivers cached errors to fail.
  }
  return stop;
}
