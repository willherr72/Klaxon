<script lang="ts">
  import { onMount, tick, type Snippet } from 'svelte';
  import Icon from '../ui/Icon.svelte';
  import KlaxonMark from '../ui/KlaxonMark.svelte';
  import { theme } from '../ui/theme.svelte';
  import type { IconName } from '../ui/icons';
  import { phoneSheet, type PhoneSheet } from './phone-sheet.svelte';
  import { backLayer } from '../ui/back-layer.svelte';
  import { sheetDrag } from '../ui/gestures';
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
    /** Search and other controls. Desktop shows them in the top bar; phones show them in the More sheet. */
    actions?: Snippet;
    /** The primary top-bar action, such as New task. Hidden on phones, where the Board's Add task row replaces it. */
    primaryAction?: Snippet;
    /** Sign out. Phones show it in the More sheet. Desktop has it in Settings, and in the top bar only while no
     *  workspace is open, when there is no Settings page to reach. */
    account?: Snippet;
    /** Workspace identity at the foot of the phone More sheet. */
    workspace?: Snippet;
    /** Assistant (Dot) status card in the desktop More menu. */
    assistant?: Snippet;
    detail?: Snippet;
    detailLabel?: string;
    /** Badge counts beside navigation items. */
    counts?: Partial<Record<PlannerRoute, number | string>>;
    /** Dot's suggestions waiting for a decision, shown on the phone More sheet. */
    dotPending?: number;
    /** Reminders that are due, named on the phone More sheet. */
    remindersDue?: number | string;
    onPhoneMoreChange?: (open: boolean) => void;
    sync?: SyncState;
  }

  // Desktop keeps Projects next to Board. The less frequent task views share one entry in More.
  // Everything else lives in the More menu; the Inbox also opens from the Board's Backlog panel.
  // The owner asked for three controls on the right and no more: search, New task and Settings. The theme and
  // Sign out are in Settings.
  const topRoutes = ['board', 'projects', 'calendar', 'pullRequests', 'dayNotes'] as const;
  // Today, Upcoming and Waiting are one Tasks page with its own tabs; menus list it once, through Today.
  const taskViews: readonly PlannerRoute[] = ['today', 'upcoming', 'waiting'];
  const desktopUtilities = ['inbox', 'today', 'reminders', 'capture', 'activity'] as const;
  // Phones follow the approved mockup: no top bar, and a bottom bar of Today, Calendar, Backlog, PRs and More.
  // Calendar and Backlog open as sheets over the Board. More stays short: Activity and the theme are in Settings,
  // the Inbox opens from the Backlog sheet and the full calendar from the Schedule sheet.
  const mobileUtilities = ['today', 'projects', 'dayNotes', 'reminders', 'dot', 'settings'] as const;
  type BottomItem = { key: string; label: string; icon: IconName; destination?: PlannerDestination; sheet?: PhoneSheet;
    count?: number | string; countLabel?: string };
  const phoneQuery = '(max-width: 50rem)';

  const icons: Record<PlannerRoute, IconName> = {
    board: 'board', today: 'home', inbox: 'inbox', upcoming: 'upcoming', calendar: 'calendar', projects: 'layers', waiting: 'hourglass', pullRequests: 'pullrequest',
    capture: 'pluscircle', dayNotes: 'note', reminders: 'reminder', activity: 'activity', dot: 'spark', settings: 'settings',
  };

  let {
    destinations, active, routeKey, onNavigate, children, status, actions, primaryAction, account, workspace, assistant,
    detail, detailLabel = 'Task details', counts = {}, dotPending, remindersDue, onPhoneMoreChange, sync,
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
  const bottom = $derived.by(() => {
    const board = routes.get('board'), calendar = routes.get('calendar'), pullRequests = routes.get('pullRequests');
    const items: BottomItem[] = [];
    if (board) {
      // Calendar opens the full phone calendar; the day's schedule sheet still opens from the Today screen.
      items.push({ key: 'today', label: 'Today', icon: 'board', destination: board },
        calendar ? { key: 'calendar', label: 'Calendar', icon: 'calendar', destination: calendar }
          : { key: 'calendar', label: 'Calendar', icon: 'calendar', sheet: 'calendar' },
        { key: 'backlog', label: 'Backlog', icon: 'inbox', sheet: 'backlog', count: counts.inbox, countLabel: 'in the inbox' });
    }
    if (pullRequests) {
      items.push({ key: 'prs', label: 'PRs', icon: 'pullrequest', destination: pullRequests, count: counts.pullRequests,
        countLabel: 'need attention' });
    }
    return items;
  });
  /** Phones with a bottom bar drop the top bar; a signed-in shell without a workspace keeps it for the account controls. */
  const barless = $derived(phone && bottom.length > 0);
  const moreRoutes = $derived(orderedRoutes(phone ? mobileUtilities : desktopUtilities, routes));
  const moreActive = $derived(moreRoutes.some(current));
  $effect(() => {
    if (!barless || !moreOpen) return;
    const notify = onPhoneMoreChange;
    notify?.(true);
    return () => notify?.(false);
  });

  /** What each row of the phone More sheet leads to, in a few words. */
  const moreHints = $derived<Partial<Record<PlannerRoute, string>>>({
    today: 'Upcoming, waiting and no date',
    projects: 'Work and personal',
    dayNotes: 'Day notes',
    reminders: remindersDue === undefined ? 'Due and upcoming' : remindersDue === 0 ? 'Nothing due'
      : `${remindersDue} due`,
    dot: dotPending === undefined ? 'Briefing and suggestions'
      : dotPending ? `${dotPending} ${dotPending === 1 ? 'suggestion' : 'suggestions'} waiting for you` : 'No suggestions waiting',
    settings: 'Connections, theme and activity',
  });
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
    // Desktop shows the darker window chrome around the page panel; phones show the page itself.
    const colour = phone ? (effectiveDark ? '#141519' : '#f7f8fa') : effectiveDark ? '#0f1013' : '#eceef2';
    root.style.background = colour;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', colour);
  });

  $effect(() => {
    const current = { active, key: routeKey, hasDetail: Boolean(detail) };
    const previous = previousRoute;
    previousRoute = current;
    if (previous && (current.active !== previous.active || current.key !== previous.key ||
      current.hasDetail !== previous.hasDetail)) {
      moreOpen = false;
      // A new page starts at its top; the panel is the scroller, so the browser does not do this itself.
      if (current.active !== previous.active && main) main.scrollTop = 0;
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

  /** Open a Board sheet from the bottom bar or More, going to the Board first when another page or a task is showing. */
  async function openBoardSheet(kind: PhoneSheet) {
    const board = routes.get('board');
    if (!board) return;
    moreOpen = false;
    phoneSheet.request = kind;
    if (active === 'board' && !detail) return;
    onNavigate?.(board);
    await tick();
    // A refused navigation (an unsaved draft, a pending save) leaves the request unanswered.
    if (active !== 'board' || detail) phoneSheet.request = undefined;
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

  // On phones the back button closes the More sheet before it leaves the page.
  backLayer(() => phone && moreOpen, () => { moreOpen = false; });

  async function toggleMore() {
    moreOpen = !moreOpen;
    if (!moreOpen) return;
    await tick();
    sheet?.querySelector<HTMLElement>(phone ? 'nav a, button' : 'a, button, select')?.focus();
  }

  /** Close the desktop menu when focus leaves it, so it never lingers behind other controls. */
  function leaveMenu(event: FocusEvent) {
    const next = event.relatedTarget;
    if (!phone && moreOpen && next instanceof Node && !sheet?.contains(next) && next !== menuButton) moreOpen = false;
  }

  /** Task details close through their own close control, so unsaved-change guards still apply. */
  function closeDetail() {
    const close = detailPanel?.querySelector<HTMLButtonElement>('.task-detail-close');
    if (!close || close.disabled) return false;
    close.click();
    return true;
  }

  function detailKey(event: KeyboardEvent) {
    if (event.key !== 'Escape' || event.defaultPrevented || !detailPanel) return;
    if (event.target instanceof Element && event.target.closest('dialog, select, [role="listbox"], [aria-expanded="true"]')) return;
    if (closeDetail()) event.preventDefault();
  }

  /** Controls, cards and anything a view marks with data-keeps-detail are not empty space. */
  const keepsDetail = 'a, button, input, select, textarea, label, summary, dialog, [contenteditable]:not([contenteditable="false"]), '
    + '[draggable="true"], [role="button"], [role="link"], [role="option"], [role="menuitem"], [role="checkbox"], [role="tab"], '
    + '[role="slider"], [data-keeps-detail]';
  let emptyPress: { x: number; y: number } | undefined;

  function emptySpace(target: EventTarget | null) {
    return target instanceof Element && !detailPanel?.contains(target) && !target.closest(keepsDetail);
  }

  function pressMain(event: PointerEvent) {
    emptyPress = detail && event.isPrimary && event.button === 0 && emptySpace(event.target)
      ? { x: event.clientX, y: event.clientY } : undefined;
  }

  /** A pointer convenience: a click on empty space beside task details closes them, as Escape does. Drags and swipes do not. */
  function clickMain(event: MouseEvent) {
    const press = emptyPress;
    emptyPress = undefined;
    if (!press || event.defaultPrevented || !emptySpace(event.target)) return;
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 6) return;
    closeDetail();
  }

  function closeMore(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !moreOpen) return;
    // Escape inside search, which opens from the phone More sheet, closes only search.
    if (event.target instanceof Element && event.target.closest('dialog')) return;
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
      {@const label = destination.id === 'today' ? 'Tasks' : destination.id === 'dayNotes' ? 'Notes' : routeLabels[destination.id]}
      <li>
        <a href={destination.href} aria-current={current(destination) ? 'page' : undefined}
          onclick={(event) => navigate(event, destination)}><Icon name={destination.id === 'today' ? 'list' : icons[destination.id]}
            class="planner-icon" />{#if destination.id === 'pullRequests'}<span class="planner-pr-short"
            aria-hidden="true">PRs</span>{/if}<span class="planner-link-label">{label}</span>{#if count !== undefined && count !== 0}<span
            class="planner-count"><span aria-hidden="true">{count}</span><span class="planner-sr">, {countLabel(count)}</span></span>{/if}</a>
      </li>
    {/each}
  </ul>
{/snippet}

{#snippet tab(item: BottomItem)}
  <Icon name={item.icon} class="planner-icon" /><span class="planner-link-label">{item.label}</span>{#if item.count !== undefined && item.count !== 0}<span
    class="planner-tab-count"><span aria-hidden="true">{item.count}</span><span class="planner-sr">, {item.count} {item.countLabel}</span></span>{/if}
{/snippet}

<div class="planner-shell" class:planner-has-nav={destinations.length > 0}
  class:planner-has-bottom={bottom.length > 0} class:planner-barless={barless} data-planner-theme={theme.value}>
  <a class="planner-skip" href={`#${contentId}`} onclick={skip}>Skip to content</a>

  <!-- While the phone More sheet is open it behaves as a modal: the page behind it is inert. -->
  <div class="planner-workspace" inert={phone && moreOpen}>
    {#if !barless}
    <header class="planner-header">
      <span class="planner-brand planner-header-brand"><KlaxonMark size={22} /><span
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
          <output class="planner-sync" data-tone={sync.tone} title={sync.label} aria-label="Sync">
            <span class="planner-dot" aria-hidden="true"></span>{sync.label}</output>
        {/if}
        {@render actions?.()}
        {#if primaryAction}<div class="planner-primary-action">{@render primaryAction()}</div>{/if}
        {#if destinations.length === 0}
          {@render account?.()}
        {:else if !phone && settings}
          <a class="planner-iconbtn planner-settings-link" href={settings.href} aria-label="Settings" title="Settings"
            aria-current={active === 'settings' ? 'page' : undefined}
            onclick={(event) => navigate(event, settings)}><Icon name="settings" /></a>
        {/if}
      </div>
    </header>
    {/if}
    {#if status}<div class="planner-status">{@render status()}</div>{/if}

    <!-- Clicking empty space is a pointer shortcut; keyboard users close task details with Escape or the close button. -->
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
    <main class="planner-main" class:planner-has-detail={detail} id={contentId} tabindex="-1" bind:this={main}
      onpointerdown={pressMain} onclick={clickMain}>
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
    {#if phone}
      {#if moreOpen}
        <!-- Pointer convenience only; keyboard users close the sheet with Escape or its Close button. -->
        <div class="planner-scrim" aria-hidden="true" onclick={() => { moreOpen = false; }}></div>
      {/if}
      <!-- Stays mounted while closed so search and its Ctrl+K shortcut keep working; CSS hides it. -->
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <!-- Dragging the sheet down by its grabber or title, or from the top of its list, closes it like Close does. -->
      <section class="planner-sheet" id={sheetId} aria-label="More" data-open={moreOpen || undefined} bind:this={sheet} onkeydown={closeMore}
        use:sheetDrag={{ enabled: moreOpen, onClose: () => { moreOpen = false; moreButton?.focus(); },
          handle: '.planner-sheet-grab, .planner-sheet-head' }}>
        <span class="planner-sheet-grab" aria-hidden="true"></span>
        <div class="planner-sheet-head">
          <h2>More</h2>
          <button class="planner-sheet-close" aria-label="Close" onclick={() => { moreOpen = false; moreButton?.focus(); }}><Icon name="close" /></button>
        </div>
        {#if actions}<div class="planner-sheet-actions">{@render actions()}</div>{/if}
        <nav class="planner-sheet-nav" aria-label="More planner destinations">
          <ul>
            {#each moreRoutes as destination (destination.id)}
              <li>
                <!-- Named by its label alone; the hint is its description. -->
                <a class="planner-sheet-row" href={destination.href} aria-current={current(destination) ? 'page' : undefined}
                  aria-labelledby={`${sheetId}-${destination.id}`} aria-describedby={`${sheetId}-${destination.id}-hint`}
                  onclick={(event) => navigate(event, destination)}><Icon name={destination.id === 'today' ? 'list' : icons[destination.id]}
                    class="planner-icon" /><span class="planner-sheet-text"><span class="planner-link-label" id={`${sheetId}-${destination.id}`}>{destination.id === 'today'
                      ? 'Tasks' : destination.id === 'dayNotes' ? 'Notes' : routeLabels[destination.id]}</span><span
                    class="planner-sheet-hint" id={`${sheetId}-${destination.id}-hint`}>{moreHints[destination.id]}</span></span>{#if destination.id === 'dot' && dotPending}<span
                    class="planner-sheet-pill" aria-hidden="true">{dotPending}</span>{/if}<Icon name="right" class="planner-sheet-chevron" /></a>
              </li>
            {/each}
          </ul>
        </nav>
        <div class="planner-sheet-foot">
          {#if sync}
            <span class="planner-sync" data-tone={sync.tone} title={sync.label}><span class="planner-dot" aria-hidden="true"></span></span>
          {/if}
          {#if workspace}<div class="planner-sheet-workspace">{@render workspace()}</div>{/if}
          {#if sync}<output class="planner-sheet-sync" aria-label="Sync">{sync.label}</output>{/if}
          <div class="planner-sheet-account">{@render account?.()}</div>
        </div>
      </section>
    {/if}
    <nav class="planner-bottom" aria-label="Planner">
      {#each bottom as item (item.key)}
        {#if item.destination}
          {@const destination = item.destination}
          <a class="planner-tab" href={destination.href} aria-current={current(destination) ? 'page' : undefined}
            onclick={(event) => navigate(event, destination)}>{@render tab(item)}</a>
        {:else if item.sheet}
          {@const kind = item.sheet}
          <button class="planner-tab" aria-haspopup="dialog" onclick={() => openBoardSheet(kind)}>{@render tab(item)}</button>
        {/if}
      {/each}
      <button class="planner-tab planner-more" bind:this={moreButton} aria-expanded={moreOpen} aria-controls={moreOpen ? sheetId : undefined}
        data-active={moreActive || undefined} onclick={toggleMore} onkeydown={closeMore}><Icon name="more" class="planner-icon" /><span
          class="planner-link-label">More</span></button>
    </nav>
  {/if}
</div>
