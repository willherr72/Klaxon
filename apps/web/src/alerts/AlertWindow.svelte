<script lang="ts">
  /**
   * The desktop alert window: one reminder that has come due, with its answers. The native side opens this window at
   * the reminder's time, sizes it for the alert's level (a small corner card that leaves by itself, a corner card that
   * stays, or the whole screen), plays the sound and closes the window when nothing is left to answer.
   *
   * This window has no session and reads nothing from the server. It asks the native side for the alert on show and
   * tells it the answer; the planner's main window passes the answer on.
   */
  import { onMount, tick } from 'svelte';
  import KlaxonMark from '../ui/KlaxonMark.svelte';
  import { theme } from '../ui/theme.svelte';
  import type { AlertLevel } from './alert-contract';
  import '../planner-shell/planner-shell.css';

  type Shown = {
    id: string; title: string; description?: string; level: AlertLevel; at: number; repeats: boolean;
    /** Other alerts waiting behind this one. */
    waiting: number;
  };
  type Answer = { kind: 'snooze'; minutes: number } | { kind: 'done' | 'dismiss' | 'open' | 'leave' };
  type Internals = { invoke: <T>(command: string, args?: Record<string, unknown>) => Promise<T> };

  const internals = (window as Window & { __TAURI_INTERNALS__?: Internals }).__TAURI_INTERNALS__;
  const call = <T,>(args: Record<string, unknown>) => {
    if (!internals) throw new Error('Alert window unavailable');
    return internals.invoke<T>(import.meta.env.KLAXON_OWNER_PLATFORM === 'linux' ? 'linux_alert' : 'windows_alert', args);
  };
  /** A quiet alert leaves by itself after this long, unless the pointer or the keyboard is on it. */
  const quietStay = 12_000;
  /** Keys typed into whatever had the keyboard when a full-screen alert opened must not answer it unread. */
  const keyGuard = 1500;
  /** A week, the longest custom snooze. */
  const longestSnooze = 10_080;

  let shown = $state.raw<Shown | null>();
  let busy = $state(false);
  let failed = $state(false);
  let custom = $state(false);
  let minutes = $state(30);
  let held = $state(false);
  let now = $state(Date.now());
  let minutesInput = $state<HTMLInputElement>();
  let openedAt = 0;
  let leaving: number | undefined;

  const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  const day = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();
  /** "Due 3:00 PM", or "Was due Mon, Nov 30, 9:00 AM" for one that came due on an earlier day. */
  const when = $derived(!shown ? '' : sameDay(shown.at, now) ? `Due ${time.format(shown.at)}`
    : `Was due ${day.format(shown.at)}, ${time.format(shown.at)}`);
  const kind = $derived(!shown ? '' : shown.level === 'urgent' ? 'Urgent reminder' : 'Reminder');
  const validMinutes = $derived(Number.isInteger(minutes) && minutes >= 1 && minutes <= longestSnooze);

  function show(next: Shown | null) {
    if (next?.id !== shown?.id) {
      custom = false;
      held = false;
      failed = false;
      openedAt = performance.now();
    }
    shown = next;
    now = Date.now();
    document.title = next ? `${next.level === 'urgent' ? 'Urgent reminder' : 'Reminder'}: ${next.title}` : 'Klaxon';
  }

  async function refresh() {
    try {
      show(await call<Shown | null>({ action: 'current' }));
    } catch {
      // The native side closes this window when it has nothing to show.
    }
  }

  async function act(answer: Answer) {
    const current = shown;
    if (!current || busy) return;
    busy = true;
    try {
      show(await call<Shown | null>({ action: 'act', id: current.id, ...answer }));
    } catch {
      // An unavailable keyring must not trap the user behind a full-screen reminder.
      if (shown?.id === current.id) failed = true;
    } finally {
      busy = false;
    }
  }

  async function startCustom() {
    custom = true;
    await tick();
    minutesInput?.focus();
    minutesInput?.select();
  }

  function setCustom(event: SubmitEvent) {
    event.preventDefault();
    if (validMinutes) void act({ kind: 'snooze', minutes });
  }

  function onKey(event: KeyboardEvent) {
    if (!shown || busy || event.repeat || event.altKey || event.ctrlKey || event.metaKey) return;
    if (custom) {
      if (event.key === 'Escape') {
        event.preventDefault();
        custom = false;
      }
      return;
    }
    if (performance.now() - openedAt < keyGuard) return;
    // A key pressed on a button belongs to that button.
    const onControl = event.target instanceof HTMLElement && event.target.closest('button, input') !== null;
    if (event.key === 'Escape') {
      event.preventDefault();
      void act({ kind: shown.level === 'quiet' ? 'leave' : 'dismiss' });
    } else if (event.key === 'Enter' && !onControl) {
      event.preventDefault();
      void act({ kind: 'dismiss' });
    } else if (event.key === ' ' && !onControl) {
      event.preventDefault();
      void act({ kind: 'snooze', minutes: 5 });
    }
  }

  $effect(() => {
    window.clearTimeout(leaving);
    if (shown?.level !== 'quiet' || held || custom || busy) return;
    const id = shown.id;
    leaving = window.setTimeout(() => { if (shown?.id === id) void act({ kind: 'leave' }); }, quietStay);
    return () => window.clearTimeout(leaving);
  });

  onMount(() => {
    const changed = () => { void refresh(); };
    window.addEventListener('klaxon-alert', changed);
    window.addEventListener('keydown', onKey);
    void refresh();
    return () => {
      window.removeEventListener('klaxon-alert', changed);
      window.removeEventListener('keydown', onKey);
    };
  });
