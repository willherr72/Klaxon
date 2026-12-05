<script lang="ts" generics="Value extends string">
  import { tick } from 'svelte';
  import './phone-pages.css';

  /**
   * A page's views as the phone pages draw them: one segmented row of tabs (Tasks' Upcoming, Waiting, No date; Projects'
   * areas). The arrow keys, Home and End move between them. More tabs than fit scroll sideways instead of squeezing.
   * Each tab is `${id}-tab-${index}`, so the panel can name the tab that labels it with `viewTabId`.
   */
  let { tabs, selected, label, id, panel, onSelect }: {
    tabs: readonly { value: Value; label: string }[];
    selected: Value;
    /** What the views are, for a screen reader: "Task views". */
    label: string;
    id: string;
    /** The id of the panel the tabs control. */
    panel: string;
    onSelect: (value: Value) => void;
  } = $props();

  let list = $state<HTMLDivElement>();
  const many = $derived(tabs.length > 3);

  /** Brings the chosen tab into view inside a row that scrolls sideways, without scrolling the page. */
  function reveal() {
    const row = list;
    const tab = row?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!row || !tab || row.scrollWidth <= row.clientWidth) return;
    const start = tab.offsetLeft - row.offsetLeft;
    const end = start + tab.offsetWidth;
    if (start < row.scrollLeft + 8) row.scrollLeft = Math.max(0, start - 24);
    else if (end > row.scrollLeft + row.clientWidth - 8) row.scrollLeft = end - row.clientWidth + 24;
  }
  $effect(() => {
    void selected;
    void tabs.length;
    void tick().then(reveal);
  });

  async function keydown(event: KeyboardEvent) {
    const at = tabs.findIndex(tab => tab.value === selected);
    const next = event.key === 'ArrowRight' ? (at + 1) % tabs.length : event.key === 'ArrowLeft' ? (at - 1 + tabs.length) % tabs.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    onSelect(tabs[next].value);
    await tick();
    list?.querySelector<HTMLElement>(`#${CSS.escape(viewTabId(id, next))}`)?.focus();
  }
</script>

<script lang="ts" module>
  /** The element id of a tab, for the panel's aria-labelledby. */
  export function viewTabId(id: string, index: number) {
    return `${id}-tab-${index}`;
  }
</script>

<div class="kp-seg" class:vt-many={many} role="tablist" aria-label={label} tabindex="-1" bind:this={list} onkeydown={keydown}>
  {#each tabs as tab, index (tab.value)}
    <button role="tab" id={viewTabId(id, index)} aria-selected={tab.value === selected} aria-controls={panel}
      tabindex={tab.value === selected ? 0 : -1} onclick={() => onSelect(tab.value)}>{tab.label}</button>
  {/each}
</div>

<style>
  /* Four or more views keep their full labels and scroll sideways; the row's own scrollbar would only add noise. */
  .vt-many { overflow-x: auto; overscroll-behavior-x: contain; scrollbar-width: none; }
  .vt-many::-webkit-scrollbar { display: none; }
  .vt-many button { flex: 1 0 auto; padding-inline: 12px; }
</style>
