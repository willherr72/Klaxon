<script lang="ts">
  import { recoverDraft } from '../draft-recovery';
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onMount, tick, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { conflictRevision, errorCode } from '../contracts';
  import { nativeSession, nativeInvoke } from '../native-development';
  import { watchPages, type Page } from '../watch-pages';
  import WorkStatus from '../WorkStatus.svelte';
  import type { Work } from '../work-tracking';
  import Icon from '../ui/Icon.svelte';
  import { detailPageSize } from './detail-contract';
  import { formatObsidianNote, localObsidianNoteUrl, parseObsidianNote, validVaultAlias } from './obsidian-note';
  import { isT3ThreadCandidate, t3ThreadUrl } from './t3-thread';
  import { hasReferenceCredential } from '../../../backend/convex/model/referenceUrl';

  type GithubRefresh = {
    connectionPublicId: string;
    connectionRevision: number;
    state: 'ready' | 'queued' | 'cooldown' | 'exhausted';
    retryAt?: number;
    automaticRetriesStopped?: boolean;
    lastResult?: 'confirmed' | 'unavailable' | 'transient' | 'rate_limited';
    lastResultAt?: number;
    lastConfirmedAt?: number;
  };
  type Link = {
    publicId: string;
    revision: number;
    relationship: 'reference' | 'managed_mirror';
    editable: boolean;
    provider: string;
    canonicalUrl?: string;
    label?: string;
    externalObjectId?: string;
    canTrack?: boolean;
    automatic?: boolean;
    work?: Work;
    githubRefresh?: GithubRefresh;
    linearIssue?: {
      title?: string;
      status?: string;
      priority?: string;
      deadlineDate?: string;
      refreshedAt?: number;
      connectionState: 'active' | 'paused' | 'reauthorization_required';
    };
    pullRequest?: {
      state: 'open' | 'merged' | 'closed';
      sourceUpdatedAt?: number;
      review?: 'required' | 'approved' | 'changes_requested';
      checks?: 'pending' | 'passed' | 'failed';
      followUp: 'merged' | 'closed' | 'changes_requested' | 'checks_failed' | 'review_required' | null;
    };
  };
  const stateLabels = { open: 'Open', merged: 'Merged', closed: 'Closed' };
  const refreshErrors = {
    unavailable: 'GitHub could not confirm this pull request.',
    transient: 'GitHub is temporarily unavailable.',
    rate_limited: 'GitHub rate limited this refresh.',
  };
  const syncLabels = { active: 'Sync active', paused: 'Sync paused', reauthorization_required: 'Reconnect to refresh' };
  const refreshedTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const reviewLabels = { required: 'Required', approved: 'Approved', changes_requested: 'Changes requested' };
  const checkLabels = { pending: 'Pending', passed: 'Passed', failed: 'Failed' };
  const followUps = {
    merged: 'Review the task after merge.',
    closed: 'Review the task after the pull request closed.',
    changes_requested: 'Address the requested changes.',
    checks_failed: 'Investigate the failed checks.',
    review_required: 'Arrange a pull request review.',
  };
  type Reference = { url: string; label?: string };
  type LinkTarget = { publicId: string; expectedRevision: number };
  type Command =
    | ({ kind: 'link.add'; publicId: string } & Reference)
    | ({ kind: 'link.edit' } & LinkTarget & Reference)
    | ({ kind: 'link.tracking'; enabled: boolean } & LinkTarget)
    | ({ kind: 'link.remove' } & LinkTarget);
  type Scope = { workspaceId: string; taskId: string };
  type LinkOperation = Scope & { operationId: string; command: Command };
  type RefreshOperation = Scope & {
    operationId: string; linkPublicId: string; expectedRevision: number;
    connectionPublicId: string; expectedConnectionRevision: number;
  };
  type Operation = LinkOperation | RefreshOperation;
  type LinkState = { dirty: boolean; busy: boolean; unconfirmed: boolean };
  type Conflict = { command: Command; revision?: number };
  const list = makeFunctionReference<'query', Scope & {
    paginationOpts: { cursor: string | null; numItems: number; id: number };
  }, Page<Link>>('links:list');
  const apply = makeFunctionReference<'mutation', LinkOperation, {
    workspacePublicId: string; targetPublicId: string; revision: number; activityEventId: string;
  }>('links:apply');
  const requestRefresh = makeFunctionReference<'mutation', RefreshOperation, {
    status: 'queued' | 'coalesced';
  }>('githubRefresh:request');

  let {
    client, workspaceId, taskId, description, disabled, readOnly, blockRefresh, onStateChange, onUnauthenticated,
  }: Scope & {
    client: ConvexClient;
    description?: string;
    disabled: boolean;
    readOnly: boolean;
    blockRefresh: boolean;
    onStateChange: (state: LinkState) => void;
    onUnauthenticated?: () => void;
  } = $props();

  const headingId = $props.id();
  let rows = $state.raw<Link[]>([]);
  let cursor = $state<string | null>(null);
  let loading = $state(false);
  let readError = $state('');
  let problem = $state('');
  let feedback = $state('');
  let url = $state('');
  let noteDraft = $state<ReturnType<typeof parseObsidianNote>>();
  let label = $state('');
  let input = $state<HTMLInputElement>();
  let editing = $state.raw<Link>();
  let inFlight = $state.raw<Operation>();
  const pending = $derived(Boolean(inFlight));
  let unconfirmed = $state.raw<Operation>();
  let conflict = $state.raw<Conflict>();
  let reviewed = $state(false);
  let mapping = $state<{ publicId: string; vaultAlias: string }>();
  let localVault = $state('');
  let now = $state(Date.now());
  let mappingError = $state('');
  let openingNote = $state<symbol>();
  let failedNote = $state<{ id: string; href: string }>();
  const vaultMappings = new SvelteMap<string, string>();
  let linkPages: ReturnType<typeof watchPages<Link>>;
  let active = false;

  // Offer saved T3 URLs as links. Notes are untrusted and can never opt in.
  const fromNotes = $derived.by(() => {
    if (cursor || loading || readError) return [];
    const attached = rows.map(link => t3ThreadUrl(link.canonicalUrl ?? ''));
    const links = new SvelteMap<string, string>();
    for (const match of description?.matchAll(/(?:^|[\s(<])((?:t3-thread:\/\/v2\/|https:\/\/app\.t3\.codes\/threads\/)[^\s)>]+)/gu) ?? []) {
      const href = t3ThreadUrl(match[1]);
      if (href && !attached.includes(href)) links.set(href, decodeURIComponent(href.split('/').at(-1)!));
      if (links.size === 3) break;
    }
    return [...links];
  });

  const baseNote = $derived(editing && obsidianNote(editing));
  const addressDirty = $derived(noteDraft
    ? noteDraft.vaultAlias !== baseNote?.vaultAlias || noteDraft.notePath !== baseNote?.notePath
    : url !== (editing?.canonicalUrl ?? ''));
  const formDirty = $derived(addressDirty || label !== (editing?.label ?? ''));
  const locked = $derived(disabled || readOnly || pending || Boolean(unconfirmed || conflict || readError));
  const retryRefresh = $derived(unconfirmed && 'linkPublicId' in unconfirmed ? unconfirmed : undefined);
  const retryGrant = $derived(rows.find(row => row.publicId === retryRefresh?.linkPublicId)?.githubRefresh);
  let latest = $state.raw<Link>();

  const restored = recoverDraft('external-links', () => formDirty || Boolean(inFlight || unconfirmed || conflict) ? {
    url, noteDraft: $state.snapshot(noteDraft), label, editing, conflict, unconfirmed: unconfirmed ?? inFlight,
  } : undefined);
  if (restored) {
    url = restored.url;
    label = restored.label;
    editing = restored.editing;
    noteDraft = restored.noteDraft;
    conflict = restored.conflict;
    unconfirmed = restored.unconfirmed;
  }

  $effect(() => {
    const state = { dirty: formDirty || pending || Boolean(unconfirmed || conflict), busy: pending, unconfirmed: Boolean(unconfirmed) };
    untrack(() => onStateChange(state));
  });

  $effect(() => {
    const deadlines = rows.map(row => row.githubRefresh?.retryAt);
    const next = Math.min(...deadlines.filter((time): time is number => typeof time === 'number' && time > now));
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => { now = Date.now(); }, Math.min(2_147_483_647, Math.max(0, next - Date.now())));
    return () => clearTimeout(timer);
  });

  onMount(() => {
    active = true;
    window.addEventListener('storage', refreshVaultMappings);
    linkPages = watchPages<Link>(detailPageSize, (paginationOpts, receive, fail) => client.onUpdate(list,
      { workspaceId, taskId, paginationOpts }, receive, fail), (links, next, waiting) => {
      rows = links;
      cursor = next;
      loading = waiting;
      readError = '';
      refreshVaultMappings();
      if (latest && !rows.some(row => row.publicId === latest?.publicId && editable(row))) latest = undefined;
    }, failLinks);
    return () => {
      active = false;
      window.removeEventListener('storage', refreshVaultMappings);
      linkPages.stop();
    };
  });

  function editable(link: Link) {
    return link.editable === true;
  }

  function httpsUrl(value: string | undefined) {
    if (!value || Array.from(value).some(character => {
      const code = character.charCodeAt(0);
      return code <= 32 || code === 127;
    })) return undefined;
    try {
      const parsed = new URL(value);
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) return parsed.href;
    } catch {
      return undefined;
    }
  }

  function readableLink(link: Link) {
    return link.label || link.canonicalUrl || link.externalObjectId || link.provider;
  }

  function obsidianNote(link: Link) {
    return link.provider === 'obsidian' && link.relationship === 'reference' && link.canonicalUrl
      ? parseObsidianNote(link.canonicalUrl)
      : undefined;
  }

  function mappingKey(alias: string) {
    const origin = import.meta.env.KLAXON_NATIVE_STORAGE_SCOPE;
    return 'klaxon:obsidian:vault:' + JSON.stringify(origin ? [origin, workspaceId, alias] : [workspaceId, alias]);
  }

  function refreshVaultMappings() {
    vaultMappings.clear();
    try {
      for (const link of rows) {
        const note = obsidianNote(link);
        if (note && !vaultMappings.has(note.vaultAlias)) {
          const vault = localStorage.getItem(mappingKey(note.vaultAlias));
          if (vault && validVaultAlias(vault)) vaultMappings.set(note.vaultAlias, vault);
        }
      }
    } catch {
      // Storage can be unavailable in a restricted browser.
    }
  }

  function editVaultMapping(publicId: string, vaultAlias: string) {
    mapping = { publicId, vaultAlias };
    localVault = vaultMappings.get(vaultAlias) ?? '';
    mappingError = '';
  }

  async function openNativeNote(id: string, href: string, vault: string, notePath: string) {
    if (!nativeSession || openingNote) return;
    const attempt = Symbol();
    openingNote = attempt;
    failedNote = undefined;
    try {
      await nativeInvoke(`${nativeSession.platform}_open_obsidian_note`, { vault, notePath });
    } catch {
      if (active && openingNote === attempt) failedNote = { id, href };
    } finally {
      if (openingNote === attempt) openingNote = undefined;
    }
  }

  function saveVaultMapping(event: Event, clear = false) {
    event.preventDefault();
    if (!mapping || disabled) return;
    if (!clear && !validVaultAlias(localVault)) {
      mappingError = 'Enter the exact Obsidian vault name or ID, without a folder path.';
      return;
    }
    try {
      const key = mappingKey(mapping.vaultAlias);
      if (clear) localStorage.removeItem(key);
      else localStorage.setItem(key, localVault);
    } catch {
      mappingError = 'Could not save the vault mapping on this device.';
      return;
    }
    refreshVaultMappings();
    mapping = undefined;
  }

  function failLinks(error: unknown) {
    readError = 'Could not load external links.';
    latest = undefined;
    const code = errorCode(error);
    if (code === 'UNAUTHENTICATED' || code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN' || code === 'NOT_FOUND') {
      if (code === 'UNAUTHENTICATED') onUnauthenticated?.();
      reset();
      mapping = undefined;
      localVault = '';
      openingNote = undefined;
      failedNote = undefined;
      conflict = undefined;
      reviewed = false;
      inFlight = undefined;
      unconfirmed = undefined;
      feedback = '';
    }
  }

  function reset() {
    editing = undefined;
    url = '';
    noteDraft = undefined;
    label = '';
    problem = '';
  }

  function referenceSnapshot({ publicId, revision, relationship, provider, editable, canonicalUrl, label }: Link) {
    return { publicId, revision, relationship, provider, editable, canonicalUrl, label };
  }

  async function edit(link: Link) {
    editing = referenceSnapshot(link);
    url = link.canonicalUrl ?? '';
    noteDraft = obsidianNote(link);
    label = link.label ?? '';
    problem = '';
    feedback = '';
    await tick();
    input?.focus();
  }

  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (locked || loading || !formDirty) return;
    const address = noteDraft
      ? formatObsidianNote(noteDraft.vaultAlias, noteDraft.notePath)
      : url.trim();
    if (address === undefined) {
      problem = 'Enter a valid Obsidian vault alias and vault-relative Markdown path.';
      return;
    }
    if (/^obsidian:/i.test(address)) {
      if (!parseObsidianNote(address)) {
        problem = 'Enter an Obsidian note reference with a vault alias and a vault-relative Markdown path.';
        return;
      }
    } else if (isT3ThreadCandidate(address) ? !t3ThreadUrl(address) : !httpsUrl(address)) {
      problem = 'Enter an HTTPS URL without credentials, a T3 session link, or an Obsidian note reference.';
      return;
    }
    if (hasReferenceCredential(address)) {
      problem = 'Paste a shareable link without an access token or signature.';
      return;
    }
    const fields = { url: address, ...(label.trim() ? { label: label.trim() } : {}) };
    start(editing
      ? { kind: 'link.edit', publicId: editing.publicId, expectedRevision: editing.revision, ...fields }
      : { kind: 'link.add', publicId: crypto.randomUUID(), ...fields });
  }

  function remove(link: Link) {
    if (locked || loading || formDirty || !window.confirm(`Remove “${readableLink(link)}” from this task?`)) return;
    start({ kind: 'link.remove', publicId: link.publicId, expectedRevision: link.revision });
  }

  function start(command: Command) {
    void send({ workspaceId, taskId, operationId: crypto.randomUUID(), command });
  }

  function available(refresh: GithubRefresh, time: number) {
    return refresh.state === 'ready' || (refresh.retryAt !== undefined && refresh.retryAt <= time);
  }

  function refreshPullRequest(link: Link) {
    const grant = link.githubRefresh;
    if (locked || blockRefresh || loading || formDirty || !grant || !available(grant, Date.now())) return;
    void send({ workspaceId, taskId, linkPublicId: link.publicId, expectedRevision: link.revision,
      connectionPublicId: grant.connectionPublicId, expectedConnectionRevision: grant.connectionRevision,
      operationId: crypto.randomUUID() });
  }

  async function send(operation: Operation) {
    if (!active || disabled || pending || loading || readError || operation.workspaceId !== workspaceId || operation.taskId !== taskId) return;
    inFlight = operation;
    unconfirmed = undefined;
    problem = '';
    feedback = '';
    try {
      if ('linkPublicId' in operation) {
        await client.mutation(requestRefresh, operation);
        if (active && inFlight === operation) feedback = 'Pull request refresh requested.';
        return;
      }
      await client.mutation(apply, operation);
      if (!active || inFlight !== operation) return;
      reset();
      if (active) feedback = operation.command.kind === 'link.tracking'
        ? (operation.command.enabled ? 'Tracking T3 work.' : 'Stopped tracking. The T3 session is unchanged.')
        : operation.command.kind === 'link.remove' ? 'Link removed.' : 'Link saved.';
    } catch (error) {
      if (!active || inFlight !== operation) return;
      const code = errorCode(error);
      if (code && 'linkPublicId' in operation) {
        problem = 'The refresh request was declined. Check the current link and GitHub connection.';
        if (code === 'UNAUTHENTICATED') onUnauthenticated?.();
        else linkPages.restart();
      } else if ('command' in operation && (code === 'REVISION_CONFLICT' || code === 'NOT_FOUND')) {
        conflict = { command: operation.command, revision: conflictRevision(error) };
      } else if (code) {
        problem = code === 'MANAGED_LINK' ? 'This link is managed by an integration.'
          : code === 'THREAD_ASSIGNED' ? 'This T3 thread is already working on an automatic assignment.'
          : code === 'ALREADY_EXISTS' && 'command' in operation && operation.command.kind === 'link.tracking' ? 'Stop tracking the other session on this task first.'
          : code === 'INVALID_ARGUMENT' ? 'Check the link URL and label.' : 'The workspace rejected this link change.';
        if (code === 'UNAUTHENTICATED') onUnauthenticated?.();
      } else {
        unconfirmed = operation;
      }
    } finally {
      if (inFlight === operation) inFlight = undefined;
    }
  }

  function review() {
    if (!conflict || disabled || loading || readError) return;
    const current = rows.find(row => row.publicId === conflict?.command.publicId && row.revision >= (conflict.revision ?? 0));
    latest = current && referenceSnapshot(current);
    reviewed = true;
  }

  function resolve(keep: boolean) {
    if (keep && editing && latest && editable(latest)) {
      const latestNote = obsidianNote(latest);
      if (!addressDirty) {
        url = latest.canonicalUrl ?? '';
        noteDraft = latestNote;
      } else if (noteDraft && latestNote && baseNote) {
        noteDraft = {
          vaultAlias: noteDraft.vaultAlias === baseNote.vaultAlias ? latestNote.vaultAlias : noteDraft.vaultAlias,
          notePath: noteDraft.notePath === baseNote.notePath ? latestNote.notePath : noteDraft.notePath,
        };
      }
      if (label === (editing.label ?? '')) label = latest.label ?? '';
      editing = latest;
    } else {
      reset();
    }
    conflict = undefined;
    reviewed = false;
    latest = undefined;
  }
