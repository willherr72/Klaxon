<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onDestroy } from 'svelte';
  import Icon from '../ui/Icon.svelte';
  import './ks.css';
  import { unscheduledReasons, type PlanPreview } from '../calendar/calendar-contract';
  import ConfirmedPlanTasks from '../calendar/ConfirmedPlanTasks.svelte';
  import { errorCode, taskPlanReviewLimitMessage } from '../contracts';

  type NamedTask = { taskPublicId: string; taskTitle: string };
  type Placement = PlanPreview['placements'][number] & NamedTask;
  type Proposal = Omit<PlanPreview, 'placements' | 'unscheduled'> & {
    agentLabel: string;
    reason: string;
    placements: Placement[];
    unscheduled: (PlanPreview['unscheduled'][number] & NamedTask)[];
    focusTasks: NamedTask[];
    confirmedTasks?: NamedTask[];
    briefing?: string;
    previousBriefing?: string;
    carryForwards?: (NamedTask & { expectedRevision: number; fromDate: string; toDate: string })[];
  };
  type Decision = 'approve' | 'reject';
  type Revision = { publicId: string; expectedRevision: number };
  type Selection = Revision & { decision: Decision };
  type Write = Revision & { workspaceId: string; operationId: string };
  type Attempt = { decision: Decision; args: Write };

  const list = makeFunctionReference<'query', { workspaceId: string }, Proposal[]>('agentPlans:pending');
  const decisions = {
    approve: makeFunctionReference<'mutation', Write>('agentPlans:approve'),
    reject: makeFunctionReference<'mutation', Write>('agentPlans:reject'),
  };

  /**
   * `link`: where a phone reviews a plan. With it, each plan's Review goes there and nothing is decided here.
   * `inline`: no group label and every plan open, for the board's side panel.
   */
  let { client, workspaceId, disabled = false, link, inline = false, onUnauthenticated, onDirtyChange }: {
    client: ConvexClient;
    workspaceId: string;
    disabled?: boolean;
    link?: string;
    inline?: boolean;
    onUnauthenticated: () => void;
    onDirtyChange?: (dirty: boolean) => void;
  } = $props();
  const uid = $props.id();
  const dayFormat = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' });
  /** The plan whose review is open under its row. */
  let opened = $state<string>();

  let proposals = $state.raw<Proposal[]>();
  let unavailable = $state.raw<Revision[]>([]);
  let stale = $state.raw<Revision[]>([]);
  let selection = $state.raw<Selection>();
  let attempt = $state.raw<Attempt>();
  let writing = $state(false);
  let signedOut = $state(false);
  let loadError = $state(false);
  let refresh = $state(0);
  let now = $state(Date.now());
  let error = $state('');
  let notice = $state('');
  let alive = true;

  function matches(row: Proposal, revision: Revision) {
    return row.publicId === revision.publicId && row.revision === revision.expectedRevision;
  }

  const visible = $derived(proposals?.filter(row => !unavailable.some(revision => matches(row, revision))));
  const current = $derived(visible?.find(row => selection && matches(row, selection) && row.expiresAt > now));
  const nextExpiry = $derived(visible?.reduce((nearest, row) => row.expiresAt > now
    ? Math.min(nearest, row.expiresAt) : nearest, Infinity));

  onDestroy(() => { alive = false; });
  $effect(() => onDirtyChange?.(writing || Boolean(attempt)));
  $effect(() => {
    if (nextExpiry === undefined || !Number.isFinite(nextExpiry)) return;
    const timeout = setTimeout(() => { now = Date.now(); }, Math.max(0, nextExpiry - Date.now()));
    return () => clearTimeout(timeout);
  });
  $effect(() => {
    if (signedOut) return;
    const refreshId = refresh;
    let subscribed = true;
    proposals = undefined;
    loadError = false;
    const stop = client.onUpdate(list, { workspaceId }, rows => {
      if (!alive || !subscribed || signedOut || refresh !== refreshId) return;
      now = Date.now();
      proposals = rows;
      loadError = false;
      if (selection && !rows.some(row => selection && matches(row, selection) && row.expiresAt > now)) {
        selection = undefined;
        error = 'The proposal changed. Review the current proposal before deciding.';
      }
    }, reason => {
      if (!alive || !subscribed || signedOut || refresh !== refreshId) return;
      if (errorCode(reason) === 'UNAUTHENTICATED') expire();
      else {
        proposals = undefined;
        selection = undefined;
        loadError = true;
      }
    });
    return () => {
      subscribed = false;
      stop();
    };
  });

  function expire() {
    signedOut = true;
    proposals = selection = attempt = undefined;
    notice = error = '';
    onUnauthenticated();
  }

  function select(row: Proposal, decision: Decision) {
    if (disabled || attempt || row.expiresAt <= Date.now() ||
      (decision === 'approve' && stale.some(revision => matches(row, revision)))) return;
    selection = { decision, publicId: row.publicId, expectedRevision: row.revision };
    notice = error = '';
  }

  function confirm() {
    if (disabled || attempt || !selection || !current || current.expiresAt <= Date.now()) return;
    const { decision, publicId, expectedRevision } = selection;
    selection = undefined;
    attempt = { decision, args: { workspaceId, publicId, expectedRevision, operationId: crypto.randomUUID() } };
    void submit();
  }

  async function submit() {
    if (disabled || writing || !attempt || signedOut) return;
    const { decision, args } = attempt;
    writing = true;
    error = '';
    try {
      await client.mutation(decisions[decision], args);
      if (!alive || signedOut) return;
      unavailable = [...unavailable, { publicId: args.publicId, expectedRevision: args.expectedRevision }];
      attempt = undefined;
      notice = decision === 'approve' ? 'Proposal approved.' : 'Proposal rejected.';
    } catch (reason) {
      if (!alive || signedOut) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') expire();
      else if (decision === 'approve' && (code === 'PLAN_CONTEXT_CHANGED' || code === 'PLAN_EXPIRED')) {
        stale = [...stale, { publicId: args.publicId, expectedRevision: args.expectedRevision }];
        attempt = undefined;
        error = code === 'PLAN_EXPIRED'
          ? 'The proposal expired or a block in it has already started.'
          : 'The schedule changed after the agent generated this proposal.';
      } else if (code === 'PLAN_EXPIRED' || code === 'PLAN_UNAVAILABLE' || code === 'PLAN_NOT_PENDING' ||
        code === 'REVISION_CONFLICT' || code === 'AUTONOMY_REVIEW_DISABLED') {
        unavailable = [...unavailable, { publicId: args.publicId, expectedRevision: args.expectedRevision }];
        attempt = undefined;
        error = code === 'PLAN_EXPIRED' ? 'The proposal expired.' : 'The proposal changed or is no longer available.';
      } else if (code) {
        attempt = undefined;
        error = code === 'TASK_PLAN_REVIEW_LIMIT' ? taskPlanReviewLimitMessage : 'The workspace could not accept this decision.';
      } else {
        error = 'The decision could not be confirmed. Retry the same decision.';
      }
    } finally {
      if (alive) writing = false;
    }
  }

  function count(amount: number, word: string) {
    return `${amount} ${word}${amount === 1 ? '' : 's'}`;
  }

  /** "Dot’s plan for Monday, Dec 14". */
  function planTitle(row: Proposal) {
    const day = Date.parse(row.localDate + 'T00:00:00Z');
    return `${row.agentLabel}’s plan for ${Number.isNaN(day) ? row.localDate : dayFormat.format(day)}`;
  }

  /** "Moves 3 tasks and adds 2 time blocks". */
  function planSummary(row: Proposal) {
    const moves = row.placements.filter(placement => placement.action === 'move').length;
    const adds = row.placements.length - moves;
    const parts = [
      moves ? `moves ${count(moves, 'task')}` : '',
      adds ? `adds ${count(adds, 'time block')}` : '',
      row.carryForwards?.length ? `carries ${count(row.carryForwards.length, 'task')} forward` : '',
      row.briefing !== undefined ? 'updates the briefing' : '',
      row.unscheduled.length ? `leaves ${count(row.unscheduled.length, 'task')} unscheduled` : '',
    ].filter(Boolean);
    if (!parts.length) return 'No calendar changes';
    const text = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
    return text[0].toUpperCase() + text.slice(1);
  }

  function formatRange(startAt: number, endAt: number, timezone: string) {
    const formatter = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZoneName: 'short', timeZone: timezone });
    return `${formatter.format(startAt)}–${formatter.format(endAt)}`;
  }
