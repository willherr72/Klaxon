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

<section aria-labelledby="owned-workspaces-title">
  <h2 id="owned-workspaces-title">Your workspaces</h2>
  {#if browse && !disabled}
    <button onclick={() => browse = undefined}>Close workspace list</button>
    {#if error}
      <p role="alert">{error}</p>
      <button onclick={() => showPage([null])}>Retry</button>
    {:else if !result}
      <p role="status">Loading workspaces…</p>
    {:else}
      {#if owned.length}
        <ul>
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
      {#if browse.cursors.length > 1}
        <button onclick={() => browse && showPage(browse.cursors.slice(0, -1))}>Previous</button>
      {/if}
      {#if !result.isDone}
        <button onclick={() => browse && result && showPage([...browse.cursors, result.continueCursor])}>Next</button>
      {/if}
    {/if}
  {:else}
    <button {disabled} onclick={() => showPage([null])}>Browse workspaces</button>
  {/if}
</section>

<style>
  section { margin-block: 1rem 2rem; }
  dl { margin: 0; }
  dd { margin: 0 0 .5rem; overflow-wrap: anywhere; }
  button { min-height: 44px; }
  a { display: inline-block; padding-block: 0.5rem; overflow-wrap: anywhere; }
</style>
