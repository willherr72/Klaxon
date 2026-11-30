<script lang="ts">
  import { onDestroy } from 'svelte';
  import Icon from './Icon.svelte';

  let { message, tone, actionLabel, actionBusy = false, onAction, onDismiss, timeout = 6000 }: {
    message: string; tone?: 'error'; actionLabel?: string; actionBusy?: boolean;
    onAction?: () => void; onDismiss: () => void; timeout?: number;
  } = $props();

  let timer: number | undefined;
  let hovering = false;

  function schedule() {
    window.clearTimeout(timer);
    // Errors stay until dismissed; confirmations fade after a few seconds unless the pointer or focus is on them.
    if (tone !== 'error' && !hovering) timer = window.setTimeout(onDismiss, timeout);
  }

  $effect(() => {
    void message;
    schedule();
  });
  onDestroy(() => window.clearTimeout(timer));

  function hold() { hovering = true; window.clearTimeout(timer); }
  function release() { hovering = false; schedule(); }
</script>

<div class="k-toast" class:k-toast-error={tone === 'error'} role={tone === 'error' ? 'alert' : 'status'}
  onpointerenter={hold} onpointerleave={release} onfocusin={hold} onfocusout={release}>
  {#if tone === 'error'}<Icon name="alert" />{/if}
  <span>{message}</span>
  {#if actionLabel && onAction}
    <button class="k-toast-action" disabled={actionBusy} onclick={onAction}>{#if actionLabel === 'Undo'}<Icon name="undo" />{/if}{actionLabel}</button>
  {/if}
  <button class="k-toast-close" aria-label="Dismiss notification" onclick={onDismiss}><Icon name="close" /></button>
</div>

<style>
  .k-toast {
    position: fixed;
    z-index: 50;
    inset-block-end: 22px;
    inset-inline-start: 50%;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: 10px;
    max-inline-size: min(560px, calc(100vw - 32px));
    padding: 8px 8px 8px 16px;
    border: 1px solid var(--planner-border);
    border-radius: 8px;
    background: var(--planner-surface-raised);
    box-shadow: var(--planner-shadow);
    color: var(--planner-text);
    font-size: 12.5px;
  }
  .k-toast-error :global(.k-icon) { color: var(--planner-error); }
  .k-toast-action {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-block-size: 32px;
    padding: 4px 10px;
    border: 0;
    background: transparent;
    color: var(--planner-accent);
    font-weight: 650;
  }
  .k-toast-action :global(.k-icon) { inline-size: 14px; block-size: 14px; }
  .k-toast-close {
    display: inline-grid;
    place-items: center;
    inline-size: 32px;
    block-size: 32px;
    min-block-size: 32px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--planner-text-muted);
  }
  .k-toast-close :global(.k-icon) { inline-size: 14px; block-size: 14px; }
  @media (max-width: 50rem) {
    .k-toast { inset-block-end: calc(76px + env(safe-area-inset-bottom, 0px)); }
  }
</style>
