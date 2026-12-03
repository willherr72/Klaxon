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
  import { nativeDevelopment } from '../native-development';
  import { backLayer } from '../ui/back-layer.svelte';
  import Icon from '../ui/Icon.svelte';
  import Toast from '../ui/Toast.svelte';
  import { watchQuery } from '../watch-query';
  import DeliverySettings from './DeliverySettings.svelte';
  import ReminderEditor from './ReminderEditor.svelte';
  import { deliveryApi, type DeliveryStatus } from './delivery-contract';
  import { installDeviceId } from './push-device';
  import { occurrenceStates, recurrenceLabel, remindersApi, type Page, type Recurrence, type Reminder,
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

  type View = 'reminder' | 'edit' | 'new' | 'notifications';
  type Choice = 'hour' | 'evening' | 'tomorrow';
  type Read = 'preferences' | 'due' | 'list' | 'detail';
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
  /**
   * reminders:list with the far end of a page named. A page that is followed by another keeps to its own stretch of
   * the list, however many reminders that stretch comes to hold.
   */
  const listPages = makeFunctionReference<'query',
    { workspaceId: string; paginationOpts: { cursor: string | null; endCursor?: string; numItems: number } },
    Page<Reminder> & { splitCursor?: string | null; pageStatus?: 'SplitRecommended' | 'SplitRequired' | null }>('reminders:list');
  const changedCodes = ['REVISION_CONFLICT', 'REMINDER_UNAVAILABLE', 'OCCURRENCE_UNAVAILABLE', 'INVALID_STATE'];
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  /** The native Android app delivers reminders itself, so Web Push says nothing about this phone there. */
  const showsDelivery = !nativeDevelopment;
  const deviceId = showsDelivery ? installDeviceId() : undefined;
  /** The width at which the app lays itself out for a phone; wider than this, the page is on a computer and says so. */
  const phoneWidth = new MediaQuery('(max-width: 50rem)', true);

  let now = $state(Date.now());
  let preferences = $state.raw<{ timezone: string; revision: number }>();
  let dueRead = $state.raw<{ items: Reminder[]; partial: boolean }>();
  /** Every page of the list read so far stays subscribed, so a snooze or an edit shows wherever the reminder sits. */
  let cursors = $state<(string | null)[]>([null]);
  let pages = $state.raw<Record<string, Page<Reminder>>>({});
  let detail = $state.raw<{ id: string; value: Reminder | null }>();
  let delivery = $state.raw<DeliveryStatus>();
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
    return 'Notification' in window ? Notification.permission : undefined;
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

  const listWatches = new Map<string, () => void>();
  $effect(() => {
    // Every page but the last ends where the next one starts. A page that only counted its rows would lose its last
    // reminder when another is added before it, and the next page, which starts after the old boundary, would not
    // have it either.
    const wanted = new Map(cursors.map((cursor, index): [string, () => () => void] => {
      const endCursor = cursors[index + 1] ?? undefined;
      return [JSON.stringify([workspaceId, cursor, endCursor]), () => watch(listPages,
        { workspaceId, paginationOpts: { cursor, numItems: listPage, ...(endCursor !== undefined && { endCursor }) } }, 'list', value => {
          pages = { ...untrack(() => pages), [cursor ?? '']: value };
          // A stretch that has outgrown what the server reads at once comes back with a place to cut it in two.
          const at = cursors.indexOf(cursor);
          if (value.pageStatus && value.splitCursor && at !== -1 && !cursors.includes(value.splitCursor)) cursors.splice(at + 1, 0, value.splitCursor);
        }, 'reminders')];
    }));
    keep(listWatches, wanted);
  });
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
  const first = $derived(pages['']);
  const last = $derived(pages[cursors.at(-1) ?? '']);
  const more = $derived(last ? !last.isDone : cursors.length > 1);
  /** Every reminder read so far, once each: a reminder can sit on two pages while the pages catch up with a change. */
  const listed = $derived([...new Map(cursors.flatMap(cursor => pages[cursor ?? '']?.page ?? [])
    .map(reminder => [reminder.publicId, reminder])).values()]);
  /** Open reminders that are not due yet, soonest first. */
  const coming = $derived.by(() => {
    const shown = new Set(due.map(reminder => reminder.publicId));
    return listed.filter(reminder => reminder.occurrence && trigger(reminder) > asOf && !shown.has(reminder.publicId))
      .sort((a, b) => trigger(a) - trigger(b) || a.title.localeCompare(b.title));
  });
  $effect(() => {
    // Finished reminders fill the first pages of an old list; read on until something upcoming shows.
    if (last && !last.isDone && !coming.length && untrack(() => cursors.length) < autoPages) cursors.push(last.continueCursor);
  });

  const summary = $derived.by(() => {
    // A no-break space keeps the line's height until the counts are known.
    if (!dueRead || !first) return '\u00a0';
    const parts = [due.length && `${due.length}${dueRead.partial ? '+' : ''} due`, coming.length && `${coming.length}${more ? '+' : ''} coming up`];
    return parts.filter(Boolean).join(' · ') || 'Nothing due';
  });
  const notifications = $derived(!delivery ? undefined : !delivery.device ? 'Not set up'
    : delivery.enabled && delivery.device.active && permission === 'granted' ? 'On' : 'Off');
  /** The reminder in the sheet: its own live read, or the listed copy until that arrives. Null once it is gone. */
  const selected = $derived(!selectedId ? undefined : detail?.id === selectedId ? detail.value
    : [...due, ...coming].find(reminder => reminder.publicId === selectedId));
  const notificationsTitle = $derived(`Notifications on this ${phoneWidth.current ? 'phone' : 'computer'}`);
  const sheetTitle = $derived(view === 'notifications' ? notificationsTitle : view === 'new' ? 'New reminder'
    : view === 'edit' ? 'Edit reminder' : selected?.title ?? 'Reminder');
  const edited = $derived(Boolean(edit && JSON.stringify(edit.values) !== JSON.stringify(edit.baseline)));
  const dirty = $derived(edited || confirmingDelete || deliveryDirty);

  $effect(() => {
    const value = dirty;
    untrack(() => onDirtyChange?.(value));
  });
  onDestroy(() => {
    alive = false;
    for (const stop of listWatches.values()) stop();
    onDirtyChange?.(false);
  });

  // Signing in again after the session ends brings the page back as it was: the open sheet, what was typed in it,
  // and a change that had been sent but not confirmed, ready to send again.
  const restored = recoverDraft('reminders-phone', () => {
    const attempt = sent ?? toast?.attempt;
    return dirty || attempt ? { view, selectedId, title, edit: $state.snapshot(edit), attempt } : undefined;
  });
  if (restored) {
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

  /** The time column of Coming up: "Today 5:00", "Thu 8:00" this week, then "Dec 15". */
  function column(instant: number) {
    const date = dateOf(instant);
    if (date === today) return `Today ${bareClock(timeFormat, instant)}`;
    if (date < addDays(today, 7)) return `${weekday.format(at(date))} ${bareClock(timeFormat, instant)}`;
    return (date.slice(0, 4) === today.slice(0, 4) ? monthDay : monthYear).format(at(date));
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

  function snooze(reminder: Reminder, choice: 'hour' | 'tomorrow', then: 'close' | undefined = undefined) {
    if (!reminder.occurrence) return;
    // An hour counts from now, or from the due time if that is somehow later, so a late reminder is never snoozed into the past.
    const snoozeUntil = choice === 'hour' ? Math.max(Date.now(), reminder.occurrence.triggerAt) + hourMs : quickTime('tomorrow');
    if (snoozeUntil === undefined) return;
    void apply({
      write: { kind: 'snooze', args: { ...target(reminder), occurrencePublicId: reminder.occurrence.publicId, snoozeUntil } },
      done: `Snoozed “${reminder.title}” until ${spoken(snoozeUntil)}`, failed: `Could not snooze “${reminder.title}”.`, then,
    });
  }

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
    confirmingDelete = false;
    opener = undefined;
    toast = undefined;
    permission = readPermission();
    // A finished reminder takes its card with it; the page heading is the nearest thing left.
    if (back?.isConnected) back.focus();
    else heading?.focus({ preventScroll: true });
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
  </div>
{/snippet}

<section class="kp" aria-labelledby="reminders-heading">
  <header class="kp-head">
    <div class="kp-title">
      <h1 id="reminders-heading" tabindex="-1" bind:this={heading}>Reminders</h1>
      <p>{summary}</p>
    </div>
  </header>

  <!-- Go on the phone keyboard puts the keyboard away and moves to the time choices. -->
  <form class="kp-add rp-add" onsubmit={event => { event.preventDefault(); times?.querySelector('button')?.focus(); }}>
    <Icon name="plus" />
    <input aria-label="Remind me to" placeholder="Remind me to…" autocomplete="off" enterkeyhint="next" maxlength="256"
      bind:value={title} disabled={locked} />
  </form>
  {#if title.trim()}
    <div class="rp-actions" role="group" aria-label="When to remind you" bind:this={times}>
      <button class="kp-sm" disabled={busy || !clock} onclick={() => quickAdd('hour')}>In 1 hour</button>
      {#if beforeEvening}<button class="kp-sm" disabled={busy || !clock} onclick={() => quickAdd('evening')}>This evening</button>{/if}
      <button class="kp-sm" disabled={busy || !clock} onclick={() => quickAdd('tomorrow')}>Tomorrow</button>
      <button class="kp-sm" disabled={busy || !clock} onclick={startNew}>More options</button>
    </div>
  {/if}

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
      {#if more}
        <button class="kp-sm kp-more" disabled={!last || offline}
          onclick={() => { if (last) cursors.push(last.continueCursor); }}>{last ? 'Show more' : 'Loading…'}</button>
      {/if}
    {:else if !due.length}
      <p class="kp-empty">{listed.length ? 'Nothing due or coming up.' : 'No reminders yet.'}</p>
    {/if}
  {/if}

  <button class="kp-nav rp-notify" onclick={() => open('notifications')}>
    <Icon name="reminder" size={20} class="rp-bell" />
    <span class="kp-nav-text">{notificationsTitle}{#if notifications}<span class="kp-sub"
      data-tone={notifications === 'On' ? 'success' : undefined}>{notifications}</span>{/if}</span>
    <Icon name="right" />
  </button>

  {#if toast && !view}
    {#key toast.key}
      <Toast message={toast.message} tone={toast.tone} actionLabel={toast.attempt ? 'Retry' : undefined} actionBusy={busy}
        onAction={retry} onDismiss={() => { toast = undefined; }} />
    {/key}
  {/if}
</section>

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
  {:else if view === 'notifications'}
    <div class="kp-sheet-body">
      <div class="reminders-view rp-panel">
        <DeliverySettings {client} {userId} {workspaceId} {workspacePublicId} disabled={locked} {onUnauthenticated}
          onDirtyChange={value => { deliveryDirty = value; }} />
      </div>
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
  .rp-danger:enabled { color: var(--planner-error); }
  /* The editor and the delivery settings bring their own bordered panel; inside a sheet the sheet is the panel. */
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

    .rp-message { padding-inline: 20px; }
    .rp-facts { grid-template-columns: 84px minmax(0, 1fr); margin: 0 0 4px; }
    /* Three facts in a 440px dialog would leave a hole in a two-column grid, so they go one under another. */
    .rp-panel :global(.delivery-summary) { grid-template-columns: minmax(0, 1fr); }
  }
</style>
