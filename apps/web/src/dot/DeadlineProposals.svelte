<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onDestroy } from 'svelte';
  import { errorCode } from '../contracts';
  import { watchQuery } from '../watch-query';

  /**
   * Deadline changes Dot proposed on its own, for the owner to approve on the Dot page. Each change shows the task, its
   * deadline now and after, and why Dot suggests it. Only imported placeholders start selected; the owner chooses the
   * rest. Approving applies exactly the selected changes whose tasks have not changed since Dot looked.
   */
  type Deadline = { kind: 'date'; date: string } | { kind: 'instant'; at: number; timezone?: string };
  type Item = { taskPublicId: string; title: string | null; status: string | null; plannedDate: string | null;
    before: Deadline | null; after: Deadline | null; signals: string[]; recommended: boolean; stale: boolean };
  type Proposal = { publicId: string; revision: number; reason: string; createdAt: number; expiresAt: number; timezone: string;
    agentLabel: string; items: Item[] };
  type Decision = { workspaceId: string; publicId: string; expectedRevision: number; selected: string[]; operationId: string };
  type Result = { state: string; results: { taskPublicId: string; outcome: 'applied' | 'stale' | 'not_selected' }[] };

  const pending = makeFunctionReference<'query', { workspaceId: string }, Proposal[]>('deadlineProposals:pending');
  const decisions = {
    approve: makeFunctionReference<'mutation', Decision, Result>('deadlineProposals:approve'),
    reject: makeFunctionReference<'mutation', Decision, Result>('deadlineProposals:reject'),
  };

  let { client, workspaceId, disabled = false, onUnauthenticated }: {
    client: ConvexClient; workspaceId: string; disabled?: boolean; onUnauthenticated: () => void;
  } = $props();

  let proposals = $state.raw<Proposal[]>();
  let loadError = $state(false);
  /** Selections the owner changed, by proposal and task; untouched items keep their recommendation. */
  let chosen = $state<Record<string, Record<string, boolean>>>({});
  /** The decision that is out, or whose answer never arrived: retried as the same operation. */
  let attempt = $state.raw<{ kind: 'approve' | 'reject'; args: Decision }>();
  let writing = $state(false);
  let notice = $state('');
  let error = $state('');
  let alive = true;
  onDestroy(() => { alive = false; });

  $effect(() => watchQuery(client, pending, { workspaceId }, rows => { proposals = rows; loadError = false; }, reason => {
    if (errorCode(reason) === 'UNAUTHENTICATED') onUnauthenticated();
    else loadError = true;
  }));

  const selected = (row: Proposal, item: Item) => !item.stale && (chosen[row.publicId]?.[item.taskPublicId] ?? item.recommended);
  function toggle(row: Proposal, item: Item, value: boolean) {
    chosen[row.publicId] = { ...chosen[row.publicId], [item.taskPublicId]: value };
  }

  function show(deadline: Deadline | null, timezone: string) {
    if (!deadline) return 'No deadline';
    if (deadline.kind === 'date') {
      return new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' })
        .format(Date.parse(deadline.date + 'T00:00:00Z'));
    }
    return new Intl.DateTimeFormat(undefined, { timeZone: deadline.timezone ?? timezone, month: 'short', day: 'numeric',
      year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(deadline.at);
  }

  const signalText: Record<string, string> = {
    'source:legacy_import': 'Imported from Klaxon 1', 'source:klaxon': 'Set in Klaxon', 'source:integration': 'Set by an integration',
    equals_creation_time: 'same as when the task was created', no_deadline: 'No deadline yet',
  };
  const why = (item: Item) => item.signals.map(signal => signalText[signal]).filter(Boolean).join(', ');

  async function send() {
    if (!attempt || writing) return;
    writing = true; error = '';
    const { kind, args } = attempt;
    try {
      const result = await client.mutation(decisions[kind], args);
      if (!alive) return;
      attempt = undefined;
      const applied = result.results.filter(entry => entry.outcome === 'applied').length;
      const skipped = result.results.filter(entry => entry.outcome === 'stale').length;
      notice = kind === 'reject' ? 'Deadline suggestion rejected.'
        : `${applied} ${applied === 1 ? 'deadline' : 'deadlines'} changed.` +
          (skipped ? ` ${skipped} skipped because the task changed since Dot suggested it.` : '') + ' Undo any of them in Activity.';
    } catch (reason) {
      if (!alive) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') { onUnauthenticated(); return; }
      // A refused decision is final; an unconfirmed one stays to be retried as the same operation.
      if (code) attempt = undefined;
      error = code === 'PROPOSAL_EXPIRED' ? 'This suggestion expired. Ask Dot again if you still want it.'
        : code === 'PROPOSAL_DECIDED' ? 'This suggestion was already decided.'
        : code === 'REVISION_CONFLICT' ? 'This suggestion changed. Review it again.'
        : code === 'FORBIDDEN' ? 'Only the workspace owner can decide deadline changes.'
        : code ? 'The decision could not be made.' : 'The decision was not confirmed. Retry to check the same request.';
    } finally {
      if (alive) writing = false;
    }
  }

  function decide(row: Proposal, kind: 'approve' | 'reject') {
    if (attempt || disabled) return;
    notice = '';
    attempt = { kind, args: { workspaceId, publicId: row.publicId, expectedRevision: row.revision, operationId: crypto.randomUUID(),
      selected: kind === 'approve' ? row.items.filter(item => selected(row, item)).map(item => item.taskPublicId) : [] } };
    void send();
  }
</script>

{#if loadError}
  <p class="kp-error" role="alert">Deadline suggestions could not be loaded.</p>
{:else if proposals?.length || notice || error}
  <h2 class="kp-group" id="dot-deadlines-heading">Deadline changes</h2>
  {#if notice}<p class="kp-note" role="status">{notice}</p>{/if}
  {#if error}<p class="dot-alert" role="alert">{error}</p>{/if}
  {#if attempt && !writing && error}
    <button type="button" class="kp-sm kp-sm-primary" disabled={disabled} onclick={send}>Retry decision</button>
  {/if}
  <ul class="kp-list" aria-labelledby="dot-deadlines-heading">
    {#each proposals ?? [] as row (row.publicId)}
      {@const count = row.items.filter(item => selected(row, item)).length}
      {@const heading = `dot-deadlines-${row.publicId}`}
      <li>
        <article class="kp-card dot-card" aria-labelledby={heading}>
          <div>
            <h3 class="dot-card-title" id={heading}>{row.agentLabel} suggests {row.items.length === 1 ? 'a deadline change' : row.items.length + ' deadline changes'}</h3>
            <p class="dot-card-sub">{row.reason}</p>
          </div>
          <ul class="deadline-items">
            {#each row.items as item (item.taskPublicId)}
              <li>
                <label class="deadline-item" data-stale={item.stale || undefined}>
                  <input type="checkbox" checked={selected(row, item)} disabled={item.stale || disabled || Boolean(attempt)}
                    onchange={event => toggle(row, item, event.currentTarget.checked)} />
                  <span class="deadline-text">
                    <span class="deadline-title">{item.title ?? 'Task no longer available'}</span>
                    <span class="deadline-change">{show(item.before, row.timezone)} → <strong>{show(item.after, row.timezone)}</strong></span>
                    {#if why(item)}<span class="deadline-why">{why(item)}</span>{/if}
                    {#if item.plannedDate}<span class="deadline-why">Planned for {item.plannedDate}; that stays as it is.</span>{/if}
                    {#if item.stale}<span class="deadline-why">Changed since Dot suggested this, so it is skipped.</span>{/if}
                  </span>
                </label>
              </li>
            {/each}
          </ul>
          <p class="dot-line">Only deadlines change. Planned dates, calendar events and Linear stay as they are.</p>
          <div class="dot-actions">
            <button type="button" class="kp-sm kp-sm-primary" disabled={disabled || Boolean(attempt) || !count}
              onclick={() => decide(row, 'approve')}>{attempt?.args.publicId === row.publicId && attempt.kind === 'approve' ? 'Applying…' : `Apply ${count} selected`}</button>
            <button type="button" class="kp-sm" disabled={disabled || Boolean(attempt)}
              onclick={() => decide(row, 'reject')}>{attempt?.args.publicId === row.publicId && attempt.kind === 'reject' ? 'Rejecting…' : 'Reject'}</button>
          </div>
        </article>
      </li>
    {/each}
  </ul>
{/if}

<style>
  .deadline-items { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
  .deadline-item { display: flex; gap: 10px; align-items: flex-start; min-block-size: 44px; cursor: pointer; }
  .deadline-item input { flex: none; inline-size: 20px; block-size: 20px; margin: 2px 0 0; }
  .deadline-item[data-stale] { cursor: default; opacity: .7; }
  .deadline-text { display: grid; gap: 2px; min-inline-size: 0; }
  .deadline-title { color: var(--planner-text); font-size: 14px; line-height: 20px; overflow-wrap: anywhere; }
  .deadline-change { color: var(--planner-text-secondary, var(--planner-text)); font-size: 13px; line-height: 18px; }
  .deadline-why { color: var(--planner-text-muted); font-size: 12px; line-height: 16px; }
  .dot-line { margin: 0; color: var(--planner-text-muted); font-size: 12px; line-height: 18px; }
  .dot-alert { margin: 0; color: var(--planner-error); font-size: 13px; line-height: 18px; }
  .dot-actions { display: flex; flex-wrap: wrap; gap: 8px; }
  .dot-card { gap: 10px; padding: 12px 14px; overflow-wrap: anywhere; }
  .dot-card-title { margin: 0; font-size: 14px; line-height: 20px; font-weight: 500; letter-spacing: 0; }
  .dot-card-sub { margin: 0; color: var(--planner-text-muted); font-size: 12px; }
</style>
