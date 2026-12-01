<script lang="ts">
  import Icon from './Icon.svelte';
  import type { IconName } from './icons';

  let { label, value, icon, caption, tone }: {
    label: string; value: number | string | undefined; icon: IconName; caption?: string; tone?: 'success';
  } = $props();
</script>

<div class="k-metric">
  <div class="k-metric-label"><Icon name={icon} />{label}</div>
  <strong class:k-success={tone === 'success'}>{value ?? '–'}</strong>
  {#if caption}<small>{caption}</small>{/if}
</div>

<style>
  .k-metric {
    border: 1px solid var(--planner-border);
    background: var(--planner-surface);
    border-radius: 9px;
    padding: 13px 16px;
    min-inline-size: 0;
  }
  .k-metric-label { display: flex; align-items: center; gap: 7px; color: var(--planner-text-muted); font-size: 12px; }
  strong {
    display: block;
    margin: 3px 0 0;
    font-size: 25px;
    font-weight: 650;
    letter-spacing: -0.7px;
    font-variant-numeric: tabular-nums;
    color: var(--planner-text);
  }
  strong.k-success { color: var(--planner-success); }
  small { font-size: 11px; color: var(--planner-text-muted); }
  @media (max-width: 50rem) {
    .k-metric { padding: 10px; }
    .k-metric-label { gap: 4px; font-size: 11px; }
    .k-metric-label :global(.k-icon) { inline-size: 13px; block-size: 13px; }
    strong { font-size: 23px; }
    small { display: none; }
  }
</style>