</script>

<section class="task-detail-section task-detail-linked" aria-labelledby={headingId}>
  <h3 id={headingId}>External links</h3>
  {#if loading}<p role="status">Loading links…</p>{/if}
  {#if readError}
    <p role="alert">{readError}</p>
    <button type="button" onclick={() => linkPages.restart()} disabled={disabled || loading || pending}>Retry loading links</button>
  {/if}
  {#if unconfirmed}
    <div class="task-detail-notice">
      {#if retryRefresh}
        <p role="alert">Could not confirm the pull request refresh. It may already be queued.</p>
        {#if retryGrant?.connectionPublicId === retryRefresh.connectionPublicId && retryGrant.connectionRevision === retryRefresh.expectedConnectionRevision}
          <button type="button" onclick={() => retryRefresh && send(retryRefresh)} disabled={disabled || readOnly || loading || blockRefresh}>Retry pull request refresh</button>
        {/if}
        <button type="button" onclick={() => unconfirmed = undefined}>Dismiss refresh notice</button>
      {:else}
        <p role="alert">Could not confirm the link change. It may already have been saved.</p>
        <button type="button" onclick={() => unconfirmed && send(unconfirmed)} disabled={disabled || loading || Boolean(readError)}>Retry link change</button>
      {/if}
    </div>
  {:else if conflict}
    <div class="task-detail-notice">
      <p role="alert">This link changed elsewhere. Review the latest details before saving again.</p>
      {#if latest}
        <p>Latest link <strong>{readableLink(latest)}</strong></p>
        {#if latest.canonicalUrl && latest.canonicalUrl !== readableLink(latest)}<p>{latest.canonicalUrl}</p>{/if}
        {#if editing && formDirty && editable(latest)}
          <button type="button" onclick={() => resolve(true)} disabled={disabled || readOnly}>Keep my link edits</button>
        {/if}
      {:else}
        {#if reviewed}<p>{cursor ? 'Load more links to find the current link.' : 'The latest link is unavailable.'}</p>{/if}
        <button type="button" onclick={review} disabled={disabled || loading || Boolean(readError)}>Review latest link</button>
      {/if}
      <button type="button" onclick={() => resolve(false)} disabled={loading}>
        {formDirty ? 'Discard link edits' : 'Close link review'}
      </button>
    </div>
  {/if}
  {#if problem}<p role="alert">{problem}</p>{/if}
  <p class="task-detail-feedback" role="status">{pending ? (inFlight && 'linkPublicId' in inFlight ? 'Requesting refresh…' : 'Saving link…') : feedback}</p>

  {#if rows.length > 0}
    <ul class="task-detail-links">
      {#each rows as link (link.publicId)}
        {@const session = link.provider === 't3'}
        {@const note = obsidianNote(link)}
        {@const mappedVault = note && vaultMappings.get(note.vaultAlias)}
        {@const href = session ? t3ThreadUrl(link.canonicalUrl ?? '')
          : link.provider === 'obsidian' ? mappedVault && note && localObsidianNoteUrl(mappedVault, note.notePath)
          : httpsUrl(link.canonicalUrl)}
        {@const text = readableLink(link)}
        <li>
          {#if note}
            {#if link.label}<p>{link.label}</p>{/if}
            <dl class="source-details">
              <dt>Vault alias</dt><dd>{note.vaultAlias}</dd>
              <dt>Note path</dt><dd>{note.notePath}</dd>
            </dl>
            {#if href && mappedVault && nativeSession}
              <button type="button" disabled={Boolean(openingNote)}
                onclick={() => openNativeNote(link.publicId, href, mappedVault, note.notePath)}>Open in Obsidian</button>
              {#if failedNote?.id === link.publicId && failedNote.href === href}
                <p role="alert">Could not open Obsidian. Check that it’s installed on this device, then try again.</p>
              {/if}
            {:else if href}
              <a {href} rel="noreferrer"><Icon name="note" />Open in Obsidian</a>
            {:else}
              <p>Map this vault to open the note on this device.</p>
            {/if}
            {#if mapping?.publicId === link.publicId && mapping.vaultAlias === note.vaultAlias}
              <form onsubmit={saveVaultMapping}>
                <label>Local vault name or ID <input bind:value={localVault} maxlength="128" required disabled={disabled} /></label>
                {#if mappingError}<p role="alert">{mappingError}</p>{/if}
                <div class="task-detail-actions">
                  <button disabled={disabled}>Save vault mapping</button>
                  {#if mappedVault}
                    <button type="button" onclick={event => saveVaultMapping(event, true)} disabled={disabled}>Remove vault mapping</button>
                  {/if}
                  <button type="button" onclick={() => mapping = undefined}>Cancel vault mapping</button>
                </div>
              </form>
            {:else}
              <button type="button" onclick={() => editVaultMapping(link.publicId, note.vaultAlias)} disabled={disabled}>
                {mappedVault ? 'Change vault mapping' : 'Map vault on this device'}
              </button>
            {/if}
          {:else if href}
            <a {href} target="_blank" rel="noopener noreferrer"><Icon name={session ? 'activity' : 'link'} />{session
              ? ('Open T3 session' + (link.label ? ' “' + link.label + '”' : '')) : text}</a>
          {:else}
            <p>{text}</p>
            {#if link.canonicalUrl && link.canonicalUrl !== text}<p>{link.canonicalUrl}</p>{/if}
          {/if}
          {#if session && href && (link.work || link.canTrack)}
            {#if link.work}<WorkStatus work={link.work} paused={!link.canTrack} />{/if}
            {#if !readOnly && editable(link)}
              {#if link.canTrack}
                <p class="tracking-hint">{#if link.automatic}
                  Automatic assignment tracks this run only. To take over, pause assignments in Dot first. Stopping tracking leaves T3 running.
                {:else if link.work}
                  Keep Klaxon open on the computer running T3. It reports changes and checks for resumed work after completion.
                {:else}
                  Keep this task out of Next up while T3 works. Klaxon shares only the session status and time.
                {/if}</p>
              {/if}
              <div class="task-detail-actions">
                <button type="button" disabled={locked || loading || formDirty || blockRefresh}
                  onclick={() => start({ kind: 'link.tracking', publicId: link.publicId, expectedRevision: link.revision, enabled: !link.work })}>
                  {link.work ? 'Stop tracking' : 'Track work'}
                </button>
              </div>
            {/if}
          {/if}
          {#if link.relationship === 'managed_mirror'}<p>Managed by {link.provider}</p>{/if}
          {#if link.linearIssue}
            <dl class="source-details" aria-label="Linear source">
              {#if link.linearIssue.title}<dt>Linear title</dt><dd>{link.linearIssue.title}</dd>{/if}
              {#if link.linearIssue.status}<dt>Linear status</dt><dd>{link.linearIssue.status}</dd>{/if}
              {#if link.linearIssue.priority}<dt>Linear priority</dt><dd>{link.linearIssue.priority}</dd>{/if}
              {#if link.linearIssue.deadlineDate}<dt>Linear deadline</dt><dd>{link.linearIssue.deadlineDate}</dd>{/if}
              <dt>Connection</dt><dd>{syncLabels[link.linearIssue.connectionState]}</dd>
              {#if link.linearIssue.refreshedAt !== undefined}
                <dt>Imported details updated</dt><dd><time datetime={new Date(link.linearIssue.refreshedAt).toISOString()}>
                  {refreshedTime.format(link.linearIssue.refreshedAt)}</time></dd>
              {/if}
            </dl>
          {/if}
          {#if link.pullRequest}
            {@const updatedAt = link.pullRequest.sourceUpdatedAt === undefined ? null : new Date(link.pullRequest.sourceUpdatedAt)}
            <dl class="source-details">
              <dt>Pull request</dt><dd>{stateLabels[link.pullRequest.state]}</dd>
              {#if link.pullRequest.review}<dt>Review</dt><dd>{reviewLabels[link.pullRequest.review]}</dd>{/if}
              {#if link.pullRequest.checks}<dt>Checks</dt><dd>{checkLabels[link.pullRequest.checks]}</dd>{/if}
              {#if link.pullRequest.followUp}<dt>Follow-up</dt><dd>{followUps[link.pullRequest.followUp]}</dd>{/if}
              {#if updatedAt && Number.isFinite(updatedAt.getTime())}
                <dt>Updated on GitHub</dt><dd><time datetime={updatedAt.toISOString()}>{refreshedTime.format(updatedAt)}</time></dd>
              {/if}
            </dl>
          {/if}
          {#if !readOnly && editable(link)}
            {#if link.githubRefresh?.lastResult}
              {@const result = link.githubRefresh.lastResult}
              {#if result !== 'confirmed'}
                <div role="status">
                  <p>{refreshErrors[result]}</p>
                  {#if link.pullRequest}<p>Showing the last known pull request details.</p>{/if}
                </div>
              {/if}
              {#if link.githubRefresh.lastResultAt !== undefined}
                <dl class="source-details">
                  {#if result !== 'confirmed' && link.githubRefresh.lastConfirmedAt !== undefined}
                    <dt>Last confirmed</dt>
                    <dd><time datetime={new Date(link.githubRefresh.lastConfirmedAt).toISOString()}>{refreshedTime.format(link.githubRefresh.lastConfirmedAt)}</time></dd>
                  {/if}
                  <dt>{result === 'confirmed' ? 'Last confirmed' : 'Last refresh attempt'}</dt>
                  <dd><time datetime={new Date(link.githubRefresh.lastResultAt).toISOString()}>{refreshedTime.format(link.githubRefresh.lastResultAt)}</time></dd>
                </dl>
              {/if}
            {/if}
            <div class="task-detail-actions">
              {#if link.githubRefresh}
                <button type="button" aria-label={'Refresh pull request for ' + text} onclick={() => refreshPullRequest(link)}
                  disabled={locked || loading || blockRefresh || formDirty || !available(link.githubRefresh, now)}>Refresh pull request</button>
              {/if}
              <button type="button" aria-label={'Edit link ' + text} onclick={() => edit(link)} disabled={locked || loading || formDirty}>Edit</button>
              <button type="button" aria-label={'Remove link ' + text} onclick={() => remove(link)} disabled={locked || loading || formDirty}>Remove</button>
            </div>
            {#if link.githubRefresh && !available(link.githubRefresh, now)}
              {#if link.githubRefresh.state === 'queued'}
                <p role="status">Refresh queued.</p>
              {:else}
                <p role="status">{link.githubRefresh.state === 'exhausted' ? 'Refresh retries exhausted. ' : ''}Refresh available after
                  {#if link.githubRefresh.retryAt === undefined}the retry delay{:else}
                    <time datetime={new Date(link.githubRefresh.retryAt).toISOString()}>{refreshedTime.format(link.githubRefresh.retryAt)}</time>{/if}.</p>
              {/if}
            {:else if link.githubRefresh?.automaticRetriesStopped}
              <p role="status">Automatic retries stopped. Choose Refresh pull request to try again.</p>
            {/if}
          {/if}
        </li>
      {/each}
    </ul>
  {:else if !loading && !readError}
    <p>No links yet.</p>
  {/if}
  {#if cursor}
    <button type="button" onclick={() => linkPages.loadMore()} disabled={disabled || loading || pending}>Load more links</button>
  {/if}
  {#if !readOnly}
    {#each fromNotes as [address, id] (address)}
      <div class="task-detail-actions">
        <button type="button" disabled={locked || loading || formDirty || blockRefresh} title={address}
          onclick={() => start({ kind: 'link.add', publicId: crypto.randomUUID(), url: address })}>
          Add T3 link from notes · {id.length > 20 ? '…' + id.slice(-16) : id}
        </button>
      </div>
    {/each}
  {/if}
  {#if !readOnly || formDirty}
    <form class="task-detail-link-form" onsubmit={submit}>
      <fieldset disabled={locked || loading} aria-label={editing ? 'Edit external link' : 'Add external link'}>
        {#if noteDraft}
          <label>Vault alias <input bind:value={noteDraft.vaultAlias} maxlength="128" required /></label>
          <label>Note path <input bind:this={input} bind:value={noteDraft.notePath} maxlength="1024" required /></label>
        {:else}
          <label>HTTPS URL, T3 session link, or Obsidian note reference
            <input type="url" bind:this={input} bind:value={url} maxlength="4096" required />
          </label>
        {/if}
        <label>Label (optional) <input bind:value={label} maxlength="512" /></label>
      </fieldset>
      <div class="task-detail-actions">
        <button disabled={locked || loading || !formDirty
          || (noteDraft ? !noteDraft.vaultAlias.trim() || !noteDraft.notePath.trim() : !url.trim())}>
          {editing ? 'Save link' : 'Add link'}
        </button>
        {#if editing || formDirty}
          <button type="button" onclick={reset} disabled={pending || Boolean(unconfirmed || conflict)}>Cancel link edits</button>
        {/if}
      </div>
    </form>
  {/if}
</section>

<style>
  .tracking-hint { color: var(--planner-text-muted); font-size: 12px; }
  .source-details {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 0.2rem 0.75rem;
    margin: 0;
    font-size: 0.75rem;
  }
  .source-details dt { color: var(--planner-text-muted, #666979); }
  .source-details dd { margin: 0; color: var(--planner-text-secondary, #515567); }
</style>
