<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { errorCode, pageSize } from '../contracts';
  import type { Page } from '../projects/contracts';
  import { importOutcomes } from './import-outcomes';

  type Membership = {
    _id: string; publicId: string; name: string; role: 'owner' | 'planner' | 'reader';
    isStartup?: boolean;
    rehearsal?: { manifestHash: string; timezone?: string; createdAt: number; state?: keyof typeof importOutcomes };
  };
  type Browse = { client: ConvexClient; workspaceId: string; cursors: (string | null)[] };
  const list = makeFunctionReference<'query', { paginationOpts: { numItems: number; cursor: string | null }; includeRehearsals: boolean },
    Page<Membership>>('workspaces:list');
  let { client, workspaceId, disabled, onUnauthenticated, onWorkspaceLink }: {
    client: ConvexClient;
    workspaceId: string;
    disabled: boolean;
    onUnauthenticated: () => void;
    onWorkspaceLink?: (event: MouseEvent) => void;
  } = $props();

  let browse = $state.raw<Browse>();
  let result = $state.raw<Page<Membership>>();
  let error = $state('');
  const owned = $derived(result?.page.filter(row => row.role === 'owner' && row._id !== workspaceId) ?? []);

  function showPage(cursors: (string | null)[]) {
    if (!disabled) browse = { client, workspaceId, cursors };
  }

  $effect(() => {
    const request = browse;
    result = undefined;
    error = '';
    if (!request) return;
    if (disabled || request.client !== client || request.workspaceId !== workspaceId) {
      browse = undefined;
      return;
    }
    let active = true;
    const current = () => active && request === browse && !disabled &&
      client === request.client && workspaceId === request.workspaceId;
    function failed(reason: unknown) {
      if (!current()) return;
      result = undefined;
      error = 'Could not load your workspaces.';
      if (errorCode(reason) === 'UNAUTHENTICATED') onUnauthenticated();
    }
    let stop: (() => void) | undefined;
    try {
      stop = client.onUpdate(list, { includeRehearsals: true, paginationOpts: { cursor: request.cursors.at(-1) ?? null, numItems: pageSize } },
        page => {
          if (!current()) return;
          result = page;
          error = '';
        }, failed);
    } catch (reason) {
      failed(reason);
    }
    return () => { active = false; stop?.(); };
  });
</script>

<section class="k-settings-section" aria-labelledby="owned-workspaces-title">
  <div class="k-settings-row">
    <div class="k-settings-row-text">
      <h2 class="k-settings-title" id="owned-workspaces-title">Your workspaces</h2>
      <p class="k-settings-desc">Open another workspace you own, including restored copies and rehearsals.</p>
    </div>
    <div class="k-settings-row-control">
      {#if browse && !disabled}
        <button onclick={() => browse = undefined}>Close workspace list</button>
      {:else}
        <button {disabled} onclick={() => showPage([null])}>Browse workspaces</button>
      {/if}
    </div>
  </div>
  {#if browse && !disabled}
    <div class="k-settings-body">
      {#if error}
        <p role="alert">{error}</p>
        <div class="k-settings-actions"><button onclick={() => showPage([null])}>Retry</button></div>
      {:else if !result}
        <p role="status">Loading workspaces…</p>
      {:else}
        {#if owned.length}
          <ul class="workspaces">
            {#each owned as row (row._id)}
              <li>
                <a href={'?workspace=' + encodeURIComponent(row.publicId) + '#/inbox'} onclick={onWorkspaceLink}>{row.name} <small>{row.publicId}</small></a>
                {#if row.isStartup}<p>Opens at startup</p>{/if}
                {#if row.rehearsal}
                  <dl>
                    {#if row.rehearsal.state}<dt>Import outcome</dt><dd>{importOutcomes[row.rehearsal.state]}</dd>{/if}
                    <dt>Created</dt><dd>{new Date(row.rehearsal.createdAt).toISOString()}</dd>
                    {#if row.rehearsal.timezone}<dt>Reminder timezone</dt><dd>{row.rehearsal.timezone}</dd>{/if}
                    <dt>Source manifest SHA-256</dt><dd>{row.rehearsal.manifestHash}</dd>
                  </dl>
                  <a href={'?workspace=' + encodeURIComponent(row.publicId) + '#/settings'} onclick={onWorkspaceLink}>Review import results</a>
                {/if}
              </li>
            {/each}
          </ul>
        {:else}
          <p>No other owned workspaces on this page.</p>
        {/if}
        {#if browse.cursors.length > 1 || !result.isDone}
          <div class="k-settings-actions">
            {#if browse.cursors.length > 1}
              <button onclick={() => browse && showPage(browse.cursors.slice(0, -1))}>Previous</button>
            {/if}
            {#if !result.isDone}
              <button onclick={() => browse && result && showPage([...browse.cursors, result.continueCursor])}>Next</button>
            {/if}
          </div>
        {/if}
      {/if}
    </div>
  {/if}
</section>

<style>
  .workspaces { display: grid; margin: 0; padding: 0; list-style: none; border-block-start: 1px solid var(--planner-border, #e0e2e9); }
  .workspaces li { display: grid; gap: 4px; padding-block: 8px; border-block-end: 1px solid var(--planner-border, #e0e2e9); }
  .workspaces small { color: var(--planner-text-muted, #666979); font-size: 11px; }
  dd { overflow-wrap: anywhere; }
  a { display: inline-block; justify-self: start; padding-block: 0.4rem; overflow-wrap: anywhere; font-weight: 550; }
</style>
