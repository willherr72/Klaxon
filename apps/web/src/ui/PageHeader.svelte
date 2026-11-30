<script lang="ts">
  import type { Snippet } from 'svelte';

  interface Props {
    title: string;
    eyebrow?: string;
    subtitle?: string;
    headingId?: string;
    /** Focus target for route changes and paging. */
    heading?: HTMLHeadingElement;
    actions?: Snippet;
    /** Rich subtitle content, such as a time element. Replaces subtitle when present. */
    meta?: Snippet;
  }

  let { title, eyebrow, subtitle, headingId, heading = $bindable(), actions, meta }: Props = $props();
</script>

<div class="k-pagehead">
  <div class="k-pagehead-text">
    {#if eyebrow}<div class="k-eyebrow">{eyebrow}</div>{/if}
    <h1 id={headingId} tabindex="-1" bind:this={heading}>{title}</h1>
    {#if meta}<div class="k-page-subtitle">{@render meta()}</div>
    {:else if subtitle}<p class="k-page-subtitle">{subtitle}</p>{/if}
  </div>
  {#if actions}<div class="k-pagehead-actions">{@render actions()}</div>{/if}
</div>

<style>
  .k-pagehead {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 12px;
    margin-block-end: 21px;
  }
  .k-pagehead-text { min-inline-size: 0; }
  .k-eyebrow {
    font-size: 11px;
    letter-spacing: 0.8px;
    text-transform: uppercase;
    color: var(--planner-text-muted);
    font-weight: 600;
  }
  h1 {
    margin: 5px 0 4px;
    font-size: 30px;
    font-weight: 680;
    letter-spacing: -1.1px;
    line-height: 1.2;
    color: var(--planner-text);
  }
  h1:focus { outline: none; }
  h1:focus-visible { outline: 2px solid var(--planner-focus); outline-offset: 2px; }
  .k-page-subtitle { margin: 0; font-size: 12px; color: var(--planner-text-muted); }
  .k-pagehead-actions { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
  @media (max-width: 50rem) {
    .k-pagehead { margin-block-end: 15px; }
    h1 { font-size: 27px; }
  }
</style>
