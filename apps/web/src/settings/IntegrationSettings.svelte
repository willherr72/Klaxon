<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onDestroy, tick } from 'svelte';
  import { errorCode } from '../contracts';
  import { recoverDraft } from '../draft-recovery';
  import ConnectionConsent from './ConnectionConsent.svelte';
  import SavedConnectionConsent from './SavedConnectionConsent.svelte';
  import LinearFilters from './LinearFilters.svelte';
  import LinearIssueWebhook from './LinearIssueWebhook.svelte';
  import ProviderSignIn from './ProviderSignIn.svelte';
  import LinearApiKey from './LinearApiKey.svelte';
  import LinearStatusSync from './LinearStatusSync.svelte';
  import GithubToken from './GithubToken.svelte';
  import QuickConnect from './QuickConnect.svelte';
  import CalendarFeedStatus from './CalendarFeedStatus.svelte';
  import StatusPill from './StatusPill.svelte';
  import Icon from '../ui/Icon.svelte';
  import type { IconName } from '../ui/icons';

  type Connection = {
    publicId: string; revision: number; provider: string; state: 'active'|'paused'|'reauthorization_required'|'disconnected';
    resourceCount: number; requestedScopes: string[]; grantedScopes: string[]; metadataPolicy?: 'busy_only'|'minimal'; purgeComplete: boolean;
    /** A calendar link's service. */
    feed?: 'google' | 'outlook';
  };
  /** Where a connection is listed: a published Outlook calendar sits with Outlook, though it is read as a calendar link. */
  const kind = (row: Connection) => row.provider === 'ical' && row.feed === 'outlook' ? 'outlook' : row.provider;
  type Checkpoint = { publicId: string; revision: number; state: 'ready'|'deferred'|'exhausted'|'resync_required'; retryAt: number|null;
    lastSuccessAt: number|null; lastErrorAt: number|null; hasError: boolean; retryExhausted?: boolean };
  type CalendarWindow = { startAt: number; endAt: number };
  const intervals = [
    { hours: 0, label: 'Off' }, { hours: 0.25, label: 'Every 15 minutes' }, { hours: 1, label: 'Every hour' },
    { hours: 6, label: 'Every 6 hours' }, { hours: 24, label: 'Every 24 hours' },
  ] as const;
  type IntervalHours = typeof intervals[number]['hours'];
  type RefreshStatus = { refreshState: 'ready'|'queued'|'deferred'|'exhausted'|'unavailable'|'cooldown'; retryAt?: number|null;
    cadence?: { revision: number; intervalHours: IntervalHours; nextAt?: number; stopReason?: 'read_failed'; usageDeferred?: true } };
  type LinearTeam = RefreshStatus & { teamId: string; checkpointRevision: number; hasNextPage: boolean;
    lastSuccessAt?: number|null; lastCompleteScanAt?: number|null };
  type OutlookCalendar = RefreshStatus & { calendarId: string; checkpointPublicId?: string; checkpointRevision: number; recovery: boolean;
    retryAt: number|null; lastRefreshFailed?: boolean; hasMore?: boolean;
    savedWindow?: CalendarWindow; nextWindow?: CalendarWindow; canAdvanceWindow?: boolean; advanceAvailableAt?: number };
  type GithubRepository = RefreshStatus & { repository: string; checkpointRevision: number };
  type ScheduledResource = LinearTeam | OutlookCalendar | GithubRepository;
  type Page<T> = { page: T[]; isDone: boolean; continueCursor: string };
  type ConnectionPage = Page<Connection> & { automaticImportsDeferred?: true };
  type List = { workspaceId: string; paginationOpts: { cursor: string|null; numItems: number } };
  type Action = 'pause'|'resume'|'disconnect'|'purgePage'|'retry'|'refreshLinearTeam'|'refreshOutlook'|'cancelOutlookWindow'|'setOutlookCadence'|'setLinearCadence'|'setGithubCadence';
  type Attempt = { action: Action; calendarRefresh?: boolean; args: { workspaceId: string; publicId: string; expectedRevision: number; operationId: string;
    checkpointPublicId?: string; expectedCheckpointRevision?: number; teamId?: string; calendarId?: string; repository?: string; advanceWindow?: true;
    expectedCadenceRevision?: number; intervalHours?: IntervalHours } };
  type Confirmation = { action: 'disconnect'|'purgePage'; publicId: string; revision: number };
  const connections = makeFunctionReference<'query', List, ConnectionPage>('connections:list');
  const checkpoints = makeFunctionReference<'query', List & { publicId: string }, Page<Checkpoint>>('connections:checkpoints');
  const linearTeams = makeFunctionReference<'query', { workspaceId: string; publicId: string }, LinearTeam[]>('connections:linearTeams');
  const outlookCalendars = makeFunctionReference<'query', { workspaceId: string; publicId: string }, OutlookCalendar[]>('connections:outlookCalendars');
  const githubRepositories = makeFunctionReference<'query', { workspaceId: string; publicId: string }, GithubRepository[]>('connections:githubRepositories');
  const names: Record<string, string> = { linear: 'Linear', outlook: 'Outlook', github: 'GitHub', ical: 'Google Calendar' };
  const states = { active: 'Active', paused: 'Paused', reauthorization_required: 'Sign-in required', disconnected: 'Disconnected' };
  const stateTones = { active: 'success', paused: 'waiting', reauthorization_required: 'warning', disconnected: 'muted' } as const;
  const providerIcons: Record<string, IconName> = { linear: 'layers', outlook: 'calendar', github: 'github', ical: 'calendar' };
  const succeeded = { pause: 'Connection paused.', resume: 'Connection resumed.', retry: 'Retry limit reset. The saved sync position was preserved.',
    disconnect: 'Connection disconnected.', purgePage: 'Metadata removal batch processed.', refreshLinearTeam: 'Team refresh requested.',
    refreshOutlook: 'Calendar refresh requested.', setLinearCadence: 'Automatic refresh updated.', setGithubCadence: 'Automatic refresh updated.',
    cancelOutlookWindow: 'Saved week retained. The existing retry delay and limit still apply.', setOutlookCadence: 'Automatic refresh updated.' };
  const healthStates = { ready: 'Ready', exhausted: 'Retries exhausted', deferred: 'Waiting to retry',
    resync_required: 'Calendar refresh required' };
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  let { client, workspaceId, workspaceName, workspacePublicId, disabled, provider, onDirtyChange, onUnauthenticated }: {
    client: ConvexClient; workspaceId: string; workspaceName: string; workspacePublicId: string; disabled: boolean;
    /** Phone Settings shows one provider at a time. The other rows stay mounted, so nothing typed in them is lost. */
    provider?: 'linear' | 'outlook' | 'github' | 'ical';
    onDirtyChange: (dirty: boolean) => void; onUnauthenticated: () => void;
  } = $props();
  let page = $state.raw<ConnectionPage>();
  let streams = $state.raw<Page<Checkpoint>>();
  let teams = $state.raw<LinearTeam[]>();
  let teamsFailed = $state(false), teamReload = $state(0);
  let calendars = $state.raw<OutlookCalendar[]>();
  let calendarsFailed = $state(false), calendarReload = $state(0);
  let repositories = $state.raw<GithubRepository[]>();
  let repositoriesFailed = $state(false), repositoryReload = $state(0);
  let now = $state(Date.now());
  let pages = $state.raw<(string|null)[]>([null]);
  let streamPages = $state.raw<(string|null)[]>([null]);
  let details = $state<string>();
  let loadFailed = $state(false), healthFailed = $state(false), reload = $state(0), healthReload = $state(0);
  let confirmation = $state.raw<Confirmation>();
  let attempt = $state.raw<Attempt>();
  let acknowledged = $state.raw<{ publicId: string; revision: number }>();
  let filterTarget = $state<string>();
  let filtersDirty = $state(false);
  let webhookDirty = $state(false);
  let filterOpener: HTMLButtonElement | undefined;
  let consentOpen = $state(false), consentDirty = $state(false);
  let consentOpener = $state<HTMLButtonElement>();
  /** Which one-step connect form is open. */
  let quickOpen = $state<'linear' | 'github' | 'google' | 'outlook'>();
  /** The Settings page each one-step form belongs to. */
  const quickRow = { linear: 'linear', github: 'github', google: 'ical', outlook: 'outlook' } as const;
  /** The connection each one-step form creates: an Outlook calendar link is an ical row, not a Microsoft sign-in. */
  const quickMade = (candidate: keyof typeof quickRow, row: Connection) => candidate === 'outlook'
    ? row.provider === 'ical' && row.feed === 'outlook' : kind(row) === quickRow[candidate];
  /**
   * Providers that connect from one pasted key and have no connection yet (on a provider's own page, just that one).
   * A provider whose form is open stays listed: its connection appears in the list partway through connecting, and
   * the form must live to report how that ended.
   */
  const quickProviders = $derived((['linear', 'github', 'google', 'outlook'] as const).filter(candidate =>
    (provider === undefined || provider === quickRow[candidate]) &&
    (quickOpen === candidate || !page?.page.some(row => quickMade(candidate, row) && row.state !== 'disconnected'))));
  let savedConsentId = $state<string>();
  let savedConsentOpener: HTMLButtonElement | undefined;
  let busy = $state(false), notice = $state(''), error = $state('');
  let heading: HTMLHeadingElement;
  let returnFocus: HTMLButtonElement | undefined;
  let alive = true;
  const editingConnection = $derived(disabled || !!attempt || !!filterTarget || consentOpen);
  const blocked = $derived(editingConnection || webhookDirty);
  const linearId = $derived(page?.page.some(row => row.publicId === details && row.provider === 'linear' && row.state === 'active') ? details : undefined);
  const outlookId = $derived(page?.page.some(row => row.publicId === details && row.provider === 'outlook' && row.state === 'active') ? details : undefined);
  const githubId = $derived(page?.page.some(row => row.publicId === details && row.provider === 'github' && row.state === 'active' &&
    row.grantedScopes.includes('pull_requests:read')) ? details : undefined);
  const recovered = recoverDraft<Attempt>('integrations', () => attempt);
  const recoverTarget = recoverDraft<string>('integration-filter-target', () => filtersDirty ? filterTarget : undefined);
  if (recoverDraft('connection-consent-open', () => consentOpen || undefined)) consentOpen = true;
  if (recoverTarget) filterTarget = recoverTarget;
  if (recovered) {
    attempt = recovered;
    error = 'The last change is unconfirmed. Retry to check its result.';
  }
  onDestroy(() => { alive = false; });
  $effect(() => onDirtyChange(Boolean(attempt || confirmation || filtersDirty || consentDirty || webhookDirty)));
  $effect(() => { if (disabled) savedConsentId = undefined; });
  $effect(() => {
    const deadlines = [...(streams?.page ?? []).map(stream => stream.retryAt), ...(teams ?? []).map(team => team.retryAt),
      ...(repositories ?? []).map(repo => repo.retryAt),
      ...(calendars ?? []).flatMap(calendar => [calendar.retryAt, calendar.advanceAvailableAt])];
    const next = Math.min(...deadlines.filter((time): time is number => typeof time === 'number' && time > now));
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => { now = Date.now(); }, Math.min(2_147_483_647, Math.max(0, next - Date.now())));
    return () => clearTimeout(timer);
  });
  $effect(() => {
    const cursor = pages.at(-1) ?? null;
    void reload;
    savedConsentId = undefined;
    page = undefined;
    loadFailed = false;
    let current = true;
    const stop = client.onUpdate(connections, { workspaceId, paginationOpts: { cursor, numItems: 10 } }, result => {
      if (!current) return;
      page = result;
      if (!result.page.some(row => row.publicId === savedConsentId && canInspectConsent(row))) savedConsentId = undefined;
      if (!result.page.some(row => row.publicId === details)) details = undefined;
      if (confirmation && !result.page.some(row => row.publicId === confirmation?.publicId && row.revision === confirmation.revision)) {
        confirmation = undefined;
        error = 'The connection changed. Review its current status.';
      }
    }, reason => {
      if (!current) return;
      page = undefined; details = undefined; savedConsentId = undefined; confirmation = undefined; loadFailed = true;
      if (errorCode(reason) === 'UNAUTHENTICATED') onUnauthenticated();
    });
    return () => { current = false; stop(); };
  });

  $effect(() => {
    teams = undefined;
    teamsFailed = false;
    void teamReload;
    if (!linearId) return;
    let current = true;
    const stop = client.onUpdate(linearTeams, { workspaceId, publicId: linearId }, result => {
      if (current) { now = Date.now(); teams = result; teamsFailed = false; }
    }, reason => {
      if (!current) return;
      teams = undefined; teamsFailed = true;
      if (errorCode(reason) === 'UNAUTHENTICATED') onUnauthenticated();
    });
    return () => { current = false; stop(); };
  });
  $effect(() => {
    calendars = undefined;
    calendarsFailed = false;
    void calendarReload;
    if (!outlookId) return;
    let current = true;
    const stop = client.onUpdate(outlookCalendars, { workspaceId, publicId: outlookId }, result => {
      if (current) { now = Date.now(); calendars = result; calendarsFailed = false; }
    }, reason => {
      if (!current) return;
      calendars = undefined; calendarsFailed = true;
      if (errorCode(reason) === 'UNAUTHENTICATED') onUnauthenticated();
    });
    return () => { current = false; stop(); };
  });
  $effect(() => {
    repositories = undefined;
    repositoriesFailed = false;
    void repositoryReload;
    if (!githubId) return;
    let current = true;
    const stop = client.onUpdate(githubRepositories, { workspaceId, publicId: githubId }, result => {
      if (current) { now = Date.now(); repositories = result; repositoriesFailed = false; }
    }, reason => {
      if (!current) return;
      repositories = undefined; repositoriesFailed = true;
      if (errorCode(reason) === 'UNAUTHENTICATED') onUnauthenticated();
    });
    return () => { current = false; stop(); };
  });
  $effect(() => {
    streams = undefined;
    healthFailed = false;
    const publicId = details;
    const cursor = streamPages.at(-1) ?? null;
    void healthReload;
    if (!publicId) return;
    let current = true;
    const stop = client.onUpdate(checkpoints, { workspaceId, publicId, paginationOpts: { cursor, numItems: 10 } }, result => {
      if (current) { now = Date.now(); streams = result; }
    }, reason => {
      if (!current) return;
      streams = undefined; healthFailed = true;
      if (errorCode(reason) === 'UNAUTHENTICATED') onUnauthenticated();
    });
    return () => { current = false; stop(); };
  });

  function showDetails(publicId: string) {
    streamPages = [null];
    details = details === publicId ? undefined : publicId;
  }
  function ask(row: Connection, action: Confirmation['action'], opener: HTMLButtonElement) {
    returnFocus = opener;
    error = notice = '';
    confirmation = { action, publicId: row.publicId, revision: row.revision };
  }
  function rowBlocked(row: Connection) {
    return blocked || (acknowledged?.publicId === row.publicId && row.revision < acknowledged.revision);
  }
  function cancel() {
    confirmation = undefined;
    void tick().then(() => returnFocus?.focus());
  }
  function closeFilters(saved: boolean) {
    filterTarget = undefined;
    filtersDirty = false;
    notice = saved ? 'Import filters saved.' : '';
    void tick().then(() => (filterOpener?.isConnected ? filterOpener : heading).focus());
  }
  function closeConsent(saved: boolean) {
    consentOpen = consentDirty = false;
    notice = saved ? 'Consent saved. Check the connection for its provider sign-in status.' : '';
    void tick().then(() => (consentOpener && !consentOpener.disabled ? consentOpener : heading).focus());
  }
  function canInspectConsent(row: Connection) {
    return row.state !== 'disconnected' && Object.hasOwn(names, row.provider);
  }
  function closeSavedConsent() {
    savedConsentId = undefined;
    void tick().then(() => (savedConsentOpener?.isConnected && !savedConsentOpener.disabled ? savedConsentOpener : heading).focus());
  }
  function canRefresh(resource: RefreshStatus) {
    return resource.refreshState === 'ready' || (resource.refreshState === 'deferred' && resource.retryAt != null && resource.retryAt <= now);
  }
  function refreshTeam(row: Connection, team: LinearTeam) {
    if (rowBlocked(row) || confirmation || row.publicId !== linearId || !canRefresh(team)) return;
    attempt = { action: 'refreshLinearTeam', args: { workspaceId, publicId: row.publicId, expectedRevision: row.revision,
      teamId: team.teamId, expectedCheckpointRevision: team.checkpointRevision, operationId: crypto.randomUUID() } };
    void submit();
  }
  function canAdvance(calendar: OutlookCalendar) {
    return canRefresh(calendar) && calendar.savedWindow && !calendar.hasMore && !calendar.recovery && !calendar.nextWindow &&
      (calendar.canAdvanceWindow || (calendar.advanceAvailableAt !== undefined && now >= calendar.advanceAvailableAt));
  }
  function utcTime(instant: number) {
    return new Date(instant).toISOString().replace('T', ' ').replace(/(?:\.000)?Z$/, '');
  }
  function canSchedule(resource: RefreshStatus) {
    return resource.refreshState !== 'unavailable' && resource.refreshState !== 'exhausted';
  }
  function cadenceTarget(resource: ScheduledResource) {
    if ('teamId' in resource) return { action: 'setLinearCadence', connectionId: linearId,
      args: { teamId: resource.teamId }, label: 'Linear team ' + resource.teamId } as const;
    if ('repository' in resource) return { action: 'setGithubCadence', connectionId: githubId,
      args: { repository: resource.repository }, label: 'GitHub repository ' + resource.repository } as const;
    return { action: 'setOutlookCadence', connectionId: outlookId,
      args: { calendarId: resource.calendarId }, label: resource.calendarId } as const;
  }
  function setCadence(row: Connection, resource: ScheduledResource, select: HTMLSelectElement) {
    const interval = intervals.find(({ hours }) => String(hours) === select.value);
    const current = resource.cadence?.intervalHours ?? 0;
    const target = cadenceTarget(resource);
    // Display the last confirmed setting until the server sends the new schedule.
    select.value = String(current);
    if (!interval || rowBlocked(row) || confirmation || row.publicId !== target.connectionId || interval.hours === current) return;
    if (interval.hours && !canSchedule(resource)) return;
    attempt = { action: target.action, args: {
      workspaceId, publicId: row.publicId, expectedRevision: row.revision, operationId: crypto.randomUUID(), ...target.args,
      expectedCheckpointRevision: resource.checkpointRevision, expectedCadenceRevision: resource.cadence?.revision ?? 0, intervalHours: interval.hours } };
    void submit();
  }
  function changeCalendar(row: Connection, calendar: OutlookCalendar, choice: 'refresh'|'advance'|'keep') {
    if (rowBlocked(row) || confirmation || row.publicId !== outlookId) return;
    if (choice === 'keep' ? !calendar.nextWindow : !canRefresh(calendar)) return;
    if (choice === 'advance' && !canAdvance(calendar)) return;
    attempt = { action: choice === 'keep' ? 'cancelOutlookWindow' : 'refreshOutlook',
      args: { workspaceId, publicId: row.publicId, expectedRevision: row.revision,
      operationId: crypto.randomUUID(), calendarId: calendar.calendarId, expectedCheckpointRevision: calendar.checkpointRevision,
      ...(choice === 'advance' && { advanceWindow: true }) } };
    void submit();
  }
  function change(row: Connection, action: Action, stream: Checkpoint | undefined = undefined) {
    if (rowBlocked(row) || (confirmation && confirmation.revision !== row.revision)) return;
    if (action === 'disconnect' && row.publicId === savedConsentId) savedConsentId = undefined;
    confirmation = undefined;
    attempt = { action, calendarRefresh: stream?.state === 'resync_required',
      args: { workspaceId, publicId: row.publicId, expectedRevision: row.revision, operationId: crypto.randomUUID(),
      ...(stream && { checkpointPublicId: stream.publicId, expectedCheckpointRevision: stream.revision }) } };
    void submit();
  }
  async function submit() {
    if (!attempt || disabled || busy) return;
    const { action, args, calendarRefresh } = attempt;
    busy = true; notice = error = '';
    try {
      const receipt: { revision: number } = await client.mutation(makeFunctionReference<'mutation'>('connections:' + action), args);
      if (!alive) return;
      acknowledged = { publicId: args.publicId, revision: receipt.revision };
      attempt = undefined;
      notice = calendarRefresh ? 'Retry limit reset. Outlook can try another complete calendar refresh.' : succeeded[action];
    } catch (reason) {
      if (!alive) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') { onUnauthenticated(); return; }
      if (code) {
        attempt = undefined;
        error = 'Change rejected. Review the current connection and sync status.';
      } else error = 'The last change is unconfirmed. Retry to check its result.';
    } finally {
      if (alive) {
        busy = false;
        await tick();
        heading?.focus();
      }
    }
  }
