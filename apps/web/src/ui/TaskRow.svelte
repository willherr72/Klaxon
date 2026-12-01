<script lang="ts">
  import type { Snippet } from 'svelte';
  import { taskStatuses, type TaskStatus } from '../contracts';
  import StatusMark from '../planner-shell/StatusMark.svelte';
  import Icon from './Icon.svelte';
  import type { IconName } from './icons';

  export type TaskPriority = 'none' | 'low' | 'normal' | 'high' | 'urgent';
  export type MetaItem = { text: string; icon?: IconName; datetime?: string; srPrefix?: string };

  interface Props {
    title: string;
    status?: TaskStatus;
    priority?: TaskPriority;
    meta?: MetaItem[];
    /** Opens the task detail. The title button carries the keyboard path; the row adds a pointer target. */
    onOpen: () => void;
    /** When supplied, the status mark becomes a completion toggle. */
    onToggle?: () => void;
    toggleBusy?: boolean;
    disabled?: boolean;
    /** Extra trailing content, such as follow-up details. */
    extra?: Snippet;
  }

  let { title, status, priority, meta = [], onOpen, onToggle, toggleBusy = false, disabled = false, extra }: Props = $props();
  const titleId = $props.id();
  const done = $derived(status === 'done');
  const flagged = $derived(priority === 'urgent' || priority === 'high' || priority === 'low' ? priority : undefined);
  const priorityLabels = { urgent: 'Urgent', high: 'High', low: 'Low' } as const;

  function rowClick(event: MouseEvent) {
    // Pointer convenience: clicking the row's empty space opens the task. Controls handle their own clicks.
    if (event.defaultPrevented || (event.target instanceof Element && event.target.closest('button, a, input, select, textarea'))) return;
    onOpen();
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
<li class="k-task" class:k-task-done={done} data-priority={flagged} onclick={rowClick}>
  {#if onToggle && status !== 'waiting'}
    <button class="k-check" class:k-check-done={done} aria-pressed={done} disabled={disabled || toggleBusy}
      aria-label={done ? 'Reopen task' : 'Complete task'} aria-describedby={titleId} onclick={onToggle}>{#if done}<Icon name="check" />{/if}</button>
  {:else if status}
    <span class="k-mark"><StatusMark {status} /></span>
  {:else}
    <span class="k-mark" aria-hidden="true"></span>
  {/if}
  <div class="k-taskmain">
    <button class="k-tasktitle" id={titleId} onclick={onOpen}>{title}</button>
    {#if meta.length || extra}
      <div class="k-taskmeta">
        {#each meta as item, index (index)}
          {#if index}<span class="k-sep" aria-hidden="true">·</span>{/if}
          <span class="k-meta-item">{#if item.icon}<Icon name={item.icon} />{/if}{#if item.srPrefix}<span class="k-sr">{item.srPrefix} </span>{/if}{#if item.datetime}<time datetime={item.datetime}>{item.text}</time>{:else}{item.text}{/if}</span>
        {/each}
        {@render extra?.()}
      </div>
    {/if}
  </div>
  {#if flagged}
    <span class="k-priority" data-level={flagged}><Icon name="flag" /><span>{priorityLabels[flagged]}<span class="k-sr"> priority</span></span></span>
  {/if}
  {#if status && status !== 'ready' && status !== 'done' && status !== 'waiting' && onToggle}
    <span class="k-sr">{taskStatuses[status]}</span>
  {/if}
</li>

<style>
  .k-task {
    display: flex;
    gap: 10px;
    align-items: center;
    min-inline-size: 0;
    padding: 10px 15px;
    border-block-end: 1px solid var(--planner-border);
    cursor: pointer;
    list-style: none;
  }
  .k-task:last-child { border-block-end: 0; }
  @media (hover: hover) { .k-task:hover { background: var(--planner-hover); } }
  .k-check {
    inline-size: 18px;
    block-size: 18px;
    min-inline-size: 18px;
    min-block-size: 18px;
    padding: 0;
    border: 1.5px solid var(--planner-text-muted);
    border-radius: 50%;
    display: grid;
    place-items: center;
    background: transparent;
    color: var(--planner-on-accent);
    position: relative;
  }
  /* Keep a 40px pointer target (44px on phones) around the small circle without moving the layout. */
  .k-check::after { content: ''; position: absolute; inset: -11px; }
  @media (max-width: 50rem) { .k-check::after { inset: -13px; } }
  @media (hover: hover) { .k-check:not(:disabled):hover { border-color: var(--planner-accent); } }
  .k-check-done { background: var(--planner-success); border-color: var(--planner-success); color: var(--planner-surface); }
  .k-check :global(.k-icon) { inline-size: 12px; block-size: 12px; stroke-width: 2.3; }
  .k-check:disabled { opacity: 0.6; cursor: default; }
  .k-mark { display: inline-grid; place-items: center; inline-size: 18px; flex: none; }
  .k-taskmain { flex: 1; min-inline-size: 0; }
  .k-tasktitle {
    display: block;
    inline-size: 100%;
    min-block-size: 0;
    padding: 0;
    border: 0;
    background: none;
    color: var(--planner-text);
    font: inherit;
    font-size: 13.5px;
    font-weight: 550;
    line-height: 1.4;
    text-align: start;
    overflow-wrap: anywhere;
    cursor: pointer;
  }
  .k-task-done .k-tasktitle { text-decoration: line-through; color: var(--planner-text-muted); }
  .k-taskmeta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
    margin-block-start: 3px;
    color: var(--planner-text-muted);
    font-size: 11.5px;
  }
  .k-taskmeta :global(.k-icon) { inline-size: 12px; block-size: 12px; margin-inline-end: 3px; }
  .k-meta-item { display: inline-flex; align-items: center; }
  .k-sep { opacity: 0.5; }
  .k-priority { display: flex; align-items: center; gap: 4px; font-size: 11.5px; white-space: nowrap; color: var(--planner-warning); }
  .k-priority :global(.k-icon) { inline-size: 13px; block-size: 13px; }
  /* Per the spec, red is reserved for genuinely urgent work; high priority uses the warning tone. */
  .k-priority[data-level='urgent'] { color: var(--planner-error); }
  .k-priority[data-level='low'] { color: var(--planner-text-muted); }
  .k-sr { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  @media (max-width: 68.75rem) and (min-width: 50.01rem) {
    .k-priority > span { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
    .k-task { padding: 10px 12px; }
  }
  @media (max-width: 50rem) {
    .k-task { padding: 12px 13px; min-block-size: 52px; }
    .k-tasktitle { font-size: 14px; }
  }
</style>
