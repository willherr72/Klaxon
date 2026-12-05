<script lang="ts">
  import { untrack } from 'svelte';
  import { watchNearEnd } from './scroll-load';

  /**
   * The end of a paged list: the next page loads by itself as the list is scrolled near its end, in place of a Show
   * more button. It says "Loading…" while a page is on its way and nothing once everything is loaded. Each page is
   * asked for once: a page that failed waits for Try again.
   */
  let { more, loading, cursor, failed = false, disabled = false, onLoad, onRetry }: {
    /** The server has rows after the ones shown. */
    more: boolean;
    /** The next page was asked for and has not arrived. */
    loading: boolean;
    /** Where the next page starts. A cursor is asked for at most once. */
    cursor: string | null | undefined;
    /** Reading the next page failed: loading stops until Try again. */
    failed?: boolean;
    /** Offline or read-only: nothing is asked for, and nothing is said. */
    disabled?: boolean;
    onLoad: () => void;
    /** Try again after a failure: read the failed page again. Defaults to `onLoad`. */
    onRetry?: () => void;
  } = $props();

  let sentinel = $state<HTMLDivElement>();
  /**
   * Whether the end of the list is within reach, as last measured, and for which cursor. A new page moves the end
   * down, so an answer measured before it arrived says nothing about the page after it.
   */
  let near = $state.raw<{ cursor: string | null | undefined; value: boolean }>();
  /** The cursors already asked for, by `key`. Bookkeeping only: nothing on screen depends on it. */
  const asked: Record<string, true> = {};
  const key = (value: string | null | undefined) => JSON.stringify(value ?? null);

  $effect(() => {
    const node = sentinel;
    // A new page can turn the page's scroller on, so the observer starts again with each cursor.
    const measured = cursor;
    if (!node) return;
    return watchNearEnd(node, value => { near = { cursor: measured, value }; });
  });

  $effect(() => {
    if (!near?.value || near.cursor !== cursor || !more || loading || failed || disabled || asked[key(cursor)]) return;
    asked[key(cursor)] = true;
    untrack(onLoad);
  });

  /** Try again asks for the page itself, so the cursor stays counted as asked for. */
  function retry() {
    asked[key(cursor)] = true;
    (onRetry ?? onLoad)();
  }
</script>

{#if more || failed}
  <div class="al" bind:this={sentinel} data-cursor={cursor ?? ''}>
    {#if failed}
      <p class="al-note al-failed" role="alert">Could not load more. <button class="al-retry" disabled={disabled} onclick={retry}>Try again</button></p>
    {:else if loading && !disabled}
      <p class="al-note" role="status">Loading…</p>
    {/if}
  </div>
{/if}

<style>
  /* An empty strip at the end of the list, one pixel tall so the observer always has something to see. */
  .al { min-block-size: 1px; }
  .al-note { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin: 4px 0; color: var(--planner-text-muted); font-size: 13px; line-height: 20px; }
  .al-failed { color: var(--planner-error); }
  .al-retry { position: relative; min-block-size: 0; padding: 0; border: 0; background: transparent; color: var(--planner-accent);
    font: inherit; font-weight: 500; text-decoration: underline; text-underline-offset: 3px; cursor: pointer; }
  /* The link is drawn as text, with a 44px touch target. */
  .al-retry::before { content: ''; position: absolute; inset: -12px -8px; }
  .al-retry:disabled { color: var(--planner-text-muted); cursor: default; }
</style>
