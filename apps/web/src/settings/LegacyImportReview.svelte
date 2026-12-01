<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { errorCode, pageSize } from '../contracts';
  import type { Page } from '../projects/contracts';
  import { watchQuery } from '../watch-query';
  import { importOutcomes } from './import-outcomes';

  type Count = {
    sourceTable: string; extracted: number; imported: number; skipped: number; rejected: number; divergent: number;
  };
  type Summary = {
    publicId: string; archiveHash: string; state: keyof typeof importOutcomes; destinationTimezone?: string;
    counts: Count[]; errors: { code: string; message?: string }[];
  };
  type HeldState = 'quarantined' | 'divergent' | 'deleted';
  type Held = {
    publicId: string; sourceTable: string; legacyId: string; candidates: { issues?: { code: string }[] }[];
  };
  type Review = { client: ConvexClient; workspaceId: string };
  type HoldRequest = { state: HeldState; cursors: (string | null)[]; runId: string };
  const summaryQuery = makeFunctionReference<'query', { workspaceId: string }, Summary | null>('imports:reviewSummary');
  const holdsQuery = makeFunctionReference<'query', {
    workspaceId: string; state: HeldState; paginationOpts: { cursor: string | null; numItems: number };
  }, Page<Held>>('imports:listHolds');

  let { client, workspaceId, disabled, onUnauthenticated }: {
    client: ConvexClient; workspaceId: string; disabled: boolean; onUnauthenticated: () => void;
  } = $props();
  let review = $state.raw<Review>();
  let summary = $state.raw<Summary | null>();
  let selectedState = $state<HeldState>('quarantined');
  let holds = $state.raw<HoldRequest>();
  let result = $state.raw<Page<Held>>();
  let failed = $state(false);
  const visible = $derived(review && !disabled && review.client === client && review.workspaceId === workspaceId);

  function open() {
    if (!disabled) {
      failed = false;
      review = { client, workspaceId };
    }
  }

  function fail(reason: unknown) {
    failed = true;
    summary = undefined;
    holds = undefined;
    result = undefined;
    if (errorCode(reason) === 'UNAUTHENTICATED') onUnauthenticated();
  }

  $effect(() => {
    const request = review;
    summary = undefined;
    holds = undefined;
    selectedState = 'quarantined';
    if (!visible) {
      review = undefined;
      return;
    }
    if (!request || failed) return;
    let active = true;
    const current = () => active && visible && review === request && !failed;
    let stop: (() => void) | undefined;
    try {
      stop = watchQuery(client, summaryQuery, { workspaceId }, run => {
        if (current()) summary = run;
      }, reason => { if (current()) fail(reason); });
    } catch (reason) {
      if (current()) fail(reason);
    }
    return () => { active = false; stop?.(); };
  });

  function showPage(cursors: (string | null)[]) {
    if (visible && summary) holds = { state: selectedState, runId: summary.publicId, cursors };
  }

  const runId = $derived(summary?.publicId);
  $effect(() => {
    const request = holds;
    const session = review;
    result = undefined;
    if (!request) return;
    if (!visible || !session || runId !== request.runId || selectedState !== request.state) {
      holds = undefined;
      return;
    }
    let active = true;
    const current = () => active && visible && review === session && holds === request &&
      runId === request.runId && selectedState === request.state && !failed;
    let stop: (() => void) | undefined;
    try {
      stop = watchQuery(client, holdsQuery, {
        workspaceId, state: request.state,
        paginationOpts: { cursor: request.cursors.at(-1) ?? null, numItems: pageSize },
      }, page => { if (current()) result = page; }, reason => { if (current()) fail(reason); });
    } catch (reason) {
      if (current()) fail(reason);
    }
    return () => { active = false; stop?.(); };
  });
</script>

