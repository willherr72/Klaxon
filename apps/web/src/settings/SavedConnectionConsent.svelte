<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onMount } from 'svelte';
  import { errorCode } from '../contracts';
  import { watchQuery } from '../watch-query';

  type SavedConsent = { accountId: string; scopeIds: string[]; requestedScopes: string[]; metadataPolicy: 'minimal'|'busy_only' };
  const details = makeFunctionReference<'query', { workspaceId: string; publicId: string }, SavedConsent | null>('connections:consentDetails');
  let { client, workspaceId, publicId, provider, onClose, onUnauthenticated }: {
    client: ConvexClient; workspaceId: string; publicId: string; provider: string; onClose: () => void; onUnauthenticated: () => void;
  } = $props();
  let saved = $state.raw<SavedConsent | null>();
  let heading: HTMLHeadingElement;
  onMount(() => {
    heading.focus();
    let active = true;
    function stopReading() {
      if (!active) return;
      active = false;
      stop();
    }
    const stop = watchQuery(client, details, { workspaceId, publicId }, result => {
      if (!active) return;
      saved = result;
      if (result === null) stopReading();
    }, reason => {
      if (!active) return;
      saved = null;
      stopReading();
      if (errorCode(reason) === 'UNAUTHENTICATED') onUnauthenticated();
    });
    return stopReading;
  });
</script>

<section id="saved-connection-consent" aria-labelledby="saved-consent-heading">
  <h4 id="saved-consent-heading" bind:this={heading} tabindex="-1">Saved connection consent</h4>
  {#if saved === undefined}<p role="status">Loading saved consent…</p>
  {:else if saved === null}<p role="alert">Saved consent unavailable.</p>
  {:else}
    <dl>
      <dt>Account ID</dt><dd>{saved.accountId}</dd>
      <dt>{provider === 'linear' ? 'Linear team IDs' : provider === 'outlook' ? 'Outlook calendar IDs' : 'GitHub repositories'}</dt>
      <dd><ul>{#each saved.scopeIds as id (id)}<li>{id}</li>{/each}</ul></dd>
      <dt>Requested permissions</dt><dd>{saved.requestedScopes.join(', ')}</dd>
      <dt>Metadata policy</dt><dd>{saved.metadataPolicy === 'busy_only' ? 'Busy time only' :
        provider === 'outlook' ? 'Basic event details, including event titles' : 'Minimal metadata'} ({saved.metadataPolicy})</dd>
    </dl>
  {/if}
  <button onclick={onClose}>Close saved consent</button>
</section>

<style>
  section, dl { display: grid; gap: .45rem; }
  section { border-block-start: 1px solid var(--planner-border, #e0e2e9); padding-block: .65rem; }
  h4, p, dl, dd, ul { margin: 0; }
  dt { font-weight: 600; }
  dd { overflow-wrap: anywhere; }
  button { min-height: var(--planner-target, 44px); width: fit-content; }
</style>
