<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { conflictRevision, errorCode } from '../contracts';
  import { recoverDraft } from '../draft-recovery';

  type Preference = { revision: number; isStartup: boolean; isPersonal: boolean };
  type Change = { workspaceId: string; expectedRevision: number; operationId: string };
  const get = makeFunctionReference<'query', { workspaceId: string }, Preference>('workspaces:getStartupPreference');
  const set = makeFunctionReference<'mutation', Change, Preference>('workspaces:setStartupPreference');
  let { client, workspaceId, disabled, onDirtyChange, onUnauthenticated }: {
    client: ConvexClient; workspaceId: string; disabled: boolean;
    onDirtyChange: (dirty: boolean) => void; onUnauthenticated: () => void;
  } = $props();

  let attempt = $state.raw<Change>();
  const restored = recoverDraft('startup-workspace', () => attempt);
  const recoveredChange = restored?.workspaceId === untrack(() => workspaceId) ? restored : undefined;
  attempt = recoveredChange;
  let open = $state(Boolean(recoveredChange));
  let preference = $state.raw<Preference>();
  let minimumRevision = $state(0);
  let readingFailed = $state(false);
  let refresh = $state(0);
  let busy = $state(false);
  let message = $state('');
  let alive = true;
  const current = $derived(preference && preference.revision >= minimumRevision ? preference : undefined);
  $effect(() => onDirtyChange(Boolean(attempt)));
  onDestroy(() => { alive = false; });

  $effect(() => {
    void refresh;
    preference = undefined;
    readingFailed = false;
    if (!open || disabled) return;
    let active = true;
    const stop = client.onUpdate(get, { workspaceId }, value => {
      if (!active || disabled) return;
      preference = value;
      readingFailed = false;
    }, reason => {
      if (!active || disabled) return;
      preference = undefined;
      readingFailed = true;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') onUnauthenticated();
      if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') {
        attempt = undefined;
        busy = false;
        message = '';
      }
    });
    return () => { active = false; stop(); };
  });

  async function save() {
    if (!open || disabled || busy || !current || (!attempt && current.isStartup)) return;
    attempt ??= { workspaceId, expectedRevision: current.revision, operationId: crypto.randomUUID() };
    const submitted = attempt;
    busy = true;
    message = '';
    try {
      const result = await client.mutation(set, submitted);
      if (!alive || submitted !== attempt) return;
      minimumRevision = Math.max(minimumRevision, result.revision);
      attempt = undefined;
    } catch (reason) {
      if (!alive || submitted !== attempt) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') {
        onUnauthenticated();
      } else if (code === 'REVISION_CONFLICT') {
        minimumRevision = conflictRevision(reason) ?? submitted.expectedRevision + 1;
        message = 'Your startup workspace changed. Review the current setting before trying again.';
        attempt = undefined;
      } else if (code) {
        message = 'Could not change the startup workspace.';
        attempt = undefined;
      } else {
        message = 'The change could not be confirmed. Retry to check the same request.';
      }
    }
    busy = false;
  }
</script>

<section class="k-settings-section" aria-labelledby="startup-workspace-heading">
  <div class="k-settings-row">
    <div class="k-settings-row-text">
      <h2 class="k-settings-title" id="startup-workspace-heading">Startup workspace</h2>
      <p class="k-settings-desc">Choose which workspace Klaxon opens when it starts.</p>
    </div>
    {#if !open}
      <div class="k-settings-row-control">
        <button {disabled} onclick={() => open = true}>Manage startup workspace</button>
      </div>
    {/if}
  </div>
  {#if open}
    <div class="k-settings-body">
      {#if readingFailed}
        <p role="alert">Could not load your startup setting.</p>
        <div class="k-settings-actions"><button {disabled} onclick={() => refresh++}>Retry loading startup setting</button></div>
      {:else if current}
        <p role="status">{current.isStartup ? 'This workspace opens at startup.' : 'Another workspace opens at startup.'}</p>
      {:else if !disabled}
        <p role="status">Loading your startup setting…</p>
      {/if}
      <div class="k-settings-actions">
        {#if attempt}
          <button disabled={disabled || busy || !current} onclick={save}>
            {busy ? 'Saving startup change…' : 'Retry startup change'}
          </button>
          {#if !busy}
            <button onclick={() => { attempt = undefined; message = ''; }}>Discard startup retry</button>
          {/if}
        {:else}
          {#if current && !current.isStartup}
            <button class="k-primary" {disabled} onclick={save}>{current.isPersonal ? 'Use Personal at startup' : 'Use this workspace at startup'}</button>
          {/if}
          <button onclick={() => { open = false; message = ''; }}>Close startup settings</button>
        {/if}
      </div>
      {#if message}<p role="alert">{message}</p>{/if}
    </div>
  {/if}
</section>
