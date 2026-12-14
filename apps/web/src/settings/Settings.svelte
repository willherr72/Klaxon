<script lang="ts">
  import { tick, untrack, type Snippet } from 'svelte';
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference, type FunctionArgs, type FunctionReference, type FunctionReturnType } from 'convex/server';
  import { plannerUpdates } from '../native-development';
  import { errorCode } from '../contracts';
  import { backLayer } from '../ui/back-layer.svelte';
  import Icon from '../ui/Icon.svelte';
  import type { IconName } from '../ui/icons';
  import { setTheme, theme, type Theme } from '../ui/theme.svelte';
  import { watchQuery } from '../watch-query';
  import AgentCredentials from './AgentCredentials.svelte';
  import AgentPlanReview from './AgentPlanReview.svelte';
  import AutonomyPolicy from './AutonomyPolicy.svelte';
  import IntegrationSettings from './IntegrationSettings.svelte';
  import KeyboardShortcuts from './KeyboardShortcuts.svelte';
  import LegacyImportReview from './LegacyImportReview.svelte';
  import MoveIntoPlanner from './MoveIntoPlanner.svelte';
  import LegacyRehearsal from './LegacyRehearsal.svelte';
  import OwnedWorkspaces from './OwnedWorkspaces.svelte';
  import PlannerUpdates from './PlannerUpdates.svelte';
  import StartupWorkspace from './StartupWorkspace.svelte';
  import WorkspaceExport from './WorkspaceExport.svelte';
  import TagSettings from '../tags/TagSettings.svelte';
  import { tagState, watchTags } from '../tags/tags.svelte';
  import AlertSettings from '../alerts/AlertSettings.svelte';
  import { alertSummary, nativeAlerts, type AlertState } from '../alerts/alert-contract';
  import { createInstallGuard } from './install-guard';
  import { settingsPage, type SettingsPage } from './settings-page.svelte';
  import '../ui/phone-pages.css';
  import './settings.css';
  import './ks.css';

  /**
   * Settings, from the approved artboards. A computer shows a list of sections beside the open one; a phone shows the
   * same sections as a short list that opens one page at a time. Every section stays mounted behind the one on screen,
   * so what is typed in one survives a visit to another.
   */
  let { layout, client, workspaceId, workspacePublicId, workspaceName, legacyImport, disabled, account, version, installBlocked, onDirtyChange,
    onWorkspaceCreationUncertain, onStartupWritePending, onWorkspaceLink, onUnauthenticated }: {
    layout: 'desktop' | 'phone';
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
    installBlocked: boolean;
    onDirtyChange: (dirty: boolean) => void;
    onWorkspaceCreationUncertain: (uncertain: boolean) => void;
    onStartupWritePending?: (pending: boolean) => void;
    onWorkspaceLink: (event: MouseEvent) => void;
    onUnauthenticated: () => void;
  } = $props();

  type Status = { text: string; tone?: 'success' | 'warning' };
  type Row = { key: SettingsPage | 'activity'; title: string; icon: IconName; lede: string; href?: string };
  type Paging = { workspaceId: string; paginationOpts: { cursor: string | null; numItems: number } };
  type Connection = { provider: string; state: 'active' | 'paused' | 'reauthorization_required' | 'disconnected';
    requestedScopes: string[]; grantedScopes: string[]; feed?: 'google' | 'outlook' };
  type Credential = { expiresAt: number; revokedAt?: number };
  // The same reads, with the same arguments, as the sections behind the list: the client shares one subscription for each.
  const connectionList = makeFunctionReference<'query', Paging, { page: Connection[]; isDone: boolean }>('connections:list');
  const credentialList = makeFunctionReference<'query', Paging, { page: Credential[]; isDone: boolean }>('agentCredentials:list');
  const autonomy = makeFunctionReference<'query', { workspaceId: string },
    { policy: { planApplication: 'automatic' | 'review'; schedule: unknown[] } }>('autonomy:get');
  const startup = makeFunctionReference<'query', { workspaceId: string }, { isStartup: boolean }>('workspaces:getStartupPreference');

  const themes: [Theme, string][] = [['dark', 'Dark'], ['light', 'Light'], ['system', 'System']];
  const providerNames: Record<string, string> = { linear: 'Linear', github: 'GitHub', outlook: 'Outlook calendar', ical: 'Google Calendar' };
  const signInScope: Record<string, string> = { linear: 'read', github: 'pull_requests:read', outlook: 'Calendars.ReadBasic' };
  const desktop = $derived(layout === 'desktop');

  const hasLocalEdits = createInstallGuard();
  let credentialDirty = $state(false);
  let reviewDirty = $state(false);
  let policyDirty = $state(false);
  let integrationDirty = $state(false);
  let backupDirty = $state(false);
  let rehearsalDirty = $state(false);
  let startupDirty = $state(false);
  let restoreUncertain = $state(false);
  let rehearsalUncertain = $state(false);
  $effect(() => onWorkspaceCreationUncertain(restoreUncertain || rehearsalUncertain));
  $effect(() => onStartupWritePending?.(startupDirty));
  $effect(() => onDirtyChange(credentialDirty || reviewDirty || policyDirty || integrationDirty || backupDirty || rehearsalDirty || startupDirty));

  /** The page a phone has open; the list when there is none. A computer always has one open. */
  let chosen = $state<SettingsPage>();
  const page = $derived<SettingsPage | undefined>(chosen ?? (desktop ? 'general' : undefined));
  /** A page that has opened something of its own (one connection, one agent) draws its own title and way back. */
  let connectionOpen = $state(false);
  let agentOpen = $state(false);
  let homeAsked = $state(0);
  const nested = $derived((page === 'connections' && connectionOpen) || (page === 'agents' && agentOpen));
  /** The row that opened the page, which takes focus again on the way back. */
  let opener = 'connections';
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

  /** The Connections line: what needs a sign-in comes before the count. */
  function connectionStatus(): Status | undefined {
    if (!connections) return undefined;
    const rows = connections.page.filter(row => row.state !== 'disconnected');
    // Only the first connections are read here; more may be further down the list.
    const more = connections.isDone ? '' : '+';
    const live = rows.filter(row => row.state === 'active').length;
    const count = live ? `${live}${more} connected` : rows.length ? 'Paused' : connections.isDone ? 'Nothing connected yet' : undefined;
    const waiting = rows.find(row => row.state === 'reauthorization_required' ||
      (row.state === 'active' && !row.grantedScopes.length && row.requestedScopes.includes(signInScope[row.provider] ?? '')));
    if (waiting) {
      const name = providerNames[waiting.provider === 'ical' && waiting.feed === 'outlook' ? 'outlook' : waiting.provider] ?? 'A connection';
      return { text: `${name} needs you to sign in${live ? ` · ${live}${more} connected` : ''}`, tone: 'warning' };
    }
    return count ? { text: count } : undefined;
  }

  function agentStatus(): Status | undefined {
    if (!policy && !credentials) return undefined;
    const parts: string[] = [];
    if (policy) parts.push(policy.policy.planApplication === 'review' ? 'Asks before changing your plan'
      : policy.policy.schedule.length ? 'Applies plans on its own, in set hours' : 'Applies plans on its own');
    if (credentials) {
      const now = Date.now();
      const valid = credentials.page.filter(row => row.revokedAt === undefined && row.expiresAt > now).length;
      if (valid) parts.push(`${valid}${credentials.isDone ? '' : '+'} ${valid === 1 && credentials.isDone ? 'agent' : 'agents'}`);
      else if (credentials.isDone) parts.push('No agents');
    }
    return parts.length ? { text: parts.join(' · ') } : undefined;
  }

  const status = $derived<Record<string, Status | undefined>>({
    connections: connectionStatus(),
    agents: agentStatus(),
    alerts: alertState && { text: alertSummary(alertState) },
    tags: tagState.workspaceId === workspaceId && tagState.tags
      ? { text: tagState.tags.length ? tagState.tags.map(tag => tag.name).join(', ') : 'None yet' } : undefined,
    workspaces: { text: startupPreference?.isStartup ? `${workspaceName} · opens at startup` : workspaceName },
    activity: { text: 'Recent changes, with undo' },
    backup: { text: 'Export, restore, or import from Klaxon 1' },
  });
  const rows: Record<SettingsPage | 'activity', Row> = {
    general: { key: 'general', title: 'General', icon: 'sliders', lede: 'How Klaxon looks and behaves on this computer' },
    connections: { key: 'connections', title: 'Connections', icon: 'link', lede: 'Where your tasks, pull requests and meetings come from' },
    agents: { key: 'agents', title: 'Dot and agents', icon: 'spark', lede: 'What Dot may change on its own, and which apps can reach your planner' },
    tags: { key: 'tags', title: 'Tags', icon: 'tag', lede: 'Short labels that say what a task is for' },
    alerts: { key: 'alerts', title: 'Reminder alerts', icon: 'bell', lede: 'How this device tells you a reminder is due' },
    workspaces: { key: 'workspaces', title: 'Workspaces', icon: 'box', lede: 'Which workspace opens at startup, and the others you own' },
    backup: { key: 'backup', title: 'Backup and restore', icon: 'save', lede: 'Export this workspace, restore one, or import from Klaxon 1' },
    activity: { key: 'activity', title: 'Activity', icon: 'history', lede: '', href: '#/activity' },
  };
  /** The sections beside the page on a computer. Reminder alerts are part of General there. */
  const sidebar = [rows.general, rows.connections, rows.agents, rows.tags, rows.workspaces, rows.backup, rows.activity];
  /** The phone's list. */
  const groups = $derived<{ label: string; rows: Row[] }[]>([
    { label: 'Planner', rows: [rows.connections, rows.agents, rows.tags] },
    ...(nativeAlerts ? [{ label: 'This device', rows: [rows.alerts] }] : []),
    { label: 'Workspace and data', rows: [rows.workspaces, rows.activity, rows.backup] },
  ]);
  /** "Personal workspace", without doubling the word for a workspace already named that way. */
  const workspaceLine = $derived(/workspace$/i.test(workspaceName.trim()) ? workspaceName : `${workspaceName} workspace`);
  const attention = $derived(status.connections?.tone === 'warning');

  /** Opens a page at its top, with focus on its title. */
  function show(next: SettingsPage, key: string = next) {
    // Choosing the section already open returns to its first page.
    if (next === page) homeAsked += 1;
    opener = key;
    chosen = next;
    void tick().then(() => {
      // A section showing a page of its own draws the title itself.
      (heading ?? document.getElementById('settings-heading'))?.focus({ preventScroll: true });
      if (desktop) return;
      // The page opens at its top, whatever scrolls it.
      for (let box = root?.parentElement; box; box = box.parentElement) box.scrollTop = 0;
    });
  }

  // The back button returns from a page to the list. Anything a page has opened over itself takes the back button first.
  // Read-only sections still open and close, even if the connection drops while one is open.
  backLayer(() => !desktop && page !== undefined, back);

  /** Returns to the list and puts focus back on the row that was opened. */
  function back() {
    chosen = undefined;
    void tick().then(() => (root?.querySelector<HTMLElement>(`[data-row="${opener}"]`) ?? heading)?.focus());
  }

  // Another screen asked for a page here: open it once, then forget the request.
  $effect(() => {
    const request = settingsPage.request;
    if (!request) return;
    untrack(() => {
      settingsPage.request = undefined;
      show(request);
    });
  });
