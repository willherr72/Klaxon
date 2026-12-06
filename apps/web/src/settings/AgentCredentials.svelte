<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onDestroy } from 'svelte';
  import { errorCode } from '../contracts';
  import { watchQuery } from '../watch-query';
  import StatusPill from './StatusPill.svelte';

  const scopeLabels = {
    'tasks:read': 'Read tasks',
    'tasks:write': 'Write tasks',
    'planning:read': 'Read planning',
    'planning:preview': 'Preview plans',
    'planning:apply': 'Apply plans',
    'reminders:write': 'Write reminders',
    'deadlines:write': 'Change deadlines directly',
    'captures:read': 'Read captures',
    'captures:write': 'Create captures',
    'activity:read': 'Read activity',
    'activity:undo': 'Undo agent task changes',
  } as const;
  type Scope = keyof typeof scopeLabels;
  type OAuthPrincipal = { issuer: string; subject: string; clientId: string };
  type Credential = {
    publicId: string;
    label: string;
    scopes: Scope[];
    expiresAt: number;
    revokedAt?: number;
    oauthBindingAvailable?: boolean;
    oauthBound?: boolean;
    oauthCandidate?: OAuthPrincipal;
    lastUsedAt?: number;
    // Present when the grant came from Klaxon's own OAuth sign-in page.
    oauthGrant?: { clientName: string; redirectHost: string; refreshedAt?: number };
  };
  // Present when Klaxon's built-in OAuth sign-in is enabled on the deployment.
  type Pairing = { mcpUrl: string; armedUntil?: number };
  type CredentialPage = { page: Credential[]; isDone: boolean; continueCursor: string; oauthPairing?: Pairing };
  type Issue = { workspaceId: string; label: string; scopes: Scope[]; expiresAt: number; tokenHash: string };
  const list = makeFunctionReference<'query',
    { workspaceId: string; paginationOpts: { cursor: string | null; numItems: number } }, CredentialPage>(
    'agentCredentials:list',
  );
  const issue = makeFunctionReference<'mutation', Issue, Credential>('agentCredentials:issue');
  const revoke = makeFunctionReference<'mutation', { workspaceId: string; publicId: string }, Credential>(
    'agentCredentials:revoke',
  );
  const openPairing = makeFunctionReference<'mutation', { workspaceId: string }, { mcpUrl: string; armedUntil: number }>(
    'agentCredentials:openOAuthPairing',
  );
  const enableOAuth = makeFunctionReference<'mutation',
    { workspaceId: string; publicId: string; expectedPrincipal: OAuthPrincipal }, { publicId: string; oauthBound: boolean }>(
      'agentCredentials:bindOAuth',
    );
  let { client, workspaceId, workspacePublicId, disabled, onDirtyChange, onUnauthenticated }: {
    client: ConvexClient;
    workspaceId: string;
    workspacePublicId: string;
    disabled: boolean;
    onDirtyChange: (dirty: boolean) => void;
    onUnauthenticated: () => void;
  } = $props();

  const hour = 3_600_000;
  const format = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  let label = $state('');
  let lifespan = $state(168);
  const availableScopes = Object.keys(scopeLabels) as Scope[];
  let selectedScopes = $state<Scope[]>(['tasks:read']);
  const hasScope = $derived(selectedScopes.length > 0);
  let page = $state.raw<CredentialPage>();
  let cursors = $state<(string | null)[]>([null]);
  let pending = $state(false);
  let attempt = $state.raw<{ args: Issue; bearer: string }>();
  let disclosure = $state('');
  let selection = $state.raw<{ row: Credential } &
    ({ action: 'revoke' } | { action: 'oauth'; principal: OAuthPrincipal })>();
  let notice = $state('');
  let pairingPending = $state(false);
  let pairingMessage = $state('');
  let now = $state(Date.now());
  const ticker = setInterval(() => { now = Date.now(); }, 15_000);
  const pairing = $derived(page?.oauthPairing);
  const pairingOpen = $derived(pairing?.armedUntil !== undefined && pairing.armedUntil > now);
  let error = $state('');
  let loadError = $state(false);
  let refresh = $state(0);
  let alive = true;
  let canManage = $state(false);
  let accessRevision = 0;

  onDestroy(() => {
    clearInterval(ticker);
    alive = false;
    attempt = undefined;
    disclosure = '';
  });

  $effect(() => {
    const retry = refresh;
    let subscribed = true;
    page = undefined;
    loadError = false;
    const unsubscribe = watchQuery(client, list, { workspaceId, paginationOpts: { cursor: cursors.at(-1) ?? null, numItems: 25 } },
      value => {
        if (!subscribed || !alive || retry !== refresh) return;
        page = value;
        loadError = false;
        canManage = true;
        const review = selection;
        if (review?.action === 'oauth' && !pending) {
          const row = value.page.find(item => item.publicId === review.row.publicId);
          const candidate = row?.oauthCandidate;
          if (row?.oauthBound || !candidate || candidate.issuer !== review.principal.issuer ||
              candidate.subject !== review.principal.subject || candidate.clientId !== review.principal.clientId) {
            selection = undefined;
            notice = 'OAuth setup changed. Review the current credential details.';
          }
        }
      },
      reason => {
        if (!subscribed || !alive || retry !== refresh) return;
        loadError = true;
        const code = errorCode(reason);
        if (code === 'UNAUTHENTICATED') onUnauthenticated();
        if (code === 'FORBIDDEN' || code === 'WORKSPACE_UNAVAILABLE') {
          accessRevision++;
          canManage = false;
          page = undefined;
          selection = undefined;
          attempt = undefined;
          pending = false;
          disclosure = notice = error = label = '';
          lifespan = 168;
          selectedScopes = ['tasks:read'];
        }
      });
    return () => {
      subscribed = false;
      unsubscribe();
    };
  });
  $effect(() => onDirtyChange(Boolean(pending || attempt || disclosure)));

  function hex(bytes: Uint8Array) {
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function currentAccess(revision: number) {
    return alive && revision === accessRevision;
  }

  async function issueCredential(event: SubmitEvent) {
    event.preventDefault();
    if (!canManage || disabled || pending || disclosure || selection || (!attempt && (!label.trim() || !hasScope))) return;
    const revision = accessRevision;
    pending = true;
    notice = error = '';
    try {
      if (!attempt) {
        const scopes = availableScopes.filter(scope => selectedScopes.includes(scope));
        const bearer = 'klx_' + hex(crypto.getRandomValues(new Uint8Array(32)));
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(bearer));
        if (!currentAccess(revision)) return;
        attempt = { bearer, args: { workspaceId, label: label.trim(), scopes, expiresAt: Date.now() + lifespan * hour,
          tokenHash: hex(new Uint8Array(digest)) } };
      }
      const current = attempt;
      const result = await client.mutation(issue, current.args);
      if (!currentAccess(revision)) return;
      if (result.revokedAt !== undefined || result.expiresAt <= Date.now()) {
        notice = 'This credential is no longer active. Issue a new credential for access.';
      } else disclosure = current.bearer;
      attempt = undefined;
      label = '';
    } catch (reason) {
      if (!currentAccess(revision)) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') onUnauthenticated();
      else if (code) {
        attempt = undefined;
        error = 'The workspace rejected this credential.';
      } else error = attempt ? 'Issuance could not be confirmed. Retry to check the same credential.'
        : 'Could not generate a token. Use this page over a secure connection and retry.';
    } finally {
      if (currentAccess(revision)) pending = false;
    }
  }

  function discardAttempt() {
    attempt = undefined;
    error = '';
    notice = 'Issuance retry discarded. Check the credential list for a grant to revoke.';
  }

  async function openConnectionWindow() {
    if (!canManage || disabled || pairingPending) return;
    const revision = accessRevision;
    pairingPending = true;
    pairingMessage = '';
    try {
      await client.mutation(openPairing, { workspaceId });
      if (!currentAccess(revision)) return;
      now = Date.now();
      pairingMessage = 'Connection window open for 10 minutes.';
    } catch (reason) {
      if (!currentAccess(revision)) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') onUnauthenticated();
      else pairingMessage = code === 'OAUTH_SERVER_DISABLED' ? 'OAuth sign-in is not enabled on this deployment.'
        : 'The connection window could not be opened. Retry.';
    } finally {
      if (currentAccess(revision)) pairingPending = false;
    }
  }

  async function copyMcpUrl() {
    if (!pairing) return;
    try {
      await navigator.clipboard.writeText(pairing.mcpUrl);
      if (alive) pairingMessage = 'MCP URL copied.';
    } catch {
      if (alive) pairingMessage = 'Clipboard unavailable. Select and copy the URL manually.';
    }
  }

  async function copyToken() {
    if (!canManage || !disclosure) return;
    const token = disclosure;
    try {
      await navigator.clipboard.writeText(token);
      if (alive && token === disclosure) notice = 'Token copied.';
    } catch {
      if (alive && token === disclosure) notice = 'Clipboard unavailable. Select and copy the token manually.';
    }
  }

  async function updateCredential() {
    if (!canManage || !selection || disabled || pending) return;
    const revision = accessRevision;
    const { action, row } = selection;
    const isRevoke = action === 'revoke';
    pending = true;
    notice = error = '';
    try {
      const args = { workspaceId, publicId: row.publicId };
      if (action === 'revoke') await client.mutation(revoke, args);
      else await client.mutation(enableOAuth, { ...args, expectedPrincipal: selection.principal });
      if (!currentAccess(revision)) return;
      selection = undefined;
      notice = isRevoke ? 'Credential revoked.' : 'OAuth access enabled.';
    } catch (reason) {
      if (!currentAccess(revision)) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') onUnauthenticated();
      else if (code) {
        selection = undefined;
        error = isRevoke ? 'The workspace rejected this revocation.' : 'The workspace rejected this OAuth binding.';
      } else error = 'The change could not be confirmed. Retry to check the result.';
    } finally {
      if (currentAccess(revision)) pending = false;
    }
  }