</script>

{#snippet review(row: Proposal)}
  {@const approvalStale = stale.some(revision => matches(row, revision))}
  <article class="proposal" id={`${uid}-plan-${row.publicId}`}>
    <h3><time datetime={row.localDate}>{row.localDate}</time> · {row.timezone}</h3>
    {#if inline}<p>{row.agentLabel}</p>{/if}
    <p>{row.reason}</p>
    {#if row.briefing !== undefined}
      <h4>Daily briefing</h4>
      {#if row.previousBriefing}<p>Current briefing</p><blockquote>{row.previousBriefing}</blockquote>{/if}
      <p>Proposed briefing</p><blockquote>{row.briefing}</blockquote>
    {/if}
    {#if row.carryForwards?.length}
      <h4>Carry-forward changes</h4>
      <ol>
        {#each row.carryForwards as carry (carry.taskPublicId)}
          <li>{carry.taskTitle} · <time datetime={carry.fromDate}>{carry.fromDate}</time> → <time datetime={carry.toDate}>{carry.toDate}</time></li>
        {/each}
      </ol>
    {/if}
    <h4>Calendar changes</h4>
    {#if row.outlookMayBeStale}<p>Outlook availability may be out of date for this plan.</p>{/if}
    {#if row.placements.length}
      <ul>
        {#each row.placements as placement (placement.taskPublicId)}
          {@const destination = formatRange(placement.startAt, placement.endAt, row.timezone)}
          {#if placement.action === 'move' && placement.previousStartAt !== undefined && placement.previousEndAt !== undefined}
            <li>Move {placement.taskTitle} from {formatRange(placement.previousStartAt, placement.previousEndAt, row.timezone)} to {destination}</li>
          {:else}
            <li>{placement.action === 'move' ? 'Move' : 'Schedule'} {placement.taskTitle} at {destination}</li>
          {/if}
        {/each}
      </ul>
    {:else}
      <p>No calendar changes.</p>
    {/if}
    {#if row.unscheduled.length}
      <h4>Unscheduled work</h4>
      <ul>
        {#each row.unscheduled as item (item.taskPublicId)}
          <li>{item.taskTitle} · {unscheduledReasons[item.reason]}{item.remainingMinutes === undefined ? '' : ` · ${item.remainingMinutes} min remaining`}</li>
        {/each}
      </ul>
    {/if}
    {#if row.confirmedTasks?.length}
      <ConfirmedPlanTasks tasks={row.confirmedTasks} />
    {/if}
    {#if row.focusTasks.length}
      <p>Add {row.focusTasks.map(task => task.taskTitle).join(', ')} to day focus.</p>
    {/if}
    {#if row.expiresAt <= now}
      <p>Proposal expired.</p>
    {:else if current === row && selection}
      <div class="actions">
        <button type="button" class="ks-btn ks-btn-primary" disabled={disabled} onclick={confirm}>
          {selection.decision === 'approve' ? 'Confirm approval' : 'Confirm rejection'}
        </button>
        <button type="button" class="ks-btn" onclick={() => selection = undefined}>Cancel</button>
      </div>
    {:else}
      {#if approvalStale}<p>This revision can no longer be applied.</p>{/if}
      <div class="actions">
        <button type="button" class="ks-btn ks-btn-primary" disabled={disabled || Boolean(attempt) || approvalStale} onclick={() => select(row, 'approve')}>Approve</button>
        <button type="button" class="ks-btn" disabled={disabled || Boolean(attempt)} onclick={() => select(row, 'reject')}>Reject</button>
      </div>
    {/if}
  </article>
{/snippet}

<section class="ks plans" aria-labelledby={inline ? undefined : `${uid}-heading`} aria-label={inline ? 'Agent plan proposals' : undefined}>
  {#if !inline}<h2 class="ks-group" id={`${uid}-heading`}>Waiting for you</h2>{/if}
  {#if signedOut}
    <p class="ks-callout" data-tone="error" role="alert"><Icon name="alert" /><span>Sign in again to review proposals.</span></p>
  {:else}
    {#if notice}<p class="ks-note" role="status">{notice}</p>{/if}
    {#if error}<p class="ks-callout" data-tone="error" role="alert"><Icon name="alert" /><span>{error}</span></p>{/if}
    {#if writing}
      <p class="ks-note" role="status">Submitting decision…</p>
    {:else if attempt}
      <button type="button" class="ks-btn plans-start" disabled={disabled} onclick={submit}>Retry decision</button>
    {/if}
    {#if loadError}
      <p class="ks-callout" data-tone="error" role="alert"><Icon name="alert" /><span>Proposals could not be loaded.</span></p>
      <button type="button" class="ks-btn plans-start" disabled={disabled} onclick={() => refresh++}>Reload proposals</button>
    {:else if !visible}
      <p class="ks-note" role="status">Loading proposals…</p>
    {:else if !visible.length}
      {#if inline}
        <p class="ks-note">No pending proposals.</p>
      {:else}
        <div class="ks-list"><div class="ks-row"><span class="ks-txt plans-none">No pending proposals.</span></div></div>
      {/if}
    {:else if inline}
      {#each visible as row (row.publicId)}{@render review(row)}{/each}
    {:else}
      <div class="ks-list" role="list">
        {#each visible as row (row.publicId)}
          {@const open = !link && opened === row.publicId}
          <div class="plans-item" role="listitem">
            <div class="ks-row">
              <span class="ks-tile" data-kind="dot"><Icon name="spark" /></span>
              <span class="ks-txt"><span id={`${uid}-title-${row.publicId}`}>{planTitle(row)}</span>
                <span class="ks-sub" class:ks-warn={row.expiresAt <= now}>{row.expiresAt <= now ? 'Expired' : planSummary(row)}</span></span>
              {#if link}
                <a class="ks-btn ks-btn-primary" href={link} aria-describedby={`${uid}-title-${row.publicId}`}>Review</a>
              {:else}
                <button type="button" class={['ks-btn', !open && 'ks-btn-primary']} aria-expanded={open}
                  aria-controls={open ? `${uid}-plan-${row.publicId}` : undefined} aria-describedby={`${uid}-title-${row.publicId}`}
                  onclick={() => opened = open ? undefined : row.publicId}>{open ? 'Close' : 'Review'}</button>
              {/if}
            </div>
            {#if open}{@render review(row)}{/if}
          </div>
        {/each}
      </div>
    {/if}
  {/if}
</section>

<style>
  .plans { display: flex; flex-direction: column; gap: 8px; min-inline-size: 0; }
  .plans-item + .plans-item { border-block-start: 1px solid var(--ks-faint); }
  .plans-start { align-self: flex-start; }
  .plans-none { color: var(--planner-text-muted, #666979); font-size: 13px; }
  article {
    display: grid;
    gap: 8px;
    padding: 12px;
    border-block-start: 1px solid var(--ks-faint, var(--planner-border, #e0e2e9));
    color: var(--planner-text-secondary, #515567);
    font-size: 13px;
    line-height: 20px;
    overflow-wrap: anywhere;
  }
  .plans > article { padding-inline: 0; }

  article :is(h3, h4, p, ul, ol, blockquote) { margin: 0; }
  article h3 { color: var(--planner-text, #252631); font-size: 13px; font-weight: 600; }
  article h4 { margin-block-start: 4px; color: var(--planner-text-muted, #666979); font-size: 12px; font-weight: 600;
    letter-spacing: 0.02em; }
  article :is(ul, ol) { padding-inline-start: 1.2rem; }
  blockquote {
    padding: 8px 12px;
    border-inline-start: 3px solid var(--planner-accent, #0e6a73);
    border-radius: 4px;
    background: var(--planner-surface-sunken, #f7f8fa);
    color: var(--planner-text, #252631);
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
</style>
