import type { ConvexClient } from 'convex/browser';
import type { FunctionArgs, FunctionReference, FunctionReturnType } from 'convex/server';

export function watchQuery<Query extends FunctionReference<'query'>>(
  client: ConvexClient, query: Query, args: FunctionArgs<Query>,
  receive: (value: FunctionReturnType<Query>) => void, fail: (error: Error) => void,
  /**
   * For reads that only display data. While the socket is up, a cached result is the live one another listener already
   * receives, and the server sends nothing more for the same query and arguments: skipping it would leave the view
   * loading until the data next changes. Reads whose results confirm a revision for a write keep waiting for the server.
   */
  { showCached = false }: { showCached?: boolean } = {},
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
    if (!showCached || !client.connectionState?.().isWebSocketConnected) cachedAtSubscribe = stop.getCurrentValue();
  } catch {
    // onUpdate delivers cached errors to fail.
  }
  return stop;
}
