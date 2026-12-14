<script lang="ts">
  import { hasVisibleTags } from '../tags/tags.svelte';
  import QuickButton from '../quick-edit/QuickButton.svelte';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference, type FunctionArgs, type FunctionReference, type FunctionReturnType } from 'convex/server';
  import { completionUndo, keyboardFocus, type UndoNotice } from '../activity/task-undo.svelte';
  import { boardMutations, cardClock } from '../board/board-contract';
  import { conflictRevision, errorCode } from '../contracts';
  import { reminderHref } from '../planner-route';
  import { detailApi } from '../task-detail/detail-contract';
  import AutoLoadMore from '../ui/AutoLoadMore.svelte';
  import Icon from '../ui/Icon.svelte';
  import { swipeViews } from '../ui/swipe-views';
  import Toast from '../ui/Toast.svelte';
  import ViewTabs, { viewTabId } from '../ui/ViewTabs.svelte';
  import TagChips from '../tags/TagChips.svelte';
  import { watchTags } from '../tags/tags.svelte';
  import { watchQuery } from '../watch-query';
  import { addDays, localDate, queries, type NavCounts, type UnplannedCommitments, type Upcoming, type Waiting } from './queries';
  import '../ui/phone-pages.css';

  /** The phone Tasks page, from the approved artboard: everything beyond today, as Upcoming, Waiting and No date, then Done. */
  let { client, workspaceId, connectionCount, disabled = false, view = 'upcoming', counts, onOpenTask, onUnauthenticated, onWorkspaceUnavailable }: {
    client: ConvexClient; workspaceId: string; connectionCount?: number; disabled?: boolean;
    /** The route that opened the page; Waiting opens on its own tab. */
    view?: 'today' | 'upcoming' | 'waiting';
    counts?: NavCounts;
    onOpenTask: (publicId: string) => void; onUnauthenticated: () => void; onWorkspaceUnavailable: () => void;
  } = $props();
  $effect(() => watchTags(client, workspaceId));

  type Tab = 'upcoming' | 'waiting' | 'nodate' | 'done';
  type UpcomingItem = Upcoming['items'][number];
  /** A row of the Waiting list, which is the task as stored: it says whether the task repeats and has its next occurrence. */
  type WaitingTask = Waiting['page'][number] & { repeat?: 'daily' | 'weekly'; repeatSuccessorPublicId?: string };
  /** A finished task, as tasks:list returns it. */
  type DoneTask = { publicId: string; title: string; status: string; revision: number; plannedDate?: string; updatedAt?: number };
  /** One page of a list: what it lists, its rows, and where the page after it starts (null at the end). */
  type Loaded<Row> = { scope: string; rows: Row[]; next: string | null };
  const tabs: readonly Tab[] = ['upcoming', 'waiting', 'nodate', 'done'];
  /**
   * Finished tasks, in the workspace's own order. The server has no index by completion time, so this is the rank the
   * tasks had while they were open.
   */
  const doneQuery = makeFunctionReference<'query', { workspaceId: string; filter: { kind: 'rankedStatus'; status: 'done' };
    paginationOpts: { cursor: string | null; numItems: number } }, { page: DoneTask[]; isDone: boolean; continueCursor: string }>('tasks:list');
  // svelte-ignore state_referenced_locally
  let tab = $state<Tab>(view === 'waiting' ? 'waiting' : 'upcoming');
  let timezone = $state('');
  let zoneError = $state(false);
  let zoneReload = $state(0);
  let now = $state(Date.now());
  let weekOffset = $state(0);
  let errors = $state<Partial<Record<Tab, string>>>({});
  let busy = $state<string>();
  let toast = $state.raw<UndoNotice & { key: number }>();
  let toastKey = 0;
  let denied = false;
  let section = $state<HTMLElement>();

  const offline = $derived(connectionCount === undefined);
  const locked = $derived(disabled || offline);
  const today = $derived(timezone ? localDate(now, timezone) : '');
  /** Upcoming starts tomorrow: today is the Today screen's job. */
  const from = $derived(today ? addDays(today, 1 + weekOffset * 7) : '');
  const timeFormat = $derived(new Intl.DateTimeFormat(undefined, { timeZone: timezone || 'UTC', hour: 'numeric', minute: '2-digit' }));
  const weekday = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short' });
  const monthDay = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'short', day: 'numeric' });
  const at = (date: string) => new Date(date + 'T12:00:00Z');
  /** The planner's time zone could not be read, so the page cannot tell which day is today. */
  const zoneFailed = $derived(zoneError && !timezone);

  onMount(() => {
    const timer = window.setInterval(() => { now = Date.now(); }, 60_000);
    return () => window.clearInterval(timer);
  });

  function show(notice: UndoNotice) {
    toast = { ...notice, key: ++toastKey };
  }
  const notify = (message: string, tone: 'error' | undefined = undefined) => show({ message, tone });

  function refuse(error: unknown) {
    const code = errorCode(error);
    if (code === 'UNAUTHENTICATED') onUnauthenticated();
    else if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') onWorkspaceUnavailable();
    else return false;
    return true;
  }

  /** Watch one page. A page after the first fails through `failed`, so the rows above it keep their place. */
  function watch<Query extends FunctionReference<'query'>>(query: Query, args: FunctionArgs<Query>, where: Tab,
    receive: (value: FunctionReturnType<Query>) => void, label: string, failed: (() => void) | undefined = undefined) {
    let active = true;
    if (!failed) delete errors[where];
    const stop = watchQuery(client, query, args, value => {
      if (!active || denied) return;
      if (!failed) delete errors[where];
      receive(value);
    }, error => {
      if (!active || denied) return;
      if (refuse(error)) denied = true;
      else if (failed) failed();
      else errors[where] = `Could not load ${label}.`;
    });
    return () => { active = false; stop(); };
  }

  /** Keeps one subscription per key: a new key starts one and a missing key stops its own, so the rest are not restarted. */
  function keep(live: Map<string, () => void>, wanted: Map<string, () => () => void>) {
    for (const [key, stop] of live) {
      if (wanted.has(key)) continue;
      stop();
      live.delete(key);
    }
    untrack(() => { for (const [key, start] of wanted) if (!live.has(key)) live.set(key, start()); });
  }

  /**
   * A list read a page at a time. Every page that was asked for stays watched, so a change shows wherever its row
   * sits, and each page starts where the page before it ends now, so a row that moves between pages is not lost.
   * `scope` names what is listed: when it changes the list starts again from its first page.
   */
  function pagedList<Row>(scope: () => string, id: (row: Row) => string,
    subscribe: (cursor: string | null, receive: (rows: Row[], next: string | null) => void, failed: (() => void) | undefined) => () => void) {
    let asked = $state.raw({ scope: '', pages: 1 });
    /** The scope whose next page failed to load. Loading waits for Try again. */
    let failure = $state<string>();
    const wanted = $derived(asked.scope === scope() ? asked.pages : 1);
    const pages = new SvelteMap<number, Loaded<Row>>();
    const live = new Map<string, () => void>();
    const page = (index: number) => {
      const loaded = pages.get(index);
      return loaded?.scope === scope() ? loaded : undefined;
    };
    $effect(() => {
      const key = scope();
      const starts: [string, () => () => void][] = [];
      for (let index = 0; key && index < wanted; index++) {
        const cursor = index ? page(index - 1)?.next : null;
        if (cursor === undefined || (index > 0 && cursor === null)) break;
        starts.push([`${key}\n${index}\n${cursor}`, () => subscribe(cursor, (rows, next) => { pages.set(index, { scope: key, rows, next }); },
          index ? () => {
            asked = { scope: key, pages: index };
            failure = key;
          } : undefined)]);
      }
      // A page whose start did not move keeps its subscription.
      keep(live, new Map(starts));
    });
    onDestroy(() => { for (const stop of live.values()) stop(); });
    const view = $derived.by(() => {
      // A page whose start has just moved can repeat a row of the page before it until its own answer arrives.
      const seen: Record<string, true> = {};
      const rows: Row[] = [];
      let count = 0;
      let next: string | null = null;
      for (let loaded = page(0); loaded; loaded = next !== null && count < wanted ? page(count) : undefined) {
        for (const row of loaded.rows) {
          const key = id(row);
          if (seen[key]) continue;
          seen[key] = true;
          rows.push(row);
        }
        next = loaded.next;
        count++;
      }
      return { rows, pages: count, more: next !== null, loading: next !== null && count < wanted, next };
    });
    const showMore = () => { if (view.more && !view.loading) asked = { scope: scope(), pages: view.pages + 1 }; };
    return {
      get loaded() { return view.pages > 0; },
      get rows() { return view.rows; },
      /** The server has rows after the ones shown. */
      get more() { return view.more; },
      /** The next page was asked for and has not arrived. */
      get loading() { return view.loading; },
      /** Where the next page starts, which names it for loading at the end of the list. */
      get cursor() { return `${scope()}\n${view.pages}\n${view.next}`; },
      /** Reading the next page failed. */
      get failed() { return failure !== undefined && failure === scope(); },
      showMore,
      retry() {
        failure = undefined;
        showMore();
      },
    };
  }

  $effect(() => {
    void zoneReload;
    zoneError = false;
    const stop = watchQuery(client, queries.preferences, { workspaceId }, value => {
      zoneError = false;
      timezone = value.timezone;
    }, error => {
      if (!refuse(error)) zoneError = true;
    });
    return stop;
  });

  const upcoming = pagedList<UpcomingItem>(() => from && timezone ? `${workspaceId}\n${from}\n${timezone}` : '', item => item.kind + item.publicId,
    (cursor, receive, failed) => watch(queries.upcoming, { workspaceId, from, timezone, cursor }, 'upcoming',
      value => receive(value.items, value.nextCursor), 'upcoming work', failed));
  // Waiting and No date load at once so their tabs can show how many there are.
  const waiting = pagedList<WaitingTask>(() => workspaceId, task => task.publicId,
    (cursor, receive, failed) => watch(queries.waiting, { workspaceId, filter: { kind: 'rankedStatus', status: 'waiting' },
      paginationOpts: { cursor, numItems: 25 } }, 'waiting', value => receive(value.page, value.isDone ? null : value.continueCursor),
      'waiting tasks', failed));
  const unplanned = pagedList<UnplannedCommitments['items'][number]>(() => workspaceId, task => task.publicId,
    (cursor, receive, failed) => watch(queries.unplanned, { workspaceId, cursor }, 'nodate',
      value => receive(value.items, value.nextCursor), 'tasks without a date', failed));

  const waitingCount = $derived(counts ? counts.waiting.count + (counts.waiting.partial ? '+' : '')
    : waiting.loaded ? waiting.rows.length + (waiting.more ? '+' : '') : '');
  // Done reads only once its tab is opened: a long history of finished work is not needed to show the other views.
  let doneOpened = $state(untrack(() => tab) === 'done');
  $effect(() => { if (tab === 'done') doneOpened = true; });
  const done = pagedList<DoneTask>(() => doneOpened ? workspaceId : '', task => task.publicId,
    (cursor, receive, failed) => watch(doneQuery, { workspaceId, filter: { kind: 'rankedStatus', status: 'done' },
      paginationOpts: { cursor, numItems: 25 } }, 'done', value => receive(value.page, value.isDone ? null : value.continueCursor),
      'finished tasks', failed));

  const noDateCount = $derived(unplanned.loaded ? unplanned.rows.length + (unplanned.more ? '+' : '') : '');
  const days = $derived.by(() => {
    const groups: { date: string; items: UpcomingItem[] }[] = [];
    for (const item of upcoming.rows) {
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
    // Before the planner's time zone is known there is no today to count from.
    if (!today) return monthDay.format(at(date));
    if (date === today) return 'today';
    if (date === addDays(today, 1)) return 'tomorrow';
    return date > today && date < addDays(today, 7) ? weekday.format(at(date)) : monthDay.format(at(date));
  }

  const weekLabel = $derived(weekOffset === 0 ? 'This week' : weekOffset === 1 ? 'Next week'
    : from ? `Week of ${monthDay.format(at(from))}` : '');
  const kinds = { planned: 'Planned', deadline: 'Due', follow_up: 'Follow up', reminder: 'Reminder' } as const;

  /** The keyboard goes back to the check of a task that Undo returned to its list. */
  function focusTask(publicId: string) {
    const check = section?.querySelector<HTMLElement>(`[data-check="${CSS.escape(publicId)}"]`);
    check?.focus();
    return Boolean(check);
  }
  const undo = completionUndo({ key: 'tasks-undo', client: () => client, workspaceId: () => workspaceId, offline: () => offline,
    disabled: () => disabled, offered: () => toast?.undo, notify: show, refuse, focusTask });

  /**
   * Apply a change to a task. A list that names it only by ID has no revision to write against, so the task is read
   * first; that read also says whether completing it adds its next occurrence.
   */
  async function change(row: { publicId: string; title: string; revision?: number; repeat?: string; repeatSuccessorPublicId?: string },
    patch: { status: 'done' } | { plannedDate: string }, failed: string) {
    if (locked || busy) return;
    const { publicId, title } = row;
    busy = publicId;
    const control = keyboardFocus();
    try {
      const task = row.revision === undefined ? await client.query(detailApi.task, { workspaceId, publicId }) : row;
      if (task?.revision === undefined) { notify(`“${title}” is no longer available.`, 'error'); return; }
      const result = await client.mutation(boardMutations.apply, { workspaceId, operationId: crypto.randomUUID(),
        command: { kind: 'task.update', publicId, expectedRevision: task.revision, patch } });
      if ('plannedDate' in patch) { notify(`Planned “${title}” for today`); return; }
      await tick();
      // A completed task leaves its list and takes the keyboard's place with it; the message is the nearest thing left.
      show({ ...undo.offer(row, result, Boolean(task.repeat && !task.repeatSuccessorPublicId)), focus: Boolean(control && !control.isConnected) });
    } catch (error) {
      if (refuse(error)) return;
      notify(conflictRevision(error) !== undefined ? 'This task changed on another device. Try again.' : failed, 'error');
    } finally {
      busy = undefined;
    }
  }

  type Row = Parameters<typeof change>[0];
  const complete = (row: Row) => change(row, { status: 'done' }, `Could not complete “${row.title}”.`);
  const planToday = (row: Row) => change(row, { plannedDate: today }, `Could not plan “${row.title}”.`);

  function toastAction() {
    if (toast?.undo) void undo.run(toast.undo);
    else if (toast?.open) {
      const publicId = toast.open;
      toast = undefined;
      onOpenTask(publicId);
    }
  }

  const tabLabels = $derived([
    { value: 'upcoming' as const, label: 'Upcoming' },
    { value: 'waiting' as const, label: `Waiting${waitingCount && waitingCount !== '0' ? ` · ${waitingCount}` : ''}` },
    { value: 'nodate' as const, label: `No date${noDateCount && noDateCount !== '0' ? ` · ${noDateCount}` : ''}` },
    { value: 'done' as const, label: 'Done' },
  ]);
  let panel = $state<HTMLElement>();
</script>

{#snippet check(row: Row)}
  <button class="kp-check" data-check={row.publicId} disabled={locked || busy === row.publicId} aria-label={`Mark “${row.title}” done`}
    onclick={() => complete(row)}></button>
{/snippet}

{#snippet showMore(list: { more: boolean; loading: boolean; cursor: string; failed: boolean; showMore: () => void; retry: () => void })}
  <AutoLoadMore more={list.more} loading={list.loading} cursor={list.cursor} failed={list.failed} disabled={offline}
    onLoad={list.showMore} onRetry={list.retry} />
{/snippet}

<section class="kp tasks" aria-labelledby="tasks-heading" bind:this={section}
  {@attach swipeViews({ index: () => tabs.indexOf(tab), count: () => tabs.length, onSwipe: index => { tab = tabs[index]; }, panel: () => panel })}>
  <header class="kp-head">
    <div class="kp-title">
      <h1 id="tasks-heading" tabindex="-1">Tasks</h1>
      <p>Everything beyond today</p>
    </div>
  </header>

  <ViewTabs tabs={tabLabels} selected={tab} label="Task views" id="tasks" panel="tasks-panel" onSelect={value => { tab = value; }} />

  <div class="kp tasks-panel" role="tabpanel" id="tasks-panel" aria-labelledby={viewTabId('tasks', tabs.indexOf(tab))} bind:this={panel}>
    {#if errors[tab]}<p class="kp-error" role="alert">{errors[tab]}</p>{/if}
    {#if zoneFailed && (tab === 'upcoming' || tab === 'nodate')}
      <p class="kp-error" role="alert">Could not load planning preferences.</p>
      <button class="kp-sm kp-more" disabled={offline} onclick={() => { zoneReload += 1; }}>Try again</button>
    {/if}

    {#if tab === 'upcoming'}
      <div class="kp-head tasks-week">
        <span class="tasks-week-label" aria-live="polite">{weekLabel}</span>
        {#if weekOffset !== 0}<button class="kp-sm" onclick={() => { weekOffset = 0; }}>This week</button>{/if}
        <button class="kp-iconbtn" aria-label="Previous week" disabled={weekOffset <= 0} onclick={() => { weekOffset -= 1; }}><Icon name="left" /></button>
        <button class="kp-iconbtn" aria-label="Next week" onclick={() => { weekOffset += 1; }}><Icon name="right" /></button>
      </div>
      {#if !upcoming.loaded}
        {#if !errors.upcoming && !zoneFailed}<p class="kp-empty" role="status">{offline ? 'Offline. Tasks load when you reconnect.' : 'Loading upcoming work…'}</p>{/if}
      {:else if !days.length && !upcoming.more}
        <p class="kp-empty">Nothing planned or due this week.</p>
      {:else}
        {#each days as day (day.date)}
          <h2 class="kp-group">{dayHeading(day.date)}</h2>
          <ul class="kp-list">
            {#each day.items as item (item.kind + item.publicId)}
              <li class="kp-card" data-quick-task={item.kind === 'reminder' ? undefined : item.publicId}>
                <div class="kp-card-row">
                  {#if item.kind === 'reminder'}
                    <span class="tasks-bell"><Icon name="reminder" /></span>
                    <a class="kp-card-title" href={reminderHref(item.publicId)}>{item.title}</a>
                  {:else}
                    {@render check({ publicId: item.publicId, title: item.title })}
                    <button class="kp-card-title" onclick={() => onOpenTask(item.publicId)}>{item.title}</button>
                    <QuickButton title={item.title} disabled={locked} />
                  {/if}
                </div>
                <div class="kp-meta">
                  <span data-tone={item.kind === 'deadline' ? 'warning' : undefined}>{kinds[item.kind]}</span>
                  {#if item.at !== undefined}<span>{cardClock(timeFormat, item.at)}</span>{/if}
                  {#if item.kind === 'reminder' && item.dormant}<span>Paused</span>{/if}
                  <TagChips tags={item.tags} />
                </div>
              </li>
            {/each}
          </ul>
        {/each}
        {#key from}{@render showMore(upcoming)}{/key}
      {/if}

    {:else if tab === 'waiting'}
      {#if !waiting.loaded}
        {#if !errors.waiting}<p class="kp-empty" role="status">{offline ? 'Offline. Tasks load when you reconnect.' : 'Loading waiting tasks…'}</p>{/if}
      {:else if !waiting.rows.length && !waiting.more}
        <p class="kp-empty">You are not waiting on anyone.</p>
      {:else}
        <ul class="kp-list tasks-first">
          {#each waiting.rows as task (task.publicId)}
            <li class="kp-card" data-quick-task={task.publicId}>
              <div class="kp-card-row">
                {@render check(task)}
                <button class="kp-card-title" onclick={() => onOpenTask(task.publicId)}>{task.title}</button>
                <QuickButton title={task.title} disabled={locked} />
              </div>
              <div class="kp-meta">
                <span class="kp-badge" data-kind="waiting">{task.waitingPerson ? `Waiting on ${task.waitingPerson}` : 'Waiting'}</span>
                {#if task.waitingReason}<span>{task.waitingReason}</span>{/if}
                <TagChips tags={task.tags} />
              </div>
              {#if task.followUpDate}
                <div class="kp-meta"><span data-tone={today && task.followUpDate <= today ? 'warning' : undefined}>Follow up {dayShort(task.followUpDate)}</span></div>
              {/if}
            </li>
          {/each}
        </ul>
        {@render showMore(waiting)}
      {/if}

    {:else if tab === 'done'}
      {#if !done.loaded}
        {#if !errors.done}<p class="kp-empty" role="status">{offline ? 'Offline. Tasks load when you reconnect.' : 'Loading finished tasks…'}</p>{/if}
      {:else if !done.rows.length && !done.more}
        <p class="kp-empty">No finished tasks yet.</p>
      {:else}
        <ul class="kp-list tasks-first" aria-label="Finished tasks">
          {#each done.rows as task (task.publicId)}
            <li class="kp-card tasks-done" data-quick-task={task.publicId}>
              <div class="kp-card-row">
                <span class="kp-check kp-check-on" aria-hidden="true"><Icon name="check" /></span>
                <button class="kp-card-title" onclick={() => onOpenTask(task.publicId)}>{task.title}</button>
                <QuickButton title={task.title} disabled={locked} />
              </div>
            </li>
          {/each}
        </ul>
        {@render showMore(done)}
      {/if}

    {:else}
      <p class="kp-note">Started or ready, with no day planned.</p>
      {#if !unplanned.loaded}
        {#if !errors.nodate}<p class="kp-empty" role="status">{offline ? 'Offline. Tasks load when you reconnect.' : 'Loading tasks…'}</p>{/if}
      {:else if !unplanned.rows.length && !unplanned.more}
        <p class="kp-empty">Every open task has a day.</p>
      {:else}
        <ul class="kp-list">
          {#each unplanned.rows as task (task.publicId)}
            <li class="kp-card" data-quick-task={task.publicId}>
              <div class="kp-card-row tasks-row">
                {@render check({ publicId: task.publicId, title: task.title })}
                <button class="kp-card-title" onclick={() => onOpenTask(task.publicId)}>{task.title}</button>
                <QuickButton title={task.title} disabled={locked} />
                <button class="kp-sm" disabled={locked || busy === task.publicId || !today} aria-label={`Plan “${task.title}” for today`}
                  onclick={() => planToday({ publicId: task.publicId, title: task.title })}>Today</button>
              </div>
              {#if task.status === 'in_progress' || hasVisibleTags(task.tags)}<div class="kp-meta">
                {#if task.status === 'in_progress'}<span data-tone="progress">In progress</span>{/if}<TagChips tags={task.tags} /></div>{/if}
            </li>
          {/each}
        </ul>
        {@render showMore(unplanned)}
      {/if}
    {/if}
  </div>

  {#if toast}
    {#key toast.key}
      <Toast message={toast.message} spoken={toast.spoken} tone={toast.tone} focus={toast.focus}
        actionLabel={toast.undo ? 'Undo' : toast.open ? 'Open' : undefined} actionBusy={undo.sending || disabled}
        onAction={toastAction} onDismiss={() => { toast = undefined; }} />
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
  .tasks-done :global(.kp-card-title) { color: var(--planner-text-secondary); text-decoration: line-through; text-decoration-color: var(--planner-text-muted); }
  .tasks-done :global(.kp-check) { cursor: default; }
  /* On a phone the views swipe; the panel fills the screen below the tabs, so a swipe can start anywhere under them. */
  @media (max-width: 50rem) {
    .tasks-panel { min-block-size: calc(100dvh - 240px); }
  }

  /*
   * On a computer the three views sit beside the title, at the size of their labels. The week's arrows lead its row,
   * so they stay under the pointer while the weeks go by, and the way back to this week follows the week's name.
   */
  @media (min-width: 50.01rem) {
    .tasks { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 8px 16px; }
    .tasks > :global(.kp-head) { padding-block-end: 0; }
    .tasks > :global(.kp-seg) { justify-self: end; }
    .tasks > :global(.kp-seg button) { flex: none; }
    .tasks > :global([role='tabpanel']) { grid-column: 1 / -1; }
    /* Pulled out by the arrows' own padding, so the first arrow lines up with the headings under it. */
    .tasks-week { justify-content: flex-start; gap: 2px; margin: 4px 0 0 -6px; }
    .tasks-week :global(.kp-iconbtn) { order: -1; inline-size: 28px; block-size: 28px; min-block-size: 28px; }
    .tasks-week :global(.kp-iconbtn)::before { content: none; }
    .tasks-week-label { flex: none; margin-inline: 8px 6px; }
    .tasks-first { margin-block-start: 8px; }
    .tasks-bell { inline-size: 18px; block-size: 20px; }
  }
</style>
