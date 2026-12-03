<script lang="ts">
  import { onMount, tick, type Snippet } from 'svelte';
  import Icon from '../ui/Icon.svelte';
  import KlaxonMark from '../ui/KlaxonMark.svelte';
  import { setTheme, theme } from '../ui/theme.svelte';
  import type { IconName } from '../ui/icons';
  import { routeLabels, type PlannerDestination, type PlannerRoute } from './routes';
  import './planner-shell.css';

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

  // Desktop keeps the daily places in the top bar; everything else lives in the More menu.
  const topRoutes = ['board', 'inbox', 'calendar', 'pullRequests', 'dayNotes'] as const;
  // Today, Upcoming and Waiting are one Tasks page with its own tabs; menus list it once, through Today.
  const taskViews: readonly PlannerRoute[] = ['today', 'upcoming', 'waiting'];
  const desktopUtilities = ['today', 'projects', 'capture', 'reminders', 'activity'] as const;
  // Phones keep four destinations plus More in the bottom bar, as in the approved mockup.
  const mobileRoutes = ['board', 'calendar', 'inbox', 'pullRequests'] as const;
  const mobileUtilities = ['today', 'capture', 'projects', 'reminders', 'dayNotes', 'activity', 'settings'] as const;
  const phoneQuery = '(max-width: 50rem)';

  const icons: Record<PlannerRoute, IconName> = {
    board: 'board', today: 'home', inbox: 'inbox', upcoming: 'upcoming', calendar: 'calendar', projects: 'layers', waiting: 'hourglass', pullRequests: 'github',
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
  let menuButton: HTMLButtonElement | undefined = $state();
  let sheet: HTMLElement | undefined = $state();
  let moreOpen = $state(false);
  let phone = $state(typeof window !== 'undefined' && window.matchMedia(phoneQuery).matches);
  let systemDark = $state(typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  let previousRoute: { active?: PlannerRoute; key?: string; hasDetail: boolean } | undefined;

  const routes = $derived(new Map(destinations.map(destination => [destination.id, destination])));
  const top = $derived(orderedRoutes(topRoutes, routes));
  const settings = $derived(routes.get('settings'));
  const bottom = $derived(orderedRoutes(mobileRoutes, routes));
  const moreRoutes = $derived(orderedRoutes(phone ? mobileUtilities : desktopUtilities, routes));
  const moreActive = $derived(moreRoutes.some(current));
  const hasSheet = $derived(bottom.length > 0);
  const effectiveDark = $derived(theme.value === 'dark' || (theme.value === 'system' && systemDark));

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

  /** The Tasks entry stands for all three task views. */
  function current(destination: PlannerDestination) {
    return destination.id === active || (destination.id === 'today' && !!active && taskViews.includes(active));
  }

  function orderedRoutes(ids: readonly PlannerRoute[], available: ReadonlyMap<PlannerRoute, PlannerDestination>) {
    return ids.flatMap(id => {
      const destination = available.get(id);
      return destination ? [destination] : [];
    });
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

  /** Close the desktop menu when focus leaves it, so it never lingers behind other controls. */
  function leaveMenu(event: FocusEvent) {
    const next = event.relatedTarget;
    if (!phone && moreOpen && next instanceof Node && !sheet?.contains(next) && next !== menuButton) moreOpen = false;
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
    (phone ? moreButton : menuButton)?.focus();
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
        <a href={destination.href} aria-current={current(destination) ? 'page' : undefined}
          onclick={(event) => navigate(event, destination)}><Icon name={destination.id === 'today' ? 'list' : icons[destination.id]}
            class="planner-icon" /><span class="planner-link-label">{destination.id === 'today' ? 'Tasks' : routeLabels[destination.id]}</span>{#if count !== undefined && count !== 0}<span
            class="planner-count"><span aria-hidden="true">{count}</span><span class="planner-sr">, {countLabel(count)}</span></span>{/if}</a>
      </li>
    {/each}
  </ul>
{/snippet}

<div class="planner-shell" class:planner-has-nav={destinations.length > 0}
  class:planner-has-bottom={bottom.length > 0} data-planner-theme={theme.value}>
  <a class="planner-skip" href={`#${contentId}`} onclick={skip}>Skip to content</a>

  <!-- While the phone More sheet is open it behaves as a modal: the page behind it is inert. -->
  <div class="planner-workspace" inert={phone && moreOpen}>
    <header class="planner-header">
      <span class="planner-brand planner-header-brand"><KlaxonMark size={26} /><span
        class="planner-brand-name">Klaxon</span></span>
      {#if top.length || (!phone && moreRoutes.length)}
        <div class="planner-topnav">
          {#if top.length}<nav aria-label="Planner">{@render links(top)}</nav>{/if}
          {#if !phone && destinations.length}
            <div class="planner-menu-anchor">
              <button class="planner-menu-button" bind:this={menuButton} aria-expanded={moreOpen} aria-controls={moreOpen ? sheetId : undefined}
                data-active={moreActive || undefined} onclick={toggleMore} onkeydown={closeMore}>More<Icon name="down" class="planner-menu-caret" /></button>
              {#if moreOpen}
                <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
                <section class="planner-menu" id={sheetId} aria-label="More" bind:this={sheet} onkeydown={closeMore} onfocusout={leaveMenu}>
                  {#if moreRoutes.length}
                    <nav aria-label="More planner destinations">{@render links(moreRoutes)}</nav>
                  {/if}
                  {@render assistant?.()}
                </section>
              {/if}
            </div>
          {/if}
        </div>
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
        {:else if !phone}
          <!-- Desktop keeps the workspace and account in reach; phones show them in the More sheet. -->
          {#if settings}
            <a class="planner-iconbtn planner-settings-link" href={settings.href} aria-label="Settings" title="Settings"
              aria-current={active === 'settings' ? 'page' : undefined}
              onclick={(event) => navigate(event, settings)}><Icon name="settings" /></a>
          {/if}
          {#if workspace}<div class="planner-workspace-card planner-header-workspace">{@render workspace()}</div>{/if}
          <div class="planner-header-account">{@render account?.()}</div>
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

  {#if !phone && moreOpen}
    <!-- Pointer convenience only; keyboard users close the menu with Escape or by leaving it. -->
    <div class="planner-menu-scrim" aria-hidden="true" onclick={() => { moreOpen = false; }}></div>
  {/if}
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
