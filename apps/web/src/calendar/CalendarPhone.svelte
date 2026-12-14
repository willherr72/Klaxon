<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { ConvexClient } from 'convex/browser';
  import type { FunctionArgs, FunctionReference, FunctionReturnType } from 'convex/server';
  import { bareClock, boardQueries, cardClock, formatMinutes, spokenMinutes, type BoardTask } from '../board/board-contract';
  import { errorCode } from '../contracts';
  import { addDays, localDate, queries } from '../overview/queries';
  import Icon from '../ui/Icon.svelte';
  import Toast from '../ui/Toast.svelte';
  import WeekStrip, { weekOf } from '../ui/WeekStrip.svelte';
  import { watchQuery } from '../watch-query';
  import { calendarClock } from './calendar-clock';
  import { calendarApi, calendarEventLabels, isClosedTaskBlock, placementConflicts, type CalendarRange } from './calendar-contract';
  import '../ui/phone-pages.css';

  /** The phone calendar, from the approved artboard: a week strip, one day's hour grid, and a tray of tasks to give a time. */
  let { client, workspaceId, connectionCount, disabled = false, onOpenTask, onUnauthenticated, onWorkspaceUnavailable }: {
    client: ConvexClient; workspaceId: string; connectionCount?: number; disabled?: boolean;
    onOpenTask: (publicId: string) => void; onUnauthenticated: () => void; onWorkspaceUnavailable: () => void;
  } = $props();

  const hourHeight = 52;
  /** A task without an estimate gets a half-hour block. */
  const defaultMinutes = 30;
  let timezone = $state('');
  let now = $state(Date.now());
  /** The shown day; empty until the planner's time zone is known. */
  let selected = $state('');
  let range = $state.raw<{ weekStart: string; value: CalendarRange }>();
  let dayTasks = $state.raw<{ localDate: string; tasks: BoardTask[] }>();
  /** The task waiting for a time, and the time typed for it. */
  let picked = $state<string>();
  let startTime = $state('');
  /** The time block whose actions are showing. */
  let chosen = $state<string>();
  /** Remove was tapped for that block, and waits for a second tap. */
  let confirmingRemove = $state(false);
  let removeButton = $state<HTMLButtonElement>();
  let keepButton = $state<HTMLButtonElement>();
  let saving = $state(false);
  let readError = $state('');
  let toast = $state<{ message: string; tone?: 'error'; key: number }>();
  let toastKey = 0;
  let denied = false;

  const offline = $derived(connectionCount === undefined);
  const locked = $derived(disabled || offline || saving);
  const today = $derived(timezone ? localDate(now, timezone) : '');
  const week = $derived(weekOf(selected));
  const zoned = $derived(timezone ? calendarClock(timezone) : undefined);
  const timeFormat = $derived(new Intl.DateTimeFormat(undefined, { timeZone: timezone || 'UTC', hour: 'numeric', minute: '2-digit' }));
  const monthFormat = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'long', year: 'numeric' });
  const dayFormat = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' });
  const hourFormat = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', hour: 'numeric' });
  const at = (date: string) => new Date(date + 'T12:00:00Z');
  const clock = (instant: number) => cardClock(timeFormat, instant);
  /** "9:30 – 11:00" under an entry, as the artboard writes it; the hour labels beside the grid say am or pm. */
  const span = (item: { startAt: number; endAt: number }) => `${bareClock(timeFormat, item.startAt)} – ${bareClock(timeFormat, item.endAt)}`;

  onMount(() => {
    const timer = window.setInterval(() => { now = Date.now(); }, 60_000);
    return () => window.clearInterval(timer);
  });

  function notify(message: string, tone: 'error' | undefined = undefined) {
    toast = { message, tone, key: ++toastKey };
  }

  function refuse(error: unknown) {
    const code = errorCode(error);
    if (code === 'UNAUTHENTICATED') onUnauthenticated();
    else if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') onWorkspaceUnavailable();
    else return false;
    return true;
  }

  function watch<Query extends FunctionReference<'query'>>(query: Query, args: FunctionArgs<Query>,
    receive: (value: FunctionReturnType<Query>) => void, label: string) {
    let active = true;
    const stop = watchQuery(client, query, args, value => {
      if (!active || denied) return;
      readError = '';
      receive(value);
    }, error => {
      if (!active || denied) return;
      if (refuse(error)) denied = true;
      else readError = `Could not load ${label}.`;
    });
    return () => { active = false; stop(); };
  }

  $effect(() => watch(queries.preferences, { workspaceId }, value => { timezone = value.timezone; }, 'planning preferences'));
  $effect(() => { if (!selected && today) selected = today; });

  $effect(() => {
    const weekStart = week[0];
    if (!weekStart || !timezone) return;
    // One read covers the week: the strip's dots and the shown day.
    return watch(calendarApi.list, { workspaceId, localDate: weekStart, view: 'week', timezone },
      value => { range = { weekStart, value }; }, 'the calendar');
  });

  $effect(() => {
    const day = selected;
    if (!day) return;
    // Today's column also lists carried-over, due and follow-up work, as the Today board does.
    return watch(boardQueries.board, { workspaceId, from: day, days: 1, ...(timezone && day === today ? { today: { localDate: day, timezone } } : {}) },
      value => { dayTasks = { localDate: day, tasks: value.columns[0]?.tasks ?? [] }; }, 'tasks for this day');
  });

  const current = $derived(range && range.weekStart === week[0] ? range.value : undefined);
  const marked = $derived(new Set([...(current?.blocks ?? []), ...(current?.events ?? [])].map(item => item.localDate)));

  /** Hours since local midnight of the shown day, clamped to that day. */
  function hoursIn(instant: number) {
    if (!zoned) return 0;
    const local = zoned.input(instant);
    const day = local.slice(0, 10);
    if (day < selected) return 0;
    if (day > selected) return 24;
    return Number(local.slice(11, 13)) + Number(local.slice(14, 16)) / 60;
  }

  const allDay = $derived((current?.events ?? []).filter(event => event.allDay && hoursIn(event.endAt) > 0 && hoursIn(event.startAt) < 24));
  const timeline = $derived.by(() => {
    if (!current) return [];
    const items = [
      ...current.blocks.map(block => ({ key: 'block-' + block.publicId, publicId: block.publicId, revision: block.revision,
        startAt: block.startAt, endAt: block.endAt, label: block.title || block.taskTitle || 'Reserved time',
        detail: block.taskPublicId ? 'Time block' : 'Reserved', kind: 'block' as const, taskPublicId: block.taskPublicId,
        // The workspace refuses to remove a locked block, or the block of a finished task.
        held: isClosedTaskBlock(block) ? 'closed' as const : block.locked ? 'locked' as const : undefined })),
      ...current.events.filter(event => !event.allDay).map(event => {
        const { label, statusLabel } = calendarEventLabels(event);
        const anonymous = event.availability === 'busy' && !event.title;
        return { key: 'event-' + event.publicId, publicId: event.publicId, revision: event.revision, startAt: event.startAt, endAt: event.endAt,
          label, detail: anonymous ? 'Private meeting' : statusLabel ?? 'Meeting', kind: anonymous ? 'busy' as const : 'event' as const,
          taskPublicId: undefined, held: undefined };
      }),
    ].map(item => {
      const start = hoursIn(item.startAt);
      return { ...item, start, end: Math.max(start + 0.25, hoursIn(item.endAt)), lane: 0, lanes: 1 };
    }).filter(item => hoursIn(item.endAt) > 0 && item.start < 24 && hoursIn(item.endAt) > item.start - 0.001)
      .sort((a, b) => a.start - b.start || a.key.localeCompare(b.key));
    // Overlapping items share the width of their cluster.
    let cluster: typeof items = [];
    let clusterEnd = -1;
    const close = () => {
      const lanes = Math.max(1, ...cluster.map(item => item.lane + 1));
      cluster.forEach(item => { item.lanes = lanes; });
      cluster = [];
    };
    for (const item of items) {
      if (item.start >= clusterEnd) close();
      const taken = new Set(cluster.filter(other => other.end > item.start).map(other => other.lane));
      let lane = 0;
      while (taken.has(lane)) lane++;
      item.lane = lane;
      cluster.push(item);
      clusterEnd = Math.max(clusterEnd, item.end);
    }
    close();
    return items;
  });
  const hours = $derived.by(() => {
    const first = Math.max(0, Math.min(8, ...timeline.map(item => Math.floor(item.start))));
    const last = Math.min(24, Math.max(18, ...timeline.map(item => Math.ceil(item.end))));
    return { first, last, marks: Array.from({ length: last - first + 1 }, (_, index) => first + index) };
  });
  const nowHours = $derived(selected && selected === today ? hoursIn(now) : undefined);

  /** Open tasks of the shown day that have no time yet. */
  const tray = $derived.by(() => {
    if (!dayTasks || dayTasks.localDate !== selected) return [];
    const blocked = new Set(timeline.filter(item => item.kind === 'block').map(item => item.taskPublicId));
    return dayTasks.tasks.filter(task => task.status !== 'done' && !blocked.has(task.publicId));
  });
  const openCount = $derived(dayTasks && dayTasks.localDate === selected ? dayTasks.tasks.filter(task => task.status !== 'done').length : 0);
  const pickedTask = $derived(tray.find(task => task.publicId === picked));
  const chosenBlock = $derived(timeline.find(item => item.kind === 'block' && item.publicId === chosen));
  $effect(() => { if (picked && !pickedTask) picked = undefined; });
  $effect(() => { if (chosen && !chosenBlock) chosen = undefined; });
  // The question belongs to one block: choosing another, or closing the tray, withdraws it.
  $effect(() => {
    void chosen;
    confirmingRemove = false;
  });

  function select(date: string) {
    selected = date;
    picked = undefined;
    chosen = undefined;
  }

  function pick(task: BoardTask) {
    chosen = undefined;
    if (picked === task.publicId) { picked = undefined; return; }
    picked = task.publicId;
    // Offer the next quarter hour today, or the start of the grid on another day.
    const next = selected === today ? Math.min(23.75, Math.ceil(hoursIn(now) * 4) / 4) : hours.first;
    startTime = `${String(Math.floor(next)).padStart(2, '0')}:${String(Math.round(next % 1 * 60)).padStart(2, '0')}`;
  }

  async function block(task: BoardTask, minutes: number) {
    if (locked || !zoned || !timezone) return;
    const local = `${selected}T${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
    // A start inside a daylight-saving gap moves to the first valid instant after it.
    const startAt = zoned.resolve(local, true);
    if (startAt === undefined) return;
    const endAt = startAt + (task.estimateMinutes || defaultMinutes) * 60_000;
    const span = `${clock(startAt)}–${clock(endAt)}`;
    saving = true;
    try {
      await client.mutation(calendarApi.block, { workspaceId, operationId: crypto.randomUUID(),
        command: { kind: 'block.create', publicId: crypto.randomUUID(), startAt, endAt, timezone, taskPublicId: task.publicId } });
      picked = undefined;
      notify(`Blocked ${span} for “${task.title}”`);
    } catch (error) {
      const [conflict] = placementConflicts(error);
      if (refuse(error)) return;
      if (conflict) notify(`${span} overlaps ${conflict.title ? `“${conflict.title}”` : 'busy time'}. Choose a free time.`, 'error');
      else notify(`Could not block time for “${task.title}”.`, 'error');
    } finally {
      saving = false;
    }
  }

  /** A tap on the grid gives the picked task that time, to the nearest quarter hour. */
  function tapGrid(event: MouseEvent) {
    if (!pickedTask || (event.target as HTMLElement).closest('.kp-cal-event')) return;
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const length = (pickedTask.estimateMinutes || defaultMinutes) / 60;
    const tapped = hours.first + (event.clientY - box.top) / hourHeight;
    const start = Math.min(Math.max(hours.first, 24 - length), Math.max(hours.first, Math.floor(tapped * 4) / 4));
    void block(pickedTask, Math.round(start * 60));
  }

  function blockAtTypedTime() {
    const match = /^(\d{2}):(\d{2})$/.exec(startTime);
    if (pickedTask && match) void block(pickedTask, Number(match[1]) * 60 + Number(match[2]));
  }

  /** Asks before removing, or takes the question back. The tapped button is replaced, so focus moves to what took its place. */
  function askRemove(ask: boolean) {
    confirmingRemove = ask;
    void tick().then(() => (ask ? keepButton : removeButton)?.focus());
  }

  async function remove(item: { publicId: string; revision: number; label: string }) {
    if (locked) return;
    saving = true;
    try {
      await client.mutation(calendarApi.block, { workspaceId, operationId: crypto.randomUUID(),
        command: { kind: 'block.remove', publicId: item.publicId, expectedRevision: item.revision } });
      chosen = undefined;
      notify(`Removed the time block for “${item.label}”`);
    } catch (error) {
      if (refuse(error)) return;
      confirmingRemove = false;
      const code = errorCode(error);
      notify(code === 'BLOCK_LOCKED' ? 'This time block is locked. Unlock it on the desktop calendar to remove it.'
        : code === 'TASK_CLOSED' ? 'This time block stays as a record of its finished task.'
        : 'Could not remove the time block. It may have changed on another device.', 'error');
    } finally {
      saving = false;
    }
  }
</script>

<section class="kp kp-cal" aria-labelledby="calendar-heading">
  <header class="kp-head">
    <div class="kp-title">
      <h1 id="calendar-heading" tabindex="-1">Calendar</h1>
      <p>{selected ? monthFormat.format(at(selected)) : ' '}</p>
    </div>
    {#if selected && selected !== today}<button class="kp-sm" disabled={!today} onclick={() => select(today)}>Today</button>{/if}
    <button class="kp-iconbtn" aria-label="Previous week" disabled={!selected} onclick={() => select(addDays(selected, -7))}><Icon name="left" /></button>
    <button class="kp-iconbtn" aria-label="Next week" disabled={!selected} onclick={() => select(addDays(selected, 7))}><Icon name="right" /></button>
  </header>

  {#if selected}
    <WeekStrip {selected} {today} {marked} label="Days of this week" markedLabel="has meetings or time blocks" onSelect={select} />
  {/if}

  {#if readError}<p class="kp-error" role="alert">{readError}</p>{/if}
  {#if current?.outlookMayBeStale}<p class="kp-note" role="status">Outlook may be out of date for this week.</p>{/if}

  {#if !selected || !current}
    {#if !readError}<p class="kp-empty" role="status">{offline ? 'Offline. The calendar loads when you reconnect.' : 'Loading calendar…'}</p>{/if}
  {:else}
    {#if allDay.length}
      <ul class="kp-cal-allday" aria-label="All day">
        {#each allDay as event (event.publicId)}<li>{calendarEventLabels(event).label}</li>{/each}
      </ul>
    {/if}
    <!-- Tapping the grid is a pointer shortcut; the Start time field below does the same from the keyboard. -->
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
    <div class="kp-cal-grid" class:kp-cal-target={!!pickedTask} role="group" aria-label={`Schedule for ${dayFormat.format(at(selected))}`}
      style:block-size={`${(hours.last - hours.first) * hourHeight}px`} onclick={tapGrid}>
      {#each hours.marks as hour (hour)}
        <div class="kp-cal-hour" style:inset-block-start={`${(hour - hours.first) * hourHeight}px`} aria-hidden="true">
          <span>{hourFormat.format(Date.UTC(2000, 0, 1, hour % 24)).toLowerCase()}</span>
        </div>
      {/each}
      <ul class="kp-cal-items">
        {#each timeline as item (item.key)}
          {@const style = `inset-block-start: ${(item.start - hours.first) * hourHeight + 1}px; block-size: ${Math.max(22, (item.end - item.start) * hourHeight - 2)}px; inset-inline-start: calc(52px + (100% - 52px) * ${item.lane / item.lanes}); inline-size: calc((100% - 52px) / ${item.lanes} - ${item.lanes > 1 ? 2 : 0}px)`}
          <li class="kp-cal-event" data-kind={item.kind} data-chosen={item.publicId === chosen || undefined} {style}>
            {#if item.kind === 'block'}
              <button aria-pressed={item.publicId === chosen} onclick={() => { picked = undefined; chosen = chosen === item.publicId ? undefined : item.publicId; }}>
                <b>{item.label}</b>{#if item.end - item.start >= 0.6}<small>{span(item)} · {item.detail}</small>{/if}
                <span class="kp-sr">{clock(item.startAt)} to {clock(item.endAt)}, {item.detail}</span>
              </button>
            {:else}
              <b>{item.label}</b>{#if item.end - item.start >= 0.6}<small>{span(item)} · {item.detail}</small>{/if}
              <span class="kp-sr">{clock(item.startAt)} to {clock(item.endAt)}, {item.detail}</span>
            {/if}
          </li>
        {/each}
      </ul>
      {#if nowHours !== undefined && nowHours >= hours.first && nowHours <= hours.last}
        <div class="kp-cal-now" style:inset-block-start={`${(nowHours - hours.first) * hourHeight}px`} role="img" aria-label={`Now, ${clock(now)}`}></div>
      {/if}
    </div>
    {#if !timeline.length && !allDay.length}<p class="kp-empty">Nothing scheduled.</p>{/if}

    <!-- The tray stays in reach above the bottom bar while the grid scrolls. -->
    <section class="kp-cal-tray" aria-label="To schedule">
      {#if chosenBlock}
        <div class="kp-cal-trayhead"><span class="kp-cal-traytitle">{chosenBlock.label}</span><span>{clock(chosenBlock.startAt)} – {clock(chosenBlock.endAt)}</span></div>
        {#if confirmingRemove}
          <div class="kp-cal-actions" role="group" aria-label="Remove time block">
            <p class="kp-cal-line">Remove this time block?</p>
            <button class="kp-sm kp-cal-danger" disabled={locked} onclick={() => remove(chosenBlock)}>Remove</button>
            <button class="kp-sm" bind:this={keepButton} onclick={() => askRemove(false)}>Cancel</button>
          </div>
        {:else}
          <div class="kp-cal-actions">
            {#if chosenBlock.held}
              <p class="kp-cal-line">{chosenBlock.held === 'locked' ? 'Locked on the desktop calendar, so it cannot be removed here.'
                : 'Its task is finished, so this time block stays as a record.'}</p>
            {/if}
            {#if chosenBlock.taskPublicId}
              {@const taskPublicId = chosenBlock.taskPublicId}
              <button class="kp-sm" onclick={() => onOpenTask(taskPublicId)}>Open task</button>
            {/if}
            {#if !chosenBlock.held}
              <button class="kp-sm" bind:this={removeButton} disabled={locked} onclick={() => askRemove(true)}>Remove time block</button>
            {/if}
            <button class="kp-sm" onclick={() => { chosen = undefined; }}>Close</button>
          </div>
        {/if}
      {:else if pickedTask}
        <div class="kp-cal-trayhead"><span class="kp-cal-traytitle">{pickedTask.title}</span><span>Tap a time, or set one</span></div>
        <form class="kp-cal-actions" onsubmit={event => { event.preventDefault(); blockAtTypedTime(); }}>
          <label class="kp-cal-time"><span class="kp-sr">Start time</span><input type="time" step="900" required bind:value={startTime} disabled={locked} /></label>
          <button class="kp-sm kp-sm-primary" disabled={locked}>Block {formatMinutes(pickedTask.estimateMinutes || defaultMinutes)}</button>
          <button type="button" class="kp-sm" onclick={() => { picked = undefined; }}>Cancel</button>
        </form>
      {:else}
        <div class="kp-cal-trayhead"><span class="kp-cal-traytitle">To schedule</span><span>{tray.length ? 'Tap a task, then a time' : openCount ? 'Every task for this day has a time' : 'No open tasks planned for this day'}</span></div>
        {#if tray.length}
          <ul class="kp-cal-picks">
            {#each tray as task (task.publicId)}
              <li><button class="kp-cal-pick" data-quick-task={task.publicId} disabled={locked} onclick={() => pick(task)}><span>{task.title}</span>{#if task.estimateMinutes}<span
                class="kp-cal-dur"><span aria-hidden="true">{formatMinutes(task.estimateMinutes)}</span><span class="kp-sr">, {spokenMinutes(task.estimateMinutes)}</span></span>{/if}</button></li>
            {/each}
          </ul>
        {/if}
      {/if}
    </section>
  {/if}

  {#if toast}
    {#key toast.key}
      <Toast message={toast.message} tone={toast.tone} onDismiss={() => { toast = undefined; }} />
    {/key}
  {/if}
</section>

<style>
  .kp-cal { min-block-size: calc(100dvh - 120px); }
  .kp-cal-allday { display: flex; flex-wrap: wrap; gap: 6px; margin: 0; padding: 0; list-style: none; }
  .kp-cal-allday li { padding: 2px 8px; border-radius: 4px; background: var(--planner-hover); font-size: 12px; overflow-wrap: anywhere; }
  .kp-cal-grid { position: relative; margin: 16px 0 16px -8px; }
  .kp-cal-target { cursor: copy; }
  .kp-cal-hour { position: absolute; inset-inline: 0; display: flex; gap: 8px; align-items: flex-start; pointer-events: none; }
  .kp-cal-hour span { inline-size: 40px; text-align: end; color: var(--planner-text-muted); font-size: 11px; line-height: 12px; transform: translateY(-6px); }
  .kp-cal-hour::after { content: ''; flex: 1; border-block-start: 1px solid var(--kp-faint); }
  .kp-cal-items { margin: 0; padding: 0; list-style: none; }
  .kp-cal-event { position: absolute; box-sizing: border-box; overflow: hidden; padding: 3px 8px; border-inline-start: 3px solid var(--planner-progress);
    border-radius: 6px; background: light-dark(#e4eefc, #1c2a3f); font-size: 13px; line-height: 18px; }
  .kp-cal-event[data-kind='block'] { padding: 0; border-color: var(--planner-accent); background: var(--planner-surface-active); }
  .kp-cal-event[data-kind='busy'] { border-color: var(--planner-text-muted); color: var(--planner-text-secondary);
    background: repeating-linear-gradient(135deg, var(--planner-hover) 0 6px, transparent 6px 12px); }
  .kp-cal-event[data-chosen] { outline: 2px solid var(--planner-accent); outline-offset: 1px; }
  .kp-cal-event b { display: block; font-weight: 400; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .kp-cal-event small { display: block; color: var(--planner-text-secondary); font-size: 11px; line-height: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .kp-cal-event button { display: block; inline-size: 100%; block-size: 100%; min-block-size: 0; padding: 3px 8px; border: 0; border-radius: 0;
    background: transparent; font-weight: 400; text-align: start; cursor: pointer; }
  .kp-cal-now { position: absolute; inset-inline: 48px 0; block-size: 2px; background: var(--planner-error); pointer-events: none; }
  .kp-cal-now::before { content: ''; position: absolute; inset-inline-start: -4px; inset-block-start: -4px; inline-size: 10px; block-size: 10px;
    border-radius: 50%; background: var(--planner-error); }

  .kp-cal-tray { position: sticky; inset-block-end: 0; z-index: 2; display: flex; flex-direction: column; gap: 8px; margin: auto -16px -32px;
    padding: 8px 16px 12px; border-block-start: 1px solid color-mix(in srgb, var(--planner-border) 70%, transparent); background: var(--planner-background); }
  .kp-cal-trayhead { display: flex; align-items: baseline; gap: 8px; min-inline-size: 0; color: var(--planner-text-muted); font-size: 12px; }
  .kp-cal-traytitle { flex: 0 1 auto; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; letter-spacing: 0.02em; }
  /* Keep absolutely positioned screen-reader durations inside the scrolling task list. */
  .kp-cal-picks { position: relative; display: flex; gap: 8px; margin: 0 -16px; padding: 2px 16px; list-style: none;
    overflow-x: auto; overscroll-behavior-x: contain; scrollbar-width: none; }
  .kp-cal-pick { display: flex; align-items: center; gap: 10px; block-size: 44px; min-block-size: 44px; padding: 0 12px; border: 0; border-radius: 10px;
    background: var(--kp-card); box-shadow: var(--kp-shadow); color: var(--planner-text); font-weight: 400; white-space: nowrap; cursor: pointer; }
  .kp-cal-dur { padding: 0 6px; border-radius: 4px; background: var(--planner-hover); color: var(--planner-text-secondary); font-size: 11px; font-weight: 600; line-height: 18px; }
  .kp-cal-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 8px; }
  .kp-cal-line { flex: 1 0 100%; margin: 0; color: var(--planner-text-secondary); font-size: 13px; }
  .kp-cal-danger:enabled { color: var(--planner-error); }
  .kp-cal-time input { block-size: 36px; min-block-size: 36px; padding: 0 8px; border: 1px solid var(--planner-border); border-radius: 8px; background: transparent; }
</style>
