<script lang="ts">
  import { staleAfter, workLabels, type Work } from './work-tracking';

  let { work, paused = false }: { work: Work; paused?: boolean } = $props();
  const format = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  let now = $state(Date.now());
  $effect(() => {
    const checked = work.checkedAt;
    if (!checked || paused || work.unavailableAt || work.state === 'completed') return;
    const delay = checked + staleAfter - Date.now();
    if (delay <= 0) { now = Date.now(); return; }
    const timer = setTimeout(() => { now = Date.now(); }, delay);
    return () => clearTimeout(timer);
  });
  const stale = $derived(work.state !== 'completed' && !!work.checkedAt && now >= work.checkedAt + staleAfter);
  const label = $derived(work.state && workLabels[work.state]);
  const attention = $derived(work.state === 'needs_input' || work.state === 'failed' || work.state === 'stopped');
</script>

<span class="work-status">
  <span class:attention={Boolean(attention || work.unavailableAt)}>
    {#if paused}Tracking paused{label ? ' · ' + label : ''}
    {:else if work.unavailableAt}Unavailable{label ? ' · Last known · ' + label : ''}
    {:else if label}{stale ? 'Last known · ' : ''}{label}
    {:else}Waiting for the desktop to check T3{/if}
  </span>
  {#if work.checkedAt}
    <time datetime={new Date(work.checkedAt).toISOString()}>Reported {format.format(work.checkedAt)}</time>
  {/if}
</span>

<style>
  .work-status {
    display: flex;
    gap: 2px 10px;
    flex-wrap: wrap;
    align-items: baseline;
    font-size: 12px;
    line-height: 18px;
    color: var(--planner-accent);
  }
  time { color: var(--planner-text-muted); }
  .attention { color: var(--planner-warning); }
</style>
