<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { ConvexClient } from 'convex/browser';
  import type { FunctionArgs, FunctionReference, FunctionReturnType } from 'convex/server';
  import { completionUndo, keyboardFocus, type UndoNotice } from '../activity/task-undo.svelte';
  import { backLayer } from '../ui/back-layer.svelte';
  import { sheetDrag, swipeRow, type SwipeAction } from '../ui/gestures';
  import { keyboardInset } from '../ui/keyboard-inset';
  import { conflictRevision, errorCode, taskPlanReviewLimitMessage } from '../contracts';
  import { calendarApi, calendarEventLabels, placementConflicts, type Preferences } from '../calendar/calendar-contract';
  import { deadlineLabel as timedDeadlineLabel } from '../task-detail/deadline';
  import { adoptDeviceTimezone } from '../overview/device-timezone';
  import { addDays, localDate, queries, type NavCounts, type Schedule } from '../overview/queries';
  import { phoneSheet } from '../planner-shell/phone-sheet.svelte';
  import Icon from '../ui/Icon.svelte';
  import Toast from '../ui/Toast.svelte';
  import { watchQuery } from '../watch-query';
  import TagFilter from '../tags/TagFilter.svelte';
  import { hasTag, tagKey, tagState, watchTags } from '../tags/tags.svelte';
  import BoardCard from './BoardCard.svelte';
  import BoardPanel from './BoardPanel.svelte';
  import {
    bareClock, boardDays, boardMutations, boardPanels, boardQueries, cardClock, formatMinutes, readPreference, spokenMinutes, writePreference,
    type BacklogTask, type Board, type BoardCommand, type BoardPanel as Panel, type BoardPatch, type BoardTask,
  } from './board-contract';
  import './board.css';

  let { client, workspaceId, connectionCount, disabled = false, counts, dotPending, onTodayEvents, onOpenTask, onUnauthenticated, onWorkspaceUnavailable }: {
    client: ConvexClient; workspaceId: string; connectionCount?: number; disabled?: boolean; counts?: NavCounts;
    /** How many of Dot's suggestions wait for a decision. The desktop toolbar offers them. */
    dotPending?: number;
    onTodayEvents?: (events: Schedule['events']) => void;
    onOpenTask: (publicId: string) => void; onUnauthenticated: () => void; onWorkspaceUnavailable: () => void;
  } = $props();

  type Layout = 'day' | 'board';
  type Dragged = { publicId: string; revision: number; status: BoardTask['status']; title: string; plannedDate?: string;
    estimateMinutes?: number };
  /** A dropped task without an estimate gets a half-hour block. */
  const defaultBlockMinutes = 30;
  /** A column's narrowest width and the space between columns, as in board.css. */
  const columnWidth = 280, columnGap = 20;
  /** One more read covers the days past the first five; the server gives at most seven days at a time. */
  const laterDays = 7;
  const phoneQuery = '(max-width: 50rem)';
  let timezone = $state('');
  let now = $state(Date.now());
  let offset = $state(0);
  let layout = $state<Layout>(readPreference('klaxon.board.layout', ['day', 'board'] as const, 'board'));
  let panel = $state<Panel>(readPreference('klaxon.board.panel', boardPanels, 'calendar'));
  let phone = $state(typeof window !== 'undefined' && window.matchMedia(phoneQuery).matches);
  let board = $state<Board>();
  /** The days after the first five, read only when the window has room to show them. */
  let later = $state<Board>();
  /** The width of the columns area. A wide window shows more days instead of an empty stretch. */
  let columnsWidth = $state(0);
  /** The first shown day's meetings and time blocks: card times and, on phones, the next-meeting card. */
  let schedule = $state<{ localDate: string; value: Schedule }>();
  let panelView = $state<{ showSheet: (id: Panel) => void }>();
  let readError = $state('');
  let busy = $state<string>();
  let planning = $state<string>();
  let dragged = $state<Dragged>();
  let dropDate = $state<string>();
  let drafts = $state<Record<string, string>>({});
  let adding = $state<string>();
  let toast = $state.raw<UndoNotice & { key: number }>();
  let toastKey = 0;
  let denied = false;
  let adoptedZone = false;
  let root = $state<HTMLElement>();

  const today = $derived(timezone ? localDate(now, timezone) : '');
  const from = $derived(today ? addDays(today, offset) : '');
  const effectiveLayout = $derived<Layout>(phone ? 'day' : layout);
  /** The room for columns between the area's side padding (14px each side on a computer). */
  const columnsRoom = $derived(Math.max(0, columnsWidth - 28));
  /** As many 280px columns as fit, never fewer than the usual five; those scroll sideways in a narrow window. */
  const fitted = $derived(Math.min(boardDays + laterDays, Math.max(boardDays, Math.floor((columnsRoom + columnGap) / (columnWidth + columnGap)))));
  const days = $derived(effectiveLayout === 'day' ? 1 : fitted);
  /** Columns share what is left over once they all fit, so the last one ends at the side panel. */
  const fittedWidth = $derived(Math.max(columnWidth, Math.floor((columnsRoom - (fitted - 1) * columnGap) / fitted)));
  const laterFrom = $derived(from && fitted > boardDays && effectiveLayout === 'board' ? addDays(from, boardDays) : '');
  const offline = $derived(connectionCount === undefined);
  /** The tag the Board shows, by its lower-case name; '' shows every task. Remembered on this device. */
  let tagFilter = $state(storedTag());
  const allColumns = $derived(board && board.from === from
    ? [...board.columns, ...(later && later.from === laterFrom ? later.columns : [])].slice(0, days) : undefined);
  const columns = $derived(tagFilter && allColumns
    ? allColumns.map(column => ({ ...column, tasks: column.tasks.filter(task => hasTag(task, tagFilter)) })) : allColumns);

  function storedTag() {
    try { return globalThis.localStorage?.getItem('klaxon.board.tag') ?? ''; } catch { return ''; }
  }
  $effect(() => watchTags(client, workspaceId));
  $effect(() => {
    // A tag deleted or renamed elsewhere stops filtering instead of leaving the Board empty.
    if (tagFilter && tagState.tags && !tagState.tags.some(tag => tagKey(tag.name) === tagFilter)) tagFilter = '';
  });
  $effect(() => { writePreference('klaxon.board.tag', tagFilter); });
  const inboxCount = $derived(counts ? counts.inbox.count + (counts.inbox.partial ? '+' : '') : undefined);
  const weekday = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'long' });
  const longDate = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'long', day: 'numeric' });
  const shortDate = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'short', day: 'numeric' });
  const timeFormat = $derived(new Intl.DateTimeFormat(undefined, { timeZone: timezone || 'UTC', hour: 'numeric', minute: '2-digit' }));
  const at = (date: string) => new Date(date + 'T12:00:00Z');
  const focusDay = $derived(from ? dayName(from) : 'Today');

  function dayName(date: string) {
    if (date === today) return 'Today';
    if (date === addDays(today, 1)) return 'Tomorrow';
    if (date === addDays(today, -1)) return 'Yesterday';
    return weekday.format(at(date));
  }

  /** "today", "tomorrow" or "Mon, Dec 7", for use inside a sentence. */
  function dayPhrase(date: string) {
    const name = dayName(date);
    return name === weekday.format(at(date)) ? `${weekday.format(at(date)).slice(0, 3)}, ${shortDate.format(at(date))}` : name.toLowerCase();
  }

  function show(notice: UndoNotice) {
    toast = { ...notice, key: ++toastKey };
  }
  const notify = (message: string, tone: 'error' | undefined = undefined) => show({ message, tone });

  onMount(() => {
    const media = window.matchMedia(phoneQuery);
    const update = () => { phone = media.matches; };
    const tickClock = () => { now = Date.now(); };
    const timer = window.setInterval(tickClock, 30_000);
    media.addEventListener('change', update);
    window.addEventListener('focus', tickClock);
    return () => {
      window.clearInterval(timer);
      media.removeEventListener('change', update);
      window.removeEventListener('focus', tickClock);
    };
  });

  function watch<Query extends FunctionReference<'query'>>(query: Query, args: FunctionArgs<Query>,
    receive: (value: FunctionReturnType<Query>) => void, label: string) {
    let active = true;
    const stop = watchQuery(client, query, args, value => {
      if (!active || denied) return;
      readError = '';
      receive(value);
    }, error => {
      if (!active || denied) return;
      const code = errorCode(error);
      if (code === 'UNAUTHENTICATED' || code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') {
        denied = true;
        if (code === 'UNAUTHENTICATED') onUnauthenticated();
        else onWorkspaceUnavailable();
      } else readError = `Could not load ${label}.`;
    });
    return () => { active = false; stop(); };
  }

  $effect(() => {
    timezone = '';
    return watch(queries.preferences, { workspaceId }, value => {
      // Unsaved preferences default to UTC; adopt this device's zone once so the board, Calendar and Dot agree.
      if (!adoptedZone && value.publicId === null && adoptDeviceTimezone(client, workspaceId, value as Preferences)) adoptedZone = true;
      timezone = value.timezone;
    }, 'planning preferences');
  });

  $effect(() => {
    if (!from || !timezone) return;
    const day = from;
    // Best effort: without the schedule, cards just show no times.
    return watchQuery(client, queries.schedule, { workspaceId, localDate: day, timezone, view: 'day' },
      value => {
        schedule = { localDate: day, value };
        if (day === today) onTodayEvents?.(value.events);
      }, () => {});
  });

  const blockStarts = $derived.by(() => {
    const starts: Record<string, number> = {};
    if (!schedule || schedule.localDate !== from) return starts;
    for (const block of schedule.value.blocks) {
      if (!block.taskPublicId) continue;
      const known = starts[block.taskPublicId];
      if (known === undefined || block.startAt < known) starts[block.taskPublicId] = block.startAt;
    }
    return starts;
  });

  /** The meeting in progress or next to start on the shown day; busy-only blocks of another calendar count too. */
  const nextMeeting = $derived.by(() => {
    if (!schedule || schedule.localDate !== from) return undefined;
    return schedule.value.events.filter(event => !event.allDay && event.availability !== 'free' && event.endAt > now)
      .sort((a, b) => a.startAt - b.startAt)[0];
  });

  // The bottom bar's Calendar and Backlog tabs open their sheet here.
  $effect(() => {
    const kind = phoneSheet.request;
    if (!kind || !phone || disabled || !panelView) return;
    phoneSheet.request = undefined;
    panelView.showSheet(kind);
  });

  const clock = (instant: number) => cardClock(timeFormat, instant);

  function untilLabel(startAt: number) {
    const minutes = Math.round((startAt - now) / 60_000);
    if (minutes <= 0) return 'Now';
    if (minutes < 60) return `Next · in ${minutes} min`;
    const hours = Math.floor(minutes / 60), rest = minutes % 60;
    return `Next · in ${hours} h${rest ? ` ${rest} min` : ''}`;
  }

  $effect(() => {
    if (!from) return;
    // Today's column also lists carried-over, due and follow-up work, as the Today page did.
    const args = { workspaceId, from, days: boardDays, ...(timezone && today ? { today: { localDate: today, timezone } } : {}) };
    return watch(boardQueries.board, args, value => { board = value; }, 'the board');
  });
  $effect(() => {
    if (!laterFrom) return;
    const args = { workspaceId, from: laterFrom, days: laterDays, ...(timezone && today ? { today: { localDate: today, timezone } } : {}) };
    return watch(boardQueries.board, args, value => { later = value; }, 'the board');
  });

  function setLayout(next: Layout) {
    layout = next;
    writePreference('klaxon.board.layout', next);
  }

  function setPanel(next: Panel) {
    panel = next;
    writePreference('klaxon.board.panel', next);
  }

  function refuse(error: unknown) {
    const code = errorCode(error);
    if (code === 'UNAUTHENTICATED') onUnauthenticated();
    else if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') onWorkspaceUnavailable();
    else return false;
    return true;
  }

  /** The server's receipt for the change, or nothing when it failed and the reason is on screen. */
  async function apply(command: BoardCommand, failure: string) {
    try {
      return await client.mutation(boardMutations.apply, { workspaceId, operationId: crypto.randomUUID(), command });
    } catch (error) {
      if (refuse(error)) return undefined;
      if (conflictRevision(error) !== undefined) notify('This task changed on another device. Try again.', 'error');
      else if (errorCode(error) === 'TASK_PLAN_REVIEW_LIMIT') notify(taskPlanReviewLimitMessage, 'error');
      else notify(failure, 'error');
      return undefined;
    }
  }

  /** The keyboard goes back to the check of a card that Undo reopened. */
  function focusTask(publicId: string) {
    const check = root?.querySelector<HTMLElement>(`[data-task="${CSS.escape(publicId)}"] .board-check`);
    check?.focus();
    return Boolean(check);
  }
  const undo = completionUndo({ key: 'board-undo', client: () => client, workspaceId: () => workspaceId, offline: () => offline,
    disabled: () => disabled, offered: () => toast?.undo, notify: show, refuse, focusTask });

  async function toggle(task: BoardTask) {
    if (busy || offline) return;
    busy = task.publicId;
    const status = task.status === 'done' ? 'ready' : 'done';
    const control = keyboardFocus();
    const result = await apply({ kind: 'task.update', publicId: task.publicId, expectedRevision: task.revision, patch: { status } },
      status === 'done' ? `Could not complete “${task.title}”.` : `Could not reopen “${task.title}”.`);
    busy = undefined;
    if (!result) return;
    if (status !== 'done') { notify(`Reopened “${task.title}”`); return; }
    await tick();
    // A finished card stays in its column. If it is gone all the same, the message is the nearest thing left.
    show({ ...undo.offer(task, result, Boolean(task.repeats)), focus: Boolean(control && !control.isConnected) });
  }

  function toastAction() {
    if (toast?.undo) void undo.run(toast.undo);
    else if (toast?.open) {
      const publicId = toast.open;
      toast = undefined;
      onOpenTask(publicId);
    }
  }

  /** Where a swipe on a phone card, or the Move sheet it opens, sends the task. */
  type Move = 'in_progress' | 'ready' | 'waiting' | 'inbox' | 'backlog' | 'tomorrow';
  const moveLabels: Record<Move, (title: string) => string> = {
    in_progress: title => `${title} is in progress`,
    ready: title => `Moved ${title} to Ready`,
    waiting: title => `Moved ${title} to Waiting`,
    inbox: title => `Moved ${title} to Inbox`,
    backlog: title => `Sent ${title} to the backlog and cleared its planned day`,
    tomorrow: title => `Planned ${title} for tomorrow`,
  };

  /** A status or date change from a swipe. Like a completion, it offers Undo, which puts the task back as it was. */
  async function change(task: BoardTask, move: Move) {
    if (busy || offline || disabled) return;
    const tomorrow = today ? addDays(today, 1) : '';
    if (move === 'tomorrow' && !tomorrow) return;
    if (move === 'backlog' && (task.repeats || !task.plannedDate)) return;
    const patch: BoardPatch = move === 'tomorrow' ? { plannedDate: tomorrow, ...(task.status === 'inbox' ? { status: 'ready' as const } : {}) }
      : move === 'backlog' ? { status: 'inbox', plannedDate: null } : { status: move };
    busy = task.publicId;
    const title = `“${task.title}”`;
    const result = await apply({ kind: 'task.update', publicId: task.publicId, expectedRevision: task.revision, patch },
      `Could not move ${title}.`);
    busy = undefined;
    if (!result) return;
    const message = moveLabels[move](title);
    show({ message, spoken: `${message}. Undo is available.`, undo: { publicId: task.publicId, title: task.title,
      eventId: result.activityEventId, revision: result.revision, operationId: crypto.randomUUID() } });
  }

  /** Phones: left past a third starts the task, left past two thirds completes it, right offers other moves. */
  function swiped(task: BoardTask, action: SwipeAction) {
    if (action === 'full') { if (task.status !== 'done') void toggle(task); }
    else if (action === 'half') { if (task.status !== 'in_progress') void change(task, 'in_progress'); }
    else moving = task;
  }

  /** The task whose Move sheet is open. */
  let moving = $state<BoardTask>();
  let moveSheet = $state<HTMLDialogElement>();
  const moveOptions = $derived.by(() => {
    const task = moving;
    if (!task) return [];
    const tomorrow = today ? addDays(today, 1) : '';
    const options: { move: Move; label: string; hint: string }[] = [
      { move: 'ready', label: 'Ready', hint: 'Planned, not started' },
      { move: 'waiting', label: 'Waiting', hint: 'On hold for someone else' },
      { move: 'inbox', label: 'Inbox', hint: 'Change status only' },
      { move: 'backlog', label: 'Send to backlog', hint: 'Move to Inbox and clear the planned day' },
      { move: 'tomorrow', label: 'Tomorrow', hint: tomorrow ? `Plan it for ${weekday.format(at(tomorrow))}` : '' },
    ];
    return options.filter(({ move }) => {
      if (move === 'tomorrow') return Boolean(tomorrow) && task.plannedDate !== tomorrow;
      if (move === 'backlog') return Boolean(task.plannedDate) && !task.repeats;
      return move !== task.status;
    });
  });
  $effect(() => {
    if (!moveSheet) return;
    if (moving && !moveSheet.open) moveSheet.showModal();
    else if (!moving && moveSheet.open) moveSheet.close();
  });
  // The back button closes the Move sheet before it leaves the Board.
  backLayer(() => phone && Boolean(moving), () => moveSheet?.close());

  function choose(move: Move) {
    const chosen = moving;
    moveSheet?.close();
    // The card may have changed while the sheet was open; send the change against what is on screen now.
    const task = chosen && (columns?.flatMap(column => column.tasks).find(other => other.publicId === chosen.publicId) ?? chosen);
    if (task) void change(task, move);
  }

  /** A tap on the backdrop lands on the dialog element itself, outside its content box. */
  function backdropClose(event: MouseEvent, dialog: HTMLDialogElement | undefined) {
    if (!dialog || event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (event.clientY < box.top || event.clientY > box.bottom || event.clientX < box.left || event.clientX > box.right) dialog.close();
  }

  async function plan(task: { publicId: string; revision: number; status: BoardTask['status']; title: string }, date: string) {
    if (planning || offline) return;
    planning = task.publicId;
    const patch = { plannedDate: date, ...(task.status === 'inbox' ? { status: 'ready' as const } : {}) };
    const ok = await apply({ kind: 'task.update', publicId: task.publicId, expectedRevision: task.revision, patch },
      `Could not plan “${task.title}”.`);
    planning = undefined;
    if (ok) notify(`Planned “${task.title}” for ${dayPhrase(date)}`);
  }

  async function add(date: string) {
    const title = (drafts[date] ?? '').trim();
    if (!title || adding || offline) return;
    adding = date;
    const ok = await apply({ kind: 'task.create', publicId: crypto.randomUUID(), title, status: 'ready', plannedDate: date },
      'Could not add the task.');
    adding = undefined;
    if (!ok) return;
    drafts[date] = '';
    await tick();
    document.getElementById(`board-add-${date}`)?.focus();
  }

  function startDrag(event: DragEvent, task: BoardTask | BacklogTask) {
    if (disabled || offline || !event.dataTransfer) return;
    dragged = { publicId: task.publicId, revision: task.revision, status: task.status, title: task.title, plannedDate: task.plannedDate,
      estimateMinutes: task.estimateMinutes };
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', task.title);
  }

  function endDrag() {
    dragged = undefined;
    dropDate = undefined;
  }

  function over(event: DragEvent, date: string) {
    if (!dragged || dragged.plannedDate === date) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    dropDate = date;
  }

  function drop(event: DragEvent, date: string) {
    const task = dragged;
    endDrag();
    if (!task || task.plannedDate === date) return;
    event.preventDefault();
    void plan(task, date);
  }

  /** Reserve time for the dragged task on the panel's day, and plan it for that day if it is not already. */
  async function timeBlock(startAt: number) {
    const task = dragged;
    endDrag();
    if (!task || task.status === 'done' || planning || offline || !timezone) return;
    planning = task.publicId;
    const endAt = startAt + (task.estimateMinutes || defaultBlockMinutes) * 60_000;
    const span = `${timeFormat.format(startAt)}–${timeFormat.format(endAt)}`;
    try {
      await client.mutation(calendarApi.block, { workspaceId, operationId: crypto.randomUUID(),
        command: { kind: 'block.create', publicId: crypto.randomUUID(), startAt, endAt, timezone, taskPublicId: task.publicId } });
    } catch (error) {
      planning = undefined;
      const code = errorCode(error);
      const [conflict] = placementConflicts(error);
      if (code === 'UNAUTHENTICATED') onUnauthenticated();
      else if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') onWorkspaceUnavailable();
      else if (conflict) notify(`${span} overlaps ${conflict.title ? `“${conflict.title}”` : 'busy time'}. Drop it on a free time.`, 'error');
      else if (code === 'TASK_CLOSED') notify(`“${task.title}” is complete, so it cannot be scheduled.`, 'error');
      else if (code === 'TASK_UNAVAILABLE') notify(`“${task.title}” is no longer available.`, 'error');
      else notify(`Could not schedule “${task.title}”.`, 'error');
      return;
    }
    const planned = task.plannedDate === from || await apply({ kind: 'task.update', publicId: task.publicId,
      expectedRevision: task.revision, patch: { plannedDate: from, ...(task.status === 'inbox' ? { status: 'ready' as const } : {}) } },
      `Scheduled “${task.title}” for ${span}, but could not plan it for ${dayPhrase(from)}.`);
    planning = undefined;
    if (planned) notify(`Scheduled “${task.title}” for ${span}${task.plannedDate === from ? '' : ` and planned it for ${dayPhrase(from)}`}`);
  }

  function deadlineLabel(task: BoardTask) {
    if (!task.deadline || task.status === 'done') return undefined;
    const { deadline } = task;
    const label = deadline.kind === 'instant'
      ? timedDeadlineLabel(deadline.at, deadline.timezone || timezone)
      : deadline.date === today ? 'today' : shortDate.format(at(deadline.date));
    const late = deadline.kind === 'instant' ? deadline.at < now : Boolean(today) && deadline.date < today;
    return late ? `Overdue · ${label}` : `Due ${label}`;
  }

  function carryLabel(task: BoardTask) {
    if (task.carry === 'earlier' && task.plannedDate) return `From ${dayPhrase(task.plannedDate).replace(/^\w/, letter => letter.toUpperCase())}`;
    if (task.carry === 'followUp') return 'Follow up';
    return undefined;
  }

  function timeLabel(task: BoardTask, date: string) {
    const start = date === from && task.status !== 'done' ? blockStarts[task.publicId] : undefined;
    return start === undefined ? undefined : clock(start);
  }

  function summary(tasks: BoardTask[]) {
    const done = tasks.filter(task => task.status === 'done').length;
    const minutes = tasks.filter(task => task.status !== 'done').reduce((sum, task) => sum + (task.estimateMinutes ?? 0), 0);
    return { done, total: tasks.length, minutes, percent: tasks.length ? Math.round(done / tasks.length * 100) : 0 };
  }
</script>

{#snippet addRow(date: string, minutes: number)}
  <form class="board-add" onsubmit={event => { event.preventDefault(); void add(date); }}>
    <Icon name="plus" size={phone ? 18 : 15} />
    <label class="board-sr" for={`board-add-${date}`}>Add a task for {dayPhrase(date)}</label>
    <input id={`board-add-${date}`} placeholder="Add task" autocomplete="off" maxlength="512"
      disabled={disabled || offline || adding === date} bind:value={drafts[date]} />
    {#if minutes}<span class="board-duration" title="Planned time"><span aria-hidden="true">{formatMinutes(minutes)}</span><span
      class="board-sr">{spokenMinutes(minutes)} planned</span></span>{/if}
  </form>
{/snippet}

<section class="board" aria-label="Board" data-layout={effectiveLayout} bind:this={root}>
  {#if phone}
    {@const stats = columns?.[0] ? summary(columns[0].tasks) : undefined}
    <!-- Phones: the approved mockup's header for the shown day, pinned above the scrolling cards. -->
    <div class="board-phone-top">
      <header class="board-phone-head">
        <div class="board-phone-title">
          <h1 id="board-heading">{focusDay}</h1>
          {#if from}<p>{weekday.format(at(from))}, {longDate.format(at(from))}{stats?.total ? ` · ${stats.done} of ${stats.total} done` : ''}</p>{/if}
        </div>
        {#if offset !== 0}<button class="board-today" disabled={!today} onclick={() => { offset = 0; }}>Today</button>{/if}
        <button class="board-iconbtn" aria-label="Previous day" disabled={!today} onclick={() => { offset -= 1; }}><Icon name="left" size={18} /></button>
        <button class="board-iconbtn" aria-label="Next day" disabled={!today} onclick={() => { offset += 1; }}><Icon name="right" size={18} /></button>
      </header>
      {#if tagState.tags?.length}<div class="board-phone-tags"><TagFilter bind:selected={tagFilter} /></div>{/if}
      <div class="board-progress board-phone-progress" role="img" aria-label={stats ? `${stats.done} of ${stats.total} done` : 'No tasks yet'}><span
        style:inline-size={`${stats?.percent ?? 0}%`}></span></div>
    </div>
  {:else}
  <div class="board-toolbar">
    <h1 class="board-sr" id="board-heading">Board</h1>
    <button class="board-iconbtn" aria-label="Previous day" disabled={!today} onclick={() => { offset -= 1; }}><Icon name="left" size={16} /></button>
    <button class="board-today" disabled={!today || offset === 0} onclick={() => { offset = 0; }}>Today</button>
    <button class="board-iconbtn" aria-label="Next day" disabled={!today} onclick={() => { offset += 1; }}><Icon name="right" size={16} /></button>
    {#if from}<span class="board-range" aria-live="polite">{weekday.format(at(from))}, {longDate.format(at(from))}</span>{/if}
    <TagFilter bind:selected={tagFilter} />
    <span class="board-spacer"></span>
    {#if !phone && dotPending}
      <button class="board-dot-chip" aria-pressed={panel === 'dot'} onclick={() => setPanel('dot')}><Icon name="spark" size={14} />Dot has {dotPending} {dotPending === 1 ? 'suggestion' : 'suggestions'}</button>
    {/if}
    {#if !phone}
      <div class="board-segment" role="group" aria-label="Layout">
        <button aria-pressed={layout === 'day'} onclick={() => setLayout('day')}>Day</button>
        <button aria-pressed={layout === 'board'} onclick={() => setLayout('board')}>Board</button>
      </div>
    {/if}
  </div>
  {/if}

  {#if readError}<p class="board-error" role="alert">{readError}</p>{/if}

  <div class="board-body">
    <div class="board-columns" aria-busy={!columns} bind:clientWidth={columnsWidth} style:--board-column={`${fittedWidth}px`}>
      {#if !columns}
        <p class="board-loading" role="status">{offline && !board ? 'Offline. The board loads when you reconnect.' : 'Loading board…'}</p>
      {:else}
        {#each columns as column (column.localDate)}
          {@const stats = summary(column.tasks)}
          {@const name = dayName(column.localDate)}
          <section class="board-column" aria-labelledby={`board-day-${column.localDate}`} data-drop={dropDate === column.localDate || undefined}
            ondragover={event => over(event, column.localDate)} ondragleave={() => { if (dropDate === column.localDate) dropDate = undefined; }}
            ondrop={event => drop(event, column.localDate)}>
            <header class="board-day">
              <div class="board-day-title">
                <h2 id={`board-day-${column.localDate}`}>{name}</h2>
                {#if stats.total}<span class="board-day-count"><span aria-hidden="true">{stats.done}/{stats.total}</span><span
                  class="board-sr">, {stats.done} of {stats.total} done</span></span>{/if}
              </div>
              <div class="board-day-date">{name === weekday.format(at(column.localDate)) ? longDate.format(at(column.localDate))
                : `${weekday.format(at(column.localDate))}, ${longDate.format(at(column.localDate))}`}</div>
              <div class="board-progress" aria-hidden="true"><span style:inline-size={`${stats.percent}%`}></span></div>
            </header>
            {#if phone}
              <!-- The schedule lives in a sheet on phones; this card is its entry, led by the next meeting. -->
              <button class="board-next" onclick={() => panelView?.showSheet('calendar')}>
                <span class="board-next-bar" aria-hidden="true"></span>
                <span class="board-next-text">
                  {#if nextMeeting && column.localDate === today}
                    <span class="board-next-when">{untilLabel(nextMeeting.startAt)}</span>
                    <span class="board-next-what">{calendarEventLabels(nextMeeting).label} · {bareClock(timeFormat, nextMeeting.startAt)}</span>
                  {:else}
                    <span class="board-next-when">{column.localDate === today ? 'No more meetings today' : `Schedule for ${dayPhrase(column.localDate)}`}</span>
                  {/if}
                </span>
                <span class="board-next-link">Schedule</span>
              </button>
            {/if}
            <!-- Phones keep Add task in a composer docked above the bottom bar, in thumb reach. -->
            {#if !phone}{@render addRow(column.localDate, stats.minutes)}{/if}
            <ul class="board-cards">
              {#each column.tasks as task (task.publicId)}
                <!-- Phones: swipe a card left to start or complete it, right for other moves. The check and the task
                     itself offer the same changes without a gesture. -->
                <li class="board-swipe" use:swipeRow={{ enabled: phone && !disabled && !offline && !busy,
                  onSwipe: action => swiped(task, action) }}>
                  {#if phone}
                    <div class="board-swipe-under" aria-hidden="true">
                      <span class="board-swipe-label" data-for="move"><Icon name="more" size={16} />Move</span>
                      <span class="board-swipe-label" data-for="half">In progress<Icon name="clock" size={16} /></span>
                      <span class="board-swipe-label" data-for="full">Done<Icon name="check" size={16} /></span>
                    </div>
                  {/if}
                  <BoardCard {task} busy={busy === task.publicId} disabled={disabled || offline}
                    deadlineLabel={deadlineLabel(task)} timeLabel={timeLabel(task, column.localDate)}
                    carryLabel={carryLabel(task)} onToggle={toggle} onOpen={onOpenTask}
                    onDragStart={phone ? undefined : startDrag} onDragEnd={endDrag} />
                </li>
              {/each}
            </ul>
            {#if column.partial}<a class="board-more" href="#/upcoming">More tasks planned for this day</a>{/if}
            {#if !column.tasks.length}<p class="board-empty">{column.localDate === today ? 'Nothing planned, due or carried over.' : 'Nothing planned.'}</p>{/if}
          </section>
        {/each}
      {/if}
    </div>

    <BoardPanel bind:this={panelView} {client} {workspaceId} {connectionCount} disabled={disabled || offline} {phone} {timezone} localDate={from}
      dayLabel={from ? dayPhrase(from) : 'today'} dayTitle={focusDay}
      {panel} {inboxCount} {planning} tag={tagFilter} onPanel={setPanel} onPlan={task => plan(task, from)} {onOpenTask}
      dragging={dragged && dragged.status !== 'done' ? { title: dragged.title, minutes: dragged.estimateMinutes || defaultBlockMinutes } : undefined}
      onTimeBlock={timeBlock}
      onDragStart={startDrag} onDragEnd={endDrag} {onUnauthenticated} {onWorkspaceUnavailable} />
  </div>

  {#if phone && columns?.[0]}
    {@const column = columns[0]}
    <div class="board-composer" use:keyboardInset>{@render addRow(column.localDate, summary(column.tasks).minutes)}</div>
  {/if}

  {#if phone}
    <!-- A right swipe on a card opens this: the task's other statuses, and tomorrow. -->
    <dialog class="board-sheet board-move" bind:this={moveSheet} aria-labelledby="board-move-title"
      onclose={() => { moving = undefined; }} onclick={event => backdropClose(event, moveSheet)}
      use:sheetDrag={{ onClose: () => moveSheet?.close(), handle: '.board-sheet-grab, .board-sheet-head' }}>
      <span class="board-sheet-grab" aria-hidden="true"></span>
      <div class="board-sheet-head">
        <h2 id="board-move-title">Move “{moving?.title ?? ''}”</h2>
        <button class="board-sheet-close" onclick={() => moveSheet?.close()} aria-label="Close"><Icon name="close" size={18} /></button>
      </div>
      <ul class="board-move-list">
        {#each moveOptions as option (option.move)}
          <li><button class="board-move-option" onclick={() => choose(option.move)}><b>{option.label}</b><small>{option.hint}</small></button></li>
        {/each}
      </ul>
    </dialog>
  {/if}

  {#if toast}
    {#key toast.key}
      <Toast message={toast.message} spoken={toast.spoken} tone={toast.tone} focus={toast.focus}
        actionLabel={toast.undo ? 'Undo' : toast.open ? 'Open' : undefined} actionBusy={undo.sending || disabled}
        onAction={toastAction} onDismiss={() => { toast = undefined; }} />
    {/key}
  {/if}
</section>
