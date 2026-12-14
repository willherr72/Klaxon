<script lang="ts">
  import type { FunctionArgs } from 'convex/server';
  import { recoverDraft } from '../draft-recovery';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { formatMinutes, readPreference, spokenMinutes, writePreference } from '../board/board-contract';
  import { api, errorCode, pageSize, type TaskStatus } from '../contracts';
  import { taskHref } from '../planner-route';
  import Icon from '../ui/Icon.svelte';
  import Toast from '../ui/Toast.svelte';
  import { weekOf } from '../ui/WeekStrip.svelte';
  import { watchPages } from '../watch-pages';
  import { watchQuery } from '../watch-query';
  import { addDays, calendarClock, height, labelDate, minuteMs, overlaps, smallPeriod, validDate, weekStart } from './calendar-clock';
  import { calendarApi, isClosedTaskBlock, isElapsedTaskBlock, placementConflicts, unscheduledReasons, type Block, type BlockCommand, type CalendarMode,
    type CalendarProps, type CalendarRange, type CalendarTask, type PlacementCheck, type DayPlan, type Interval,
    type PlanPreview, type Preferences, type PreferenceValues } from './calendar-contract';
  import CalendarDays from './CalendarDays.svelte';
  import ConfirmedPlanTasks from './ConfirmedPlanTasks.svelte';
  import PreferenceEditor from './PreferenceEditor.svelte';
  import '../ui/phone-pages.css';
  import './calendar.css';

  /**
   * The Calendar on a computer, in the look of the phone calendar: the week strip over an hour grid of one day or the
   * week, with a column beside it that lists what is still to schedule and turns into the editor of a time block or
   * the review of a day plan. Placing a block is always checked against meetings and other blocks before it is saved.
   */
  let { client, workspaceId, disabled = false, connected = true, connectionCount,
    onOpenTask, onDirtyChange, onUnauthenticated, onWorkspaceUnavailable }: CalendarProps = $props();

  const taskStatuses = ['inbox', 'ready', 'in_progress', 'waiting'] as const satisfies TaskStatus[];
  type TrayStatus = typeof taskStatuses[number];
  type TrayPage = { rows: CalendarTask[]; cursor: string | null; loading: boolean };
  type Read = 'preferences' | 'calendar' | 'plan' | 'tasks';
  type ReviewContext = {
    preferencesRevision: number;
    taskNames: Map<string, string>;
    observedRevisions: SvelteMap<string, number>;
  };
  type Attempt =
    | { kind: 'block'; args: FunctionArgs<typeof calendarApi.block>; keepPlacementDraft: boolean }
    | { kind: 'preferences'; args: FunctionArgs<typeof calendarApi.savePreferences> }
    | { kind: 'preview'; args: FunctionArgs<typeof calendarApi.preview>; context: ReviewContext }
    | { kind: 'apply'; args: FunctionArgs<typeof calendarApi.apply> };
  type BlockDraft = {
    publicId: string; block?: Block; task?: CalendarTask; timezone: string; title: string;
    nextPublicId?: string; serverElapsed?: boolean;
    start: string; end: string; originalStart: number; originalEnd: number; startOccurrence?: number; endOccurrence?: number;
  };
  type Drag = { kind: 'task'; task: CalendarTask } | { kind: 'move' | 'resize'; block: Block };
  const dragMime = 'application/x-klaxon-calendar';
  const maxSelected = 40;
  const slot = 15 * minuteMs;
  const viewKey = 'klaxon.calendar.view';

  let alive = true;
  let mode = $state<CalendarMode>(readPreference(viewKey, ['day', 'week'] as const, 'week'));
  /** The week holds more records than one read returns, so only the chosen day is read and shown. */
  let narrowed = $state(false);
  let selectedDate = $state('');
  let todayAt = $state(Date.now());
  let preferences = $state.raw<Preferences>();
  let preferencesConnection = $state<number>();
  let planRead = $state.raw<{ date: string; value: DayPlan | null; connection: number }>();
  let calendarRead = $state.raw<{ key: string; value: CalendarRange; connection: number; at: Date }>();
  // Each loaded task page has its own subscription and can reconfirm independently.
  const pageConnections = new SvelteMap<object, number | undefined>();
  let tray = $state.raw<TrayPage[]>([]);
  const trayWatches = new SvelteMap<TrayStatus, ReturnType<typeof watchPages<CalendarTask>>>();
  const selectedChecks = new SvelteMap<string, { stop: () => void; task?: CalendarTask; failed?: boolean; connection?: number }>();
  const trayBusy = $derived(tray.length < taskStatuses.length || tray.some(page => page.loading));
  let reads = $state<Record<Read, string>>({ preferences: '', calendar: '', plan: '', tasks: '' });
  let readRetry = $state(0);
  let selections = $state.raw<{ publicId: string; title: string }[]>([]);
  const selectedIds = $derived(selections.map(task => task.publicId));
  let preferencesBase = $state.raw<Preferences>();
  let draft = $state<BlockDraft>();
  let draftOpener: HTMLElement | undefined;
  let focusAfterClose = $state<HTMLElement>();
  let side: HTMLElement;
  let editorRegion = $state<HTMLDivElement>();
  let preferenceDialog = $state<HTMLDialogElement>();
  let preferenceTrigger: HTMLButtonElement;
  let previewTrigger = $state<HTMLButtonElement>();
  const reviewHeadingId = 'calendar-review-heading';
  let proposed = $state.raw<{ command: BlockCommand; interval: Interval }>();
  let placementCheck = $state.raw<PlacementCheck & { interval?: Interval }>();
  let review = $state.raw<ReviewContext & { plan: PlanPreview }>();
  let previewExpired = $state(false);
  let drag = $state.raw<Drag>();
  /** Where a dragged task or block would land, while the pointer is over a day. */
  let hover = $state.raw<Interval>();
  let checking = $state(false);
  let placementRequest = 0;
  let pending = $state.raw<Attempt>();
  let retry = $state.raw<Attempt>();
  let dismissingRetry = $state(false);
  let confirmingRemove = $state(false);
  let staleEditor = $state(false);
  let message = $state('');
  let error = $state('');
  let now = $state(Date.now());

  const clock = $derived(preferences && calendarClock(preferences.timezone));
  const date = $derived(selectedDate || clock?.date(todayAt) || '');
  const today = $derived(clock?.date(todayAt) ?? '');
  const shown = $derived<CalendarMode>(narrowed ? 'day' : mode);
  /** One read covers the week: the strip's dots and every shown day. */
  const rangeDate = $derived(narrowed ? date : weekStart(date));
  const rangeKey = $derived(JSON.stringify([preferences?.timezone, rangeDate, narrowed]));
  const range = $derived(calendarRead?.key === rangeKey ? calendarRead.value : undefined);
  const dates = $derived(!date ? [] : shown === 'day' ? [date] : weekOf(date));
  const marked = $derived(new Set([...(range?.blocks ?? []), ...(range?.events ?? [])].map(item => item.localDate)));
  const monthFormat = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'long', year: 'numeric' });
  const clockFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  function confirmed(count: number | undefined) {
    return connected && count !== undefined && (connectionCount === undefined || count === connectionCount);
  }
  const preferencesCurrent = $derived(confirmed(preferencesConnection) && !reads.preferences);
  const rangeCurrent = $derived(preferencesCurrent && range !== undefined && confirmed(calendarRead?.connection) && !reads.calendar);
  const placementMayBeStale = $derived(placementCheck?.outlookMayBeStale ||
    (range?.outlookMayBeStale && placementCheck?.interval && overlaps(range, placementCheck.interval)));
  const dayPlan = $derived(planRead?.date === date ? planRead.value : undefined);
  const planCurrent = $derived(dayPlan !== undefined && confirmed(planRead?.connection) && !reads.plan);
  const loadedTasks = $derived(new Map(tray.flatMap(page => page.rows).map(task => [task.publicId, task])));
  const outsidePage = $derived(selectedIds.filter(id => !loadedTasks.has(id)));
  const unconfirmed = $derived(outsidePage.filter(id => !selectedChecks.get(id)?.task || !confirmed(selectedChecks.get(id)?.connection)));
  const selectedReadFailed = $derived(unconfirmed.some(id => selectedChecks.get(id)?.failed));
  const tasks = $derived([...loadedTasks.values(), ...outsidePage.flatMap(id => selectedChecks.get(id)?.task ?? [])]);
  const trayReady = $derived(!trayBusy && !reads.tasks && [...pageConnections.values()].every(confirmed));
  const canScheduleTask = $derived(trayReady && !unconfirmed.length);
  /** The chosen day, from its local midnight to the next: 23 or 25 hours when the clocks change. */
  const daySpan = $derived.by(() => {
    const startAt = clock?.midnight(date);
    const endAt = clock?.midnight(addDays(date, 1));
    return startAt !== undefined && endAt !== undefined && startAt < endAt ? { startAt, endAt } : undefined;
  });
  const taskGroups = $derived.by(() => {
    if (!range || !daySpan) return [{ label: 'Open tasks', rows: tasks }];
    const scheduled = new Set(range.blocks.filter(block => overlaps(block, daySpan)).map(block => block.taskPublicId));
    const free = tasks.filter(task => !scheduled.has(task.publicId));
    return [
      { label: 'Planned for this day', rows: free.filter(task => task.plannedDate === date) },
      { label: 'Other open tasks', rows: free.filter(task => task.plannedDate !== date) },
      { label: 'Has a time on this day', rows: tasks.filter(task => scheduled.has(task.publicId)) },
    ];
  });
  const dirty = $derived(Boolean(draft || preferencesBase || review || pending || retry || selectedIds.length));
  const busy = $derived(disabled || !connected || Boolean(pending || retry || checking));
  const locked = $derived(busy || !rangeCurrent);
  const editing = $derived(Boolean(draft || preferencesBase || review));
  const periodDisabled = $derived(busy || editing);
  const navigationDisabled = $derived(locked || editing);
  const canPreview = $derived(!navigationDisabled && canScheduleTask && planCurrent && selectedIds.length > 0);
  const planStale = $derived(Boolean(review && ((dayPlan !== undefined && review.plan.baseDayPlanRevision !== (dayPlan?.revision ?? null))
    || (preferences && review.preferencesRevision !== preferences.revision))));
  const changedTasks = $derived(review?.plan.reviewedTasks?.filter(task =>
    (review?.observedRevisions.get(task.publicId) ?? 0) > task.revision) ?? []);
  const startCandidates = $derived(draft && clock ? clock.candidates(draft.start) : []);
  const endCandidates = $derived(draft && !draft.nextPublicId && clock ? clock.candidates(draft.end) : []);
  const draftStart = $derived(draft && chooseInstant(startCandidates, draft.startOccurrence, draft.originalStart));
  const draftEnd = $derived(draft?.nextPublicId && draft.block && draftStart !== undefined
    ? draftStart + (draft.block.endAt - draft.block.startAt)
    : draft && chooseInstant(endCandidates, draft.endOccurrence, draft.originalEnd));
  const elapsed = $derived(Boolean(draft?.block && (draft.serverElapsed || isElapsedTaskBlock(draft.block, now))));
  const liveBlock = $derived(range?.blocks.find(block => block.publicId === draft?.block?.publicId));
  const blockNeedsReload = $derived(staleEditor || Boolean(draft?.block && rangeCurrent && liveBlock?.revision !== draft.block.revision));
  const preferencesNeedReload = $derived(staleEditor || Boolean(preferencesBase && preferencesCurrent && preferencesBase.revision !== preferences?.revision));
  const canContinue = $derived(Boolean(elapsed && liveBlock && !isClosedTaskBlock(liveBlock)));
  const canPlace = $derived(draft?.nextPublicId ? canContinue : !elapsed && (!draft?.task ||
    (canScheduleTask && tasks.some(task => task.publicId === draft?.task?.publicId))));
  const draftLocked = $derived(Boolean(draft?.block?.locked && !draft.nextPublicId));
  /** The open editor can take a time from a click on the grid. */
  const choosing = $derived(Boolean(draft && canPlace && !draftLocked && !locked && !blockNeedsReload && preferences?.timezone === draft.timezone));
  /** Drawn on the grid: where a dragged item would land, or where the open editor would put its block. */
  const outline = $derived.by(() => {
    if (hover) return hover;
    if (!draft || !canPlace || draftStart === undefined || draftEnd === undefined || draftEnd <= draftStart) return undefined;
    if (draft.block && !draft.nextPublicId && draftStart === draft.block.startAt && draftEnd === draft.block.endAt) return undefined;
    return { startAt: draftStart, endAt: draftEnd };
  });
  const formTitle = $derived(draft?.nextPublicId ? 'Schedule again' : draft?.block ? 'Edit time block' : 'New time block');
  const draftTaskId = $derived(draft?.task?.publicId ?? draft?.block?.taskPublicId);

  $effect(() => {
    const ends = [...(range?.blocks ?? []), ...(draft?.block ? [draft.block] : [])]
      .filter(block => block.taskPublicId && block.endAt > now).map(block => block.endAt);
    if (!ends.length) return;
    const timer = setTimeout(() => now = Date.now(), Math.min(2_147_483_647, Math.max(0, Math.min(...ends) - Date.now())));
    return () => clearTimeout(timer);
  });

  const restored = recoverDraft('calendar', () => dirty ? {
    mode, selectedDate: selectedDate || date, selections, preferencesBase, draft: $state.snapshot(draft),
    trayDepth: new Map(Array.from(trayWatches, ([status, pages]) => [status, pages.requestedPages] as const)),
    proposed, placementCheck, review, retry: pending ?? retry, staleEditor, confirmingRemove,
  } : undefined);
  if (restored) {
    mode = restored.mode;
    selectedDate = restored.selectedDate;
    selections = restored.selections;
    preferencesBase = restored.preferencesBase;
    draft = restored.draft;
    proposed = restored.proposed;
    placementCheck = restored.placementCheck;
    review = restored.review;
    retry = restored.retry;
    staleEditor = restored.staleEditor;
    confirmingRemove = restored.confirmingRemove;
    if (restored.retry) error = 'Could not confirm the change. Retry to check the same operation.';
  }

  onDestroy(() => {
    alive = false;
    for (const check of selectedChecks.values()) check.stop();
    onDirtyChange?.(false);
  });

  $effect(() => { onDirtyChange?.(dirty); });

  $effect(() => {
    if (!connected) {
      placementRequest++;
      checking = false;
      invalidatePlacement();
    }
  });

  // Another week is read whole again, whatever the last one held.
  $effect(() => {
    void weekStart(date);
    narrowed = false;
  });

  $effect(() => {
    if (!clock || selectedDate || disabled || !connected || dirty || checking) return;
    const updateDay = () => { todayAt = Date.now(); };
    const onVisibility = () => { if (!document.hidden) updateDay(); };
    updateDay();
    const timer = window.setInterval(updateDay, 30_000);
    window.addEventListener('focus', updateDay);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', updateDay);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  });

  function readError(source: Read, reason: unknown) {
    if (!alive) return;
    const code = errorCode(reason);
    if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') {
      onWorkspaceUnavailable?.();
      return;
    }
    reads[source] = code === 'CALENDAR_RANGE_LIMIT'
      ? 'There are too many records to show this day.'
      : 'Could not load ' + { preferences: 'scheduling preferences', calendar: 'the calendar', plan: 'the day plan', tasks: 'tasks' }[source] + '.';
    if (code === 'UNAUTHENTICATED') onUnauthenticated();
  }

  $effect(() => {
    void readRetry;
    let current = true;
    const stop = watchQuery(client, calendarApi.preferences, { workspaceId }, next => {
      const socket = client.connectionState();
      if (!current || !socket.isWebSocketConnected) return;
      preferences = next;
      preferencesConnection = socket.connectionCount;
      reads.preferences = '';
    }, reason => { if (current) readError('preferences', reason); });
    return () => { current = false; stop(); };
  });

  $effect(() => {
    void readRetry;
    const timezone = preferences?.timezone;
    const view = narrowed ? 'day' : 'week';
    if (!timezone || !rangeDate || !addDays(rangeDate, 7)) return;
    const key = rangeKey;
    let current = true;
    reads.calendar = '';
    const stop = watchQuery(client, calendarApi.list, { workspaceId, timezone, localDate: rangeDate, view }, next => {
      const socket = client.connectionState();
      if (!current || !socket.isWebSocketConnected) return;
      reads.calendar = '';
      calendarRead = { key, value: next, at: new Date(), connection: socket.connectionCount };
    }, reason => {
      if (!current) return;
      calendarRead = undefined;
      // A week with too many records is read a day at a time instead.
      if (view === 'week' && errorCode(reason) === 'CALENDAR_RANGE_LIMIT') narrowed = true;
      else readError('calendar', reason);
    });
    return () => { current = false; stop(); };
  });

  $effect(() => {
    void readRetry;
    const localDate = date;
    if (!localDate) return;
    let current = true;
    reads.plan = '';
    // The object envelope distinguishes an SDK-cached empty plan from a new empty result.
    const stop = watchQuery(client, calendarApi.dayPlan, { workspaceId, localDate, envelope: true }, next => {
      const socket = client.connectionState();
      if (!current || !socket.isWebSocketConnected) return;
      reads.plan = '';
      planRead = { date: localDate, value: next.plan, connection: socket.connectionCount };
    }, reason => {
      if (!current) return;
      planRead = undefined;
      readError('plan', reason);
    });
    return () => { current = false; stop(); };
  });

  onMount(() => {
    const pages = new SvelteMap<TrayStatus, TrayPage>();
    let queued = false;
    let active = true;
    function publish() {
      if (queued) return;
      queued = true;
      // One Convex transition can move a task between two status subscriptions.
      queueMicrotask(() => {
        queued = false;
        if (!active) return;
        tray = taskStatuses.flatMap(status => pages.get(status) ?? []);
      });
    }
    for (const status of taskStatuses) {
      const watcher = watchPages<CalendarTask>(pageSize,
        (paginationOpts, receive, fail) => {
          pageConnections.set(paginationOpts, undefined);
          const stop = watchQuery(client, api.listTasks, { workspaceId, filter: { kind: 'status', status }, paginationOpts }, result => {
            const socket = client.connectionState();
            if (!socket.isWebSocketConnected) return;
            observeTaskRevisions(result.page);
            pageConnections.set(paginationOpts, socket.connectionCount);
            receive(result);
          }, fail);
          return () => { stop(); pageConnections.delete(paginationOpts); };
        },
        (rows, cursor, loading) => { pages.set(status, { rows, cursor, loading }); publish(); },
        reason => readError('tasks', reason), restored?.trayDepth.get(status));
      trayWatches.set(status, watcher);
    }
    return () => {
      active = false;
      for (const watcher of trayWatches.values()) watcher.stop();
    };
  });

  function observeTaskRevisions(rows: CalendarTask[]) {
    const attempt = pending ?? retry;
    const revisions = review?.observedRevisions ?? (attempt?.kind === 'preview' ? attempt.context.observedRevisions : undefined);
    if (!revisions) return;
    for (const task of rows) {
      const previous = revisions.get(task.publicId);
      if (previous !== undefined && previous < task.revision) revisions.set(task.publicId, task.revision);
    }
  }

  function checkSelections(ids: string[]) {
    for (const [id, check] of selectedChecks) {
      if (ids.includes(id)) continue;
      check.stop();
      selectedChecks.delete(id);
    }
    for (const id of ids) {
      if (selectedChecks.has(id)) continue;
      let active = true;
      const stop = () => { active = false; unsubscribe(); };
      const unsubscribe = watchQuery(client, api.getTask, { workspaceId, publicId: id }, task => {
        const socket = client.connectionState();
        if (!active || !alive || !socket.isWebSocketConnected) return;
        if (task) observeTaskRevisions([task]);
        if (!task || task.status === 'done' || task.status === 'archived') {
          removeSelection(id);
        } else {
          selectedChecks.set(id, { task, stop, connection: socket.connectionCount });
        }
      }, reason => {
        if (!active || !alive) return;
        selectedChecks.set(id, { failed: true, stop });
        const code = errorCode(reason);
        if (code === 'UNAUTHENTICATED') onUnauthenticated();
        if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') onWorkspaceUnavailable?.();
      });
      selectedChecks.set(id, { stop });
    }
  }

  $effect(() => {
    const ids = trayReady ? outsidePage : [];
    untrack(() => checkSelections(ids));
  });

  $effect(() => {
    const expiresAt = review?.plan.expiresAt;
    previewExpired = expiresAt !== undefined && expiresAt <= Date.now();
    if (expiresAt === undefined || expiresAt <= Date.now()) return;
    const timer = setTimeout(() => previewExpired = true, expiresAt - Date.now());
    return () => clearTimeout(timer);
  });

  function reloadReads() {
    readRetry++;
    checkSelections([]);
    reads.tasks = '';
    for (const watcher of trayWatches.values()) watcher.restart();
  }

  function loadMoreTasks() {
    for (const watcher of trayWatches.values()) watcher.loadMore();
  }

  function changeDate(next: string, followToday = false) {
    if (periodDisabled || !validDate(next) || !addDays(next, 7)) return;
    const changed = next !== date;
    if (followToday) todayAt = Date.now();
    selectedDate = followToday ? '' : next;
    if (!changed) return;
    selections = [];
    message = '';
    error = '';
    drag = undefined;
    hover = undefined;
  }

  function changeMode(next: CalendarMode) {
    if (periodDisabled || mode === next) return;
    mode = next;
    writePreference(viewKey, next);
    message = '';
    error = '';
    drag = undefined;
    hover = undefined;
  }

  async function execute(attempt: Attempt) {
    switch (attempt.kind) {
      case 'block': {
        const { command } = attempt.args;
        const receipt = await client.mutation(calendarApi.block, attempt.args);
        if (!alive) return;
        if (attempt.keepPlacementDraft && command.kind === 'block.update' && draft?.block) {
          draft.block = { ...draft.block, title: command.title ?? undefined, revision: receipt.revision };
          draft.title = command.title ?? '';
          resetFeedback();
          message = 'Time block title saved. Review the placement when ready.';
          return;
        }
        closeBlock();
        message = command.kind === 'block.continue' ? 'New time block scheduled.'
          : command.kind === 'block.remove' ? 'Time block removed.' : 'Time block saved.';
        break;
      }
      case 'preferences':
        await client.mutation(calendarApi.savePreferences, attempt.args);
        if (!alive) return;
        closePreferences();
        message = 'Scheduling preferences saved.';
        break;
      case 'preview': {
        const plan = await client.mutation(calendarApi.preview, attempt.args);
        if (!alive) return;
        review = { ...attempt.context, plan, taskNames: plan.reviewedTasks
          ? new Map(plan.reviewedTasks.map(task => [task.publicId, task.title])) : attempt.context.taskNames };
        await tick();
        if (alive) document.getElementById(reviewHeadingId)?.focus();
        break;
      }
      case 'apply':
        await client.mutation(calendarApi.apply, attempt.args);
        if (!alive) return;
        closePreview();
        selections = [];
        message = 'Day plan applied.';
        break;
    }
  }

  function rejectAttempt(attempt: Attempt, code: string, reason: unknown) {
    if (attempt.kind === 'block') {
      if (code === 'BLOCK_ELAPSED' && draft?.block) {
        draft.serverElapsed = true;
        proposed = undefined;
        placementCheck = undefined;
      }
      if (attempt.args.command.kind === 'block.continue' && (code === 'BLOCK_NOT_ELAPSED' || code === 'INVALID_ARGUMENT')) {
        proposed = undefined;
        placementCheck = undefined;
      }
      if (code === 'CALENDAR_CONFLICT') {
        proposed = undefined;
        placementCheck = { ...placementCheck, conflicts: placementConflicts(reason) };
      }
      if (['REVISION_CONFLICT', 'BLOCK_LOCKED', 'BLOCK_UNAVAILABLE', 'TASK_CLOSED', 'TASK_UNAVAILABLE'].includes(code)) {
        staleEditor = true;
        proposed = undefined;
        confirmingRemove = false;
      }
    } else if (attempt.kind === 'preferences' && code === 'REVISION_CONFLICT') {
      staleEditor = true;
    } else if (attempt.kind === 'apply'
      && ['REVISION_CONFLICT', 'PLAN_CONTEXT_CHANGED', 'PLAN_EXPIRED', 'PLAN_UNAVAILABLE', 'PLAN_NOT_PENDING'].includes(code)) {
      review = undefined;
      focusAfterClose = previewTrigger;
    }
  }

  function attemptReady(attempt: Attempt) {
    if (disabled || !preferencesCurrent) return false;
    if (attempt.kind === 'preferences') return true;
    if (!rangeCurrent) return false;
    if (attempt.kind === 'block') return true;
    return planCurrent && canScheduleTask;
  }

  async function perform(attempt: Attempt) {
    const socket = client.connectionState();
    if (!alive || pending || !attemptReady(attempt) || !socket.isWebSocketConnected || socket.connectionCount !== preferencesConnection) return;
    pending = attempt;
    retry = undefined;
    dismissingRetry = false;
    message = '';
    error = '';
    try {
      await execute(attempt);
    } catch (reason) {
      if (!alive) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') onUnauthenticated();
      else if (code === 'WORKSPACE_UNAVAILABLE') onWorkspaceUnavailable?.();
      else if (code) {
        error = writeError(code);
        rejectAttempt(attempt, code, reason);
      } else {
        retry = attempt;
        error = 'Could not confirm the change. Retry to check the same operation.';
      }
    } finally {
      if (alive) pending = undefined;
    }
  }

  function writeError(code: string) {
    switch (code) {
      case 'REVISION_CONFLICT': return 'This record changed. Review the latest version before saving again.';
      case 'BLOCK_UNAVAILABLE': return 'This time block is no longer available.';
      case 'BLOCK_LOCKED': return 'This block is now locked. Reload the block to review it.';
      case 'BLOCK_ELAPSED': return 'This task block has ended. Use Schedule again to choose a new time.';
      case 'BLOCK_NOT_ELAPSED': return 'This task block is still in progress. Schedule it again after it ends.';
      case 'TASK_CLOSED': return 'Completed or archived tasks keep their historical time blocks.';
      case 'TASK_UNAVAILABLE': return 'A selected task is no longer available. Review your selection.';
      case 'CALENDAR_CONFLICT': return 'This time overlaps a calendar reservation.';
      case 'CALENDAR_RANGE_LIMIT': return 'There are too many records to confirm availability for this time.';
      case 'PLAN_CONTEXT_CHANGED': return 'Calendar or task context changed. Generate a new preview to review the latest plan.';
      case 'PLAN_EXPIRED': return 'This plan preview expired. Generate a new preview to continue.';
      case 'PLAN_NOT_PENDING':
      case 'PLAN_UNAVAILABLE': return 'This plan preview is no longer available. Generate a new preview.';
      case 'INVALID_ARGUMENT': return 'The calendar rejected these values. Review the date, time, and scheduling settings.';
      case 'FORBIDDEN': return 'You do not have permission to change this calendar.';
      default: return 'The calendar could not save this change.';
    }
  }

  function resetFeedback() {
    message = '';
    error = '';
    placementCheck = undefined;
    proposed = undefined;
    confirmingRemove = false;
    staleEditor = false;
    drag = undefined;
    hover = undefined;
  }

  async function focusEditor() {
    await tick();
    if (alive) editorRegion?.focus();
  }

  function openBlock(opener: EventTarget | null | undefined, options: { block?: Block; task?: CalendarTask; interval?: Interval } = {}) {
    if (!clock || !preferences || navigationDisabled) return false;
    const { block, task, interval } = options;
    if (task && (!canScheduleTask || !tasks.some(row => row.publicId === task.publicId))) return false;
    // A new block is offered the next quarter hour today, or nine in the morning on another day.
    const next = (Math.floor(Date.now() / slot) + 1) * slot;
    const startAt = interval?.startAt ?? block?.startAt
      ?? (date === today && daySpan && next < daySpan.endAt ? next : clock.resolve(`${date}T09:00`, true));
    const endAt = interval?.endAt ?? block?.endAt ?? (startAt === undefined ? undefined : startAt + defaultLength(task));
    if (startAt === undefined || endAt === undefined) return false;
    resetFeedback();
    now = Date.now();
    draftOpener = opener instanceof HTMLElement ? opener : undefined;
    draft = { block, task, publicId: block?.publicId ?? crypto.randomUUID(), timezone: preferences.timezone,
      title: block?.title ?? '', start: clock.input(startAt), end: clock.input(endAt), originalStart: startAt, originalEnd: endAt };
    void focusEditor();
    return true;
  }

  function scheduleAgain() {
    if (!canContinue || locked || blockNeedsReload || !draft?.block || !clock) return;
    const start = (Math.floor(Date.now() / slot) + 1) * slot;
    draft.nextPublicId = crypto.randomUUID();
    draft.start = clock.input(start);
    draft.startOccurrence = start;
    invalidatePlacement();
    void focusEditor();
  }

  $effect(() => {
    const opener = focusAfterClose;
    if (!opener || navigationDisabled) return;
    focusAfterClose = undefined;
    untrack(() => restoreFocus(opener));
  });

  function restoreFocus(opener: HTMLElement) {
    if (!alive || (document.activeElement !== document.body && !editorRegion?.contains(document.activeElement))) return;
    // The list of tasks is drawn again when the editor closes, so the button that opened it is found by its task.
    void tick().then(() => {
      if (!alive || (document.activeElement !== document.body && !editorRegion?.contains(document.activeElement))) return;
      if (opener.isConnected) opener.focus();
      else if (opener.dataset.scheduleTask) {
        side?.querySelector<HTMLButtonElement>(`[data-schedule-task="${CSS.escape(opener.dataset.scheduleTask)}"]`)?.focus();
      }
    });
  }

  function closeBlock() {
    draft = undefined;
    resetFeedback();
    const opener = draftOpener;
    draftOpener = undefined;
    focusAfterClose = opener;
  }

  function openPreferences() {
    if (!preferences || !preferencesCurrent || periodDisabled) return;
    resetFeedback();
    preferencesBase = preferences;
  }

  function closePreferences() {
    preferencesBase = undefined;
    resetFeedback();
    focusAfterClose = preferenceTrigger;
  }

  // The preferences open as a dialog over the calendar, as sheets do on a computer.
  $effect(() => {
    if (!preferenceDialog) return;
    if (preferencesBase && !preferenceDialog.open) preferenceDialog.showModal();
    else if (!preferencesBase && preferenceDialog.open) preferenceDialog.close();
  });

  function invalidatePlacement() {
    proposed = undefined;
    placementCheck = undefined;
    error = '';
    confirmingRemove = false;
  }

  function chooseInstant(options: number[], choice: number | undefined, original: number) {
    if (choice !== undefined && options.includes(choice)) return choice;
    return options.includes(original) ? original : options[0];
  }

  function defaultLength(task: CalendarTask | undefined) {
    return (task?.estimateMinutes && task.estimateMinutes > 0 ? Math.min(task.estimateMinutes, 7 * 1440) : 30) * minuteMs;
  }

  /** Checks the editor's times against meetings and other blocks. Only a clear check offers Save placement. */
  async function reviewPlacement() {
    const current = draft;
    if (!current || !clock || locked || blockNeedsReload || !canPlace || (current.block?.locked && !current.nextPublicId)) return;
    if (preferences?.timezone !== current.timezone) {
      error = 'The scheduling time zone changed. Cancel this edit and open the block again.';
      return;
    }
    invalidatePlacement();
    const { block, title, task, publicId, timezone, nextPublicId } = current;
    const startAt = draftStart;
    const endAt = draftEnd;
    if (startAt === undefined || endAt === undefined) {
      error = 'Enter times that exist in ' + timezone + '. Local times can be skipped when clocks change.';
      return;
    }
    if (endAt <= startAt || endAt - startAt > 7 * 1440 * minuteMs) {
      error = 'End must be after start. A block can last up to seven elapsed days.';
      return;
    }
    const interval = { startAt, endAt };
    let command: BlockCommand;
    if (block && nextPublicId) {
      if (startAt <= Date.now()) {
        error = 'Choose a future start for the new time block.';
        return;
      }
      command = { kind: 'block.continue', publicId, expectedRevision: block.revision, nextPublicId, startAt, timezone };
    } else if (!block) {
      if (!task && !title.trim()) {
        error = 'Enter a title for this time block.';
        return;
      }
      command = { kind: 'block.create', publicId, ...interval, timezone,
        ...(task ? { taskPublicId: task.publicId } : {}), ...(title.trim() ? { title: title.trim() } : {}) };
    } else {
      if (isElapsedTaskBlock(block, Date.now())) {
        now = Date.now();
        error = writeError('BLOCK_ELAPSED');
        return;
      }
      if (title.trim() !== (block.title ?? '')) {
        error = 'Save the title before reviewing a placement change.';
        return;
      }
      if (startAt === block.startAt && endAt === block.endAt) {
        error = 'Choose a new start or end time to change the placement.';
        return;
      }
      const target = { publicId, expectedRevision: block.revision, timezone };
      command = endAt - startAt === block.endAt - block.startAt
        ? { kind: 'block.move', ...target, startAt }
        : { kind: 'block.resize', ...target, ...interval };
    }
    checking = true;
    const request = ++placementRequest;
    const connection = client.connectionState().connectionCount;
    const currentRequest = () => alive && request === placementRequest && client.connectionState().isWebSocketConnected &&
      client.connectionState().connectionCount === connection;
    try {
      const result = await client.query(calendarApi.check, { workspaceId, ...interval, ...(block && !nextPublicId ? { publicId } : {}) });
      if (!currentRequest()) return;
      placementCheck = { ...result, interval };
      if (!result.conflicts.length) proposed = { command, interval };
    } catch (reason) {
      if (!currentRequest()) return;
      if (errorCode(reason) === 'UNAUTHENTICATED') onUnauthenticated();
      else if (errorCode(reason) === 'WORKSPACE_UNAVAILABLE') onWorkspaceUnavailable?.();
      else error = errorCode(reason) === 'CALENDAR_RANGE_LIMIT'
        ? writeError('CALENDAR_RANGE_LIMIT') : 'Could not check availability. Review the placement again.';
    } finally {
      if (alive && request === placementRequest) checking = false;
    }
  }

  function saveBlock(command: BlockCommand) {
    if (locked || blockNeedsReload) return;
    if (command.kind === 'block.create' && command.taskPublicId && !canPlace) return;
    if (command.kind === 'block.continue' && (!canContinue || command.startAt <= Date.now())) {
      invalidatePlacement();
      error = 'Review the task and choose a future start for the new time block.';
      return;
    }
    if ((command.kind === 'block.move' || command.kind === 'block.resize') && draft?.block && isElapsedTaskBlock(draft.block, Date.now())) {
      invalidatePlacement();
      now = Date.now();
      error = writeError('BLOCK_ELAPSED');
      return;
    }
    const args = { workspaceId, operationId: crypto.randomUUID(), command };
    const keepPlacementDraft = command.kind === 'block.update' && !elapsed && draft?.block
      && (draftStart !== draft.block.startAt || draftEnd !== draft.block.endAt);
    void perform({ kind: 'block', args, keepPlacementDraft: Boolean(keepPlacementDraft) });
  }

  function blockAction(kind: 'block.update' | 'block.lock' | 'block.unlock' | 'block.remove') {
    if (!draft?.block) return;
    const target = { publicId: draft.block.publicId, expectedRevision: draft.block.revision };
    if (kind === 'block.update') {
      const title = draft.title.trim();
      if (!title && !draft.block.taskPublicId) {
        error = 'Enter a title for this time block.';
        return;
      }
      saveBlock({ ...target, kind, title: title || null });
    } else saveBlock({ ...target, kind });
  }

  function reloadBlock() {
    if (!draft?.block || !clock) return;
    const latest = range?.blocks.find(block => block.publicId === draft?.publicId);
    if (!latest || isClosedTaskBlock(latest)) {
      closeBlock();
      error = 'This block is no longer editable in this view.';
      return;
    }
    if (latest.revision <= draft.block.revision) {
      error = 'The latest block has not loaded yet. Try again after the calendar updates.';
      return;
    }
    const opener = draftOpener;
    draft = undefined;
    openBlock(opener, { block: latest });
  }

  function savePreferences(values: PreferenceValues, revision: number) {
    if (busy || !preferencesCurrent || preferencesNeedReload) return;
    const args = { workspaceId, operationId: crypto.randomUUID(), expectedRevision: revision, preferences: values };
    void perform({ kind: 'preferences', args });
  }

  function reloadPreferences() {
    if (!preferences || !preferencesBase || preferences.revision <= preferencesBase.revision) {
      error = 'The latest preferences have not loaded yet. Try again after they update.';
      return;
    }
    resetFeedback();
    preferencesBase = preferences;
  }

  function selectTask(task: CalendarTask, included: boolean) {
    if (navigationDisabled) return;
    if (included && !selectedIds.includes(task.publicId) && selections.length < maxSelected) {
      selections = [...selections, { publicId: task.publicId, title: task.title }];
    } else if (!included) removeSelection(task.publicId);
    error = '';
  }

  function removeSelection(id: string) {
    selections = selections.filter(task => task.publicId !== id);
  }

  function previewPlan() {
    if (!canPreview || !preferences) return;
    const preferencesRevision = preferences.revision;
    const args = { workspaceId, localDate: date, operationId: crypto.randomUUID(), taskPublicIds: [...selectedIds],
      expectedDayPlanRevision: dayPlan?.revision ?? null };
    const selected = tasks.filter(task => selectedIds.includes(task.publicId));
    const taskNames = new Map(selected.map(task => [task.publicId, task.title]));
    const observedRevisions = new SvelteMap(selected.map(task => [task.publicId, task.revision] as const));
    void perform({ kind: 'preview', args, context: { preferencesRevision, taskNames, observedRevisions } });
  }

  function closePreview() {
    review = undefined;
    resetFeedback();
    focusAfterClose = previewTrigger;
  }

  function applyPlan() {
    const plan = review?.plan;
    if (!plan || locked || !planCurrent || !canScheduleTask || planStale || changedTasks.length || Date.now() >= plan.expiresAt) return;
    const args = { workspaceId, operationId: crypto.randomUUID(), publicId: plan.publicId, expectedRevision: plan.revision };
    void perform({ kind: 'apply', args });
  }

  function startDrag(event: DragEvent, item: Drag) {
    if (navigationDisabled || !event.dataTransfer || (item.kind === 'task' ? !canScheduleTask : isElapsedTaskBlock(item.block, Date.now()))) {
      event.preventDefault();
      return;
    }
    event.stopPropagation();
    drag = item;
    event.dataTransfer.setData(dragMime, item.kind);
    event.dataTransfer.effectAllowed = item.kind === 'task' ? 'copy' : 'move';
  }

  function endDrag() {
    drag = undefined;
    hover = undefined;
  }

  /** The instant under the pointer in a day, to the nearest quarter hour. */
  function instantAt(event: MouseEvent, day: Interval) {
    if (!(event.currentTarget instanceof HTMLElement)) return undefined;
    const top = event.currentTarget.getBoundingClientRect().top;
    const slots = Math.round((event.clientY - top) / height(slot));
    return Math.min(day.endAt, day.startAt + Math.max(0, slots) * slot);
  }

  /** Where the dragged item would go if it were dropped at an instant of a day; nothing where it cannot go. */
  function landing(item: Drag, at: number, day: Interval): Interval | undefined {
    if (item.kind === 'task') return at < day.endAt ? { startAt: at, endAt: at + defaultLength(item.task) } : undefined;
    if (item.kind === 'move') return at < day.endAt ? { startAt: at, endAt: at + item.block.endAt - item.block.startAt } : undefined;
    return at > item.block.startAt ? { startAt: item.block.startAt, endAt: at } : undefined;
  }

  function hoverDay(event: DragEvent | undefined, day: Interval) {
    const at = event && drag ? instantAt(event, day) : undefined;
    const next = at === undefined || !drag ? undefined : landing(drag, at, day);
    if (next?.startAt !== hover?.startAt || next?.endAt !== hover?.endAt) hover = next;
  }

  /** A drop opens the editor on the dropped time and checks it; saving stays a step of its own. */
  function drop(event: DragEvent, day: Interval) {
    if (!drag || navigationDisabled || !event.dataTransfer?.types.includes(dragMime)) return;
    event.preventDefault();
    const item = drag;
    drag = undefined;
    hover = undefined;
    if (item.kind !== 'task' && isElapsedTaskBlock(item.block, Date.now())) return;
    const at = instantAt(event, day);
    const interval = at === undefined ? undefined : landing(item, at, day);
    if (!interval) return;
    if (openBlock(undefined, item.kind === 'task' ? { task: item.task, interval } : { block: item.block, interval })) void reviewPlacement();
  }

  /** A click on a day gives the open editor that start, keeping its length, and checks it. */
  function chooseTime(event: MouseEvent, day: Interval) {
    if (!draft || !clock || !choosing) return;
    const at = instantAt(event, day);
    if (at === undefined || at >= day.endAt) return;
    const length = draftStart !== undefined && draftEnd !== undefined && draftEnd > draftStart ? draftEnd - draftStart : defaultLength(draft.task);
    draft.start = clock.input(at);
    draft.startOccurrence = at;
    if (!draft.nextPublicId) {
      draft.end = clock.input(at + length);
      draft.endOccurrence = at + length;
    }
    invalidatePlacement();
    void reviewPlacement();
  }

  function dismissRetry() {
    retry = undefined;
    dismissingRetry = false;
    if (draft) closeBlock();
    if (preferencesBase) closePreferences();
    if (review) closePreview();
    error = 'Retry dismissed. Refresh the calendar to check whether the change was saved.';
  }

  function taskName(publicId: string) { return review?.taskNames.get(publicId) ?? publicId; }

  /** A span of time in words, with the date when it helps: "Sunday, March 8, 12:00 pm CDT–1:00 pm CDT". */
  const between = (zoned: ReturnType<typeof calendarClock>, item: Interval, dated = false) => smallPeriod(zoned.intervalLabel(item, dated));
</script>

{#snippet notices()}
  {#if error}<p role="alert" class="kp-error cal-notice">{error}</p>{/if}
  {#if Object.values(reads).some(Boolean) || selectedReadFailed}
    <div class="cal-notice" role="alert">
      <div class="cal-notice-text">
        {#each Object.values(reads).filter(Boolean) as issue (issue)}<p class="kp-error">{issue}</p>{/each}
        {#if selectedReadFailed}<p class="kp-error">Could not check the selected tasks.</p>{/if}
      </div>
      <button type="button" class="kp-sm" disabled={Boolean(pending)} onclick={reloadReads}>Reload calendar data</button>
    </div>
  {/if}
  {#if retry}
    <div class="cal-notice">
      <button type="button" class="kp-sm kp-sm-primary" disabled={!attemptReady(retry)} onclick={() => retry && perform(retry)}>Retry change</button>
      <button type="button" class="kp-sm" onclick={() => dismissingRetry = !dismissingRetry}>Dismiss retry</button>
      {#if dismissingRetry}
        <p class="cal-notice-text">The change may already have been saved.</p>
        <button type="button" class="kp-sm" onclick={dismissRetry}>Stop retrying</button>
      {/if}
    </div>
  {/if}
{/snippet}

<section class="kp kp-cald" data-view={shown} aria-labelledby="calendar-heading">
  <header class="kp-head">
    <div class="kp-title">
      <h1 id="calendar-heading" tabindex="-1">Calendar</h1>
      <p>{date ? monthFormat.format(new Date(date + 'T12:00:00Z')) : ' '}{#if preferences}<span class="cal-zone">{' · ' + preferences.timezone}</span>{/if}</p>
    </div>
    <div class="cal-controls" role="group" aria-label="Calendar period">
      <button type="button" class="kp-sm" disabled={!clock || periodDisabled} onclick={() => clock && changeDate(clock.date(Date.now()), true)}>Today</button>
      <button type="button" class="kp-iconbtn" aria-label={shown === 'week' ? 'Previous week' : 'Previous day'} disabled={!date || periodDisabled}
        onclick={() => changeDate(addDays(date, shown === 'week' ? -7 : -1))}><Icon name="left" /></button>
      <button type="button" class="kp-iconbtn" aria-label={shown === 'week' ? 'Next week' : 'Next day'} disabled={!date || periodDisabled}
        onclick={() => changeDate(addDays(date, shown === 'week' ? 7 : 1))}><Icon name="right" /></button>
      {#if date}
        <input class="cal-date" type="date" aria-label="Calendar date" value={date} min="0001-01-01" max="9999-12-24"
          disabled={periodDisabled} onchange={event => {
            changeDate(event.currentTarget.value);
            event.currentTarget.value = date;
          }} />
      {/if}
    </div>
    <div class="kp-seg cal-view" role="group" aria-label="Calendar view">
      <button type="button" aria-pressed={shown === 'day'} disabled={periodDisabled} onclick={() => changeMode('day')}>Day</button>
      <button type="button" aria-pressed={shown === 'week'} disabled={periodDisabled || narrowed} onclick={() => changeMode('week')}>Week</button>
    </div>
    <button type="button" class="kp-iconbtn" aria-label="Scheduling preferences" title="Scheduling preferences" aria-haspopup="dialog"
      disabled={!preferencesCurrent || periodDisabled} bind:this={preferenceTrigger} onclick={openPreferences}><Icon name="settings" /></button>
    <button type="button" class="kp-sm kp-sm-primary cal-new" disabled={!range || navigationDisabled}
      onclick={event => openBlock(event.currentTarget)}><Icon name="plus" />New time block</button>
  </header>

  {#if range && calendarRead && !rangeCurrent && !reads.calendar && !reads.preferences}
    <p class="kp-note cal-status" role="status">{connected ? 'Checking for updates…' : 'Offline.'} Calendar last confirmed
      <time datetime={calendarRead.at.toISOString()}>{clockFormat.format(calendarRead.at)}</time>.</p>
  {/if}
  {#if narrowed}<p class="kp-note cal-status" role="status">This week holds too many records to show at once, so the calendar shows one day at a time.</p>{/if}
  {#if range?.outlookMayBeStale}<p class="kp-note cal-status" role="status" data-tone="warning">Outlook availability may be out of date. Check sync details in Settings.</p>{/if}
  {#if !preferencesBase}{@render notices()}{/if}

  <div class="cal-body">
    <div class="cal-main">
      {#if range && clock}
        <CalendarDays {range} {dates} {clock} {now} selectedDate={date} {today} {marked} disabled={navigationDisabled} {choosing}
          chosen={draft?.block?.publicId} {outline} onSelectDate={changeDate} {onOpenTask}
          onEdit={(block, opener) => { if (!navigationDisabled) openBlock(opener, { block }); }}
          onDrag={(event, block, kind) => startDrag(event, { kind, block })} onEndDrag={endDrag} onHover={hoverDay} onDrop={drop} onChoose={chooseTime} />
      {:else if !reads.preferences && !reads.calendar}
        <p class="kp-empty" role="status">{connected ? 'Loading calendar…' : 'Offline. The calendar loads when you reconnect.'}</p>
      {/if}
    </div>

    <aside class="cal-side" bind:this={side}>
      {#if draft}
        <div class="cal-editor" role="region" aria-label="Calendar editor" tabindex="-1" bind:this={editorRegion}>
          <form class="cal-form" aria-label={formTitle} onsubmit={event => { event.preventDefault(); void reviewPlacement(); }}>
            <div class="cal-sidehead">
              <h2>{formTitle}</h2>
              {#if draft.task || draft.block?.taskTitle}<p>{draft.task?.title ?? draft.block?.taskTitle}</p>{/if}
            </div>
            {#if elapsed && draft.block && clock}
              <p class="cal-line">Previous time block · {between(clock, draft.block, true)}</p>
              {#if draft.nextPublicId}
                <p class="kp-note">The new block keeps the same duration. The previous block stays on the calendar.</p>
                {#if liveBlock && isClosedTaskBlock(liveBlock)}<p class="kp-note" role="status">This task is closed.</p>{/if}
              {/if}
            {/if}
            {#if draftLocked}
              <p class="cal-line cal-flag"><Icon name="lock" /><span>{elapsed ? 'This block is locked.' : 'This block is locked. Unlock it to edit the title or time.'}</span></p>
            {/if}
            {#if preferences?.timezone !== draft.timezone}<p role="alert" class="kp-error">The time zone changed. Cancel the draft and open the editor again.</p>{/if}
            <fieldset class="cal-fields" disabled={locked || blockNeedsReload || draftLocked}>
              {#if !draft.nextPublicId}
                <label class="cal-field cal-wide"><span>Block title</span><input type="text" maxlength="300" bind:value={draft.title} oninput={invalidatePlacement} /></label>
              {/if}
              {#if canPlace}
                <label class="cal-field"><span>Start</span><input type="datetime-local" step="any" required bind:value={draft.start} oninput={() => {
                  if (draft) draft.startOccurrence = undefined;
                  invalidatePlacement();
                }} /></label>
                {#if !draft.nextPublicId}
                  <label class="cal-field"><span>End</span><input type="datetime-local" step="any" required bind:value={draft.end} oninput={() => {
                    if (draft) draft.endOccurrence = undefined;
                    invalidatePlacement();
                  }} /></label>
                {/if}
                {#each [{ name: 'Start occurrence', key: 'startOccurrence', choices: startCandidates, selected: draftStart },
                  { name: 'End occurrence', key: 'endOccurrence', choices: endCandidates, selected: draftEnd }] as item (item.key)}
                  {#if clock && item.choices.length > 1}
                    <label class="cal-field"><span>{item.name}</span>
                      <select value={item.selected} onchange={event => {
                        if (draft && item.key === 'startOccurrence') draft.startOccurrence = Number(event.currentTarget.value);
                        if (draft && item.key === 'endOccurrence') draft.endOccurrence = Number(event.currentTarget.value);
                        invalidatePlacement();
                      }}>
                        {#each item.choices as instant, index (instant)}
                          <option value={instant}>{index === 0 ? 'First' : 'Second'} · {smallPeriod(clock.label(instant))}</option>
                        {/each}
                      </select>
                    </label>
                  {/if}
                {/each}
              {/if}
            </fieldset>
            <p class="kp-note">Times in {draft.timezone}.{choosing ? ' Click a time on the calendar to use it.' : ''}</p>
            {#if canPlace && placementMayBeStale}
              <p role="status" class="cal-line" data-tone="warning">Outlook availability may be out of date for this placement.</p>
            {/if}
            {#if canPlace && placementCheck?.conflicts.length}
              <div role="status" class="cal-conflicts">
                <p class="kp-error">Choose a time outside these reservations.</p>
                <ul class="cal-plan">
                  {#each placementCheck.conflicts as conflict (`${conflict.kind}:${conflict.publicId}`)}
                    <li data-kind={conflict.kind === 'event' ? 'event' : 'block'}><strong>{conflict.title ?? (conflict.kind === 'event' ? 'Busy event'
                      : range?.blocks.find(block => block.publicId === conflict.publicId)?.taskTitle ?? 'Time block')}</strong>
                      {#if clock}<span> · {between(clock, conflict, true)}</span>{/if}
                      {#if conflict.locked}<span> · Locked</span>{/if}
                    </li>
                  {/each}
                </ul>
              </div>
            {/if}
            {#if checking}<p role="status" class="kp-note">Checking that time…</p>{/if}
            {#if canPlace && proposed && clock}
              <p role="status" class="cal-available">{placementMayBeStale ? 'No known conflicts' : 'Available'} · {between(clock, proposed.interval, true)}</p>
            {/if}
            {#if confirmingRemove}
              <p role="status" class="cal-line">Remove this time block from the calendar?</p>
              <div class="cal-actions">
                <button type="button" class="kp-sm cal-danger" disabled={locked || blockNeedsReload} onclick={() => blockAction('block.remove')}>Confirm removal</button>
                <button type="button" class="kp-sm" disabled={locked} onclick={() => confirmingRemove = false}>Keep block</button>
              </div>
            {:else}
              <div class="cal-actions">
                {#if blockNeedsReload}
                  <button type="button" class="kp-sm kp-sm-primary" disabled={locked} onclick={reloadBlock}>Reload block</button>
                {:else if draftLocked}
                  <button type="button" class="kp-sm" disabled={locked} onclick={() => blockAction('block.unlock')}>Unlock block</button>
                {:else}
                  {#if canPlace && proposed}
                    <button type="button" class="kp-sm kp-sm-primary" disabled={locked || preferences?.timezone !== draft.timezone}
                      onclick={() => proposed && saveBlock(proposed.command)}>Save placement</button>
                  {/if}
                  {#if canPlace}
                    <button type="submit" class="kp-sm" class:kp-sm-primary={!proposed} disabled={locked || preferences?.timezone !== draft.timezone}>Review placement</button>
                  {/if}
                  {#if draft.block && !draft.nextPublicId}
                    <button type="button" class="kp-sm" disabled={locked || draft.title.trim() === (draft.block.title ?? '')} onclick={() => blockAction('block.update')}>Save title</button>
                    <button type="button" class="kp-sm" disabled={locked} onclick={() => blockAction('block.lock')}>Lock block</button>
                    <button type="button" class="kp-sm" disabled={locked} onclick={() => confirmingRemove = true}>Remove block</button>
                  {/if}
                {/if}
                {#if canContinue && !draft.nextPublicId && !blockNeedsReload}
                  <button type="button" class="kp-sm kp-sm-primary" disabled={locked || draft.title.trim() !== (draft.block?.title ?? '')}
                    onclick={scheduleAgain}>Schedule again</button>
                {/if}
                {#if draftTaskId}
                  {@const id = draftTaskId}
                  <a class="kp-sm" href={taskHref(id)} onclick={event => onOpenTask(event, id)}>Open task</a>
                {/if}
                <button type="button" class="kp-sm" disabled={Boolean(pending || retry || checking)} onclick={closeBlock}>Cancel</button>
              </div>
            {/if}
          </form>
        </div>
      {:else if review}
        {@const plan = review.plan}
        {@const planClock = calendarClock(plan.timezone)}
        <section class="cal-review" aria-labelledby={reviewHeadingId}>
          <div class="cal-sidehead">
            <h2 id={reviewHeadingId} tabindex="-1">Review day plan</h2>
            <p>{labelDate(plan.localDate)} · {plan.timezone}</p>
          </div>
          {#if plan.outlookMayBeStale}<p class="cal-line" data-tone="warning">Outlook availability may be out of date for this plan.</p>{/if}
          {#if plan.placements.length}
            <h3 class="kp-group">Proposed blocks</h3>
            <ul class="cal-plan">
              {#each plan.placements as placement, index (index)}
                {@const name = taskName(placement.taskPublicId)}
                {@const destination = between(planClock, placement)}
                {#if placement.action === 'add'}
                  <li data-action="add">Add · {name} · {destination}</li>
                {:else if placement.previousStartAt !== undefined && placement.previousEndAt !== undefined}
                  {@const source = between(planClock, { startAt: placement.previousStartAt, endAt: placement.previousEndAt })}
                  <li data-action="move">Move {name} from {source} to {destination}</li>
                {:else}
                  <li data-action="move">Move {name} to {destination} (original time unavailable)</li>
                {/if}
              {/each}
            </ul>
          {:else}<p class="kp-note">No time block changes proposed.</p>{/if}
          {#if plan.confirmedTaskPublicIds?.length}
            <ConfirmedPlanTasks tasks={plan.confirmedTaskPublicIds.map(taskPublicId => ({ taskPublicId, taskTitle: taskName(taskPublicId) }))} />
          {/if}
          {#if plan.unscheduled.length}
            <h3 class="kp-group">Unscheduled</h3>
            <ul class="cal-plan">
              {#each plan.unscheduled as item (item.taskPublicId)}
                <li data-action="unscheduled">{taskName(item.taskPublicId)} · {unscheduledReasons[item.reason]}{item.remainingMinutes === undefined ? '' : ` · ${item.remainingMinutes} min remaining`}</li>
              {/each}
            </ul>
          {/if}
          {#if changedTasks.length}
            <p role="status" class="cal-line" data-tone="warning">{changedTasks.map(task => task.title).join(', ')} changed since this preview.
              {#if pending?.kind !== 'apply' && retry?.kind !== 'apply'}Discard it and generate a new preview.{/if}</p>
          {:else if planStale || previewExpired}
            <p role="status" class="cal-line" data-tone="warning">{planStale ? 'The day plan or preferences changed.' : 'This preview expired.'} Discard it and generate a new preview.</p>
          {/if}
          <div class="cal-actions">
            <button type="button" class="kp-sm kp-sm-primary" disabled={locked || !planCurrent || !canScheduleTask || planStale || changedTasks.length > 0 || previewExpired} onclick={applyPlan}>Apply plan</button>
            <button type="button" class="kp-sm" disabled={Boolean(pending || retry)} onclick={closePreview}>Discard preview</button>
          </div>
        </section>
      {:else}
        <section class="cal-tray" aria-label="To schedule">
          <div class="cal-sidehead">
            <h2>To schedule</h2>
            {#if date}<p>{labelDate(date)}</p>{/if}
          </div>
          <p class="kp-note">Choose a task to give it a time, or drag it onto the calendar. Tick tasks to have a day plan place them for you.</p>
          {#if dayPlan?.needsReplan}<p role="status" class="cal-line" data-tone="warning">This day plan needs review.</p>{/if}
          {#if trayBusy && !tasks.length}<p role="status" class="kp-note">Loading tasks…</p>
          {:else if !tasks.length && !reads.tasks && !selectedIds.length}<p class="kp-note">No open tasks to schedule.</p>{/if}
          {#if unconfirmed.length && !selectedReadFailed && trayReady}<p role="status" class="kp-note">Checking selected tasks…</p>{/if}
          {#if unconfirmed.length}
            <ul class="cal-tasks" aria-label="Selections awaiting confirmation">
              {#each selections.filter(task => unconfirmed.includes(task.publicId)) as task (task.publicId)}
                <li class="cal-task"><span class="cal-task-name">{task.title}</span>
                  <button type="button" class="kp-sm" aria-label={'Remove ' + task.title + ' from plan'}
                    disabled={navigationDisabled} onclick={() => removeSelection(task.publicId)}>Remove</button></li>
              {/each}
            </ul>
          {/if}
          <div class="cal-groups">
            {#each taskGroups as group (group.label)}
              {#if group.rows.length}
                <h3 class="kp-group">{group.label}</h3>
                <ul class="cal-tasks" aria-label={group.label}>
                  {#each group.rows as task (task.publicId)}
                    {@const ready = !navigationDisabled && canScheduleTask && Boolean(range)}
                    <li class="cal-task" class:cal-task-ready={ready} draggable={ready}
                      ondragstart={event => startDrag(event, { kind: 'task', task })} ondragend={endDrag}>
                      <input type="checkbox" aria-label={'Include ' + task.title + ' in plan'} checked={selectedIds.includes(task.publicId)}
                        disabled={navigationDisabled || (selectedIds.length >= maxSelected && !selectedIds.includes(task.publicId))}
                        onchange={event => selectTask(task, event.currentTarget.checked)} />
                      <button type="button" class="cal-task-name" data-quick-task={task.publicId} data-schedule-task={task.publicId} aria-label={'Schedule ' + task.title}
                        disabled={!ready} onclick={event => openBlock(event.currentTarget, { task })}>{task.title}</button>
                      {#if task.estimateMinutes}<span class="cal-dur"><span aria-hidden="true">{formatMinutes(task.estimateMinutes)}</span><span
                        class="kp-sr">{spokenMinutes(task.estimateMinutes)}</span></span>{/if}
                    </li>
                  {/each}
                </ul>
              {/if}
            {/each}
          </div>
          {#if tray.some(page => page.cursor !== null)}
            <button type="button" class="kp-sm cal-more" disabled={trayBusy || navigationDisabled || Boolean(reads.tasks)} onclick={loadMoreTasks}>Load more tasks</button>
          {/if}
          <p class="kp-note">Meetings are read-only. A striped block is a private meeting.</p>
          <!-- The day plan's button stays in reach under a long list. -->
          <div class="cal-trayfoot">
            {#if selectedIds.length}<p class="kp-note">{selectedIds.length} of {maxSelected} tasks selected</p>{/if}
            <button type="button" class="kp-sm kp-sm-primary" bind:this={previewTrigger} disabled={!canPreview}
              onclick={previewPlan}><Icon name="spark" />Preview day plan</button>
          </div>
        </section>
      {/if}
    </aside>
  </div>

  <!-- Scheduling preferences open over the calendar. The dialog stays while a save is in doubt. -->
  <dialog class="kp-sheet cal-preferences" bind:this={preferenceDialog} aria-label="Scheduling preferences"
    oncancel={event => { if (pending || retry) event.preventDefault(); }} onclose={() => { if (preferencesBase) closePreferences(); }}>
    {#if preferencesBase}
      <div class="kp-sheet-head">
        <h2>Scheduling preferences</h2>
        <button type="button" class="kp-iconbtn" aria-label="Close" disabled={Boolean(pending || retry)} onclick={closePreferences}><Icon name="close" /></button>
      </div>
      <div class="kp-sheet-body">
        {@render notices()}
        {#key preferencesBase.revision}
          <PreferenceEditor base={preferencesBase} disabled={busy || !preferencesCurrent || preferencesNeedReload} cancelDisabled={Boolean(pending || retry)}
            onSubmit={savePreferences} onCancel={closePreferences} />
        {/key}
        {#if preferencesNeedReload}
          <button type="button" class="kp-sm kp-sm-primary cal-reload" disabled={busy || !preferencesCurrent} onclick={reloadPreferences}>Load latest preferences</button>
        {/if}
      </div>
    {/if}
  </dialog>

  {#if message}
    {#key message}
      <Toast {message} onDismiss={() => { message = ''; }} />
    {/key}
  {/if}
</section>

<style>
  /* The page fills the window's panel: the grid and the side column scroll, the page does not. */
  .kp-cald { box-sizing: border-box; min-block-size: 420px; }
  .kp-cald .kp-head { flex-wrap: wrap; gap: 8px; }
  .cal-zone { white-space: nowrap; }
  .cal-controls { display: flex; align-items: center; gap: 4px; }
  .cal-date { box-sizing: border-box; block-size: 28px; min-block-size: 28px; padding: 0 8px; border: 1px solid var(--planner-border); border-radius: 6px;
    background: transparent; color: var(--planner-text); font-size: 13px; color-scheme: inherit; }
  .cal-view { flex: none; }
  .cal-new { gap: 6px; }
  .cal-new :global(.k-icon) { inline-size: 14px; block-size: 14px; stroke-width: 2; }
  .cal-status { margin: 0; }
  .cal-notice { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0; }
  .cal-notice-text { flex: 1 1 12rem; margin: 0; color: var(--planner-text-secondary); font-size: 13px; }
  .cal-notice-text p { margin: 0; }

  .cal-body { display: grid; flex: 1; grid-template-columns: minmax(0, 1fr) 340px; gap: 0 20px; min-block-size: 0; }
  .cal-main { position: relative; display: flex; flex-direction: column; min-inline-size: 0; min-block-size: 0; }
  .cal-main > :global(.cald) { flex: 1; }

  /* The side column: what is still to schedule, or the editor of the block that was chosen. */
  .cal-side { display: flex; flex-direction: column; min-inline-size: 0; min-block-size: 0; padding-inline-start: 20px;
    border-inline-start: 1px solid var(--kp-faint); overflow-y: auto; overscroll-behavior: contain; }
  .cal-tray, .cal-review, .cal-form { display: flex; flex-direction: column; gap: 8px; min-inline-size: 0; }
  .cal-editor:focus { outline: none; }
  .cal-sidehead h2, .cal-review h2 { margin: 0; font-size: 16px; line-height: 24px; font-weight: 600; letter-spacing: 0; overflow-wrap: anywhere; }
  .cal-sidehead h2:focus { outline: none; }
  .cal-sidehead p { margin: 0; color: var(--planner-text-muted); font-size: 13px; overflow-wrap: anywhere; }
  .cal-line { margin: 0; color: var(--planner-text-secondary); font-size: 13px; }
  .cal-flag { display: flex; align-items: flex-start; gap: 6px; }
  .cal-flag :global(.k-icon) { inline-size: 14px; block-size: 14px; margin-block-start: 3px; }
  .kp-cald .kp-note, .kp-cald .kp-error { margin: 0; }
  .cal-available { margin: 0; color: var(--planner-success); font-size: 13px; font-weight: 500; }

  .cal-groups { display: flex; flex-direction: column; gap: 6px; }
  .cal-groups .kp-group { margin-block-start: 6px; }
  .cal-tasks { display: flex; flex-direction: column; gap: 6px; margin: 0; padding: 0; list-style: none; }
  .cal-task { display: flex; align-items: center; gap: 10px; box-sizing: border-box; min-block-size: 36px; padding: 6px 12px; border-radius: 8px;
    background: var(--kp-card); box-shadow: var(--kp-shadow); }
  .cal-task-ready { cursor: grab; }
  .cal-task input { flex: none; inline-size: 15px; block-size: 15px; margin: 0; accent-color: var(--planner-accent); }
  .kp-cald .cal-task-name { flex: 1; min-inline-size: 0; min-block-size: 0; padding: 0; border: 0; border-radius: 0; background: transparent; color: var(--planner-text);
    font-size: 14px; line-height: 20px; font-weight: 400; text-align: start; overflow-wrap: anywhere; }
  .kp-cald button.cal-task-name:enabled { cursor: pointer; }
  .kp-cald button.cal-task-name:disabled { background: transparent; color: var(--planner-text-secondary); }
  .cal-dur { flex: none; padding: 0 6px; border-radius: 4px; background: var(--planner-hover); color: var(--planner-text-secondary); font-size: 11px;
    font-weight: 600; line-height: 18px; font-variant-numeric: tabular-nums; }
  .cal-tray { flex: 1; }
  .cal-more { align-self: flex-start; }
  .cal-trayfoot { position: sticky; inset-block-end: 0; z-index: 1; display: flex; flex-direction: column; align-items: stretch; gap: 8px;
    margin-block-start: auto; padding-block: 12px 4px; background: var(--planner-background); }
  .cal-trayfoot .kp-sm { gap: 6px; }
  .cal-trayfoot :global(.k-icon) { inline-size: 14px; block-size: 14px; }

  .cal-fields { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; min-inline-size: 0; margin: 0; padding: 0; border: 0; }
  .cal-field { display: flex; flex-direction: column; gap: 4px; min-inline-size: 0; }
  .cal-field > span { color: var(--planner-text-muted); font-size: 12px; font-weight: 600; letter-spacing: 0.02em; }
  .kp-cald .cal-field :is(input, select) { box-sizing: border-box; inline-size: 100%; block-size: 32px; min-block-size: 32px; padding: 0 10px;
    border: 1px solid var(--planner-border); border-radius: 6px; background: transparent; font-size: 13px; color-scheme: inherit; }
  .cal-actions { display: flex; flex-wrap: wrap; gap: 8px; }
  .kp-cald .cal-danger:enabled { border-color: var(--planner-error); color: var(--planner-error); }
  .cal-conflicts { display: flex; flex-direction: column; gap: 6px; }
  .cal-reload { align-self: flex-start; }

  .kp-cald .cal-preferences { inline-size: min(640px, calc(100vw - 48px)); }

  @media (hover: hover) {
    .cal-task:has(.cal-task-name:enabled:hover) { background: var(--kp-card-hover, var(--planner-surface-raised)); }
  }

  /* A day on its own is kept to a readable width in the middle of a wide window; a week takes all of it. */
  @media (min-width: 50.01rem) {
    .kp-cald.kp-cald { max-inline-size: none; block-size: 100%; padding-block-start: 0; }
    .kp-cald.kp-cald[data-view='day'] { max-inline-size: 1180px; }
  }

  /* A window as narrow as a phone, kept on this page by unsaved work: the columns stack and the page scrolls. */
  @media (max-width: 50rem) {
    .cal-body { grid-template-columns: minmax(0, 1fr); gap: 16px; }
    .cal-main > :global(.cald) { flex: none; block-size: 60vh; }
    .cal-side { padding-inline-start: 0; border-inline-start: 0; overflow: visible; }
    .cal-zone { display: none; }
  }
</style>
