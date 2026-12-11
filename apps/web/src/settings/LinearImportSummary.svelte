<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { errorCode } from '../contracts';

  /** What a Linear connection imports, in three lines. The editor behind Edit is LinearFilters. */
  type Snapshot = { consentedTeamIds: string[]; selectedTeamIds: string[] | null; excludedIssueIds: string[]; globalFiltersApplied: boolean;
    inactiveIssueAction?: 'keep' | 'waiting'; teamNames?: Record<string, string> };
  const getFilters = makeFunctionReference<'query', { workspaceId: string; publicId: string }, Snapshot>('connectionFilters:get');
  let { client, workspaceId, publicId, onUnauthenticated }: {
    client: ConvexClient; workspaceId: string; publicId: string; onUnauthenticated: () => void;
  } = $props();
  let current = $state.raw<Snapshot>();
  let failed = $state(false), reload = $state(0);

  $effect(() => {
    void reload;
    let active = true;
    current = undefined; failed = false;
    const stop = client.onUpdate(getFilters, { workspaceId, publicId }, value => { if (active) current = value; }, reason => {
      if (!active) return;
      failed = true;
      if (errorCode(reason) === 'UNAUTHENTICATED') onUnauthenticated();
    });
    return () => { active = false; stop(); };
  });

  function few(values: string[]) {
    return values.length > 3 ? `${values.slice(0, 3).join(', ')} and ${values.length - 3} more` : values.join(', ');
  }
  function teamLine(value: Snapshot) {
    const total = value.consentedTeamIds.length;
    if (value.selectedTeamIds === null) return total === 1 ? 'Your 1 team' : `All ${total} teams`;
    if (!value.selectedTeamIds.length) return 'No teams, so nothing new is imported';
    return few(value.selectedTeamIds.map(id => value.teamNames?.[id] ?? id));
  }
</script>

{#if failed}
  <p class="ks-note" role="alert">What gets imported is unavailable.</p>
  <button class="ks-btn" onclick={() => reload++}>Reload filters</button>
{:else if !current}
  <p class="ks-note" role="status">Loading what gets imported…</p>
{:else}
  <dl class="ks-list import-summary">
    <div class="ks-row"><div class="ks-txt"><dt>Teams</dt><dd class="ks-sub">{teamLine(current)}</dd></div></div>
    <div class="ks-row"><div class="ks-txt"><dt>Issues to skip</dt>
      <dd class="ks-sub">{current.excludedIssueIds.length ? few(current.excludedIssueIds) : 'None'}</dd></div></div>
    <div class="ks-row"><div class="ks-txt"><dt>When an issue closes or is unassigned</dt>
      <dd class="ks-sub">{current.inactiveIssueAction === 'waiting' ? 'Move the task to Waiting' : 'Keep the task’s status'}</dd></div></div>
  </dl>
  {#if current.globalFiltersApplied}<p class="ks-note">Workspace import filters also apply.</p>{/if}
{/if}

<style>
  .import-summary { margin: 0; }
  dt, dd { margin: 0; }
</style>
