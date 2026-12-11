<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onDestroy, onMount } from 'svelte';
  import { errorCode } from '../contracts';
  import { recoverDraft } from '../draft-recovery';

  type Target = { workspaceId: string; publicId: string };
  type InactiveIssueAction = 'keep'|'waiting';
  type Snapshot = { publicId: string; revision: number; consentedTeamIds: string[]; selectedTeamIds: string[]|null;
    excludedIssueIds: string[]; globalFiltersApplied: boolean; inactiveIssueAction?: InactiveIssueAction;
    teamNames?: Record<string, string> };
  type Write = Target & { expectedRevision: number; operationId: string; selectedTeamIds: string[]|null;
    excludedIssueIds: string[]; inactiveIssueAction?: InactiveIssueAction };
  type Draft = { revision: number; all: boolean; teams: string[]; excluded: string; inactiveIssueAction: InactiveIssueAction };
  const getFilters = makeFunctionReference<'query', Target, Snapshot>('connectionFilters:get');
  const updateFilters = makeFunctionReference<'mutation', Write>('connectionFilters:update');
  let { client, workspaceId, publicId, disabled, onUnauthenticated, onClose, onDirtyChange }: Target & {
    client: ConvexClient; disabled: boolean; onUnauthenticated: () => void; onClose: (saved: boolean) => void;
    onDirtyChange: (dirty: boolean) => void;
  } = $props();
  let current = $state.raw<Snapshot>();
  let draft = $state<Draft>();
  let attempt = $state.raw<Write>();
  let edited = $state(false), busy = $state(false), discard = $state(false), failed = $state(false), reload = $state(0);
  let error = $state('');
  let heading: HTMLHeadingElement;
  let alive = true;
  const locked = $derived(disabled || busy || !!attempt);
  const stale = $derived(!!draft && !!current && draft.revision !== current.revision);
  const recovered = recoverDraft<{ draft: Draft; attempt?: Write }>('linear-filters', () =>
    draft && (edited || attempt) ? { draft: $state.snapshot(draft), attempt } : undefined);
  if (recovered) {
    draft = recovered.draft; edited = true; attempt = recovered.attempt;
    if (recovered.attempt) error = 'The last filter change is unconfirmed.';
  }
  function load(value: Snapshot) {
    draft = { revision: value.revision, all: value.selectedTeamIds === null,
      teams: [...(value.selectedTeamIds ?? value.consentedTeamIds)], excluded: value.excludedIssueIds.join('\n'),
      inactiveIssueAction: value.inactiveIssueAction ?? 'keep' };
    edited = discard = false;
    error = '';
  }
  onMount(() => heading.focus());
  onDestroy(() => { alive = false; });
  $effect(() => onDirtyChange(edited || !!attempt));
  $effect(() => {
    void reload;
    let active = true;
    failed = false;
    const stop = client.onUpdate(getFilters, { workspaceId, publicId }, value => {
      if (!active) return;
      current = value;
      if (!edited && !attempt) load(value);
    }, reason => {
      if (!active) return;
      current = undefined; failed = true;
      if (errorCode(reason) === 'UNAUTHENTICATED') onUnauthenticated();
    });
    return () => { active = false; stop(); };
  });

  function save() {
    if (!draft || !current || stale || locked) return;
    const excludedIssueIds = draft.excluded.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (excludedIssueIds.length > 128 || excludedIssueIds.some(id => !/^[A-Za-z0-9._:@/+~=-]{1,512}$/u.test(id))) {
      error = 'Enter up to 128 valid issue IDs, one per line.';
      return;
    }
    if (new Set(excludedIssueIds).size !== excludedIssueIds.length) { error = 'Enter each excluded issue ID only once.'; return; }
    attempt = { workspaceId, publicId, expectedRevision: draft.revision, operationId: crypto.randomUUID(),
      selectedTeamIds: draft.all ? null : [...draft.teams], excludedIssueIds,
      ...(draft.inactiveIssueAction !== (current.inactiveIssueAction ?? 'keep') && { inactiveIssueAction: draft.inactiveIssueAction }) };
    void submit();
  }
  async function submit() {
    if (!attempt || disabled || busy) return;
    busy = true; error = '';
    try {
      await client.mutation(updateFilters, attempt);
      if (!alive) return;
      attempt = undefined; edited = false;
      onClose(true);
    } catch (reason) {
      if (!alive) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') { onUnauthenticated(); return; }
      if (code) {
        attempt = undefined;
        error = 'Filter change rejected. Review the current selection before saving.';
      } else error = 'The last filter change is unconfirmed.';
    } finally {
      if (alive) busy = false;
    }
  }