<section class="k-settings-section" aria-labelledby="legacy-import-review">
  <div class="k-settings-row">
    <div class="k-settings-row-text">
      <h2 class="k-settings-title" id="legacy-import-review">Legacy import review</h2>
      <p class="k-settings-desc">Counts, held records and issue codes from this rehearsal’s import run.</p>
    </div>
    <div class="k-settings-row-control">
      {#if !visible}
        <button {disabled} onclick={open}>Review import results</button>
      {:else}
        <button onclick={() => review = undefined}>Close import review</button>
      {/if}
    </div>
  </div>
  {#if visible}
  <div class="k-settings-body">
    {#if failed}
      <p role="alert">Import results could not be loaded.</p>
      <button onclick={open}>Retry import review</button>
    {:else if summary === undefined}
      <p role="status">Loading import results…</p>
    {:else if summary === null}
      <p>No import run has been recorded in this rehearsal.</p>
    {:else}
      <dl>
        <dt>Rehearsal outcome</dt><dd>{importOutcomes[summary.state]}</dd>
        <dt>Run ID</dt><dd>{summary.publicId}</dd>
        <dt>Archive hash</dt><dd>{summary.archiveHash}</dd>
        {#if summary.destinationTimezone}<dt>Destination time zone</dt><dd>{summary.destinationTimezone}</dd>{/if}
      </dl>
      {#if summary.counts.length}
        <div class="scroll">
          <table>
            <caption>Import counts by table</caption>
            <thead><tr>
              <th scope="col">Source table</th><th scope="col">Extracted</th><th scope="col">Imported</th>
              <th scope="col">Skipped</th><th scope="col">Rejected</th><th scope="col">Divergent</th>
            </tr></thead>
            <tbody>
              {#each summary.counts as count (count.sourceTable)}
                <tr><th scope="row">{count.sourceTable}</th><td>{count.extracted}</td><td>{count.imported}</td>
                  <td>{count.skipped}</td><td>{count.rejected}</td><td>{count.divergent}</td></tr>
              {/each}
            </tbody>
          </table>
        </div>
      {:else}
        <p>No table counts recorded.</p>
      {/if}
      <h3>Run issue codes</h3>
      {#if summary.errors.length}
        <ul>
          {#each summary.errors as issue, index (index)}
            <li><code>{issue.code}</code>{#if issue.message} · {issue.message}{/if}</li>
          {/each}
        </ul>
      {:else}
        <p>No run issues recorded.</p>
      {/if}
      <label>Held record state
        <select bind:value={selectedState}>
          <option value="quarantined">Quarantined</option>
          <option value="divergent">Divergent</option>
          <option value="deleted">Deleted</option>
        </select>
      </label>
      {#if !holds}
        <button onclick={() => showPage([null])}>Show held records</button>
      {:else if !result}
        <p role="status">Loading held records…</p>
      {:else}
        {#if result.page.length}
          {#if selectedState === 'divergent'}
            <p>Compare the versions in your local report.json. Find the legacy ID under <code>divergences</code>
              and check each candidate’s source labels.
              After you reconcile the record in v1, export fresh snapshots and create a new rehearsal.</p>
          {/if}
          <div class="scroll">
            <table>
              <caption>Held records</caption>
              <thead><tr><th scope="col">Source table</th><th scope="col">Legacy ID</th><th scope="col">Issue codes</th></tr></thead>
              <tbody>
                {#each result.page as record (record.publicId)}
                  {@const codes = [...new Set(record.candidates.flatMap(candidate => candidate.issues?.map(issue => issue.code) ?? []))]}
                  <tr><td>{record.sourceTable}</td><td>{record.legacyId}</td>
                    <td>{#if codes.length}
                      <ul>{#each codes as code (code)}<li><code>{code}</code></li>{/each}</ul>
                    {:else}None recorded{/if}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {:else}
          <p>No {selectedState} records on this page.</p>
        {/if}
        {#if holds.cursors.length > 1}
          <button onclick={() => holds && showPage(holds.cursors.slice(0, -1))}>Previous page</button>
        {/if}
        {#if !result.isDone}
          <button onclick={() => holds && result && showPage([...holds.cursors, result.continueCursor])}>Next page</button>
        {/if}
      {/if}
    {/if}
  </div>
  {/if}
</section>

<style>
  section { min-width: 0; overflow-wrap: anywhere; }
  .scroll { max-width: 100%; overflow-x: auto; }
  table { border-collapse: collapse; font-size: 12.5px; }
  caption { text-align: start; font-weight: 650; margin-block-end: 0.5rem; color: var(--planner-text, #252631); }
  th, td { padding: 0.35rem 0.6rem; text-align: start; vertical-align: top; border-bottom: 1px solid var(--planner-border, #e0e2e9); }
  th { color: var(--planner-text-muted, #666979); font-weight: 600; }
  td ul { list-style: none; margin: 0; padding: 0; }
  select, button { min-height: var(--planner-target, 44px); }
</style>