</script>

{#snippet themeControl()}
  <div class="kp-seg ks-seg settings-theme" role="group" aria-label="Theme">
    {#each themes as [value, label] (value)}
      <button aria-pressed={theme.value === value} onclick={() => setTheme(value)}>{label}</button>
    {/each}
  </div>
{/snippet}

{#snippet rowText(row: Row, state: Status | undefined)}
  <span class="ks-txt">
    <span id={`settings-row-${row.key}`}>{row.title}</span>
    {#if state}<span class="ks-sub" id={`settings-status-${row.key}`} data-tone={state.tone}>{state.text}</span>{/if}
  </span>
  <Icon name="right" class="ks-chev" />
{/snippet}

{#snippet updates()}
  {#if plannerUpdates && version}
    <PlannerUpdates {version} platform={plannerUpdates} blocked={installBlocked || hasLocalEdits()} />
  {/if}
{/snippet}

{#snippet foot()}
  <footer class="settings-foot">
    <span class="settings-version">{desktop ? 'Klaxon' : 'Klaxon Planner'}{version ? ` ${version}` : ''}</span>
    {#if account}<div class="settings-account">{@render account()}</div>{/if}
  </footer>
{/snippet}

<section class="kp ks k-settings-phone settings" class:k-settings-all={desktop} class:settings-desktop={desktop} data-layout={layout}
  aria-labelledby="settings-heading" bind:this={root}>
  {#if desktop}
    <aside class="settings-side">
      <div class="settings-side-head">
        <div class="settings-side-title">Settings</div>
        <p class="ks-lede">{workspaceLine}</p>
      </div>
      <nav class="settings-nav" aria-label="Settings">
        {#each sidebar as row (row.key)}
          {#if row.href}
            <a class="settings-nav-item" href={row.href} data-row={row.key}><Icon name={row.icon} size={16} />{row.title}</a>
          {:else}
            <button class="settings-nav-item" data-row={row.key} aria-current={page === row.key ? 'page' : undefined}
              onclick={() => show(row.key as SettingsPage)}><Icon name={row.icon} size={16} />{row.title}
              {#if row.key === 'connections' && attention}<span class="settings-nav-dot" role="img" aria-label="Needs attention"></span>{/if}</button>
          {/if}
        {/each}
      </nav>
      <div class="ks-spacer"></div>
      {@render foot()}
    </aside>
  {/if}

  <div class="settings-main">
    <div class="settings-column">
      {#if page && !nested}
        {#if !desktop}
          <button class="ks-back settings-back" aria-label="Back to Settings" onclick={back}><Icon name="left" /><span>Settings</span></button>
        {/if}
        <header class="settings-head">
          <h1 class="ks-h1" id="settings-heading" tabindex="-1" bind:this={heading}>{rows[page].title}</h1>
          <p class="ks-lede">{rows[page].lede}</p>
        </header>
      {:else if !page}
        <header class="settings-head settings-head-index">
          <h1 class="ks-h1" id="settings-heading" tabindex="-1" bind:this={heading}>Settings</h1>
          <p class="ks-lede">{workspaceLine}</p>
        </header>
      {/if}

      {#if !desktop}
        <div class="settings-index" hidden={page !== undefined}>
          <h2 class="ks-group settings-first">Appearance</h2>
          {@render themeControl()}
          {#each groups as group (group.label)}
            <h2 class="ks-group">{group.label}</h2>
            <ul class="ks-list" aria-label={group.label}>
              {#each group.rows as row (row.key)}
                {@const state = status[row.key]}
                <li>
                  {#if row.href}
                    <a class="ks-row settings-row" href={row.href} data-row={row.key} aria-labelledby={`settings-row-${row.key}`}
                      aria-describedby={state ? `settings-status-${row.key}` : undefined}>{@render rowText(row, state)}</a>
                  {:else}
                    <button class="ks-row settings-row" data-row={row.key} aria-labelledby={`settings-row-${row.key}`}
                      aria-describedby={state ? `settings-status-${row.key}` : undefined} onclick={() => show(row.key as SettingsPage)}>
                      {@render rowText(row, state)}</button>
                  {/if}
                </li>
              {/each}
            </ul>
          {/each}
          {@render updates()}
          {@render foot()}
        </div>
      {/if}

      <!-- Hidden, not unmounted: an unsaved draft on one page is still there after a visit to another. -->
      {#if desktop}
        <div class="ks-stack" hidden={page !== 'general'}>
          <h2 class="ks-group settings-first">Appearance</h2>
          <div class="ks-list">
            <div class="ks-row"><span class="ks-txt">Theme<span class="ks-sub">Kept on this device</span></span>{@render themeControl()}</div>
          </div>
          {#if nativeAlerts}
            <h2 class="ks-group">This device</h2>
            <div class="k-settings ks-legacy"><AlertSettings onState={state => alertState = state} /></div>
          {/if}
          {@render updates()}
          <KeyboardShortcuts />
        </div>
      {:else if nativeAlerts}
        <div class="k-settings ks-legacy" hidden={page !== 'alerts'}>
          <div class="k-settings-page"><AlertSettings onState={state => alertState = state} /></div>
        </div>
      {/if}
      <div class="ks-stack" hidden={page !== 'connections'}>
        <IntegrationSettings {client} {workspaceId} {workspacePublicId} {workspaceName} {disabled} {onUnauthenticated} home={homeAsked}
          onOpenChange={open => connectionOpen = open} onDirtyChange={dirty => integrationDirty = dirty} />
      </div>
      <div class="ks-stack" hidden={page !== 'agents'}>
        <div class="ks-stack" hidden={agentOpen}>
          <AutonomyPolicy {client} {workspaceId} {disabled} {onUnauthenticated} onDirtyChange={dirty => policyDirty = dirty} />
          <AgentPlanReview {client} {workspaceId} {disabled} {onUnauthenticated} link={desktop ? undefined : '#/dot'}
            onDirtyChange={dirty => reviewDirty = dirty} />
        </div>
        <AgentCredentials {client} {workspaceId} {workspacePublicId} {disabled} {onUnauthenticated} home={homeAsked}
          onOpenChange={open => agentOpen = open} onDirtyChange={dirty => credentialDirty = dirty} />
      </div>
      <div class="k-settings ks-legacy" hidden={page !== 'tags'}>
        <div class="k-settings-page"><TagSettings {client} {workspaceId} {disabled} {onUnauthenticated} /></div>
      </div>
      <div class="k-settings ks-legacy" hidden={page !== 'workspaces'}>
        <div class="k-settings-page">
          <StartupWorkspace {client} {workspaceId} {disabled} {onUnauthenticated} onDirtyChange={dirty => startupDirty = dirty} />
          <OwnedWorkspaces {client} {workspaceId} {disabled} {onUnauthenticated} {onWorkspaceLink} />
        </div>
      </div>
      <div class="k-settings ks-legacy" hidden={page !== 'backup'}>
        <div class="k-settings-page">
          <WorkspaceExport {client} {workspaceId} {workspacePublicId} {disabled} {onUnauthenticated} {onWorkspaceLink}
            onStateChange={(dirty, uncertain) => { backupDirty = dirty; restoreUncertain = uncertain; }} />
          {#if legacyImport}
            <MoveIntoPlanner {client} {workspacePublicId} {disabled} {onUnauthenticated} {onWorkspaceLink} />
            <LegacyImportReview {client} {workspaceId} {disabled} {onUnauthenticated} />
          {:else}
            <LegacyRehearsal {client} {workspaceId} {disabled} {onUnauthenticated} {onWorkspaceLink}
              onDirtyChange={(dirty, uncertain) => { rehearsalDirty = dirty; rehearsalUncertain = uncertain; }} />
          {/if}
        </div>
      </div>
    </div>
  </div>
</section>

<style>
  .settings-main, .settings-column { display: flex; flex-direction: column; min-inline-size: 0; }
  .settings-column { gap: 8px; }
  .settings-index { display: flex; flex-direction: column; gap: 8px; }
  .settings-head { display: flex; flex-direction: column; gap: 8px; }

  /* Drawn 36px tall inside the 42px track; taps count across 44px. */
  .settings[data-layout='phone'] .settings-theme button { position: relative; }
  .settings[data-layout='phone'] .settings-theme button::before { content: ''; position: absolute; inset: -4px 0; }
  .settings[data-layout='phone'] :global(.settings-row .ks-sub:not([data-tone='warning'])) { color: var(--planner-text-muted); }
  .settings[data-layout='phone'] .settings-back { margin-inline-start: -3px; }

  .settings-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-block-start: 8px; color: var(--planner-text-muted); font-size: 12px; }
  .settings-version { flex: 1; min-inline-size: 0; white-space: nowrap; }
  /* The app's own control: its button sits on the version's line, and its confirmation takes the line below. */
  .settings-account { display: contents; }
  .settings.settings .settings-account :global(button) { position: relative; box-sizing: border-box; block-size: var(--ks-btn); min-block-size: var(--ks-btn);
    padding: 0 12px; border: 1px solid var(--planner-border); border-radius: 8px; background: transparent; color: var(--planner-text-muted);
    font-size: 13px; font-weight: 400; cursor: pointer; }
  .settings-account :global(button::before) { content: ''; position: absolute; inset: -5px 0; }
  .settings.settings .settings-account :global(button:disabled) { background: transparent; opacity: 0.55; cursor: default; }
  .settings-account > :global(:not(button)) { flex: 1 1 100%; color: var(--planner-text); font-size: 13px; }

  /* A computer: the section list down the left edge of the page panel, the open section in a centered column. */
  .settings.settings-desktop { flex-direction: row; gap: 0; box-sizing: border-box; inline-size: 100%; max-inline-size: none; block-size: 100%;
    margin: 0; padding: 0; font-size: 13px; }
  .settings-side { display: flex; flex-direction: column; flex: 0 0 232px; box-sizing: border-box; gap: 2px; padding: 20px 12px 12px;
    border-inline-end: 1px solid var(--ks-faint); overflow-y: auto; }
  .settings-side-head { padding: 0 10px 12px; }
  .settings-side-title { font-size: 18px; font-weight: 600; letter-spacing: -0.02em; line-height: 28px; }
  .settings-nav { display: flex; flex-direction: column; gap: 2px; }
  .settings.settings .settings-nav-item { display: flex; align-items: center; gap: 10px; box-sizing: border-box; inline-size: 100%; block-size: 32px;
    min-block-size: 32px; padding: 0 10px; border: 0; border-radius: 6px; background: transparent; color: var(--planner-text-secondary);
    font-size: 13px; font-weight: 500; text-align: start; text-decoration: none; cursor: pointer; }
  .settings-nav-item :global(.k-icon) { color: var(--planner-text-muted); stroke-width: 2; }
  .settings.settings .settings-nav-item[aria-current='page'] { background: var(--ks-raised); color: var(--planner-text); }
  .settings-nav-item[aria-current='page'] :global(.k-icon) { color: var(--planner-accent); }
  .settings-nav-dot { inline-size: 7px; block-size: 7px; margin-inline-start: auto; border-radius: 50%; background: var(--planner-warning); }
  @media (hover: hover) {
    .settings.settings .settings-nav-item:hover { background: var(--planner-hover); color: var(--planner-text); }
  }
  .settings-desktop .settings-foot { margin: 0; padding-inline-start: 10px; }
  .settings-desktop .settings-main { flex: 1; overflow-y: auto; padding: 24px 40px 40px; }
  .settings-desktop .settings-column { box-sizing: border-box; inline-size: 100%; max-inline-size: 720px; margin-inline: auto; }
  .settings-desktop :global(.k-settings.ks-legacy) { inline-size: 100%; max-inline-size: none; }
</style>
