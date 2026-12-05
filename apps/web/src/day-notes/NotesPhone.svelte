<script module lang="ts">
  import { SvelteMap } from 'svelte/reactivity';
  import type { Save } from './contract';

  /** Text that is not saved yet. Kept per day, so showing another day never drops it. */
  type Draft = {
    body: string;
    /** The saved revision this text was typed over. */
    expectedRevision: number;
    /** The save that is out, or whose answer never arrived. It is sent again as the same operation. */
    attempt?: Save;
    /** The newer revision the workspace reported when it refused a save. */
    reviewRevision?: number;
    failed?: boolean;
  };
  /** Text whose save was refused after its page had closed, by workspace. The Notes page for that workspace takes it back. */
  const orphaned = new SvelteMap<string, Partial<Record<string, Draft>>>();
</script>

<script lang="ts">
  import { onDestroy, onMount, untrack, type Snippet } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import type { ConvexClient } from 'convex/browser';
  import { validDate } from '../calendar/calendar-clock';
  import { conflictRevision, errorCode } from '../contracts';
  import { recoverDraft } from '../draft-recovery';
  import { localDate as dateInZone, queries } from '../overview/queries';
  import Icon from '../ui/Icon.svelte';
  import Toast from '../ui/Toast.svelte';
  import WeekStrip, { weekOf } from '../ui/WeekStrip.svelte';
  import { watchQuery } from '../watch-query';
  import { getNote, saveNote, type Note } from './contract';
  import '../ui/phone-pages.css';

  /** The phone Notes page, from the approved artboard: a week strip, one day's note that saves by itself, and the week's earlier notes. */
  let { client, workspaceId, connectionCount, disabled = false, localDate: routeDate, tabs, onSelectDate, onDirtyChange, onUnauthenticated,
    onWorkspaceUnavailable }: {
    client: ConvexClient; workspaceId: string; connectionCount?: number; disabled?: boolean;
    /** The Notes and Thoughts tabs, shown in the header. */
    tabs?: Snippet;
    /** The date in the route (YYYY-MM-DD), or undefined for today. */
    localDate?: string;
    /** Ask the app to show another date (it updates the route, then passes the new localDate back). */
    onSelectDate: (date: string) => void;
    /**
     * True while some text cannot be saved without a choice or another try. Text that only waits to be saved does
     * not count: it is sent when the page is left.
     */
    onDirtyChange?: (dirty: boolean) => void;
    onUnauthenticated: () => void; onWorkspaceUnavailable: () => void;
  } = $props();

  /** How long typing must rest before the note is saved. */
  const pause = 800;
  /** The workspace's limit, in characters. */
  const maxLength = 65_536;
  let timezone = $state('');
  let zoneError = $state(false);
  let zoneReload = $state(0);
  let now = $state(Date.now());
  /** The saved notes of the shown week, by date; null is a day without a note, a missing date is still loading. */
  let notes = $state<Partial<Record<string, Note | null>>>({});
  let readErrors = $state<Partial<Record<string, 'duplicate' | 'unavailable'>>>({});
  let drafts = $state<Partial<Record<string, Draft>>>({});
  let reload = $state(0);
  let picker = $state<HTMLInputElement>();
  let toast = $state<{ message: string; tone?: 'error'; key: number }>();
  let toastKey = 0;
  let denied = false;
  let alive = true;
  let timer: number | undefined;
  /** Days with a save on its way. */
  const sending = new SvelteSet<string>();

  const offline = $derived(connectionCount === undefined);
  const locked = $derived(disabled || offline);
  const today = $derived(timezone ? dateInZone(now, timezone) : '');
  /** The shown day; empty until the planner's time zone is known, when the route names no date. */
  const shown = $derived(routeDate && validDate(routeDate) ? routeDate : today);
  const week = $derived(weekOf(shown));
  const weekStart = $derived(week[0] ?? '');
  const note = $derived(notes[shown]);
  const draft = $derived(drafts[shown]);
  const text = $derived(draft?.body ?? note?.body ?? '');
  const readError = $derived(readErrors[shown]);
  const conflict = $derived(conflicted(shown));
  /** The saved note has caught up with the revision a refused save reported, so both versions are known. */
  const reviewable = $derived(!locked && note !== undefined && (note?.revision ?? 0) >= (draft?.reviewRevision ?? 0));
  const dirty = $derived(Object.keys(drafts).length > 0);
  /** Days whose text cannot send itself: a save failed, or another device changed the note first. */
  const held = $derived(Object.keys(drafts).filter(unsendable));
  /** Those days other than the shown one, which has its own notice. */
  const heldElsewhere = $derived(held.filter(date => date !== shown).sort());
  const status = $derived(draft ? offline || conflict || draft.failed ? 'Not saved' : 'Saving…' : note ? 'Saved' : '');
  const dayFormat = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' });
  const dayName = (date: string) => dayFormat.format(new Date(date + 'T12:00:00Z'));
  const written = (date: string) => (drafts[date]?.body ?? notes[date]?.body ?? '').trim() !== '';
  const firstLine = (date: string) => (drafts[date]?.body ?? notes[date]?.body ?? '').split('\n').find(line => line.trim())?.trim() ?? '';
  const marked = $derived(new Set(week.filter(written)));
  const earlier = $derived(week.filter(date => date < shown && written(date)).reverse());

  // A page that comes back after signing in again gets its unsaved text back.
  const restored = recoverDraft(untrack(() => JSON.stringify(['notes-phone', workspaceId])),
    () => Object.keys(drafts).length ? $state.snapshot(drafts) : undefined);
  if (restored) drafts = restored;

  onMount(() => {
    const clock = window.setInterval(() => { now = Date.now(); }, 60_000);
    // A phone may stop timers once the app is in the background, so save before that.
    const hide = () => { if (document.visibilityState === 'hidden') saveAll(); };
    document.addEventListener('visibilitychange', hide);
    return () => {
      window.clearInterval(clock);
      document.removeEventListener('visibilitychange', hide);
    };
  });
  // Text whose save was refused once its page had closed comes back here, unless newer text was typed since.
  $effect(() => {
    const left = orphaned.get(workspaceId);
    if (!left) return;
    untrack(() => {
      orphaned.delete(workspaceId);
      drafts = { ...left, ...drafts };
    });
  });
  $effect(() => {
    const value = held.length > 0;
    // The app forgets what a page reported whenever the route changes, so say it again for each shown day.
    void shown;
    untrack(() => onDirtyChange?.(value));
  });
  onDestroy(() => {
    alive = false;
    // Send what is unsaved even without a connection: the client delivers it once it reconnects.
    saveAll(true);
    onDirtyChange?.(false);
  });

  function notify(message: string, tone: 'error' | undefined = undefined) {
    toast = { message, tone, key: ++toastKey };
  }

  function refuse(error: unknown) {
    const code = errorCode(error);
    if (code === 'UNAUTHENTICATED') onUnauthenticated();
    else if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') onWorkspaceUnavailable();
    else return false;
    return true;
  }

  /**
   * Another device saved over the revision this text was typed on. A save that is out is not a conflict yet:
   * its own new revision arrives before its answer does.
   */
  function conflicted(date: string) {
    const mine = drafts[date];
    if (!mine || mine.attempt) return false;
    const saved = notes[date];
    return mine.reviewRevision !== undefined || (saved !== undefined && (saved?.revision ?? 0) !== mine.expectedRevision);
  }

  function unsendable(date: string) {
    return Boolean(drafts[date]?.failed) || conflicted(date);
  }

  $effect(() => {
    void zoneReload;
    zoneError = false;
    const stop = watchQuery(client, queries.preferences, { workspaceId }, value => {
      zoneError = false;
      timezone = value.timezone;
    }, error => {
      // Without the planner's time zone the page cannot tell which day is today.
      if (!refuse(error)) zoneError = true;
    });
    return stop;
  });

  // Showing another day sends the unsaved text at once instead of waiting out the pause.
  let previous = '';
  $effect(() => {
    const date = shown;
    untrack(() => {
      // Text that could not be saved stays with its day; the page keeps saying so above the note until it is settled.
      if (previous && previous !== date) saveAll();
      previous = date;
    });
  });

  // One read per day of the shown week: the strip's dots, the earlier notes and the shown note all come from them.
  $effect(() => {
    void reload;
    if (!weekStart) return;
    notes = {};
    readErrors = {};
    const stops = weekOf(weekStart).map(date => {
      let active = true;
      const stop = watchQuery(client, getNote, { workspaceId, localDate: date }, value => {
        if (!active || denied) return;
        delete readErrors[date];
        notes[date] = value.note;
        // The saved note already says what was typed, so nothing is left to save or to choose between.
        const mine = drafts[date];
        if (mine && !mine.attempt && mine.body === (value.note?.body ?? '')) delete drafts[date];
      }, error => {
        if (!active || denied) return;
        if (refuse(error)) { denied = true; return; }
        delete notes[date];
        readErrors[date] = errorCode(error) === 'DAY_NOTE_DATE_CONFLICT' ? 'duplicate' : 'unavailable';
      });
      return () => { active = false; stop(); };
    });
    return () => { for (const stop of stops) stop(); };
  });

  // A returning connection sends what was typed before it dropped, and tries failed saves once more.
  $effect(() => {
    if (connectionCount === undefined) return;
    untrack(() => {
      for (const mine of Object.values(drafts)) if (mine?.failed) mine.failed = false;
      if (dirty) schedule();
    });
  });

  function schedule() {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => saveAll(), pause);
  }

  function saveAll(evenOffline = false) {
    window.clearTimeout(timer);
    if (offline && !evenOffline) return;
    for (const date of Object.keys(drafts)) void save(date);
  }

  /** Save a day's unsaved text. Typing goes on meanwhile; text typed during a save is saved after it, over the new revision. */
  async function save(date: string) {
    if (sending.has(date) || unsendable(date)) return;
    // Read once: after the page is gone, the rest of a save must not depend on its properties.
    const sender = client;
    const scope = workspaceId;
    sending.add(date);
    let request: Save | undefined;
    try {
      for (let mine = drafts[date]; mine; mine = drafts[date]) {
        // A plain copy: the client must not be handed reactive state.
        request = mine.attempt ? $state.snapshot(mine.attempt) : { workspaceId: scope, localDate: date, operationId: crypto.randomUUID(),
          expectedRevision: mine.expectedRevision, body: mine.body };
        mine.attempt = request;
        const receipt = await sender.mutation(saveNote, request);
        const saved = notes[date];
        // The answer can arrive before the read does; without this the field would show the older note for a moment.
        if (saved !== undefined && (saved?.revision ?? 0) < receipt.revision) {
          notes[date] = { publicId: receipt.targetPublicId, localDate: date, revision: receipt.revision, body: request.body };
        }
        const latest = drafts[date];
        if (!latest || latest.body === request.body) {
          delete drafts[date];
          return;
        }
        drafts[date] = { body: latest.body, expectedRevision: receipt.revision };
        if (alive) {
          schedule();
          return;
        }
        // The page is gone, so nothing will run the pause: send the rest now.
      }
    } catch (error) {
      const mine = drafts[date];
      if (!mine || !request) return;
      const code = errorCode(error);
      // Without a code the save may still have landed, so the same operation is kept for the next try.
      if (code) mine.attempt = undefined;
      if (code === 'REVISION_CONFLICT') mine.reviewRevision = conflictRevision(error) ?? request.expectedRevision + 1;
      else mine.failed = true;
      if (!alive) {
        // Nobody is left to show the refusal, so the text waits for the next time Notes is open.
        if (code !== 'UNAUTHENTICATED' && code !== 'WORKSPACE_UNAVAILABLE' && code !== 'FORBIDDEN') {
          orphaned.set(scope, { ...orphaned.get(scope), [date]: $state.snapshot(mine) });
        }
        return;
      }
      if (refuse(error)) denied = true;
      else if (date !== shown) notify(`Could not save the note for ${dayName(date)}. Open that day to finish.`, 'error');
    } finally {
      sending.delete(date);
    }
  }

  function edit(body: string) {
    const date = shown;
    if (locked || note === undefined) return;
    const mine = drafts[date];
    // Typing the saved text back leaves nothing to save, unless a save is out or a newer revision waits for a choice.
    if (body === (note?.body ?? '') && !mine?.attempt && !conflicted(date)) {
      delete drafts[date];
      return;
    }
    drafts[date] = { ...mine, body, expectedRevision: mine?.expectedRevision ?? note?.revision ?? 0, failed: false };
    schedule();
  }

  /** Save my text over the newer revision. */
  function keepMine() {
    const mine = drafts[shown];
    if (!mine || !reviewable) return;
    if (mine.body === (note?.body ?? '')) {
      delete drafts[shown];
      return;
    }
    drafts[shown] = { body: mine.body, expectedRevision: note?.revision ?? 0 };
    void save(shown);
  }

  /** Replace my text with the saved note. */
  function useSaved() {
    if (reviewable) delete drafts[shown];
  }

  /** Give up the text that could not be saved, so a save that keeps failing cannot hold the app on Notes. */
  function discard() {
    delete drafts[shown];
  }

  function retry() {
    const mine = drafts[shown];
    if (!mine || locked) return;
    mine.failed = false;
    void save(shown);
  }

  function select(date: string) {
    if (date === shown) return;
    saveAll();
    onSelectDate(date);
  }

  function openPicker() {
    // Browsers without showPicker open the picker from a click on the field itself.
    try {
      picker?.showPicker();
    } catch {
      picker?.click();
    }
  }

  function pick(input: HTMLInputElement) {
    if (validDate(input.value)) select(input.value);
    // The field follows the route; it changes once the app passes the new date back.
    input.value = shown;
  }
