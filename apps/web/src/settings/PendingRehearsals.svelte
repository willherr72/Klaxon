<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { errorCode, pageSize } from '../contracts';
  import type { Page } from '../projects/contracts';
  import type { PendingRehearsal } from './legacy-rehearsal-capacity';
  import { watchQuery } from '../watch-query';

  const list = makeFunctionReference<'query', { workspaceId: string; paginationOpts: { cursor: string | null; numItems: number } },
    Page<PendingRehearsal>>('imports:pendingRehearsals');
  const discard = makeFunctionReference<'mutation', { workspaceId: string; operationId: string; expectedBatch: number; expectedCleanupStep: number },
    { discarded: boolean; cleanupStep: number }>('imports:discardRehearsal');
  let { client, workspaceId, disabled, onResume, onUnauthenticated }: {
    client: ConvexClient; workspaceId: string; disabled: boolean;
    onResume: (row: PendingRehearsal) => void; onUnauthenticated: () => void;
  } = $props();
  type Request = { client: ConvexClient; workspaceId: string; cursors: (string | null)[] };
  let browse = $state.raw<Request>();
  let result = $state.raw<Page<PendingRehearsal>>();
  let error = $state(false);
  let review = $state.raw<PendingRehearsal>();
  let writing = $state.raw<PendingRehearsal>();
  let problem = $state('');
  let finished = $state<string[]>([]);
  let keepButton = $state<HTMLButtonElement>();
  let closeButton = $state<HTMLButtonElement>();
  let retryButton = $state<HTMLButtonElement>();
  let opener: HTMLButtonElement;
  let alive = true;
  onDestroy(() => { alive = false; });

  const rows = $derived(result?.page.filter(row => !finished.includes(row.operationId)) ?? []);
  const reviewedRow = $derived(review && rows.find(row => row.operationId === review?.operationId
    && row.completedBatches === review.completedBatches && row.manifestHash === review.manifestHash
    && row.workspacePublicId === review.workspacePublicId && row.cleanupStep === undefined));

  async function ask(row: PendingRehearsal, button: HTMLButtonElement) {
    if (writing || review || disabled) return;
    opener = button;
    review = row;
    await tick();
    keepButton?.focus();
  }

  async function keep() {
    review = undefined;
    await tick();
    (opener?.isConnected ? opener : closeButton)?.focus();
  }

  async function remove(row: PendingRehearsal) {
    const request = browse;
    if (!request || disabled || writing || problem || (!reviewedRow && row.cleanupStep === undefined)) return;
    review = undefined;
    writing = row;
    const current = () => alive && writing === row && browse === request && !disabled
      && request.client === client && request.workspaceId === workspaceId;
    let step = row.cleanupStep ?? 0;
    try {
      while (current()) {
        const outcome = await request.client.mutation(discard, { workspaceId: request.workspaceId,
          operationId: row.operationId, expectedBatch: row.completedBatches, expectedCleanupStep: step });
        if (!current()) return;
        if (outcome.discarded) {
          finished.push(row.operationId);
          writing = undefined;
          await tick();
          closeButton?.focus();
          return;
        }
        if (!Number.isSafeInteger(outcome.cleanupStep) || outcome.cleanupStep <= step) throw new Error('Invalid cleanup checkpoint');
        step = outcome.cleanupStep;
      }
    } catch (reason) {
      if (!current()) return;
      writing = undefined;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') { onUnauthenticated(); return; }
      problem = code === 'LEGACY_IMPORT_CHECKPOINT'
        ? 'The rehearsal changed. Refresh the list to review its current checkpoint.'
        : 'Could not confirm the discard. Refresh the list to check the saved progress.';
      await tick();
      retryButton?.focus();
    }
  }

  function show(cursors: (string | null)[]) {
    if (!disabled) browse = { client, workspaceId, cursors };
  }

  $effect(() => {
    const request = browse;
    review = writing = undefined;
    finished = [];
    problem = '';
    result = undefined;
    error = false;
    if (!request) return;
    if (disabled || request.client !== client || request.workspaceId !== workspaceId) {
      browse = undefined;
      return;
    }
    let active = true;
    const current = () => active && browse === request && !disabled && client === request.client && workspaceId === request.workspaceId;
    function fail(reason: unknown) {
      if (!current()) return;
      review = writing = undefined;
      result = undefined;
      error = true;
      if (errorCode(reason) === 'UNAUTHENTICATED') onUnauthenticated();
    }
    let stop: (() => void) | undefined;
    try {
      stop = watchQuery(client, list, {workspaceId, paginationOpts: { numItems: pageSize, cursor: request.cursors.at(-1) ?? null }},
        page => { if (current()) { result = page; error = false; } }, fail);
    } catch (reason) {
      fail(reason);
    }
    return () => { active = false; stop?.(); };
  });
