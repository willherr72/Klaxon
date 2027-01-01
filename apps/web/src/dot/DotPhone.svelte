<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { activityLabel } from '../activity/labels';
  import { makeFunctionReference, type FunctionReturnType } from 'convex/server';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import type { PlanPreview } from '../calendar/calendar-contract';
  import { errorCode, taskPlanReviewLimitMessage } from '../contracts';
  import { addDays, localDate as dateInZone, queries } from '../overview/queries';
  import { settingsPage } from '../settings/settings-page.svelte';
  import Icon from '../ui/Icon.svelte';
  import DeadlineProposals from './DeadlineProposals.svelte';
  import type { AssignmentDesk } from '../assignment-desk.svelte';
  import AutomaticAssignment from './AutomaticAssignment.svelte';
  import NextUp from './NextUp.svelte';
  import { watchQuery } from '../watch-query';
  import PlanDecision, { type Decision, type Selection } from './PlanDecision.svelte';
  import { suggestions, expires, type Proposal } from './suggestions.svelte';
  import { agentSummary, credentialList } from '../settings/agent-summary';
  import '../ui/phone-pages.css';

  /** Why a task has no time in a plan, in the page's plain words. */
  const whyNotPlaced: Record<PlanPreview['unscheduled'][number]['reason'], string> = {
    capacity: 'No free time left that day', missing_estimate: 'Needs an estimate first',
    deadline: 'Does not fit before its deadline', inactive: 'Task is not active',
  };

  type NamedTask = Proposal['focusTasks'][number];
  type Revision = { publicId: string; expectedRevision: number };
  type Write = Revision & { workspaceId: string; operationId: string };
  type Attempt = { decision: Decision; args: Write };
  type Autonomy = { policy: { planApplication: 'automatic' | 'review'; schedule: unknown[] } };

  const decisions = {
    approve: makeFunctionReference<'mutation', Write>('agentPlans:approve'),
    reject: makeFunctionReference<'mutation', Write>('agentPlans:reject'),
  };
  const autonomy = makeFunctionReference<'query', { workspaceId: string }, Autonomy>('autonomy:get');

  let { client, workspaceId, assignments, connectionCount, disabled = false, onDirtyChange, onOpenTask, onUnauthenticated, onWorkspaceUnavailable }: {
    client: ConvexClient; workspaceId: string; assignments?: AssignmentDesk;
    /** The connection's count while connected; undefined while offline, as on the other phone pages. */
    connectionCount?: number;
    disabled?: boolean;
    /** True while a decision is being written or waits to be tried again. */
    onDirtyChange?: (dirty: boolean) => void;
    onOpenTask: (publicId: string) => void;
    onUnauthenticated: () => void; onWorkspaceUnavailable?: () => void;
  } = $props();

  type Event = { actor: string; action: string; createdAt: number };
  const history = makeFunctionReference<'query', { workspaceId: string; paginationOpts: { cursor: null; numItems: number } },
    { page: Event[] }>('activity:list');
  let recent = $state.raw<Event>();
  const stamp = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  let selection = $state.raw<Selection>();
  let deadlineDirty = $state(false);
  let credentials = $state.raw<FunctionReturnType<typeof credentialList>>();
  /** Revisions that were decided or are gone; they leave the list before the read catches up. */
  let unavailable = $state.raw<Revision[]>([]);
  /** Revisions the workspace can no longer apply; they can still be rejected. */
  let stale = $state.raw<Revision[]>([]);
  /** The decision that is out, or whose answer never arrived. It is sent again as the same operation. */
  let attempt = $state.raw<Attempt>();
  let writing = $state(false);
  let signedOut = $state(false);
  const queue = suggestions(() => signedOut ? undefined : { client, workspaceId }, refuse);
  let clockTick = $state(Date.now());
  const now = $derived(Math.max(clockTick, queue.now));
  const loadError = $derived(queue.plansFailed || queue.deadlinesFailed);
  let error = $state('');
  /** The revision an error is about when that suggestion stays listed: the error is then shown in its card. */
  let errorFor = $state.raw<Revision>();
  let notice = $state('');
  let timezone = $state('');
  let preferencesFailed = $state(false);
  let asOf = $state(Date.now());
  /** Today's briefing: undefined while loading, null when the day has none. */
  let briefing = $state<string | null>();
  let briefingError = $state(false);
  let policy = $state.raw<Autonomy['policy']>();
  let root = $state<HTMLElement>();
  let alive = true;

  const offline = $derived(connectionCount === undefined);
  const locked = $derived(disabled || offline);
  const today = $derived(timezone ? dateInZone(now, timezone) : '');
  // This is only a subscription key. If preferences fail, the server still
  // ranks on the planner's own day and the client refreshes on the UTC day.
  const nextUpDay = $derived(preferencesFailed ? dateInZone(now, 'UTC') : today);

  function matches(row: Proposal, revision: Revision | undefined) {
    return revision !== undefined && row.publicId === revision.publicId && row.revision === revision.expectedRevision;
  }

  const visible = $derived(queue.plans?.filter(row => !unavailable.some(revision => matches(row, revision))));
  const waiting = $derived(queue.count(visible));
  const attemptInCard = $derived(Boolean(visible?.some(row => matches(row, attempt?.args))));
  /**
   * An error is shown above the list when its suggestion left the list with it, or when an unconfirmed decision's
   * suggestion is gone and only the retry is left. An error about a revision that was replaced since is dropped.
   */
  const pageError = $derived(error && (!errorFor || (Boolean(attempt) && !attemptInCard)) ? error : '');
  const subtitle = $derived(signedOut ? 'Sign in again to see suggestions' : loadError ? 'Could not check for suggestions'
    : waiting === undefined ? (offline ? 'Offline' : 'Checking for suggestions…')
    : waiting === 0 ? 'No suggestions waiting' : waiting === 1 ? '1 suggestion waiting for you' : `${waiting} suggestions waiting for you`);
  const autonomySummary = $derived(agentSummary(credentials, policy, now)?.text);

  $effect(() => {
    credentials = undefined;
    if (signedOut) return;
    return watchQuery(client, credentialList, { workspaceId, paginationOpts: { cursor: null, numItems: 25 } },
      value => { credentials = value; }, reason => {
        credentials = undefined;
        if (errorCode(reason) === 'UNAUTHENTICATED') expire();
      }, { showCached: true });
  });

  $effect(() => {
    recent = undefined;
    if (signedOut) return;
    return watchQuery(client, history, { workspaceId, paginationOpts: { cursor: null, numItems: 25 } }, value => {
      recent = value.page.find(event => event.actor === 'Agent' || event.actor.startsWith('Agent - '));
    }, reason => {
      recent = undefined;
      if (errorCode(reason) === 'UNAUTHENTICATED') expire();
    }, { showCached: true });
  });

  onMount(() => {
    const clock = window.setInterval(() => { clockTick = Date.now(); }, 60_000);
    return () => window.clearInterval(clock);
  });
  onDestroy(() => {
    alive = false;
    onDirtyChange?.(false);
  });
  $effect(() => {
    const dirty = writing || Boolean(attempt) || deadlineDirty;
    untrack(() => onDirtyChange?.(dirty));
  });
  $effect(() => {
    if (selection && !visible?.some(row => matches(row, selection) && row.expiresAt > now)) selection = undefined;
  });
  // The briefing is read as of the moment the page opened, and again once the planner's day changes.
  $effect(() => {
    if (timezone && dateInZone(asOf, timezone) !== today) asOf = now;
  });

  function expire() {
    signedOut = true;
    selection = attempt = errorFor = undefined;
    notice = error = '';
    onUnauthenticated();
  }

  /** Sign-in and workspace access are the app's to handle; true when the error was one of those. */
  function refuse(reason: unknown) {
    const code = errorCode(reason);
    if (code === 'UNAUTHENTICATED') expire();
    else if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') onWorkspaceUnavailable?.();
    else return false;
    return true;
  }

  $effect(() => {
    if (signedOut) return;
    timezone = '';
    preferencesFailed = false;
    let active = true;
    const stop = watchQuery(client, queries.preferences, { workspaceId }, value => {
      if (!active) return;
      timezone = value.timezone;
      preferencesFailed = false;
    }, reason => { if (active && alive) preferencesFailed = !refuse(reason); });
    return () => { active = false; stop(); };
  });

  $effect(() => {
    briefing = undefined;
    briefingError = false;
    if (signedOut || !timezone || !today || dateInZone(asOf, timezone) !== today) return;
    let active = true;
    const stop = watchQuery(client, queries.today, { workspaceId, localDate: today, timezone, asOf }, value => {
      if (!active) return;
      briefing = value.briefing ?? null;
      briefingError = false;
    }, reason => {
      if (!active || !alive) return;
      briefing = undefined;
      briefingError = !refuse(reason);
    });
    return () => { active = false; stop(); };
  });

  // What Dot may do is only a line under the last row; without it the row still opens the settings.
  $effect(() => {
    policy = undefined;
    if (signedOut) return;
    let active = true;
    const stop = watchQuery(client, autonomy, { workspaceId }, value => { if (active) policy = value.policy; }, reason => {
      if (!active || !alive) return;
      policy = undefined;
      if (errorCode(reason) === 'UNAUTHENTICATED') expire();
    });
    return () => { active = false; stop(); };
  });

  function decide(row: Proposal, decision: Decision) {
    if (locked || attempt || signedOut) return;
    if (row.expiresAt <= Date.now()) {
      queue.updateClock();
      return;
    }
    if (decision === 'approve' && stale.some(revision => matches(row, revision))) return;
    notice = error = '';
    errorFor = undefined;
    attempt = { decision, args: { workspaceId, publicId: row.publicId, expectedRevision: row.revision, operationId: crypto.randomUUID() } };
    void submit();
  }

  async function submit() {
    if (locked || writing || !attempt || signedOut) return;
    const { decision, args } = attempt;
    const revision = { publicId: args.publicId, expectedRevision: args.expectedRevision };
    writing = true;
    error = '';
    errorFor = undefined;
    try {
      await client.mutation(decisions[decision], args);
      if (!alive || signedOut) return;
      unavailable = [...unavailable, revision];
      attempt = undefined;
      notice = decision === 'approve' ? 'Suggestion approved.' : 'Suggestion rejected.';
    } catch (reason) {
      if (!alive || signedOut) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') expire();
      else if (decision === 'approve' && (code === 'PLAN_CONTEXT_CHANGED' || code === 'PLAN_EXPIRED')) {
        stale = [...stale, revision];
        attempt = undefined;
        errorFor = revision;
        error = code === 'PLAN_EXPIRED'
          ? 'The suggestion expired or a block in it has already started.'
          : 'The schedule changed after the agent generated this suggestion.';
      } else if (code === 'PLAN_EXPIRED' || code === 'PLAN_UNAVAILABLE' || code === 'PLAN_NOT_PENDING' ||
        code === 'REVISION_CONFLICT' || code === 'AUTONOMY_REVIEW_DISABLED') {
        unavailable = [...unavailable, revision];
        attempt = undefined;
        error = code === 'PLAN_EXPIRED' ? 'The suggestion expired.' : 'The suggestion changed or is no longer available.';
      } else if (code) {
        attempt = undefined;
        errorFor = revision;
        error = code === 'TASK_PLAN_REVIEW_LIMIT' ? taskPlanReviewLimitMessage : 'The workspace could not accept this decision.';
      } else {
        // Without a code the decision may still have landed, so the same operation is kept for the next try.
        errorFor = revision;
        error = 'The decision could not be confirmed. Retry the same decision.';
      }
    } finally {
      if (alive) {
        writing = false;
        void refocus();
      }
    }
  }

  /**
   * A decided card takes the focused button with it, and a retry replaces the buttons that were there.
   * The focus then goes to the retry, or to the message about the decision, without scrolling the page.
   */
  async function refocus() {
    await tick();
    if (!alive || (document.activeElement && document.activeElement !== document.body)) return;
    (root?.querySelector<HTMLElement>('.dot-retry:enabled') ?? root?.querySelector<HTMLElement>('[data-dot-message]'))?.focus({ preventScroll: true });
  }

  const dayFormat = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
  const numbers = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
  const shortDay = (date: string) => dayFormat.format(new Date(date + 'T12:00:00Z'));

  /** "today", "tomorrow" or "Thu, Dec 3", from the plan's own time zone. */
  function dayName(date: string, zone: string) {
    const current = dateInZone(now, zone);
    return date === current ? 'today' : date === addDays(current, 1) ? 'tomorrow' : shortDay(date);
  }

  /** The expiry already names the zone. Label each time if the plan crosses a clock change. */
  function planClock(row: Proposal) {
    const formatter = new Intl.DateTimeFormat(undefined, {
      timeZone: row.timezone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
    });
    const zone = (at: number) => formatter.formatToParts(at).find(part => part.type === 'timeZoneName')?.value;
    const reference = zone(row.expiresAt);
    const showZone = row.placements.some(block =>
      [block.startAt, block.endAt, block.previousStartAt, block.previousEndAt].some(at => at !== undefined && zone(at) !== reference));
    return (at: number) => formatter.formatToParts(at)
      .filter(part => showZone || part.type !== 'timeZoneName')
      .map(part => part.type === 'dayPeriod' ? part.value.toLowerCase() : part.value)
      .join('').replace(/\s+/gu, ' ').trim();
  }

  function title(row: Proposal) {
    const carries = row.carryForwards ?? [];
    if (carries.length && !row.placements.length && !row.unscheduled.length) {
      const count = `${numbers[carries.length] ?? carries.length} ${carries.length === 1 ? 'task' : 'tasks'}`;
      return carries.every(carry => carry.toDate === carries[0].toDate)
        ? `Carry ${count} to ${dayName(carries[0].toDate, row.timezone)}` : `Carry ${count} forward`;
    }
    return `Plan for ${dayName(row.localDate, row.timezone)}`;
  }

  /** Dot's own reason for the plan, or a count of what it changes, then when the offer ends. */
  function summary(row: Proposal) {
    const count = (total: number, one: string, many: string) => total ? [`${total} ${total === 1 ? one : many}`] : [];
    const reason = row.reason.trim().replace(/\.$/u, '');
    const what = reason || [
      ...count(row.placements.length, 'time block', 'time blocks'),
      ...count(row.unscheduled.length, 'task not placed', 'tasks not placed'),
      ...count(row.carryForwards?.length ?? 0, 'task carried forward', 'tasks carried forward'),
    ].join(', ');
    const ends = row.expiresAt > now ? `Expires ${expires(row)}` : '';
    return [what, ends].filter(Boolean).join(' · ');
  }

  const names = (tasks: NamedTask[]) => tasks.map(task => task.taskTitle).join(', ');

  function openAutonomy() {
    settingsPage.request = 'agents';
  }
