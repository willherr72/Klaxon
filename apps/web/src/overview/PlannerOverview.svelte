<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { ConvexClient } from 'convex/browser';
  import type { FunctionArgs, FunctionReference, FunctionReturnType } from 'convex/server';
  import { api, conflictRevision, errorCode, taskPlanReviewLimitMessage, taskStatuses } from '../contracts';
  import { calendarEventLabels } from '../calendar/calendar-contract';
  import { calendarClock } from '../calendar/calendar-clock';
  import type { Preferences } from '../calendar/calendar-contract';
  import { adoptDeviceTimezone } from './device-timezone';
  import { watchQuery } from '../watch-query';
  import { dayNoteHref } from '../planner-route';
  import { activityIcon, activityLabel } from '../activity/labels';
  import Icon from '../ui/Icon.svelte';
  import Metric from '../ui/Metric.svelte';
  import PageHeader from '../ui/PageHeader.svelte';
  import Panel from '../ui/Panel.svelte';
  import TaskRow, { type MetaItem } from '../ui/TaskRow.svelte';
  import Toast from '../ui/Toast.svelte';
  import { taskOrigin } from '../ui/task-origin';
  import {
    addDays, localDate, queries, sectionKeys, sections, type ActivityEntry, type NavCounts, type Schedule, type Today,
    type UnplannedCommitments, type Upcoming, type View, type Waiting,
  } from './queries';

  let { client, workspaceId, view, connectionCount, counts, onOpenTask, onUnauthenticated, onWorkspaceUnavailable }: {
    client: ConvexClient; workspaceId: string; view: View; connectionCount?: number; counts?: NavCounts;
    onOpenTask: (id: string) => void; onUnauthenticated: () => void; onWorkspaceUnavailable: () => void;
  } = $props();
  const titles = { today: 'Today', upcoming: 'Upcoming', waiting: 'Waiting' };
  const tabNames = ['Tasks', 'Schedule', 'Activity'] as const;
  type AgendaRow = Today['planned']['items'][number];
  const subtitles = { upcoming: 'Future planned work, deadlines, reminders and follow-ups',
    waiting: 'Keep delegated work from falling through the cracks.' };
  let timezone = $state('');
  const openedAt = Date.now();
  let now = $state(openedAt);
  let asOf = $state(openedAt);
  let dayOffset = $state(0);
  let weekOffset = $state(0);
  let cursors = $state<(string | null)[]>([null]);
  let tab = $state<'Tasks' | 'Schedule' | 'Activity'>('Tasks');
  let today = $state<Today>();
  let earlierCursors = $state.raw<string[]>([]);
  let changingEarlierPage = $state(false);
  // Follow-ups and completed work have their own panels; the priorities list holds what to work on.
  const priorityKeys = sectionKeys.filter(key => key !== 'followUps');
  const visibleSections = $derived(priorityKeys.flatMap(key => {
    const section = today?.[key];
    const keepPage = key === 'earlierPlanned' && (changingEarlierPage || earlierCursors.length > 0);
    return section && (section.items.length || section.partial || keepPage) ? [{ key, section }] : [];
  }));
  let schedule = $state<Schedule>();
  let upcomingMode = $state<'week' | 'unplanned'>('week');
  const withoutPlannedDate = $derived(view === 'upcoming' && upcomingMode === 'unplanned');
  let upcoming = $state<Upcoming | UnplannedCommitments>();
  let weekCursors = $state.raw<(string | null)[]>([null]);
  let unplannedCursors = $state.raw<(string | null)[]>([null]);
  const upcomingCursors = $derived(withoutPlannedDate ? unplannedCursors : weekCursors);
  let cursorWorkspace: string | undefined;
  let cursorWeek: { from: string; timezone: string } | undefined;
  let upcomingResults = $state<HTMLDivElement>();
  let waiting = $state<Waiting>();
  let waitingResults = $state<HTMLDivElement>();
  let projectNames = $state.raw(new Map<string, string>());
  let activity = $state.raw<ActivityEntry[]>();
  type Read = 'preferences' | 'tasks' | 'schedule' | 'upcoming' | 'unplanned' | 'waiting';
  let errors = $state<Partial<Record<Read, string>>>({});
  let confirmations = $state<Partial<Record<Read, { at: number; connectionCount: number }>>>({});
  let checkingTasks = $state(false);
  let denied = false;
  let adoptedZone = false;
  let toggling = $state<string>();
  let toast = $state<{ message: string; tone?: 'error'; undo?: { eventId: string; revision: number }; key: number }>();
  let toastKey = 0;
  let toastFocus = $state(false);
  function notify(next: Omit<NonNullable<typeof toast>, 'key'>, focus = false) {
    toast = { ...next, key: ++toastKey };
    toastFocus = focus;
  }
  let undoing = $state(false);
  const viewReads = $derived<Read[]>(view === 'today' ? ['tasks', 'schedule'] : [withoutPlannedDate ? 'unplanned' : view]);
  const readProblem = $derived([!withoutPlannedDate && errors.preferences, ...viewReads.map(name => errors[name])].filter(Boolean).join(' '));
  const canReturnAfterError = $derived(
    (view === 'waiting' && errors.waiting && cursors.length > 1) ||
    (view === 'today' && errors.tasks && earlierCursors.length > 0) ||
    (view === 'upcoming' && errors[withoutPlannedDate ? 'unplanned' : 'upcoming'] && upcomingCursors.length > 1)
  );
  const lastConfirmed = $derived.by(() => {
    const confirmed = viewReads.flatMap(name => confirmations[name] ?? []);
    if (!confirmed.length) return;
    if (connectionCount !== undefined && (withoutPlannedDate || confirmations.preferences?.connectionCount === connectionCount)
        && confirmed.every(stamp => stamp.connectionCount === connectionCount)
        && !readProblem && !(view === 'today' && checkingTasks)) return;
    return new Date(Math.min(...confirmed.map(stamp => stamp.at)));
  });
  const day = $derived(timezone ? localDate(now, timezone) : '');
  const viewDay = $derived(day ? addDays(day, dayOffset) : '');
  const from = $derived(day ? addDays(day, weekOffset) : '');
  const zoned = $derived(timezone ? calendarClock(timezone) : undefined);
  const clock = $derived(new Intl.DateTimeFormat(undefined, { timeZone: timezone || 'UTC', hour: 'numeric', minute: '2-digit',
    timeZoneName: timezone && timezone !== 'UTC' ? 'shortOffset' : undefined }));
  const shortClock = $derived(new Intl.DateTimeFormat(undefined, { timeZone: timezone || 'UTC', hour: 'numeric', minute: '2-digit' }));
  const hourFormat = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', hour: 'numeric' });
  const dateFormat = new Intl.DateTimeFormat(undefined, {timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric'});
  const longDateFormat = new Intl.DateTimeFormat(undefined, {timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric'});
  const plannedDateFormat = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', dateStyle: 'medium' });
  const relativeTime = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  const formatDay = (date: string) => dateFormat.format(new Date(date + 'T12:00:00Z'));
  const formatLongDay = (date: string) => longDateFormat.format(new Date(date + 'T12:00:00Z'));
  const shortDayFormat = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
  /** Today, Tomorrow or Yesterday when close; otherwise a short date that fits beside the day arrows on a phone. */
  const dayTitle = $derived(dayOffset === 0 ? 'Today' : dayOffset === 1 ? 'Tomorrow' : dayOffset === -1 ? 'Yesterday'
    : viewDay ? shortDayFormat.format(new Date(viewDay + 'T12:00:00Z')) : 'Today');
  /** A readable zone name such as "Central Time", falling back to the IANA name. */
  const zoneName = $derived.by(() => {
    if (!timezone) return '';
    if (timezone === 'UTC' || timezone === 'Etc/UTC') return 'UTC';
    try {
      return new Intl.DateTimeFormat(undefined, { timeZone: timezone, timeZoneName: 'longGeneric' }).formatToParts(now)
        .find(part => part.type === 'timeZoneName')?.value ?? timezone;
    } catch {
      return timezone;
    }
  });
  const timeline = $derived(schedule ? [
    ...schedule.blocks.map(b => ({...b, label: b.title || b.taskTitle || 'Reserved time', statusLabel: undefined, allDay: false,
      kind: (b.taskPublicId ? 'focus' : 'reserved') as 'focus' | 'reserved' | 'event', key: 'block-' + b.publicId})),
    ...schedule.events.map(e => ({...e, ...calendarEventLabels(e), taskPublicId: undefined, kind: 'event' as const, key: 'event-' + e.publicId})),
  ].sort((a,b) => a.startAt - b.startAt || a.key.localeCompare(b.key)) : []);
  const allDay = $derived(timeline.filter(item => item.allDay));
  const timed = $derived(layoutTimeline(timeline.filter(item => !item.allDay)));
  const hourRange = $derived.by(() => {
    const starts = timed.map(item => item.start);
    const ends = timed.map(item => item.end);
    const first = Math.max(0, Math.min(8, ...starts.map(Math.floor)));
    const last = Math.min(24, Math.max(17, ...ends.map(Math.ceil)));
    return { first, last, span: Math.max(1, last - first) };
  });
  const nowHours = $derived(dayOffset === 0 && zoned ? hoursIn(viewDay, now) : undefined);
  const remaining = $derived.by(() => {
    if (!today) return undefined;
    const ids: Record<string, true> = {};
    let partial = false;
    for (const key of ['focus', 'overdue', 'dueToday', 'planned', 'earlierPlanned'] as const) {
      const section = today[key];
      if (!section) continue;
      section.items.forEach(task => { if (task.status !== 'done') ids[task.publicId] = true; });
      partial ||= section.partial;
    }
    return Object.keys(ids).length + (partial ? '+' : '');
  });
  const completedCount = $derived(today?.completed ? today.completed.items.length + (today.completed.partial ? '+' : '') : undefined);
  const waitingCount = $derived(counts ? counts.waiting.count + (counts.waiting.partial ? '+' : '') : undefined);
  const scheduleSummary = $derived.by(() => {
    if (!schedule) return '';
    const events = schedule.events.length;
    const blocks = schedule.blocks.length;
    const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
    return events || blocks ? `${plural(events, 'event')} · ${plural(blocks, 'block')}` : 'Nothing scheduled';
  });

  /** Hours since local midnight of `date` for an instant, clamped to that day. */
  function hoursIn(date: string, instant: number) {
    if (!zoned) return 0;
    const local = zoned.input(instant);
    const localDay = local.slice(0, 10);
    if (localDay < date) return 0;
    if (localDay > date) return 24;
    return Number(local.slice(11, 13)) + Number(local.slice(14, 16)) / 60;
  }

  /** Place overlapping intervals side by side: each cluster of overlaps shares its width evenly. */
  function layoutTimeline<T extends { startAt: number; endAt: number }>(items: T[]) {
    const placed = items.map(item => {
      const start = hoursIn(viewDay, item.startAt);
      return { ...item, start, end: Math.max(start + 0.25, hoursIn(viewDay, item.endAt)), lane: 0, lanes: 1 };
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
  }

  function hourLabel(hour: number) {
    return hourFormat.format(Date.UTC(2000, 0, 1, hour % 24));
  }

  function updateClock(summary: Today | undefined, cutoff: number) {
    const at = Date.now();
    const crossed = (deadline: number) => deadline >= cutoff && deadline < at;
    const expiredDeadline = summary?.nextDeadlineAt !== undefined ? crossed(summary.nextDeadlineAt)
      : summary?.dueToday.items.some(t => t.deadline?.kind === 'instant' && crossed(t.deadline.at));
    const needsUpdate = !timezone || localDate(cutoff, timezone) !== localDate(at, timezone) || expiredDeadline;
    if (needsUpdate) asOf = at;
    now = at;
    return needsUpdate;
  }

  onMount(() => {
    const tick = () => updateClock(today, asOf);
    const timer = window.setInterval(tick, 30_000);
    window.addEventListener('focus', tick);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', tick); };
  });

  function watch<Query extends FunctionReference<'query'>>(query: Query, args: FunctionArgs<Query>, section: Read,
    receive: (value: FunctionReturnType<Query>) => void | false) {
    let active = true;
    const stop = watchQuery(client, query, args, value => {
      if (!active || denied) return;
      if (receive(value) === false) return;
      confirmations[section] = { at: Date.now(), connectionCount: client.connectionState().connectionCount };
      delete errors[section];
    }, error => {
      if (!active || denied) return;
      const code = errorCode(error);
      if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN' || code === 'UNAUTHENTICATED') {
        denied = true;
        if (code === 'UNAUTHENTICATED') onUnauthenticated();
        else onWorkspaceUnavailable();
      } else errors[section] = 'Could not load ' + (section === 'unplanned' ? 'tasks without a planned date' : section) + '.';
    });
    return () => { active = false; stop(); };
  }

  /** Supporting reads (project names, recent activity) never block the page; they only add context. */
  function watchQuietly<Query extends FunctionReference<'query'>>(query: Query, args: FunctionArgs<Query>,
    receive: (value: FunctionReturnType<Query>) => void) {
    let active = true;
    const stop = watchQuery(client, query, args, value => { if (active && !denied) receive(value); }, error => {
      if (active && errorCode(error) === 'UNAUTHENTICATED' && !denied) {
        denied = true;
        onUnauthenticated();
      }
    });
    return () => { active = false; stop(); };
  }

  $effect(() => {
    timezone = '';
    delete errors.preferences;
    if (withoutPlannedDate) return;
    return watch(queries.preferences, {workspaceId}, 'preferences', value => {
      // Unsaved preferences default to UTC; adopt this device's zone once so Today, Calendar and Dot agree.
      if (!adoptedZone && value.publicId === null && adoptDeviceTimezone(client, workspaceId, value as Preferences)) adoptedZone = true;
      timezone = value.timezone;
      if (localDate(asOf, timezone) !== localDate(now, timezone)) asOf = now;
    });
  });
  $effect(() => {
    today = undefined;
    earlierCursors = [];
    changingEarlierPage = false;
    delete errors.tasks;
    delete confirmations.tasks;
    if (view !== 'today' || !viewDay || !zoned) return;
    const args = {workspaceId, localDate: viewDay, timezone};
    const offset = dayOffset;
    const start = zoned.midnight(viewDay);
    // An instant deadline changes the cutoff within the same day. Keep its confirmed
    // summary while the replacement subscription obtains the updated sections.
    $effect(() => {
      if (offset === 0 && localDate(asOf, args.timezone) !== args.localDate) return;
      if (offset !== 0 && start === undefined) return;
      checkingTasks = true;
      // Another day is read as of its start, so its overdue section shows what was late going into that day.
      const cutoff = offset === 0 ? asOf : start!;
      const earlierCursor = earlierCursors.at(-1);
      return watch(queries.today, {...args, asOf: cutoff, ...(earlierCursor ? { earlierCursor } : {})}, 'tasks', value => {
        // A suspended tab may have missed its clock tick while the read was pending.
        if (offset === 0 && updateClock(value, cutoff)) return false;
        today = value;
        checkingTasks = false;
        changingEarlierPage = false;
      });
    });
  });
  $effect(() => {
    schedule = undefined;
    delete errors.schedule;
    delete confirmations.schedule;
    if (view !== 'today' || !viewDay) return;
    return watch(queries.schedule, {workspaceId, localDate: viewDay, timezone, view:'day'}, 'schedule', value => { schedule = value; });
  });
  $effect(() => {
    if (view === 'upcoming') return;
    return watchQuietly(queries.projects, { workspaceId, paginationOpts: { cursor: null, numItems: 100 } }, value => {
      projectNames = new Map(value.page.map(project => [project._id, project.name]));
    });
  });
  $effect(() => {
    activity = undefined;
    if (view !== 'today') return;
    return watchQuietly(queries.activity, { workspaceId, paginationOpts: { cursor: null, numItems: 4 } }, value => {
      activity = value.page;
    });
  });
  $effect(() => {
    const workspace = view === 'upcoming' ? workspaceId : undefined;
    const unplanned = withoutPlannedDate;
    const week = workspace && !unplanned && from ? { workspaceId: workspace, from, timezone } : undefined;
    if (cursorWorkspace !== workspace) {
      cursorWorkspace = workspace;
      cursorWeek = undefined;
      weekCursors = [null];
      unplannedCursors = [null];
    }
    if (week && (cursorWeek?.from !== week.from || cursorWeek.timezone !== week.timezone)) {
      cursorWeek = week;
      weekCursors = [null];
    }
    $effect(() => {
      upcoming = undefined;
      delete errors.upcoming;
      delete errors.unplanned;
      delete confirmations.upcoming;
      delete confirmations.unplanned;
      if (!workspace) return;
      const cursor = upcomingCursors.at(-1) ?? null;
      function receive(value: Upcoming | UnplannedCommitments) {
        upcoming = value;
      }
      if (unplanned) return watch(queries.unplanned, { workspaceId: workspace, cursor }, 'unplanned', receive);
      if (week) return watch(queries.upcoming, { ...week, cursor }, 'upcoming', receive);
    });
  });
  $effect(() => {
    waiting = undefined;
    delete errors.waiting;
    delete confirmations.waiting;
    if (view !== 'waiting') return;
    return watch(queries.waiting, {workspaceId, filter:{kind:'rankedStatus',status:'waiting'},
      paginationOpts:{cursor:cursors[cursors.length - 1],numItems:25}}, 'waiting', value => { waiting = value; });
  });
  function changeEarlierPage(history: string[]) {
    if (!today) return;
    today = { ...today, earlierPlanned: { items: [], partial: false } };
    changingEarlierPage = true;
    delete errors.tasks;
    earlierCursors = history;
    document.getElementById('earlier-planned-heading')?.focus();
  }
  function changeUpcomingPage(history: (string | null)[]) {
    if (withoutPlannedDate) unplannedCursors = history;
    else weekCursors = history;
    upcomingResults?.focus();
  }
  function changeWaitingPage(history: (string | null)[]) {
    cursors = history;
    waitingResults?.focus();
  }

  function useTab(event: KeyboardEvent) {
    if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
    event.preventDefault();
    const index = tabNames.indexOf(tab);
    tab = event.key === 'Home' ? 'Tasks' : event.key === 'End' ? 'Activity'
      : tabNames[(index + (event.key === 'ArrowRight' ? 1 : tabNames.length - 1)) % tabNames.length];
    document.getElementById('overview-tab-' + tab)?.focus();
  }

  /** Section names follow the day being viewed, so another day never says "today". */
  function sectionLabel(key: keyof typeof sections) {
    if (dayOffset === 0) return sections[key];
    return key === 'planned' ? 'Planned for this day' : key === 'dueToday' ? 'Due this day' : sections[key];
  }

  function changeDay(offset: number) {
    dayOffset = offset;
  }

  function metaFor(task: AgendaRow, key: string | undefined = undefined): MetaItem[] {
    const items: MetaItem[] = [];
    const origin = taskOrigin(task.origin, task.originProvider);
    if (origin) items.push({ text: origin.label, icon: origin.icon });
    const project = task.projectId ? projectNames.get(task.projectId) : undefined;
    if (project) items.push({ text: project, icon: 'folder' });
    if (key === 'earlierPlanned' && task.plannedDate) {
      items.push({ text: plannedDateFormat.format(Date.parse(task.plannedDate + 'T12:00:00Z')), datetime: task.plannedDate, srPrefix: 'Planned' });
    }
    if (task.deadline && key !== 'earlierPlanned') {
      const deadline = task.deadline.kind === 'date' ? formatDay(task.deadline.date) : shortClock.format(task.deadline.at);
      items.push({ text: deadline, icon: 'flag', srPrefix: 'Due',
        datetime: task.deadline.kind === 'date' ? task.deadline.date : new Date(task.deadline.at).toISOString() });
    }
    if (task.estimateMinutes) items.push({ text: `${task.estimateMinutes} min`, icon: 'clock' });
    if (task.status === 'in_progress') items.push({ text: taskStatuses.in_progress });
    return items;
  }

  async function toggle(task: { publicId: string; title: string; status?: string; revision?: number; repeats?: true }) {
    if (toggling || connectionCount === undefined || task.revision === undefined) return;
    toggling = task.publicId;
    const status = task.status === 'done' ? 'ready' : 'done';
    const control = document.activeElement;
    try {
      const result = await client.mutation(api.applyTask, { workspaceId, operationId: crypto.randomUUID(), command: {
        kind: 'task.update', publicId: task.publicId, expectedRevision: task.revision, patch: { status },
      } });
      // Completing a repeating task also creates its next occurrence, which the server cannot undo from here.
      const undoable = !(status === 'done' && task.repeats);
      await tick();
      // The completed row moves to another group; keep keyboard users next to the result instead of on <body>.
      const lostFocus = control instanceof HTMLElement && !control.isConnected;
      notify({ message: status === 'done'
        ? `Completed “${task.title}”${undoable ? '' : '. The next occurrence was added.'}` : `Reopened “${task.title}”`,
        undo: undoable ? { eventId: result.activityEventId, revision: result.revision } : undefined }, lostFocus);
    } catch (error) {
      const code = errorCode(error);
      if (code === 'UNAUTHENTICATED') onUnauthenticated();
      else if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') onWorkspaceUnavailable();
      else notify({ tone: 'error', message: conflictRevision(error) !== undefined
        ? 'This task changed on another device. Open it to review the latest version.'
        : code === 'TASK_PLAN_REVIEW_LIMIT' ? taskPlanReviewLimitMessage
        : code ? 'The workspace rejected this change. Your plan is unchanged.'
        : 'Could not confirm the change. Check the task before trying again.' });
    } finally {
      toggling = undefined;
    }
  }

  async function undoLast() {
    const change = toast?.undo;
    if (!change || undoing) return;
    undoing = true;
    try {
      await client.mutation(queries.undo, { workspaceId, eventId: change.eventId, expectedRevision: change.revision,
        operationId: crypto.randomUUID() });
      notify({ message: 'Change undone' }, true);
    } catch (error) {
      const code = errorCode(error);
      if (code === 'UNAUTHENTICATED') onUnauthenticated();
      else if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') onWorkspaceUnavailable();
      else notify({ tone: 'error', message: conflictRevision(error) !== undefined
        ? 'Could not undo. The task changed again; review it in Activity.'
        : code === 'UNDO_UNAVAILABLE' ? 'This change can no longer be undone here. Review it in Activity.'
        : code === 'TASK_PLAN_REVIEW_LIMIT' ? taskPlanReviewLimitMessage
        : code ? 'Could not undo this change. Review it in Activity.'
        : 'Could not confirm the undo. Check Activity before trying again.' }, true);
    } finally {
      undoing = false;
    }
  }

  function ago(at: number) {
    const minutes = Math.round((at - now) / 60_000);
    if (Math.abs(minutes) < 60) return relativeTime.format(minutes, 'minute');
    const hours = Math.round(minutes / 60);
    if (Math.abs(hours) < 24) return relativeTime.format(hours, 'hour');
    return relativeTime.format(Math.round(hours / 24), 'day');
  }
</script>

{#snippet followUpDetails(task: Waiting['page'][number])}
  {#if task.waitingPerson || task.waitingReason}
    <span class="meta-extra">{[task.waitingPerson, task.waitingReason].filter(Boolean).join(' · ')}</span>
  {/if}
  {#if task.followUpDate}
    <span class="meta-extra">Follow up <time datetime={task.followUpDate}>{formatDay(task.followUpDate)}</time></span>
  {/if}
{/snippet}

{#snippet status()}
  {#if lastConfirmed}
    <p class="caption" role="status">Last confirmed <time datetime={lastConfirmed.toISOString()}>{lastConfirmed.toLocaleString()}</time>.
      {#if connectionCount === undefined}Offline.{:else if !readProblem}Checking for updates…{/if}</p>
  {/if}
  {#if readProblem}<p class="problem" role="alert">{readProblem} {canReturnAfterError ? 'Return to the previous page to try again.' : 'Reload this page to try again.'}</p>{/if}
{/snippet}

{#snippet pager(label: string, page: number, previous: (() => void) | undefined, next: (() => void) | undefined)}
  <nav class="pager" aria-label={label}>
    <button class="ghost" disabled={!previous} onclick={previous}>Previous page</button>
    <span aria-live="polite">Page {page}</span>
    <button class="ghost" disabled={!next} onclick={next}>Next page</button>
  </nav>
{/snippet}

<section class="overview" aria-label={titles[view]}>
  {#if view === 'today'}
    <PageHeader eyebrow="Your personal planner" title={dayTitle}>
      {#snippet meta()}
        {#if viewDay}<p class="dateline"><time datetime={viewDay}>{formatLongDay(viewDay)}</time>{#if zoneName}<span aria-hidden="true">·</span><span>{zoneName}</span>{/if}</p>{/if}
      {/snippet}
      {#snippet actions()}
        {#if viewDay}
          <a class="ghost note-link" href={dayNoteHref(viewDay)}><Icon name="note" />{dayOffset === 0 ? 'Open today’s note' : 'Open day note'}</a>
        {/if}
        <div class="datecontrols" role="group" aria-label="Day">
          <button class="iconbtn" aria-label="Previous day" disabled={!viewDay} onclick={() => changeDay(dayOffset - 1)}><Icon name="left" /></button>
          {#if dayOffset !== 0}<button class="ghost" onclick={() => changeDay(0)}>Today</button>{/if}
          <button class="iconbtn" aria-label="Next day" disabled={!viewDay} onclick={() => changeDay(dayOffset + 1)}><Icon name="right" /></button>
        </div>
      {/snippet}
    </PageHeader>
    {@render status()}

    <section class="briefing" aria-labelledby="briefing-title">
      <div class="spark" aria-hidden="true"><Icon name="spark" /></div>
      <div class="briefing-body">
        <h2 id="briefing-title">Daily briefing from Dot</h2>
        {#if today?.briefing}<p>{today.briefing}</p>
        {:else if today}<p class="quiet">No briefing for this day yet. Dot adds one when it plans your day.</p>
        {:else}<p class="quiet">Loading your plan…</p>{/if}
        {#if today?.needsReplan}
          <p id="schedule-review-notice" class="notice" role="status"><Icon name="alert" />Your schedule needs review.</p>
          {#if today.reviewTasks?.items.length}
            <ul class="review-tasks" aria-label="Tasks needing schedule review" aria-describedby="schedule-review-notice">
              {#each today.reviewTasks.items as task (task.publicId)}
                <li><button class="linkish" onclick={() => onOpenTask(task.publicId)}>{task.title}</button></li>
              {/each}
            </ul>
          {/if}
          {#if today.reviewTasks?.partial}<p>There are additional schedule changes to review.</p>{/if}
          <a class="review-calendar" href="#/calendar">Review schedule in Calendar</a>
        {/if}
      </div>
    </section>

    <div class="metrics">
      <Metric label="Remaining" value={remaining} icon="circle" caption="Planned, due or in focus" />
      <Metric label="Completed" value={completedCount} icon="checkcircle" caption="From this day’s plan" tone="success" />
      <Metric label="Waiting" value={waitingCount} icon="hourglass" caption="Delegated or blocked" />
    </div>

    <div class="tabs" role="tablist" aria-label="Today view">
      {#each tabNames as name (name)}
        <button role="tab" id={'overview-tab-' + name} aria-selected={name === tab} aria-controls={'overview-' + name}
          tabindex={name === tab ? 0 : -1} onclick={() => tab = name} onkeydown={useTab}>{name}</button>
      {/each}
    </div>

    <div class="layout">
      <section class="taskcol" id="overview-Tasks" class:inactive={tab !== 'Tasks'} aria-label="Tasks">
        <Panel title={dayOffset === 0 ? 'Today’s priorities' : 'Priorities for this day'} subtitle="Ordered by your daily plan" region={false}>
          {#snippet actions()}
            <a class="iconbtn" href="#/inbox" aria-label="Add task in Inbox"><Icon name="plus" /></a>
          {/snippet}
          {#if !today}
            {#if !errors.tasks && !errors.preferences}<p class="empty" role="status">Loading tasks…</p>{/if}
          {:else if !visibleSections.length}<p class="empty">No tasks for today.</p>
          {:else}
            {#each visibleSections as { key, section } (key)}
              {@const tally = ` · ${section.items.length}${section.partial ? '+' : ''}`}
              {#if key === 'earlierPlanned'}<h3 class="grouphead" id="earlier-planned-heading" tabindex="-1">{sectionLabel(key)}<span aria-hidden="true">{tally}</span></h3>
              {:else}<h3 class="grouphead">{sectionLabel(key)}<span aria-hidden="true">{tally}</span></h3>{/if}
              {#if section.items.length}
                <ul class="rows">{#each section.items as task (task.publicId)}
                  <TaskRow title={task.title} status={task.status} priority={task.priority} meta={metaFor(task, key)}
                    onOpen={() => onOpenTask(task.publicId)} onToggle={() => toggle(task)}
                    toggleBusy={toggling === task.publicId} disabled={connectionCount === undefined || Boolean(toggling)} />
                {/each}</ul>
                {#if section.partial}<p class="more">Showing {section.items.length} {section.items.length === 1 ? 'task' : 'tasks'}</p>{/if}
              {:else if key === 'earlierPlanned' && changingEarlierPage}
                {#if !errors.tasks}<p class="empty" role="status">Loading earlier planned tasks…</p>{/if}
              {:else if key === 'earlierPlanned' && !section.partial}
                <p class="empty">No earlier planned tasks on this page.</p>
              {:else}
                <p class="empty">Only some tasks were checked.</p>
              {/if}
              {#if key === 'earlierPlanned' && (today.earlierPlanned?.nextCursor || earlierCursors.length || changingEarlierPage)}
                {@render pager('Earlier planned task pages', earlierCursors.length + 1,
                  earlierCursors.length ? () => changeEarlierPage(earlierCursors.slice(0, -1)) : undefined,
                  today.earlierPlanned?.nextCursor ? () => today?.earlierPlanned?.nextCursor && changeEarlierPage([...earlierCursors, today.earlierPlanned.nextCursor]) : undefined)}
              {/if}
            {/each}
          {/if}
          {#if today?.completed?.items.length}
            <h3 class="grouphead">Completed<span aria-hidden="true"> · {completedCount}</span></h3>
            <ul class="rows">{#each today.completed.items as task (task.publicId)}
              <TaskRow title={task.title} status="done" meta={metaFor(task)} onOpen={() => onOpenTask(task.publicId)}
                onToggle={() => toggle(task)} toggleBusy={toggling === task.publicId} disabled={connectionCount === undefined || Boolean(toggling)} />
            {/each}</ul>
          {/if}
        </Panel>

        <div class="stacked">
          <Panel title="Waiting on others" subtitle="Follow-ups due by this day" count={today?.followUps.items.length} region={false}>
            {#if !today}
              <p class="empty">Loading follow-ups…</p>
            {:else if !today.followUps.items.length}
              <p class="empty">No follow-ups due.</p>
            {:else}
              <ul class="rows">{#each today.followUps.items as task (task.publicId)}
                <TaskRow title={task.title} status="waiting" meta={metaFor(task)} onOpen={() => onOpenTask(task.publicId)}>
                  {#snippet extra()}{@render followUpDetails(task)}{/snippet}
                </TaskRow>
              {/each}</ul>
            {/if}
            <a class="addrow" href="#/waiting"><Icon name="hourglass" />View all waiting work{waitingCount !== undefined ? ` (${waitingCount})` : ''}</a>
          </Panel>
        </div>
      </section>

      <section class="schedulecol" id="overview-Schedule" class:inactive={tab !== 'Schedule'} aria-label="Schedule">
        <Panel title="Schedule" subtitle={timezone ? `Daily time blocks · ${timezone}` : 'Daily time blocks'} region={false}>
          {#snippet actions()}
            <a class="iconbtn" href="#/calendar" aria-label="Open calendar"><Icon name="calendar" /></a>
          {/snippet}
          <div class="schedule">
            {#if schedule?.outlookMayBeStale}<p class="notice" role="status"><Icon name="alert" />Outlook availability may be out of date. Check sync details in Settings.</p>{/if}
            {#if viewDay}<div class="dayline"><span>{formatLongDay(viewDay)}</span><span>{scheduleSummary}</span></div>{/if}
            {#if !schedule}
              {#if !errors.schedule && !errors.preferences}<p class="empty" role="status">Loading schedule…</p>{/if}
            {:else if !timeline.length}<p class="empty">No scheduled blocks or events.</p>
            {:else}
              {#if allDay.length}
                <ul class="allday" aria-label="All-day events">
                  {#each allDay as item (item.key)}<li><span class="chip">All day</span><span>{item.label}</span>{#if item.statusLabel}<span class="status">{'· ' + item.statusLabel}</span>{/if}</li>{/each}
                </ul>
              {/if}
              {#if timed.length}
                <div class="timeline" style:--hours={hourRange.span}>
                  {#each Array.from({ length: hourRange.span + 1 }, (_, index) => hourRange.first + index) as hour (hour)}
                    <div class="hour" aria-hidden="true" style:top={`${(hour - hourRange.first) / hourRange.span * 100}%`}><span>{hourLabel(hour)}</span><i></i></div>
                  {/each}
                  <ol class="events" aria-label="Timed events and blocks">
                    {#each timed as item (item.key)}
                      {@const style = `top:${(item.start - hourRange.first) / hourRange.span * 100}%;height:calc(${(item.end - item.start) / hourRange.span * 100}% - 2px);left:calc(${item.lane} * (100% / ${item.lanes}));width:calc(100% / ${item.lanes} - 3px)`}
                      {@const when = clock.format(item.startAt) + ' – ' + clock.format(item.endAt)}
                      <li class="event" data-kind={item.kind} data-compact={item.end - item.start < 0.75 || undefined} {style}>
                        {#if item.taskPublicId}
                          {@const id = item.taskPublicId}
                          <button onclick={() => onOpenTask(id)}><b><span class="label">{item.label}</span></b><small>{when} · Focus block</small></button>
                        {:else}
                          <div><b><span class="label">{item.label}</span>{#if item.kind === 'event'}<Icon name="lock" /><span class="sr">, fixed meeting</span>{/if}</b>
                            <small>{when}{item.statusLabel ? ' · ' + item.statusLabel : item.kind === 'reserved' ? ' · Reserved' : ''}</small></div>
                        {/if}
                      </li>
                    {/each}
                  </ol>
                  {#if nowHours !== undefined && nowHours >= hourRange.first && nowHours <= hourRange.last}
                    <div class="now" aria-hidden="true" style:top={`${(nowHours - hourRange.first) / hourRange.span * 100}%`}></div>
                  {/if}
                </div>
                <div class="legend" aria-hidden="true"><span><i class="l-focus"></i>Focus</span><span><i class="l-event"></i>Outlook / fixed</span><span><i class="l-reserved"></i>Reserved</span></div>
              {/if}
            {/if}
          </div>
        </Panel>
      </section>

      <section class="activitycol" id="overview-Activity" class:inactive={tab !== 'Activity'} aria-label="Recent activity">
        <Panel title="Recent activity" subtitle="Changes from you, Dot and integrations" region={false}>
          {#snippet actions()}<a class="ghost" href="#/activity">View all</a>{/snippet}
          {#if activity === undefined}<p class="empty">Loading activity…</p>
          {:else if !activity.length}<p class="empty">No changes recorded yet.</p>
          {:else}
            <ul class="activity">
              {#each activity as entry (entry.eventId)}
                <li><Icon name={activityIcon(entry.action, entry.origin)} />
                  <div><span>{activityLabel(entry.action)}</span><small>{entry.actor}{entry.reason ? ' · ' + entry.reason : ''}</small></div>
                  <time datetime={new Date(entry.createdAt).toISOString()}>{ago(entry.createdAt)}</time></li>
              {/each}
            </ul>
          {/if}
        </Panel>
      </section>
    </div>
  {:else if view === 'upcoming'}
    <PageHeader eyebrow="Workspace" title="Upcoming" subtitle={subtitles.upcoming}>
      {#snippet actions()}
        <nav class="segmented" aria-label="Upcoming views">
          <button aria-pressed={upcomingMode === 'week'} onclick={() => upcomingMode = 'week'}>By week</button>
          <button aria-pressed={withoutPlannedDate} onclick={() => upcomingMode = 'unplanned'}>Without a planned date</button>
        </nav>
      {/snippet}
    </PageHeader>
    {@render status()}
    <div class="sectionpage">
      <Panel title={withoutPlannedDate ? 'Without a planned date' : (from ? `${formatDay(from)} – ${formatDay(addDays(from,6))}` : 'This week')}
        subtitle={withoutPlannedDate ? 'Ready and in-progress tasks across all weeks.' : timezone}>
        {#snippet actions()}
          {#if !withoutPlannedDate}
            <nav class="datecontrols" aria-label="Upcoming weeks">
              <button class="iconbtn" aria-label="Previous week" onclick={() => weekOffset -= 7}><Icon name="left" /></button>
              <button class="ghost" onclick={() => weekOffset = 0} disabled={!weekOffset}>This week</button>
              <button class="iconbtn" aria-label="Next week" onclick={() => weekOffset += 7}><Icon name="right" /></button>
            </nav>
          {/if}
        {/snippet}
        <div bind:this={upcomingResults} tabindex="-1" role="group" aria-label="Upcoming items" class="results">
          {#if !upcoming}
            {#if !readProblem}<p class="empty" role="status">{withoutPlannedDate ? 'Loading tasks…' : 'Loading upcoming items…'}</p>{/if}
          {:else if !upcoming.items.length && withoutPlannedDate}<p class="empty">{upcomingCursors.length > 1 ? 'No tasks on this page.' : 'No commitments without a planned date.'}</p>
          {:else if !upcoming.items.length}<p class="empty">{upcomingCursors.length > 1 ? 'No upcoming items on this page.' : 'Nothing planned or due this week.'}</p>
          {:else}<ul class="rows">{#each upcoming.items as item (('kind' in item ? item.kind : 'task') + ':' + item.publicId)}
            {#if 'status' in item}
              <TaskRow title={item.title} status={item.status} meta={[{ text: taskStatuses[item.status] }]} onOpen={() => onOpenTask(item.publicId)} />
            {:else if item.kind === 'reminder'}
              <li class="agenda-row"><span class="agenda-icon"><Icon name="reminder" /></span>
                <div><span class="agenda-title">{item.title}</span>
                  <small>{formatDay(item.date)}{item.at === undefined ? '' : ' · ' + clock.format(item.at)} · reminder</small>
                  {#if item.dormant}<small>Dormant · Activate in Reminders</small>{/if}</div></li>
            {:else}
              <TaskRow title={item.title} onOpen={() => onOpenTask(item.publicId)}
                meta={[{ text: formatDay(item.date) + (item.at === undefined ? '' : ' · ' + clock.format(item.at)), datetime: item.date,
                  icon: item.kind === 'deadline' ? 'flag' : item.kind === 'follow_up' ? 'hourglass' : 'calendar' },
                  { text: item.kind === 'follow_up' ? 'Follow-up' : item.kind }]} />
            {/if}
          {/each}</ul>{/if}
        </div>
      </Panel>
      {#if upcomingCursors.length > 1 || upcoming?.nextCursor}
        {@render pager('Upcoming item pages', upcomingCursors.length,
          upcomingCursors.length > 1 ? () => changeUpcomingPage(upcomingCursors.slice(0, -1)) : undefined,
          upcoming?.nextCursor ? () => upcoming?.nextCursor && changeUpcomingPage([...upcomingCursors, upcoming.nextCursor]) : undefined)}
      {/if}
    </div>
  {:else}
    <PageHeader eyebrow="Workspace" title="Waiting" subtitle={subtitles.waiting} />
    {@render status()}
    <div class="sectionpage">
      <Panel title="Waiting on others" subtitle="Open follow-ups and delegated work" count={waiting?.page.length}>
        <div bind:this={waitingResults} tabindex="-1" role="group" aria-label="Waiting tasks" class="results">
          {#if !waiting}
            {#if !errors.waiting}<p class="empty" role="status">Loading waiting tasks…</p>{/if}
          {:else}
            {#if !waiting.page.length}<p class="empty">No waiting tasks on this page.</p>{/if}
            <ul class="rows">{#each waiting.page as task (task.publicId)}
              <TaskRow title={task.title} status="waiting" meta={metaFor(task)} onOpen={() => onOpenTask(task.publicId)}>
                {#snippet extra()}{@render followUpDetails(task)}{/snippet}
              </TaskRow>
            {/each}</ul>
          {/if}
        </div>
      </Panel>
      {#if cursors.length > 1 || (waiting && !waiting.isDone)}
        {@render pager('Waiting task pages', cursors.length,
          cursors.length > 1 ? () => changeWaitingPage(cursors.slice(0,-1)) : undefined,
          waiting && !waiting.isDone ? () => waiting && changeWaitingPage([...cursors,waiting.continueCursor]) : undefined)}
      {/if}
    </div>
  {/if}
</section>

<!-- A persistent live region, so the confirmation is announced even though the toast is created with its text. -->
<div class="sr" role="status" aria-live="polite">{toast && toast.tone !== 'error' ? toast.message : ''}</div>
{#if toast?.tone === 'error'}<div class="sr" role="alert">{toast.message}</div>{/if}
{#if toast}
  {#key toast.key}
    <Toast message={toast.message} tone={toast.tone} actionLabel={toast.undo ? 'Undo' : undefined} actionBusy={undoing}
      onAction={toast.undo ? undoLast : undefined} onDismiss={() => { toast = undefined; }} focus={toastFocus} announce={false} />
  {/key}
{/if}

<style>
  .overview {color:var(--planner-text);container-type:inline-size}
  .dateline {display:flex;flex-wrap:wrap;gap:0 6px;margin:0;color:var(--planner-text-muted);font-size:12.5px}
  .caption {margin:0 0 12px;color:var(--planner-text-muted);font-size:12px}
  .problem {margin:0 0 12px;padding:10px 12px;border:1px solid color-mix(in srgb,var(--planner-error) 40%,var(--planner-border));
    border-radius:8px;color:var(--planner-text);font-size:12.5px}
  .sr {position:absolute;inline-size:1px;block-size:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
  ul, ol {margin:0;padding:0;list-style:none}

  /* Shared small controls. */
  .ghost {display:inline-flex;align-items:center;gap:6px;min-block-size:30px;padding:5px 10px;border:1px solid var(--planner-border);
    border-radius:6px;background:transparent;color:var(--planner-text-secondary);font-size:12px;font-weight:550;text-decoration:none}
  .iconbtn {display:inline-grid;place-items:center;inline-size:32px;block-size:32px;min-block-size:32px;padding:0;border:0;border-radius:7px;
    background:transparent;color:var(--planner-text-secondary)}
  @media (hover:hover) {.ghost:hover, .iconbtn:hover {background:var(--planner-hover);color:var(--planner-text)}}
  .datecontrols {display:flex;align-items:center;gap:4px;margin:0}
  .note-link :global(.k-icon) {inline-size:15px;block-size:15px}

  /* Briefing. */
  .briefing {display:flex;gap:13px;margin-block-end:18px;padding:17px 19px;border-radius:11px;
    border:1px solid color-mix(in srgb,var(--planner-accent) 27%,var(--planner-border));
    background:color-mix(in srgb,var(--planner-surface-active) 55%,var(--planner-surface))}
  .spark {display:grid;place-items:center;flex:none;inline-size:36px;block-size:36px;border-radius:9px;color:var(--planner-accent);
    background:var(--planner-surface-active);border:1px solid color-mix(in srgb,var(--planner-accent) 25%,transparent)}
  .briefing-body {min-inline-size:0}
  .briefing h2 {margin:0;font-size:15px}
  .briefing p {margin:5px 0 0;max-inline-size:770px;font-size:13px;color:var(--planner-text-secondary)}
  .briefing p.quiet {color:var(--planner-text-muted)}
  .notice {display:flex;align-items:center;gap:6px;color:var(--planner-text)}
  .briefing .notice {margin-block-start:10px;font-weight:600}
  .notice :global(.k-icon) {inline-size:15px;block-size:15px;color:var(--planner-warning)}
  .review-tasks {display:flex;flex-wrap:wrap;gap:4px 12px;margin-block:4px}
  .linkish {min-block-size:32px;padding:0;border:0;background:none;color:var(--planner-accent);font-weight:550;text-decoration:underline;text-underline-offset:.18em}
  .review-calendar {display:inline-flex;align-items:center;min-block-size:32px;color:var(--planner-accent);font-weight:600;font-size:12.5px}

  .metrics {display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-block-end:22px}

  /* Two-pane layout: priorities left, schedule right, activity spans below. */
  .layout {display:grid;grid-template-columns:minmax(0,1.1fr) minmax(300px,.9fr);gap:17px;align-items:start}
  .activitycol {grid-column:1/-1}
  .stacked {margin-block-start:17px}
  .grouphead {margin:0;padding:13px 16px 5px;color:var(--planner-text-muted);font-size:10.5px;font-weight:650;letter-spacing:.65px;text-transform:uppercase}
  .grouphead:focus {outline:none}
  .grouphead:focus-visible {outline:2px solid var(--planner-focus);outline-offset:-2px}
  .rows {border-block-end:1px solid var(--planner-border)}
  .rows:last-child {border-block-end:0}
  .empty {margin:0;padding:22px 16px;color:var(--planner-text-muted);font-size:13px;text-align:center}
  .more {margin:0;padding:8px 16px;color:var(--planner-text-muted);font-size:12px}
  .meta-extra {display:inline-flex;gap:4px}
  .meta-extra + .meta-extra::before, :global(.k-meta-item) + .meta-extra::before {content:'·';opacity:.5;margin-inline-end:5px}
  .addrow {display:flex;align-items:center;gap:8px;padding:11px 15px;border-block-start:1px solid var(--planner-border);color:var(--planner-text-muted);
    font-size:12.5px;text-decoration:none}
  @media (hover:hover) {.addrow:hover {background:var(--planner-hover);color:var(--planner-accent)}}
  .addrow :global(.k-icon) {inline-size:15px;block-size:15px}

  /* Schedule timeline. */
  .schedule {padding:12px 14px 16px}
  .schedule .notice {margin:0 0 10px;font-size:12px}
  .dayline {display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 12px;color:var(--planner-text-muted);font-size:11.5px}
  .allday {display:grid;gap:4px;margin-block-end:10px}
  .allday li {display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:5px;background:var(--planner-hover);font-size:12px}
  .allday .status {margin-inline-start:auto;color:var(--planner-text-muted);font-size:11px}
  .chip {padding:1px 6px;border-radius:4px;border:1px solid var(--planner-border);color:var(--planner-text-muted);font-size:10.5px}
  .timeline {position:relative;block-size:calc(var(--hours) * 56px);margin:7px 0 10px}
  .hour {position:absolute;inset-inline:0;display:flex;align-items:center;gap:7px;transform:translateY(-7px);color:var(--planner-text-muted);font-size:10.5px}
  .hour span {inline-size:40px;white-space:nowrap;font-variant-numeric:tabular-nums}
  .hour i {flex:1;block-size:1px;background:var(--planner-border)}
  .events {position:absolute;inset:0 0 0 47px}
  .event {position:absolute;box-sizing:border-box;min-block-size:24px;overflow:hidden;border-radius:5px;
    border-inline-start:3px solid var(--event);background:color-mix(in srgb,var(--event) 15%,var(--planner-surface))}
  .event[data-kind='focus'] {--event:var(--planner-info)}
  .event[data-kind='reserved'] {--event:var(--planner-accent)}
  .event[data-kind='event'] {--event:var(--planner-text-muted)}
  .event > :is(button, div) {display:block;box-sizing:border-box;inline-size:100%;block-size:100%;min-block-size:0;padding:4px 8px;border:0;
    border-radius:0;background:transparent;color:var(--planner-text);text-align:start;font:inherit}
  @media (hover:hover) {.event > button:hover {background:color-mix(in srgb,var(--event) 10%,transparent)}}
  .event b {display:flex;align-items:center;gap:4px;font-size:11.5px;font-weight:600;line-height:1.25;overflow:hidden;text-overflow:ellipsis}
  .event b .label {min-inline-size:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .event b :global(.k-icon) {inline-size:11px;block-size:11px;color:var(--planner-text-muted)}
  .event small {display:block;overflow:hidden;color:var(--planner-text-secondary);font-size:10.5px;white-space:nowrap;text-overflow:ellipsis}
  /* Short blocks keep title and time on one line. */
  .event[data-compact] > :is(button, div) {display:flex;align-items:center;gap:6px;padding-block:2px}
  .event[data-compact] b {flex:none;max-inline-size:60%}
  .event[data-compact] small {flex:1;min-inline-size:0}
  .now {position:absolute;inset-inline:42px 0;block-size:1px;background:var(--planner-error);pointer-events:none;z-index:2}
  .now::before {content:'';position:absolute;inset-inline-start:0;inset-block-start:-3px;inline-size:7px;block-size:7px;border-radius:50%;background:var(--planner-error)}
  .legend {display:flex;flex-wrap:wrap;gap:13px;padding-inline-start:47px;color:var(--planner-text-muted);font-size:10.5px}
  .legend i {display:inline-block;inline-size:7px;block-size:7px;margin-inline-end:4px;border-radius:2px}
  .l-focus {background:var(--planner-info)} .l-event {background:var(--planner-text-muted)} .l-reserved {background:var(--planner-accent)}

  /* Activity. */
  .activity li {display:flex;align-items:center;gap:10px;padding:11px 16px;border-block-end:1px solid var(--planner-border);font-size:12.5px}
  .activity li:last-child {border-block-end:0}
  .activity li > :global(.k-icon) {inline-size:15px;block-size:15px;color:var(--planner-accent)}
  .activity li > div {min-inline-size:0}
  .activity small {display:block;color:var(--planner-text-muted);font-size:11px}
  .activity time {margin-inline-start:auto;color:var(--planner-text-muted);font-size:11px;white-space:nowrap}

  /* Upcoming and Waiting. */
  .sectionpage {max-inline-size:900px}
  .results:focus {outline:none}
  .results:focus-visible {outline:2px solid var(--planner-focus);outline-offset:-2px}
  .agenda-row {display:flex;gap:10px;align-items:center;padding:10px 15px;border-block-end:1px solid var(--planner-border)}
  .agenda-row:last-child {border-block-end:0}
  .agenda-icon {display:inline-grid;place-items:center;inline-size:18px;color:var(--planner-text-muted)}
  .agenda-icon :global(.k-icon) {inline-size:15px;block-size:15px}
  .agenda-title {font-size:13.5px;font-weight:550}
  .agenda-row small {display:block;color:var(--planner-text-muted);font-size:11.5px}
  .segmented {display:inline-flex;padding:2px;border:1px solid var(--planner-border);border-radius:8px;background:var(--planner-surface)}
  .segmented button {min-block-size:30px;padding:4px 10px;border:0;border-radius:6px;background:transparent;font-size:12px}
  .segmented button[aria-pressed='true'] {background:var(--planner-surface-active);color:var(--planner-accent)}
  .pager {display:flex;align-items:center;gap:8px;margin-block:12px;padding:0 16px}
  .pager span {color:var(--planner-text-muted);font-size:12.5px;font-variant-numeric:tabular-nums}

  .tabs {display:none}
  .tabs button {position:relative;min-block-size:44px;padding:8px 4px 10px;border:0;border-radius:0;background:transparent;
    color:var(--planner-text-muted);font-size:12.5px;font-weight:550}
  .tabs button[aria-selected='true'] {color:var(--planner-accent);font-weight:650}
  .tabs button[aria-selected='true']::after {content:'';position:absolute;inset-inline:0;inset-block-end:-1px;block-size:2px;background:var(--planner-accent)}
  .tabs button:focus-visible {outline-offset:-3px}

  @container (max-width: 68rem) {
    .layout {grid-template-columns:minmax(0,1fr) minmax(265px,.9fr)}
  }
  @container (max-width: 46rem) {
    .briefing {padding:13px;gap:10px;margin-block-end:14px}
    .briefing p {font-size:12.5px}
    .metrics {gap:7px;margin-block-end:16px}
    .tabs {display:flex;gap:22px;margin-block-end:13px;border-block-end:1px solid var(--planner-border)}
    .layout {display:block}
    .inactive {display:none}
    .activitycol {grid-column:auto}
    .note-link {display:none}
    /* Keep the day arrows beside the title on phones; the title wraps instead. */
    .overview :global(.k-pagehead) {flex-wrap:nowrap;align-items:flex-start}
    .iconbtn {inline-size:44px;block-size:44px}
    .segmented button, .ghost, .pager button {min-block-size:44px}
  }
</style>
