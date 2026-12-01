<script lang="ts">
  import { onMount, tick, type Snippet } from 'svelte';
  import Icon from '../ui/Icon.svelte';
  import type { IconName } from '../ui/icons';
  import { routeLabels, type PlannerDestination, type PlannerRoute } from './routes';
  import './planner-shell.css';

  type Theme = 'system' | 'light' | 'dark';
  export type SyncState = { label: string; tone: 'online' | 'offline' | 'checking' };

  interface Props {
    destinations: readonly PlannerDestination[];
    active?: PlannerRoute;
    /** Identify a route change within the same primary destination, such as a new task detail. */
    routeKey?: string;
    /** The parent commits navigation by updating active or routeKey after its guards pass. */
    onNavigate?: (destination: PlannerDestination) => void;
    children: Snippet;
    /** Notices that need attention, such as offline or route warnings. Shown in a strip under the top bar. */
    status?: Snippet;
    /** Controls that stay in the top bar at every width, such as search. */
    actions?: Snippet;
    /** The primary top-bar action, such as New task. Hidden on phones, where Capture is in the bottom bar. */
    primaryAction?: Snippet;
    /** Account controls. Desktop shows them in the sidebar footer; phones show them in the More sheet. */
    account?: Snippet;
    /** Workspace identity in the sidebar card. */
    workspace?: Snippet;
    /** Assistant (Dot) status card in the sidebar footer. */
    assistant?: Snippet;
    detail?: Snippet;
    detailLabel?: string;
    /** Badge counts beside navigation items. */
    counts?: Partial<Record<PlannerRoute, number | string>>;
    sync?: SyncState;
  }

  const workspaceRoutes = ['today', 'inbox', 'upcoming', 'calendar', 'projects', 'waiting', 'pullRequests', 'activity'] as const;
  const toolRoutes = ['capture', 'reminders', 'dayNotes'] as const;
  const preferenceRoutes = ['settings'] as const;
  const mobileRoutes = ['today', 'inbox', 'capture', 'calendar', 'projects'] as const;
  const mobileUtilities = ['upcoming', 'waiting', 'pullRequests', 'activity', 'reminders', 'dayNotes', 'settings'] as const;
  const themeKey = 'klaxon.planner.theme';
  const phoneQuery = '(max-width: 50rem)';

  const icons: Record<PlannerRoute, IconName> = {
    today: 'home', inbox: 'inbox', upcoming: 'upcoming', calendar: 'calendar', projects: 'layers', waiting: 'hourglass', pullRequests: 'github',
    capture: 'pluscircle', dayNotes: 'note', reminders: 'reminder', activity: 'activity', settings: 'settings',
  };

  let {
    destinations, active, routeKey, onNavigate, children, status, actions, primaryAction, account, workspace, assistant,
    detail, detailLabel = 'Task details', counts = {}, sync,
  }: Props = $props();

  const id = $props.id();
  const contentId = `${id}-planner-content`;
  const sheetId = `${id}-planner-more`;
  let main: HTMLElement | undefined = $state();
  let detailPanel: HTMLElement | undefined = $state();
  let moreButton: HTMLButtonElement | undefined = $state();
  let sheet: HTMLElement | undefined = $state();
  let moreOpen = $state(false);
  let phone = $state(typeof window !== 'undefined' && window.matchMedia(phoneQuery).matches);
  let theme = $state<Theme>(readTheme());
  let systemDark = $state(typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  let previousRoute: { active?: PlannerRoute; key?: string; hasDetail: boolean } | undefined;

  const routes = $derived(new Map(destinations.map(destination => [destination.id, destination])));
  const primary = $derived(orderedRoutes(workspaceRoutes, routes));
  const tools = $derived(orderedRoutes(toolRoutes, routes));
  const preferences = $derived(orderedRoutes(preferenceRoutes, routes));
  const bottom = $derived(orderedRoutes(mobileRoutes, routes));
  const moreRoutes = $derived(orderedRoutes(mobileUtilities, routes));
  const moreActive = $derived(moreRoutes.some(destination => destination.id === active));
  const hasSheet = $derived(bottom.length > 0);
  const effectiveDark = $derived(theme === 'dark' || (theme === 'system' && systemDark));

  onMount(() => {
    const media = window.matchMedia(phoneQuery);
    const scheme = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => {
      phone = media.matches;
      if (!phone) moreOpen = false;
    };
    const updateScheme = () => { systemDark = scheme.matches; };
    update();
    updateScheme();
    media.addEventListener('change', update);
    scheme.addEventListener('change', updateScheme);
    return () => {
      media.removeEventListener('change', update);
      scheme.removeEventListener('change', updateScheme);
    };
  });

  $effect(() => {
    // Paint the page behind the shell (overscroll, native window chrome) in the active theme.
    const root = document.documentElement;
    root.style.colorScheme = effectiveDark ? 'dark' : 'light';
    root.style.background = effectiveDark ? '#141519' : '#f7f8fa';
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', effectiveDark ? '#141519' : '#f7f8fa');
  });

  $effect(() => {
    const current = { active, key: routeKey, hasDetail: Boolean(detail) };
    const previous = previousRoute;
    previousRoute = current;
    if (previous && (current.active !== previous.active || current.key !== previous.key ||
      current.hasDetail !== previous.hasDetail)) {
      moreOpen = false;
      void tick().then(() => (detailPanel ?? main)?.focus());
    }
  });

  function orderedRoutes(ids: readonly PlannerRoute[], available: ReadonlyMap<PlannerRoute, PlannerDestination>) {
    return ids.flatMap(id => {
      const destination = available.get(id);
      return destination ? [destination] : [];
    });
  }

  function readTheme(): Theme {
    try {
      const saved = typeof window === 'undefined' ? null : window.localStorage.getItem(themeKey);
      // The approved Klaxon 2.0 reference is dark-first; System and Light stay one choice away.
      return saved === 'light' || saved === 'system' ? saved : 'dark';
    } catch {
      return 'dark';
    }
  }

  function setTheme(next: Theme) {
    theme = next;
    try {
      window.localStorage.setItem(themeKey, theme);
    } catch {
      // The current page can still use the selected theme when storage is unavailable.
    }
  }

  function changeTheme(event: Event & { currentTarget: HTMLSelectElement }) {
    const selected = event.currentTarget.value;
    setTheme(selected === 'light' || selected === 'system' ? selected : 'dark');
  }

  function navigate(event: MouseEvent, destination: PlannerDestination) {
    if (!onNavigate || event.defaultPrevented || event.button !== 0 ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    onNavigate(destination);
  }

  function skip(event: MouseEvent) {
    event.preventDefault();
    (detailPanel ?? main)?.focus();
  }

  async function toggleMore() {
    moreOpen = !moreOpen;
    if (!moreOpen) return;
    await tick();
    sheet?.querySelector<HTMLElement>('a, button, select')?.focus();
  }

  /** Escape closes task details through its own close control, so unsaved-change guards still apply. */
  function detailKey(event: KeyboardEvent) {
    if (event.key !== 'Escape' || event.defaultPrevented || !detailPanel) return;
    if (event.target instanceof Element && event.target.closest('dialog, select, [role="listbox"], [aria-expanded="true"]')) return;
    const close = detailPanel.querySelector<HTMLButtonElement>('.task-detail-close');
    if (!close || close.disabled) return;
    event.preventDefault();
    close.click();
  }

  function closeMore(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !moreOpen) return;
    event.preventDefault();
    event.stopPropagation();
    moreOpen = false;
    moreButton?.focus();
  }

  function countLabel(value: number | string) {
    return typeof value === 'number' ? (value === 1 ? '1 item' : `${value} items`) : `${value} items`;
  }
</script>

{#snippet links(items: PlannerDestination[], showCounts = true)}
  <ul class="planner-links">
    {#each items as destination (destination.id)}
      {@const count = showCounts ? counts[destination.id] : undefined}
      <li>
        <a href={destination.href} aria-current={destination.id === active ? 'page' : undefined}
          onclick={(event) => navigate(event, destination)}><Icon name={icons[destination.id]} class="planner-icon" /><span
            class="planner-link-label">{routeLabels[destination.id]}</span>{#if count !== undefined && count !== 0}<span
            class="planner-count"><span aria-hidden="true">{count}</span><span class="planner-sr">, {countLabel(count)}</span></span>{/if}</a>
      </li>
    {/each}
  </ul>
{/snippet}

{#snippet themeControl()}
  <label class="planner-theme">
    <span class="planner-theme-label">Theme</span>
    <select value={theme} onchange={changeTheme}>
      <option value="dark">Dark</option>
      <option value="light">Light</option>
      <option value="system">System</option>
    </select>
  </label>
{/snippet}

<div class="planner-shell" class:planner-has-rail={destinations.length > 0}
  class:planner-has-bottom={bottom.length > 0} data-planner-theme={theme}>
  <a class="planner-skip" href={`#${contentId}`} onclick={skip}>Skip to content</a>

  {#if destinations.length > 0}
    <aside class="planner-rail" aria-label="Klaxon">
      <span class="planner-brand"><span class="planner-logo" aria-hidden="true"><Icon name="bell" /></span>Klaxon</span>
      {#if workspace}<div class="planner-workspace-card">{@render workspace()}</div>{/if}
      {#if primary.length}
        <div class="planner-navlabel" aria-hidden="true">Workspace</div>
        <nav aria-label="Planner">{@render links(primary)}</nav>
      {/if}
      {#if tools.length}
        <div class="planner-navlabel" aria-hidden="true">Tools</div>
        <nav aria-label="Tools">{@render links(tools)}</nav>
      {/if}
      {#if !phone}
        <div class="planner-rail-footer">
          {#if preferences.length}
            <div class="planner-navlabel" aria-hidden="true">Preferences</div>
            <nav aria-label="Preferences">{@render links(preferences)}</nav>
          {/if}
          <div class="planner-rail-account">
            {@render themeControl()}
            {@render account?.()}
          </div>
          {@render assistant?.()}
        </div>
      {/if}
    </aside>
  {/if}

  <!-- While the phone More sheet is open it behaves as a modal: the page behind it is inert. -->
  <div class="planner-workspace" inert={phone && moreOpen}>
    <header class="planner-header">
      <span class="planner-brand planner-header-brand"><span class="planner-logo" aria-hidden="true"><Icon
        name="bell" /></span><span class="planner-brand-name">Klaxon</span></span>
      {#if active && destinations.length}
        <div class="planner-crumb"><span>Workspace</span><span aria-hidden="true">/</span><b>{routeLabels[active]}</b></div>
      {/if}
      <div class="planner-header-controls">
        {#if sync}
          <output class="planner-sync" data-tone={sync.tone} aria-label="Sync">
            <span class="planner-dot" aria-hidden="true"></span>{sync.label}</output>
        {/if}
        {@render actions?.()}
        <button class="planner-iconbtn" aria-label={effectiveDark ? 'Switch to light theme' : 'Switch to dark theme'}
          title={effectiveDark ? 'Switch to light theme' : 'Switch to dark theme'}
          onclick={() => setTheme(effectiveDark ? 'light' : 'dark')}><Icon name={effectiveDark ? 'sun' : 'moon'} /></button>
        {#if primaryAction}<div class="planner-primary-action">{@render primaryAction()}</div>{/if}
        {#if destinations.length === 0}
          {@render account?.()}
        {/if}
      </div>
    </header>
    {#if status}<div class="planner-status">{@render status()}</div>{/if}

    <main class="planner-main" class:planner-has-detail={detail} id={contentId} tabindex="-1" bind:this={main}>
      <div class="planner-view">{@render children()}</div>
      {#if detail}
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <section class="planner-detail" data-planner-detail aria-label={detailLabel} tabindex="-1" bind:this={detailPanel}
          onkeydown={detailKey}>
          {@render detail()}
        </section>
      {/if}
    </main>
  </div>

  {#if hasSheet}
    {#if phone && moreOpen}
      <!-- Pointer convenience only; keyboard users close the sheet with Escape or the More button. -->
      <div class="planner-scrim" aria-hidden="true" onclick={() => { moreOpen = false; }}></div>
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <section class="planner-sheet" id={sheetId} aria-label="More" bind:this={sheet} onkeydown={closeMore}>
        {#if workspace}<div class="planner-workspace-card">{@render workspace()}</div>{/if}
        {#if moreRoutes.length}
          <nav aria-label="More planner destinations">{@render links(moreRoutes)}</nav>
        {/if}
        <div class="planner-sheet-account">
          {@render themeControl()}
          {@render account?.()}
        </div>
        {@render assistant?.()}
      </section>
    {/if}
    <nav class="planner-bottom" aria-label="Planner">
      {@render links(bottom, false)}
      <button class="planner-more" bind:this={moreButton} aria-expanded={moreOpen} aria-controls={moreOpen ? sheetId : undefined}
        data-active={moreActive || undefined} onclick={toggleMore} onkeydown={closeMore}><Icon name="more" class="planner-icon" /><span
          class="planner-link-label">More</span></button>
    </nav>
  {/if}
</div>
