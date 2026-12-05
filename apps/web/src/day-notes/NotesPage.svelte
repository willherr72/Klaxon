<script module lang="ts">
  export type NotesView = 'notes' | 'thoughts';
  /** How far a finger moves sideways, in pixels, before a drag counts as a swipe and not a tap or a scroll. */
  export const swipeSlop = 10;
  /** How far a swipe must travel to change the tab. */
  export const swipeDistance = 48;
</script>

<script lang="ts">
  import { tick, type Snippet } from 'svelte';

  /**
   * The Notes page: day notes and thoughts, two tabs of one page. The tabs sit in each tab's header (the page passes them
   * down) and a sideways swipe anywhere on the page moves between them. Which tab shows is the app's route, so a link
   * can open either one.
   */
  let { view, onSelect, page }: {
    view: NotesView;
    /** Ask the app to show the other tab. It updates the route, then passes the new view back. */
    onSelect: (view: NotesView) => void;
    /** The tab's own page, given the tabs to put in its header. */
    page: Snippet<[Snippet]>;
  } = $props();

  const views: readonly NotesView[] = ['notes', 'thoughts'];
  const labels: Record<NotesView, string> = { notes: 'Notes', thoughts: 'Thoughts' };
  let root = $state<HTMLElement>();
  /** The tab had the keyboard, so the new tab takes it once its page is showing. */
  let refocus = false;
  let drag: { id: number; x: number; y: number; sideways: boolean } | undefined;

  let shown: NotesView | undefined;
  $effect(() => {
    const current = view;
    const previous = shown;
    shown = current;
    if (!previous || previous === current) return;
    // The shell keeps its scroll for a change within one page, and each tab starts at its top.
    for (let element = root?.parentElement; element; element = element.parentElement) {
      if (element.scrollTop) element.scrollTop = 0;
    }
    if (!refocus) return;
    refocus = false;
    // After the shell has moved the keyboard to the new page.
    void tick().then(() => requestAnimationFrame(() => document.getElementById(`notes-tab-${current}`)?.focus()));
  });

  function choose(next: NotesView, keyboard = false) {
    if (next === view) return;
    refocus = keyboard;
    onSelect(next);
  }

  function keys(event: KeyboardEvent) {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    choose(views[(views.indexOf(view) + step + views.length) % views.length], true);
  }

  // A swipe: touch or pen only, so a mouse can still select text. Fields, the composer and dialogs keep their own drags.
  function down(event: PointerEvent) {
    drag = undefined;
    if (event.pointerType === 'mouse' || !event.isPrimary) return;
    if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable], dialog, [data-no-swipe]')) return;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, sideways: false };
  }

  function move(event: PointerEvent) {
    if (!drag || event.pointerId !== drag.id || drag.sideways) return;
    const dx = Math.abs(event.clientX - drag.x);
    const dy = Math.abs(event.clientY - drag.y);
    // Sideways only once it is clearly sideways; anything more upright is the page scrolling, which is left alone.
    if (dx > swipeSlop && dx > 1.5 * dy) drag.sideways = true;
    else if (dy > swipeSlop) drag = undefined;
  }

  function up(event: PointerEvent) {
    const current = drag;
    drag = undefined;
    if (!current?.sideways || event.pointerId !== current.id) return;
    const dx = event.clientX - current.x;
    const dy = event.clientY - current.y;
    if (Math.abs(dx) < swipeDistance || Math.abs(dx) <= 1.5 * Math.abs(dy)) return;
    // A swipe to the left shows the tab to the right, as a page turns.
    const next = views[views.indexOf(view) + (dx < 0 ? 1 : -1)];
    if (next) choose(next);
  }
</script>

{#snippet tabs()}
  <div class="kp-seg notes-tabs" role="tablist" aria-label="Notes views" tabindex="-1" onkeydown={keys}>
    {#each views as item (item)}
      <button role="tab" id={`notes-tab-${item}`} aria-selected={view === item} tabindex={view === item ? 0 : -1}
        onclick={() => choose(item, true)}>{labels[item]}</button>
    {/each}
  </div>
{/snippet}

<!-- The swipe is a shortcut for touch; the tabs are the way for everyone else. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="notes-page" data-view={view} bind:this={root} onpointerdown={down} onpointermove={move} onpointerup={up}
  onpointercancel={() => { drag = undefined; }}>
  {@render page(tabs)}
</div>

<style>
  /* Vertical scrolling stays with the browser; a sideways drag is the page's to read as a swipe. */
  .notes-page { touch-action: pan-y; min-inline-size: 0; }
  /* On a phone the tabs take their own row under the title, across the page, as on Tasks. */
  .notes-tabs { flex: 1 0 calc(100% - 4px); order: 1; box-sizing: border-box; margin-inline-end: 4px; }
  @media (min-width: 50.01rem) {
    /* On a computer they sit at the end of the title's row, at the size of their labels. */
    .notes-tabs { flex: none; order: 0; margin-inline-end: 0; }
    .notes-tabs button { flex: none; }
  }
</style>
