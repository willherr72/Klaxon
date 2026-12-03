<script lang="ts">
  import type { Snippet } from 'svelte';

  interface Props {
    title?: string;
    /** Heading level for the panel title. Pages keep one h1; panels default to h2. */
    level?: 2 | 3;
    subtitle?: string;
    /** A small count shown as a pill beside the actions. */
    count?: number | string;
    headingId?: string;
    label?: string;
    actions?: Snippet;
    children?: Snippet;
    class?: string;
    flush?: boolean;
    /** Render as a plain container when an enclosing region already names this content. */
    region?: boolean;
  }

  let { title, level = 2, subtitle, count, headingId, label, actions, children, class: className = '', flush = false,
    region = true }: Props = $props();
  const fallbackId = $props.id();
  const id = $derived(headingId ?? `${fallbackId}-panel-title`);
</script>

<svelte:element this={region ? 'section' : 'div'} class={['k-panel', className]} class:k-panel-flush={flush}
  aria-labelledby={region && title ? id : undefined} aria-label={region && !title ? label : undefined}>
  {#if title || actions || count !== undefined}
    <header class="k-panelhead">
      <div class="k-panelhead-text">
        {#if title}
          <svelte:element this={`h${level}`} {id} class="k-panel-title" tabindex="-1">{title}</svelte:element>
        {/if}
        {#if subtitle}<p class="k-subtitle">{subtitle}</p>{/if}
      </div>
      {#if actions || count !== undefined}
        <div class="k-panel-actions">
          {@render actions?.()}
          {#if count !== undefined}<span class="k-pill">{count}</span>{/if}
        </div>
      {/if}
    </header>
  {/if}
  {@render children?.()}
</svelte:element>

<style>
  /* A card, as on the Board and the phone pages: the surface on a hairline shadow, no drawn border. */
  .k-panel {
    background: var(--planner-surface);
    box-shadow: var(--planner-card-shadow);
    border-radius: 10px;
    overflow: hidden;
    min-inline-size: 0;
  }
  .k-panelhead {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    padding: 12px 16px;
    border-block-end: 1px solid color-mix(in srgb, var(--planner-border) 60%, transparent);
  }
  .k-panel-flush > .k-panelhead { border-block-end: 0; }
  .k-panelhead-text { min-inline-size: 0; }
  .k-panel-title {
    margin: 0;
    font-size: 14px;
    font-weight: 600;
    letter-spacing: 0;
    line-height: 20px;
    color: var(--planner-text);
  }
  .k-panel-title:focus { outline: none; }
  .k-panel-title:focus-visible { outline: 2px solid var(--planner-focus); outline-offset: 2px; }
  .k-subtitle { margin: 0; font-size: 12px; line-height: 16px; color: var(--planner-text-muted); }
  .k-panel-actions { display: flex; align-items: center; gap: 4px; flex: none; }
  .k-pill {
    font-size: 11px;
    border-radius: 5px;
    background: var(--planner-hover);
    padding: 2px 7px;
    color: var(--planner-text-secondary);
    border: 1px solid var(--planner-border);
    font-variant-numeric: tabular-nums;
  }
</style>
