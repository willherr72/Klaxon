<script lang="ts">
  import { onMount } from 'svelte';
  import type { ConvexClient } from 'convex/browser';
  import type { FunctionArgs, FunctionReference, FunctionReturnType } from 'convex/server';
  import { errorCode, taskStatuses } from '../contracts';
  import { calendarEventLabels } from '../calendar/calendar-contract';
  import { watchQuery } from '../watch-query';
  import { dayNoteHref } from '../planner-route';
  import StatusMark from '../planner-shell/StatusMark.svelte';
  import { addDays, localDate, queries, sectionKeys, sections, type Schedule, type Today, type UnplannedCommitments, type Upcoming, type View, type Waiting } from './queries';

  let { client, workspaceId, view, connectionCount, onOpenTask, onUnauthenticated, onWorkspaceUnavailable }: {
    client: ConvexClient; workspaceId: string; view: View; connectionCount?: number; onOpenTask: (id: string) => void;
    onUnauthenticated: () => void; onWorkspaceUnavailable: () => void;
  } = $props();
  const titles = { today: 'Today', upcoming: 'Upcoming', waiting: 'Waiting' };
  let timezone = $state('');
  const openedAt = Date.now();
  let now = $state(openedAt);
  let asOf = $state(openedAt);
  let weekOffset = $state(0);
  let cursors = $state<(string | null)[]>([null]);
  let tab = $state<'Tasks' | 'Schedule'>('Tasks');
  let today = $state<Today>();
  let earlierCursors = $state.raw<string[]>([]);
  let changingEarlierPage = $state(false);
  const visibleSections = $derived(sectionKeys.flatMap(key => {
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
  type Read = 'preferences' | 'tasks' | 'schedule' | 'upcoming' | 'unplanned' | 'waiting';
  let errors = $state<Partial<Record<Read, string>>>({});
  let confirmations = $state<Partial<Record<Read, { at: number; connectionCount: number }>>>({});
  let checkingTasks = $state(false);
  let denied = false;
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
  const from = $derived(day ? addDays(day, weekOffset) : '');
  const clock = $derived(new Intl.DateTimeFormat(undefined, { timeZone: timezone || 'UTC', hour: 'numeric', minute: '2-digit',
    timeZoneName: timezone && timezone !== 'UTC' ? 'shortOffset' : undefined }));
  const dateFormat = new Intl.DateTimeFormat(undefined, {timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric'});
  const plannedDateFormat = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', dateStyle: 'medium' });
  const formatDay = (date: string) => dateFormat.format(new Date(date + 'T12:00:00Z'));
  const timeline = $derived(schedule ? [
    ...schedule.blocks.map(b => ({...b, label: b.title || b.taskTitle || 'Reserved time', statusLabel: undefined, allDay: false, key: 'block-' + b.publicId})),
    ...schedule.events.map(e => ({...e, ...calendarEventLabels(e), taskPublicId: undefined, key: 'event-' + e.publicId})),
  ].sort((a,b) => a.startAt - b.startAt || a.key.localeCompare(b.key)) : []);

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
  $effect(() => {
    timezone = '';
    delete errors.preferences;
    if (withoutPlannedDate) return;
    return watch(queries.preferences, {workspaceId}, 'preferences', value => {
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
    if (view !== 'today' || !day) return;
    const args = {workspaceId, localDate: day, timezone};
    // An instant deadline changes the cutoff within the same day. Keep its confirmed
    // summary while the replacement subscription obtains the updated sections.
    $effect(() => {
      if (localDate(asOf, args.timezone) !== args.localDate) return;
      checkingTasks = true;
      const cutoff = asOf;
      const earlierCursor = earlierCursors.at(-1);
      return watch(queries.today, {...args, asOf: cutoff, ...(earlierCursor ? { earlierCursor } : {})}, 'tasks', value => {
        // A suspended tab may have missed its clock tick while the read was pending.
        if (updateClock(value, cutoff)) return false;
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
    if (view !== 'today' || !day) return;
    return watch(queries.schedule, {workspaceId, localDate: day, timezone, view:'day'}, 'schedule', value => { schedule = value; });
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
    tab = event.key === 'Home' ? 'Tasks' : event.key === 'End' ? 'Schedule' : tab === 'Tasks' ? 'Schedule' : 'Tasks';
    document.getElementById('overview-tab-' + tab)?.focus();
  }
</script>

{#snippet followUpDetails(task: Waiting['page'][number])}
  {#if task.waitingPerson || task.waitingReason}
    <small>{[task.waitingPerson, task.waitingReason].filter(Boolean).join(' · ')}</small>
  {/if}
  {#if task.followUpDate}
    <small>Follow up <time datetime={task.followUpDate}>{formatDay(task.followUpDate)}</time></small>
  {/if}
{/snippet}

<section class="overview" aria-label={titles[view]}>
  <header><h1>{titles[view]}</h1>
    {#if day && view === 'today'}<p class="dateline"><time datetime={day}>{formatDay(day)}</time> <span>{timezone}</span></p>
      <a class="note-link" href={dayNoteHref(day)}>Open today’s note</a>
    {/if}
  </header>
  {#if lastConfirmed}
    <p class="caption" role="status">Last confirmed <time datetime={lastConfirmed.toISOString()}>{lastConfirmed.toLocaleString()}</time>.
      {#if connectionCount === undefined}Offline.{:else if !readProblem}Checking for updates…{/if}</p>
  {/if}
  {#if readProblem}<p role="alert">{readProblem} {canReturnAfterError ? 'Return to the previous page to try again.' : 'Reload this page to try again.'}</p>{/if}
  {#if view === 'today'}
    {#if today?.briefing}<p>{today.briefing}</p>{/if}
    {#if today?.needsReplan}
      <p id="schedule-review-notice" role="status">Your schedule needs review.</p>
      {#if today.reviewTasks?.items.length}
        <ul class="review-tasks" aria-label="Tasks needing schedule review" aria-describedby="schedule-review-notice">
          {#each today.reviewTasks.items as task (task.publicId)}
            <li><button class="open" onclick={() => onOpenTask(task.publicId)}>{task.title}</button></li>
          {/each}
        </ul>
      {/if}
      {#if today.reviewTasks?.partial}<p>There are additional schedule changes to review.</p>{/if}
      <a class="review-calendar" href="#/calendar">Review schedule in Calendar</a>
    {/if}
    <div class="tabs" role="tablist" aria-label="Today view">
      {#each ['Tasks','Schedule'] as name (name)}
        <button role="tab" id={'overview-tab-' + name} aria-selected={name === tab} aria-controls={'overview-' + name}
          tabindex={name === tab ? 0 : -1} onclick={() => tab = name === 'Tasks' ? 'Tasks' : 'Schedule'} onkeydown={useTab}>{name}</button>
      {/each}
    </div>
    <!-- The schedule only earns a column when it has something in it. -->
    <div class="columns" class:single={schedule !== undefined && !timeline.length && !schedule.outlookMayBeStale}>
      <section id="overview-Tasks" class:inactive={tab !== 'Tasks'} aria-label="Tasks">
        <h2>Tasks</h2>
        {#if !today}
          {#if !errors.tasks && !errors.preferences}<p role="status">Loading tasks…</p>{/if}
        {:else if !visibleSections.length}<p>No tasks for today.</p>
        {:else}
          {#each visibleSections as { key, section } (key)}
            {#if key === 'earlierPlanned'}<h3 id="earlier-planned-heading" tabindex="-1">{sections[key]}</h3>
            {:else}<h3>{sections[key]}</h3>{/if}
            {#if section.items.length}
              <ul class="rows">{#each section.items as task (task.publicId)}
                {@const flagged = task.priority === 'urgent' || task.priority === 'high' ? task.priority : undefined}
                <li class="row" data-priority={flagged}>
                  {#if task.status}<StatusMark status={task.status} />{:else}<span class="mark-space"></span>{/if}
                  <div class="row-body"><button class="open" onclick={() => onOpenTask(task.publicId)}>{task.title}</button>
                  {#if key === 'followUps'}{@render followUpDetails(task)}{/if}
                  {#if key === 'earlierPlanned' && task.plannedDate}
                    <small><span class="sr-only">Planned </span><time datetime={task.plannedDate}>{plannedDateFormat.format(Date.parse(task.plannedDate + 'T12:00:00Z'))}</time></small>
                  {/if}
                  {#if task.estimateMinutes}<small>{task.estimateMinutes} min</small>{/if}
                  {#if flagged}<small class="priority"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M3.5 14V2.5h8l-1.75 3 1.75 3h-8" /></svg>{flagged === 'urgent' ? 'Urgent' : 'High priority'}</small>{/if}</div></li>
              {/each}</ul>
              {#if section.partial}<small>Showing {section.items.length} {section.items.length === 1 ? 'task' : 'tasks'}</small>{/if}
            {:else if key === 'earlierPlanned' && changingEarlierPage}
              {#if !errors.tasks}<p role="status">Loading earlier planned tasks…</p>{/if}
            {:else if key === 'earlierPlanned' && !section.partial}
              <p>No earlier planned tasks on this page.</p>
            {:else}
              <p>Only some tasks were checked.</p>
            {/if}
            {#if key === 'earlierPlanned' && (today.earlierPlanned?.nextCursor || earlierCursors.length || changingEarlierPage)}
              <nav aria-label="Earlier planned task pages">
                <button disabled={!earlierCursors.length} onclick={() => changeEarlierPage(earlierCursors.slice(0, -1))}>Previous page</button>
                <span aria-live="polite">Page {earlierCursors.length + 1}</span>
                <button disabled={!today.earlierPlanned?.nextCursor}
                  onclick={() => today?.earlierPlanned?.nextCursor && changeEarlierPage([...earlierCursors, today.earlierPlanned.nextCursor])}>Next page</button>
              </nav>
            {/if}
          {/each}
        {/if}
      </section>
      <section id="overview-Schedule" class:inactive={tab !== 'Schedule'} aria-label="Schedule">
        <h2>Schedule</h2>
        {#if schedule?.outlookMayBeStale}<p role="status">Outlook availability may be out of date. Check sync details in Settings.</p>{/if}
        {#if !schedule}
          {#if !errors.schedule && !errors.preferences}<p role="status">Loading schedule…</p>{/if}
        {:else if !timeline.length}<p>No scheduled blocks or events.</p>
        {:else}<ul class="timeline">{#each timeline as item (item.key)}
          <li><small>{item.allDay ? 'All day' : clock.format(item.startAt) + ' – ' + clock.format(item.endAt)}{item.statusLabel ? ' · ' + item.statusLabel : ''}</small>
            {#if item.taskPublicId}<button class="open" onclick={() => item.taskPublicId && onOpenTask(item.taskPublicId)}>{item.label}</button>
            {:else}<span>{item.label}</span>{/if}</li>
        {/each}</ul>{/if}
      </section>
    </div>
  {:else if view === 'upcoming'}
    <nav aria-label="Upcoming views">
      <button aria-pressed={upcomingMode === 'week'} onclick={() => upcomingMode = 'week'}>By week</button>
      <button aria-pressed={withoutPlannedDate} onclick={() => upcomingMode = 'unplanned'}>Without a planned date</button>
    </nav>
    {#if withoutPlannedDate}
      <p>Ready and in-progress tasks across all weeks.</p>
    {:else}
      {#if from}<p>{formatDay(from)} – {formatDay(addDays(from,6))} · {timezone}</p>{/if}
      <nav aria-label="Upcoming weeks"><button onclick={() => weekOffset -= 7}>Previous week</button>
        <button onclick={() => weekOffset = 0} disabled={!weekOffset}>This week</button><button onclick={() => weekOffset += 7}>Next week</button></nav>
    {/if}
    <div bind:this={upcomingResults} tabindex="-1" role="group" aria-label="Upcoming items">
      {#if !upcoming}
        {#if !readProblem}<p role="status">{withoutPlannedDate ? 'Loading tasks…' : 'Loading upcoming items…'}</p>{/if}
      {:else if !upcoming.items.length && withoutPlannedDate}<p>{upcomingCursors.length > 1 ? 'No tasks on this page.' : 'No commitments without a planned date.'}</p>
      {:else if !upcoming.items.length}<p>{upcomingCursors.length > 1 ? 'No upcoming items on this page.' : 'Nothing planned or due this week.'}</p>
      {:else}<ul class="agenda">{#each upcoming.items as item (('kind' in item ? item.kind : 'task') + ':' + item.publicId)}
        <li>
          {#if 'status' in item}
            <small>{taskStatuses[item.status]}</small>
          {:else}
            <small>{formatDay(item.date)}{item.at === undefined ? '' : ' · ' + clock.format(item.at)} · {item.kind === 'follow_up' ? 'Follow-up' : item.kind}</small>
          {/if}
          {#if 'kind' in item && item.kind === 'reminder'}
            <span>{item.title}</span>
            {#if item.dormant}<small>Dormant · Activate in Reminders</small>{/if}
          {:else}
            <button class="open" onclick={() => onOpenTask(item.publicId)}>{item.title}</button>
          {/if}
        </li>
      {/each}</ul>{/if}
    </div>
    {#if upcomingCursors.length > 1 || upcoming?.nextCursor}
      <nav aria-label="Upcoming item pages">
        <button disabled={upcomingCursors.length === 1} onclick={() => changeUpcomingPage(upcomingCursors.slice(0, -1))}>Previous page</button>
        <span aria-live="polite">Page {upcomingCursors.length}</span>
        <button disabled={!upcoming?.nextCursor}
          onclick={() => upcoming?.nextCursor && changeUpcomingPage([...upcomingCursors, upcoming.nextCursor])}>Next page</button>
      </nav>
    {/if}
  {:else}
    <div bind:this={waitingResults} tabindex="-1" role="group" aria-label="Waiting tasks">
      {#if !waiting}
        {#if !errors.waiting}<p role="status">Loading waiting tasks…</p>{/if}
      {:else}
        {#if !waiting.page.length}<p>No waiting tasks on this page.</p>{/if}
        <ul class="rows">{#each waiting.page as task (task.publicId)}
          <li class="row"><StatusMark status="waiting" />
            <div class="row-body"><button class="open" onclick={() => onOpenTask(task.publicId)}>{task.title}</button>
            {@render followUpDetails(task)}</div></li>
        {/each}</ul>
      {/if}
    </div>
    {#if cursors.length > 1 || (waiting && !waiting.isDone)}
      <nav aria-label="Waiting task pages">
        <button disabled={cursors.length === 1} onclick={() => changeWaitingPage(cursors.slice(0,-1))}>Previous page</button>
        <span aria-live="polite">Page {cursors.length}</span>
        <button disabled={!waiting || waiting.isDone} onclick={() => waiting && changeWaitingPage([...cursors,waiting.continueCursor])}>Next page</button>
      </nav>
    {/if}
  {/if}
</section>

<style>
  .overview {color:var(--planner-text); container-type:inline-size}
  header {display:flex;flex-wrap:wrap;align-items:baseline;gap:0 .75rem;margin-block:.25rem .5rem}
  header p {margin:0}
  .dateline {display:flex;gap:.375rem;color:var(--planner-text-muted);font-size:.875rem}
  .dateline time {font-weight:500}
  .note-link {display:inline-flex;align-items:center;min-height:2.25rem;margin-inline-start:auto;font-size:.875rem;font-weight:550;
    color:var(--planner-text-muted);text-decoration:none}
  .note-link:hover {color:var(--planner-accent);text-decoration:underline}
  small, .caption {color:var(--planner-text-muted);font-size:var(--planner-caption);line-height:1.35}
  .caption {margin-block:.25rem .75rem}
  h1, h2, h3 {line-height:1.2}
  h1 {margin:0}
  h2 {margin:1rem 0 .25rem}
  /* Section labels are small; the rows carry the page. */
  h3 {margin:1.25rem 0 .25rem;padding-inline-start:.5rem;font-size:.8125rem;font-weight:650;color:var(--planner-text-muted)}
  .columns {display:grid;grid-template-columns:minmax(0,3fr) minmax(0,2fr);gap:calc(var(--planner-gutter) * 1.5);align-items:start}
  .columns.single {grid-template-columns:minmax(0,1fr);max-inline-size:52rem;gap:0}
  #overview-Tasks > h2 {position:absolute;inline-size:1px;block-size:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
  #overview-Schedule > h2 {margin:1.25rem 0 .25rem;padding-inline-start:.5rem;font-size:.8125rem;font-weight:650;color:var(--planner-text-muted)}
  .columns.single #overview-Schedule {display:flex;flex-wrap:wrap;align-items:baseline;gap:.5rem;margin-block-start:.75rem}
  .columns.single #overview-Schedule > h2 {margin:0}
  .columns.single #overview-Schedule p {margin:0;color:var(--planner-text-muted);font-size:.875rem}
  ul {padding:0;margin:0;list-style:none}
  li {padding:.375rem 0;border-bottom:1px solid var(--planner-border);display:grid;overflow-wrap:anywhere}
  .row {position:relative;grid-template-columns:auto minmax(0,1fr);align-items:start;gap:.75rem;min-height:2.75rem;box-sizing:border-box;
    padding:0 .25rem 0 .5rem}
  @media (hover: hover) {.row:hover {background:var(--planner-hover)}}
  .row :global(.status-mark), .mark-space {margin-block-start:.9375rem;inline-size:.8125rem}
  .row-body {display:flex;flex-wrap:wrap;align-items:baseline;column-gap:.75rem;min-width:0}
  .row-body .open {flex:1 0 100%}
  .row-body small {padding-block-end:.5rem}
  .priority {display:inline-flex;align-items:center;gap:.25rem;color:var(--planner-waiting);font-weight:600}
  .priority svg {inline-size:.75rem;block-size:.75rem;fill:currentColor;stroke:currentColor;stroke-width:1.25;stroke-linejoin:round}
  .row[data-priority='urgent'] .priority {color:var(--planner-error)}
  .timeline li, .agenda li {min-height:var(--planner-row);box-sizing:border-box;align-content:center}
  .timeline small, .agenda small {font-variant-numeric:tabular-nums}
  .review-tasks li {padding:0}
  .review-calendar {display:inline-flex;align-items:center;min-height:var(--planner-target);color:var(--planner-accent);font-weight:600}
  button {color:inherit;min-height:var(--planner-target);cursor:pointer}
  button:disabled {cursor:default}
  button.open {text-align:start;background:none;border:0;padding:.625rem 0 .25rem;font:inherit;font-weight:450;line-height:1.35;
    min-height:2.75rem;color:var(--planner-text)}
  .row-body small + small, .row-body .open + small {margin-block-start:-.125rem}
  nav, .tabs {display:flex;gap:.5rem;flex-wrap:wrap;align-items:center;margin-block:.5rem}
  nav span {color:var(--planner-text-muted);font-size:.875rem;font-variant-numeric:tabular-nums}
  nav button[aria-pressed="true"] {border-color:var(--planner-accent);background:var(--planner-surface-active);color:var(--planner-accent)}
  .tabs {display:none}
  .tabs button {position:relative;border:0;border-radius:0;background:transparent;color:var(--planner-text-muted);font-weight:600;padding-inline:.875rem}
  .tabs button[aria-selected="true"] {color:var(--planner-text)}
  .tabs button[aria-selected="true"]::after {content:'';position:absolute;inset-inline:.5rem;inset-block-end:0;block-size:3px;border-radius:3px 3px 0 0;background:var(--planner-accent)}
  .tabs button:focus-visible {outline-offset:-3px}
  .sr-only {position:absolute;inline-size:1px;block-size:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
  /* Wider lists keep each task on one line: title first, compact metadata trailing on the right. */
  @container (min-width: 34rem) {
    .row {min-height:2.75rem}
    .row :global(.status-mark), .mark-space {margin-block-start:.875rem}
    .row-body {flex-wrap:nowrap;align-items:center}
    .row-body .open {flex:1 1 auto;min-width:0;padding-block:.625rem}
    .row-body small {flex:none;padding-block:0;white-space:nowrap}
    .row-body small + small, .row-body .open + small {margin-block-start:0}
  }
  @container (max-width: 32rem) {
    .columns, .columns.single {display:block}
    .tabs {display:flex;gap:0;margin-block:.5rem 0;border-bottom:1px solid var(--planner-border)}
    .inactive {display:none}
    .columns > section > h2 {position:absolute;inline-size:1px;block-size:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
    .columns.single #overview-Schedule {display:block;margin:0}
    .columns.single #overview-Schedule p {padding-block:1rem}
  }
</style>