</script>

<section aria-labelledby="linear-filters-heading">
  <h3 bind:this={heading} tabindex="-1" id="linear-filters-heading">Linear import filters</h3>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if failed}<p role="alert">Import filters unavailable.</p><button onclick={() => reload++}>Reload filters</button>
  {:else if !current}<p role="status">Loading import filters…</p>
  {:else if draft}
    {#if current.globalFiltersApplied}<p>Workspace import filters also apply.</p>{/if}
    <fieldset disabled={locked || stale}>
      <legend>Import assigned active issues from</legend>
      <label><input type="checkbox" bind:checked={draft.all} onchange={() => edited = true} /> All consented teams</label>
      {#if !draft.all}
        {#each current.consentedTeamIds as team (team)}
          <label><input type="checkbox" value={team} bind:group={draft.teams} onchange={() => edited = true} /> {current.teamNames?.[team] ?? team}</label>
        {/each}
        {#if !draft.teams.length}<p>No teams selected. Future imports will skip all teams.</p>{/if}
      {/if}
      <label>Excluded issue IDs<textarea rows="4" bind:value={draft.excluded} oninput={() => edited = true}></textarea></label>
      <small>One stable issue ID per line, up to 128.</small>
    </fieldset>
    <label>When an assigned issue closes or becomes unassigned
      <select bind:value={draft.inactiveIssueAction} onchange={() => edited = true} disabled={locked || stale}
        aria-describedby="linear-inactive-help">
        <option value="keep">Keep current task status (default)</option>
        <option value="waiting">Move task to Waiting for review</option>
      </select>
    </label>
    <small id="linear-inactive-help">Only unedited imported Inbox tasks can move to Waiting. Manually linked tasks keep their status.</small>
    {#if stale && !attempt}
      <p role="alert">The connection changed while editing.</p>
      <button onclick={() => { if (current) load(current); }}>Discard edits and load current filters</button>
    {:else if !attempt}
      {#if edited}<p id="linear-refresh-after-save">Saving turns off any automatic refresh for this connection. Choose each team’s interval again afterward.</p>{/if}
      <button disabled={locked || !edited} aria-describedby={edited ? 'linear-refresh-after-save' : undefined} onclick={save}>Save filters</button>
    {/if}
  {/if}
  {#if attempt && !busy}<button {disabled} onclick={submit}>Retry filter change</button>{/if}
  {#if discard}
    <p>Discard your edits and close the filter editor?</p>
    <button onclick={() => onClose(false)}>Discard edits</button><button onclick={() => discard = false}>Keep editing</button>
  {:else}
    <button disabled={busy || !!attempt} onclick={() => { if (edited) discard = true; else onClose(false); }}>Close filters</button>
  {/if}
</section>

<style>
  section, fieldset { display: grid; gap: .65rem; }
  h3, p { margin: 0; }
  label { overflow-wrap: anywhere; }
  textarea { display: block; width: min(100%, 35rem); box-sizing: border-box; }
  select { display: block; max-width: 100%; min-height: var(--planner-target, 44px); }
  button { width: fit-content; max-width: 100%; min-height: var(--planner-target, 44px); }
</style>
