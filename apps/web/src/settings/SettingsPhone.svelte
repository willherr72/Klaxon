<script lang="ts">
  import { tick, untrack, type Snippet } from 'svelte';
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference, type FunctionArgs, type FunctionReference, type FunctionReturnType } from 'convex/server';
  import { errorCode } from '../contracts';
  import { backLayer } from '../ui/back-layer.svelte';
  import Icon from '../ui/Icon.svelte';
  import { setTheme, theme, type Theme } from '../ui/theme.svelte';
  import { watchQuery } from '../watch-query';
  import AgentCredentials from './AgentCredentials.svelte';
  import AutonomyPolicy from './AutonomyPolicy.svelte';
  import IntegrationSettings from './IntegrationSettings.svelte';
  import LegacyImportReview from './LegacyImportReview.svelte';
  import MoveIntoPlanner from './MoveIntoPlanner.svelte';
  import LegacyRehearsal from './LegacyRehearsal.svelte';
  import OwnedWorkspaces from './OwnedWorkspaces.svelte';
  import StartupWorkspace from './StartupWorkspace.svelte';
  import WorkspaceExport from './WorkspaceExport.svelte';
  import TagSettings from '../tags/TagSettings.svelte';
  import { tagState, watchTags } from '../tags/tags.svelte';
  import AlertSettings from '../alerts/AlertSettings.svelte';
  import { nativeAlerts, type AlertState } from '../alerts/alert-contract';
  import { settingsPage, type SettingsPage } from './settings-page.svelte';
  import '../ui/phone-pages.css';
  import './settings.css';

  /**
   * Settings on a phone, from the approved artboard: a short list that opens one page at a time.
   * Every section stays mounted behind the list, so what is typed on one page survives a visit to another.
   */
  let { client, workspaceId, workspacePublicId, workspaceName, legacyImport, disabled, account, version, onDirtyChange,
    onWorkspaceCreationUncertain, onStartupWritePending, onWorkspaceLink, onUnauthenticated }: {
    client: ConvexClient;
    workspaceId: string;
    workspacePublicId: string;
    workspaceName: string;
    legacyImport: boolean;
    disabled: boolean;
    /** The app's sign-out control, with its own confirmation. */
    account?: Snippet;
    /** The app version, shown after "Klaxon Planner". */
    version?: string;
    onDirtyChange: (dirty: boolean) => void;
    onWorkspaceCreationUncertain: (uncertain: boolean) => void;
    onStartupWritePending?: (pending: boolean) => void;
    onWorkspaceLink: (event: MouseEvent) => void;
    onUnauthenticated: () => void;
  } = $props();

  type Provider = 'linear' | 'github' | 'outlook' | 'ical';
  type Status = { text: string; tone?: 'success' | 'warning' };
  type Row = { key: string; title: string; href?: string };
  type Paging = { workspaceId: string; paginationOpts: { cursor: string | null; numItems: number } };
  type Connection = { provider: string; state: 'active' | 'paused' | 'reauthorization_required' | 'disconnected';
    resourceCount: number; requestedScopes: string[]; grantedScopes: string[]; feed?: 'google' | 'outlook' };
  type Credential = { expiresAt: number; revokedAt?: number };
  // The same reads, with the same arguments, as the sections behind the list: the client shares one subscription for each.
  const connectionList = makeFunctionReference<'query', Paging, { page: Connection[]; isDone: boolean }>('connections:list');
  const credentialList = makeFunctionReference<'query', Paging, { page: Credential[]; isDone: boolean }>('agentCredentials:list');
  const autonomy = makeFunctionReference<'query', { workspaceId: string },
    { policy: { planApplication: 'automatic' | 'review'; schedule: unknown[] } }>('autonomy:get');
  const startup = makeFunctionReference<'query', { workspaceId: string }, { isStartup: boolean }>('workspaces:getStartupPreference');

  const themes: [Theme, string][] = [['dark', 'Dark'], ['light', 'Light'], ['system', 'System']];
  const providers: Record<Provider, { title: string; scope: string; one: string; many: string }> = {
    linear: { title: 'Linear', scope: 'read', one: 'team', many: 'teams' },
    github: { title: 'GitHub', scope: 'pull_requests:read', one: 'repository', many: 'repositories' },
    outlook: { title: 'Outlook calendar', scope: 'Calendars.ReadBasic', one: 'calendar', many: 'calendars' },
    ical: { title: 'Google Calendar', scope: 'calendar:read', one: 'calendar', many: 'calendars' },
  };
  const isProvider = (key: string): key is Provider => Object.hasOwn(providers, key);

  let credentialDirty = $state(false);
  let policyDirty = $state(false);
  let integrationDirty = $state(false);
  let backupDirty = $state(false);
  let rehearsalDirty = $state(false);
  let startupDirty = $state(false);
  let restoreUncertain = $state(false);
  let rehearsalUncertain = $state(false);
  $effect(() => onWorkspaceCreationUncertain(restoreUncertain || rehearsalUncertain));
  $effect(() => onStartupWritePending?.(startupDirty));
  $effect(() => onDirtyChange(credentialDirty || policyDirty || integrationDirty || backupDirty || rehearsalDirty || startupDirty));

  /** The page on screen; the list when there is none. */
  let page = $state<SettingsPage>();
  /** The provider the Connections page shows; all three when it was opened without one. */
  let provider = $state<Provider>();
  /** The row that opened the page, which takes focus again on the way back. */
  let opener = 'linear';
  let root = $state<HTMLElement>();
  let heading = $state<HTMLHeadingElement>();

  let connections = $state.raw<FunctionReturnType<typeof connectionList>>();
  let credentials = $state.raw<FunctionReturnType<typeof credentialList>>();
  let policy = $state.raw<FunctionReturnType<typeof autonomy>>();
  let startupPreference = $state.raw<FunctionReturnType<typeof startup>>();
  /** What this device does with reminder alerts; only the native apps have it. */
  let alertState = $state.raw<AlertState>();

  /** One status read for the list. While it loads, or when it fails, its row shows no status rather than a wrong one. */
  function read<Query extends FunctionReference<'query'>>(query: Query, args: FunctionArgs<Query>,
    receive: (value: FunctionReturnType<Query> | undefined) => void) {
    let active = true;
    receive(undefined);
    const stop = watchQuery(client, query, args, value => { if (active) receive(value); }, error => {
      if (!active) return;
      receive(undefined);
      if (errorCode(error) === 'UNAUTHENTICATED') onUnauthenticated();
    });
    return () => { active = false; stop(); };
  }
  $effect(() => read(connectionList, { workspaceId, paginationOpts: { cursor: null, numItems: 10 } }, value => { connections = value; }));
  $effect(() => read(credentialList, { workspaceId, paginationOpts: { cursor: null, numItems: 25 } }, value => { credentials = value; }));
  $effect(() => read(autonomy, { workspaceId }, value => { policy = value; }));
  $effect(() => read(startup, { workspaceId }, value => { startupPreference = value; }));
  $effect(() => watchTags(client, workspaceId));

  /** A provider's line, from its connections that are not disconnected. Sign-in trouble comes before everything else. */
  function connectionStatus(key: Provider): Status | undefined {
    if (!connections) return undefined;
    const { scope, one, many } = providers[key];
    // A published Outlook calendar is read as a calendar link but belongs on the Outlook row.
    const rows = connections.page.filter(row => (row.provider === 'ical' && row.feed === 'outlook' ? 'outlook' : row.provider) === key &&
      row.state !== 'disconnected');
    // Only the first connections are read here; a provider missing from them may be further down the list.
    if (!rows.length) return connections.isDone ? { text: 'Not connected' } : undefined;
    if (rows.some(row => row.state === 'reauthorization_required')) return { text: 'Sign in again to keep syncing', tone: 'warning' };
    const active = rows.filter(row => row.state === 'active');
    if (active.some(row => !row.grantedScopes.length && row.requestedScopes.includes(scope))) {
      return { text: 'Sign in to finish connecting', tone: 'warning' };
    }
    if (!active.length) return { text: 'Paused' };
    const count = active.reduce((sum, row) => sum + row.resourceCount, 0);
    return { text: count && connections.isDone ? `Connected · ${count} ${count === 1 ? one : many}` : 'Connected', tone: 'success' };
  }

  function credentialStatus(): Status | undefined {
    if (!credentials) return undefined;
    const now = Date.now();
    const valid = credentials.page.filter(row => row.revokedAt === undefined && row.expiresAt > now).length;
    if (valid) return { text: `${valid}${credentials.isDone ? '' : '+'} ${valid === 1 && credentials.isDone ? 'credential' : 'credentials'}` };
    if (!credentials.isDone) return undefined;
    return { text: credentials.page.length ? 'No active credentials' : 'No credentials' };
  }

  const status = $derived<Record<string, Status | undefined>>({
    linear: connectionStatus('linear'),
    github: connectionStatus('github'),
    outlook: connectionStatus('outlook'),
    ical: connectionStatus('ical'),
    autonomy: policy && { text: policy.policy.planApplication === 'review' ? 'Asks before changing your plan'
      : policy.policy.schedule.length ? 'Applies plans on its own, in set hours' : 'Applies plans on its own' },
    agents: credentialStatus(),
    alerts: alertState && { text: alertState.enabled ? 'On' : 'Off' },
    tags: tagState.workspaceId === workspaceId && tagState.tags
      ? { text: tagState.tags.length ? tagState.tags.map(tag => tag.name).join(', ') : 'None yet' } : undefined,
    workspaces: { text: startupPreference?.isStartup ? `${workspaceName} · opens at startup` : workspaceName },
    activity: { text: 'Recent changes, with undo' },
    backup: { text: 'Export this workspace or restore one' },
    import: { text: legacyImport ? 'Move it into your planner, or check what came in' : 'Rehearse and review an import' },
  });
  const groups = $derived<{ label: string; rows: Row[] }[]>([
    { label: 'Connections', rows: (['linear', 'github', 'outlook', 'ical'] as const).map(key => ({ key, title: providers[key].title })) },
    ...(nativeAlerts ? [{ label: 'This device', rows: [{ key: 'alerts', title: 'Reminder alerts' }] }] : []),
    { label: 'Dot', rows: [{ key: 'autonomy', title: 'What Dot may do on its own' }, { key: 'agents', title: 'Agent access' }] },
    { label: 'Workspace and data', rows: [
      { key: 'tags', title: 'Tags' },
      { key: 'workspaces', title: 'Workspaces' },
      { key: 'activity', title: 'Activity', href: '#/activity' },
      { key: 'backup', title: 'Backup and restore' },
      { key: 'import', title: legacyImport ? 'Import review' : 'Import from Klaxon 1' },
    ] },
  ]);
  /** "Personal workspace", without doubling the word for a workspace already named that way. */
  const workspaceLine = $derived(/workspace$/i.test(workspaceName.trim()) ? workspaceName : `${workspaceName} workspace`);
  /** The key of the row the open page belongs to. */
  const pageKey = $derived(page === 'connections' ? provider : page);
  const pageTitle = $derived(page === 'connections' && !provider ? 'Connections'
    : groups.flatMap(group => group.rows).find(row => row.key === pageKey)?.title ?? '');
  const pageStatus = $derived(pageKey ? status[pageKey] : undefined);

  /** Opens a page at its top, with focus on its title. */
  function show(next: SettingsPage, key: string, only: Provider | undefined = undefined) {
    provider = only;
    opener = key;
    page = next;
    void tick().then(() => {
      heading?.focus({ preventScroll: true });
      root?.scrollIntoView({ block: 'start' });
    });
  }

  function openRow(key: string) {
    if (isProvider(key)) show('connections', key, key);
    else show(key as SettingsPage, key);
  }

  // The back button returns from a page to the list. A task drawer over the page takes the back button first.
  backLayer(() => page !== undefined && !disabled, back);

  /** Returns to the list and puts focus back on the row that was opened. */
  function back() {
    page = undefined;
    void tick().then(() => (root?.querySelector<HTMLElement>(`[data-row="${opener}"]`) ?? heading)?.focus());
  }

  // Another screen asked for a page here: open it once, then forget the request.
  $effect(() => {
    const request = settingsPage.request;
    if (!request) return;
    untrack(() => {
      settingsPage.request = undefined;
      show(request, request === 'connections' ? 'linear' : request);
    });
  });