</script>

<div class="planner-shell alert-window" data-planner-theme={theme.value} data-level={shown?.level}>
  {#if shown}
    <div class="alert" role="alertdialog" tabindex="-1" aria-labelledby="alert-title" aria-describedby="alert-when"
      onpointerenter={() => held = true} onpointerleave={() => held = false}
      onfocusin={() => held = true} onfocusout={() => held = false}>
      <header class="alert-head">
        <span class="alert-mark"><KlaxonMark size={shown.level === 'urgent' ? 28 : 18} /></span>
        <span class="alert-kind">{kind}</span>
        {#if failed}
          <span role="alert" class="alert-failed">Answer not saved</span>
        {:else if shown.waiting}<span class="alert-more">+{shown.waiting} more</span>{/if}
        {#if shown.level === 'quiet' || failed}
          <button class="alert-close" title="Close without answering" aria-label="Close" disabled={busy} onclick={() => act({ kind: 'leave' })}>
            <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M0.5 0.5l9 9M9.5 0.5l-9 9" /></svg>
          </button>
        {/if}
      </header>
      <div class="alert-body">
        <h1 id="alert-title">{shown.title}</h1>
        {#if shown.description && shown.level !== 'quiet'}<p class="alert-desc">{shown.description}</p>{/if}
        <p class="alert-when" id="alert-when">{when}{shown.repeats ? ' · repeats' : ''}</p>
      </div>
      <footer class="alert-actions">
        {#if custom}
          <form class="alert-snooze" aria-label="Snooze" onsubmit={setCustom}>
            <label for="alert-minutes">Snooze for</label>
            <input id="alert-minutes" type="number" min="1" max={longestSnooze} step="1" bind:value={minutes} bind:this={minutesInput} />
            <span aria-hidden="true">min</span>
            <button type="submit" class="alert-primary" disabled={busy || !validMinutes}>Set</button>
            <button type="button" disabled={busy} onclick={() => custom = false}>Cancel</button>
          </form>
        {:else}
          <div class="alert-snooze" role="group" aria-label="Snooze">
            {#if shown.level === 'quiet'}
              <button disabled={busy} onclick={() => act({ kind: 'snooze', minutes: 5 })}>Snooze 5 min</button>
            {:else}
              <span class="alert-label" aria-hidden="true">Snooze</span>
              <button aria-label="Snooze 5 minutes" disabled={busy} onclick={() => act({ kind: 'snooze', minutes: 5 })}>5 min</button>
              <button aria-label="Snooze 15 minutes" disabled={busy} onclick={() => act({ kind: 'snooze', minutes: 15 })}>15 min</button>
              <button aria-label="Snooze 1 hour" disabled={busy} onclick={() => act({ kind: 'snooze', minutes: 60 })}>1 hour</button>
              <button aria-label="Snooze for a custom time" disabled={busy} onclick={startCustom}>Custom</button>
            {/if}
          </div>
          <div class="alert-answer">
            <button disabled={busy} onclick={() => act({ kind: 'open' })}>Open</button>
            {#if shown.level !== 'quiet'}<button disabled={busy} onclick={() => act({ kind: 'dismiss' })}>Dismiss</button>{/if}
            <button class="alert-primary" disabled={busy} onclick={() => act({ kind: 'done' })}>Done</button>
          </div>
        {/if}
      </footer>
      {#if shown.level === 'quiet' && !held && !custom}<div class="alert-timer" aria-hidden="true"></div>{/if}
    </div>
  {/if}
</div>

<style>
  :global(html), :global(body) { margin: 0; block-size: 100%; overflow: hidden; background: transparent; }
  :global(#app) { block-size: 100%; }

  .alert-window { display: flex; box-sizing: border-box; block-size: 100vh; min-block-size: 0; background: var(--planner-surface);
    --alert-tone: var(--planner-accent); user-select: none; }
  .alert-window[data-level='quiet'] { --alert-tone: var(--planner-text-muted); }
  .alert-window[data-level='urgent'] { --alert-tone: var(--planner-error); background: var(--planner-chrome);
    align-items: center; justify-content: center; padding: 32px; }

  /* A corner card fills its window; the window itself has no frame, so the card draws the edge. */
  .alert { position: relative; display: flex; flex: 1; flex-direction: column; gap: 10px; box-sizing: border-box; min-inline-size: 0;
    min-block-size: 0; padding: 14px 18px 16px 22px; border: 1px solid var(--planner-control-border); background: var(--planner-surface);
    overflow: hidden; }
  .alert::before { content: ''; position: absolute; inset-block: 0; inset-inline-start: 0; inline-size: 4px; background: var(--alert-tone); }

  .alert-head { display: flex; align-items: center; gap: 8px; min-block-size: 20px; color: var(--planner-text-muted);
    font-size: 12px; font-weight: 600; letter-spacing: 0.02em; }
  .alert-mark { display: inline-flex; flex: none; }
  .alert-kind { color: var(--alert-tone); }
  .alert-window[data-level='quiet'] .alert-kind { color: var(--planner-text-secondary); }
  .alert-failed { margin-inline-start: auto; color: var(--planner-error); font-size: 12px; }
  .alert-more { margin-inline-start: auto; padding: 0 7px; border-radius: 9px; background: var(--planner-hover); color: var(--planner-text-secondary);
    font-weight: 500; line-height: 18px; }
  .alert-close { display: grid; flex: none; place-items: center; inline-size: 24px; block-size: 24px; margin-inline-start: auto; padding: 0;
    border: 0; border-radius: 6px; background: transparent; color: var(--planner-text-muted); cursor: pointer; }
  .alert-more + .alert-close { margin-inline-start: 0; }
  .alert-close svg { inline-size: 10px; block-size: 10px; fill: none; stroke: currentColor; stroke-width: 1.2; }

  .alert-body { display: flex; flex: 1; flex-direction: column; gap: 4px; min-block-size: 0; }
  .alert h1 { margin: 0; color: var(--planner-text); font-size: 20px; font-weight: 650; line-height: 1.25; letter-spacing: -0.01em;
    overflow-wrap: anywhere; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow: hidden; }
  .alert-desc { margin: 0; color: var(--planner-text-secondary); font-size: 13px; line-height: 1.45; overflow-wrap: anywhere;
    white-space: pre-line; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow: hidden; }
  .alert-when { margin: 0; color: var(--planner-text-muted); font-size: 12px; line-height: 18px; }

  .alert-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; }
  .alert-snooze, .alert-answer { display: flex; align-items: center; gap: 6px; margin: 0; }
  /* The answers keep to the right edge, also when the row has wrapped under the snooze choices. */
  .alert-answer { margin-inline-start: auto; }
  .alert-label, .alert-snooze label, .alert-snooze span { color: var(--planner-text-muted); font-size: 12px; }
  .alert button:not(.alert-close) { box-sizing: border-box; min-block-size: 30px; padding: 0 11px; border: 1px solid var(--planner-control-border);
    border-radius: 7px; background: var(--planner-surface); color: var(--planner-text); font: inherit; font-size: 13px; font-weight: 500;
    white-space: nowrap; cursor: pointer; }
  .alert button.alert-primary { border-color: var(--planner-accent); background: var(--planner-accent); color: var(--planner-on-accent); font-weight: 600; }
  .alert button:disabled { cursor: default; opacity: 0.6; }
  .alert:focus { outline: none; }
  .alert button:focus-visible, .alert input:focus-visible { outline: 2px solid var(--planner-focus); outline-offset: 2px; }
  .alert input { box-sizing: border-box; inline-size: 76px; min-block-size: 30px; padding: 0 8px; border: 1px solid var(--planner-control-border);
    border-radius: 7px; background: var(--planner-surface-sunken); color: var(--planner-text); font: inherit; font-size: 13px; }
  @media (hover: hover) {
    .alert button:not(.alert-close, .alert-primary, :disabled):hover, .alert-close:not(:disabled):hover { background: var(--planner-hover); }
    .alert button.alert-primary:not(:disabled):hover { border-color: var(--planner-accent-strong); background: var(--planner-accent-strong); }
  }

  /* Quiet: one line of title and one row of answers, with a hairline that runs out as the card's time does. */
  .alert-window[data-level='quiet'] .alert { gap: 6px; padding: 10px 12px 12px 18px; }
  .alert-window[data-level='quiet'] h1 { font-size: 15px; -webkit-line-clamp: 1; line-clamp: 1; }
  .alert-timer { position: absolute; inset-inline: 0; inset-block-end: 0; block-size: 2px; background: var(--alert-tone);
    transform-origin: left; animation: alert-run-out 12s linear forwards; }
  @keyframes alert-run-out { to { transform: scaleX(0); } }
  @media (prefers-reduced-motion: reduce) { .alert-timer { animation: none; } }

  /* Urgent: the whole screen, with the reminder on a card in the middle. */
  .alert-window[data-level='urgent'] .alert { flex: none; gap: 22px; inline-size: min(760px, 100%); max-block-size: 100%; padding: 30px 36px 32px 42px;
    border-color: var(--planner-border); border-radius: 14px; box-shadow: var(--planner-shadow); }
  .alert-window[data-level='urgent'] .alert::before { inline-size: 6px; }
  .alert-window[data-level='urgent'] .alert-head { font-size: 14px; gap: 10px; }
  .alert-window[data-level='urgent'] .alert-body { flex: 0 1 auto; gap: 10px; overflow: auto; }
  .alert-window[data-level='urgent'] .alert-body > * { flex: none; }
  .alert-window[data-level='urgent'] h1 { font-size: clamp(30px, 4.2vw, 46px); line-height: 1.15; letter-spacing: -0.02em; -webkit-line-clamp: 4; line-clamp: 4; }
  .alert-window[data-level='urgent'] .alert-desc { font-size: 17px; -webkit-line-clamp: 6; line-clamp: 6; }
  .alert-window[data-level='urgent'] .alert-when { font-size: 15px; line-height: 22px; }
  .alert-window[data-level='urgent'] .alert-actions { gap: 14px 20px; }
  .alert-window[data-level='urgent'] :is(.alert-snooze, .alert-answer) { gap: 8px; }
  .alert-window[data-level='urgent'] :is(.alert-label, .alert-snooze label, .alert-snooze span) { font-size: 14px; }
  .alert-window[data-level='urgent'] .alert button { min-block-size: 40px; padding: 0 16px; border-radius: 9px; font-size: 15px; }
  .alert-window[data-level='urgent'] .alert input { inline-size: 96px; min-block-size: 40px; border-radius: 9px; font-size: 15px; }
</style>
