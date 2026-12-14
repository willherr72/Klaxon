<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onDestroy, tick, untrack } from 'svelte';
  import { SvelteDate } from 'svelte/reactivity';
  import { blockInstallWhile } from './install-guard';
  import { errorCode } from '../contracts';
  import { backLayer } from '../ui/back-layer.svelte';
  import Icon from '../ui/Icon.svelte';
  import { watchQuery } from '../watch-query';
  import ConfirmSheet from './ConfirmSheet.svelte';
  import './settings.css';
  import './ks.css';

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
  /** `onOpenChange` hears true while one agent or one of the two ways to add an agent is open in place of the list. */
  let { client, workspaceId, workspacePublicId, disabled, home = 0, onDirtyChange, onUnauthenticated, onOpenChange }: {
    /** Changes when Settings asks for the list of agents again. */
    home?: number;
    client: ConvexClient;
    workspaceId: string;
    workspacePublicId: string;
    disabled: boolean;
    onDirtyChange: (dirty: boolean) => void;
    onUnauthenticated: () => void;
    onOpenChange?: (open: boolean) => void;
  } = $props();
  const uid = $props.id();
  type View = { kind: 'list' } | { kind: 'agent'; id: string; name: string } | { kind: 'connect' } | { kind: 'token' };
  let view = $state.raw<View>({ kind: 'list' });
  let root = $state<HTMLElement>();
  /** The row that opened the current view, to put focus back on. */
  let opener = '';
  /** Rows of the pages before the current one. A phone adds pages to the list as it scrolls; a computer swaps them. */
  let earlier = $state.raw<Credential[]>([]);
  let listEnd = $state<HTMLElement>();
  const dayOnly = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
  const dayYear = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  const timeOnly = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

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
  blockInstallWhile(() => pairingPending || Boolean(label));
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
  const rows = $derived.by(() => {
    if (!page && !earlier.length) return undefined;
    const live = page?.page ?? [];
    return [...earlier.filter(row => !live.some(item => item.publicId === row.publicId)), ...live];
  });
  const current = $derived.by(() => {
    const open = view;
    return open.kind === 'agent' ? rows?.find(row => row.publicId === open.id) : undefined;
  });
  const subOpen = $derived(view.kind !== 'list');
  $effect(() => {
    const open = subOpen;
    untrack(() => onOpenChange?.(open));
  });
  backLayer(() => subOpen, closeView);
  let homeSeen = untrack(() => home);
  $effect(() => { if (home === homeSeen) return; homeSeen = home; untrack(() => { if (view.kind !== 'list') view = { kind: 'list' }; }); });

  // A phone has no "next page" button: the next page loads when the end of the list scrolls into view.
  $effect(() => {
    if (!listEnd) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting) && matchMedia('(max-width: 50rem)').matches) loadMore();
    });
    observer.observe(listEnd);
    return () => observer.disconnect();
  });

  function loadMore() {
    if (!page || page.isDone || selection) return;
    earlier = rows ?? [];
    cursors = [...cursors, page.continueCursor];
  }

  function turnPage(next: (string | null)[]) {
    earlier = [];
    cursors = next;
  }

  function openView(next: View, key: string) {
    opener = key;
    view = next;
    void tick().then(() => {
      // A phone opens the view at the top of Settings, as its pages open; a computer only when the top has scrolled away.
      if (matchMedia('(max-width: 50rem)').matches) (root?.closest('.settings') ?? root)?.scrollIntoView({ block: 'start' });
      else if (root && root.getBoundingClientRect().top < 0) root.scrollIntoView({ block: 'start' });
      root?.querySelector<HTMLElement>('#settings-heading')?.focus({ preventScroll: true });
    });
  }

  function closeView() {
    if (view.kind === 'list') return;
    view = { kind: 'list' };
    void tick().then(() => root?.querySelector<HTMLElement>(`[data-open="${opener}"]`)?.focus());
  }

  /** The name on a row. A grant from sign-in carries the app's name with a suffix the row does not need. */
  function nameOf(row: Credential) {
    return row.oauthGrant ? row.oauthGrant.clientName || row.label.replace(/ \(OAuth sign-in\)$/, '') : row.label;
  }

  function shortDate(at: number) {
    return new Date(at).getFullYear() === new Date(now).getFullYear() ? dayOnly.format(at) : dayYear.format(at);
  }

  /** "9:14 AM" today, "yesterday", then the date. */
  function lastUsed(at: number) {
    const today = new SvelteDate(now).setHours(0, 0, 0, 0);
    return at >= today ? timeOnly.format(at) : at >= today - 86_400_000 ? 'yesterday' : shortDate(at);
  }

  /** "Tasks, planning and reminders": the areas a token reaches, without each permission. */
  function access(scopes: Scope[]) {
    const areas = [...new Set(scopes.map(scope => scope.split(':')[0]))];
    if (!areas.length) return 'No permissions';
    const shown = areas.length > 3 ? [...areas.slice(0, 2), `${areas.length - 2} more`] : areas;
    const text = shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}` : shown[0];
    return text[0].toUpperCase() + text.slice(1);
  }

  function statusLine(row: Credential): { text: string; warn?: boolean } {
    if (row.revokedAt !== undefined) return { text: `Revoked ${shortDate(row.revokedAt)}` };
    if (row.expiresAt <= now) return { text: `Expired ${shortDate(row.expiresAt)}`, warn: true };
    const parts = row.oauthGrant ? ['Signed in through Klaxon', row.oauthGrant.redirectHost]
      : [access(row.scopes), row.oauthBound ? 'OAuth enabled' : ''];
    if (row.lastUsedAt !== undefined) parts.push(`last used ${lastUsed(row.lastUsedAt)}`);
    if (!row.oauthGrant) parts.push(`expires ${shortDate(row.expiresAt)}`);
    return { text: parts.filter(Boolean).join(' · ') };
  }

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
          earlier = [];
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
      const result = action === 'revoke' ? await client.mutation(revoke, args)
        : await client.mutation(enableOAuth, { ...args, expectedPrincipal: selection.principal });
      if (!currentAccess(revision)) return;
      // Rows of earlier pages are not watched: carry the change over by hand.
      if (result && earlier.length) earlier = earlier.map(item => item.publicId === row.publicId ? { ...item, ...result } : item);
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


{#snippet messages()}
  {#if error && !selection}<p class="ks-callout" data-tone="error" role="alert"><Icon name="alert" /><span>{error}</span></p>{/if}
  {#if notice}<p class="ks-note" role="status">{notice}</p>{/if}
{/snippet}

{#snippet loadState()}
  {#if loadError}
    <p class="ks-callout" data-tone="error" role="alert"><Icon name="alert" /><span>Could not load agent credentials.</span></p>
    <button type="button" class="ks-btn agents-start" disabled={disabled} onclick={() => refresh++}>Retry loading credentials</button>
  {:else if !page}
    <p class="ks-note" role="status">Loading agent credentials…</p>
  {/if}
{/snippet}

{#snippet addRow(key: 'connect' | 'token', icon: 'app' | 'key', title: string, sub: string)}
  <button type="button" class="ks-row" data-open={key} aria-labelledby={`${uid}-${key}`} aria-describedby={`${uid}-${key}-sub`}
    onclick={() => openView({ kind: key }, key)}>
    <span class="ks-tile"><Icon name={icon} /></span>
    <span class="ks-txt"><span id={`${uid}-${key}`}>{title}</span><span class="ks-sub" id={`${uid}-${key}-sub`}>{sub}</span></span>
    <Icon name="right" class="ks-chev" />
  </button>
{/snippet}

<section class="ks agents" bind:this={root} aria-labelledby={subOpen ? 'settings-heading' : `${uid}-heading`}>
  {#if view.kind === 'list'}
    <h2 class="ks-group" id={`${uid}-heading`}>Agents with access</h2>
    {@render messages()}
    {#if rows && !loadError}
      {#if rows.length}
        <div class="ks-list" role="list">
          {#each rows as row (row.publicId)}
            {@const line = statusLine(row)}
            <div class="agents-item" role="listitem">
              <button type="button" class="ks-row" data-open={row.publicId} aria-labelledby={`${uid}-name-${row.publicId}`}
                aria-describedby={`${uid}-line-${row.publicId}`}
                onclick={() => openView({ kind: 'agent', id: row.publicId, name: nameOf(row) }, row.publicId)}>
                <span class="ks-tile"><Icon name={row.oauthGrant ? 'app' : 'key'} /></span>
                <span class="ks-txt"><span id={`${uid}-name-${row.publicId}`}>{nameOf(row)}</span>
                  <span class="ks-sub" class:ks-warn={line.warn} id={`${uid}-line-${row.publicId}`}>{line.text}</span></span>
                <Icon name="right" class="ks-chev" />
              </button>
            </div>
          {/each}
        </div>
      {:else if page}
        <div class="ks-list"><div class="ks-row"><span class="ks-txt agents-none">{
          cursors.length > 1 ? 'No agents on this page.' : 'No agents have access.'}</span></div></div>
      {/if}
    {/if}
    {@render loadState()}
    {#if page && !loadError && (cursors.length > 1 || !page.isDone)}
      {#if !page.isDone}<span class="agents-end" aria-hidden="true" bind:this={listEnd}></span>{/if}
      <nav class="ks-controls ks-only-desktop" aria-label="Credential pages">
        <button type="button" class="ks-btn" disabled={Boolean(selection) || cursors.length === 1}
          onclick={() => turnPage(cursors.slice(0, -1))}>Previous page</button>
        <button type="button" class="ks-btn" disabled={Boolean(selection) || page.isDone}
          onclick={() => page && turnPage([...cursors, page.continueCursor])}>Next page</button>
      </nav>
    {/if}

    <h2 class="ks-group">Add an agent</h2>
    <div class="ks-list">
      {#if pairing}
        {@render addRow('connect', 'app', 'Connect an app', pairingOpen && pairing.armedUntil !== undefined
          ? `Connection window open until ${timeOnly.format(pairing.armedUntil)}.`
          : 'ChatGPT, Gemini and other apps that sign in. Opens a 10-minute window.')}
      {/if}
      {@render addRow('token', 'key', 'Create a token', disclosure ? 'A new token is waiting to be copied.'
        : attempt ? 'The last token was not confirmed. Open to retry.'
        : 'For Dot or a script. Pick what it may do and when it expires. Shown once.')}
    </div>
  {:else}
    <button type="button" class="ks-back" onclick={closeView}><Icon name="left" /><span>Dot and agents</span></button>
    {#if view.kind === 'agent'}
      {@const row = current && !loadError ? current : undefined}
      {@const expired = row !== undefined && row.expiresAt <= now}
      {@const active = row !== undefined && row.revokedAt === undefined && !expired}
      {@const blocked = disabled || pending || Boolean(selection) || Boolean(attempt) || Boolean(disclosure)}
      <div class="ks-headline agents-headline">
        <span class="ks-tile"><Icon name={row?.oauthGrant ? 'app' : 'key'} /></span>
        <h1 class="ks-h1" id="settings-heading" tabindex="-1">{row ? nameOf(row) : view.name}</h1>
        {#if row}
          {#if row.revokedAt !== undefined}<span class="ks-pill" data-tone="muted">Revoked</span>
          {:else if expired}<span class="ks-pill" data-tone="warning">Expired</span>
          {:else if row.oauthGrant}<span class="ks-pill" data-tone="success">OAuth sign-in</span>
          {:else if row.oauthBound}<span class="ks-pill" data-tone="success">OAuth enabled</span>
          {:else}<span class="ks-pill" data-tone="success">Valid</span>{/if}
          <span class="ks-spacer"></span>
          {#if active}
            <button type="button" class="ks-btn ks-btn-danger" disabled={blocked} aria-label={'Revoke ' + row.label}
              onclick={() => selection = { row, action: 'revoke' }}>Revoke</button>
          {/if}
        {/if}
      </div>
      {#if row}
        <p class="ks-lede">{row.oauthGrant
          ? `Signed in through Klaxon by ${row.oauthGrant.clientName}${row.oauthGrant.redirectHost ? ' · returns to ' + row.oauthGrant.redirectHost : ''}`
          : row.label === nameOf(row) ? 'Token' : row.label}</p>
      {/if}
      {@render messages()}
      {@render loadState()}
      {#if row}
        <h2 class="ks-group">Access</h2>
        <div class="ks-list">
          <div class="ks-row ks-row-block">
            <span>May do</span>
            <span class="ks-chips">
              {#each row.scopes as scope (scope)}<span class="ks-chip">{scopeLabels[scope]}</span>{/each}
            </span>
          </div>
          {#if row.lastUsedAt !== undefined}
            <div class="ks-row"><span class="ks-txt">Last used<span class="ks-sub"><time datetime={new Date(row.lastUsedAt).toISOString()}>{
              format.format(row.lastUsedAt)}</time></span></span></div>
          {/if}
          {#if row.revokedAt !== undefined}
            <div class="ks-row"><span class="ks-txt">Revoked<span class="ks-sub"><time datetime={new Date(row.revokedAt).toISOString()}>{
              format.format(row.revokedAt)}</time></span></span></div>
          {:else}
            <div class="ks-row"><span class="ks-txt">{expired ? 'Expired' : 'Expires'}<span class="ks-sub" class:ks-warn={expired}><time
              datetime={new Date(row.expiresAt).toISOString()}>{format.format(row.expiresAt)}</time></span></span></div>
          {/if}
        </div>
        {#if !row.oauthGrant}
          <h2 class="ks-group">OAuth setup identifiers</h2>
          <div class="ks-list">
            <dl class="ks-row ks-row-wrap agents-id"><dt class="ks-txt">Workspace public ID</dt><dd><code class="ks-mono">{workspacePublicId}</code></dd></dl>
            <dl class="ks-row ks-row-wrap agents-id"><dt class="ks-txt">Credential public ID</dt><dd><code class="ks-mono">{row.publicId}</code></dd></dl>
            {#if active && !row.oauthBound && row.oauthBindingAvailable && row.oauthCandidate}
              {@const principal = row.oauthCandidate}
              <div class="ks-row ks-row-wrap">
                <span class="ks-txt">OAuth access<span class="ks-sub">An OAuth account is ready to use this token’s permissions and expiry.</span></span>
                <button type="button" class="ks-btn" disabled={blocked} aria-label={'Enable OAuth for ' + row.label}
                  onclick={() => selection = { row, action: 'oauth', principal }}>Enable OAuth</button>
              </div>
            {/if}
          </div>
        {/if}
      {:else if page && !loadError}
        <p class="ks-note">This agent is not on the list any more.</p>
      {/if}
    {:else if view.kind === 'connect'}
      <header class="agents-head">
        <h1 class="ks-h1" id="settings-heading" tabindex="-1">Connect an app</h1>
        <p class="ks-lede">ChatGPT, Gemini and other apps that sign in</p>
      </header>
      {@render loadState()}
      {#if pairing}
        <h2 class="ks-group">How to connect</h2>
        <div class="ks-list">
          <div class="ks-row ks-row-block">
            <p class="agents-text">Open a 10-minute window, then add a custom MCP connector in ChatGPT or Gemini with this URL and choose
              OAuth. Sign in with your Klaxon username and password and allow one workspace. The window closes after one approval,
              and Klaxon refuses new connections while it is closed.</p>
          </div>
          <div class="ks-row ks-row-block">
            <label for={`${uid}-mcp`}>MCP URL</label>
            <div class="agents-line">
              <input class="ks-field ks-mono" id={`${uid}-mcp`} type="text" value={pairing.mcpUrl} readonly autocomplete="off" spellcheck="false" />
              <button type="button" class="ks-btn" onclick={copyMcpUrl}>Copy URL</button>
            </div>
          </div>
          <div class="ks-row ks-row-wrap">
            <span class="ks-txt">Connection window
              {#if pairingOpen && pairing.armedUntil !== undefined}
                <span class="ks-sub ks-ok" role="status">Open until <time datetime={new Date(pairing.armedUntil).toISOString()}>{format.format(pairing.armedUntil)}</time></span>
              {:else}
                <span class="ks-sub">Closed</span>
              {/if}
            </span>
            <button type="button" class="ks-btn ks-btn-primary" disabled={!canManage || disabled || pairingPending} onclick={openConnectionWindow}>
              {pairingOpen ? 'Restart the 10-minute window' : 'Open connection window'}
            </button>
          </div>
        </div>
        {#if pairingMessage}<p class="ks-note" role="status">{pairingMessage}</p>{/if}
      {/if}
    {:else}
      <header class="agents-head">
        <h1 class="ks-h1" id="settings-heading" tabindex="-1">Create a token</h1>
        <p class="ks-lede">For Dot or a script. Pick what it may do and when it expires.</p>
      </header>
      {@render messages()}
      {@render loadState()}
      <div class="k-settings ks-legacy legacy">
        <div class="k-settings-section">
          <div class="k-settings-body">
            {#if disclosure}
              <section class="disclosure" aria-label="New agent credential">
                <p>Copy this token now. It will only be shown this once.</p>
                <label>Bearer token <input type="text" value={disclosure} readonly autocomplete="off" spellcheck="false" /></label>
                <div class="row-actions">
                  <button type="button" class="k-primary" onclick={copyToken}>Copy token</button>
                  <button type="button" onclick={() => { disclosure = ''; notice = ''; closeView(); }}>Hide token</button>
                </div>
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
                        aria-describedby={scope === 'planning:read' ? 'planning-access' : scope.startsWith('tasks:') ? 'task-access' : undefined} /> {scopeLabels[scope]}</label>
                    {/each}
                  </div>
                  <small id="task-access">Read tasks includes projects and workstreams. Write tasks includes editing project workstreams and task timelines.</small>
                  <small id="planning-access">Read planning includes calendar events, time blocks, reminders, and planning preferences.</small>
                </fieldset>
                <div class="row-actions">
                  <button class="k-primary" disabled={!canManage || disabled || pending || Boolean(selection) || !label.trim() || !hasScope}>
                    {attempt ? 'Retry issuance' : 'Issue credential'}
                  </button>
                  {#if attempt && !pending}<button type="button" onclick={discardAttempt}>Discard issuance retry</button>{/if}
                </div>
              </form>
            {/if}
          </div>
        </div>
      </div>
    {/if}
  {/if}

  <ConfirmSheet open={Boolean(selection)} busy={disabled || pending} tone={selection?.action === 'oauth' ? 'accent' : 'danger'}
    title={!selection ? '' : selection.action === 'revoke' ? `Revoke ${nameOf(selection.row)}?` : `Enable OAuth for ${nameOf(selection.row)}?`}
    confirm={selection?.action === 'oauth' ? 'Enable OAuth' : 'Revoke access'}
    onConfirm={updateCredential} onCancel={() => selection = undefined}>
    {#if selection?.action === 'revoke'}
      <p>{nameOf(selection.row)} loses access to this workspace right away. This cannot be undone.</p>
    {:else if selection}
      <p>OAuth access uses this credential’s scopes and expiry.</p>
      <dl class="agents-principal">
        <dt>Issuer</dt><dd>{selection.principal.issuer}</dd>
        <dt>Subject</dt><dd>{selection.principal.subject}</dd>
        <dt>Client ID</dt><dd>{selection.principal.clientId}</dd>
      </dl>
    {/if}
    {#if error && selection}<p role="alert">{error}</p>{/if}
  </ConfirmSheet>
</section>

<style>
  .agents { display: flex; flex-direction: column; gap: 8px; min-inline-size: 0; }
  .agents-item + .agents-item { border-block-start: 1px solid var(--ks-faint); }
  .agents-item:first-child > :global(.ks-row) { border-start-start-radius: 10px; border-start-end-radius: 10px; }
  .agents-item:last-child > :global(.ks-row) { border-end-start-radius: 10px; border-end-end-radius: 10px; }
  .agents-start { align-self: flex-start; }
  .agents-none { color: var(--planner-text-muted, #666979); font-size: 13px; }
  .agents-end { display: block; block-size: 1px; }
  .agents-head { display: flex; flex-direction: column; gap: 8px; }
  .agents-headline { flex-wrap: wrap; }
  .agents-id { margin: 0; }
  .agents-id dd { margin: 0; color: var(--planner-text-secondary, #515567); overflow-wrap: anywhere; }
  .agents-text { margin: 0; color: var(--planner-text-secondary, #515567); font-size: 13px; line-height: 20px; }
  .agents-line { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; inline-size: 100%; }
  .agents-line input { flex: 1 1 14rem; inline-size: auto; }
  .agents-principal { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 4px 12px; margin: 0; font-size: 13px; line-height: 20px; }
  .agents-principal dt { color: var(--planner-text-muted, #666979); }
  .agents-principal dd { margin: 0; overflow-wrap: anywhere; }

  .legacy fieldset { border: 0; padding: 0; margin: 0; display: grid; gap: .7rem; min-inline-size: 0; }
  .legacy label { display: grid; gap: .25rem; }
  .legacy .scopes { display: flex; gap: .5rem 1rem; flex-wrap: wrap; }
  .legacy .scopes label { display: flex; align-items: center; gap: .4rem; }
  .legacy :is(input, select) { font: inherit; }
  .legacy :is(input[type="text"], select) { min-height: var(--planner-target, 44px); width: 100%; padding: .4rem; box-sizing: border-box; }
  .legacy form { display: grid; gap: .7rem; justify-items: start; }
  .legacy form > fieldset { justify-self: stretch; }
  .legacy .disclosure { display: grid; gap: .6rem; }
  .legacy .disclosure p { margin: 0; }
  .legacy button { min-height: var(--planner-target, 44px); }
  .legacy .row-actions { display: flex; flex-wrap: wrap; gap: .5rem; }
  .legacy small { display: block; color: var(--planner-text-muted, #666979); font-size: 12px; }
</style>
