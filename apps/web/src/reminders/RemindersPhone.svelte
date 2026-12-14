<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference, type FunctionArgs, type FunctionReference, type FunctionReturnType } from 'convex/server';
  import { bareClock, cardClock } from '../board/board-contract';
  import { addDays, hourMs, minuteMs } from '../calendar/calendar-clock';
  import { calendarApi } from '../calendar/calendar-contract';
  import { errorCode } from '../contracts';
  import { recoverDraft } from '../draft-recovery';
  import { nativeSession } from '../native-development';
  import AlertsBlocked from '../alerts/AlertsBlocked.svelte';
  import AlertSettings from '../alerts/AlertSettings.svelte';
  import { alertPlatform, alertSummary, nativeAlerts, type AlertState } from '../alerts/alert-contract';
  import '../settings/settings.css';
  import AutoLoadMore from '../ui/AutoLoadMore.svelte';
  import { backLayer } from '../ui/back-layer.svelte';
  import BottomComposer from '../ui/BottomComposer.svelte';
  import Icon from '../ui/Icon.svelte';
  import Toast from '../ui/Toast.svelte';
  import { watchQuery } from '../watch-query';
  import DeliverySettings from './DeliverySettings.svelte';
  import ReminderEditor from './ReminderEditor.svelte';
  import { deliveryApi, type DeliveryStatus } from './delivery-contract';
  import { installDeviceId } from './push-device';
  import { occurrenceStates, recurrenceLabel, remindersApi, type Occurrence, type Page, type Recurrence, type Reminder,
    type ReminderWrite } from './reminder-contract';
  import { createDraft, mergeDraft, readDraft, reminderPatch, zoneClock, type ReminderDraft } from './reminder-draft';
  import '../ui/phone-pages.css';
  import './reminders.css';

  /** The phone Reminders page, from the approved artboard: what is due with one-tap answers, then what is coming up. */
  let { client, userId, workspaceId, workspacePublicId, connected = true, connectionCount, disabled = false, initialReminderPublicId,
    onCloseLinkedReminder, onOpenTask, onDirtyChange, onUnauthenticated, onWorkspaceUnavailable }: {
    client: ConvexClient; userId: string; workspaceId: string; workspacePublicId: string;
    connected?: boolean; connectionCount?: number; disabled?: boolean;
    /** A reminder named by the route (#/reminders/<id>): open it in the sheet when the page loads. */
    initialReminderPublicId?: string;
    /** Called when that linked reminder's sheet is closed, so the app can return the route to #/reminders. */
    onCloseLinkedReminder?: () => void;
    onOpenTask: (publicId: string) => void;
    onDirtyChange?: (dirty: boolean) => void;
    onUnauthenticated: () => void; onWorkspaceUnavailable: () => void;
  } = $props();

  type View = 'reminder' | 'edit' | 'new' | 'notifications' | 'snooze';
  type Choice = 'hour' | 'evening' | 'tomorrow';
  type Read = 'preferences' | 'due' | 'list' | 'detail' | 'history';
  /** What a change does to the page once the server has taken it. */
  type Then = 'close' | 'edited' | 'created' | 'quick';
  /** One change and the words for how it went. Sent again, it is the same operation, so it cannot apply twice. */
  type Attempt = { write: ReminderWrite; done: string; failed: string; then?: Then };
  /** A reminder that came due within this long reads "Now"; an older one reads "Overdue". */
  const nowWindow = 15 * minuteMs;
  /** The largest page the server gives. The list runs from the oldest due time, so finished reminders come first. */
  const listPage = 50;
  /** Pages read without being asked while none of them holds an upcoming reminder. */
  const autoPages = 4;
  /** A page read with its far end named, and where to cut it in two once it has outgrown what the server reads at once. */
  type LivePage<Row> = Page<Row> & { splitCursor?: string | null; pageStatus?: 'SplitRecommended' | 'SplitRequired' | null };
  type PageArgs = { workspaceId: string; paginationOpts: { cursor: string | null; endCursor?: string; numItems: number } };
  /**
   * reminders:list with the far end of a page named. A page that is followed by another keeps to its own stretch of
   * the list, however many reminders that stretch comes to hold.
   */
  const listPages = makeFunctionReference<'query', PageArgs, LivePage<Reminder>>('reminders:list');
  /** Every time a reminder was due, the latest first, read the same way. */
  const historyPages = makeFunctionReference<'query', PageArgs, LivePage<Occurrence>>('reminders:history');
  const historyPage = 25;
  /** A custom snooze counts minutes up to a week; a date and time reaches further. */
  const maxSnoozeMinutes = 7 * 24 * 60;
  const changedCodes = ['REVISION_CONFLICT', 'REMINDER_UNAVAILABLE', 'OCCURRENCE_UNAVAILABLE', 'INVALID_STATE'];
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  // Installed Planner uses the device's native alerts. Only a browser can enroll in Web Push.
  const showsDelivery = !nativeSession;
  const deviceId = showsDelivery ? installDeviceId() : undefined;
  /** The width at which the app lays itself out for a phone; wider than this, the page is on a computer and says so. */
  const phoneWidth = new MediaQuery('(max-width: 50rem)', true);

  let now = $state(Date.now());
  let preferences = $state.raw<{ timezone: string; revision: number }>();
  let dueRead = $state.raw<{ items: Reminder[]; partial: boolean }>();
  let detail = $state.raw<{ id: string; value: Reminder | null }>();
  let delivery = $state.raw<DeliveryStatus>();
  let nativeStatus = $state('Checking…');
  function showAlertState(state: AlertState | undefined) {
    nativeStatus = state ? alertSummary(state) : 'Could not check alerts';
  }
  let permission = $state(readPermission());
  let errors = $state<Partial<Record<Read, string>>>({});
  let title = $state('');
  let pending = $state(false);
  let view = $state<View | undefined>(untrack(() => initialReminderPublicId) ? 'reminder' : undefined);
  let selectedId = $state<string | undefined>(untrack(() => initialReminderPublicId));
  let edit = $state<{ original?: Reminder; values: ReminderDraft; baseline: ReminderDraft }>();
  let editError = $state('');
  let confirmingDelete = $state(false);
  let deliveryDirty = $state(false);
  /** The custom snooze: a number of minutes from now, or a date and time in the planner's time zone. */
  let snoozeBy = $state<'minutes' | 'time'>('minutes');
  let snoozeMinutes = $state<number | null>(30);
  let snoozeAt = $state('');
  let snoozeError = $state('');
  /** Cancel returns to the reminder when the form was opened from it. */
  let snoozeFromReminder = false;
  let historyOpen = $state(false);
  let historyHeading = $state<HTMLHeadingElement>();
  let historyRow = $state<HTMLButtonElement>();
  let toast = $state.raw<{ message: string; tone?: 'error'; attempt?: Attempt; key: number }>();
  /** The change that was sent and has no answer yet. */
  let sent: Attempt | undefined;
  let alive = true;
  let toastKey = 0;
  let denied = false;
  let heading = $state<HTMLHeadingElement>();
  let times = $state<HTMLDivElement>();
  let sheet = $state<HTMLDialogElement>();
  let opener: HTMLElement | undefined;

  const offline = $derived(connectionCount === undefined || !connected);
  const locked = $derived(disabled || offline);
  const busy = $derived(locked || pending);
  /** The planner's time zone once one has been saved, otherwise this device's: the rule the reminder editor uses. */
  const zone = $derived.by(() => {
    if (!preferences) return '';
    const preferred = preferences.revision > 0 ? preferences.timezone : browserZone;
    return zoneClock(preferred) ? preferred : 'UTC';
  });
  const clock = $derived(zone ? zoneClock(zone) : undefined);
  const today = $derived(clock?.date(now) ?? '');
  /** Due means due by the end of this minute, re-read as each minute starts. */
  const asOf = $derived(Math.floor(now / minuteMs) * minuteMs + minuteMs - 1);
  const beforeEvening = $derived(clock ? Number(clock.input(now).slice(11, 13)) < 17 : false);
  const timeFormat = $derived(new Intl.DateTimeFormat(undefined, { timeZone: zone || 'UTC', hour: 'numeric', minute: '2-digit' }));
  const weekday = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short' });
  const monthDay = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'short', day: 'numeric' });
  const monthDayYear = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
  const monthYear = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'short', year: 'numeric' });
  const at = (date: string) => new Date(date + 'T12:00:00Z');
  const dateOf = (instant: number) => clock?.date(instant) ?? '';
  const timeOf = (instant: number) => cardClock(timeFormat, instant);
  /** When a reminder next asks for attention: its snooze if it has one, otherwise its due time. */
  const trigger = (reminder: Reminder) => reminder.snoozeUntil ?? reminder.dueAt;
  const isDue = (reminder: Reminder) => !!reminder.occurrence && trigger(reminder) <= asOf;

  onMount(() => {
    let timer: number;
    // Wake as each minute starts, so a reminder moves to Due when its time arrives.
    const wake = () => {
      now = Date.now();
      timer = window.setTimeout(wake, Math.max(1000, minuteMs - now % minuteMs));
    };
    wake();
    return () => window.clearTimeout(timer);
  });

  /** A phone pauses timers in the background; catch up when the page is looked at again. */
  function refresh() {
    if (document.visibilityState !== 'visible') return;
    now = Date.now();
    permission = readPermission();
  }

  function readPermission() {
    return showsDelivery && 'Notification' in window ? Notification.permission : undefined;
  }

  function notify(message: string, tone: 'error' | undefined = undefined, attempt: Attempt | undefined = undefined) {
    toast = { message, tone, attempt, key: ++toastKey };
  }

  function retry() {
    const attempt = toast?.attempt;
    if (!attempt || busy) return;
    toast = undefined;
    void apply(attempt);
  }

  function refuse(error: unknown) {
    const code = errorCode(error);
    if (code === 'UNAUTHENTICATED') onUnauthenticated();
    else if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') onWorkspaceUnavailable();
    else return false;
    return true;
  }

  function watch<Query extends FunctionReference<'query'>>(query: Query, args: FunctionArgs<Query>, where: Read,
    receive: (value: FunctionReturnType<Query>) => void, label: string) {
    let active = true;
    const stop = watchQuery(client, query, args, value => {
      if (!active || denied) return;
      delete errors[where];
      receive(value);
    }, error => {
      if (!active || denied) return;
      if (refuse(error)) denied = true;
      else errors[where] = `Could not load ${label}.`;
    });
    return () => { active = false; stop(); };
  }

  $effect(() => watch(calendarApi.preferences, { workspaceId }, 'preferences', value => { preferences = value; }, 'planning preferences'));
  $effect(() => watch(remindersApi.due, { workspaceId, asOf, limit: 50 }, 'due', value => { dueRead = value; }, 'reminders'));
  /** Keeps one subscription per key, so a page whose ends did not move is not read again. */
  function keep(live: Map<string, () => void>, wanted: Map<string, () => () => void>) {
    for (const [key, stop] of live) {
      if (wanted.has(key)) continue;
      stop();
      live.delete(key);
    }
    untrack(() => { for (const [key, start] of wanted) if (!live.has(key)) live.set(key, start()); });
  }

  /**
   * A list read a page at a time. Every page read so far stays subscribed, so a snooze or an edit shows wherever its
   * row sits. `wanted` says whether the list is on screen; it is not read while it is not.
   */
  function livePages<Row>(query: FunctionReference<'query', 'public', PageArgs, LivePage<Row>>, where: Read, label: string, numItems: number,
    wanted: () => boolean = () => true) {
    let cursors = $state<(string | null)[]>([null]);
    let pages = $state.raw<Record<string, LivePage<Row>>>({});
    let round = $state(0);
    const watches = new Map<string, () => void>();
    $effect(() => {
      // Every page but the last ends where the next one starts. A page that only counted its rows would lose its last
      // row when another is added before it, and the next page, which starts after the old boundary, would not have it
      // either.
      const starts = new Map(!wanted() ? [] : cursors.map((cursor, index): [string, () => () => void] => {
        const endCursor = cursors[index + 1] ?? undefined;
        return [JSON.stringify([workspaceId, round, cursor, endCursor]), () => watch(query,
          { workspaceId, paginationOpts: { cursor, numItems, ...(endCursor !== undefined && { endCursor }) } }, where, value => {
            pages = { ...untrack(() => pages), [cursor ?? '']: value };
            // A stretch that has outgrown what the server reads at once comes back with a place to cut it in two.
            const at = cursors.indexOf(cursor);
            if (value.pageStatus && value.splitCursor && at !== -1 && !cursors.includes(value.splitCursor)) cursors.splice(at + 1, 0, value.splitCursor);
          }, label)];
      }));
      keep(watches, starts);
    });
    onDestroy(() => { for (const stop of watches.values()) stop(); });
    const last = $derived(pages[cursors.at(-1) ?? '']);
    return {
      get first() { return pages['']; },
      /** The page furthest down, once it has arrived. */
      get last() { return last; },
      get count() { return cursors.length; },
      /** There are rows after the pages read so far. */
      get more() { return last ? !last.isDone : cursors.length > 1; },
      /** Every row read so far. A row can sit on two pages while the pages catch up with a change. */
      get rows() { return cursors.flatMap(cursor => pages[cursor ?? '']?.page ?? []); },
      next() { if (last && !last.isDone) cursors.push(last.continueCursor); },
      /** Read every page again where it is, after a page failed. */
      retry() {
        round += 1;
        delete errors[where];
      },
      /** Forget what was read and read again from the first page. */
      restart() {
        cursors = [null];
        pages = {};
        round += 1;
        delete errors[where];
      },
    };
  }
  const list = livePages(listPages, 'list', 'reminders', listPage);
  const history = livePages(historyPages, 'history', 'reminder history', historyPage, () => historyOpen);
  $effect(() => {
    const id = selectedId;
    delete errors.detail;
    if (!id) { detail = undefined; return; }
    return watch(remindersApi.get, { workspaceId, publicId: id }, 'detail', value => { detail = { id, value }; }, 'this reminder');
  });
  $effect(() => {
    if (!showsDelivery) return;
    let active = true;
    // The page works without this line, so a failed read only leaves it out.
    const stop = watchQuery(client, deliveryApi.status, deviceId ? { workspaceId, deviceId } : { workspaceId }, value => {
      if (active && !denied) delivery = value;
    }, error => {
      if (!active || denied) return;
      delivery = undefined;
      if (refuse(error)) denied = true;
    });
    return () => { active = false; stop(); };
  });

  const readError = $derived(errors.preferences ?? errors.due ?? errors.list);
  const due = $derived(dueRead?.items ?? []);
  const first = $derived(list.first);
  const last = $derived(list.last);
  const more = $derived(list.more);
  /** Every reminder read so far, once each. */
  const listed = $derived([...new Map(list.rows.map(reminder => [reminder.publicId, reminder])).values()]);
  /** Open reminders that are not due yet, soonest first. */
  const coming = $derived.by(() => {
    const shown = new Set(due.map(reminder => reminder.publicId));
    return listed.filter(reminder => reminder.occurrence && trigger(reminder) > asOf && !shown.has(reminder.publicId))
      .sort((a, b) => trigger(a) - trigger(b) || a.title.localeCompare(b.title));
  });
  $effect(() => {
    // Finished reminders fill the first pages of an old list; read on until something upcoming shows.
    if (last && !last.isDone && !coming.length && untrack(() => list.count) < autoPages) list.next();
  });

  /**
   * History: one line for each time a reminder came due, saying what became of it. Every snooze and edit closes the
   * reminder's occurrence as cancelled and opens another for the same due time, so of those only the one still
   * standing is shown.
   */
  const past = $derived.by(() => {
    const kept: Record<string, Occurrence> = {};
    for (const row of history.rows) {
      const key = `${row.reminderPublicId ?? row.publicId}\n${row.dueAt}`;
      const other = kept[key];
      const closed = row.state === 'cancelled';
      if (!other || (other.state === 'cancelled' && !closed)
        || ((other.state === 'cancelled') === closed && (row.updatedAt ?? 0) > (other.updatedAt ?? 0))) kept[key] = row;
    }
    // Keys keep the order they were first seen in, which is the server's: latest due time first. What never came due
    // is left out: a reminder that is still to come, which is Coming up, and one moved or deleted before its time.
    return Object.values(kept).filter(row => row.state === 'cancelled' ? (row.updatedAt ?? row.dueAt) >= row.dueAt
      : row.state !== 'pending' || row.triggerAt <= asOf);
  });
  /** Reminders that are not due yet come first in the history; these pages are read without being asked. */
  const historySearching = $derived(!past.length && history.more && (!history.last || history.count < autoPages));
  $effect(() => {
    if (historyOpen && historySearching && history.last) history.next();
  });

  const summary = $derived.by(() => {
    // A no-break space keeps the line's height until the counts are known.
    if (!dueRead || !first) return '\u00a0';
    const parts = [due.length && `${due.length}${dueRead.partial ? '+' : ''} due`, coming.length && `${coming.length}${more ? '+' : ''} coming up`];
    return parts.filter(Boolean).join(' · ') || 'Nothing due';
  });
  const notifications = $derived(nativeAlerts ? nativeStatus : !delivery ? undefined : !delivery.device ? 'Not set up'
    : delivery.enabled && delivery.device.active && permission === 'granted' ? 'On' : 'Off');
  /** The reminder in the sheet: its own live read, or the listed copy until that arrives. Null once it is gone. */
  const selected = $derived(!selectedId ? undefined : detail?.id === selectedId ? detail.value
    : [...due, ...coming].find(reminder => reminder.publicId === selectedId));
  const phone = $derived(alertPlatform ? alertPlatform === 'android' : phoneWidth.current);
  const notificationsTitle = $derived(`Notifications on this ${phone ? 'phone' : 'computer'}`);
  const sheetTitle = $derived(view === 'notifications' ? notificationsTitle : view === 'new' ? 'New reminder'
    : view === 'edit' ? 'Edit reminder' : view === 'snooze' ? 'Snooze reminder' : selected?.title ?? 'Reminder');
  const edited = $derived(Boolean(edit && JSON.stringify(edit.values) !== JSON.stringify(edit.baseline)));
  const dirty = $derived(edited || confirmingDelete || deliveryDirty);

  $effect(() => {
    const value = dirty;
    untrack(() => onDirtyChange?.(value));
  });
  onDestroy(() => {
    alive = false;
    onDirtyChange?.(false);
  });

  // Signing in again after the session ends brings the page back as it was: the open sheet, what was typed in it,
  // and a change that had been sent but not confirmed, ready to send again.
  const restored = recoverDraft('reminders-phone', () => {
    const attempt = sent ?? toast?.attempt;
    return dirty || attempt ? { view, selectedId, title, edit: $state.snapshot(edit), attempt, history: historyOpen } : undefined;
  });
  if (restored) {
    historyOpen = restored.history;
    view = restored.view;
    selectedId = restored.selectedId;
    title = restored.title;
    edit = restored.edit;
    if (restored.attempt) notify('Your session ended before this change was confirmed. Retry to send it again.', 'error', restored.attempt);
  }

  /** "today", "yesterday", "Thu" within a week either way, otherwise "Dec 15". */
  function dayWord(date: string) {
    if (date === today) return 'today';
    if (date === addDays(today, 1)) return 'tomorrow';
    if (date === addDays(today, -1)) return 'yesterday';
    if (date > addDays(today, -7) && date < addDays(today, 7)) return weekday.format(at(date));
    return (date.slice(0, 4) === today.slice(0, 4) ? monthDay : monthDayYear).format(at(date));
  }

  /** "today, 9:00 am". */
  const spoken = (instant: number) => `${dayWord(dateOf(instant))}, ${timeOf(instant)}`;
  const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

  /** The time column of Coming up and History: "Today 5:00", "Thu 8:00" within a week either way, then "Dec 15". */
  function column(instant: number) {
    const date = dateOf(instant);
    if (date === today) return `Today ${bareClock(timeFormat, instant)}`;
    if (date > addDays(today, -7) && date < addDays(today, 7)) return `${weekday.format(at(date))} ${bareClock(timeFormat, instant)}`;
    return (date.slice(0, 4) === today.slice(0, 4) ? monthDay : monthYear).format(at(date));
  }

  /** What became of a reminder at one of its due times, in the words the page uses for its answers. */
  function outcome(row: Occurrence): { text: string; tone?: 'warning' } {
    const failed = showsDelivery && row.deliveryState === 'failed' ? ' · notification failed' : '';
    if (row.state === 'completed') return { text: 'Done' + failed };
    if (row.state === 'dismissed') return { text: 'Dismissed' + failed };
    if (row.state === 'cancelled') return { text: 'Cancelled' };
    if (row.state === 'snoozed') return { text: `Snoozed until ${spoken(row.triggerAt)}` + failed };
    // A repeating reminder moves on to its next time whether or not this one was answered.
    return row.rolledOverAt === undefined ? { text: 'Not answered yet' + failed, tone: 'warning' } : { text: 'Not answered' + failed };
  }

  /** "hour", "2 hours" or "90 seconds", for a reminder that repeats on a fixed interval. */
  function span(seconds: number) {
    for (const [size, unit] of [[86_400, 'day'], [3600, 'hour'], [60, 'minute']] as const) {
      if (seconds % size === 0) return seconds === size ? unit : `${seconds / size} ${unit}s`;
    }
    return seconds === 1 ? 'second' : `${seconds} seconds`;
  }
  const cadences = { daily: ['daily', 'Every day'], weekly: ['weekly', 'Every week'], monthly: ['monthly', 'Every month'] } as const;
  const repeats = (rule: Recurrence) => `repeats ${rule.kind === 'interval' ? 'every ' + span(rule.everySeconds) : cadences[rule.kind][0]}`;
  const every = (rule: Recurrence) => rule.kind === 'interval' ? 'Every ' + span(rule.everySeconds) : cadences[rule.kind][1];

  /** "Overdue · today, 9:00 am" or "Now · repeats weekly". */
  function dueLine(reminder: Reminder) {
    const since = trigger(reminder);
    const late = now - since > nowWindow;
    const repeat = reminder.recurrence ? repeats(reminder.recurrence) : '';
    return { late, text: [late ? 'Overdue' : 'Now', late ? spoken(since) : !repeat && timeOf(since), repeat].filter(Boolean).join(' · ') };
  }

  /** The small line under an upcoming reminder: "Once", "Every week", "Linked to a task" or "Snoozed from Dec 1". */
  function subLine(reminder: Reminder) {
    const origin = dateOf(reminder.dueAt);
    const kind = reminder.snoozeUntil !== undefined ? [`Snoozed from ${origin === today ? timeOf(reminder.dueAt) : monthDay.format(at(origin))}`]
      : [reminder.recurrence && every(reminder.recurrence), reminder.taskPublicId && 'Linked to a task'].filter(Boolean);
    return [reminder.dormant && 'Paused', ...(kind.length ? kind : ['Once'])].filter(Boolean).join(' · ');
  }

  /** When the reminder in the sheet is due, in full. */
  function dueFact(reminder: Reminder) {
    if (!reminder.occurrence) return { late: false, text: `${occurrenceStates[reminder.state]} · was due ${spoken(reminder.dueAt)}` };
    if (isDue(reminder)) return dueLine(reminder);
    if (reminder.snoozeUntil !== undefined) return { late: false, text: `Snoozed until ${spoken(reminder.snoozeUntil)}` };
    return { late: false, text: capital(spoken(reminder.dueAt)) };
  }

  /** The instant a quick choice stands for, worked out when it is tapped. */
  function quickTime(choice: Choice) {
    const from = Date.now();
    if (choice === 'hour') return Math.ceil((from + hourMs) / minuteMs) * minuteMs;
    const day = dateOf(from);
    // A time inside a daylight-saving gap moves to the first valid instant after it.
    return clock?.resolve(choice === 'evening' ? `${day}T18:00` : `${addDays(day, 1)}T09:00`, true);
  }

  /** Send one change. A failure with no answer from the server can be retried as the same operation. */
  async function apply(attempt: Attempt) {
    if (busy) return;
    const { write, done, failed } = attempt;
    pending = true;
    sent = attempt;
    try {
      await client.mutation(remindersApi[write.kind], write.args);
      if (!alive) return;
      sent = undefined;
      settle(attempt);
      notify(done);
    } catch (error) {
      if (!alive) return;
      // Signed out with no answer: the change stays with the page, which offers it again after signing in.
      if (refuse(error)) return;
      sent = undefined;
      const code = errorCode(error);
      if (!code) notify(failed, 'error', attempt);
      else if (write.kind === 'update' && changedCodes.includes(code)) rebase();
      else if (changedCodes.includes(code)) notify('This reminder changed on another device. Try again.', 'error');
      else notify(code === 'TASK_UNAVAILABLE' ? 'That task is no longer available. Choose another task or unlink it.'
        : 'Klaxon did not accept this change.', 'error');
    } finally {
      pending = false;
    }
  }

  function settle({ write, then }: Attempt) {
    if (then === 'close') closeSheet();
    else if (then === 'edited') stopEdit();
    else if (then === 'created') { title = ''; closeSheet(); }
    // Clear the quick field unless something else has been typed there since.
    else if (then === 'quick' && write.kind === 'create' && title.trim() === write.args.reminder.title) title = '';
  }

  const target = (reminder: Reminder) =>
    ({ workspaceId, operationId: crypto.randomUUID(), publicId: reminder.publicId, expectedRevision: reminder.revision });

  /** Done ends a one-time reminder. A repeating one moves on to its next time, which the server calls dismissing the occurrence. */
  function finish(reminder: Reminder, then: 'close' | undefined = undefined) {
    if (!reminder.occurrence) return;
    void apply({
      write: { kind: reminder.recurrence ? 'dismiss' : 'complete', args: { ...target(reminder), occurrencePublicId: reminder.occurrence.publicId } },
      done: reminder.recurrence ? `Done with “${reminder.title}” until it repeats` : `Completed “${reminder.title}”`,
      failed: `Could not mark “${reminder.title}” done.`, then,
    });
  }

  function sendSnooze(reminder: Reminder, snoozeUntil: number, then: 'close' | undefined) {
    if (!reminder.occurrence) return;
    void apply({
      write: { kind: 'snooze', args: { ...target(reminder), occurrencePublicId: reminder.occurrence.publicId, snoozeUntil } },
      done: `Snoozed “${reminder.title}” until ${spoken(snoozeUntil)}`, failed: `Could not snooze “${reminder.title}”.`, then,
    });
  }

  /** A snooze counts from now, or from the due time if that is somehow later, so a late reminder is never snoozed into the past. */
  const snoozeStart = (reminder: Reminder, from = Date.now()) => Math.max(from, reminder.occurrence?.triggerAt ?? 0);

  function snooze(reminder: Reminder, choice: 'hour' | 'tomorrow', then: 'close' | undefined = undefined) {
    const snoozeUntil = choice === 'hour' ? snoozeStart(reminder) + hourMs : quickTime('tomorrow');
    if (snoozeUntil !== undefined) sendSnooze(reminder, snoozeUntil, then);
  }

  /** The instant the custom snooze form stands for, or what is wrong with what was entered. */
  function customSnooze(reminder: Reminder, from = Date.now()): { until: number } | { error: string } {
    const start = snoozeStart(reminder, from);
    if (snoozeBy === 'minutes') {
      const minutes = snoozeMinutes;
      if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > maxSnoozeMinutes) {
        return { error: `Enter a whole number of minutes from 1 to ${maxSnoozeMinutes.toLocaleString('en-US')}, which is a week. For longer, choose a date and time.` };
      }
      return { until: start + minutes * minuteMs };
    }
    if (!snoozeAt) return { error: 'Choose a date and a time.' };
    // A time the clocks repeat means the first of the two.
    const until = clock?.candidates(snoozeAt)[0];
    if (until === undefined) return { error: 'The clocks skip that time on that day. Choose another time.' };
    if (until <= start) return { error: 'Choose a time that is still to come.' };
    return { until };
  }
  /** Where the form's snooze would end, while what is entered makes sense. */
  const snoozePreview = $derived.by(() => {
    if (view !== 'snooze' || !selected?.occurrence) return undefined;
    const choice = customSnooze(selected, now);
    return 'until' in choice ? `Until ${spoken(choice.until)}` : undefined;
  });

  function startSnooze(reminder: Reminder) {
    snoozeBy = 'minutes';
    snoozeMinutes = 30;
    // The time field starts an hour from now, on the quarter hour.
    snoozeAt = clock?.input(Math.ceil((Date.now() + hourMs) / (15 * minuteMs)) * 15 * minuteMs) ?? '';
    snoozeError = '';
    snoozeFromReminder = view === 'reminder';
    if (!snoozeFromReminder) { open('snooze', reminder.publicId); return; }
    toast = undefined;
    view = 'snooze';
    void focusIn('h2');
  }

  function stopSnooze() {
    snoozeError = '';
    if (!snoozeFromReminder) { closeSheet(); return; }
    view = 'reminder';
    void focusIn('h2');
  }

  function saveSnooze(reminder: Reminder) {
    if (busy) return;
    const choice = customSnooze(reminder);
    if ('error' in choice) {
      snoozeError = choice.error;
      void focusIn('.rp-field input');
      return;
    }
    snoozeError = '';
    sendSnooze(reminder, choice.until, 'close');
  }

  async function openHistory() {
    toast = undefined;
    history.restart();
    historyOpen = true;
    await tick();
    // The heading is at the top of the new view, which is where the page should now be.
    historyHeading?.focus();
  }

  async function closeHistory() {
    historyOpen = false;
    toast = undefined;
    await tick();
    historyRow?.focus();
  }
  // The back button returns from History to the page. A sheet or a task drawer over it takes the back button first.
  backLayer(() => historyOpen && !disabled, closeHistory);

  function quickAdd(choice: Choice) {
    const name = title.trim();
    const dueAt = quickTime(choice);
    if (!name || !zone || dueAt === undefined) return;
    void apply({
      write: { kind: 'create', args: { workspaceId, operationId: crypto.randomUUID(), reminder: { title: name, timezone: zone, dueAt } } },
      done: `Added “${name}” for ${spoken(dueAt)}`, failed: `Could not add “${name}”.`, then: 'quick',
    });
  }

  function remove(reminder: Reminder) {
    void apply({ write: { kind: 'remove', args: target(reminder) }, done: `Deleted “${reminder.title}”`,
      failed: `Could not delete “${reminder.title}”.`, then: 'close' });
  }

  function activate(reminder: Reminder) {
    void apply({ write: { kind: 'activate', args: target(reminder) }, done: `Turned on “${reminder.title}”`,
      failed: `Could not turn on “${reminder.title}”.` });
  }

  function open(next: View, publicId: string | undefined = undefined) {
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    // A message about the page would read as being about the sheet.
    toast = undefined;
    selectedId = publicId;
    view = next;
  }

  $effect(() => { if (view && sheet && !sheet.open) sheet.showModal(); });

  function closeSheet() {
    sheet?.close();
    sheetClosed();
  }
  // The back button closes the sheet before it leaves Reminders. A reminder opened by its own link already has an
  // address of its own to go back from, and a task drawer over the page takes the back button first.
  backLayer(() => view !== undefined && !disabled && !(selectedId !== undefined && selectedId === initialReminderPublicId), closeSheet);

  /** Runs for every way out of the sheet: Close, Escape, a tap outside it, or a finished action. */
  function sheetClosed() {
    // closeSheet has already tidied up by the time the dialog's own close event arrives.
    if (!view || sheet?.open) return;
    const linked = selectedId !== undefined && selectedId === initialReminderPublicId;
    const back = opener;
    view = undefined;
    selectedId = undefined;
    edit = undefined;
    editError = '';
    snoozeError = '';
    confirmingDelete = false;
    opener = undefined;
    toast = undefined;
    permission = readPermission();
    // A finished reminder takes its card with it; the page heading is the nearest thing left.
    if (back?.isConnected) back.focus();
    else (heading ?? historyHeading)?.focus({ preventScroll: true });
    if (linked) {
      // The app refuses to change the route while it believes this page holds unsaved work.
      onDirtyChange?.(false);
      onCloseLinkedReminder?.();
    }
  }

  /** A tap on the backdrop lands on the dialog element itself, outside its content box. Unsaved edits survive a stray tap. */
  function sheetClick(event: MouseEvent) {
    if (!sheet || event.target !== sheet || edited) return;
    const box = sheet.getBoundingClientRect();
    if (event.clientY < box.top || event.clientY > box.bottom || event.clientX < box.left || event.clientX > box.right) closeSheet();
  }

  /** Content swapped inside the open sheet takes the focused control with it; move focus to what replaced it. */
  async function focusIn(selector: string) {
    await tick();
    sheet?.querySelector<HTMLElement>(selector)?.focus();
  }

  /** The task opens beside the page, so the modal sheet closes first or it would cover the task. */
  function openTask(publicId: string) {
    closeSheet();
    onOpenTask(publicId);
  }

  function startNew() {
    const baseline = createDraft(undefined, zone);
    baseline.title = title.trim();
    edit = { values: structuredClone(baseline), baseline };
    editError = '';
    open('new');
  }

  function startEdit(original: Reminder) {
    const baseline = createDraft(original);
    edit = { original, values: structuredClone(baseline), baseline };
    editError = '';
    view = 'edit';
    void focusIn('h2');
  }

  function stopEdit() {
    if (!edit?.original) { closeSheet(); return; }
    edit = undefined;
    editError = '';
    view = 'reminder';
    void focusIn('h2');
  }

  /** Another device changed the reminder being edited: keep what was typed here and take the rest from the saved reminder. */
  function rebase() {
    const latest = detail?.value;
    if (!edit?.original || !latest || latest.publicId !== edit.original.publicId || latest.revision <= edit.original.revision) {
      editError = 'This reminder changed on another device. Save again in a moment.';
      return;
    }
    const baseline = createDraft(latest);
    edit = { original: latest, values: mergeDraft(edit.values, edit.baseline, baseline), baseline };
    editError = 'This reminder changed on another device. Check it, then save again.';
  }

  function save() {
    if (!edit || busy) return;
    editError = '';
    try {
      const values = readDraft(edit.values);
      const operation = { workspaceId, operationId: crypto.randomUUID() };
      if (edit.original) {
        const patch = reminderPatch(values, edit.original);
        if (!Object.keys(patch).length) { stopEdit(); return; }
        void apply({
          write: { kind: 'update', args: { ...operation, publicId: edit.original.publicId, expectedRevision: edit.original.revision, patch } },
          done: `Saved “${values.title}”`, failed: `Could not save “${values.title}”.`, then: 'edited',
        });
      } else {
        const { title: name, timezone, dueAt, priority, description, taskPublicId, recurrence } = values;
        void apply({
          write: { kind: 'create', args: { ...operation, reminder: { title: name, timezone, dueAt,
            ...(priority !== 'normal' && { priority }), ...(description && { description }),
            ...(taskPublicId && { taskPublicId }), ...(recurrence && { recurrence }) } } },
          done: `Added “${name}” for ${spoken(dueAt)}`, failed: `Could not add “${name}”.`, then: 'created',
        });
      }
    } catch (reason) {
      editError = reason instanceof Error ? reason.message : 'Check the reminder fields.';
    }
  }