</script>

{#snippet rowText(row: Row, state: Status | undefined)}
  <span class="settings-row-text">
    <span id={`settings-row-${row.key}`}>{row.title}</span>
    {#if state}<span class="kp-sub" id={`settings-status-${row.key}`} data-tone={state.tone}>{state.text}</span>{/if}
  </span>
  <!-- The artboard's own chevron, a little smaller than the shared icon. -->
  <svg class="settings-chevron" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m9 18 6-6-6-6" /></svg>
{/snippet}

<section class="kp k-settings-phone settings" aria-labelledby="settings-heading" bind:this={root}>
  {#if page}
    <div class="kp-back">
      <button class="settings-back" aria-label="Back to Settings" onclick={back}><Icon name="left" /><span>Settings</span></button>
    </div>
    <header class="kp-head settings-name">
      <div class="kp-title">
        <h1 id="settings-heading" tabindex="-1" bind:this={heading}>{pageTitle}</h1>
        {#if pageStatus}<p data-tone={pageStatus.tone}>{pageStatus.text}</p>{/if}
      </div>
    </header>
  {:else}
    <header class="kp-head">
      <div class="kp-title">
        <h1 id="settings-heading" tabindex="-1" bind:this={heading}>Settings</h1>
        <p>{workspaceLine}</p>
      </div>
    </header>
  {/if}

  <div class="settings-index" hidden={page !== undefined}>
    <h2 class="kp-group">Appearance</h2>
    <div class="kp-seg settings-theme" role="group" aria-label="Theme">
      {#each themes as [value, label] (value)}
        <button aria-pressed={theme.value === value} onclick={() => setTheme(value)}>{label}</button>
      {/each}
    </div>

    {#each groups as group (group.label)}
      <h2 class="kp-group">{group.label}</h2>
      <ul class="settings-list" aria-label={group.label}>
        {#each group.rows as row (row.key)}
          {@const state = status[row.key]}
          <li>
            {#if row.href}
              <a class="settings-row" href={row.href} data-row={row.key} aria-labelledby={`settings-row-${row.key}`}
                aria-describedby={state ? `settings-status-${row.key}` : undefined}>{@render rowText(row, state)}</a>
            {:else}
              <button class="settings-row" data-row={row.key} aria-labelledby={`settings-row-${row.key}`}
                aria-describedby={state ? `settings-status-${row.key}` : undefined} onclick={() => openRow(row.key)}>{@render rowText(row, state)}</button>
            {/if}
          </li>
        {/each}
      </ul>
    {/each}

    <footer class="settings-foot">
      <span class="settings-version">Klaxon Planner{version ? ` ${version}` : ''}</span>
      {#if account}<div class="settings-account">{@render account()}</div>{/if}
    </footer>
  </div>

  <!-- Hidden, not unmounted: an unsaved draft on one page is still there after a visit to the list or another page. -->
  <div class="k-settings" hidden={page === undefined}>
    <div class="k-settings-page" hidden={page !== 'connections'}>
      <IntegrationSettings {client} {workspaceId} {workspacePublicId} {workspaceName} {disabled} {provider} {onUnauthenticated}
        onDirtyChange={dirty => integrationDirty = dirty} />
    </div>
    {#if nativeAlerts}
      <div class="k-settings-page" hidden={page !== 'alerts'}>
        <AlertSettings onState={state => alertState = state} />
      </div>
    {/if}
    <div class="k-settings-page" hidden={page !== 'autonomy'}>
      <AutonomyPolicy {client} {workspaceId} {disabled} {onUnauthenticated} onDirtyChange={dirty => policyDirty = dirty} />
    </div>
    <div class="k-settings-page" hidden={page !== 'agents'}>
      <AgentCredentials {client} {workspaceId} {workspacePublicId} {disabled} {onUnauthenticated}
        onDirtyChange={dirty => credentialDirty = dirty} />
    </div>
    <div class="k-settings-page" hidden={page !== 'tags'}>
      <TagSettings {client} {workspaceId} {disabled} {onUnauthenticated} />
    </div>
    <div class="k-settings-page" hidden={page !== 'workspaces'}>
      <StartupWorkspace {client} {workspaceId} {disabled} {onUnauthenticated} onDirtyChange={dirty => startupDirty = dirty} />
      <OwnedWorkspaces {client} {workspaceId} {disabled} {onUnauthenticated} {onWorkspaceLink} />
    </div>
    <div class="k-settings-page" hidden={page !== 'backup'}>
      <WorkspaceExport {client} {workspaceId} {workspacePublicId} {disabled} {onUnauthenticated} {onWorkspaceLink}
        onStateChange={(dirty, uncertain) => { backupDirty = dirty; restoreUncertain = uncertain; }} />
    </div>
    <div class="k-settings-page" hidden={page !== 'import'}>
      {#if legacyImport}
        <MoveIntoPlanner {client} {workspacePublicId} {disabled} {onUnauthenticated} {onWorkspaceLink} />
        <LegacyImportReview {client} {workspaceId} {disabled} {onUnauthenticated} />
      {:else}
        <LegacyRehearsal {client} {workspaceId} {disabled} {onUnauthenticated} {onWorkspaceLink}
          onDirtyChange={(dirty, uncertain) => { rehearsalDirty = dirty; rehearsalUncertain = uncertain; }} />
      {/if}
    </div>
  </div>
</section>

<style>
  /* The artboard's card shadow. light-dark() takes colors only, so each theme's own layer is transparent in the other theme. */
  .settings { --kp-shadow: 0 0 0 1px light-dark(rgb(16 24 40 / 0.05), rgb(255 255 255 / 0.06)), 0 1px 3px light-dark(rgb(16 24 40 / 0.1), transparent),
    0 1px 2px light-dark(transparent, rgb(0 0 0 / 0.6));
    /* A page opens at the very top of the screen, above the shell's own padding. */
    scroll-margin-block-start: 120px; }
  .settings-index { display: flex; flex-direction: column; gap: 8px; }
  .settings-index > .kp-group:first-child { margin-block-start: 0; }

  /* Drawn 36px tall inside the 42px track; taps count across 44px. */
  .settings-theme button { position: relative; }
  .settings-theme button::before { content: ''; position: absolute; inset: -4px 0; }

  .settings-list { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; border-radius: 10px;
    background: var(--kp-card); box-shadow: var(--kp-shadow); }
  .settings-row { display: flex; align-items: center; gap: 12px; box-sizing: border-box; inline-size: 100%; min-block-size: 52px;
    padding: 6px 12px; border: 0; border-radius: 0; background: transparent; color: var(--planner-text); font-weight: 400;
    text-align: start; text-decoration: none; cursor: pointer; }
  /* The hairline is part of the row's 52px, as drawn. */
  .settings-list li + li .settings-row { border-block-start: 1px solid var(--kp-faint); }
  .settings-list li:first-child .settings-row { border-start-start-radius: 10px; border-start-end-radius: 10px; }
  .settings-list li:last-child .settings-row { border-end-start-radius: 10px; border-end-end-radius: 10px; }
  @media (hover: hover) {
    .settings .settings-row:hover { background: var(--planner-hover); }
  }
  .settings-row-text { flex: 1; min-inline-size: 0; overflow-wrap: anywhere; }
  .settings-row-text > span { display: block; }
  .settings-chevron { flex: none; inline-size: 16px; block-size: 16px; fill: none; stroke: var(--planner-text-muted); stroke-width: 2; }
  /* As drawn, statuses on the list are muted. One that asks for something (a sign-in that lapsed) keeps its warning
     colour, so it is not missed among the others; a connection's page shows its full tone. */
  .settings-row .kp-sub:not([data-tone='warning']) { color: var(--planner-text-muted); }

  .settings-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-block-start: 8px; color: var(--planner-text-muted);
    font-size: 12px; }
  .settings-version { flex: 1; min-inline-size: 0; }
  /* The app's own control: its button sits on the version's line, and its confirmation takes the line below. */
  .settings-account { display: contents; }
  .settings-account :global(button) { position: relative; box-sizing: border-box; min-block-size: 36px; padding: 0 12px;
    border: 1px solid var(--planner-border); border-radius: 8px; background: transparent; color: var(--planner-text-muted);
    font-size: 13px; font-weight: 400; cursor: pointer; }
  .settings-account :global(button::before) { content: ''; position: absolute; inset: -5px 0; }
  .settings.settings .settings-account :global(button:disabled) { background: transparent; opacity: 0.55; cursor: default; }
  .settings-account > :global(:not(button)) { flex: 1 1 100%; color: var(--planner-text); font-size: 13px; }

  /* A page: the same back row and title as a project's page. */
  .settings-back { display: inline-flex; align-items: center; gap: 13px; min-block-size: 44px; padding: 0 12px 0 13px; border: 0;
    border-radius: 8px; background: transparent; color: var(--planner-text-muted); font-size: 13px; font-weight: 400; cursor: pointer; }
  .settings-back :global(.k-icon) { color: var(--planner-text); stroke-width: 2; }
  .settings-name { margin-block-start: -4px; margin-inline-end: 0; }
  .settings-name h1 { overflow-wrap: anywhere; }
</style>
