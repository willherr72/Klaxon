<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onDestroy, tick } from 'svelte';
  import { errorCode } from '../contracts';

  type Target = { workspaceId: string; publicId: string };
  type Snapshot = { publicId: string; revision: number; enabled: boolean; canWrite: boolean; pending: number;
    problem?: { text: string; at: number } };
  const getSync = makeFunctionReference<'query', Target, Snapshot>('linearStatusSync:get');
  const setEnabled = makeFunctionReference<'mutation', Target & { operationId: string; expectedRevision: number; enabled: boolean }>(
    'linearStatusSync:setEnabled');
  const connectKey = makeFunctionReference<'action', Target & { expectedRevision: number; apiKey: string; statusSync: boolean }, null>(
    'linearApiKey:connect');
  const keyPattern = /^lin_api_[A-Za-z0-9]{20,128}$/u;

  let { client, workspaceId, publicId, disabled, onUnauthenticated }: Target & {
    client: ConvexClient; disabled: boolean; onUnauthenticated: () => void;
  } = $props();
  const uid = $props.id();
  let current = $state.raw<Snapshot>();
  let failed = $state(false), busy = $state(false), keyOpen = $state(false), apiKey = $state(''), error = $state('');
  let input = $state<HTMLInputElement>();
  let alive = true;
  onDestroy(() => { alive = false; apiKey = ''; });

  $effect(() => {
    let active = true;
    failed = false;
    const stop = client.onUpdate(getSync, { workspaceId, publicId }, value => { if (active) current = value; }, reason => {
      if (!active) return;
      failed = true;
      if (errorCode(reason) === 'UNAUTHENTICATED') onUnauthenticated();
    });
    return () => { active = false; stop(); };
  });

  function failure(reason: unknown) {
    const code = errorCode(reason);
    if (code === 'UNAUTHENTICATED') { onUnauthenticated(); return ''; }
    return code === 'LINEAR_API_KEY_REJECTED' ? 'Linear did not accept this key. Check that it is active and try again.'
      : code === 'LINEAR_API_KEY_ACCOUNT_MISMATCH' ? 'This key belongs to a different Linear account than the one connected here.'
      : code === 'LINEAR_API_KEY_INVALID' ? 'Paste a Linear personal API key. It starts with lin_api_.'
      : code === 'LINEAR_WRITE_REQUIRED' ? 'Paste a key with write access first.'
      : code === 'REVISION_CONFLICT' || code === 'INTEGRATION_REVISION_CONFLICT' ? 'The connection changed. Try again.'
      : 'Klaxon could not change status sync. Try again.';
  }

  async function toggle(enabled: boolean) {
    if (!current || busy || disabled) return;
    busy = true; error = '';
    try {
      await client.mutation(setEnabled, { workspaceId, publicId, operationId: crypto.randomUUID(),
        expectedRevision: current.revision, enabled });
    } catch (reason) {
      if (alive) error = failure(reason);
    } finally {
      if (alive) busy = false;
    }
  }

  async function openKey() {
    keyOpen = true; error = '';
    await tick();
    input?.focus();
  }

  async function submitKey(event: SubmitEvent) {
    event.preventDefault();
    if (!current || busy || disabled) return;
    const key = apiKey.trim();
    if (!keyPattern.test(key)) { error = 'Paste a Linear personal API key. It starts with lin_api_.'; return; }
    busy = true; error = '';
    try {
      await client.action(connectKey, { workspaceId, publicId, expectedRevision: current.revision, apiKey: key, statusSync: true });
      if (alive) { apiKey = ''; keyOpen = false; }
    } catch (reason) {
      if (alive) error = failure(reason);
    } finally {
      if (alive) busy = false;
    }
  }
</script>

<section class="status-sync" aria-labelledby={uid + '-title'}>
  <p id={uid + '-title'}><strong>Status sync</strong>{#if current} · {current.enabled ? 'On' : 'Off'}{/if}</p>
  {#if failed}
    <p role="alert">Status sync details unavailable.</p>
  {:else if current}
    <p class="k-settings-meta">Keeps imported tasks and their Linear issues in step, both ways: Ready ↔ Todo, In progress ↔ In Progress,
      Waiting ↔ Blocked, Done ↔ Done. Inbox and Archived tasks don't change Linear.</p>
    {#if current.problem}
      <p role="status">Last problem · {current.problem.text}</p>
    {/if}
    {#if current.enabled && current.pending}<p class="k-settings-meta">Sending {current.pending} {current.pending === 1 ? 'change' : 'changes'} to Linear…</p>{/if}
    {#if error}<p role="alert">{error}</p>{/if}
    {#if keyOpen}
      <form class="key" onsubmit={submitKey} oninput={() => error = ''}>
        <p id={uid + '-help'}>In Linear, open Settings → Security &amp; access → Personal API keys and create a key with read and write
          access. Klaxon replaces the stored key with it and only writes issue status. Afterward, choose automatic refresh
          intervals again in Sync details.</p>
        <label for={uid + '-key'}>API key</label>
        <input id={uid + '-key'} bind:this={input} bind:value={apiKey} type="password" autocomplete="off" spellcheck="false"
          aria-describedby={uid + '-help'} disabled={disabled || busy} />
        {#if busy}<p role="status">Checking the key with Linear…</p>{/if}
        <div class="controls">
          <button type="submit" disabled={disabled || busy}>Turn on status sync</button>
          <button type="button" disabled={busy} onclick={() => { keyOpen = false; apiKey = ''; error = ''; }}>Cancel</button>
        </div>
      </form>
    {:else}
      <div class="controls">
        {#if current.enabled}
          <button disabled={disabled || busy} onclick={() => toggle(false)}>Turn off status sync</button>
        {:else if current.canWrite}
          <button disabled={disabled || busy} onclick={() => toggle(true)}>Turn on status sync</button>
        {:else}
          <button disabled={disabled || busy} onclick={openKey}>Set up status sync</button>
        {/if}
      </div>
    {/if}
  {/if}
</section>

<style>
  .status-sync, .key { display: grid; gap: .5rem; min-width: 0; }
  p { margin: 0; }
  input { display: block; box-sizing: border-box; width: min(100%, 35rem); }
  button, input { min-height: var(--planner-target, 44px); }
  .controls { display: flex; gap: .5rem; flex-wrap: wrap; }
</style>
