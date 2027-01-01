import type { ConvexClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import { watchQuery } from './watch-query';
import type { Work } from './work-tracking';

export type Assignment = { publicId: string; revision: number };
const status = makeFunctionReference<'query', Assignment & { workspaceId: string }, Work | null>('links:work');

// Desktop and Dot use the same query and arguments so the Convex client can
// share a subscription. Keep it across changes to task titles and ranking.
export function watchWork<T extends Assignment>(client: ConvexClient, workspaceId: string,
  receive: (links: T[], snapshots: Map<string, Work | null>) => void) {
  const watches = new Map<string, { revision: number; stop: () => void }>();
  const snapshots = new Map<string, Work | null>();
  let links: T[] = [];
  function update(next: T[]) {
    links = next;
    const revisions = new Map(links.map(link => [link.publicId, link.revision]));
    for (const [id, watch] of watches) {
      if (revisions.get(id) === watch.revision) continue;
      watches.delete(id);
      snapshots.delete(id);
      watch.stop();
    }
    for (const { publicId, revision } of links) {
      if (watches.has(publicId)) continue;
      const watch = { revision, stop: () => {} };
      watches.set(publicId, watch);
      const accept = (value: Work | null) => {
        if (watches.get(publicId) !== watch) return;
        snapshots.set(publicId, value);
        receive(links, snapshots);
      };
      watch.stop = watchQuery(client, status, { workspaceId, publicId, revision },
        accept, () => accept(null), { showCached: true });
    }
    receive(links, snapshots);
  }
  return { update, stop: () => update([]) };
}
