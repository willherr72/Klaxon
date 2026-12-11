<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onDestroy, tick } from 'svelte';
  import { errorCode } from '../contracts';
  import Icon from '../ui/Icon.svelte';

  type Target = { workspaceId: string; publicId: string };
  type Snapshot = { publicId: string; revision: number; enabled: boolean; canWrite: boolean; pending: number;
    problem?: { text: string; at: number } };
  const getSync = makeFunctionReference<'query', Target, Snapshot>('linearStatusSync:get');
  const setEnabled = makeFunctionReference<'mutation', Target & { operationId: string; expectedRevision: number; enabled: boolean }>(
    'linearStatusSync:setEnabled');
  const connectKey = makeFunctionReference<'action', Target & { expectedRevision: number; apiKey: string; statusSync: boolean }, null>(
    'linearApiKey:connect');
  const pairs = [['Ready', 'Todo'], ['In progress', 'In Progress'], ['Waiting', 'Blocked'], ['Done', 'Done']] as const;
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

<section class="ks-stack" aria-labelledby={uid + '-title'}>
  <h2 class="ks-group" id={uid + '-title'}>Status sync</h2>
  {#if failed}
    <p class="ks-note" role="alert">Status sync details unavailable.</p>
  {:else if current}
    <div class="ks-list">
      <div class="ks-row">
        <span class="ks-txt"><span id={uid + '-switch'}>Keep status in step with Linear</span>
          <span class="ks-sub">Changing a task’s status changes its Linear issue, and the other way round</span></span>
        {#if current.enabled || current.canWrite}
          <input class="ks-switch" type="checkbox" role="switch" checked={current.enabled} aria-labelledby={uid + '-switch'}
            disabled={disabled || busy} onchange={async event => {
              const input = event.currentTarget;
              await toggle(input.checked);
              // The switch shows what Klaxon has, also when the change was refused.
              if (alive && current) input.checked = current.enabled;
            }} />
        {:else if !keyOpen}
          <button class="ks-btn" aria-label="Set up status sync" disabled={disabled || busy} onclick={openKey}>Set up</button>
        {/if}
      </div>
      <div class="ks-row ks-row-block">
        <div class="ks-chips" role="list" aria-label="Matching statuses">
          {#each pairs as [task, issue] (task)}
            <span class="ks-chip" role="listitem">{task}<Icon name="swap" /><span class="status-sync-and">and</span>{issue}</span>
          {/each}
        </div>
        <p class="ks-note">Inbox and Archived tasks don’t change Linear.{#if current.enabled && current.pending}
          {' '}Sending {current.pending} {current.pending === 1 ? 'change' : 'changes'} to Linear…{/if}</p>
        {#if current.problem}<p class="ks-note ks-warn" role="status">Last problem · {current.problem.text}</p>{/if}
      </div>
    </div>
    {#if error}<p class="ks-callout" data-tone="error" role="alert"><Icon name="alert" /><span>{error}</span></p>{/if}
    {#if keyOpen}
      <div class="k-settings ks-legacy"><div class="ks-card">
        <form class="key" onsubmit={submitKey} oninput={() => error = ''}>
          <p id={uid + '-help'}>In Linear, open Settings → Security &amp; access → Personal API keys and create a key with read and write
            access. Klaxon replaces the stored key with it and only writes issue status. Afterward, choose each team’s refresh
            interval again.</p>
          <label for={uid + '-key'}>API key</label>
          <input id={uid + '-key'} bind:this={input} bind:value={apiKey} type="password" autocomplete="off" spellcheck="false"
            aria-describedby={uid + '-help'} disabled={disabled || busy} />
          {#if busy}<p role="status">Checking the key with Linear…</p>{/if}
          <div class="controls">
            <button type="submit" class="k-primary" disabled={disabled || busy}>Turn on status sync</button>
            <button type="button" disabled={busy} onclick={() => { keyOpen = false; apiKey = ''; error = ''; }}>Cancel</button>
          </div>
        </form>
      </div></div>
    {/if}
  {/if}
</section>

<style>
  .key { display: grid; gap: .5rem; min-width: 0; }
  .key p { margin: 0; }
  input:not(.ks-switch) { display: block; box-sizing: border-box; width: min(100%, 35rem); }
  .key :is(button, input) { min-height: var(--planner-target, 44px); }
  .controls { display: flex; gap: .5rem; flex-wrap: wrap; }
  .status-sync-and { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
</style>