</script>

{#if browse && !disabled}
  <section class="pending" aria-label="Unfinished rehearsals">
    <button bind:this={closeButton} onclick={() => browse = undefined}>Close unfinished rehearsals</button>
    {#if error}
      <p role="alert">Could not load unfinished rehearsals.</p>
      <button onclick={() => show([null])}>Retry lookup</button>
    {:else if !result}
      <p role="status">Loading unfinished rehearsals…</p>
    {:else}
      {#if finished.length}<p role="status">Rehearsal discarded.</p>{/if}
      {#if problem}
        <p role="alert">{problem}</p>
        <button bind:this={retryButton} onclick={() => browse && show(browse.cursors)}>Refresh unfinished rehearsals</button>
      {/if}
      {#if rows.length}
        <ul>
          {#each rows as row (row.operationId)}
            <li>
              <dl>
                <dt>Source manifest SHA-256</dt><dd>{row.manifestHash}</dd>
                <dt>Reminder timezone</dt><dd>{row.timezone}</dd>
                <dt>Rehearsal workspace ID</dt><dd>{row.workspacePublicId}</dd>
              </dl>
              <p>Saved {row.completedBatches} of {row.totalBatches} batches.</p>
              {#if row.cleanupStep !== undefined}
                <button disabled={!!(writing || review || problem)} onclick={() => remove(row)}>Continue discard</button>
              {:else}
                <button disabled={!!(writing || review || problem)} onclick={() => onResume(row)}>Resume rehearsal</button>
                <button disabled={!!(writing || review || problem)} onclick={event => ask(row, event.currentTarget)}>Discard rehearsal</button>
              {/if}
            </li>
          {/each}
        </ul>
      {:else}
        <p>No unfinished rehearsals on this page.</p>
      {/if}
      {#if review}
        <fieldset>
          <legend>Discard unfinished rehearsal</legend>
          <p>This permanently deletes the unfinished copy in rehearsal workspace <strong>{review.workspacePublicId}</strong> and its staged import data.</p>
          <p>Source manifest SHA-256: <code>{review.manifestHash}</code></p>
          {#if !reviewedRow}<p role="status">The checkpoint changed. Close this review to see the current rehearsal.</p>{/if}
          <button bind:this={keepButton} onclick={keep}>Keep rehearsal</button>
          <button disabled={!reviewedRow} onclick={() => reviewedRow && remove(reviewedRow)}>Confirm discard</button>
        </fieldset>
      {/if}
      {#if writing}<p role="status">Discarding rehearsal…</p>{/if}
      {#if browse.cursors.length > 1}<button disabled={!!(writing || review)} onclick={() => browse && show(browse.cursors.slice(0, -1))}>Previous</button>{/if}
      {#if !result.isDone}<button disabled={!!(writing || review)} onclick={() => browse && result && show([...browse.cursors, result.continueCursor])}>Next</button>{/if}
    {/if}
  </section>
{:else}
  <button {disabled} onclick={() => show([null])}>Find unfinished rehearsals</button>
{/if}

<style>
  .pending { display: grid; gap: 10px; min-inline-size: 0; }
  .pending > button { justify-self: start; }
  ul { display: grid; margin: 0; padding: 0; list-style: none; border-block-start: 1px solid var(--planner-border, #e0e2e9); }
  li { display: grid; gap: 6px; padding-block: 10px; border-block-end: 1px solid var(--planner-border, #e0e2e9); }
  li button { justify-self: start; }
  button { min-height: var(--planner-target, 44px); }
  dd { margin: .125rem 0 .625rem; overflow-wrap: anywhere; }
  fieldset { min-width: 0; overflow-wrap: anywhere; }
</style>
