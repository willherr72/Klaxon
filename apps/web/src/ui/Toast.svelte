<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import Icon from './Icon.svelte';

  let { message, spoken, tone, actionLabel, actionBusy = false, onAction, onDismiss, timeout = 8000, focus = false, announce = true }: {
    message: string;
    /** What a screen reader hears, when that should say more than the message shows: that Undo is on offer, say. */
    spoken?: string;
    tone?: 'error'; actionLabel?: string; actionBusy?: boolean;
    onAction?: () => void; onDismiss: () => void; timeout?: number;
    /** Move focus into the toast, e.g. when the control that triggered it no longer exists. */
    focus?: boolean;
    /** Set false when the parent owns a persistent live region that already announces the message. */
    announce?: boolean;
  } = $props();
  let root = $state<HTMLDivElement>();
  // Live regions created together with their text are often not announced; fill this one after it is in the page.
  let live = $state('');
  onMount(() => {
    const frame = requestAnimationFrame(() => { live = spoken ?? message; });
    return () => cancelAnimationFrame(frame);
  });
  $effect(() => { if (live) live = spoken ?? message; });

  let timer: number | undefined;
  let hovering = false;
  // Focus leaves a toast as it is taken off the page, and by then the parent may have nothing left to read the tone
  // from. The tone is kept here so that late event has no need to ask.
  let stays = false;
  $effect.pre(() => { stays = tone === 'error'; });

  function schedule() {
    window.clearTimeout(timer);
    // Errors stay until dismissed; confirmations fade after a few seconds unless the pointer or focus is on them.
    if (!stays && !hovering) timer = window.setTimeout(onDismiss, timeout);
  }

  $effect(() => {
    void message;
    schedule();
  });
  $effect(() => {
    if (focus) root?.querySelector<HTMLElement>('.k-toast-action, .k-toast-close')?.focus();
  });
  onDestroy(() => window.clearTimeout(timer));

  function hold() { hovering = true; window.clearTimeout(timer); }
  function release() { hovering = false; schedule(); }
</script>

<div class="k-toast" class:k-toast-error={tone === 'error'} bind:this={root} role="group" aria-label="Notification"
  onpointerenter={hold} onpointerleave={release} onfocusin={hold} onfocusout={release}>
  {#if tone === 'error'}<Icon name="alert" />{/if}
  {#if announce}<span class="k-toast-live" role={tone === 'error' ? 'alert' : 'status'}>{live}</span>{/if}
  <span aria-hidden={announce || undefined}>{message}</span>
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
    /* As wide as its words, up to the window: centred from the middle, it would otherwise stop at half the window's width. */
    inline-size: max-content;
    max-inline-size: min(560px, calc(100vw - 32px));
    box-sizing: border-box;
    padding: 8px 8px 8px 16px;
    border: 1px solid var(--planner-border);
    border-radius: 8px;
    background: var(--planner-surface-raised);
    box-shadow: var(--planner-shadow);
    color: var(--planner-text);
    font-size: 12.5px;
  }
  .k-toast-live { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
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
    .k-toast-action, .k-toast-close { min-block-size: 44px; }
    .k-toast-close { inline-size: 44px; block-size: 44px; }
  }
</style>
