<script lang="ts">
  import type { Snippet } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';

  /**
   * A page's "add" field, where a thumb reaches it: on a phone it is fixed to the bottom of the screen, just above the
   * planner's bottom bar, and rides above the on-screen keyboard while that is open. The page under it is padded by its
   * height, so the end of the list never hides behind it. A computer shows it where it stands in the page.
   *
   * `children` is the field; `extra` is what goes with it once something is typed (Reminders' "In 1 hour",
   * "Tomorrow"). A phone draws that above the field, nearer the content; a computer draws it below.
   */
  let { children, extra, label }: { children: Snippet; extra?: Snippet; label?: string } = $props();

  const phone = new MediaQuery('(max-width: 50rem)', true);
  let box = $state<HTMLDivElement>();
  let height = $state(0);
  /** Pixels from the bottom of the window: the bottom bar's height, or the keyboard's when that is taller. */
  let bottom = $state(0);

  function measure() {
    const viewport = window.visualViewport;
    // A keyboard laid over the page (rather than one that shrinks it) leaves the visual viewport shorter than the window.
    const keyboard = viewport ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0;
    const bar = document.querySelector<HTMLElement>('.planner-bottom');
    const rect = bar?.getBoundingClientRect();
    const barSpace = rect && rect.height > 0 ? Math.max(0, window.innerHeight - rect.top) : 0;
    bottom = Math.round(Math.max(keyboard, barSpace));
  }

  $effect(() => {
    if (!phone.current) return;
    measure();
    const viewport = window.visualViewport;
    viewport?.addEventListener('resize', measure);
    viewport?.addEventListener('scroll', measure);
    window.addEventListener('resize', measure);
    const bar = document.querySelector('.planner-bottom');
    const resized = typeof ResizeObserver === 'undefined' || !bar ? undefined : new ResizeObserver(measure);
    if (bar) resized?.observe(bar);
    return () => {
      viewport?.removeEventListener('resize', measure);
      viewport?.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
      resized?.disconnect();
    };
  });

  // A message (a toast) shows above the composer instead of over it, so the field stays usable while it is up.
  $effect(() => {
    if (!phone.current) return;
    const html = document.documentElement;
    html.classList.add('bc-active');
    html.style.setProperty('--bc-top', `${bottom + height}px`);
    return () => {
      html.classList.remove('bc-active');
      html.style.removeProperty('--bc-top');
    };
  });

  // The page keeps room for the composer at its end. Its own padding is put back when the composer goes.
  $effect(() => {
    const page = box?.parentElement;
    if (!page || !phone.current) return;
    const before = page.style.paddingBlockEnd;
    page.style.paddingBlockEnd = `${height + 8}px`;
    return () => { page.style.paddingBlockEnd = before; };
  });
</script>

<div class="bc" class:bc-fixed={phone.current} role={label ? 'group' : undefined} aria-label={label} data-no-swipe
  style:--bc-bottom={`${bottom}px`} bind:this={box} bind:offsetHeight={height}>
  {@render children()}
  {#if extra}<div class="bc-extra">{@render extra()}</div>{/if}
</div>

<style>
  .bc { display: flex; flex-direction: column; gap: 8px; }
  /* Nothing typed yet: no choices, and no gap kept for them. */
  .bc-extra:not(:has(*)) { display: none; }
  .bc-fixed {
    position: fixed;
    z-index: 14;
    inset-inline: 0;
    inset-block-end: var(--bc-bottom, 0px);
    box-sizing: border-box;
    padding: 8px max(16px, env(safe-area-inset-right, 0px)) 8px max(16px, env(safe-area-inset-left, 0px));
    border-block-start: 1px solid color-mix(in srgb, var(--planner-border) 70%, transparent);
    background: var(--planner-background);
  }
  /* On a phone the choices that go with the field sit above it, between the list and the thumb. */
  .bc-fixed .bc-extra { order: -1; }
  :global(html.bc-active .k-toast) { inset-block-end: calc(var(--bc-top, 0px) + 12px); }
</style>