</script>

<section class="kp dot" aria-labelledby="dot-heading" bind:this={root}>
  <header class="kp-head">
    <div class="kp-title">
      <h1 id="dot-heading" tabindex="-1">Dot</h1>
      <p>{subtitle}</p>
    </div>
  </header>

  <section class="dot-briefing" aria-labelledby="dot-briefing-heading">
    <h2 class="dot-briefing-head" id="dot-briefing-heading"><Icon name="spark" size={16} />Today's briefing</h2>
    {#if briefing}
      <p class="dot-briefing-text">{briefing}</p>
    {:else if briefing === null}
      <p class="dot-quiet">No briefing for today yet. Ask Dot to plan your day.</p>
    {:else if briefingError || preferencesFailed}
      <p class="dot-quiet" role="alert">Could not load today's briefing.</p>
    {:else if signedOut}
      <p class="dot-quiet">Sign in again to see today's briefing.</p>
    {:else}
      <p class="dot-quiet" role="status">{offline ? 'Offline. The briefing loads when you reconnect.' : 'Loading briefing…'}</p>
    {/if}
  </section>

  {#if !signedOut}
    {#if assignments}
      <AutomaticAssignment {client} {workspaceId} desk={assignments} disabled={locked || writing} {onOpenTask} />
    {/if}
    <NextUp {client} {workspaceId} today={nextUpDay} {connectionCount} {onOpenTask} disabled={disabled || writing}
      onUnauthenticated={expire} {onWorkspaceUnavailable} />
  {/if}

  <h2 class="kp-group" id="dot-suggestions-heading">Suggestions</h2>
  {#if signedOut}
    <p class="kp-error" role="alert">Sign in again to review suggestions.</p>
  {:else}
    {#if notice || pageError || (attempt && !writing && !attemptInCard)}
      <div class="dot-messages" tabindex="-1" data-dot-message>
        {#if notice}<p class="kp-note" role="status">{notice}</p>{/if}
        {#if pageError}<p class="kp-error" role="alert">{pageError}</p>{/if}
        {#if attempt && !writing && !attemptInCard}
          <button type="button" class="kp-sm kp-more dot-retry" disabled={locked} onclick={submit}>Retry decision</button>
        {/if}
      </div>
    {/if}
    {#if writing}<p class="kp-sr" role="status">Submitting decision…</p>{/if}
    {#if loadError}
      <p class="kp-error" role="alert">Suggestions could not be loaded.</p>
      <button type="button" class="kp-sm kp-more" disabled={locked} onclick={queue.reload}>Reload suggestions</button>
    {/if}
    {#if !loadError && waiting === undefined}
      <p class="kp-empty" role="status">{offline ? 'Offline. Suggestions load when you reconnect.' : 'Loading suggestions…'}</p>
    {:else if waiting === 0 && !visible?.length}
      <p class="kp-empty">Nothing waiting. Dot's suggestions show up here.</p>
    {:else if visible?.length}
      <ul class="kp-list" aria-labelledby="dot-suggestions-heading">
        {#each visible as row (row.publicId)}
          {@const approvalStale = stale.some(revision => matches(row, revision))}
          {@const mine = matches(row, attempt?.args)}
          {@const heading = `dot-plan-${row.publicId}`}
          <li>
            <article class="kp-card dot-card" aria-labelledby={heading}>
              <div>
                <h3 class="dot-card-title" id={heading}>{title(row)}</h3>
                <p class="dot-card-sub">{summary(row)}</p>
              </div>
              {#if row.placements.length || row.unscheduled.length || row.carryForwards?.length}
                {@const clock = planClock(row)}
                <ul class="dot-changes" aria-label="Changes">
                  {#each row.placements as placement (placement.taskPublicId)}
                    <li class="dot-change">
                      <span class="dot-when">
                        {clock(placement.startAt)} <span aria-hidden="true">–</span><span class="kp-sr">to</span>
                        <span class="dot-end">{clock(placement.endAt)}</span>
                      </span>
                      <span class="dot-bar" aria-hidden="true"></span>
                      <span class="dot-what">{placement.taskTitle}
                        {#if placement.action === 'move' && placement.previousStartAt !== undefined}
                          <span class="dot-why">Moved from {clock(placement.previousStartAt)}{placement.previousEndAt === undefined ? '' : ` to ${clock(placement.previousEndAt)}`}</span>
                        {/if}
                      </span>
                    </li>
                  {/each}
                  {#each row.unscheduled as item (item.taskPublicId)}
                    <li class="dot-change" data-kind="unplaced">
                      <span class="dot-when">Not placed</span>
                      <span class="dot-bar" aria-hidden="true"></span>
                      <span class="dot-what">{item.taskTitle}
                        <span class="dot-why">{whyNotPlaced[item.reason]}{item.remainingMinutes === undefined ? '' : ` · ${item.remainingMinutes} min remaining`}</span>
                      </span>
                    </li>
                  {/each}
                  {#each row.carryForwards ?? [] as carry (carry.taskPublicId)}
                    <li class="dot-change" data-kind="carry">
                      <span class="dot-when">To <time datetime={carry.toDate}>{shortDay(carry.toDate)}</time></span>
                      <span class="dot-bar" aria-hidden="true"></span>
                      <span class="dot-what">{carry.taskTitle}
                        <span class="dot-why">From <time datetime={carry.fromDate}>{shortDay(carry.fromDate)}</time></span>
                      </span>
                    </li>
                  {/each}
                </ul>
              {/if}
              {#if row.briefing !== undefined}
                <div class="dot-new-briefing">
                  {#if row.previousBriefing}<h4>Current briefing</h4><p>{row.previousBriefing}</p>{/if}
                  <h4>New briefing</h4>
                  <p>{row.briefing}</p>
                </div>
              {/if}
              {#if row.focusTasks.length}
                <p class="dot-line">Adds {names(row.focusTasks)} to day focus.</p>
              {/if}
              {#if row.confirmedTasks?.length}
                <p class="dot-line">Keeps the scheduled time of {names(row.confirmedTasks)} and clears {row.confirmedTasks.length === 1 ? 'its review flag' : 'their review flags'}.</p>
              {/if}
              {#if row.outlookMayBeStale}
                <p class="dot-line">Outlook availability may be out of date for this plan.</p>
              {/if}
              {#if error && matches(row, errorFor)}<p class="dot-alert" role="alert" tabindex="-1" data-dot-message>{error}</p>{/if}
              {#if row.expiresAt <= now}<p class="dot-line">This suggestion expired.</p>{/if}
              {#if mine && !writing}
                <!-- An unconfirmed decision is settled first, even after the suggestion expired. -->
                <div class="dot-actions">
                  <button type="button" class="kp-sm kp-sm-primary dot-retry" disabled={locked} onclick={submit}>Retry decision</button>
                </div>
              {:else if row.expiresAt > now}
                {#if approvalStale}<p class="dot-line">This revision can no longer be applied.</p>{/if}
                <PlanDecision {row} bind:selection disabled={locked || Boolean(attempt) || deadlineDirty} stale={approvalStale}
                  sending={mine ? attempt?.decision : undefined} onExpired={queue.updateClock} onConfirm={decision => decide(row, decision)} />
              {/if}
            </article>
          </li>
        {/each}
      </ul>
    {/if}
  {/if}

  {#if !signedOut}
    <DeadlineProposals {client} {workspaceId} proposals={queue.deadlines} disabled={locked || Boolean(attempt)}
      onDirtyChange={dirty => deadlineDirty = dirty} onExpired={queue.updateClock} onUnauthenticated={expire} />
  {/if}

  <a class="kp-nav dot-autonomy" href="#/settings" onclick={openAutonomy}>
    <span class="kp-nav-text">What Dot may do on its own{#if autonomySummary}<span class="kp-sub">{autonomySummary}</span>{/if}</span>
    <Icon name="right" />
  </a>
  <a class="kp-nav" href="#/activity">
    <span class="kp-nav-text">Activity{#if recent}<span class="kp-sub">{recent.actor} · {activityLabel(recent.action)} · {stamp.format(recent.createdAt)}</span>{/if}</span>
    <Icon name="right" />
  </a>
</section>

<style>
  /* The briefing sits on the accent tint instead of a card. */
  .dot-briefing { display: flex; flex-direction: column; gap: 6px; padding: 12px; border-radius: 10px; background: var(--planner-surface-active); }
  /* Two classes: the shell's own heading scale would otherwise size these. */
  .dot .dot-briefing-head { display: flex; align-items: center; gap: 8px; margin: 0; color: var(--planner-accent); font-size: 12px;
    line-height: 20px; font-weight: 600; letter-spacing: 0; }
  .dot-briefing-head :global(.k-icon) { stroke-width: 2; }
  .dot-briefing p { margin: 0; overflow-wrap: anywhere; }
  .dot-briefing-text { white-space: pre-line; }
  .dot-quiet { color: var(--planner-text-secondary); }

  .dot-card { gap: 10px; padding: 12px; overflow-wrap: anywhere; }
  .dot .dot-card-title { margin: 0; font-size: 14px; line-height: 20px; font-weight: 500; letter-spacing: 0; }
  .dot-card-sub { margin: 0; color: var(--planner-text-muted); font-size: 12px; }

  .dot-changes { display: flex; flex-direction: column; gap: 8px; margin: 0; padding: 0; list-style: none; }
  .dot-change { display: flex; align-items: flex-start; gap: 10px; font-size: 13px; line-height: 18px; }
  .dot-when { flex: 0 0 84px; color: var(--planner-text-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
  .dot-bar { flex: 0 0 3px; align-self: stretch; border-radius: 2px; background: var(--planner-accent); }
  .dot-end { display: block; }
  .dot-what { flex: 1; min-inline-size: 0; }
  .dot-why { display: block; color: var(--planner-text-muted); font-size: 12px; }
  .dot-change[data-kind='unplaced'] .dot-when { color: var(--planner-warning); }
  .dot-change[data-kind='unplaced'] .dot-bar { background: var(--planner-warning); }
  .dot-change[data-kind='carry'] .dot-bar { background: var(--planner-progress); }
  /* A date with two digits is a few pixels wider than the column; it keeps its one line and leans into the gap. */
  .dot-change[data-kind='carry'] .dot-when { white-space: nowrap; }

  .dot-new-briefing { display: flex; flex-direction: column; gap: 2px; font-size: 13px; line-height: 18px; }
  .dot .dot-new-briefing h4 { margin: 0; color: var(--planner-text-muted); font-size: 12px; line-height: 18px; font-weight: 600; letter-spacing: 0.02em; }
  .dot-new-briefing p { margin: 0; white-space: pre-line; }
  .dot-line { margin: 0; color: var(--planner-text-muted); font-size: 12px; line-height: 18px; }
  .dot-alert { margin: 0; color: var(--planner-error); font-size: 13px; line-height: 18px; }

  .dot-actions { display: flex; flex-wrap: wrap; gap: 12px 8px; }
  .dot-messages { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; }
  .dot-messages p { margin: 0; }
  /* Focus lands here only to keep a screen reader's place, so it draws no ring. */
  .dot-messages:focus, .dot-alert:focus { outline: none; }
  /* The artboard's buttons are 14px in from each side. */
  .dot :global(.kp-sm) { padding-inline: 14px; }

  /* The artboard's last row: 52px tall, 8px further down than the cards. */
  .dot-autonomy { min-block-size: 52px; margin-block-start: 8px; padding-block: 0; }

  /* On a computer: the shared desktop sizes, and room for a full date in the first column of a change. */
  @media (min-width: 50.01rem) {
    .dot-briefing { padding: 12px 14px; border-radius: 8px; }
    .dot-card { padding: 12px 14px; }
    .dot-changes { gap: 6px; }
    .dot-when { flex-basis: 96px; }
    .dot :global(.kp-sm) { padding-inline: 12px; }
    .dot-actions { gap: 8px; }
    .dot-autonomy { min-block-size: 44px; }
  }
</style>