</script>

<svelte:window onfocus={refresh} />
<svelte:document onvisibilitychange={refresh} />

{#snippet answers(reminder: Reminder, then: 'close' | undefined = undefined)}
  <div class="rp-actions">
    <button class="kp-sm kp-sm-primary" disabled={busy} aria-label={`Mark “${reminder.title}” done`}
      onclick={() => finish(reminder, then)}>Done</button>
    <button class="kp-sm" disabled={busy} aria-label={`Snooze “${reminder.title}” for 1 hour`}
      onclick={() => snooze(reminder, 'hour', then)}>In 1 hour</button>
    <button class="kp-sm" disabled={busy} aria-label={`Snooze “${reminder.title}” until tomorrow`}
      onclick={() => snooze(reminder, 'tomorrow', then)}>Tomorrow</button>
    <button class="kp-sm rp-custom" disabled={busy || !clock} aria-label={`Snooze “${reminder.title}” until a time you choose`}
      title="Choose a time" onclick={() => startSnooze(reminder)}><Icon name="clock" /><span>Custom…</span></button>
  </div>
{/snippet}

{#snippet message()}
  {#if toast && !view}
    {#key toast.key}
      <Toast message={toast.message} tone={toast.tone} actionLabel={toast.attempt ? 'Retry' : undefined} actionBusy={busy}
        onAction={retry} onDismiss={() => { toast = undefined; }} />
    {/key}
  {/if}
{/snippet}

{#if nativeAlerts && view !== 'notifications'}
  <AlertsBlocked onState={showAlertState} />
{/if}

{#if historyOpen}
<!-- History takes the page's place, the way a page inside Settings takes the list's; the back row returns to the page. -->
<section class="kp" aria-labelledby="reminders-history-heading">
  <div class="kp-back">
    <button class="rp-back" aria-label="Back to Reminders" onclick={closeHistory}><Icon name="left" /><span>Reminders</span></button>
  </div>
  <header class="kp-head rp-history-head">
    <div class="kp-title">
      <h1 id="reminders-history-heading" tabindex="-1" bind:this={historyHeading}>History</h1>
      <p>Past reminders, latest first</p>
    </div>
  </header>

  {#if errors.history}
    <p class="kp-error" role="alert">{errors.history}</p>
    <button class="kp-sm kp-more" disabled={offline} onclick={history.restart}>Try again</button>
  {:else if !history.first || !clock || historySearching}
    <p class="kp-empty" role="status">{offline ? 'Offline. History loads when you reconnect.' : 'Loading history…'}</p>
  {:else}
    {#if past.length}
      <ul class="kp-rows" aria-label="Past reminders">
        {#each past as row (row.publicId)}
          {@const when = row.state === 'snoozed' ? row.dueAt : row.triggerAt}
          {@const result = outcome(row)}
          {@const reminderPublicId = row.reminderPublicId}
          <li class="kp-row rp-row">
            <span class="rp-when"><span aria-hidden="true">{column(when)}</span><span class="kp-sr">{spoken(when)}</span></span>
            {#if reminderPublicId}
              <button class="kp-row-main" onclick={() => open('reminder', reminderPublicId)}>{row.reminderTitle ?? 'Reminder'}<span
                class="kp-sub" data-tone={result.tone}>{result.text}</span></button>
            {:else}
              <span class="kp-row-main rp-row-plain">{row.reminderTitle ?? 'Reminder'}<span class="kp-sub" data-tone={result.tone}>{result.text}</span></span>
            {/if}
          </li>
        {/each}
      </ul>
    {:else}
      <p class="kp-empty">{history.more ? 'Nothing has come due among the latest reminders.' : 'No reminder has come due yet.'}</p>
    {/if}
    <AutoLoadMore more={history.more} loading={!history.last} cursor={history.last?.continueCursor} disabled={offline}
      onLoad={history.next} />
  {/if}

  {@render message()}
</section>
{:else}

<section class="kp" aria-labelledby="reminders-heading">
  <header class="kp-head">
    <div class="kp-title">
      <h1 id="reminders-heading" tabindex="-1" bind:this={heading}>Reminders</h1>
      <p>{summary}</p>
    </div>
  </header>

  <!-- On a phone the field sits at the bottom of the screen, over the bottom bar, with the time choices above it. -->
  <BottomComposer>
    <!-- Go on the phone keyboard puts the keyboard away and moves to the time choices. -->
    <form class="kp-add rp-add" onsubmit={event => { event.preventDefault(); times?.querySelector('button')?.focus(); }}>
      <Icon name="plus" />
      <input aria-label="Remind me to" placeholder="Remind me to…" autocomplete="off" enterkeyhint="next" maxlength="256"
        bind:value={title} disabled={locked} />
    </form>
    {#snippet extra()}
      {#if title.trim()}
        <div class="rp-actions" role="group" aria-label="When to remind you" bind:this={times}>
          <button class="kp-sm" disabled={busy || !clock} onclick={() => quickAdd('hour')}>In 1 hour</button>
          {#if beforeEvening}<button class="kp-sm" disabled={busy || !clock} onclick={() => quickAdd('evening')}>This evening</button>{/if}
          <button class="kp-sm" disabled={busy || !clock} onclick={() => quickAdd('tomorrow')}>Tomorrow</button>
          <button class="kp-sm" disabled={busy || !clock} onclick={startNew}>More options</button>
        </div>
      {/if}
    {/snippet}
  </BottomComposer>

  {#if readError}<p class="kp-error" role="alert">{readError}</p>{/if}
  {#if !dueRead || !first || !clock}
    {#if !readError}<p class="kp-empty" role="status">{offline ? 'Offline. Reminders load when you reconnect.' : 'Loading reminders…'}</p>{/if}
  {:else}
    {#if due.length}
      <h2 class="kp-group" id="reminders-due">Due</h2>
      <ul class="kp-list" aria-labelledby="reminders-due">
        {#each due as reminder (reminder.publicId)}
          {@const line = dueLine(reminder)}
          <li class="kp-card rp-card">
            <div>
              <button class="kp-card-title rp-title" onclick={() => open('reminder', reminder.publicId)}>{reminder.title}</button>
              <p class="rp-line" data-tone={line.late ? 'warning' : undefined}>{line.text}</p>
            </div>
            {@render answers(reminder)}
          </li>
        {/each}
      </ul>
      {#if dueRead.partial}<p class="kp-note">Showing the first {due.length} due reminders.</p>{/if}
    {/if}
    {#if coming.length || more}
      <h2 class="kp-group" id="reminders-coming">Coming up</h2>
      <ul class="kp-rows" aria-labelledby="reminders-coming">
        {#each coming as reminder (reminder.publicId)}
          <li class="kp-row rp-row">
            <span class="rp-when"><span aria-hidden="true">{column(trigger(reminder))}</span><span class="kp-sr">{spoken(trigger(reminder))}</span></span>
            <button class="kp-row-main" onclick={() => open('reminder', reminder.publicId)}>{reminder.title}<span
              class="kp-sub">{subLine(reminder)}</span></button>
          </li>
        {/each}
      </ul>
      <AutoLoadMore {more} loading={!last} cursor={last?.continueCursor} failed={Boolean(errors.list) && list.count > 1} disabled={offline}
        onLoad={list.next} onRetry={list.retry} />
    {:else if !due.length}
      <p class="kp-empty">{listed.length ? 'Nothing due or coming up.' : 'No reminders yet.'}</p>
    {/if}
  {/if}

  {#if nativeAlerts || showsDelivery}
    <button class="kp-nav rp-notify" onclick={() => open('notifications')}>
      <Icon name="reminder" size={20} class="rp-bell" />
      <span class="kp-nav-text">{notificationsTitle}{#if notifications}<span class="kp-sub"
        data-tone={notifications === 'On' ? 'success' : undefined}>{notifications}</span>{/if}</span>
      <Icon name="right" />
    </button>
  {/if}
  <button class="kp-nav rp-notify rp-history" bind:this={historyRow} onclick={openHistory}>
    <Icon name="clock" size={20} class="rp-bell" />
    <span class="kp-nav-text">History<span class="kp-sub">Past reminders</span></span>
    <Icon name="right" />
  </button>

  {@render message()}
</section>
{/if}

<!-- In the Board's shape: grabber, title, close. A tap outside it, Escape or Close dismisses it. -->
<dialog class="kp-sheet" bind:this={sheet} aria-labelledby="reminders-sheet-title" onclose={sheetClosed} onclick={sheetClick}>
  <span class="kp-sheet-grab" aria-hidden="true"></span>
  <div class="kp-sheet-head">
    <h2 class="rp-sheet-title" id="reminders-sheet-title" tabindex="-1">{sheetTitle}</h2>
    <button class="kp-iconbtn" aria-label="Close" onclick={closeSheet}><Icon name="close" /></button>
  </div>
  <!-- The page behind an open sheet is inert and a toast would cover the sheet's buttons, so messages show here while it is open. -->
  <div class="rp-message" role={toast?.tone === 'error' ? 'alert' : 'status'} data-tone={toast?.tone}>
    {#if toast && view}<span>{toast.message}</span>{#if toast.attempt}<button class="kp-sm" disabled={busy} onclick={retry}>Retry</button>{/if}{/if}
  </div>
  {#if view === 'reminder'}
    <div class="kp kp-sheet-body">
      {#if selected === undefined}
        {#if errors.detail}<p class="kp-error" role="alert">{errors.detail}</p>
        {:else}<p class="kp-empty" role="status">{offline ? 'Offline. This reminder loads when you reconnect.' : 'Loading reminder…'}</p>{/if}
      {:else if selected === null}
        <p class="kp-empty">This reminder is no longer available.</p>
      {:else}
        {@const reminder = selected}
        {@const fact = dueFact(reminder)}
        <dl class="rp-facts">
          <dt>Due</dt><dd data-tone={fact.late ? 'warning' : undefined}>{fact.text}</dd>
          {#if reminder.occurrence && reminder.snoozeUntil !== undefined}<dt>Was due</dt><dd>{capital(spoken(reminder.dueAt))}</dd>{/if}
          <dt>Repeat</dt><dd>{reminder.recurrence ? recurrenceLabel(reminder.recurrence, reminder.recurrenceBasis) : 'Once'}</dd>
          {#if reminder.taskPublicId}
            {@const taskPublicId = reminder.taskPublicId}
            <dt>Task</dt><dd><button class="kp-sm" disabled={locked} onclick={() => openTask(taskPublicId)}>Open linked task</button></dd>
          {/if}
        </dl>
        {#if reminder.description}<p class="rp-description">{reminder.description}</p>{/if}
        {#if reminder.dormant}<p class="kp-note">Paused. It will not notify you until you turn it on.</p>{/if}
        {#if confirmingDelete}
          <div class="rp-confirm" role="group" aria-label="Delete reminder">
            <p>Delete this reminder? This cannot be undone.</p>
            <div class="rp-actions">
              <button class="kp-sm rp-danger" disabled={busy} onclick={() => remove(reminder)}>Delete reminder</button>
              <button class="kp-sm" onclick={() => { confirmingDelete = false; void focusIn('h2'); }}>Cancel</button>
            </div>
          </div>
        {:else}
          {#if isDue(reminder)}{@render answers(reminder, 'close')}{/if}
          <div class="rp-actions">
            <button class="kp-sm" disabled={busy} onclick={() => startEdit(reminder)}>Edit</button>
            {#if reminder.dormant && (reminder.state === 'pending' || reminder.state === 'snoozed')}
              <button class="kp-sm" disabled={busy} onclick={() => activate(reminder)}>Turn on</button>
            {/if}
            <button class="kp-sm rp-danger" disabled={busy}
              onclick={() => { confirmingDelete = true; void focusIn('.rp-confirm .kp-sm:last-child'); }}>Delete</button>
          </div>
        {/if}
      {/if}
    </div>
  {:else if view === 'snooze'}
    <div class="kp kp-sheet-body">
      {#if selected === undefined}
        {#if errors.detail}<p class="kp-error" role="alert">{errors.detail}</p>
        {:else}<p class="kp-empty" role="status">{offline ? 'Offline. This reminder loads when you reconnect.' : 'Loading reminder…'}</p>{/if}
      {:else if !selected?.occurrence}
        <p class="kp-empty">{selected ? 'This reminder no longer needs an answer.' : 'This reminder is no longer available.'}</p>
      {:else}
        {@const reminder = selected}
        {@const line = dueLine(reminder)}
        <form class="rp-snooze" aria-label="Snooze reminder" novalidate onsubmit={event => { event.preventDefault(); saveSnooze(reminder); }}>
          <p class="rp-snooze-what">{reminder.title}<span class="kp-sub" data-tone={line.late ? 'warning' : undefined}>{line.text}</span></p>
          <div class="kp-seg" role="group" aria-label="Snooze by">
            <button type="button" aria-pressed={snoozeBy === 'minutes'} onclick={() => { snoozeBy = 'minutes'; snoozeError = ''; }}>Minutes</button>
            <button type="button" aria-pressed={snoozeBy === 'time'} onclick={() => { snoozeBy = 'time'; snoozeError = ''; }}>Date and time</button>
          </div>
          {#if snoozeBy === 'minutes'}
            <label class="rp-field"><span class="rp-label">Minutes from now</span>
              <input type="number" inputmode="numeric" min="1" max={maxSnoozeMinutes} step="1" bind:value={snoozeMinutes} disabled={busy}
                aria-invalid={snoozeError ? 'true' : undefined} aria-describedby="reminders-snooze-note" oninput={() => { snoozeError = ''; }} /></label>
          {:else}
            <label class="rp-field"><span class="rp-label">Date and time{zone === browserZone ? '' : ` in ${zone}`}</span>
              <input type="datetime-local" min={clock?.input(Math.floor(now / minuteMs) * minuteMs)} bind:value={snoozeAt} disabled={busy}
                aria-invalid={snoozeError ? 'true' : undefined} aria-describedby="reminders-snooze-note" oninput={() => { snoozeError = ''; }} /></label>
          {/if}
          <!-- One line under the field: where the snooze would end, or what is wrong with what was entered. -->
          {#if snoozeError}<p class="kp-error" id="reminders-snooze-note" role="alert">{snoozeError}</p>
          {:else}<p class="kp-note" id="reminders-snooze-note" aria-live="polite">{snoozePreview ?? '\u00a0'}</p>{/if}
          <div class="rp-actions">
            <button class="kp-sm kp-sm-primary" disabled={busy}>Snooze</button>
            <button type="button" class="kp-sm" onclick={stopSnooze}>Cancel</button>
          </div>
        </form>
      {/if}
    </div>
  {:else if view === 'notifications'}
    <div class="kp-sheet-body">
      {#if nativeAlerts}
        <div class="k-settings rp-alerts"><AlertSettings onState={showAlertState} /></div>
      {:else if showsDelivery}
        <div class="reminders-view rp-panel">
          <DeliverySettings {client} {userId} {workspaceId} {workspacePublicId} disabled={locked} {onUnauthenticated}
            onDirtyChange={value => { deliveryDirty = value; }} />
        </div>
      {/if}
    </div>
  {:else if view && edit}
    <div class="kp-sheet-body">
      <div class="reminders-view rp-panel">
        {#if editError}<p class="kp-error" role="alert">{editError}</p>{/if}
        <ReminderEditor {client} {workspaceId} bind:draft={edit.values} editing={Boolean(edit.original)} blocked={busy}
          legacyUtc={edit.original?.recurrenceBasis === 'legacy_utc'} reviewRequired={false} canSave={!edit.original || edited}
          onSave={save} onCancel={stopEdit} {onUnauthenticated} />
      </div>
    </div>
  {/if}
</dialog>

<style>
  /* The artboard's sizes where the shared phone classes differ: an 8px gap in a card, a 52px last row. */
  .rp-add :global(.k-icon) { stroke-width: 2; }
  /* Doubled class: the shell's disabled style would otherwise fill the borderless field. */
  .rp-add.rp-add input:disabled { background: transparent; }
  .rp-card { gap: 8px; }
  /* The shared rule that makes buttons inherit their font outranks the shared title size, so the title states it again. */
  .rp-title { display: block; inline-size: 100%; font-size: 15px; line-height: 22px; }
  .rp-line { margin: 0; color: var(--planner-text-muted); font-size: 12px; line-height: 20px; }
  .rp-line[data-tone='warning'] { color: var(--planner-warning); }
  /* The row gap keeps the 44px touch targets of wrapped buttons apart. */
  .rp-actions { display: flex; flex-wrap: wrap; gap: 12px 8px; }
  .rp-row { position: relative; }
  .rp-when { flex: 0 0 76px; color: var(--planner-text-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
  .rp-row .kp-row-main { overflow-wrap: anywhere; }
  /* The whole row opens the reminder. */
  .rp-row .kp-row-main::after { content: ''; position: absolute; inset: 0; }
  .rp-notify { min-block-size: 52px; margin-block-start: 8px; padding-block: 0; }
  .rp-notify :global(.rp-bell) { color: var(--planner-text-muted); stroke-width: 2; }
  .rp-history { margin-block-start: 0; }
  /* A phone's row of answers has no room for a fourth word, so the custom snooze is a clock there. */
  .rp-custom { inline-size: 36px; padding: 0; }
  .rp-custom :global(.k-icon) { inline-size: 18px; block-size: 18px; stroke-width: 2; }
  .rp-custom span { display: none; }
  /* On the narrowest phones even the clock would push the answers onto a second line. The reminder's sheet has it. */
  @media (max-width: 21.99rem) { .rp-card .rp-custom { display: none; } }

  /* History: the same back row and title as a page inside Settings, over the rows of Coming up. */
  .rp-back { display: inline-flex; align-items: center; gap: 13px; min-block-size: 44px; padding: 0 12px 0 13px; border: 0;
    border-radius: 8px; background: transparent; color: var(--planner-text-muted); font-size: 13px; font-weight: 400; cursor: pointer; }
  .rp-back :global(.k-icon) { color: var(--planner-text); stroke-width: 2; }
  .rp-history-head { margin-block-start: -4px; margin-inline-end: 0; }
  .rp-row .rp-row-plain { cursor: default; }

  .rp-sheet-title { overflow-wrap: anywhere; }
  .rp-sheet-title.rp-sheet-title:focus { outline: none; }
  .rp-message { display: flex; align-items: center; gap: 12px; padding: 0 16px 12px; color: var(--planner-text-secondary); font-size: 13px; }
  .rp-message:empty { display: none; }
  .rp-message[data-tone='error'] { color: var(--planner-error); }
  .rp-message span { flex: 1; min-inline-size: 0; }
  .rp-facts { display: grid; grid-template-columns: 76px minmax(0, 1fr); align-items: center; gap: 8px 12px; margin: 4px 0; }
  .rp-facts dt { color: var(--planner-text-muted); font-size: 12px; }
  .rp-facts dd { margin: 0; }
  .rp-description { margin: 0; color: var(--planner-text-secondary); white-space: pre-wrap; overflow-wrap: anywhere; }
  .rp-confirm { display: flex; flex-direction: column; gap: 12px; }
  .rp-confirm p { margin: 0; }
  .rp-snooze { display: flex; flex-direction: column; gap: 12px; }
  .rp-snooze p { margin: 0; }
  .rp-snooze-what { overflow-wrap: anywhere; }
  .rp-field { display: flex; flex-direction: column; gap: 6px; }
  .rp-label { color: var(--planner-text-muted); font-size: 12px; font-weight: 600; letter-spacing: 0.02em; }
  .rp-field input { box-sizing: border-box; inline-size: 100%; block-size: 44px; min-block-size: 44px; padding: 0 12px;
    border: 1px solid var(--planner-border); border-radius: 8px; background: transparent; }
  .rp-danger:enabled { color: var(--planner-error); }
  /* The editor and the delivery settings bring their own bordered panel; inside a sheet the sheet is the panel. */
  .rp-alerts :global(.k-settings-panel) { border: 0; background: transparent; }
  .rp-alerts :global(.k-settings-row) { padding-inline: 0; }
  .rp-alerts :global(.k-settings-row-control) { min-width: 0; flex-wrap: wrap; justify-content: flex-start; }
  .rp-alerts :global(.k-settings-body) { padding-inline: 0; }
  .rp-panel :global(:is(.reminder-editor, .reminder-delivery)) { overflow: visible; border: 0; border-radius: 0; background: transparent; }
  .rp-panel :global(.reminder-editor .reminder-panel-head) { display: none; }
  .rp-panel :global(.reminder-editor-body.reminder-editor-body) { padding: 0; }
  .rp-panel :global(.reminder-delivery .reminder-panel-head) { padding: 0 0 12px; }
  .rp-panel :global(.reminder-delivery-body) { padding-inline: 0; }
  .rp-panel :global(.delivery-summary > div) { padding-inline: 0; }

  /* On a computer a due reminder is one line with its answers at the end, and what is coming up is one panel of rows. */
  @media (min-width: 50.01rem) {
    .rp-card { flex-direction: row; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; padding-block: 10px; }
    .rp-card > div:first-child { flex: 1 1 16rem; min-inline-size: 0; }
    .rp-title { font-size: 14px; line-height: 20px; }
    .rp-line { line-height: 18px; }
    .rp-actions { gap: 8px; }
    /* The answers stay above the card's own click area. */
    .rp-card .rp-actions { position: relative; z-index: 1; flex: none; }

    .kp-rows { border-radius: 8px; background: var(--kp-card); box-shadow: var(--kp-shadow); }
    .rp-row { min-block-size: 40px; padding: 0 12px; }
    .rp-row:first-child { border-block-start: 0; border-start-start-radius: 8px; border-start-end-radius: 8px; }
    .rp-row:last-child { border-end-start-radius: 8px; border-end-end-radius: 8px; }
    /* Inside the panel the keyboard's ring is drawn within the row, so it does not cut across the rows next to it. */
    .rp-row:has(.kp-row-main:focus-visible) { border-radius: 8px; outline-offset: -2px; }
    .rp-when { flex-basis: 84px; }
    /* Title, then its small line at the far end of the row. */
    .rp-row .kp-row-main { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; padding-block: 10px; }
    .rp-row :global(.kp-sub) { flex: none; }
    .rp-notify { min-block-size: 44px; margin-block-start: 8px; }
    .rp-notify :global(.rp-bell) { inline-size: 18px; block-size: 18px; }
    .rp-history { margin-block-start: 0; }
    /* A pointer's row has room for the word. */
    .rp-custom { inline-size: auto; padding: 0 10px; }
    .rp-custom :global(.k-icon) { display: none; }
    .rp-custom span { display: inline; }
    .rp-back { min-block-size: 28px; gap: 6px; padding: 0 8px 0 4px; border-radius: 6px; }
    .rp-field input { block-size: 36px; min-block-size: 36px; }

    .rp-message { padding-inline: 20px; }
    .rp-facts { grid-template-columns: 84px minmax(0, 1fr); margin: 0 0 4px; }
    /* Three facts in a 440px dialog would leave a hole in a two-column grid, so they go one under another. */
    .rp-panel :global(.delivery-summary) { grid-template-columns: minmax(0, 1fr); }
  }
</style>
