<script lang="ts">
  import { onMount, tick, type Snippet } from 'svelte';
  import { routeLabels, type PlannerDestination, type PlannerRoute } from './routes';
  import './planner-shell.css';

  type Theme = 'system' | 'light' | 'dark';

  interface Props {
    destinations: readonly PlannerDestination[];
    active?: PlannerRoute;
    /** Identify a route change within the same primary destination, such as a new task detail. */
    routeKey?: string;
    /** The parent commits navigation by updating active or routeKey after its guards pass. */
    onNavigate?: (destination: PlannerDestination) => void;
    children: Snippet;
    status?: Snippet;
    /** Controls that stay in the header at every width, such as search. */
    actions?: Snippet;
    /** Account controls. Desktop shows them in the header; phones show them in the More sheet. */
    account?: Snippet;
    detail?: Snippet;
    detailLabel?: string;
  }

  const desktopRoutes = ['today', 'inbox', 'upcoming', 'calendar', 'projects', 'waiting'] as const;
  const desktopUtilities = ['capture', 'dayNotes', 'reminders', 'activity', 'settings'] as const;
  const mobileRoutes = ['today', 'inbox', 'capture', 'calendar'] as const;
  const mobileUtilities = ['projects', 'upcoming', 'waiting', 'dayNotes', 'reminders', 'activity', 'settings'] as const;
  const themeKey = 'klaxon.planner.theme';
  const phoneQuery = '(max-width: 39.99rem)';

  // 24px stroke icons. Each one is decorative; the visible label names the destination.
  const icons: Record<PlannerRoute | 'more', string> = {
    today: 'M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z',
    inbox: 'M9 6.5h11M9 12h11M9 17.5h11M4 5.5l1 1 2-2M4 11l1 1 2-2M4.5 17.5h1',
    upcoming: 'M4 6.5h16v13H4zM4 10.5h16M8 4v4M16 4v4M10 15h6M13 12.5l2.5 2.5-2.5 2.5',
    calendar: 'M4 6.5h16v13H4zM4 10.5h16M8 4v4M16 4v4M8 14h2M14 14h2M8 17h2',
    projects: 'M3.5 7.5V18a1.5 1.5 0 0 0 1.5 1.5h14a1.5 1.5 0 0 0 1.5-1.5V9.5A1.5 1.5 0 0 0 19 8h-7l-2-2.5H5A1.5 1.5 0 0 0 3.5 7v.5',
    waiting: 'M7 3.5h10M7 20.5h10M8 3.5v3l4 5 4-5v-3M8 20.5v-3l4-5 4 5v3',
    capture: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17ZM12 8v8M8 12h8',
    dayNotes: 'M6 3.5h10.5L19 6v14.5H6zM9 9h7M9 12.5h7M9 16h4',
    reminders: 'M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0',
    activity: 'M3 12h4l2.5-6 5 12 2.5-6h4',
    settings: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 4.5v5M9 14.5v5',
    more: 'M5.5 12h.01M12 12h.01M18.5 12h.01',
  };

  let {
    destinations, active, routeKey, onNavigate, children, status, actions, account, detail, detailLabel = 'Task details',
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
  let previousRoute: { active?: PlannerRoute; key?: string; hasDetail: boolean } | undefined;

  const routes = $derived(new Map(destinations.map(destination => [destination.id, destination])));
  const primary = $derived(orderedRoutes(desktopRoutes, routes));
  const utilities = $derived(orderedRoutes(desktopUtilities, routes));
  const bottom = $derived(orderedRoutes(mobileRoutes, routes));
  const moreRoutes = $derived(orderedRoutes(mobileUtilities, routes));
  const moreActive = $derived(moreRoutes.some(destination => destination.id === active));
  const hasSheet = $derived(bottom.length > 0);

  onMount(() => {
    const media = window.matchMedia(phoneQuery);
    const update = () => {
      phone = media.matches;
      if (!phone) moreOpen = false;
    };
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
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
      return saved === 'light' || saved === 'dark' ? saved : 'system';
    } catch {
      return 'system';
    }
  }

  function changeTheme(event: Event & { currentTarget: HTMLSelectElement }) {
    const selected = event.currentTarget.value;
    theme = selected === 'light' || selected === 'dark' ? selected : 'system';
    try {
      window.localStorage.setItem(themeKey, theme);
    } catch {
      // The current page can still use the selected theme when storage is unavailable.
    }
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

  function closeMore(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !moreOpen) return;
    event.preventDefault();
    event.stopPropagation();
    moreOpen = false;
    moreButton?.focus();
  }
</script>

{#snippet icon(name: PlannerRoute | 'more')}
  <svg class="planner-icon" data-icon={name} viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d={icons[name]} /></svg>
{/snippet}

{#snippet links(items: PlannerDestination[])}
  <ul class="planner-links">
    {#each items as destination (destination.id)}
      <li>
        <a href={destination.href} aria-current={destination.id === active ? 'page' : undefined}
          onclick={(event) => navigate(event, destination)}>{@render icon(destination.id)}<span>{routeLabels[destination.id]}</span></a>
      </li>
    {/each}
  </ul>
{/snippet}

{#snippet themeControl()}
  <label class="planner-theme">
    <span class="planner-theme-label">Theme</span>
    <select value={theme} onchange={changeTheme}>
      <option value="system">System</option>
      <option value="light">Light</option>
      <option value="dark">Dark</option>
    </select>
  </label>
{/snippet}

<div class="planner-shell" class:planner-has-rail={destinations.length > 0}
  class:planner-has-bottom={bottom.length > 0} data-planner-theme={theme}>
  <a class="planner-skip" href={`#${contentId}`} onclick={skip}>Skip to content</a>

  {#if destinations.length > 0}
    <aside class="planner-rail" aria-label="Klaxon">
      <span class="planner-brand"><span class="planner-mark" aria-hidden="true"></span>Klaxon</span>
      {#if primary.length}
        <nav aria-label="Planner">{@render links(primary)}</nav>
      {/if}
      {#if utilities.length}
        <nav aria-label="Workspace">{@render links(utilities)}</nav>
      {/if}
      {#if !phone}
        <!-- Desktop keeps theme and account controls in the quiet sidebar footer, out of the list's way. -->
        <div class="planner-rail-account">
          {@render themeControl()}
          {@render account?.()}
        </div>
      {/if}
    </aside>
  {/if}

  <div class="planner-workspace">
    <header class="planner-header">
      <span class="planner-brand planner-header-brand"><span class="planner-mark" aria-hidden="true"></span><span
        class="planner-brand-name">Klaxon</span></span>
      {#if status}
        <div class="planner-status">{@render status()}</div>
      {/if}
      <div class="planner-header-controls">
        {@render actions?.()}
        {#if destinations.length === 0}
          {@render themeControl()}
          {@render account?.()}
        {/if}
      </div>
    </header>

    <main class="planner-main" class:planner-has-detail={detail} id={contentId} tabindex="-1" bind:this={main}>
      <div class="planner-view">{@render children()}</div>
      {#if detail}
        <section class="planner-detail" data-planner-detail aria-label={detailLabel} tabindex="-1" bind:this={detailPanel}>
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
        {#if moreRoutes.length}
          <nav aria-label="More planner destinations">{@render links(moreRoutes)}</nav>
        {/if}
        <div class="planner-sheet-account">
          {@render themeControl()}
          {@render account?.()}
        </div>
      </section>
    {/if}
    <nav class="planner-bottom" aria-label="Planner">
      {@render links(bottom)}
      <button class="planner-more" bind:this={moreButton} aria-expanded={moreOpen} aria-controls={moreOpen ? sheetId : undefined}
        data-active={moreActive || undefined} onclick={toggleMore} onkeydown={closeMore}>{@render icon('more')}<span>More</span></button>
    </nav>
  {/if}
</div>
