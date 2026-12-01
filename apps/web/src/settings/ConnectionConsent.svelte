<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onDestroy, tick } from 'svelte';
  import { errorCode } from '../contracts';
  import { recoverDraft } from '../draft-recovery';

  const providers = {
    linear: { name: 'Linear', account: 'Linear viewer ID', resources: 'Linear team IDs', scope: 'read' },
    outlook: { name: 'Outlook', account: 'Microsoft Entra object ID for the mailbox user in the configured tenant', resources: 'Outlook calendar IDs', scope: 'Calendars.ReadBasic' },
    github: { name: 'GitHub', account: 'GitHub username or App installation ID', resources: 'GitHub repositories', scope: 'pull_requests:read' },
  } as const;
  type Provider = keyof typeof providers;
  type MetadataPolicy = 'busy_only'|'minimal';
  type Draft = { provider: Provider; account: string; resources: string; metadata: MetadataPolicy; checks: boolean };
  type Selection = { workspaceId: string; provider: Provider; accountId: string; scopeIds: string[];
    requestedScopes: string[]; metadataPolicy: MetadataPolicy };
  type Write = Selection & { operationId: string };
  const consent = makeFunctionReference<'mutation', Write>('connections:consent');
  const exactId = /^[A-Za-z0-9._:@/+~=-]{1,512}$/u;
  const repository = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/([A-Za-z0-9._-]{1,100})$/u;

  let { client, workspaceId, workspaceName, workspacePublicId, authorized, disabled, onClose, onDirtyChange, onUnauthenticated }: {
    client: ConvexClient; workspaceId: string; workspaceName: string; workspacePublicId: string; authorized: boolean; disabled: boolean;
    onClose: (saved: boolean) => void; onDirtyChange: (dirty: boolean) => void; onUnauthenticated: () => void;
  } = $props();
  function emptyDraft(provider: Provider): Draft {
    return { provider, account: '', resources: '', metadata: 'busy_only', checks: false };
  }
  let draft = $state<Draft>(emptyDraft('linear'));
  let review = $state.raw<Selection>(), attempt = $state.raw<Write>();
  let busy = $state(false), discard = $state(false), error = $state('');
  let heading = $state<HTMLHeadingElement>(), keepEditing = $state<HTMLButtonElement>();
  let alive = true;
  const dirty = $derived(!!(draft.provider !== 'linear' || draft.account || draft.resources || review));
  const locked = $derived(!authorized || disabled || busy || !!attempt);
  const recovered = recoverDraft<{ draft: Draft; review?: Selection; attempt?: Write }>('connection-consent', () =>
    dirty ? { draft: $state.snapshot(draft), review, attempt } : undefined);
  if (recovered) {
    draft = recovered.draft; review = recovered.review; attempt = recovered.attempt;
    if (recovered.attempt) error = 'Consent is unconfirmed. Retry to check the result.';
  }
  onDestroy(() => { alive = false; });
  $effect(() => onDirtyChange(dirty));
  $effect(() => heading?.focus());

  function prepareReview() {
    if (locked || discard || review) return;
    const { provider } = draft;
    const accountId = draft.account.trim();
    const scopeIds = draft.resources.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
    const ids = provider === 'github' ? scopeIds.map(id => id.toLowerCase()) : scopeIds;
    if (!exactId.test(accountId)) { error = 'Enter an exact account ID of up to 512 characters.'; return; }
    if (!scopeIds.length || scopeIds.length > 64 || scopeIds.some(id => !exactId.test(id))) {
      error = 'Enter 1 to 64 exact resource IDs, one per line. Each ID can contain up to 512 characters.'; return;
    }
    if (new Set(ids).size !== ids.length) { error = 'Enter each resource only once.'; return; }
    if (provider === 'github' && scopeIds.some(id => {
      const match = repository.exec(id);
      return !match || match[1] === '.' || match[1] === '..';
    })) { error = 'Enter each repository as owner/repo.'; return; }
    const requestedScopes: string[] = [providers[provider].scope];
    if (provider === 'github' && draft.checks) requestedScopes.push('checks:read');
    review = { workspaceId, provider, accountId, scopeIds, requestedScopes,
      metadataPolicy: provider === 'outlook' ? draft.metadata : 'minimal' };
    error = '';
    void tick().then(() => heading?.focus());
  }
  function edit() {
    review = undefined; error = '';
    void tick().then(() => heading?.focus());
  }
  function cancel() {
    if (!dirty) { onClose(false); return; }
    discard = true;
    void tick().then(() => keepEditing?.focus());
  }
  async function save() {
    if (!review || !authorized || disabled || busy || discard) return;
    attempt ??= { ...review, operationId: crypto.randomUUID() };
    busy = true; error = '';
    try {
      await client.mutation(consent, attempt);
      if (alive) { attempt = undefined; onClose(true); }
    } catch (reason) {
      if (!alive) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') { onUnauthenticated(); return; }
      if (code) {
        attempt = undefined; edit();
        error = code === 'CONNECTION_EXISTS' ? 'A connection already exists for this account. Review it in Integrations.' :
          'Consent was rejected. Review your selection before saving.';
      } else {
        error = 'Consent is unconfirmed. Retry to check the result.';
        void tick().then(() => heading?.focus());
      }
    } finally {
      if (alive) busy = false;
    }
  }
</script>

