<script lang="ts">
  import { taskStatuses, type TaskStatus } from '../contracts';

  /** A small shape-coded lamp for a task status. Shape carries the meaning; colour reinforces it. */
  let { status, decorative = false }: { status: TaskStatus; decorative?: boolean } = $props();
</script>

<span class="status-mark" data-status={status} role={decorative ? undefined : 'img'}
  aria-label={decorative ? undefined : taskStatuses[status]} aria-hidden={decorative || undefined}>
  <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
    {#if status === 'done'}
      <circle cx="8" cy="8" r="7" class="fill" />
      <path d="M4.75 8.25 7 10.5l4.25-4.75" class="on-fill" />
    {:else if status === 'in_progress'}
      <circle cx="8" cy="8" r="6.25" class="ring" />
      <path d="M8 3.25a4.75 4.75 0 0 1 0 9.5z" class="fill" />
    {:else if status === 'waiting'}
      <circle cx="8" cy="8" r="6.25" class="ring" />
      <path d="M6.5 5.75v4.5M9.5 5.75v4.5" class="ring" />
    {:else if status === 'archived'}
      <rect x="2" y="3.5" width="12" height="3" rx="0.75" class="ring" />
      <path d="M3.25 6.5v5.75h9.5V6.5M6.5 9h3" class="ring" />
    {:else if status === 'inbox'}
      <circle cx="8" cy="8" r="6.25" class="ring dashed" />
    {:else}
      <circle cx="8" cy="8" r="6.25" class="ring" />
    {/if}
  </svg>
</span>

<style>
  /* Small status glyph, deliberately smaller than a checkbox: it reports state and is never a control. */
  .status-mark {
    display: inline-flex;
    inline-size: 0.8125rem;
    block-size: 0.8125rem;
    cursor: default;
    flex: none;
    color: var(--planner-text-muted);
  }
  svg { inline-size: 100%; block-size: 100%; overflow: visible; }
  .ring { fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; }
  .dashed { stroke-dasharray: 2.6 2.3; }
  .fill { fill: currentColor; }
  .on-fill { fill: none; stroke: var(--planner-surface); stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
  [data-status='ready'] { color: var(--planner-text-muted); }
  [data-status='in_progress'] { color: var(--planner-progress); }
  [data-status='waiting'] { color: var(--planner-waiting); }
  [data-status='done'] { color: var(--planner-success); }
  @media (forced-colors: active) {
    .status-mark { color: CanvasText; }
    .on-fill { stroke: Canvas; }
  }
</style>