</script>

{#snippet automaticRefresh(row: Connection, resource: ScheduledResource)}
  <label>Automatic refresh
    <select aria-label={'Automatic refresh for ' + cadenceTarget(resource).label}
      value={String(resource.cadence?.intervalHours ?? 0)}
      disabled={rowBlocked(row) || !!confirmation || (!canSchedule(resource) && !resource.cadence?.intervalHours)}
      onchange={e => setCadence(row, resource, e.currentTarget)}>
      {#each intervals.filter(interval => interval.hours !== 0.25 || 'repository' in resource) as interval (interval.hours)}
        <option value={String(interval.hours)} disabled={interval.hours !== 0 && !canSchedule(resource)}>{interval.label}</option>
      {/each}
    </select>
  </label>
  {#if resource.cadence?.intervalHours && resource.cadence.nextAt !== undefined}
    {@const deferred = page?.automaticImportsDeferred || resource.cadence.usageDeferred}
    {#if deferred}
      <p>Automatic refresh deferred to reduce deployment usage.</p>
    {/if}
    <p>{deferred ? 'Next automatic check' : 'Next automatic refresh'} ·
      <time datetime={new Date(resource.cadence.nextAt).toISOString()}>{date.format(resource.cadence.nextAt)}</time></p>
  {:else if resource.cadence?.stopReason === 'read_failed'}
    {#if 'teamId' in resource}
      <p>Automatic refresh stopped because the scheduled read failed. Choose an interval to restart automatic refresh for this team.</p>
    {:else if 'repository' in resource}
      <p>Automatic refresh stopped after a failed read. Choose an interval to restart it for this repository.</p>
    {:else}
      <p>Automatic refresh stopped because the scheduled read failed. Use Refresh calendar to retry manually, or choose an interval to restart automatic refresh.</p>
    {/if}
  {/if}
{/snippet}

<section class="k-settings-section" aria-labelledby="integrations-heading">
  <div class="k-settings-row k-settings-head">
    <div class="k-settings-row-text">
      <h2 class="k-settings-title" id="integrations-heading" bind:this={heading} tabindex="-1">Integrations</h2>
      <p class="k-settings-desc">Linear, Outlook, GitHub and Google Calendar connections. Stored credentials are never shown here.</p>
    </div>
    {#if page && !loadFailed && !consentOpen && !quickOpen}
      <div class="k-settings-row-control">
        <!-- With a one-step connect on offer, the form is the longer way round (Outlook, a GitHub App, hand-picked teams). -->
        <button class:k-primary={!quickProviders.length} bind:this={consentOpener} disabled={blocked || !!confirmation}
          onclick={() => { error = notice = ''; consentOpen = true; }}><Icon name="plus" />Add connection</button>
      </div>
    {/if}
  </div>
  <div class="k-settings-body">
  {#if page?.automaticImportsDeferred}
    <div role="status">
      <p>Automatic provider refreshes are on hold to reduce deployment usage.</p>
      <p>You can still refresh a source manually within its retry limits. Automatic refresh resumes at the next eligible check after the operator lifts the hold.</p>
    </div>
  {/if}
  {#if error}<p role="alert">{error}</p>{/if}
  {#if notice}<p role="status">{notice}</p>{/if}
  {#if consentOpen}
    <ConnectionConsent {client} {workspaceId} {workspaceName} {workspacePublicId} {disabled} authorized={!!page && !loadFailed} {onUnauthenticated}
      onDirtyChange={dirty => consentDirty = dirty} onClose={closeConsent} />
  {/if}
  {#if page && !loadFailed && !consentOpen && quickProviders.length}
    <!-- Linear and GitHub connect from one pasted key; a provider that already has a connection is managed in its row. -->
    <div class="controls quick-connect">
      {#each quickProviders as quick (quick)}
        {#if !quickOpen || quickOpen === quick}
          <QuickConnect {client} {workspaceId} provider={quick} primary disabled={blocked || !!confirmation} {onUnauthenticated}
            onOpenChange={open => { quickOpen = open ? quick : undefined; if (open) error = notice = ''; }}
            onConnected={message => { error = ''; notice = message; }} />
        {/if}
      {/each}
    </div>
  {/if}
  {#if attempt && !busy}<button onclick={submit} {disabled}>Retry change</button>{/if}
  {#if loadFailed}
    <p role="alert">Connection status unavailable.</p><button onclick={() => reload++}>Reload connections</button>
  {:else if !page}
    <p role="status">Loading connections…</p>
  {/if}
  </div>
  {#if page && !loadFailed}
    {#each page.page as row (row.publicId)}
      {@const signInProvider = row.provider === 'linear' && row.requestedScopes.includes('read') ? 'linear' :
        row.provider === 'outlook' && row.requestedScopes.includes('Calendars.ReadBasic') ? 'outlook' :
        row.provider === 'github' && row.requestedScopes.includes('pull_requests:read') ? 'github' : undefined}
      {@const needsSignIn = signInProvider &&
        (row.state === 'reauthorization_required' || (row.state === 'active' && !row.grantedScopes.length))}
      <article class="k-settings-item" hidden={provider !== undefined && kind(row) !== provider}>
        <div class="k-settings-item-head">
          <div>
            <h3 class="k-settings-title"><span class="provider" aria-hidden="true"><Icon name={providerIcons[row.provider] ?? 'link'} /></span>{names[kind(row)] ?? 'Provider'} · {row.publicId.slice(-8)}</h3>
            {#if row.state !== 'disconnected' && row.provider !== 'ical'}
              <p class="k-settings-meta">{row.resourceCount} selected {row.resourceCount === 1 ? 'resource' : 'resources'} · {row.metadataPolicy === 'busy_only' ? 'Busy time only' : 'Minimal metadata'}</p>
              {#if row.grantedScopes.length}<p class="k-settings-meta">Granted scopes · {row.grantedScopes.join(', ')}</p>
              {:else if row.requestedScopes.length}<p class="k-settings-meta">Requested scopes · {row.requestedScopes.join(', ')}</p>{/if}
            {/if}
          </div>
          <StatusPill tone={needsSignIn ? 'warning' : stateTones[row.state]}
            label={needsSignIn ? states.reauthorization_required : states[row.state]} />
        </div>
        {#if needsSignIn && signInProvider === 'outlook'}
          <p id={'identity-' + row.publicId}>Microsoft uses OpenID and profile to verify your mailbox identity. Calendars.ReadBasic is the only Microsoft Graph permission requested.</p>
        {:else if needsSignIn && signInProvider === 'github'}
          <p id={'identity-' + row.publicId}>Connect with a personal access token for the saved GitHub username, or, if you saved a GitHub App installation ID, sign in as a repository administrator to verify that the installation can read pull requests{row.requestedScopes.includes('checks:read') ? ' and checks' : ''} in the selected repositories. Klaxon keeps this read access while the connection is active. Disconnect in Settings to stop it.</p>
        {/if}
        {#if row.provider === 'ical' && row.state !== 'disconnected'}
          <CalendarFeedStatus {client} {workspaceId} publicId={row.publicId} disabled={rowBlocked(row) || !!confirmation} {onUnauthenticated} />
        {/if}
        <div class="controls">
          {#if needsSignIn && signInProvider}
            {#key row.revision}
              <ProviderSignIn {client} {workspaceId} publicId={row.publicId} provider={signInProvider} revision={row.revision}
                disabled={rowBlocked(row) || !!confirmation} {onUnauthenticated} />
              {#if signInProvider === 'linear'}
                <LinearApiKey {client} {workspaceId} publicId={row.publicId} revision={row.revision}
                  disabled={rowBlocked(row) || !!confirmation} {onUnauthenticated} />
              {:else if signInProvider === 'github'}
                <GithubToken {client} {workspaceId} publicId={row.publicId} revision={row.revision}
                  checks={row.requestedScopes.includes('checks:read')} disabled={rowBlocked(row) || !!confirmation} {onUnauthenticated} />
              {/if}
            {/key}
          {/if}
          {#if canInspectConsent(row)}
            <button aria-expanded={savedConsentId === row.publicId} aria-controls={savedConsentId === row.publicId ? 'saved-connection-consent' : undefined}
              disabled={disabled || !!confirmation || (attempt?.action === 'disconnect' && attempt.args.publicId === row.publicId) ||
                (acknowledged?.publicId === row.publicId && row.revision < acknowledged.revision)}
              onclick={e => { savedConsentOpener = e.currentTarget; savedConsentId = savedConsentId === row.publicId ? undefined : row.publicId; }}>Review saved consent</button>
          {/if}
          {#if row.provider !== 'ical'}
            <button aria-expanded={details === row.publicId} disabled={!!confirmation || webhookDirty} onclick={() => showDetails(row.publicId)}>Sync details</button>
          {/if}
          {#if row.provider === 'linear' && (row.state === 'active' || row.state === 'paused')}
            <button disabled={rowBlocked(row) || !!confirmation} onclick={e => {
              filterOpener = e.currentTarget; filterTarget = row.publicId; error = notice = '';
            }}>Edit import filters</button>
          {/if}
          {#if row.state === 'active'}<button disabled={rowBlocked(row) || !!confirmation} onclick={() => change(row, 'pause')}>Pause</button>{/if}
          {#if row.state === 'paused'}<button disabled={rowBlocked(row) || !!confirmation} onclick={() => change(row, 'resume')}>Resume</button>{/if}
          {#if row.state !== 'disconnected'}
            <button disabled={rowBlocked(row) || !!confirmation} onclick={e => ask(row, 'disconnect', e.currentTarget)}>Disconnect</button>
          {:else if !row.purgeComplete}
            <button disabled={rowBlocked(row) || !!confirmation} onclick={e => ask(row, 'purgePage', e.currentTarget)}>Remove imported metadata</button>
          {/if}
        </div>
        {#if row.provider === 'linear' && (row.state === 'active' || row.state === 'paused') && row.grantedScopes.includes('read')}
          <LinearStatusSync {client} {workspaceId} publicId={row.publicId} disabled={rowBlocked(row) || !!confirmation} {onUnauthenticated} />
        {/if}
        {#if !disabled && canInspectConsent(row) && savedConsentId === row.publicId}
          <SavedConnectionConsent {client} {workspaceId} publicId={row.publicId} provider={row.provider}
            onClose={closeSavedConsent} {onUnauthenticated} />
        {/if}
        {#if row.state === 'disconnected' && row.purgeComplete}<p>Imported metadata removed.</p>{/if}
        {#if confirmation?.publicId === row.publicId}
          {@const action = confirmation.action}
          <div class="k-settings-callout">
            <p>{action === 'disconnect' ? 'Disconnecting stops sync and removes the stored credential. Imported metadata stays available for separate removal.' :
                'Remove the next batch of imported metadata? This removes cached provider records and managed links. Tasks remain, and unchanged imported titles are cleared.'}</p>
            <div class="controls">
              <button disabled={blocked} onclick={() => change(row, action)}>{action === 'disconnect' ? 'Confirm disconnect' : 'Confirm removal'}</button>
              <button onclick={cancel}>Cancel</button>
            </div>
          </div>
        {/if}
        {#if details === row.publicId}
          {#if linearId === row.publicId}
            {#if teamsFailed}
              <p role="alert">Selected Linear teams unavailable.</p><button onclick={() => teamReload++}>Reload selected teams</button>
            {:else if !teams}
              <p role="status">Loading selected teams…</p>
            {:else}
              {#if teams.length}<p>Each automatic refresh imports one page of assigned issues, even when the planner is closed. You can also refresh a team manually.</p>{/if}
              {#each teams as team (team.teamId)}
                <div class="stream" role="group" aria-label={'Linear team ' + team.teamId}>
                  <strong>{team.teamId}</strong>
                  {@render automaticRefresh(row, team)}
                  <p>Last successful page ·
                    {#if team.lastSuccessAt != null}<time datetime={new Date(team.lastSuccessAt).toISOString()}>{date.format(team.lastSuccessAt)}</time>
                    {:else}None recorded{/if}
                  </p>
                  <p>Last complete team scan ·
                    {#if team.lastCompleteScanAt != null}<time datetime={new Date(team.lastCompleteScanAt).toISOString()}>{date.format(team.lastCompleteScanAt)}</time>
                    {:else}Not yet confirmed{/if}
                  </p>
                  {#if team.hasNextPage}<p>Next page pending. Progress saved.</p>{/if}
                  {#if canRefresh(team)}
                    <button aria-label={(team.hasNextPage ? 'Load next page for Linear team ' : 'Refresh Linear team ') + team.teamId}
                      disabled={rowBlocked(row) || !!confirmation} onclick={() => refreshTeam(row, team)}>
                      {team.hasNextPage ? 'Load next page' : 'Refresh Linear team'}
                    </button>
                  {:else if team.refreshState === 'queued'}<p>Refresh queued.</p>
                  {:else if team.refreshState === 'exhausted'}<p>Refresh retries exhausted. Reset the retry limit in sync history, then choose an interval to restart automatic refresh.</p>
                  {:else if team.refreshState === 'deferred'}
                    {#if team.retryAt != null}<p>Refresh available after <time datetime={new Date(team.retryAt).toISOString()}>{date.format(team.retryAt)}</time>.</p>
                    {:else}<p>Waiting to retry refresh.</p>{/if}
                  {:else}<p>Refresh unavailable for this team.</p>{/if}
                </div>
              {:else}<p>No teams selected.</p>{/each}
              {#if teams.length && row.resourceCount && row.requestedScopes.includes('read') && row.grantedScopes.includes('read') &&
                !editingConnection && !confirmation && !(acknowledged?.publicId === row.publicId && row.revision < acknowledged.revision)}
                <LinearIssueWebhook {client} {workspaceId} publicId={row.publicId} revision={row.revision} {onUnauthenticated}
                  onDirtyChange={dirty => webhookDirty = dirty} />
              {/if}
            {/if}
          {/if}
          {#if githubId === row.publicId}
            {#if repositoriesFailed}
              <p role="alert">Selected GitHub repositories unavailable.</p><button onclick={() => repositoryReload++}>Reload selected repositories</button>
            {:else if !repositories}
              <p role="status">Loading selected repositories…</p>
            {:else}
              {#if repositories.length}<p>Linked pull requests are checked with GitHub when you open Pull requests.</p>{/if}
              {#each repositories as repo (repo.repository)}
                <div class="stream" role="group" aria-label={'GitHub repository ' + repo.repository}>
                  <strong>{repo.repository}</strong>
                  {#if repo.refreshState === 'cooldown' && (repo.retryAt == null || repo.retryAt > now)}
                    <p>GitHub rate limit reached.{#if repo.retryAt != null} Refresh available after <time datetime={new Date(repo.retryAt).toISOString()}>{date.format(repo.retryAt)}</time>.{/if}</p>
                  {:else if repo.refreshState === 'unavailable'}
                    <p>Refresh unavailable for this repository.</p>
                  {/if}
                </div>
              {:else}<p>No repositories selected.</p>{/each}
            {/if}
          {/if}
          {#if canInspectConsent(row) && row.provider === 'github' && row.state === 'paused'}
            <p>Pull requests are not checked while GitHub is paused.</p>
          {:else if canInspectConsent(row) && row.state === 'paused'}
            <p>Automatic refresh is off. Choose an interval again after resuming.</p>
          {:else if canInspectConsent(row) && row.provider === 'github' && row.state === 'reauthorization_required'}
            <p>Pull requests are not checked until GitHub is reconnected.</p>
          {:else if canInspectConsent(row) && row.state === 'reauthorization_required'}
            <p>Automatic refresh is off. Choose an interval again after reconnecting.</p>
          {/if}
          {#if outlookId === row.publicId}
            {#if calendarsFailed}
              <p role="alert">Selected Outlook calendars unavailable.</p>
              <button onclick={() => calendarReload++}>Reload selected calendars</button>
            {:else if !calendars}
              <p role="status">Loading selected calendars…</p>
            {:else}
              {#if calendars.length}<p>Each interval refreshes the upcoming seven days, even when the planner is closed. When Microsoft access expires, sign in again and choose an interval to resume.</p>{/if}
              {#each calendars as calendar (calendar.calendarId)}
                <div class="stream">
                  <strong>{calendar.calendarId}</strong>
                  {@render automaticRefresh(row, calendar)}
                  {#if calendar.savedWindow}
                    <p>Saved window in UTC from {utcTime(calendar.savedWindow.startAt)} up to but excluding {utcTime(calendar.savedWindow.endAt)}.</p>
                  {/if}
                  {#if calendar.nextWindow}
                    <p>Upcoming window in UTC from {utcTime(calendar.nextWindow.startAt)} up to but excluding {utcTime(calendar.nextWindow.endAt)}. Choose Keep saved week to cancel this change. The existing retry delay and limit still apply.</p>
                    {#if calendar.cadence?.intervalHours}<p>Keeping this week pauses automatic date changes until midnight in your planner time zone.</p>{/if}
                  {/if}
                  {#if calendar.refreshState === 'queued'}<p>Refresh queued.</p>
                  {:else if calendar.refreshState === 'exhausted'}<p>Refresh retries exhausted. Reset the retry limit in sync history. To restart automatic refresh, choose an interval after the reset.</p>
                  {:else if calendar.refreshState === 'unavailable'}<p>Refresh unavailable for this calendar.</p>
                  {:else if !canRefresh(calendar)}<p>Refresh available after {calendar.retryAt === null ? 'the retry delay' : date.format(calendar.retryAt)}.</p>
                  {:else}
                    {#if calendar.lastRefreshFailed && !calendar.cadence?.stopReason}<p>The previous refresh failed. Try again.</p>{/if}
                    {#if calendar.nextWindow}<p>Refresh this calendar to resume the upcoming week.</p>
                    {:else if calendar.recovery}<p>Run a complete refresh of the saved calendar window.</p>
                    {:else if calendar.checkpointRevision === 0}<p>The first refresh reads seven calendar days starting today in your planner time zone.</p>
                    {:else if calendar.hasMore}<p>More meetings remain. Refresh to read the next page.</p>
                    {:else}<p>Refresh from the saved sync position.</p>{/if}
                  {/if}
                  <div class="controls">
                    <button aria-label={'Refresh calendar ' + calendar.calendarId} disabled={rowBlocked(row) || !!confirmation || !canRefresh(calendar)}
                      onclick={() => changeCalendar(row, calendar, 'refresh')}>Refresh calendar</button>
                    {#if canAdvance(calendar)}
                      <button aria-label={'Refresh upcoming week ' + calendar.calendarId} disabled={rowBlocked(row) || !!confirmation}
                        onclick={() => changeCalendar(row, calendar, 'advance')}>Refresh upcoming week</button>
                    {:else if calendar.nextWindow}
                      <button aria-label={'Keep saved week ' + calendar.calendarId} disabled={rowBlocked(row) || !!confirmation}
                        onclick={() => changeCalendar(row, calendar, 'keep')}>Keep saved week</button>
                    {/if}
                  </div>
                </div>
              {:else}<p>No calendars selected.</p>{/each}
            {/if}
          {/if}
          {#if healthFailed}<p role="alert">Sync status unavailable.</p><button onclick={() => healthReload++}>Reload sync status</button>
          {:else if !streams}<p role="status">Loading sync status…</p>
          {:else}
            {#each streams.page as stream (stream.publicId)}
              {@const refreshExhausted = stream.state === 'resync_required' && stream.retryExhausted === true}
              {@const calendar = calendars?.find(item => item.checkpointPublicId === stream.publicId)}
              <div class="stream" role="group" aria-labelledby={'sync-stream-' + stream.publicId}>
                <strong id={'sync-stream-' + stream.publicId}>{calendar ? 'Sync history for ' + calendar.calendarId : 'Sync stream · ' + stream.publicId.slice(-8)}</strong>
                <p>{healthStates[stream.state]}</p>
                {#if stream.state === 'resync_required'}
                  <p>Outlook’s saved sync position expired. Your last confirmed meetings stay visible until a complete calendar refresh finishes.</p>
                {/if}
                <p>Last successful sync · {stream.lastSuccessAt === null ? 'None recorded' : date.format(stream.lastSuccessAt)}</p>
                {#if stream.hasError}<p>Last sync error · {stream.lastErrorAt === null ? 'Time unavailable' : date.format(stream.lastErrorAt)}</p>{/if}
                {#if (stream.state !== 'resync_required' || refreshExhausted) && stream.retryAt !== null}<p>Retry available · {date.format(stream.retryAt)}</p>{/if}
                {#if (stream.state === 'exhausted' || refreshExhausted) && row.state === 'active'}
                  {#if refreshExhausted}<p>Refresh attempts are exhausted. Reset the retry limit to allow another complete calendar refresh.</p>{/if}
                  <button disabled={rowBlocked(row) || !!confirmation || (stream.retryAt !== null && stream.retryAt > now)}
                    onclick={() => change(row, 'retry', stream)}>Reset retry limit</button>
                {/if}
              </div>
            {:else}<p>No sync history on this page.</p>{/each}
            <div class="controls">
              {#if streamPages.length > 1}<button onclick={() => streamPages = streamPages.slice(0, -1)}>Previous streams</button>{/if}
              {#if !streams.isDone}<button onclick={() => { if (streams) streamPages = [...streamPages, streams.continueCursor]; }}>Next streams</button>{/if}
            </div>
          {/if}
        {/if}
      </article>
    {:else}<p class="k-settings-item empty">No connections on this page.</p>{/each}
    {#if provider && page.page.length && !page.page.some(row => kind(row) === provider)}
      <p class="k-settings-item empty">No {names[provider]} connections on this page.</p>
    {/if}
    {#if pages.length > 1 || !page.isDone}
      <div class="controls pages">
        {#if pages.length > 1}<button disabled={blocked || !!confirmation} onclick={() => pages = pages.slice(0, -1)}>Previous connections</button>{/if}
        {#if !page.isDone}<button disabled={blocked || !!confirmation} onclick={() => { if (page) pages = [...pages, page.continueCursor]; }}>Next connections</button>{/if}
      </div>
    {/if}
  {/if}
  {#if filterTarget}
    <div class="k-settings-body filters" hidden={provider !== undefined && provider !== 'linear'}>
      {#key filterTarget}
        <LinearFilters {client} {workspaceId} publicId={filterTarget} {disabled} {onUnauthenticated}
          onDirtyChange={dirty => filtersDirty = dirty} onClose={closeFilters} />
      {/key}
    </div>
  {/if}
</section>

<style>
  article, .stream { display: grid; gap: .5rem; }
  article[hidden], .filters[hidden] { display: none; }
  article > p, article > div > p { color: var(--planner-text-secondary, #515567); font-size: 12.5px; }
  p, h3 { margin: 0; }
  .stream {
    padding: .7rem .85rem;
    border: 1px solid var(--planner-border, #e0e2e9);
    border-radius: var(--planner-radius, 7px);
    overflow-wrap: anywhere;
    color: var(--planner-text-secondary, #515567);
    font-size: 12.5px;
  }
  .stream strong { color: var(--planner-text, #252631); font-size: 12.5px; }
  .controls { display: flex; gap: .5rem; flex-wrap: wrap; align-items: center; }
  .pages { padding: 12px 16px; border-block-start: 1px solid var(--planner-border, #e0e2e9); }
  .empty { color: var(--planner-text-muted, #666979); font-size: 13px; }
  .filters { padding-block-start: 14px; border-block-start: 1px solid var(--planner-border, #e0e2e9); }
  .provider {
    display: inline-grid;
    place-items: center;
    inline-size: 26px;
    block-size: 26px;
    flex: none;
    border: 1px solid var(--planner-border, #e0e2e9);
    border-radius: 7px;
    color: var(--planner-text-secondary, #515567);
  }
  .provider :global(.k-icon) { inline-size: 15px; block-size: 15px; }
  article :global(.k-settings-meta) { margin-inline-start: 34px; }
  button, select { width: fit-content; max-width: 100%; }
</style>