{#if authorized}
  <section aria-labelledby="consent-heading">
    <h3 id="consent-heading" bind:this={heading} tabindex="-1">{review ? 'Review connection consent' : 'Connection consent'}</h3>
    {#if error}<p role="alert">{error}</p>{/if}
    {#if discard}
      <p>Discard these consent choices?</p>
      <div class="controls">
        <button onclick={() => onClose(false)}>Discard edits</button>
        <button bind:this={keepEditing} onclick={() => { discard = false; void tick().then(() => heading?.focus()); }}>Keep editing</button>
      </div>
    {:else if review}
      <dl>
        <dt>Destination workspace</dt><dd>{workspaceName} · {workspacePublicId}</dd>
        <dt>Provider</dt><dd>{providers[review.provider].name}</dd>
        <dt>Account ID</dt><dd>{review.accountId}</dd>
        <dt>{providers[review.provider].resources}</dt><dd><ul>{#each review.scopeIds as id (id)}<li>{id}</li>{/each}</ul></dd>
        <dt>Requested permissions</dt><dd>{review.requestedScopes.join(', ')}</dd>
        <dt>Metadata policy</dt><dd>{review.metadataPolicy === 'busy_only' ? 'Busy time only' :
          review.provider === 'outlook' ? 'Basic event details, including event titles' : 'Minimal metadata'} ({review.metadataPolicy})</dd>
      </dl>
      {#if review.provider === 'linear'}
        <p>Assigned issues from the selected teams can become Inbox tasks, with the issue title, link, status, priority and due date. Authorized planner agents can read imported task titles, and workspace exports can include those titles.</p>
      {:else if review.provider === 'outlook'}
        <p>The planner can use meeting times and availability from the selected calendars.{review.metadataPolicy === 'minimal' ? ' It can also display event titles.' : ''}</p>
      {:else}
        <p>Linked pull requests in the selected repositories can show pull request and review status.{review.requestedScopes.includes('checks:read') ? ' They can also show the aggregate check status for the current head commit.' : ''}</p>
      {/if}
      <p>Saving records these choices in this workspace. {review.provider === 'linear'
        ? 'After saving, choose Sign in with Linear to authorize this connection.' : review.provider === 'outlook'
        ? 'After saving, choose Sign in with Microsoft to verify your mailbox and authorize this connection.'
        : 'After saving, choose Use a personal access token. If you entered a GitHub App installation ID, choose Sign in with GitHub instead.'}</p>
      <div class="controls">
        {#if attempt}
          <button disabled={disabled || busy} onclick={save}>{busy ? 'Saving consent…' : 'Retry consent'}</button>
        {:else}
          <button disabled={locked} onclick={save}>Save consent</button>
          <button disabled={locked} onclick={edit}>Edit selection</button>
          <button onclick={cancel}>Cancel</button>
        {/if}
      </div>
    {:else}
      <p>Choose the account and resources this workspace may use after provider authorization.</p>
      <form onsubmit={event => { event.preventDefault(); prepareReview(); }} oninput={() => error = ''}>
        <fieldset disabled={locked}>
          <legend>Connection scope</legend>
          <label for="consent-provider">Provider</label>
          <select id="consent-provider" value={draft.provider} onchange={e => { draft = emptyDraft(e.currentTarget.value as Provider); error = ''; }}>
            {#each Object.entries(providers) as [id, provider] (id)}<option value={id}>{provider.name}</option>{/each}
          </select>
          <label>Account ID<input bind:value={draft.account} autocomplete="off" spellcheck="false" aria-describedby="consent-account-help" /></label>
          <small id="consent-account-help">{draft.provider === 'github'
            ? 'Enter your GitHub username to connect with a personal access token. To use a GitHub App instead, enter its installation ID, the number in the installation settings URL.'
            : 'Enter the ' + providers[draft.provider].account + '.'} Leave out tokens and passwords.</small>
          <label>{providers[draft.provider].resources}<textarea bind:value={draft.resources} rows="3" spellcheck="false" aria-describedby="consent-resources-help"></textarea></label>
          <small id="consent-resources-help">Enter {draft.provider === 'github' ? 'one owner/repo name' : 'one exact ID'} per line, up to 64.</small>
          {#if draft.provider === 'outlook'}
            <label for="consent-metadata">Outlook metadata</label>
            <select id="consent-metadata" bind:value={draft.metadata}>
              <option value="busy_only">Busy time only</option>
              <option value="minimal">Basic event details, including event titles</option>
            </select>
          {:else if draft.provider === 'github'}
            <label><input type="checkbox" bind:checked={draft.checks} /> Include check status</label>
          {/if}
        </fieldset>
        <div class="controls">
          <button disabled={locked} type="submit">Review consent</button>
          <button type="button" onclick={cancel}>Cancel</button>
        </div>
      </form>
    {/if}
  </section>
{/if}

<style>
  section, form, fieldset, dl { display: grid; gap: .5rem; min-width: 0; }
  section { border-block-start: 1px solid var(--planner-border, #e0e2e9); padding-block: .75rem; }
  h3, p, dl, dd, ul { margin: 0; }
  dt { font-weight: 600; }
  dd { overflow-wrap: anywhere; }
  input:not([type=checkbox]), textarea, select { display: block; box-sizing: border-box; width: min(100%, 35rem); }
  button, select, input:not([type=checkbox]) { min-height: var(--planner-target, 44px); }
  .controls { display: flex; gap: .5rem; flex-wrap: wrap; }
</style>
