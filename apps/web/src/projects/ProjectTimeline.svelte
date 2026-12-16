<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { SvelteMap } from 'svelte/reactivity';
  import { tick } from 'svelte';
  import { addDays } from '../overview/queries';
  import StatusMark from '../planner-shell/StatusMark.svelte';
  import Icon from '../ui/Icon.svelte';
  import type { Lane } from './contracts';
  import TimelineSource from './TimelineSource.svelte';
  import { day, daysBetween, monday, timelineRows, type SourceDate, type TimelineRow, type TimelineTask } from './timeline';

  let { client, workspaceId, tasks, finished, showFinished, lanes, workstreams, timezone, today, wide, onOpenTask, refuse, partial }: {
    client: ConvexClient; workspaceId: string; tasks: TimelineTask[]; finished: TimelineTask[]; lanes: Lane[]; workstreams: string[];
    showFinished: boolean; timezone: string; today: string; wide: boolean; partial: boolean;
    onOpenTask: (publicId: string) => void; refuse: (error: unknown) => boolean;
  } = $props();
  const all = $derived([...tasks, ...finished]);
  const shown = $derived(showFinished ? all : tasks);
  const integrated = $derived(shown.filter(task => task.source?.kind === 'integration' && task._id));
  const sources = new SvelteMap<string, SourceDate[]>();
  const errors = new SvelteMap<string, boolean>();
  let retry = $state(0);
  const rows = $derived(timelineRows(shown, lanes, timezone, sources, all, workstreams).map(row => {
    const task = row.task;
    if (task.source?.kind !== 'integration' || sources.has(task.publicId)) return row;
    return { ...row, warning: !task._id || errors.has(task.publicId) ? 'Source dates unavailable' : 'Checking source dates…' };
  }));
  // Insertion order now puts the earliest group first and preserves the project's order on ties.
  const scheduled = $derived(rows.filter(row => row.marks.length)
    .sort((a, b) => a.marks[0].date.localeCompare(b.marks[0].date)));
  const unscheduled = $derived(rows.filter(row => !row.marks.length && !row.warning));
  const unresolved = $derived(rows.filter(row => !row.marks.length && row.warning));
  const milestones = $derived(rows.flatMap(row => row.milestone
    ? [{ row, date: row.milestone.end ?? row.milestone.date }] : []).sort((a, b) => a.date.localeCompare(b.date)));
  function grouped<T>(items: T[], key: (item: T) => string) {
    const groups = new SvelteMap<string, T[]>();
    for (const item of items) {
      const name = key(item);
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name)!.push(item);
    }
    return groups;
  }
  const groups = $derived(grouped(scheduled, row => row.group));
  const weeks = $derived(grouped(scheduled.flatMap(row => row.marks.map(mark => ({ row, mark })))
    .sort((a, b) => a.mark.date.localeCompare(b.mark.date)), item => monday(item.mark.date)));

  // Keep the time axis bounded, even when a project has dates years apart.
  const weekCount = 24;
  const earliest = $derived(scheduled[0]?.marks[0].date);
  const minimum = $derived(today && earliest ? addDays(monday(earliest < today ? earliest : today), -7) : '');
  const bounded = (week: string) => week < minimum ? minimum : week;
  let selectedWeek = $state('');
  let windowStart = $state('');
  const first = $derived(bounded(selectedWeek || addDays(monday(today), -7)));
  // Clamp the rendered weeks too, so native scrolling stops at the same boundary as the controls.
  const start = $derived(bounded(windowStart || addDays(first, -8 * 7)));
  const dates = $derived(Array.from({ length: weekCount }, (_, index) => addDays(start, index * 7)));
  let viewport = $state<HTMLDivElement>();
  let header = $state<HTMLDivElement>();
  const offset = $derived(daysBetween(start, first) / 7);
  let visible = $state(8);
  const last = $derived(addDays(first, visible * 7 - 1));
  const eventDates = $derived(scheduled.flatMap(row => row.marks.flatMap(mark => mark.end ? [mark.date, mark.end] : [mark.date])).sort());
  const earlier = $derived(eventDates.filter(date => date < first).at(-1));
  const later = $derived(eventDates.find(date => date > last));
  const position = (date: string) => (daysBetween(start, date) + 0.5) / (weekCount * 7) * 100;

  function scrollToWeek(index: number) {
    if (viewport && header) viewport.scrollLeft = index * header.getBoundingClientRect().width / weekCount;
  }
  $effect(() => {
    // Loading more tasks or source dates can move the left edge without resizing the chart.
    if (viewport && minimum) void tick().then(() => scrollToWeek(offset));
  });
  $effect(() => {
    if (!viewport || !header) return;
    const observer = new ResizeObserver(() => {
      if (!viewport?.clientWidth || !header) return;
      const label = header.previousElementSibling!.getBoundingClientRect().width;
      visible = Math.max(3, Math.min(10, Math.floor((viewport.clientWidth - label) / 120)));
      void tick().then(() => scrollToWeek(offset));
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  });
  async function goTo(date: string) {
    if (!date || date < '0002-01-01' || date > '9998-12-31') return;
    selectedWeek = bounded(addDays(monday(date), -7));
    windowStart = '';
    await tick();
    scrollToWeek(offset);
  }
  function move(step: number) {
    const next = offset + step;
    if (next < 0 || next > weekCount - visible) void goTo(addDays(first, (step + 1) * 7));
    else scrollToWeek(next);
  }
</script>

{#key retry}
  {#each integrated as task (task._id)}
    <TimelineSource {client} {workspaceId} taskId={task._id!}
      receive={dates => { if (dates) sources.set(task.publicId, dates); else sources.delete(task.publicId); }}
      fail={error => { if (!refuse(error)) errors.set(task.publicId, true); }} />
  {/each}
{/key}

{#snippet title(row: TimelineRow)}
  <span class="title"><StatusMark status={row.task.status} />{row.task.title}</span>
  {#if row.after.length}<span class="after"><Icon name="link" size={12} />After {row.after.join(' · ')}</span>{/if}
  {#if row.warning}<span class="warning">{row.warning}</span>{/if}
{/snippet}

<section class="timeline" aria-label="Project timeline">
  {#if milestones.length}
    <div class="milestones">
      {#each milestones as gate (gate.row.task.publicId)}
        <button class="gate" onclick={() => onOpenTask(gate.row.task.publicId)}>
          <span><Icon name="flag" size={14} /><time datetime={gate.date}>{day(gate.date)}, {gate.date.slice(0,4)}</time>
            {#if gate.row.milestone?.kind === 'linear'} · Linear{/if}</span>
          {gate.row.task.title}
        </button>
      {/each}
    </div>
  {/if}
  {#if partial}<p class="kp-note">More tasks below. Dates and dependencies cover loaded tasks only.</p>{/if}
  {#if integrated.some(task => errors.has(task.publicId))}
    <p class="kp-note" role="alert">Some source dates are unavailable.
      <button class="kp-sm" onclick={() => { errors.clear(); retry++; }}>Try again</button></p>
  {:else if integrated.some(task => !sources.has(task.publicId))}
    <p class="kp-note" role="status">Checking source dates…</p>
  {/if}
  {#if !rows.length}
    <p class="kp-empty">No open tasks in this project.</p>
  {:else if wide && scheduled.length && today}
    <div class="toolbar">
      <button class="kp-sm" aria-label="Previous week" disabled={first === minimum} onclick={() => move(-1)}><Icon name="left" size={15} /></button>
      <button class="kp-sm" onclick={() => goTo(today)}>Today</button>
      <button class="kp-sm" aria-label="Next week" onclick={() => move(1)}><Icon name="right" size={15} /></button>
      <label class="range" title="Jump to date">{day(first)}{first.slice(0,4) !== last.slice(0,4) ? ', ' + first.slice(0,4) : ''} – {day(last)}, {last.slice(0,4)}
        <input type="date" min={minimum} max="9998-12-31" aria-label="Jump to date" value={first} onchange={event => { void goTo(event.currentTarget.value); event.currentTarget.value = first; }} />
      </label>
      {#if earlier}<button class="kp-sm" onclick={() => goTo(earlier!)}><Icon name="left" size={13} />{day(earlier)}, {earlier.slice(0,4)}</button>{/if}
      {#if later}<button class="kp-sm" onclick={() => goTo(later!)}>{day(later)}, {later.slice(0,4)}<Icon name="right" size={13} /></button>{/if}
      <div class="legend"><span><i class="plan"></i>Planned</span><span><i class="due"></i>Due</span>
        {#if scheduled.some(row => row.marks.some(mark => mark.kind === 'linear'))}<span><i class="linear"></i>Linear · read-only</span>{/if}
      </div>
    </div>
    <div class="viewport" bind:this={viewport} onscroll={() => {
      // A task drawer can temporarily hide this view while a scroll event is queued.
      const width = header?.getBoundingClientRect().width;
      if (viewport && width) {
        const index = Math.max(0, Math.min(weekCount - visible, Math.round(viewport.scrollLeft * weekCount / width)));
        if (index !== offset) {
          // Keep the current window fixed while scrolling within it.
          windowStart = start;
          selectedWeek = dates[index];
        }
      }
    }}>
      <div class="chart" style:--visible={visible} style:--today={position(today) + '%'}>
        <div class="axis">
          <div class="fixed">Workstream / Task</div>
          <div class="weeks" bind:this={header}>
            {#each dates as date (date)}
              <span class:current={monday(today) === date}>{day(date)}</span>
            {/each}
            {#if dates.includes(monday(today))}<b class="today">Today</b>{/if}
          </div>
        </div>
        {#each groups as [name, items] (name)}
          <div class="stream"><h3 class="fixed">{name} <span>{items.length}</span></h3><div class="track"></div></div>
          {#each items as row (row.task.publicId)}
            <button class="row" onclick={() => onOpenTask(row.task.publicId)}>
              <span class="fixed">
                {@render title(row)}
                <span class="details">{row.marks.map(mark => mark.label).join(' · ')}</span>
              </span>
              <span class="track" aria-hidden="true">
                {#each row.marks as mark (mark)}
                  {#if mark.end}
                    <i class="bar" style:left={position(mark.date) - 50 / (weekCount * 7) + '%'}
                      style:width={(daysBetween(mark.date, mark.end) + 1) / (weekCount * 7) * 100 + '%'}></i>
                  {:else}
                    {@const sameDay = row.marks.filter(other => other.date === mark.date && !other.end)}
                    <i class={mark.kind} style:left={position(mark.date) + '%'}
                      style:margin-top={(sameDay.indexOf(mark) - (sameDay.length - 1) / 2) * 13 + 'px'}></i>
                  {/if}
                {/each}
              </span>
            </button>
          {/each}
        {/each}
      </div>
    </div>
  {:else if scheduled.length}
    {#if today}<p class="current-day">Today · {day(today)}, {today.slice(0,4)}</p>{/if}
    {#each weeks as [week, entries] (week)}
      <h3 class="kp-group">Week of {day(week)}, {week.slice(0,4)}</h3>
      <div class="compact">
        {#each entries as { row, mark } (mark)}
          <button onclick={() => onOpenTask(row.task.publicId)}>
            <span class="when" class:linear={mark.kind === 'linear'}>{mark.label}{mark.kind === 'linear' ? ' · Read-only' : ''}</span>
            {@render title(row)}<span class="details">{row.group}</span>
          </button>
        {/each}
      </div>
    {/each}
  {/if}
  {#each [unresolved, unscheduled] as items, index (index)}
    {#if items.length}
      <h3 class="kp-group">{index ? 'Unscheduled' : 'Check dates'} · {items.length}</h3>
      <div class="compact">
        {#each items as row (row.task.publicId)}
          <button onclick={() => onOpenTask(row.task.publicId)}>{@render title(row)}<span class="details">{row.group}</span></button>
        {/each}
      </div>
    {/if}
  {/each}
  {#if rows.length && !rows.some(row => row.after.length)}<p class="kp-note">No dependencies recorded for these tasks.</p>{/if}
</section>

<style>
  .timeline { display: flex; flex-direction: column; gap: 10px; min-inline-size: 0; --line: var(--planner-border);
    --surface: var(--planner-surface); --muted: var(--planner-text-muted); --teal: var(--planner-accent); }
  .timeline button { cursor: pointer; text-align: start; }
  .milestones { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(230px, 100%), 1fr)); gap: 10px; }
  .timeline :is(.gate, .row, .compact button) { padding: 0; background: var(--surface); border: none; border-radius: 0;
    color: var(--planner-text); overflow-wrap: anywhere; }
  .timeline button.gate { display: flex; flex-direction: column; gap: 4px; padding: 12px 14px; border-radius: 9px;
    border: 1px solid var(--line); font-weight: 550; }
  .gate span, .toolbar, .legend, .legend span, .range, .title, .after { display: flex; align-items: center; gap: 6px; }
  .gate span { color: var(--planner-warning); font-size: 12px; font-weight: 600; }
  .toolbar { margin-block: 3px; flex-wrap: wrap; }
  .range { margin-inline-start: 6px; color: var(--planner-text-secondary); font-size: 13px; font-weight: 550; }
  .range input { inline-size: 20px; min-inline-size: 0; min-block-size: 24px; padding: 0; border: 0; background: transparent; color: transparent; }
  .range input::-webkit-calendar-picker-indicator { cursor: pointer; }
  .legend { margin-inline-start: auto; gap: 16px; font-size: 12px; color: var(--planner-text-secondary); }
  .viewport { overflow: auto; border: 1px solid var(--line); border-radius: 10px; --label: clamp(300px, 26vw, 410px);
    max-block-size: max(360px, calc(100dvh - 314px)); }
  .chart { width: calc(var(--label) + (100% - var(--label)) * 24 / var(--visible)); }
  .axis, .stream, .timeline .row { display: grid; width: 100%; grid-template-columns: var(--label) 1fr; }
  .axis { position: sticky; top: 0; z-index: 3; background: var(--surface); font-size: 12px; color: var(--planner-text-secondary); }
  .fixed { display: flex; flex-direction: column; justify-content: center; gap: 2px; position: sticky; left: 0;
    z-index: 2; background: inherit; padding: 7px 14px; border-right: 1px solid var(--line); }
  .weeks { display: grid; grid-template-columns: repeat(24, 1fr); position: relative; }
  .weeks span { text-align: center; padding-block: 5px 18px; border-right: 1px solid var(--line); }
  .current, .current-day { background: var(--planner-surface-active); color: var(--teal); }
  .today { position: absolute; bottom: 0; left: var(--today); transform: translateX(-50%); border-radius: 4px 4px 0 0;
    padding: 0 6px; font-size: 10px; line-height: 16px; background: var(--teal); color: var(--planner-on-accent); }
  .stream { background: var(--planner-hover); }
  .timeline .stream h3 { display: flex; flex-direction: row; align-items: center; justify-content: flex-start; gap: 8px;
    margin: 0; font-size: 12px; font-weight: 600; line-height: 17px; overflow-wrap: anywhere; }
  .stream h3 span { font-weight: 400; color: var(--muted); }
  .timeline button.row { position: relative; min-block-size: 50px; border-top: 1px solid var(--line); }
  .timeline button:is(.row, .gate, .compact button):hover { background: var(--planner-surface-active); }
  .timeline button.row:focus-visible { outline-offset: -2px; }
  .title { font-size: 13px; gap: 8px; line-height: 18px; }
  .details, .after, .warning { color: var(--muted); font-size: 12px; line-height: 16px; }
  .row :is(.details,.after,.warning) { padding-inline-start: 21px; }
  .after { color: var(--planner-text-secondary); }
  .warning { color: var(--planner-warning); }
  .track { position: relative; overflow: hidden;
    background: linear-gradient(to left, var(--line) 1px, transparent 1px) 0 0 / calc(100% / 24) 100%; }
  .track::before { content: ''; position: absolute; inset: 0 auto 0 var(--today); width: 2px; background: var(--teal); opacity: 0.7; }
  i { display: inline-block; width: 10px; height: 10px; border-radius: 50%; background: var(--teal); }
  .track i { position: absolute; top: 50%; transform: translate(-50%, -50%); box-shadow: 0 0 0 2px var(--surface); }
  .track .bar { height: 12px; transform: translateY(-50%); border-radius: 4px; background: var(--teal); opacity: 0.7; box-shadow: none; }
  i.due, i.linear { border-radius: 2px; background: var(--planner-warning); rotate: 45deg; }
  i.linear { background: var(--planner-progress); }
  .track i.due, .track i.linear { rotate: none; transform: translate(-50%, -50%) rotate(45deg); }
  i.start, i.end { border-radius: 2px; }
  .track i:not(.bar) { z-index: 1; }
  .compact { display: grid; background: var(--surface); border: 1px solid var(--line); border-radius: 9px; overflow: hidden; }
  .timeline .compact button { display: flex; flex-direction: column; align-items: flex-start; padding: 10px 14px; gap: 3px; }
  .timeline .compact button + button { border-top: 1px solid var(--line); }
  .when, .current-day { font-size: 12px; font-weight: 550; color: var(--teal); }
  .current-day { padding: 7px 12px; border-radius: 7px; margin: 0; }
  .when.linear { color: var(--planner-progress); }
  @media (max-width: 50rem) {
    .milestones { grid-template-columns: 1fr; gap: 6px; }
    .timeline button.gate { padding: 9px 12px; gap: 2px; }
    .title { font-size: 14px; line-height: 20px; }
  }
</style>
