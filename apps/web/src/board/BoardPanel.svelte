<script lang="ts">
  import { hasVisibleTags } from '../tags/tags.svelte';
  import { onMount } from 'svelte';
  import type { ConvexClient } from 'convex/browser';
  import type { FunctionArgs, FunctionReference, FunctionReturnType } from 'convex/server';
  import { errorCode } from '../contracts';
  import { calendarClock } from '../calendar/calendar-clock';
  import { calendarEventLabels, eventSource } from '../calendar/calendar-contract';
  import { queries, type Schedule } from '../overview/queries';
  import { pullRequestLane, pullRequestLanes, pullRequestQueries, type TrackedPullRequest } from '../pull-requests/contract';
  import { remindersApi, type Reminder } from '../reminders/reminder-contract';
  import { reminderHref } from '../planner-route';
  import { settingsPage } from '../settings/settings-page.svelte';
  import AgentPlanReview from '../settings/AgentPlanReview.svelte';
  import NextUp from '../dot/NextUp.svelte';
  import { backLayer } from '../ui/back-layer.svelte';
  import { sheetDrag } from '../ui/gestures';
  import Icon from '../ui/Icon.svelte';
  import type { IconName } from '../ui/icons';
  import TagChips from '../tags/TagChips.svelte';
  import { tagsApi } from '../tags/tags.svelte';
  import { watchQuery } from '../watch-query';
  import {
    bareClock, boardPanelLabels, boardPanels, boardQueries, durationLabel, formatMinutes, spokenMinutes, type BacklogTask, type BoardPanel,
  } from './board-contract';

  let {
    client, workspaceId, connectionCount, disabled = false, phone = false, timezone, localDate, dayLabel, dayTitle, panel, inboxCount, planning, tag = '',
    dragging, onPanel, onPlan, onOpenTask, onDragStart, onDragEnd, onTimeBlock, onUnauthenticated, onWorkspaceUnavailable,
  }: {
    client: ConvexClient; workspaceId: string; connectionCount?: number; disabled?: boolean;
    /** Phones show one panel at a time as a bottom sheet: the schedule or the backlog. */
    phone?: boolean;
    /** The tag the Board shows (its lower-case name), or '' for every task. The backlog then lists only tasks with it. */
    tag?: string;
    /** The planner time zone; empty until preferences load. */
    timezone: string;
    /** The day the calendar shows and backlog items are planned for. */
    localDate: string;
    /** In-sentence day name ("today", "Mon, Dec 7") and its heading form ("Today", "Monday"). */
    dayLabel: string; dayTitle: string;
    panel: BoardPanel; inboxCount?: string;
    /** The task being planned from the backlog, while its save is in flight. */
    planning?: string;
    onPanel: (panel: BoardPanel) => void;
    onPlan: (task: BacklogTask) => void;
    onOpenTask: (publicId: string) => void;
    onDragStart: (event: DragEvent, task: BacklogTask) => void; onDragEnd: () => void;
    /** The task being dragged anywhere on the board, which the calendar accepts as a time block. */
    dragging?: { title: string; minutes: number };
    /** Reserve time for the dragged task, starting at this instant on the shown day. */
    onTimeBlock: (startAt: number) => void;
    onUnauthenticated: () => void; onWorkspaceUnavailable: () => void;
  } = $props();

  const icons: Record<BoardPanel, IconName> = {
    calendar: 'calendar', backlog: 'inbox', pullRequests: 'github', reminders: 'reminder', dot: 'spark',
  };
  const hourHeight = 52;
  let now = $state(Date.now());
  let schedule = $state<Schedule>();
  let inbox = $state<BacklogTask[]>();
  let inboxMore = $state(false);
  let waiting = $state<BacklogTask[]>();
  let pullRequests = $state<TrackedPullRequest[]>();
  let sheetOpen = $state(false);
  // The selected tab is saved across launches. On phones it can belong to a closed sheet.
  const openPanel = $derived(!phone || sheetOpen ? panel : undefined);
  let reminders = $state<{ items: Reminder[]; partial: boolean }>();
  let errors = $state<Partial<Record<BoardPanel, string>>>({});
  let denied = $state(false);
  const zoned = $derived(timezone ? calendarClock(timezone) : undefined);
  const timeFormat = $derived(new Intl.DateTimeFormat(undefined, { timeZone: timezone || 'UTC', hour: 'numeric', minute: '2-digit' }));
  const dayTimeFormat = $derived(new Intl.DateTimeFormat(undefined, {
    timeZone: timezone || 'UTC', weekday: 'short', hour: 'numeric', minute: '2-digit' }));

  onMount(() => {
    const timer = window.setInterval(() => { now = Date.now(); }, 60_000);
    return () => window.clearInterval(timer);
  });

  function watch<Query extends FunctionReference<'query'>>(query: Query, args: FunctionArgs<Query>, tab: BoardPanel,
    receive: (value: FunctionReturnType<Query>) => void) {
    let active = true;
    delete errors[tab];
    const stop = watchQuery(client, query, args, value => {
      if (!active || denied) return;
      delete errors[tab];
      receive(value);
    }, error => {
      if (!active || denied) return;
      const code = errorCode(error);
      if (code === 'UNAUTHENTICATED' || code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') {
        denied = true;
        if (code === 'UNAUTHENTICATED') onUnauthenticated();
        else onWorkspaceUnavailable();
      } else errors[tab] = `Could not load ${boardPanelLabels[tab].toLowerCase()}.`;
    // Display-only reads may already be live in the shell or the Board.
    }, { showCached: true });
    return () => { active = false; stop(); };
  }

  $effect(() => {
    schedule = undefined;
    if (openPanel !== 'calendar' || !timezone || !localDate) return;
    return watch(queries.schedule, { workspaceId, localDate, timezone, view: 'day' }, 'calendar', value => { schedule = value; });
  });
  $effect(() => {
    inbox = undefined;
    waiting = undefined;
    if (openPanel !== 'backlog') return;
    if (tag) {
      return watch(tagsApi.tagged, { workspaceId, tag }, 'backlog', value => {
        inbox = value.inbox; waiting = value.waiting; inboxMore = value.partial;
      });
    }
    const stopInbox = watch(boardQueries.backlog, { workspaceId, filter: { kind: 'backlog', status: 'inbox' },
      paginationOpts: { cursor: null, numItems: 25 } }, 'backlog', value => { inbox = value.page; inboxMore = !value.isDone; });
    const stopWaiting = watch(boardQueries.backlog, { workspaceId, filter: { kind: 'backlog', status: 'waiting' },
      paginationOpts: { cursor: null, numItems: 10 } }, 'backlog', value => { waiting = value.page; });
    return () => { stopInbox(); stopWaiting(); };
  });
  $effect(() => {
    pullRequests = undefined;
    if (openPanel !== 'pullRequests') return;
    return watch(pullRequestQueries.list, { workspaceId, paginationOpts: { cursor: null, numItems: 50 } }, 'pullRequests',
      value => { pullRequests = value.page; });
  });
  $effect(() => {
    reminders = undefined;
    if (openPanel !== 'reminders') return;
    // Re-read on the minute so reminders cross into "due" without a reload.
    const asOf = Math.floor(now / 60_000) * 60_000 + 59_999;
    return watch(remindersApi.due, { workspaceId, asOf, limit: 20 }, 'reminders', value => { reminders = value; });
  });

  /** Hours since local midnight of the shown day, clamped to that day. */
  function hoursIn(instant: number) {
    if (!zoned) return 0;
    const local = zoned.input(instant);
    const day = local.slice(0, 10);
    if (day < localDate) return 0;
    if (day > localDate) return 24;
    return Number(local.slice(11, 13)) + Number(local.slice(14, 16)) / 60;
  }

  const timeline = $derived.by(() => {
    if (!schedule) return [];
    const items = [
      ...schedule.blocks.map(block => ({ key: 'block-' + block.publicId, startAt: block.startAt, endAt: block.endAt,
        label: block.title || block.taskTitle || 'Reserved time', detail: block.taskPublicId ? 'Time block' : 'Reserved',
        kind: 'block' as const, taskPublicId: block.taskPublicId, allDay: false })),
      ...schedule.events.map(event => {
        const { label, statusLabel } = calendarEventLabels(event);
        return { key: 'event-' + event.publicId, startAt: event.startAt, endAt: event.endAt, label,
          detail: statusLabel ?? 'Meeting', kind: event.availability === 'busy' && !event.title ? 'busy' as const : 'event' as const,
          taskPublicId: undefined, allDay: event.allDay };
      }),
    ].sort((a, b) => a.startAt - b.startAt || a.key.localeCompare(b.key));
    // Overlapping items share the width of their cluster.
    const placed = items.filter(item => !item.allDay).map(item => {
      const start = hoursIn(item.startAt);
      return { ...item, start, end: Math.max(start + 0.25, hoursIn(item.endAt)), lane: 0, lanes: 1 };
    });
    let cluster: typeof placed = [];
    let clusterEnd = -1;
    const close = () => {
      const lanes = Math.max(1, ...cluster.map(item => item.lane + 1));
      cluster.forEach(item => { item.lanes = lanes; });
      cluster = [];
    };
    for (const item of placed) {
      if (item.start >= clusterEnd) close();
      const busy = new Set(cluster.filter(other => other.end > item.start).map(other => other.lane));
      let lane = 0;
      while (busy.has(lane)) lane++;
      item.lane = lane;
      cluster.push(item);
      clusterEnd = Math.max(clusterEnd, item.end);
    }
    close();
    return placed;
  });
  const allDay = $derived(schedule?.events.filter(event => event.allDay) ?? []);
  const hourRange = $derived.by(() => {
    const first = Math.max(0, Math.min(8, ...timeline.map(item => Math.floor(item.start))));
    const last = Math.min(24, Math.max(18, ...timeline.map(item => Math.ceil(item.end))));
    return { first, hours: Array.from({ length: last - first + 1 }, (_, index) => first + index) };
  });
  /** Where a dragged task would start, in hours since the shown day's midnight, snapped to 15 minutes. */
  let dropHours = $state<number>();
  $effect(() => { if (!dragging) dropHours = undefined; });

  function dropTarget(event: DragEvent) {
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const last = hourRange.hours[hourRange.hours.length - 1];
    const latest = Math.max(hourRange.first, last - (dragging?.minutes ?? 0) / 60);
    const hours = hourRange.first + (event.clientY - box.top) / hourHeight;
    return Math.min(latest, Math.max(hourRange.first, Math.round(hours * 4) / 4));
  }

  function overTimeline(event: DragEvent) {
    if (!dragging || disabled || !zoned) return;
    event.preventDefault();
    // Cards allow only "move"; any other effect would cancel the drop.
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    dropHours = dropTarget(event);
  }

  function leaveTimeline(event: DragEvent) {
    const next = event.relatedTarget as Node | null;
    if (!next || !(event.currentTarget as HTMLElement).contains(next)) dropHours = undefined;
  }

  function dropOnTimeline(event: DragEvent) {
    if (!dragging || disabled || !zoned) return;
    event.preventDefault();
    const hours = dropTarget(event);
    dropHours = undefined;
    const minutes = Math.round(hours * 60);
    const local = `${localDate}T${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
    // A start inside a daylight-saving gap moves to the first valid instant after it.
    const startAt = minutes < 24 * 60 ? zoned.resolve(local, true) : undefined;
    if (startAt !== undefined) onTimeBlock(startAt);
  }

  function clockLabel(hours: number) {
    const minutes = Math.round(hours * 60) % (24 * 60);
    return hourLabel.format(Date.UTC(2000, 0, 1, Math.floor(minutes / 60), minutes % 60));
  }

  const nowHours = $derived(zoned && zoned.date(now) === localDate ? hoursIn(now) : undefined);
  const hourLabel = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' });
  const hourOnlyLabel = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', hour: 'numeric' });

  // Nearest to merging first: in a narrow panel the PRs to land come before the ones still being written.
  const prGroups = $derived.by(() => {
    if (!pullRequests) return [];
    const unverified = pullRequests.filter(row => row.verification !== 'verified');
    return [
      ...[...pullRequestLanes].reverse().map(lane => ({ key: lane.key, label: lane.title,
        rows: pullRequests!.filter(row => pullRequestLane(row) === lane.key) })),
      { key: 'unverified', label: 'No live status', rows: unverified },
    ].filter(group => group.rows.length);
  });

  function prStatus(row: TrackedPullRequest) {
    if (row.verification !== 'verified') return { text: 'Status unavailable', tone: 'muted' };
    const { followUp, checks, draft } = row.pullRequest;
    if (followUp === 'changes_requested') return { text: 'Changes requested', tone: 'error' };
    if (followUp === 'checks_failed') return { text: 'Checks failing', tone: 'error' };
    if (draft) return { text: 'Draft', tone: 'muted' };
    if (followUp === 'review_required') return { text: 'Review required', tone: 'warning' };
    if (checks === 'pending') return { text: 'Checks running', tone: 'progress' };
    if (checks === 'passed') return { text: 'Checks passing', tone: 'success' };
    return { text: 'Open', tone: 'muted' };
  }

  function reminderTime(reminder: Reminder) {
    const at = reminder.snoozeUntil ?? reminder.occurrence?.triggerAt ?? reminder.dueAt;
    const sameDay = zoned && zoned.date(at) === zoned.date(now);
    return (reminder.snoozeUntil ? 'Snoozed until ' : '') + (sameDay ? timeFormat.format(at) : dayTimeFormat.format(at));
  }

  function selectPanel(event: KeyboardEvent) {
    const forward = ['ArrowDown', 'ArrowRight'], back = ['ArrowUp', 'ArrowLeft'];
    if (![...forward, ...back, 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = boardPanels.indexOf(panel);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? boardPanels.length - 1
      : (index + (forward.includes(event.key) ? 1 : boardPanels.length - 1)) % boardPanels.length;
    onPanel(boardPanels[next]);
    document.getElementById(`board-tab-${boardPanels[next]}`)?.focus();
  }
  const sheetDay = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
  /** The phone schedule: the day's meetings and time blocks as a plain list in time order, all-day entries first. */
  const agenda = $derived.by(() => {
    if (!schedule) return [];
    const minutes = (item: { startAt: number; endAt: number }) => durationLabel((item.endAt - item.startAt) / 60_000);
    const rows = [
      ...schedule.blocks.map(block => ({ key: 'block-' + block.publicId, startAt: block.startAt, allDay: false, kind: 'block' as const,
        label: block.title || block.taskTitle || 'Reserved time', sub: `${block.taskPublicId ? 'Time block' : 'Reserved'} · ${minutes(block)}`,
        taskPublicId: block.taskPublicId })),
      ...schedule.events.map(event => {
        const { label, statusLabel } = calendarEventLabels(event);
        const anonymous = event.availability === 'busy' && !event.title;
        // Where it came from, then anything other than plain busy (tentative, free), then how long.
        const source = anonymous ? 'Private meeting' : eventSource(event) ?? 'Meeting';
        const parts = [source, event.availability === 'busy' ? undefined : statusLabel, event.allDay ? undefined : minutes(event)];
        return { key: 'event-' + event.publicId, startAt: event.startAt, allDay: event.allDay, kind: anonymous ? 'busy' as const : 'event' as const,
          label, sub: parts.filter(Boolean).join(' · '), taskPublicId: undefined };
      }),
    ];
    return rows.sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.startAt - b.startAt || a.key.localeCompare(b.key));
  });
  /** The desktop panel's day head: "WED" over "Dec 2". */
  const headDay = $derived.by(() => {
    if (!localDate) return undefined;
    const noon = new Date(localDate + 'T12:00:00Z');
    return {
      weekday: new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short' }).format(noon),
      date: new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'short', day: 'numeric' }).format(noon),
      spoken: new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }).format(noon),
    };
  });
  const sheetTitle = $derived(panel === 'calendar' && localDate
    ? `Schedule · ${sheetDay.format(new Date(localDate + 'T12:00:00Z'))}` : panel === 'calendar' ? 'Schedule' : boardPanelLabels[panel]);

  let sheet = $state<HTMLDialogElement>();
  let opener: HTMLElement | undefined;
  $effect(() => {
    if (!sheet) return;
    if (phone && sheetOpen && !sheet.open) sheet.showModal();
    else if ((!phone || !sheetOpen) && sheet.open) sheet.close();
  });
  // The back button closes the sheet before it leaves the Board.
  backLayer(() => phone && sheetOpen, () => sheet?.close());

  /** The task drawer opens beside the board, so the modal sheet must close first or it would cover the drawer. */
  function openTask(publicId: string) {
    if (sheet?.open) { opener = undefined; sheet.close(); }
    onOpenTask(publicId);
  }

  /** Phones: open the panel as a bottom sheet on this tab. Focus returns to the control that asked. */
  export function showSheet(id: BoardPanel) {
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    onPanel(id);
    sheetOpen = true;
  }

  function sheetClosed() {
    sheetOpen = false;
    opener?.focus();
  }

  /** A tap on the backdrop lands on the dialog element itself, outside its content box. */
  function sheetClick(event: MouseEvent) {
    if (event.target !== sheet) return;
    const box = sheet.getBoundingClientRect();
    if (event.clientY < box.top || event.clientY > box.bottom || event.clientX < box.left || event.clientX > box.right) sheet.close();
  }
</script>

{#snippet backlogItem(task: BacklogTask)}
  <li class="board-panel-item" data-quick-task={task.publicId} draggable={!disabled} ondragstart={event => onDragStart(event, task)} ondragend={onDragEnd}>
    <button class="board-panel-title" onclick={() => openTask(task.publicId)}>{task.title}</button>
    <div class="board-panel-meta">
      {#if task.status === 'waiting'}
        <span>{task.waitingPerson ? `Waiting on ${task.waitingPerson}` : 'Waiting'}</span>
        {#if task.followUpDate}<span>Follow up {task.followUpDate}</span>{/if}
      {/if}
      {#if task.estimateMinutes}<span><span aria-hidden="true">{formatMinutes(task.estimateMinutes)}</span><span
        class="board-sr">{spokenMinutes(task.estimateMinutes)}</span></span>{/if}
      {#if task.plannedDate}<span>Planned {task.plannedDate}</span>{/if}
      <TagChips tags={task.tags} />
    </div>
    {#if task.plannedDate !== localDate}
      <button class="board-small" disabled={disabled || planning === task.publicId || connectionCount === undefined}
        onclick={() => onPlan(task)} aria-label={`Plan “${task.title}” for ${dayLabel}`}>Plan for {dayLabel}</button>
    {/if}
  </li>
{/snippet}

{#snippet eventTime(startAt: number, endAt: number, detail: string)}
  <small><span aria-hidden="true">{bareClock(timeFormat, startAt)} – {bareClock(timeFormat, endAt)}</span><span
    class="board-sr">{timeFormat.format(startAt)} to {timeFormat.format(endAt)}</span> · {detail}</small>
{/snippet}

{#snippet content()}
  <div class="board-panel-body" role={phone ? undefined : 'tabpanel'} id="board-panel-content"
    aria-labelledby={phone ? undefined : `board-tab-${panel}`} tabindex="-1">
    {#if errors[panel]}<p class="board-panel-error" role="alert">{errors[panel]}</p>{/if}

    {#if panel === 'calendar'}
      <header class="board-panel-head board-panel-day">
        <!-- The mockup's day head: a small weekday over the date. Screen readers hear the day's name first. -->
        <h2><span class="board-sr">{dayTitle}{headDay ? ', ' : ''}</span>{#if headDay}<span class="board-panel-weekday" aria-hidden="true">{headDay.weekday}</span><span
          aria-hidden="true">{headDay.date}</span><span class="board-sr">{headDay.spoken}</span>{/if}</h2>
        <a class="board-panel-link" href="#/calendar">Open calendar</a>
      </header>
      {#if schedule?.outlookMayBeStale}<p class="board-panel-note" role="status">Outlook may be out of date for this day.</p>{/if}
      {#if !timezone || (!schedule && !errors.calendar)}
        <p class="board-panel-empty" role="status">Loading schedule…</p>
      {:else if schedule}
        {#if allDay.length}
          <ul class="board-allday" aria-label="All day">
            {#each allDay as event (event.publicId)}<li>{calendarEventLabels(event).label}</li>{/each}
          </ul>
        {/if}
        <!-- Dropping is a pointer shortcut; Calendar offers the same scheduling from the keyboard. -->
        <div class="board-timeline" class:board-timeline-target={!!dragging} role="group" aria-label={`Time on ${dayLabel}`}
          style:block-size={`${(hourRange.hours.length - 1) * hourHeight}px`}
          ondragover={overTimeline} ondragleave={leaveTimeline} ondrop={dropOnTimeline}>
          {#each hourRange.hours as hour (hour)}
            <div class="board-hour" style:inset-block-start={`${(hour - hourRange.first) * hourHeight}px`} aria-hidden="true">
              <span>{hourOnlyLabel.format(Date.UTC(2000, 0, 1, hour % 24)).toLowerCase()}</span>
            </div>
          {/each}
          <ul class="board-timeline-items" aria-label={`Schedule for ${dayLabel}`}>
            {#each timeline as item (item.key)}
              {@const style = `inset-block-start: ${(item.start - hourRange.first) * hourHeight}px; block-size: ${Math.max(20, (item.end - item.start) * hourHeight - 2)}px; inset-inline-start: calc(44px + (100% - 48px) * ${item.lane / item.lanes}); inline-size: calc((100% - 48px) / ${item.lanes} - 2px)`}
              <li class="board-event" data-kind={item.kind} {style}>
                {#if item.taskPublicId}
                  {@const taskPublicId = item.taskPublicId}
                  <button onclick={() => openTask(taskPublicId)}><b>{item.label}</b>{@render eventTime(item.startAt, item.endAt, item.detail)}</button>
                {:else}
                  <b>{item.label}</b>{@render eventTime(item.startAt, item.endAt, item.detail)}
                {/if}
              </li>
            {/each}
          </ul>
          {#if dragging && dropHours !== undefined}
            <div class="board-drop-ghost" aria-hidden="true" style:inset-block-start={`${(dropHours - hourRange.first) * hourHeight}px`}
              style:block-size={`${Math.max(20, dragging.minutes / 60 * hourHeight - 2)}px`}>
              <b>{dragging.title}</b><small>{clockLabel(dropHours)}–{clockLabel(dropHours + dragging.minutes / 60)}</small>
            </div>
          {/if}
          {#if nowHours !== undefined && nowHours >= hourRange.first && nowHours <= hourRange.hours[hourRange.hours.length - 1]}
            <div class="board-now" style:inset-block-start={`${(nowHours - hourRange.first) * hourHeight}px`} role="img"
              aria-label={`Now, ${timeFormat.format(now)}`}></div>
          {/if}
        </div>
        {#if !timeline.length && !allDay.length}<p class="board-panel-empty">Nothing scheduled.</p>{/if}
        <p class="board-panel-hint">Drag a card onto the grid to block time. Meetings are read-only; a striped block is a private meeting shown as Busy.</p>
      {/if}

    {:else if panel === 'backlog'}
      <header class="board-panel-head"><h2>Backlog</h2><a class="board-panel-link" href="#/inbox">Open inbox</a></header>
      <p class="board-panel-hint">Drag an item onto a day, or plan it for {dayLabel}.</p>
      {#if !inbox && !errors.backlog}<p class="board-panel-empty" role="status">Loading backlog…</p>{/if}
      {#if inbox}
        <h3 class="board-panel-group">Inbox</h3>
        {#if inbox.length}
          <ul class="board-panel-list">{#each inbox as task (task.publicId)}{@render backlogItem(task)}{/each}</ul>
          {#if inboxMore}<a class="board-panel-link" href="#/inbox">More in Inbox</a>{/if}
        {:else}<p class="board-panel-empty">{tag ? 'Nothing in the Inbox has this tag.' : 'Inbox is empty.'}</p>{/if}
      {/if}
      {#if waiting?.length}
        <h3 class="board-panel-group">Waiting</h3>
        <ul class="board-panel-list">{#each waiting as task (task.publicId)}{@render backlogItem(task)}{/each}</ul>
      {/if}

    {:else if panel === 'pullRequests'}
      <header class="board-panel-head"><h2>Pull requests</h2><a class="board-panel-link" href="#/pull-requests">All pull requests</a></header>
      {#if !pullRequests && !errors.pullRequests}<p class="board-panel-empty" role="status">Loading pull requests…</p>{/if}
      {#if pullRequests && !prGroups.length}<p class="board-panel-empty">No open pull requests are linked to your tasks.</p>{/if}
      {#each prGroups as group (group.key)}
        <h3 class="board-panel-group">{group.label}</h3>
        <ul class="board-panel-list">
          {#each group.rows as row (row.publicId)}
            {@const status = prStatus(row)}
            <li class="board-panel-item">
              <span class="board-panel-ref">{row.reference}</span>
              <span class="board-panel-title-text">{row.label || row.task.title}</span>
              <div class="board-panel-meta"><span data-tone={status.tone}>{status.text}</span></div>
              <div class="board-panel-actions">
                {#if row.canonicalUrl}<a class="board-small" href={row.canonicalUrl} target="_blank" rel="noopener noreferrer"
                  aria-label={`Open ${row.reference} on GitHub (opens in a new tab)`}>Open</a>{/if}
                <button class="board-small" data-quick-task={row.task.publicId} onclick={() => openTask(row.task.publicId)}
                  aria-label={`Open task “${row.task.title}”`}>Task</button>
              </div>
            </li>
          {/each}
        </ul>
      {/each}

    {:else if panel === 'reminders'}
      <header class="board-panel-head"><h2>Reminders</h2><a class="board-panel-link" href="#/reminders">All reminders</a></header>
      {#if !reminders && !errors.reminders}<p class="board-panel-empty" role="status">Loading reminders…</p>{/if}
      {#if reminders}
        {#if reminders.items.length}
          <ul class="board-panel-list">
            {#each reminders.items as reminder (reminder.publicId)}
              <li class="board-panel-item board-reminder">
                <Icon name="reminder" size={16} />
                <a class="board-panel-title" href={reminderHref(reminder.publicId)}>{reminder.title}</a>
                <div class="board-panel-meta"><span data-tone={reminder.overdue ? 'warning' : 'muted'}>{reminder.overdue ? 'Overdue · ' : ''}{reminderTime(reminder)}</span></div>
              </li>
            {/each}
          </ul>
          {#if reminders.partial}<a class="board-panel-link" href="#/reminders">More due reminders</a>{/if}
        {:else}
          <p class="board-panel-empty">No reminders are due.</p>
        {/if}
      {/if}

    {:else if panel === 'dot'}
      <header class="board-panel-head"><h2>Dot's plan</h2><a class="board-panel-link" href="#/settings" onclick={() => settingsPage.request = 'agents'}>Planning settings</a></header>
      <p class="board-panel-hint"><a class="board-panel-link" href="#/dot">Open Dot for today’s briefing and all suggestions</a></p>
      <div class="board-dot">
        {#if !denied}
          <NextUp {client} {workspaceId} today={zoned?.date(now) ?? ''} {connectionCount} {disabled}
            onOpenTask={openTask} {onUnauthenticated} {onWorkspaceUnavailable} />
        {/if}
        <AgentPlanReview {client} {workspaceId} {disabled} {onUnauthenticated} inline />
      </div>
    {/if}
  </div>
{/snippet}

{#snippet rail(orientation: 'vertical' | 'horizontal')}
  <div class="board-rail" role="tablist" aria-label="Side panel" aria-orientation={orientation} tabindex="-1" onkeydown={selectPanel}>
    {#each boardPanels as id (id)}
      <button class="board-rail-button" role="tab" id={`board-tab-${id}`} aria-selected={panel === id} aria-controls="board-panel-content"
        tabindex={panel === id ? 0 : -1} title={boardPanelLabels[id]} onclick={() => onPanel(id)}>
        <Icon name={icons[id]} size={17} /><span class="board-sr">{boardPanelLabels[id]}</span>
        {#if id === 'backlog' && inboxCount && inboxCount !== '0'}<span class="board-rail-count" aria-hidden="true">{inboxCount}</span><span
          class="board-sr">, {inboxCount} in inbox</span>{/if}
      </button>
    {/each}
  </div>
{/snippet}

{#snippet agendaList()}
  {#if schedule?.outlookMayBeStale}<p class="board-panel-note" role="status">Outlook may be out of date for this day.</p>{/if}
  {#if !timezone || (!schedule && !errors.calendar)}
    <p class="board-panel-empty" role="status">Loading schedule…</p>
  {:else if schedule}
    {#if agenda.length}
      <ul class="board-agenda" aria-label={`Schedule for ${dayLabel}`}>
        {#each agenda as item (item.key)}
          <li class="board-agenda-row" data-kind={item.kind}>
            <span class="board-agenda-time">{#if item.allDay}All day{:else}<span aria-hidden="true">{bareClock(timeFormat, item.startAt)}</span><span
              class="board-sr">{timeFormat.format(item.startAt)}</span>{/if}</span>
            <span class="board-agenda-bar" aria-hidden="true"></span>
            {#if item.taskPublicId}
              {@const taskPublicId = item.taskPublicId}
              <button class="board-agenda-text" data-quick-task={taskPublicId} onclick={() => openTask(taskPublicId)}><b>{item.label}</b><small>{item.sub}</small></button>
            {:else}
              <span class="board-agenda-text"><b>{item.label}</b><small>{item.sub}</small></span>
            {/if}
          </li>
        {/each}
      </ul>
    {:else}
      <p class="board-panel-empty">Nothing scheduled.</p>
    {/if}
    <p class="board-sheet-foot"><a class="board-panel-link" href="#/calendar">Open full calendar</a></p>
  {/if}
{/snippet}

{#snippet backlogRow(task: BacklogTask)}
  <li class="board-backlog-row" data-quick-task={task.publicId}>
    <span class="board-backlog-text">
      <button class="board-backlog-title" onclick={() => openTask(task.publicId)}>{task.title}</button>
      {#if task.status === 'waiting'}
        <span class="board-badge" data-provider="waiting">{task.waitingPerson ? `Waiting on ${task.waitingPerson}` : 'Waiting'}</span>
      {/if}
      {#if hasVisibleTags(task.tags)}<span class="board-backlog-tags"><TagChips tags={task.tags} /></span>{/if}
    </span>
    {#if task.plannedDate !== localDate}
      <button class="board-plan" disabled={disabled || planning === task.publicId || connectionCount === undefined}
        onclick={() => onPlan(task)} aria-label={`Plan “${task.title}” for ${dayLabel}`}>{dayTitle}</button>
    {/if}
  </li>
{/snippet}

{#snippet backlogList()}
  {#if !inbox && !errors.backlog}<p class="board-panel-empty" role="status">Loading backlog…</p>{/if}
  {#if inbox}
    {#if inbox.length || waiting?.length}
      <ul class="board-backlog" aria-label="Backlog">
        {#each inbox as task (task.publicId)}{@render backlogRow(task)}{/each}
        {#each waiting ?? [] as task (task.publicId)}{@render backlogRow(task)}{/each}
      </ul>
    {:else}
      <p class="board-panel-empty">{tag ? 'Nothing in the backlog has this tag.' : 'Nothing in the backlog.'}</p>
    {/if}
    <p class="board-sheet-foot"><a class="board-panel-link" href="#/inbox">{inboxMore ? 'More in Inbox' : 'Open inbox'}</a><a
      class="board-panel-link" href="#/capture">Capture a thought</a></p>
  {/if}
{/snippet}

<aside class="board-panel" aria-label="Side panel">
  {#if phone}
    <!-- The approved mockup's sheet: grabber, title, close, then a plain list. A backdrop tap, Escape or Close dismisses
         it, and so does dragging it down by its grabber or title, or by its list once that is scrolled to the top. -->
    <dialog class="board-sheet" bind:this={sheet} aria-labelledby="board-sheet-title" onclose={sheetClosed} onclick={sheetClick}
      use:sheetDrag={{ onClose: () => sheet?.close(), handle: '.board-sheet-grab, .board-sheet-head', scroller: '.board-sheet-body' }}>
      <span class="board-sheet-grab" aria-hidden="true"></span>
      <div class="board-sheet-head">
        <h2 id="board-sheet-title">{sheetTitle}</h2>
        <button class="board-sheet-close" onclick={() => sheet?.close()} aria-label="Close"><Icon name="close" size={18} /></button>
      </div>
      <div class="board-sheet-body">
        {#if sheetOpen}
          {#if panel === 'calendar' || panel === 'backlog'}
            {#if errors[panel]}<p class="board-panel-error" role="alert">{errors[panel]}</p>{/if}
            {#if panel === 'calendar'}{@render agendaList()}{:else}{@render backlogList()}{/if}
          {:else}
            {@render content()}
          {/if}
        {/if}
      </div>
    </dialog>
  {:else}
    {@render content()}
    {@render rail('vertical')}
  {/if}
</aside>
