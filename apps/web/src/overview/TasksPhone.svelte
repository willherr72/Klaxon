<script lang="ts">
  import { onMount } from 'svelte';
  import type { ConvexClient } from 'convex/browser';
  import type { FunctionArgs, FunctionReference, FunctionReturnType } from 'convex/server';
  import { boardMutations, cardClock } from '../board/board-contract';
  import { conflictRevision, errorCode } from '../contracts';
  import { reminderHref } from '../planner-route';
  import { detailApi } from '../task-detail/detail-contract';
  import Icon from '../ui/Icon.svelte';
  import Toast from '../ui/Toast.svelte';
  import { watchQuery } from '../watch-query';
  import { addDays, localDate, queries, type NavCounts, type UnplannedCommitments, type Upcoming, type Waiting } from './queries';
  import '../ui/phone-pages.css';

  /** The phone Tasks page, from the approved artboard: everything beyond today, as Upcoming, Waiting and No date. */
  let { client, workspaceId, connectionCount, disabled = false, view = 'upcoming', counts, onOpenTask, onUnauthenticated, onWorkspaceUnavailable }: {
    client: ConvexClient; workspaceId: string; connectionCount?: number; disabled?: boolean;
    /** The route that opened the page; Waiting opens on its own tab. */
    view?: 'today' | 'upcoming' | 'waiting';
    counts?: NavCounts;
    onOpenTask: (publicId: string) => void; onUnauthenticated: () => void; onWorkspaceUnavailable: () => void;
  } = $props();

  type Tab = 'upcoming' | 'waiting' | 'nodate';
  type UpcomingItem = Upcoming['items'][number];
  const tabs: readonly Tab[] = ['upcoming', 'waiting', 'nodate'];
  // svelte-ignore state_referenced_locally
  let tab = $state<Tab>(view === 'waiting' ? 'waiting' : 'upcoming');
  let timezone = $state('');
  let now = $state(Date.now());
  let weekOffset = $state(0);
  let upcoming = $state.raw<{ from: string; items: UpcomingItem[]; nextCursor: string | null }>();
  let loadingMore = $state(false);
  let waiting = $state.raw<Waiting>();
  let unplanned = $state.raw<UnplannedCommitments>();
  let errors = $state<Partial<Record<Tab, string>>>({});
  let busy = $state<string>();
  let toast = $state<{ message: string; tone?: 'error'; key: number }>();
  let toastKey = 0;
  let denied = false;

  const offline = $derived(connectionCount === undefined);
  const locked = $derived(disabled || offline);
  const today = $derived(timezone ? localDate(now, timezone) : '');
  /** Upcoming starts tomorrow: today is the Today screen's job. */
  const from = $derived(today ? addDays(today, 1 + weekOffset * 7) : '');
  const timeFormat = $derived(new Intl.DateTimeFormat(undefined, { timeZone: timezone || 'UTC', hour: 'numeric', minute: '2-digit' }));
  const weekday = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short' });
  const monthDay = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'short', day: 'numeric' });
  const at = (date: string) => new Date(date + 'T12:00:00Z');
  const waitingCount = $derived(counts ? counts.waiting.count + (counts.waiting.partial ? '+' : '') : waiting ? String(waiting.page.length) : '');
  const noDateCount = $derived(unplanned ? unplanned.items.length + (unplanned.nextCursor ? '+' : '') : '');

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

  function watch<Query extends FunctionReference<'query'>>(query: Query, args: FunctionArgs<Query>, where: Tab,
    receive: (value: FunctionReturnType<Query>) => void, label: string) {
    let active = true;
    delete errors[where];
    const stop = watchQuery(client, query, args, value => {
      if (!active || denied) return;
      delete errors[where];
      receive(value);
    }, error => {
      if (!active || denied) return;
      if (refuse(error)) denied = true;
      else errors[where] = `Could not load ${label}.`;
    });
    return () => { active = false; stop(); };
  }

  $effect(() => {
    const stop = watchQuery(client, queries.preferences, { workspaceId }, value => { timezone = value.timezone; }, error => { refuse(error); });
    return stop;
  });
  $effect(() => {
    if (!from || !timezone) return;
    const start = from;
    return watch(queries.upcoming, { workspaceId, from: start, timezone, cursor: null }, 'upcoming',
      value => { upcoming = { from: start, items: value.items, nextCursor: value.nextCursor }; }, 'upcoming work');
  });
  // Waiting and No date load at once so their tabs can show how many there are.
  $effect(() => watch(queries.waiting, { workspaceId, filter: { kind: 'rankedStatus', status: 'waiting' },
    paginationOpts: { cursor: null, numItems: 25 } }, 'waiting', value => { waiting = value; }, 'waiting tasks'));
  $effect(() => watch(queries.unplanned, { workspaceId, cursor: null }, 'nodate', value => { unplanned = value; }, 'tasks without a date'));

  const shown = $derived(upcoming && upcoming.from === from ? upcoming : undefined);
  const days = $derived.by(() => {
    const groups: { date: string; items: UpcomingItem[] }[] = [];
    for (const item of shown?.items ?? []) {
      const last = groups.at(-1);
      if (last?.date === item.date) last.items.push(item);
      else groups.push({ date: item.date, items: [item] });
    }
    return groups;
  });

  function dayHeading(date: string) {
    const long = `${weekday.format(at(date))}, ${monthDay.format(at(date))}`;
    return date === addDays(today, 1) ? `Tomorrow · ${long}` : long;
  }

  /** "Fri" within the coming week, otherwise "Dec 9". */
  function dayShort(date: string) {
    if (date === today) return 'today';
    if (date === addDays(today, 1)) return 'tomorrow';
    return date > today && date < addDays(today, 7) ? weekday.format(at(date)) : monthDay.format(at(date));
  }

  const weekLabel = $derived(weekOffset === 0 ? 'This week' : weekOffset === 1 ? 'Next week'
    : from ? `Week of ${monthDay.format(at(from))}` : '');
  const kinds = { planned: 'Planned', deadline: 'Due', follow_up: 'Follow up', reminder: 'Reminder' } as const;

  async function loadMore() {
    const page = shown;
    if (!page?.nextCursor || loadingMore) return;
    loadingMore = true;
    try {
      const next = await client.query(queries.upcoming, { workspaceId, from: page.from, timezone, cursor: page.nextCursor });
      if (upcoming === page) upcoming = { from: page.from, items: [...page.items, ...next.items], nextCursor: next.nextCursor };
    } catch (error) {
      if (!refuse(error)) notify('Could not load more.', 'error');
    } finally {
      loadingMore = false;
    }
  }

  /** Apply a change to a task that a list names only by ID: read its current revision, then write against it. */
  async function change(publicId: string, title: string, patch: { status: 'done' } | { plannedDate: string }, done: string, failed: string,
    revision: number | undefined = undefined) {
    if (locked || busy) return;
    busy = publicId;
    try {
      const expectedRevision = revision ?? (await client.query(detailApi.task, { workspaceId, publicId }))?.revision;
      if (expectedRevision === undefined) { notify(`“${title}” is no longer available.`, 'error'); return; }
      await client.mutation(boardMutations.apply, { workspaceId, operationId: crypto.randomUUID(),
        command: { kind: 'task.update', publicId, expectedRevision, patch } });
      notify(done);
    } catch (error) {
      if (refuse(error)) return;
      notify(conflictRevision(error) !== undefined ? 'This task changed on another device. Try again.' : failed, 'error');
    } finally {
      busy = undefined;
    }
  }

  const complete = (publicId: string, title: string, revision: number | undefined) =>
    change(publicId, title, { status: 'done' }, `Completed “${title}”`, `Could not complete “${title}”.`, revision);

  function selectTab(event: KeyboardEvent) {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    tab = tabs[(tabs.indexOf(tab) + step + tabs.length) % tabs.length];
    document.getElementById(`tasks-tab-${tab}`)?.focus();
  }
