<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onDestroy, tick, untrack } from 'svelte';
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
  import LinearImportSummary from './LinearImportSummary.svelte';
  import GithubDiscovery, { type DiscoveryRepository } from './GithubDiscovery.svelte';
  import ConfirmSheet from './ConfirmSheet.svelte';
  import { backLayer } from '../ui/back-layer.svelte';
  import { watchQuery } from '../watch-query';
  import './ks.css';
  import './settings.css';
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
  type LinearTeam = RefreshStatus & { teamId: string; name?: string; checkpointRevision: number; hasNextPage: boolean;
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
  type Feed = { publicId: string; state: string; label?: string; lastSuccessAt: number | null; lastError: string | null };
  const feedStatus = makeFunctionReference<'query', { workspaceId: string }, Feed[]>('calendarFeed:status');
  const names: Record<string, string> = { linear: 'Linear', outlook: 'Outlook calendar', github: 'GitHub', ical: 'Google Calendar' };
  const states = { active: 'Connected', paused: 'Paused', reauthorization_required: 'Sign-in required', disconnected: 'Disconnected' };
  const stateTones = { active: 'success', paused: 'muted', reauthorization_required: 'warning', disconnected: 'muted' } as const;
  /** What Disconnect deletes, by provider. */
  const secrets: Record<string, string> = { linear: 'key', github: 'token', outlook: 'sign-in', ical: 'calendar link' };
  const groups = [{ label: 'Work', kinds: ['linear', 'github'] }, { label: 'Calendars', kinds: ['ical', 'outlook'] }] as const;
  const quickCopy = {
    linear: { name: 'Linear', how: 'Paste one API key' }, github: { name: 'GitHub', how: 'Paste one access token' },
    google: { name: 'Google Calendar', how: 'Paste your calendar’s secret address' },
    outlook: { name: 'Outlook calendar', how: 'Paste your calendar’s published link' },
  } as const;
  const providerIcons: Record<string, IconName> = { linear: 'layers', outlook: 'calendar', github: 'pullrequest', ical: 'calendar' };
  const succeeded = { pause: 'Connection paused.', resume: 'Connection resumed.', retry: 'Retry limit reset. The saved sync position was preserved.',
    disconnect: 'Connection disconnected.', purgePage: 'Metadata removal batch processed.', refreshLinearTeam: 'Team refresh requested.',
    refreshOutlook: 'Calendar refresh requested.', setLinearCadence: 'Automatic refresh updated.', setGithubCadence: 'Automatic refresh updated.',
    cancelOutlookWindow: 'Saved week retained. The existing retry delay and limit still apply.', setOutlookCadence: 'Automatic refresh updated.' };
  const healthStates = { ready: 'Ready', exhausted: 'Retries exhausted', deferred: 'Waiting to retry',
    resync_required: 'Calendar refresh required' };
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
  let { client, workspaceId, workspaceName, workspacePublicId, disabled, home = 0, onOpenChange, onDirtyChange, onUnauthenticated }: {
    client: ConvexClient; workspaceId: string; workspaceName: string; workspacePublicId: string; disabled: boolean;
    /** Changes when Settings asks for the list of connections again (its own Connections item was chosen). */
    home?: number;
    /** True while one connection, or a way to connect, is open in place of the list: it draws its own title and way back. */
    onOpenChange?: (open: boolean) => void;
    onDirtyChange: (dirty: boolean) => void; onUnauthenticated: () => void;
  } = $props();
  let feeds = $state.raw<Feed[]>();
  /** What "Find my pull requests" last did in each repository. */
  let discovery = $state.raw<DiscoveryRepository[]>();
  /** A page inside the open connection. */
  let sub = $state<'access' | 'history'>();
  let quickBusy = $state(false);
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
    !page?.page.some(row => quickMade(candidate, row) && row.state !== 'disconnected')));
  let busy = $state(false), notice = $state(''), error = $state('');
  let heading = $state<HTMLHeadingElement>();
  let root = $state<HTMLElement>();
  const open = $derived(page?.page.find(row => row.publicId === details));
  const nested = $derived(!!details || !!quickOpen || consentOpen);
  /** Something typed or sent that leaving the page would lose. */
  const held = $derived(busy || quickBusy || filtersDirty || webhookDirty || consentDirty);
  $effect(() => onOpenChange?.(nested));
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
  if (recoverTarget) details = filterTarget = recoverTarget;
  if (recovered) {
    attempt = recovered;
    error = 'The last change is unconfirmed. Retry to check its result.';
  }
  onDestroy(() => { alive = false; });
  $effect(() => onDirtyChange(Boolean(attempt || confirmation || filtersDirty || consentDirty || webhookDirty)));
  $effect(() => { if (disabled && sub === 'access') sub = undefined; });
  // Settings asked for the list again.
  let homeSeen = untrack(() => home);
  $effect(() => {
    if (home === homeSeen) return;
    homeSeen = home;
    untrack(() => { if (!held && !confirmation) { details = sub = quickOpen = filterTarget = undefined; if (consentOpen) consentOpen = false; } });
  });
  // The back button leaves a page inside the connection first, then the connection. A question asked over the page has
  // its own layer above these, so it closes first and the page stays.
  // While something typed here is unsaved these step aside: back then reaches the Settings list and the draft stays behind it.
  backLayer(() => nested && !held, leave);
  backLayer(() => !!details && !!sub && !held, () => { const from = sub; sub = undefined; focusAfter(`[data-open="${from}"]`); });
  $effect(() => {
    if (!page?.page.some(row => row.provider === 'ical' && row.state !== 'disconnected')) { feeds = undefined; return; }
    return watchQuery(client, feedStatus, { workspaceId }, rows => { feeds = rows; }, reason => {
      if (errorCode(reason) === 'UNAUTHENTICATED') onUnauthenticated();
    });
  });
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
    page = undefined;
    loadFailed = false;
    let current = true;
    const stop = client.onUpdate(connections, { workspaceId, paginationOpts: { cursor, numItems: 10 } }, result => {
      if (!current) return;
      page = result;
      if (!result.page.some(row => row.publicId === details)) details = sub = undefined;
      if (confirmation && !result.page.some(row => row.publicId === confirmation?.publicId && row.revision === confirmation.revision)) {
        confirmation = undefined;
        error = 'The connection changed. Review its current status.';
      }
    }, reason => {
      if (!current) return;
      page = undefined; details = sub = undefined; confirmation = undefined; loadFailed = true;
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

  /** Puts focus on the title of the page now showing, or on the row that leads back to where it was. */
  function focusAfter(selector: string | undefined = undefined) {
    void tick().then(() => ((selector ? root?.querySelector<HTMLElement>(selector) : undefined) ?? heading
      ?? document.getElementById('settings-heading'))?.focus());
  }
  function showDetails(publicId: string) {
    streamPages = [null];
    sub = undefined;
    error = notice = '';
    details = publicId;
    focusAfter();
  }
  /** One step back: from a page inside a connection to the connection, and from there to the list. */
  function back() {
    if (held || confirmation) return;
    if (sub) { const from = sub; sub = undefined; focusAfter(`[data-open="${from}"]`); return; }
    if (filterTarget) { closeFilters(false); return; }
    if (quickOpen) { const from = quickOpen; quickOpen = undefined; error = ''; focusAfter(`[data-connect="${from}"]`); return; }
    if (consentOpen) { closeConsent(false); return; }
    const from = details;
    details = undefined;
    focusAfter(`[data-connection-id="${from}"]`);
  }
  /** Back to the list, whatever is open: what the phone's back button does. */
  function leave() {
    const from = details ? `[data-connection-id="${details}"]` : quickOpen ? `[data-connect="${quickOpen}"]` : '[data-connect="other"]';
    details = sub = quickOpen = filterTarget = undefined;
    filtersDirty = consentOpen = consentDirty = false;
    focusAfter(from);
  }
  function when(instant: number) {
    return new Date(instant).toDateString() === new Date(now).toDateString() ? clock.format(instant) : date.format(instant);
  }
  function count(value: number, one: string, many: string) { return `${value} ${value === 1 ? one : many}`; }
  function signIn(row: Connection) {
    return row.provider === 'linear' && row.requestedScopes.includes('read') ? 'linear' :
      row.provider === 'outlook' && row.requestedScopes.includes('Calendars.ReadBasic') ? 'outlook' :
      row.provider === 'github' && row.requestedScopes.includes('pull_requests:read') ? 'github' : undefined;
  }
  function needsSignIn(row: Connection) {
    return !!signIn(row) && (row.state === 'reauthorization_required' || (row.state === 'active' && !row.grantedScopes.length));
  }
  /** The connection's name; its last characters too, when another of the same kind is listed. */
  function title(row: Connection) {
    const name = names[kind(row)] ?? 'Provider';
    const twin = page?.page.some(other => other !== row && kind(other) === kind(row) && (other.state === 'disconnected') === (row.state === 'disconnected'));
    return twin ? `${name} · ${row.publicId.slice(-8)}` : name;
  }
  function resources(row: Connection) {
    return row.provider === 'linear' ? count(row.resourceCount, 'team', 'teams')
      : row.provider === 'github' ? count(row.resourceCount, 'repository', 'repositories')
      : row.provider === 'outlook' ? count(row.resourceCount, 'calendar', 'calendars') : '';
  }
  /** The one line under a connection in the list. */
  function summary(row: Connection): { text: string; tone: 'success' | 'warning' | 'error' | 'muted' } {
    if (needsSignIn(row)) return { text: ['Needs you to sign in', resources(row)].filter(Boolean).join(' · '), tone: 'warning' };
    const feed = row.provider === 'ical' ? feeds?.find(item => item.publicId === row.publicId) : undefined;
    if (row.state === 'paused') return { text: ['Paused', feed?.label ?? resources(row)].filter(Boolean).join(' · '), tone: 'muted' };
    if (feed?.lastError) return { text: ['Needs attention', feed.label, 'the last read failed'].filter(Boolean).join(' · '), tone: 'warning' };
    if (row.state === 'reauthorization_required') return { text: 'Sign-in required', tone: 'warning' };
    return { text: ['Connected', feed ? feed.label : resources(row), feed?.lastSuccessAt ? 'updated ' + when(feed.lastSuccessAt) : '']
      .filter(Boolean).join(' · '), tone: 'success' };
  }
  function reads(row: Connection) {
    return row.provider === 'linear' ? 'reads issues assigned to you'
      : row.provider === 'github' ? 'reads pull requests' + (row.requestedScopes.includes('checks:read') ? ' and checks' : '')
      : row.provider === 'outlook' ? (row.metadataPolicy === 'busy_only' ? 'reads busy times only' : 'reads your meetings')
      : 'reads your events from a private link';
  }
  function access(row: Connection) {
    return row.provider === 'github' ? 'Read only · pull requests' + (row.requestedScopes.includes('checks:read') ? ' and checks' : '')
      : row.provider === 'outlook' ? 'Read only · ' + (row.metadataPolicy === 'busy_only' ? 'busy time only' : 'event titles and times')
      : row.provider === 'linear' ? 'Titles, links, status, priority and due dates' : 'Read only';
  }
  function historyLine(): { text: string; tone?: 'warning' } {
    if (healthFailed) return { text: 'Unavailable', tone: 'warning' };
    if (!streams) return { text: 'Loading…' };
    const total = streams.page.length, bad = streams.page.filter(stream => stream.state !== 'ready').length;
    if (!total) return { text: 'Nothing recorded yet' };
    return bad ? { text: `${bad} of ${total}${streams.isDone && streamPages.length === 1 ? '' : '+'} ${bad === 1 ? 'needs' : 'need'} attention`, tone: 'warning' }
      : { text: 'All up to date' };
  }
  function teamLine(team: LinearTeam): { text: string; tone?: 'warning' | 'error' } {
    const name = 'team';
    if (team.refreshState === 'exhausted') return { text: 'Retries used up. Reset the retry limit in Sync history, then pick an interval.', tone: 'error' };
    if (team.cadence?.stopReason === 'read_failed') return { text: 'Stopped after a failed read. Pick an interval to start again.', tone: 'warning' };
    if (team.refreshState === 'unavailable') return { text: `Refresh unavailable for this ${name}`, tone: 'warning' };
    const last = team.lastSuccessAt != null ? 'Refreshed ' + when(team.lastSuccessAt) : 'Not refreshed yet';
    if (team.refreshState === 'queued') return { text: `${last} · refresh queued` };
    if (team.refreshState === 'deferred' && !canRefresh(team)) {
      return { text: `${last} · ${team.retryAt != null ? 'can refresh again after ' + when(team.retryAt) : 'waiting to retry'}` };
    }
    const hold = page?.automaticImportsDeferred || team.cadence?.usageDeferred;
    const next = team.cadence?.intervalHours && team.cadence.nextAt !== undefined
      ? (hold ? 'on hold, next check at ' : 'next at ') + when(team.cadence.nextAt) : '';
    return { text: [last, team.hasNextPage ? 'more issues to load' : '', next].filter(Boolean).join(' · ') };
  }
  function repositoryLine(repo: GithubRepository): { text: string; tone?: 'warning' | 'error' } {
    if (repo.refreshState === 'cooldown' && (repo.retryAt == null || repo.retryAt > now)) {
      return { text: 'GitHub rate limit reached.' + (repo.retryAt != null ? ` Try again after ${when(repo.retryAt)}.` : ''), tone: 'warning' };
    }
    if (repo.refreshState === 'unavailable') return { text: 'Klaxon can’t read this repository with the saved token', tone: 'error' };
    const found = discovery?.find(item => item.repository === repo.repository);
    if (!found) return { text: '' };
    if (found.running) return { text: 'Checking now…' };
    const at = found.lastResultAt ? when(found.lastResultAt) : '';
    switch (found.lastResult) {
      case 'success': return { text: [`Checked${at ? ' ' + at : ''}`, found.lastCreated ? count(found.lastCreated, 'pull request', 'pull requests') + ' added' : '']
        .filter(Boolean).join(' · ') };
      case 'rate_limited': return { text: `GitHub rate limit reached${at ? ' at ' + at : ''}. Klaxon tries again next time.`, tone: 'warning' };
      case 'transient': return { text: `GitHub couldn’t be reached${at ? ' at ' + at : ''}. Klaxon tries again next time.`, tone: 'warning' };
      case 'unavailable': return { text: 'Klaxon can’t read this repository with the saved token', tone: 'error' };
      case 'malformed': return { text: 'GitHub’s answer couldn’t be read', tone: 'error' };
      default: return { text: 'Not checked yet' };
    }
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
    void tick().then(() => (filterOpener?.isConnected ? filterOpener : heading)?.focus());
  }
  function closeConsent(saved: boolean) {
    consentOpen = consentDirty = false;
    notice = saved ? 'Consent saved. Check the connection for its provider sign-in status.' : '';
    focusAfter('[data-connect="other"]');
  }
  function canInspectConsent(row: Connection) {
    return row.state !== 'disconnected' && Object.hasOwn(names, row.provider);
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
      args: { teamId: resource.teamId }, label: 'Linear team ' + (resource.name ?? resource.teamId) } as const;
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
    if (action === 'disconnect' && row.publicId === details && sub === 'access') sub = undefined;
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
  <select class="ks-select" aria-label={'Automatic refresh for ' + cadenceTarget(resource).label}
    value={String(resource.cadence?.intervalHours ?? 0)}
    disabled={rowBlocked(row) || !!confirmation || (!canSchedule(resource) && !resource.cadence?.intervalHours)}
    onchange={e => setCadence(row, resource, e.currentTarget)}>
    {#each intervals.filter(interval => interval.hours !== 0.25 || 'repository' in resource) as interval (interval.hours)}
      <option value={String(interval.hours)} disabled={interval.hours !== 0 && !canSchedule(resource)}>{interval.label}</option>
    {/each}
  </select>
{/snippet}

{#snippet messages()}
  {#if error}<p class="ks-callout" data-tone="error" role="alert"><Icon name="alert" /><span>{error}</span></p>{/if}
  {#if notice}<p class="ks-callout" data-tone="info" role="status"><Icon name="check" /><span>{notice}</span></p>{/if}
  {#if attempt && !busy}<button class="ks-btn" onclick={submit} {disabled}>Retry change</button>{/if}
{/snippet}

{#snippet pageHead(label: string, name: string)}
  <button class="ks-back" disabled={held || !!confirmation} onclick={back}><Icon name="left" /><span>{label}</span></button>
  <h1 class="ks-h1" id="settings-heading" tabindex="-1" bind:this={heading}>{name}</h1>
{/snippet}

{#snippet connectionRow(row: Connection)}
  {@const line = summary(row)}
  <li>
    <button class="ks-row" data-connection={kind(row)} data-connection-id={row.publicId} disabled={!!confirmation} onclick={() => showDetails(row.publicId)}>
      <span class="ks-tile" data-kind={kind(row)} aria-hidden="true"><Icon name={providerIcons[row.provider] ?? 'link'} /></span>
      <span class="ks-txt">{title(row)}<span class="ks-sub" data-tone={line.tone}>{line.text}</span></span>
      <Icon name="right" class="ks-chev" />
    </button>
  </li>
{/snippet}

<section class="ks conn" aria-label="Connections" bind:this={root}>
  {#if quickOpen}
    {@render pageHead('Connections', 'Connect ' + quickCopy[quickOpen].name)}
    {#key quickOpen}
      <QuickConnect {client} {workspaceId} provider={quickOpen} disabled={editingConnection || !!confirmation} {onUnauthenticated}
        onBusyChange={value => quickBusy = value}
        onConnected={message => { quickOpen = undefined; error = ''; notice = message; focusAfter(); }} />
    {/key}
  {:else if consentOpen}
    {@render pageHead('Connections', 'Connect another way')}
    <p class="ks-lede">Microsoft sign-in, a GitHub App, or teams you pick by hand</p>
    <div class="k-settings ks-legacy"><div class="ks-card">
      <ConnectionConsent {client} {workspaceId} {workspaceName} {workspacePublicId} {disabled} authorized={!!page && !loadFailed} {onUnauthenticated}
        onDirtyChange={dirty => consentDirty = dirty} onClose={closeConsent} />
    </div></div>
  {:else if open && sub === 'access'}
    {@render pageHead(title(open), 'Access')}
    <p class="ks-lede">{access(open)}</p>
    <div class="ks-list">
      <div class="ks-row"><span class="ks-txt">Selected<span class="ks-sub">{count(open.resourceCount, 'resource', 'resources')} ·
        {open.metadataPolicy === 'busy_only' ? 'Busy time only' : 'Minimal metadata'}</span></span></div>
      {#if open.grantedScopes.length}
        <div class="ks-row"><span class="ks-txt">Granted scopes<span class="ks-sub">{open.grantedScopes.join(', ')}</span></span></div>
      {:else if open.requestedScopes.length}
        <div class="ks-row"><span class="ks-txt">Requested scopes<span class="ks-sub">{open.requestedScopes.join(', ')}</span></span></div>
      {/if}
    </div>
    <p class="ks-note">Stored credentials are never shown here.</p>
    {#if !disabled && canInspectConsent(open)}
      <div class="k-settings ks-legacy"><div class="ks-card">
        <SavedConnectionConsent {client} {workspaceId} publicId={open.publicId} provider={open.provider} onClose={back} {onUnauthenticated} />
      </div></div>
    {/if}
  {:else if open && sub === 'history'}
    {@const row = open}
    {@render pageHead(title(row), 'Sync history')}
    {@render messages()}
    {#if row.publicId === linearId && teams?.length}
      <h2 class="ks-group">Teams</h2>
      <div class="ks-list">
        {#each teams as team (team.teamId)}
          <div class="ks-row"><span class="ks-txt">{team.name ?? team.teamId}
            <span class="ks-sub">Last successful page ·
              {#if team.lastSuccessAt != null}<time datetime={new Date(team.lastSuccessAt).toISOString()}>{date.format(team.lastSuccessAt)}</time>{:else}None recorded{/if}</span>
            <span class="ks-sub">Last complete team scan ·
              {#if team.lastCompleteScanAt != null}<time datetime={new Date(team.lastCompleteScanAt).toISOString()}>{date.format(team.lastCompleteScanAt)}</time>{:else}Not yet confirmed{/if}</span>
          </span></div>
        {/each}
      </div>
    {/if}
    {#if healthFailed}
      <p class="ks-note" role="alert">Sync status unavailable.</p><button class="ks-btn" onclick={() => healthReload++}>Reload sync status</button>
    {:else if !streams}<p class="ks-note" role="status">Loading sync status…</p>
    {:else}
      <h2 class="ks-group">Streams</h2>
      {#if streams.page.length}
        <div class="ks-list">
          {#each streams.page as stream (stream.publicId)}
            {@const refreshExhausted = stream.state === 'resync_required' && stream.retryExhausted === true}
            {@const calendar = calendars?.find(item => item.checkpointPublicId === stream.publicId)}
            <div class="ks-row ks-row-wrap" role="group" aria-labelledby={'sync-stream-' + stream.publicId}>
              <span class="ks-txt">
                <span id={'sync-stream-' + stream.publicId}>{calendar ? 'Sync history for ' + calendar.calendarId : 'Sync stream · ' + stream.publicId.slice(-8)}</span>
                <span class="ks-sub" data-tone={stream.state === 'ready' ? 'success' : 'warning'}>{healthStates[stream.state]}</span>
                {#if stream.state === 'resync_required'}
                  <span class="ks-sub">Outlook’s saved sync position expired. Your last confirmed meetings stay visible until a complete calendar refresh finishes.</span>
                {/if}
                <span class="ks-sub">Last successful sync · {stream.lastSuccessAt === null ? 'None recorded' : date.format(stream.lastSuccessAt)}</span>
                {#if stream.hasError}<span class="ks-sub">Last sync error · {stream.lastErrorAt === null ? 'Time unavailable' : date.format(stream.lastErrorAt)}</span>{/if}
                {#if (stream.state !== 'resync_required' || refreshExhausted) && stream.retryAt !== null}<span class="ks-sub">Retry available · {date.format(stream.retryAt)}</span>{/if}
                {#if refreshExhausted && row.state === 'active'}
                  <span class="ks-sub">Refresh attempts are exhausted. Reset the retry limit to allow another complete calendar refresh.</span>
                {/if}
              </span>
              {#if (stream.state === 'exhausted' || refreshExhausted) && row.state === 'active'}
                <button class="ks-btn" disabled={rowBlocked(row) || !!confirmation || (stream.retryAt !== null && stream.retryAt > now)}
                  onclick={() => change(row, 'retry', stream)}>Reset retry limit</button>
              {/if}
            </div>
          {/each}
        </div>
      {:else}<p class="ks-note">No sync history on this page.</p>{/if}
      {#if streamPages.length > 1 || !streams.isDone}
        <div class="ks-controls">
          {#if streamPages.length > 1}<button class="ks-btn" onclick={() => streamPages = streamPages.slice(0, -1)}>Previous streams</button>{/if}
          {#if !streams.isDone}<button class="ks-btn" onclick={() => { if (streams) streamPages = [...streamPages, streams.continueCursor]; }}>Next streams</button>{/if}
        </div>
      {/if}
    {/if}
  {:else if open}
    {@const row = open}
    {@const signInProvider = signIn(row)}
    {@const waiting = needsSignIn(row)}
    {@const live = row.state !== 'disconnected'}
    {@const tone = waiting ? 'warning' : stateTones[row.state]}
    {@const state = waiting ? 'Needs you to sign in' : states[row.state]}
    <button class="ks-back" disabled={held || !!confirmation} onclick={back}><Icon name="left" /><span>Connections</span></button>
    <header class="ks-headline conn-head">
      <span class="ks-tile" data-kind={kind(row)} aria-hidden="true"><Icon name={providerIcons[row.provider] ?? 'link'} /></span>
      <h1 class="ks-h1" id="settings-heading" tabindex="-1" bind:this={heading}>{title(row)}</h1>
      <span class="ks-pill ks-only-desktop" data-tone={tone}>{state}</span>
      <span class="ks-spacer"></span>
      <div class="ks-controls ks-only-desktop">
        {#if row.state === 'active'}<button class="ks-btn" disabled={rowBlocked(row) || !!confirmation} onclick={() => change(row, 'pause')}>Pause</button>{/if}
        {#if row.state === 'paused'}<button class="ks-btn" disabled={rowBlocked(row) || !!confirmation} onclick={() => change(row, 'resume')}>Resume</button>{/if}
        {#if live}
          <button class="ks-btn ks-btn-danger" disabled={rowBlocked(row) || !!confirmation} onclick={e => ask(row, 'disconnect', e.currentTarget)}>Disconnect</button>
        {:else if !row.purgeComplete}
          <button class="ks-btn" disabled={rowBlocked(row) || !!confirmation} onclick={e => ask(row, 'purgePage', e.currentTarget)}>Remove imported data</button>
        {/if}
      </div>
    </header>
    <p class="ks-lede"><span class="ks-only-phone" data-tone={tone}>{state}</span><span class="ks-only-phone">{' · '}</span>{live ? [resources(row), reads(row)].filter(Boolean).join(' · ')
      : row.purgeComplete ? 'Imported data removed' : 'Its imported data is still stored'}</p>
    {@render messages()}

    {#if waiting && signInProvider}
      <div class="k-settings ks-legacy"><div class="ks-card">
        {#if signInProvider === 'outlook'}
          <p id={'identity-' + row.publicId}>Microsoft uses OpenID and profile to verify your mailbox identity. Calendars.ReadBasic is the only Microsoft Graph permission requested.</p>
        {:else if signInProvider === 'github'}
          <p id={'identity-' + row.publicId}>Connect with a personal access token for the saved GitHub username, or, if you saved a GitHub App installation ID, sign in as a repository administrator to verify that the installation can read pull requests{row.requestedScopes.includes('checks:read') ? ' and checks' : ''} in the selected repositories. Klaxon keeps this read access while the connection is active. Disconnect in Settings to stop it.</p>
        {/if}
        <div class="conn-signin">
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
        </div>
      </div></div>
    {/if}

    {#if row.provider === 'ical' && live}
      <CalendarFeedStatus {client} {workspaceId} publicId={row.publicId} disabled={rowBlocked(row) || !!confirmation} {onUnauthenticated} />
    {/if}

    {#if row.provider === 'linear' && (row.state === 'active' || row.state === 'paused') && row.grantedScopes.includes('read')}
      <LinearStatusSync {client} {workspaceId} publicId={row.publicId} disabled={rowBlocked(row) || !!confirmation} {onUnauthenticated} />
    {/if}

    {#if linearId === row.publicId}
      <h2 class="ks-group">Teams</h2>
      {#if teamsFailed}
        <p class="ks-note" role="alert">Selected Linear teams unavailable.</p><button class="ks-btn" onclick={() => teamReload++}>Reload selected teams</button>
      {:else if !teams}
        <p class="ks-note" role="status">Loading selected teams…</p>
      {:else if teams.length}
        <div class="ks-list">
          {#each teams as team (team.teamId)}
            {@const line = teamLine(team)}
            {@const name = team.name ?? team.teamId}
            <div class="ks-row ks-row-wrap" role="group" aria-label={'Linear team ' + name}>
              <span class="ks-txt">{name}<span class="ks-sub" data-tone={line.tone}>{line.text}</span></span>
              <div class="ks-controls">
                {@render automaticRefresh(row, team)}
                {#if canRefresh(team)}
                  {#if team.hasNextPage}
                    <button class="ks-btn" aria-label={'Load next page for Linear team ' + name}
                      disabled={rowBlocked(row) || !!confirmation} onclick={() => refreshTeam(row, team)}>Load more</button>
                  {:else}
                    <button class="ks-btn ks-btn-icon" aria-label={'Refresh Linear team ' + name} title="Refresh now"
                      disabled={rowBlocked(row) || !!confirmation} onclick={() => refreshTeam(row, team)}><Icon name="refresh" /></button>
                  {/if}
                {/if}
              </div>
            </div>
          {/each}
        </div>
        <p class="ks-note">Klaxon imports issues assigned to you, one page per refresh, even when the app is closed.</p>
      {:else}<p class="ks-note">No teams selected.</p>{/if}
    {/if}

    {#if row.provider === 'linear' && (row.state === 'active' || row.state === 'paused')}
      <h2 class="ks-group">What gets imported
        {#if filterTarget !== row.publicId}
          <button class="ks-btn" aria-label="Edit import filters" disabled={rowBlocked(row) || !!confirmation} onclick={e => {
            filterOpener = e.currentTarget; filterTarget = row.publicId; error = notice = '';
          }}>Edit</button>
        {/if}
      </h2>
      {#if filterTarget === row.publicId}
        <div class="k-settings ks-legacy"><div class="ks-card">
          {#key filterTarget}
            <LinearFilters {client} {workspaceId} publicId={row.publicId} {disabled} {onUnauthenticated}
              onDirtyChange={dirty => filtersDirty = dirty} onClose={closeFilters} />
          {/key}
        </div></div>
      {/if}
      <!-- Kept while the editor is open: both read the same filters, so the editor opens with them already loaded. -->
      <div class="ks-stack" hidden={filterTarget === row.publicId}>
        <LinearImportSummary {client} {workspaceId} publicId={row.publicId} {onUnauthenticated} />
      </div>
    {/if}

    {#if linearId === row.publicId && teams?.length && row.resourceCount && row.requestedScopes.includes('read') && row.grantedScopes.includes('read') &&
      !editingConnection && !confirmation && !(acknowledged?.publicId === row.publicId && row.revision < acknowledged.revision)}
      <LinearIssueWebhook {client} {workspaceId} publicId={row.publicId} revision={row.revision} {onUnauthenticated}
        onDirtyChange={dirty => webhookDirty = dirty} />
    {/if}

    {#if githubId === row.publicId}
      <GithubDiscovery {client} {workspaceId} publicId={row.publicId} revision={row.revision} disabled={rowBlocked(row) || !!confirmation}
        onRepositories={value => discovery = value} {onUnauthenticated} />
      <h2 class="ks-group">Repositories{repositories ? ' · ' + repositories.length : ''}</h2>
      {#if repositoriesFailed}
        <p class="ks-note" role="alert">Selected GitHub repositories unavailable.</p><button class="ks-btn" onclick={() => repositoryReload++}>Reload selected repositories</button>
      {:else if !repositories}
        <p class="ks-note" role="status">Loading selected repositories…</p>
      {:else if repositories.length}
        <div class="ks-list">
          {#each repositories as repo (repo.repository)}
            {@const line = repositoryLine(repo)}
            <div class="ks-row" role="group" aria-label={'GitHub repository ' + repo.repository}>
              <span class="ks-txt"><span class="ks-mono">{repo.repository}</span>
                {#if line.text}<span class="ks-sub" data-tone={line.tone}>{line.text}</span>{/if}</span>
            </div>
          {/each}
        </div>
      {:else}<p class="ks-note">No repositories selected.</p>{/if}
    {/if}

    {#if outlookId === row.publicId}
      <h2 class="ks-group">Calendars</h2>
      {#if calendarsFailed}
        <p class="ks-note" role="alert">Selected Outlook calendars unavailable.</p>
        <button class="ks-btn" onclick={() => calendarReload++}>Reload selected calendars</button>
      {:else if !calendars}
        <p class="ks-note" role="status">Loading selected calendars…</p>
      {:else if calendars.length}
        <div class="ks-list">
          {#each calendars as calendar (calendar.calendarId)}
            {@const hold = page?.automaticImportsDeferred || calendar.cadence?.usageDeferred}
            <div class="ks-row ks-row-wrap" role="group" aria-label={'Outlook calendar ' + calendar.calendarId}>
              <span class="ks-txt">{calendar.calendarId}
                {#if calendar.cadence?.intervalHours && calendar.cadence.nextAt !== undefined}
                  {#if hold}<span class="ks-sub">Automatic refresh deferred to reduce deployment usage.</span>{/if}
                  <span class="ks-sub">{hold ? 'Next automatic check' : 'Next automatic refresh'} ·
                    <time datetime={new Date(calendar.cadence.nextAt).toISOString()}>{date.format(calendar.cadence.nextAt)}</time></span>
                {:else if calendar.cadence?.stopReason === 'read_failed'}
                  <span class="ks-sub ks-warn">Automatic refresh stopped because the scheduled read failed. Use Refresh calendar to retry manually, or choose an interval to restart automatic refresh.</span>
                {/if}
                {#if calendar.savedWindow}
                  <span class="ks-sub">Saved window in UTC from {utcTime(calendar.savedWindow.startAt)} up to but excluding {utcTime(calendar.savedWindow.endAt)}.</span>
                {/if}
                {#if calendar.nextWindow}
                  <span class="ks-sub">Upcoming window in UTC from {utcTime(calendar.nextWindow.startAt)} up to but excluding {utcTime(calendar.nextWindow.endAt)}. Choose Keep saved week to cancel this change. The existing retry delay and limit still apply.</span>
                  {#if calendar.cadence?.intervalHours}<span class="ks-sub">Keeping this week pauses automatic date changes until midnight in your planner time zone.</span>{/if}
                {/if}
                {#if calendar.refreshState === 'queued'}<span class="ks-sub">Refresh queued.</span>
                {:else if calendar.refreshState === 'exhausted'}<span class="ks-sub ks-bad">Refresh retries exhausted. Reset the retry limit in sync history. To restart automatic refresh, choose an interval after the reset.</span>
                {:else if calendar.refreshState === 'unavailable'}<span class="ks-sub ks-warn">Refresh unavailable for this calendar.</span>
                {:else if !canRefresh(calendar)}<span class="ks-sub">Refresh available after {calendar.retryAt === null ? 'the retry delay' : date.format(calendar.retryAt)}.</span>
                {:else}
                  {#if calendar.lastRefreshFailed && !calendar.cadence?.stopReason}<span class="ks-sub ks-warn">The previous refresh failed. Try again.</span>{/if}
                  {#if calendar.nextWindow}<span class="ks-sub">Refresh this calendar to resume the upcoming week.</span>
                  {:else if calendar.recovery}<span class="ks-sub">Run a complete refresh of the saved calendar window.</span>
                  {:else if calendar.checkpointRevision === 0}<span class="ks-sub">The first refresh reads seven calendar days starting today in your planner time zone.</span>
                  {:else if calendar.hasMore}<span class="ks-sub">More meetings remain. Refresh to read the next page.</span>
                  {:else}<span class="ks-sub">Refresh from the saved sync position.</span>{/if}
                {/if}
              </span>
              <div class="ks-controls">
                {@render automaticRefresh(row, calendar)}
                <button class="ks-btn" aria-label={'Refresh calendar ' + calendar.calendarId} disabled={rowBlocked(row) || !!confirmation || !canRefresh(calendar)}
                  onclick={() => changeCalendar(row, calendar, 'refresh')}>Refresh calendar</button>
                {#if canAdvance(calendar)}
                  <button class="ks-btn" aria-label={'Refresh upcoming week ' + calendar.calendarId} disabled={rowBlocked(row) || !!confirmation}
                    onclick={() => changeCalendar(row, calendar, 'advance')}>Refresh upcoming week</button>
                {:else if calendar.nextWindow}
                  <button class="ks-btn" aria-label={'Keep saved week ' + calendar.calendarId} disabled={rowBlocked(row) || !!confirmation}
                    onclick={() => changeCalendar(row, calendar, 'keep')}>Keep saved week</button>
                {/if}
              </div>
            </div>
          {/each}
        </div>
        <p class="ks-note">Each interval refreshes the upcoming seven days, even when the planner is closed. When Microsoft access expires, sign in again and choose an interval to resume.</p>
      {:else}<p class="ks-note">No calendars selected.</p>{/if}
    {/if}

    {#if canInspectConsent(row) && row.provider === 'github' && row.state === 'paused'}
      <p class="ks-note">Pull requests are not checked while GitHub is paused.</p>
    {:else if canInspectConsent(row) && row.provider !== 'ical' && row.state === 'paused'}
      <p class="ks-note">Automatic refresh is off. Choose an interval again after resuming.</p>
    {:else if canInspectConsent(row) && row.provider === 'github' && row.state === 'reauthorization_required'}
      <p class="ks-note">Pull requests are not checked until GitHub is reconnected.</p>
    {:else if canInspectConsent(row) && row.provider !== 'ical' && row.state === 'reauthorization_required'}
      <p class="ks-note">Automatic refresh is off. Choose an interval again after reconnecting.</p>
    {/if}

    {#if canInspectConsent(row) || row.provider !== 'ical'}
      {@const history = historyLine()}
      <h2 class="ks-group">Advanced</h2>
      <ul class="ks-list">
        {#if canInspectConsent(row)}
          <li><button class="ks-row" data-open="access" aria-label="Access: review saved consent"
            disabled={disabled || !!confirmation || held || (attempt?.action === 'disconnect' && attempt.args.publicId === row.publicId) ||
              (acknowledged?.publicId === row.publicId && row.revision < acknowledged.revision)}
            onclick={() => { sub = 'access'; focusAfter(); }}>
            <span class="ks-txt">Access<span class="ks-sub">{access(row)}</span></span><Icon name="right" class="ks-chev" /></button></li>
        {/if}
        {#if row.provider !== 'ical'}
          <li><button class="ks-row" data-open="history" disabled={!!confirmation || held} onclick={() => { sub = 'history'; focusAfter(); }}>
            <span class="ks-txt">Sync history<span class="ks-sub" data-tone={history.tone}>{history.text}</span></span><Icon name="right" class="ks-chev" /></button></li>
        {/if}
      </ul>
    {/if}

    {#if live || !row.purgeComplete}
      <h2 class="ks-group ks-only-phone">Manage</h2>
      <ul class="ks-list ks-only-phone">
        {#if row.state === 'active'}
          <li><button class="ks-row" disabled={rowBlocked(row) || !!confirmation} onclick={() => change(row, 'pause')}>
            <span class="ks-txt">Pause syncing<span class="ks-sub">Keeps everything, stops reading until you resume</span></span></button></li>
        {:else if row.state === 'paused'}
          <li><button class="ks-row" disabled={rowBlocked(row) || !!confirmation} onclick={() => change(row, 'resume')}>
            <span class="ks-txt">Resume syncing<span class="ks-sub">Starts reading again</span></span></button></li>
        {/if}
        {#if live}
          <li><button class="ks-row" disabled={rowBlocked(row) || !!confirmation} onclick={e => ask(row, 'disconnect', e.currentTarget)}>
            <span class="ks-txt"><span class="ks-bad">Disconnect {names[kind(row)] ?? 'this connection'}</span>
              <span class="ks-sub">Stops syncing and deletes the stored {secrets[kind(row)] ?? 'credential'}</span></span></button></li>
        {:else}
          <li><button class="ks-row" disabled={rowBlocked(row) || !!confirmation} onclick={e => ask(row, 'purgePage', e.currentTarget)}>
            <span class="ks-txt">Remove imported data<span class="ks-sub">Tasks stay in your planner</span></span></button></li>
        {/if}
      </ul>
    {/if}
  {:else}
    {#if page?.automaticImportsDeferred}
      <div class="ks-callout" data-tone="info" role="status"><Icon name="alert" /><div>
        <p>Automatic provider refreshes are on hold to reduce deployment usage.</p>
        <p>You can still refresh a source manually within its retry limits. Automatic refresh resumes at the next eligible check after the operator lifts the hold.</p>
      </div></div>
    {/if}
    {#if page && !loadFailed}
      {#each page.page.filter(row => row.state !== 'disconnected' && needsSignIn(row)) as row (row.publicId)}
        <p class="ks-callout"><Icon name="alert" /><span><strong>{title(row)} needs you to sign in.</strong> Open {names[kind(row)] ?? 'it'} to connect it again.</span></p>
      {/each}
    {/if}
    {@render messages()}
    {#if loadFailed}
      <p class="ks-note" role="alert">Connection status unavailable.</p><button class="ks-btn" onclick={() => reload++}>Reload connections</button>
    {:else if !page}
      <p class="ks-note" role="status">Loading connections…</p>
    {:else}
      {@const live = page.page.filter(row => row.state !== 'disconnected')}
      {@const gone = page.page.filter(row => row.state === 'disconnected')}
      {#each groups as group (group.label)}
        {@const rows = live.filter(row => (group.kinds as readonly string[]).includes(kind(row)) || (group.label === 'Work' && !Object.hasOwn(names, kind(row))))}
        {#if rows.length}
          <h2 class="ks-group">{group.label}</h2>
          <ul class="ks-list" aria-label={group.label}>{#each rows as row (row.publicId)}{@render connectionRow(row)}{/each}</ul>
        {/if}
      {/each}
      {#if !page.page.length}<p class="ks-note">{pages.length > 1 ? 'No connections on this page.' : 'Nothing connected yet.'}</p>{/if}

      <h2 class="ks-group">Add</h2>
      <ul class="ks-list" aria-label="Add">
        {#each quickProviders as quick (quick)}
          <li><button class="ks-row" data-connect={quick} aria-label={'Connect ' + quickCopy[quick].name} disabled={blocked || !!confirmation}
            onclick={() => { error = notice = ''; quickOpen = quick; if (matchMedia('(max-width: 50rem)').matches) focusAfter(); }}>
            <span class="ks-tile" data-kind={quickRow[quick]} aria-hidden="true"><Icon name={providerIcons[quickRow[quick]]} /></span>
            <span class="ks-txt">{quickCopy[quick].name}<span class="ks-sub">{quickCopy[quick].how}</span></span>
            <Icon name="right" class="ks-chev" /></button></li>
        {/each}
        <li><button class="ks-row" data-connect="other" aria-label="Connect another way" disabled={blocked || !!confirmation}
          onclick={() => { error = notice = ''; consentOpen = true; focusAfter(); }}>
          <span class="ks-tile" aria-hidden="true"><Icon name="plus" /></span>
          <span class="ks-txt">Connect another way<span class="ks-sub">Microsoft sign-in, a GitHub App, or teams you pick by hand</span></span>
          <Icon name="right" class="ks-chev" /></button></li>
      </ul>

      {#if gone.length}
        <h2 class="ks-group">Disconnected</h2>
        <ul class="ks-list" aria-label="Disconnected">
          {#each gone as row (row.publicId)}
            <li><div class="ks-row conn-gone">
              <button class="conn-gone-open" data-connection={kind(row)} data-connection-id={row.publicId} disabled={!!confirmation} onclick={() => showDetails(row.publicId)}>
                <span class="ks-tile" aria-hidden="true"><Icon name={providerIcons[row.provider] ?? 'link'} /></span>
                <span class="ks-txt">{title(row)}<span class="ks-sub">{row.purgeComplete ? 'Disconnected · imported data removed' : 'Disconnected · its imported data is still stored'}</span></span>
              </button>
              {#if !row.purgeComplete}
                <button class="ks-btn" aria-label={'Remove imported data for ' + title(row)} disabled={rowBlocked(row) || !!confirmation}
                  onclick={e => ask(row, 'purgePage', e.currentTarget)}>Remove imported data</button>
              {/if}
            </div></li>
          {/each}
        </ul>
      {/if}
      {#if pages.length > 1 || !page.isDone}
        <div class="ks-controls">
          {#if pages.length > 1}<button class="ks-btn" disabled={blocked || !!confirmation} onclick={() => pages = pages.slice(0, -1)}>Previous connections</button>{/if}
          {#if !page.isDone}<button class="ks-btn" disabled={blocked || !!confirmation} onclick={() => { if (page) pages = [...pages, page.continueCursor]; }}>Next connections</button>{/if}
        </div>
      {/if}
    {/if}
  {/if}

  {#if true}
    {@const target = page?.page.find(row => row.publicId === confirmation?.publicId)}
    {@const name = target ? names[kind(target)] ?? 'this connection' : ''}
    <ConfirmSheet open={!!confirmation && !!target} busy={blocked}
      title={confirmation?.action === 'purgePage' ? `Remove imported ${name} data?` : `Disconnect ${name}?`}
      confirm={confirmation?.action === 'purgePage' ? 'Remove' : 'Disconnect'}
      onConfirm={() => { if (target && confirmation) change(target, confirmation.action); }} onCancel={cancel}>
      {#if confirmation?.action === 'purgePage'}
        <p>Klaxon removes the next batch of cached {name} records and managed links. Tasks remain, and unchanged imported titles are cleared.</p>
      {:else}
        <p>Klaxon stops syncing and deletes the stored {target ? secrets[kind(target)] ?? 'credential' : 'credential'}. Tasks you already imported stay in your
          planner. You can remove the imported {name} data afterward.</p>
      {/if}
    </ConfirmSheet>
  {/if}
</section>

<style>
  .conn { display: flex; flex-direction: column; gap: 8px; min-inline-size: 0; }
  .conn-head { min-block-size: 32px; }
  .conn-signin { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .conn-gone-open { display: flex; flex: 1; align-items: center; gap: 12px; min-inline-size: 0; margin: 0; padding: 0; border: 0; background: transparent;
    color: inherit; font: inherit; text-align: start; cursor: pointer; }
  .conn :global(.ks-callout p) { margin: 0; }
  @media (max-width: 50rem) {
    .conn-gone { flex-wrap: wrap; }
  }
</style>