</script>

<section class="k-settings-section settings" aria-labelledby="agent-credentials-heading">
  <div class="k-settings-row k-settings-head">
    <div class="k-settings-row-text">
      <h2 class="k-settings-title" id="agent-credentials-heading">Agent credentials</h2>
      <p class="k-settings-desc">Grant an agent limited access to this workspace.</p>
    </div>
  </div>
  <div class="k-settings-body">
  {#if error}<p role="alert">{error}</p>{/if}
  {#if notice}<p role="status">{notice}</p>{/if}
  {#if disclosure}
    <section class="disclosure" aria-label="New agent credential">
      <p>Copy this token now. It will only be shown this once.</p>
      <label>Bearer token <input type="text" value={disclosure} readonly autocomplete="off" spellcheck="false" /></label>
      <button type="button" onclick={copyToken}>Copy token</button>
      <button type="button" onclick={() => { disclosure = ''; notice = ''; }}>Hide token</button>
    </section>
  {:else}
    <form onsubmit={issueCredential}>
      <fieldset disabled={!canManage || disabled || pending || Boolean(attempt) || Boolean(selection)}>
        <label>Credential label <input type="text" bind:value={label} required maxlength="100" /></label>
        <label>Expires in
          <select bind:value={lifespan}>
            <option value={1}>1 hour</option>
            <option value={24}>1 day</option>
            <option value={168}>7 days</option>
            <option value={336}>14 days</option>
            <option value={720}>30 days</option>
            <option value={2160}>90 days</option>
            <option value={4392}>6 months</option>
          </select>
        </label>
        <div class="scopes">
          {#each availableScopes as scope (scope)}
            <label><input type="checkbox" bind:group={selectedScopes} value={scope}
              aria-describedby={scope === 'planning:read' ? 'planning-access' : undefined} /> {scopeLabels[scope]}</label>
          {/each}
        </div>
        <small id="planning-access">Read planning includes calendar events, time blocks, reminders, and planning preferences.</small>
      </fieldset>
      <button class="k-primary" disabled={!canManage || disabled || pending || Boolean(selection) || !label.trim() || !hasScope}>
        {attempt ? 'Retry issuance' : 'Issue credential'}
      </button>
      {#if attempt && !pending}<button type="button" onclick={discardAttempt}>Discard issuance retry</button>{/if}
    </form>
  {/if}
  </div>
  {#if pairing}
    <div class="k-settings-row issued">
      <div class="k-settings-row-text"><h3 class="k-settings-title" id="connect-dot-heading">Connect Dot / ChatGPT</h3></div>
    </div>
    <section class="k-settings-body pairing" aria-labelledby="connect-dot-heading">
      <p>Open a 10-minute connection window, then add a custom MCP connector in ChatGPT with this URL and choose OAuth.
        Sign in with your Klaxon username and password and allow one workspace. The window closes after one approval,
        and Klaxon refuses new connections while it is closed.</p>
      <label>MCP URL <input type="text" value={pairing.mcpUrl} readonly autocomplete="off" spellcheck="false" /></label>
      <div class="row-actions">
        <button type="button" onclick={copyMcpUrl}>Copy URL</button>
        <button type="button" class="k-primary" disabled={!canManage || disabled || pairingPending} onclick={openConnectionWindow}>
          {pairingOpen ? 'Restart the 10-minute window' : 'Open connection window'}
        </button>
      </div>
      {#if pairingOpen && pairing.armedUntil !== undefined}
        <p role="status">Connection window open until <time datetime={new Date(pairing.armedUntil).toISOString()}>{format.format(pairing.armedUntil)}</time>.</p>
      {:else}
        <p class="pairing-closed">Connection window closed.</p>
      {/if}
      {#if pairingMessage}<p role="status">{pairingMessage}</p>{/if}
    </section>
  {/if}
  <div class="k-settings-row issued">
    <div class="k-settings-row-text"><h3 class="k-settings-title">Issued credentials</h3></div>
  </div>
  <div class="k-settings-body">
  {#if selection}
    <section class="k-settings-callout" aria-label="Credential access confirmation">
      {#if selection.action === 'revoke'}
        <p>Revoke access for {selection.row.label}?</p>
        <button disabled={disabled || pending} onclick={updateCredential}>Confirm revocation</button>
      {:else}
        <p>Enable OAuth access for {selection.row.label}? OAuth access uses this credential’s scopes and expiry.</p>
        <dl>
          <dt>Issuer</dt><dd>{selection.principal.issuer}</dd>
          <dt>Subject</dt><dd>{selection.principal.subject}</dd>
          <dt>Client ID</dt><dd>{selection.principal.clientId}</dd>
        </dl>
        <button disabled={disabled || pending} onclick={updateCredential}>Confirm OAuth access</button>
      {/if}
      <button disabled={pending} onclick={() => selection = undefined}>Cancel</button>
    </section>
  {/if}
  {#if loadError}
    <p role="alert">Could not load agent credentials.</p>
    <button disabled={disabled} onclick={() => refresh++}>Retry loading credentials</button>
  {:else if !page}
    <p role="status">Loading agent credentials…</p>
  {:else}
    {#if !page.page.length}<p>No credentials on this page.</p>{/if}
    <ul>
      {#each page.page as row (row.publicId)}
        {@const expired = row.expiresAt <= Date.now()}
        <li>
          <div class="credential-head">
            <div>
              <strong>{row.label}</strong>
              <small>{row.scopes.map(scope => scopeLabels[scope]).join(' · ')}</small>
              {#if row.oauthGrant}
                <small>Connected through Klaxon sign-in by {row.oauthGrant.clientName}{row.oauthGrant.redirectHost
                  ? ' · returns to ' + row.oauthGrant.redirectHost : ''}</small>
              {/if}
              {#if row.lastUsedAt !== undefined}
                <small>Last used <time datetime={new Date(row.lastUsedAt).toISOString()}>{format.format(row.lastUsedAt)}</time></small>
              {/if}
              {#if row.revokedAt === undefined}
                <small>{expired ? 'Expired' : 'Expires'} <time datetime={new Date(row.expiresAt).toISOString()}>{format.format(row.expiresAt)}</time></small>
              {/if}
            </div>
            {#if row.revokedAt !== undefined}<StatusPill label="Revoked" />
            {:else if expired}<StatusPill tone="warning" label="Expired" />
            {:else if row.oauthGrant}<StatusPill tone="success" label="OAuth sign-in" />
            {:else if row.oauthBound}<StatusPill tone="success" label="OAuth enabled" />
            {:else}<StatusPill tone="success" label="Valid" />{/if}
          </div>
          {#if row.revokedAt === undefined}
            {#if !expired}
              <div class="row-actions">
              {#if !row.oauthBound && row.oauthBindingAvailable && row.oauthCandidate}
                {@const principal = row.oauthCandidate}
                <button disabled={disabled || pending || Boolean(selection) || Boolean(attempt) || Boolean(disclosure)}
                  aria-label={'Enable OAuth for ' + row.label}
                  onclick={() => selection = { row, action: 'oauth', principal }}>Enable OAuth</button>
              {/if}
              <button disabled={disabled || pending || Boolean(selection) || Boolean(attempt) || Boolean(disclosure)}
                aria-label={'Revoke ' + row.label} onclick={() => selection = { row, action: 'revoke' }}>Revoke</button>
              </div>
            {/if}
          {/if}
          {#if !row.oauthGrant}
          <details>
            <summary>OAuth setup identifiers</summary>
            <dl>
              <dt>Workspace public ID</dt><dd><code>{workspacePublicId}</code></dd>
              <dt>Credential public ID</dt><dd><code>{row.publicId}</code></dd>
            </dl>
          </details>
          {/if}
        </li>
      {/each}
    </ul>
    {#if cursors.length > 1 || !page.isDone}
      <nav aria-label="Credential pages">
        <button disabled={Boolean(selection) || cursors.length === 1} onclick={() => cursors = cursors.slice(0, -1)}>Previous page</button>
        <button disabled={Boolean(selection) || page.isDone} onclick={() => page && (cursors = [...cursors, page.continueCursor])}>Next page</button>
      </nav>
    {/if}
  {/if}
  </div>
</section>

<style>
  fieldset { border: 0; padding: 0; margin: 0; display: grid; gap: .7rem; min-inline-size: 0; }
  label { display: grid; gap: .25rem; }
  .scopes { display: flex; gap: .5rem 1rem; flex-wrap: wrap; }
  .scopes label { display: flex; align-items: center; gap: .4rem; }
  input, select { font: inherit; }
  input[type="text"], select { min-height: var(--planner-target, 44px); width: 100%; padding: .4rem; box-sizing: border-box; }
  form { display: grid; gap: .7rem; justify-items: start; }
  form > fieldset { justify-self: stretch; }
  .disclosure { display: grid; gap: .6rem; padding: 1rem; border: 1px solid var(--planner-border, #e0e2e9); border-radius: .5rem; }
  .disclosure p { margin: 0; }
  .pairing { display: grid; gap: .6rem; }
  .pairing p { margin: 0; }
  .pairing-closed { color: var(--planner-text-muted, #666979); font-size: 12px; }
  button { min-height: var(--planner-target, 44px); }
  .issued { padding-block-end: 4px; border-block-start: 1px solid var(--planner-border, #e0e2e9); }
  ul { display: grid; margin: 0; padding: 0; list-style: none; border-block-start: 1px solid var(--planner-border, #e0e2e9); }
  ul:not(:has(li)) { display: none; }
  li { display: grid; gap: 6px; padding: .75rem 0; border-bottom: 1px solid var(--planner-border, #e0e2e9); overflow-wrap: anywhere; }
  .credential-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 6px 12px; }
  .credential-head > div { flex: 1 1 14rem; min-inline-size: 0; }
  strong { color: var(--planner-text, #252631); font-size: 13px; }
  .row-actions, nav { display: flex; flex-wrap: wrap; gap: .5rem; }
  small { display: block; color: var(--planner-text-muted, #666979); font-size: 12px; }
  dd { margin: 0 0 .5rem; overflow-wrap: anywhere; }
  summary { cursor: pointer; padding: .4rem 0; }
</style>