</script>

<section class="kp notes" aria-labelledby="notes-heading">
  <header class="kp-head notes-head">
    <div class="kp-title">
      <h1 id="notes-heading" tabindex="-1">Notes</h1>
      <p>{shown ? dayName(shown) : ' '}</p>
    </div>
    <span class="kp-status" role="status">{status}</span>
    <span class="notes-pick">
      <button class="kp-iconbtn" aria-label="Pick a date" disabled={!shown} onclick={openPicker}><Icon name="calendar" /></button>
      <input bind:this={picker} type="date" tabindex="-1" aria-hidden="true" value={shown} onchange={event => pick(event.currentTarget)} />
    </span>
    {@render tabs?.()}
  </header>

  {#if shown}
    <WeekStrip selected={shown} {today} {marked} label="Days of this week" markedLabel="has a note" onSelect={select} />
  {/if}

  <!-- The day's note with what the page has to say about it. A phone lists these one under another; a computer gives them their own column. -->
  <div class="notes-main">
    {#if conflict}
      <div class="kp-card notes-notice" role="group" aria-label="Note changed on another device">
        <p role="status">This note changed on another device.</p>
        <div class="notes-actions">
          <button class="kp-sm kp-sm-primary" disabled={!reviewable} onclick={keepMine}>Keep mine</button>
          <button class="kp-sm" disabled={!reviewable} onclick={useSaved}>Use saved</button>
        </div>
      </div>
    {:else if draft?.failed}
      <div class="kp-card notes-notice" role="group" aria-label="Note not saved">
        <p role="alert">Could not save this note. Your text is kept here.</p>
        <div class="notes-actions">
          <button class="kp-sm" disabled={locked} onclick={retry}>Try again</button>
          <button class="kp-sm" onclick={discard}>Discard my text</button>
        </div>
      </div>
    {:else if draft && offline}
      <p class="kp-note" role="status">Offline. Your text saves when you reconnect.</p>
    {/if}

    {#each heldElsewhere as date (date)}
      <div class="kp-card notes-notice" role="group" aria-label={`Note for ${dayName(date)} not saved`}>
        <p role="status">Your text for {dayName(date)} is not saved yet.</p>
        <div class="notes-actions"><button class="kp-sm" onclick={() => select(date)}>Open that day</button></div>
      </div>
    {/each}

    {#if zoneError && !shown}
      <p class="kp-error" role="alert">Could not load planning preferences.</p>
      <button class="kp-sm kp-more" disabled={offline} onclick={() => { zoneReload += 1; }}>Try again</button>
    {:else if readError === 'duplicate'}
      <p class="kp-error" role="alert">Multiple notes share this date. Inspect the workspace export in Settings to see each note.</p>
    {:else if readError}
      <p class="kp-error" role="alert">Could not load the note for this date.</p>
      <button class="kp-sm kp-more" disabled={offline} onclick={() => { reload += 1; }}>Try again</button>
    {/if}

    {#if shown && (note !== undefined || draft)}
      <!-- The card repeats the text in a hidden layer that sets its height, so the field grows with the note instead of scrolling. -->
      <div class="notes-card" data-text={text}>
        <textarea aria-label={`Note for ${dayName(shown)}`} placeholder="Write a note for this day" maxlength={maxLength} value={text}
          readonly={locked || note === undefined} oninput={event => edit(event.currentTarget.value)}></textarea>
      </div>
    {:else if !readError && !(zoneError && !shown)}
      <p class="kp-empty" role="status">{offline ? 'Offline. Notes load when you reconnect.' : 'Loading notes…'}</p>
    {/if}
  </div>

  {#if earlier.length}
    <div class="notes-earlier-block">
      <h2 class="kp-group">Earlier this week</h2>
      <ul class="kp-list">
        {#each earlier as date (date)}
          <li>
            <button class="kp-card notes-earlier" onclick={() => select(date)}>
              <span class="notes-earlier-date">{dayName(date)}</span>
              <span class="notes-earlier-line">{firstLine(date)}</span>
            </button>
          </li>
        {/each}
      </ul>
    </div>
  {/if}

  {#if toast}
    {#key toast.key}
      <Toast message={toast.message} tone={toast.tone} onDismiss={() => { toast = undefined; }} />
    {/key}
  {/if}
</section>

<style>
  /* The artboard's card shadow. light-dark() takes colors only, so each theme's own layer is transparent in the other theme. */
  .notes { --kp-shadow: 0 0 0 1px light-dark(rgb(16 24 40 / 0.05), rgb(255 255 255 / 0.06)), 0 1px 3px light-dark(rgb(16 24 40 / 0.1), transparent),
    0 1px 2px light-dark(transparent, rgb(0 0 0 / 0.6)); }
  /* The artboard puts the week strip 8px under the header, which the page's own gap already gives. */
  .notes-head { flex-wrap: wrap; row-gap: 8px; padding-block-end: 0; }
  /* The week strip as the artboard draws it: both lines of a day 20px tall, and no mark under today's number, where the dot goes. */
  .notes :global(.kp-day-name) { line-height: 20px; }
  .notes :global(.kp-day[data-today] .kp-day-number) { text-decoration: none; }
  .notes-pick { position: relative; display: flex; flex: none; }
  /* The date field is only there for its picker, which opens under the button. */
  .notes-pick input { position: absolute; inset-block-end: 0; inset-inline-end: 0; inline-size: 1px; block-size: 1px; min-block-size: 0;
    padding: 0; border: 0; opacity: 0; pointer-events: none; }

  .notes-card { display: grid; margin-block-start: 4px; border-radius: 10px; background: var(--kp-card); box-shadow: var(--kp-shadow);
    font-size: 15px; line-height: 24px; }
  .notes-card::after { content: attr(data-text) ' '; visibility: hidden; }
  .notes-card::after, .notes-card textarea { grid-area: 1 / 1; box-sizing: border-box; min-inline-size: 0; min-block-size: 324px;
    padding: 12px 14px; white-space: pre-wrap; overflow-wrap: break-word; }
  .notes-card textarea { display: block; inline-size: 100%; margin: 0; border: 0; border-radius: 10px; background: transparent;
    resize: none; overflow: hidden; }

  .notes-notice { gap: 8px; }
  .notes-notice p { margin: 0; }
  .notes-actions { display: flex; flex-wrap: wrap; gap: 12px 8px; }

  .notes-earlier { gap: 2px; inline-size: 100%; min-block-size: 0; border: 0; color: var(--planner-text); font-weight: 400;
    text-align: start; cursor: pointer; }
  .notes-earlier-date { color: var(--planner-text-muted); font-size: 12px; }
  .notes-earlier-line { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* On a phone the two groups are not boxes of their own: what is in them lines up with the rest of the page. */
  .notes-main, .notes-earlier-block { display: contents; }

  @media (min-width: 50.01rem) {
    .notes :global(.kp-day-name) { line-height: 16px; }
    .notes-card { border-radius: 8px; }
    .notes-card::after, .notes-card textarea { padding: 16px 20px; }
    .notes-card textarea { border-radius: 8px; }
    /* The ring goes around the card, which is the field as far as the eye can tell. One pixel: it is there for as long as the note is being written. */
    .notes-card:focus-within { box-shadow: 0 0 0 1px var(--planner-accent), var(--kp-shadow); }
    .notes-card textarea:focus-visible { outline: none; }
    .notes-earlier { gap: 2px; }
  }
  /*
   * A window wide enough for two columns: the note takes the height of the window, and the week with its earlier
   * notes moves beside it.
   */
  @media (min-width: 64rem) {
    .notes { display: grid; grid-template-columns: minmax(0, 1fr) 296px; grid-template-rows: auto auto 1fr; gap: 8px 24px;
      max-inline-size: 1040px; min-block-size: calc(100dvh - var(--planner-header, 44px) - 56px); }
    .notes-head { grid-column: 1 / -1; padding-block-end: 4px; }
    .notes :global(.kp-week) { grid-column: 2; grid-row: 2; margin-inline: 0; }
    .notes-main { display: flex; flex-direction: column; gap: 8px; grid-column: 1; grid-row: 2 / span 2; min-inline-size: 0; }
    .notes-card { flex: 1; margin-block-start: 0; }
    .notes-earlier-block { display: flex; flex-direction: column; gap: 6px; grid-column: 2; grid-row: 3; align-self: start; min-inline-size: 0; }
    /* Two lines of the note fit beside it; a phone has room for one. */
    .notes-earlier-line { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; white-space: normal; overflow-wrap: anywhere; }
  }
</style>
