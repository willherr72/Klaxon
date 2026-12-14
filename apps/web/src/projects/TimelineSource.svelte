<script lang="ts">
  import { onMount } from 'svelte';
  import { makeFunctionReference } from 'convex/server';
  import type { ConvexClient } from 'convex/browser';
  import { watchPages, type Page } from '../watch-pages';
  import type { SourceDate } from './timeline';

  // Linear sync creates integration tasks. Read the same permission-filtered mirror as task details.
  type Link = { provider: string; relationship: string; label?: string;
    linearIssue?: { deadlineDate?: string; connectionState: string; status?: string; refreshedAt?: number } };
  const links = makeFunctionReference<'query', { workspaceId: string; taskId: string;
    paginationOpts: { cursor: string | null; numItems: number; id: number } }, Page<Link>>('links:list');
  let { client, workspaceId, taskId, receive, fail }: {
    client: ConvexClient; workspaceId: string; taskId: string;
    receive: (dates: SourceDate[] | undefined) => void; fail: (error: unknown) => void;
  } = $props();

  onMount(() => {
    const pages = watchPages<Link>(25, (paginationOpts, update, error) =>
      client.onUpdate(links, { workspaceId, taskId, paginationOpts }, update, error),
    (rows, cursor, loading) => {
      if (loading) return;
      if (cursor) { pages.loadMore(); return; }
      receive(rows.flatMap(({ provider, relationship, label, linearIssue: issue }) =>
        provider === 'linear' && relationship === 'managed_mirror' && issue?.deadlineDate
          ? [{ date: issue.deadlineDate, issue: label, stale: issue.connectionState !== 'active' || !issue.refreshedAt ||
            issue.status === 'Deleted' || issue.status === 'Unassigned' }] : []));
    }, error => { receive(undefined); fail(error); });
    return () => { pages.stop(); receive(undefined); };
  });
</script>
