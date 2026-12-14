<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { errorCode } from '../contracts';
  import { watchQuery } from '../watch-query';
  import Icon from '../ui/Icon.svelte';

  /** A connected Google or Outlook calendar's last read, with Refresh now. The calendar's address never reaches the app. */
  type Feed = { publicId: string; state: string; label?: string; source?: 'google' | 'outlook'; lastSuccessAt: number | null; lastErrorAt: number | null;
    lastError: string | null; nextAt: number | null; eventCount: number | null; truncated: boolean };
  const status = makeFunctionReference<'query', { workspaceId: string }, Feed[]>('calendarFeed:status');
  const refreshNow = makeFunctionReference<'mutation', { workspaceId: string; publicId: string }, { queued: boolean }>('calendarFeed:refreshNow');
  const problems: Record<string, string> = {
    not_found: 'Google no longer finds this calendar. If you reset its secret address, connect Google Calendar again with the new one.',
    rejected: 'Google refused this address. Connect Google Calendar again with the current secret address.',
    too_large: 'This calendar is larger than Klaxon reads (20 MB).',
    not_calendar: 'This address stopped returning a calendar.',
    unreadable: 'Klaxon could not read this calendar.',
    transient: 'Google could not be reached. Klaxon will try again.',
  };
  const outlookProblems: Record<string, string> = {
    not_found: 'Outlook no longer publishes this calendar. If you stopped or reset publishing, publish it again and connect the new ICS link.',
    rejected: 'Outlook refused this link. Publish the calendar again and connect the new ICS link.',
    transient: 'Outlook could not be reached. Klaxon will try again.',
  };
  const problem = (feed: Feed, code: string) =>
    (feed.source === 'outlook' ? outlookProblems[code] : undefined) ?? problems[code] ?? problems.unreadable;

  let { client, workspaceId, publicId, disabled, onUnauthenticated }: {
    client: ConvexClient; workspaceId: string; publicId: string; disabled: boolean; onUnauthenticated: () => void;
  } = $props();
  let feeds = $state.raw<Feed[]>();
  let busy = $state(false), note = $state('');
  const feed = $derived(feeds?.find(row => row.publicId === publicId));
  const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

  $effect(() => {
    const stop = watchQuery(client, status, { workspaceId }, rows => { feeds = rows; }, reason => {
      if (errorCode(reason) === 'UNAUTHENTICATED') onUnauthenticated();
    });
    return () => stop();
  });

  async function refresh() {
    if (busy || disabled) return;
    busy = true; note = '';
    try {
      const result = await client.mutation(refreshNow, { workspaceId, publicId });
      note = result.queued ? 'Reading the calendar now.' : 'Read in the last minute. Try again shortly.';
    } catch (reason) {
      if (errorCode(reason) === 'UNAUTHENTICATED') onUnauthenticated();
      else note = 'Could not refresh. Try again.';
    } finally {
      busy = false;
    }
  }
</script>

{#if feed}
  <h2 class="ks-group">Calendar</h2>
  <div class="ks-list">
    <div class="ks-row ks-row-wrap">
      <span class="ks-txt">{feed.label ?? (feed.source === 'outlook' ? 'Outlook calendar' : 'Google Calendar')}
        {#if feed.lastSuccessAt}
          <span class="ks-sub">Updated <time datetime={new Date(feed.lastSuccessAt).toISOString()}>{time.format(feed.lastSuccessAt)}</time>
            · {feed.eventCount ?? 0} {feed.eventCount === 1 ? 'event' : 'events'} from two weeks ago to six months ahead</span>
        {:else if feed.state === 'active' && !feed.lastError}
          <span class="ks-sub" role="status">Reading the calendar…</span>
        {/if}
        {#if feed.truncated}<span class="ks-sub">Only the first 3,000 events in that range are shown.</span>{/if}
        {#if note}<span class="ks-sub" role="status">{note}</span>{/if}
      </span>
      {#if feed.state === 'active'}
        <button class="ks-btn" disabled={disabled || busy} onclick={refresh}>{busy ? 'Refreshing…' : 'Refresh now'}</button>
      {/if}
    </div>
  </div>
  <p class="ks-note">Klaxon reads this calendar every 15 minutes and never changes it.</p>
  {#if feed.lastError}<p class="ks-callout" data-tone="error" role="alert"><Icon name="alert" /><span>{problem(feed, feed.lastError)}</span></p>{/if}
{/if}