</script>

{#snippet check(publicId: string, title: string, revision: number | undefined)}
  <button class="kp-check" disabled={locked || busy === publicId} aria-label={`Mark “${title}” done`}
    onclick={() => complete(publicId, title, revision)}></button>
{/snippet}

<section class="kp" aria-labelledby="tasks-heading">
  <header class="kp-head">
    <div class="kp-title">
      <h1 id="tasks-heading" tabindex="-1">Tasks</h1>
      <p>Everything beyond today</p>
    </div>
  </header>

  <div class="kp-seg" role="tablist" aria-label="Task views" tabindex="-1" onkeydown={selectTab}>
    <button role="tab" id="tasks-tab-upcoming" aria-selected={tab === 'upcoming'} aria-controls="tasks-panel" tabindex={tab === 'upcoming' ? 0 : -1}
      onclick={() => { tab = 'upcoming'; }}>Upcoming</button>
    <button role="tab" id="tasks-tab-waiting" aria-selected={tab === 'waiting'} aria-controls="tasks-panel" tabindex={tab === 'waiting' ? 0 : -1}
      onclick={() => { tab = 'waiting'; }}>Waiting{waitingCount && waitingCount !== '0' ? ` · ${waitingCount}` : ''}</button>
    <button role="tab" id="tasks-tab-nodate" aria-selected={tab === 'nodate'} aria-controls="tasks-panel" tabindex={tab === 'nodate' ? 0 : -1}
      onclick={() => { tab = 'nodate'; }}>No date{noDateCount && noDateCount !== '0' ? ` · ${noDateCount}` : ''}</button>
  </div>

  <div class="kp" role="tabpanel" id="tasks-panel" aria-labelledby={`tasks-tab-${tab}`}>
    {#if errors[tab]}<p class="kp-error" role="alert">{errors[tab]}</p>{/if}

    {#if tab === 'upcoming'}
      <div class="kp-head tasks-week">
        <span class="tasks-week-label" aria-live="polite">{weekLabel}</span>
        {#if weekOffset !== 0}<button class="kp-sm" onclick={() => { weekOffset = 0; }}>This week</button>{/if}
        <button class="kp-iconbtn" aria-label="Previous week" disabled={weekOffset <= 0} onclick={() => { weekOffset -= 1; }}><Icon name="left" /></button>
        <button class="kp-iconbtn" aria-label="Next week" onclick={() => { weekOffset += 1; }}><Icon name="right" /></button>
      </div>
      {#if !shown}
        {#if !errors.upcoming}<p class="kp-empty" role="status">{offline ? 'Offline. Tasks load when you reconnect.' : 'Loading upcoming work…'}</p>{/if}
      {:else if !days.length}
        <p class="kp-empty">Nothing planned or due this week.</p>
      {:else}
        {#each days as day (day.date)}
          <h2 class="kp-group">{dayHeading(day.date)}</h2>
          <ul class="kp-list">
            {#each day.items as item (item.kind + item.publicId)}
              <li class="kp-card">
                <div class="kp-card-row">
                  {#if item.kind === 'reminder'}
                    <span class="tasks-bell"><Icon name="reminder" /></span>
                    <a class="kp-card-title" href={reminderHref(item.publicId)}>{item.title}</a>
                  {:else}
                    {@render check(item.publicId, item.title, undefined)}
                    <button class="kp-card-title" onclick={() => onOpenTask(item.publicId)}>{item.title}</button>
                  {/if}
                </div>
                <div class="kp-meta">
                  <span data-tone={item.kind === 'deadline' ? 'warning' : undefined}>{kinds[item.kind]}</span>
                  {#if item.at !== undefined}<span>{cardClock(timeFormat, item.at)}</span>{/if}
                  {#if item.kind === 'reminder' && item.dormant}<span>Paused</span>{/if}
                </div>
              </li>
            {/each}
          </ul>
        {/each}
        {#if shown.nextCursor}
          <button class="kp-sm kp-more" disabled={loadingMore || locked} onclick={loadMore}>{loadingMore ? 'Loading…' : 'Show more'}</button>
        {/if}
      {/if}

    {:else if tab === 'waiting'}
      {#if !waiting}
        {#if !errors.waiting}<p class="kp-empty" role="status">{offline ? 'Offline. Tasks load when you reconnect.' : 'Loading waiting tasks…'}</p>{/if}
      {:else if !waiting.page.length}
        <p class="kp-empty">You are not waiting on anyone.</p>
      {:else}
        <ul class="kp-list tasks-first">
          {#each waiting.page as task (task.publicId)}
            <li class="kp-card">
              <div class="kp-card-row">
                {@render check(task.publicId, task.title, task.revision)}
                <button class="kp-card-title" onclick={() => onOpenTask(task.publicId)}>{task.title}</button>
              </div>
              <div class="kp-meta">
                <span class="kp-badge" data-kind="waiting">{task.waitingPerson ? `Waiting on ${task.waitingPerson}` : 'Waiting'}</span>
                {#if task.waitingReason}<span>{task.waitingReason}</span>{/if}
              </div>
              {#if task.followUpDate}
                <div class="kp-meta"><span data-tone={today && task.followUpDate <= today ? 'warning' : undefined}>Follow up {dayShort(task.followUpDate)}</span></div>
              {/if}
            </li>
          {/each}
        </ul>
        {#if !waiting.isDone}<p class="kp-note">Showing the first {waiting.page.length}.</p>{/if}
      {/if}

    {:else}
      <p class="kp-note">Started or ready, with no day planned.</p>
      {#if !unplanned}
        {#if !errors.nodate}<p class="kp-empty" role="status">{offline ? 'Offline. Tasks load when you reconnect.' : 'Loading tasks…'}</p>{/if}
      {:else if !unplanned.items.length}
        <p class="kp-empty">Every open task has a day.</p>
      {:else}
        <ul class="kp-list">
          {#each unplanned.items as task (task.publicId)}
            <li class="kp-card">
              <div class="kp-card-row tasks-row">
                {@render check(task.publicId, task.title, undefined)}
                <button class="kp-card-title" onclick={() => onOpenTask(task.publicId)}>{task.title}</button>
                <button class="kp-sm" disabled={locked || busy === task.publicId || !today} aria-label={`Plan “${task.title}” for today`}
                  onclick={() => change(task.publicId, task.title, { plannedDate: today }, `Planned “${task.title}” for today`, `Could not plan “${task.title}”.`)}>Today</button>
              </div>
              {#if task.status === 'in_progress'}<div class="kp-meta"><span data-tone="progress">In progress</span></div>{/if}
            </li>
          {/each}
        </ul>
        {#if unplanned.nextCursor}<p class="kp-note">Showing the first {unplanned.items.length}. Plan some to see the rest.</p>{/if}
      {/if}
    {/if}
  </div>

  {#if toast}
    {#key toast.key}
      <Toast message={toast.message} tone={toast.tone} onDismiss={() => { toast = undefined; }} />
    {/key}
  {/if}
</section>

<style>
  .tasks-week { padding: 0; margin-block: 0 -4px; }
  /* Drawn 36px, as designed; the shared hit area keeps the 44px target. */
  .tasks-week :global(.kp-iconbtn) { position: relative; inline-size: 36px; block-size: 36px; min-block-size: 36px; }
  .tasks-week :global(.kp-iconbtn)::before { content: ''; position: absolute; inset: -4px; }
  .tasks-week-label { flex: 1; font-weight: 500; }
  .tasks-week + :global(.kp-group) { margin-block-start: 0; }
  .tasks-first { margin-block-start: 4px; }
  .tasks-row { align-items: center; }
  .tasks-bell { display: inline-flex; align-items: center; justify-content: center; flex: none; inline-size: 22px; block-size: 22px; color: var(--planner-warning); }
  .tasks-bell :global(.k-icon) { inline-size: 16px; block-size: 16px; }
</style>
