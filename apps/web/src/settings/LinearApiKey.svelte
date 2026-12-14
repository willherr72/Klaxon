<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onDestroy, tick } from 'svelte';
  import { blockInstallWhile } from './install-guard';
  import { errorCode } from '../contracts';

  type Args = { workspaceId: string; publicId: string; expectedRevision: number; apiKey: string };
  const connect = makeFunctionReference<'action', Args, null>('linearApiKey:connect');
  const keyPattern = /^lin_api_[A-Za-z0-9]{20,128}$/u;

  let { client, workspaceId, publicId, revision, disabled, onUnauthenticated }: {
    client: ConvexClient; workspaceId: string; publicId: string; revision: number; disabled: boolean;
    onUnauthenticated: () => void;
  } = $props();
  const uid = $props.id();
  let open = $state(false), apiKey = $state(''), busy = $state(false), error = $state('');
  blockInstallWhile(() => busy || Boolean(apiKey));
  let input = $state<HTMLInputElement>();
  let alive = true;
  onDestroy(() => { alive = false; apiKey = ''; });

  async function show() {
    open = true; error = '';
    await tick();
    input?.focus();
  }
  function hide() { open = false; apiKey = ''; error = ''; }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (disabled || busy) return;
    const key = apiKey.trim();
    if (!keyPattern.test(key)) { error = 'Paste a Linear personal API key. It starts with lin_api_.'; return; }
    busy = true; error = '';
    try {
      await client.action(connect, { workspaceId, publicId, expectedRevision: revision, apiKey: key });
      // On success the connection list updates and this control unmounts; never keep the key around.
      if (alive) { apiKey = ''; open = false; }
    } catch (reason) {
      if (!alive) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') { onUnauthenticated(); return; }
      error = code === 'LINEAR_API_KEY_REJECTED' ? 'Linear did not accept this key. Check that it is active and try again.'
        : code === 'LINEAR_API_KEY_ACCOUNT_MISMATCH' ? 'This key belongs to a different Linear account than the one saved for this connection.'
        : code === 'LINEAR_API_KEY_INVALID' ? 'Paste a Linear personal API key. It starts with lin_api_.'
        : code === 'REVISION_CONFLICT' ? 'The saved connection changed. Review it, then try again.'
        : code === 'FORBIDDEN' || code === 'WORKSPACE_UNAVAILABLE' ? 'The workspace owner must connect Linear.'
        : 'Klaxon could not check this key with Linear. Try again.';
    } finally {
      if (alive) busy = false;
    }
  }
</script>

{#if !open}
  <button type="button" {disabled} onclick={show}>Use a personal API key</button>
{:else}
  <form class="api-key" onsubmit={submit} oninput={() => error = ''} aria-labelledby={uid + '-title'}>
    <p id={uid + '-title'}><strong>Connect with a Linear personal API key</strong></p>
    <p id={uid + '-help'}>In Linear, open Settings → Security &amp; access → Personal API keys and create a key with read access. Klaxon checks that it belongs to the saved Linear account, stores it encrypted, and only reads assigned issues.</p>
    <label for={uid + '-key'}>API key</label>
    <input id={uid + '-key'} bind:this={input} bind:value={apiKey} type="password" autocomplete="off" spellcheck="false"
      aria-describedby={uid + '-help'} disabled={disabled || busy} />
    {#if error}<p role="alert">{error}</p>{/if}
    {#if busy}<p role="status">Checking the key with Linear…</p>{/if}
    <div class="controls">
      <button type="submit" disabled={disabled || busy}>Connect</button>
      <button type="button" disabled={busy} onclick={hide}>Cancel</button>
    </div>
  </form>
{/if}

<style>
  .api-key { display: grid; gap: .5rem; flex-basis: 100%; min-width: 0; }
  .api-key p { margin: 0; }
  input { display: block; box-sizing: border-box; width: min(100%, 35rem); }
  button, input { min-height: var(--planner-target, 44px); }
  .controls { display: flex; gap: .5rem; flex-wrap: wrap; }
</style>
