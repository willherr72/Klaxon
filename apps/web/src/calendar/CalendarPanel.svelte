<script lang="ts">
  import type { FunctionArgs } from 'convex/server';
  import { recoverDraft } from '../draft-recovery';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { api, errorCode, pageSize, type TaskStatus } from '../contracts';
  import { watchPages } from '../watch-pages';
  import { watchQuery } from '../watch-query';
  import { addDays, calendarClock, height, labelDate, minuteMs, overlaps, validDate, weekStart } from './calendar-clock';
  import { calendarApi, isClosedTaskBlock, isElapsedTaskBlock, placementConflicts, unscheduledReasons, type Block, type BlockCommand, type CalendarMode,
    type CalendarProps, type CalendarRange, type CalendarTask, type PlacementCheck, type DayPlan, type Interval,
    type PlanPreview, type Preferences, type PreferenceValues } from './calendar-contract';
  import CalendarGrid from './CalendarGrid.svelte';
  import ConfirmedPlanTasks from './ConfirmedPlanTasks.svelte';
  import PreferenceEditor from './PreferenceEditor.svelte';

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

  let alive = true;
  let mode = $state<CalendarMode>('day');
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
  let taskTray: HTMLElement;
  let editorRegion = $state<HTMLDivElement>();
  let preferenceTrigger: HTMLButtonElement;
  let previewTrigger: HTMLButtonElement;
  let reviewHeading = $state<HTMLHeadingElement>();
  let proposed = $state.raw<{ command: BlockCommand; interval: Interval }>();
  let placementCheck = $state.raw<PlacementCheck & { interval?: Interval }>();
  let review = $state.raw<ReviewContext & { plan: PlanPreview }>();
  let previewExpired = $state(false);
  let drag: Drag | undefined;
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
  const rangeDate = $derived(mode === 'week' ? weekStart(date) : date);
  const rangeKey = $derived(JSON.stringify([preferences?.timezone, rangeDate, mode]));
  const range = $derived(calendarRead?.key === rangeKey ? calendarRead.value : undefined);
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
  const taskGroups = $derived.by(() => {
    const startAt = mode === 'day' ? range?.startAt : clock?.midnight(date);
    const endAt = mode === 'day' ? range?.endAt : clock?.midnight(addDays(date, 1));
    if (!range || startAt === undefined || endAt === undefined || startAt >= endAt) {
      return [{ label: 'Active tasks', rows: tasks }];
    }
    const day = { startAt, endAt };
    const scheduled = new Set(range.blocks.filter(block => overlaps(block, day)).map(block => block.taskPublicId));
    return [
      { label: 'Without a block on this day', rows: tasks.filter(task => !scheduled.has(task.publicId)) },
      { label: 'With a block on this day', rows: tasks.filter(task => scheduled.has(task.publicId)) },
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
  const formTitle = $derived(draft?.nextPublicId ? 'Schedule again' : draft?.block ? 'Edit time block' : 'New time block');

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
      ? 'There are too many records to show this period. Try a smaller range.'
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
    if (!timezone || !rangeDate || !addDays(rangeDate, mode === 'week' ? 7 : 1)) return;
    const key = rangeKey;
    let current = true;
    reads.calendar = '';
    const stop = watchQuery(client, calendarApi.list, { workspaceId, timezone, localDate: rangeDate, view: mode }, next => {
      const socket = client.connectionState();
      if (!current || !socket.isWebSocketConnected) return;
      reads.calendar = '';
      calendarRead = { key, value: next, at: new Date(), connection: socket.connectionCount };
    }, reason => {
      if (!current) return;
      calendarRead = undefined;
      readError('calendar', reason);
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
  }

  function changeMode(next: CalendarMode) {
    if (periodDisabled || mode === next) return;
    mode = next;
    message = '';
    error = '';
    drag = undefined;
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
        if (alive) reviewHeading?.focus();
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
  }

  async function focusEditor() {
    await tick();
    if (alive) editorRegion?.focus();
  }

  function openBlock(opener: EventTarget | null | undefined, options: { block?: Block; task?: CalendarTask; interval?: Interval } = {}) {
    if (!clock || !preferences || navigationDisabled) return;
    const { block, task, interval } = options;
    if (task && (!canScheduleTask || !tasks.some(row => row.publicId === task.publicId))) return;
    const startAt = interval?.startAt ?? block?.startAt ?? clock.resolve(`${date}T09:00`, true);
    const endAt = interval?.endAt ?? block?.endAt ?? (startAt === undefined ? undefined : startAt + defaultLength(task));
    if (startAt === undefined || endAt === undefined) return;
    resetFeedback();
    now = Date.now();
    draftOpener = opener instanceof HTMLElement ? opener : undefined;
    draft = { block, task, publicId: block?.publicId ?? crypto.randomUUID(), timezone: preferences.timezone,
      title: block?.title ?? '', start: clock.input(startAt), end: clock.input(endAt), originalStart: startAt, originalEnd: endAt };
    void focusEditor();
  }

  function scheduleAgain() {
    if (!canContinue || locked || blockNeedsReload || !draft?.block || !clock) return;
    const slot = 15 * minuteMs;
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
    if (opener.isConnected) opener.focus();
    else if (opener.dataset.scheduleTask) {
      taskTray?.querySelector<HTMLButtonElement>(`[data-schedule-task="${CSS.escape(opener.dataset.scheduleTask)}"]`)?.focus();
    }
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
    void focusEditor();
  }

  function closePreferences() {
    preferencesBase = undefined;
    resetFeedback();
    focusAfterClose = preferenceTrigger;
  }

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

  async function checkPlacement(event: SubmitEvent) {
    event.preventDefault();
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
    void focusEditor();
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

  function drop(event: DragEvent, day: Interval) {
    if (!drag || navigationDisabled || !event.dataTransfer?.types.includes(dragMime) || !(event.currentTarget instanceof HTMLElement)) return;
    event.preventDefault();
    const item = drag;
    drag = undefined;
    if (item.kind !== 'task' && isElapsedTaskBlock(item.block, Date.now())) return;
    const top = event.currentTarget.getBoundingClientRect().top;
    const slot = 15 * minuteMs;
    const slots = Math.round((event.clientY - top) / height(slot));
    const at = Math.min(day.endAt, day.startAt + Math.max(0, slots) * slot);
    if (item.kind === 'task') {
      if (at >= day.endAt) return;
      openBlock(undefined, { task: item.task, interval: { startAt: at, endAt: at + defaultLength(item.task) } });
    } else if (item.kind === 'move' && at < day.endAt) {
      openBlock(undefined, { block: item.block, interval: { startAt: at, endAt: at + item.block.endAt - item.block.startAt } });
    } else if (item.kind === 'resize' && at > item.block.startAt) {
      openBlock(undefined, { block: item.block, interval: { startAt: item.block.startAt, endAt: at } });
    }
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
</script>

<div class="calendar-view">
  <div class="calendar-toolbar">
    <div><h1>Calendar</h1>{#if preferences}<p class="calendar-muted">{preferences.timezone}</p>{/if}</div>
    <div class="calendar-actions">
      <button type="button" disabled={!preferencesCurrent || periodDisabled} bind:this={preferenceTrigger} onclick={openPreferences}>Scheduling preferences</button>
      <button type="button" class="calendar-primary" disabled={!range || navigationDisabled}
        onclick={event => openBlock(event.currentTarget)}>New time block</button>
    </div>
  </div>
  <div class="calendar-toolbar calendar-date-bar">
    <div class="calendar-actions" role="group" aria-label="Calendar period">
      <button type="button" aria-label="Previous period" disabled={!date || periodDisabled}
        onclick={() => changeDate(addDays(date, mode === 'week' ? -7 : -1))}>←</button>
      <button type="button" disabled={!clock || periodDisabled} onclick={() => clock && changeDate(clock.date(Date.now()), true)}>Today</button>
      <button type="button" aria-label="Next period" disabled={!date || periodDisabled}
        onclick={() => changeDate(addDays(date, mode === 'week' ? 7 : 1))}>→</button>
      {#if date}
        <input type="date" aria-label="Calendar date" value={date} min="0001-01-01" max="9999-12-24"
          disabled={periodDisabled} onchange={event => {
            changeDate(event.currentTarget.value);
            event.currentTarget.value = date;
          }} />
      {/if}
    </div>
    <div class="calendar-actions" role="group" aria-label="Calendar view">
      <button type="button" aria-pressed={mode === 'day'} disabled={periodDisabled} onclick={() => changeMode('day')}>Day</button>
      <button type="button" aria-pressed={mode === 'week'} disabled={periodDisabled} onclick={() => changeMode('week')}>Week</button>
    </div>
  </div>

  {#if range && calendarRead}
    <p class="calendar-muted" role="status">Calendar last confirmed
      <time datetime={calendarRead.at.toISOString()}>{calendarRead.at.toLocaleString()}</time>.
      {#if !connected}Offline.{:else if !rangeCurrent && !reads.calendar && !reads.preferences}Checking for updates…{/if}
    </p>
  {/if}
  {#if message}<p role="status" class="calendar-success">{message}</p>{/if}
  {#if error}<p role="alert" class="calendar-error">{error}</p>{/if}
  {#if Object.values(reads).some(Boolean) || selectedReadFailed}
    <div class="calendar-error" role="alert">
      {#each Object.values(reads).filter(Boolean) as issue (issue)}<p>{issue}</p>{/each}
      {#if selectedReadFailed}<p>Could not check the selected tasks.</p>{/if}
      <button type="button" disabled={Boolean(pending)} onclick={reloadReads}>Reload calendar data</button>
    </div>
  {/if}
  {#if retry}
    <div class="calendar-actions">
      <button type="button" class="calendar-primary" disabled={!attemptReady(retry)} onclick={() => retry && perform(retry)}>Retry change</button>
      <button type="button" onclick={() => dismissingRetry = !dismissingRetry}>Dismiss retry</button>
    </div>
    {#if dismissingRetry}
      <p>The change may already have been saved.</p>
      <button type="button" onclick={dismissRetry}>Stop retrying</button>
    {/if}
  {/if}

  {#if draft || preferencesBase}
    <div class="calendar-editor-region" role="region" aria-label="Calendar editor" tabindex="-1" bind:this={editorRegion}>
      {#if draft}
        <form class="calendar-editor" aria-label={formTitle} onsubmit={checkPlacement}>
          <h3>{formTitle}</h3>
          {#if draft.task || draft.block?.taskTitle}<p>{draft.task?.title ?? draft.block?.taskTitle}</p>{/if}
          {#if elapsed && draft.block && clock}
            <p>Previous time block · {clock.intervalLabel(draft.block, true)}</p>
            {#if draft.nextPublicId}
              <p>The new block keeps the same duration. The previous block stays on the calendar.</p>
              {#if liveBlock && isClosedTaskBlock(liveBlock)}<p role="status">This task is closed.</p>{/if}
            {/if}
          {/if}
          {#if draft.block?.locked && !draft.nextPublicId}
            <p>{elapsed ? 'This block is locked.' : 'This block is locked. Unlock it to edit the title or time.'}</p>
          {/if}
          {#if preferences?.timezone !== draft.timezone}<p role="alert">The time zone changed. Cancel the draft and open the editor again.</p>{/if}
          <fieldset class="calendar-fields" disabled={locked || blockNeedsReload || Boolean(draft.block?.locked && !draft.nextPublicId)}>
            {#if !draft.nextPublicId}
              <label>Block title <input type="text" maxlength="300" bind:value={draft.title} oninput={invalidatePlacement} /></label>
            {/if}
            {#if canPlace}
              <label>Start <input type="datetime-local" step="any" required bind:value={draft.start} oninput={() => {
                if (draft) draft.startOccurrence = undefined;
                invalidatePlacement();
              }} /></label>
              {#if !draft.nextPublicId}
                <label>End <input type="datetime-local" step="any" required bind:value={draft.end} oninput={() => {
                  if (draft) draft.endOccurrence = undefined;
                  invalidatePlacement();
                }} /></label>
              {/if}
              {#each [{ name: 'Start occurrence', key: 'startOccurrence', choices: startCandidates, selected: draftStart },
                { name: 'End occurrence', key: 'endOccurrence', choices: endCandidates, selected: draftEnd }] as item (item.key)}
                {#if clock && item.choices.length > 1}
                  <label>{item.name}
                    <select value={item.selected} onchange={event => {
                      if (draft && item.key === 'startOccurrence') draft.startOccurrence = Number(event.currentTarget.value);
                      if (draft && item.key === 'endOccurrence') draft.endOccurrence = Number(event.currentTarget.value);
                      invalidatePlacement();
                    }}>
                      {#each item.choices as instant, index (instant)}
                        <option value={instant}>{index === 0 ? 'First' : 'Second'} · {clock.label(instant)}</option>
                      {/each}
                    </select>
                  </label>
                {/if}
              {/each}
            {/if}
          </fieldset>
          <p class="calendar-muted">Times in {draft.timezone}.</p>
          {#if canPlace && placementMayBeStale}
            <p role="status">Outlook availability may be out of date for this placement.</p>
          {/if}
          {#if canPlace && placementCheck?.conflicts.length}
            <div role="status" class="calendar-error">
              <p>Choose a time outside these reservations.</p>
              <ul>
                {#each placementCheck.conflicts as conflict (`${conflict.kind}:${conflict.publicId}`)}
                  <li><strong>{conflict.title ?? (conflict.kind === 'event' ? 'Busy event'
                    : range?.blocks.find(block => block.publicId === conflict.publicId)?.taskTitle ?? 'Time block')}</strong>
                    {#if clock}<span> · {clock.intervalLabel(conflict, true)}</span>{/if}
                    {#if conflict.locked}<span> · Locked</span>{/if}
                  </li>
                {/each}
              </ul>
            </div>
          {/if}
          {#if canPlace && proposed && clock}
            <p role="status">{placementMayBeStale ? 'No known conflicts' : 'Available'} · {clock.intervalLabel(proposed.interval, true)}</p>
          {/if}
          {#if confirmingRemove}
            <p role="status">Remove this time block from the calendar?</p>
            <div class="calendar-actions">
              <button type="button" disabled={locked || blockNeedsReload} onclick={() => blockAction('block.remove')}>Confirm removal</button>
              <button type="button" disabled={locked} onclick={() => confirmingRemove = false}>Keep block</button>
            </div>
          {:else}
            <div class="calendar-actions">
              {#if blockNeedsReload}
                <button type="button" disabled={locked} onclick={reloadBlock}>Reload block</button>
              {:else if draft.block?.locked && !draft.nextPublicId}
                <button type="button" disabled={locked} onclick={() => blockAction('block.unlock')}>Unlock block</button>
              {:else}
                {#if canPlace && proposed}
                  <button type="button" class="calendar-primary" disabled={locked || preferences?.timezone !== draft.timezone}
                    onclick={() => proposed && saveBlock(proposed.command)}>Save placement</button>
                {/if}
                {#if canPlace}
                  <button type="submit" class:calendar-primary={!proposed} disabled={locked || preferences?.timezone !== draft.timezone}>Review placement</button>
                {/if}
                {#if draft.block && !draft.nextPublicId}
                  <button type="button" disabled={locked || draft.title.trim() === (draft.block.title ?? '')} onclick={() => blockAction('block.update')}>Save title</button>
                  <button type="button" disabled={locked} onclick={() => blockAction('block.lock')}>Lock block</button>
                  <button type="button" disabled={locked} onclick={() => confirmingRemove = true}>Remove block</button>
                {/if}
              {/if}
              {#if canContinue && !draft.nextPublicId && !blockNeedsReload}
                <button type="button" class="calendar-primary" disabled={locked || draft.title.trim() !== (draft.block?.title ?? '')}
                  onclick={scheduleAgain}>Schedule again</button>
              {/if}
              <button type="button" disabled={Boolean(pending || retry || checking)} onclick={closeBlock}>Cancel</button>
            </div>
          {/if}
        </form>
      {:else if preferencesBase}
        {#key preferencesBase.revision}
          <PreferenceEditor base={preferencesBase} disabled={busy || !preferencesCurrent || preferencesNeedReload} cancelDisabled={Boolean(pending || retry)}
            onSubmit={savePreferences} onCancel={closePreferences} />
        {/key}
        {#if preferencesNeedReload}<button type="button" disabled={busy || !preferencesCurrent} onclick={reloadPreferences}>Load latest preferences</button>{/if}
      {/if}
    </div>
  {/if}

  {#if review}
    {@const plan = review.plan}
    {@const planClock = calendarClock(plan.timezone)}
    <section class="calendar-editor" aria-labelledby="calendar-review-heading">
      <h3 id="calendar-review-heading" tabindex="-1" bind:this={reviewHeading}>Review day plan</h3>
      <p>{labelDate(plan.localDate)} · {plan.timezone}</p>
      {#if plan.outlookMayBeStale}<p>Outlook availability may be out of date for this plan.</p>{/if}
      {#if plan.placements.length}
        <h4>Proposed blocks</h4>
        <ul>
          {#each plan.placements as placement, index (index)}
            {@const name = taskName(placement.taskPublicId)}
            {@const destination = planClock.intervalLabel(placement)}
            {#if placement.action === 'add'}
              <li>Add · {name} · {destination}</li>
            {:else if placement.previousStartAt !== undefined && placement.previousEndAt !== undefined}
              {@const source = planClock.intervalLabel({ startAt: placement.previousStartAt, endAt: placement.previousEndAt })}
              <li>Move {name} from {source} to {destination}</li>
            {:else}
              <li>Move {name} to {destination} (original time unavailable)</li>
            {/if}
          {/each}
        </ul>
      {:else}<p>No time block changes proposed.</p>{/if}
      {#if plan.confirmedTaskPublicIds?.length}
        <ConfirmedPlanTasks tasks={plan.confirmedTaskPublicIds.map(taskPublicId => ({ taskPublicId, taskTitle: taskName(taskPublicId) }))} />
      {/if}
      {#if plan.unscheduled.length}
        <h4>Unscheduled</h4>
        <ul>
          {#each plan.unscheduled as item (item.taskPublicId)}
            <li>{taskName(item.taskPublicId)} · {unscheduledReasons[item.reason]}{item.remainingMinutes === undefined ? '' : ` · ${item.remainingMinutes} min remaining`}</li>
          {/each}
        </ul>
      {/if}
      {#if changedTasks.length}
        <p role="status">{changedTasks.map(task => task.title).join(', ')} changed since this preview.
          {#if pending?.kind !== 'apply' && retry?.kind !== 'apply'}Discard it and generate a new preview.{/if}</p>
      {:else if planStale || previewExpired}
        <p role="status">{planStale ? 'The day plan or preferences changed.' : 'This preview expired.'} Discard it and generate a new preview.</p>
      {/if}
      <div class="calendar-actions">
        <button type="button" class="calendar-primary" disabled={locked || !planCurrent || !canScheduleTask || planStale || changedTasks.length > 0 || previewExpired} onclick={applyPlan}>Apply plan</button>
        <button type="button" disabled={Boolean(pending || retry)} onclick={closePreview}>Discard preview</button>
      </div>
    </section>
  {/if}

  <div class="calendar-layout">
    <div class="calendar-main">
      {#if range && clock}
        {#if range.outlookMayBeStale}<p role="status">Outlook availability may be out of date. Check sync details in Settings.</p>{/if}
        {#if !range.blocks.length && !range.events.length}<p class="calendar-muted">No blocks or events.</p>{/if}
        <CalendarGrid {range} {mode} {clock} {now} selectedDate={date} disabled={navigationDisabled} onSelectDate={changeDate} {onOpenTask}
          onEdit={(block, event) => openBlock(event.currentTarget, { block })} onDrag={(event, block, kind) => startDrag(event, { kind, block })}
          onDrop={drop} onEndDrag={() => drag = undefined} />
      {:else if !reads.preferences && !reads.calendar}<p role="status">Loading calendar…</p>{/if}
    </div>
    <aside class="calendar-tray" aria-label="Tasks to schedule" bind:this={taskTray}>
      <h3>Tasks to schedule</h3>
      {#if date}<p class="calendar-muted">Plan for {labelDate(date)}</p>{/if}
      {#if dayPlan?.needsReplan}<p role="status">This day plan needs review.</p>{/if}
      {#if trayBusy && !tasks.length}<p role="status">Loading tasks…</p>
      {:else if !tasks.length && !reads.tasks && !selectedIds.length}<p>No active tasks to schedule.</p>{/if}
      {#if unconfirmed.length && !selectedReadFailed && trayReady}<p role="status">Checking selected tasks…</p>{/if}
      {#if unconfirmed.length}
        <ul aria-label="Selections awaiting confirmation">
          {#each selections.filter(task => unconfirmed.includes(task.publicId)) as task (task.publicId)}
            <li>{task.title} <button type="button" aria-label={'Remove ' + task.title + ' from plan'}
              disabled={navigationDisabled} onclick={() => removeSelection(task.publicId)}>Remove</button></li>
          {/each}
        </ul>
      {/if}
      <div class="calendar-task-groups">
        {#each taskGroups as group (group.label)}
          {#if group.rows.length}
            <h4>{group.label}</h4>
            <ul class="calendar-task-list" aria-label={group.label}>
              {#each group.rows as task (task.publicId)}
                <li>
                  <label class="calendar-check">
                    <input type="checkbox" aria-label={'Include ' + task.title + ' in plan'} checked={selectedIds.includes(task.publicId)}
                      disabled={navigationDisabled || (selectedIds.length >= maxSelected && !selectedIds.includes(task.publicId))}
                      onchange={event => selectTask(task, event.currentTarget.checked)} />
                    <span role="none" draggable={!navigationDisabled && canScheduleTask && Boolean(range)} class:calendar-draggable={!navigationDisabled && canScheduleTask && Boolean(range)}
                      ondragstart={event => startDrag(event, { kind: 'task', task })} ondragend={() => drag = undefined}>{task.title}</span>
                  </label>
                  {#if task.estimateMinutes}<small class="calendar-muted">{task.estimateMinutes} min</small>{/if}
                  <button type="button" data-schedule-task={task.publicId} aria-label={'Schedule ' + task.title} disabled={navigationDisabled || !canScheduleTask || !range}
                    onclick={event => openBlock(event.currentTarget, { task })}>Schedule</button>
                </li>
              {/each}
            </ul>
          {/if}
        {/each}
      </div>
      {#if tray.some(page => page.cursor !== null)}
        <button type="button" disabled={trayBusy || navigationDisabled || Boolean(reads.tasks)} onclick={loadMoreTasks}>Load more tasks</button>
      {/if}
      {#if selectedIds.length}<p class="calendar-muted">{selectedIds.length} of {maxSelected} tasks selected</p>{/if}
      <button type="button" class="calendar-primary" bind:this={previewTrigger} disabled={!canPreview}
        onclick={previewPlan}>Preview day plan</button>
    </aside>
  </div>
</div>
