<script lang="ts">
  import { recoverDraft } from '../draft-recovery';
  import type { FunctionArgs, FunctionReference, FunctionReturnType } from 'convex/server';
  import { onDestroy, tick, untrack } from 'svelte';
  import { api, conflictRevision, errorCode, pageSize, type Task } from '../contracts';
  import { minuteMs } from '../calendar/calendar-clock';
  import { calendarApi } from '../calendar/calendar-contract';
  import { watchQuery } from '../watch-query';
  import Icon from '../ui/Icon.svelte';
  import PageHeader from '../ui/PageHeader.svelte';
  import Panel from '../ui/Panel.svelte';
  import DeliverySettings from './DeliverySettings.svelte';
  import ReminderEditor from './ReminderEditor.svelte';
  import { dateLabel, occurrenceStates, recurrenceLabel, remindersApi, type Occurrence, type Page, type Reminder, type ReminderProps,
    type ReminderWrite } from './reminder-contract';
  import { createDraft, draftInstant, mergeDraft, readDraft, reminderPatch, sameDraftTime, type ReminderDraft } from './reminder-draft';

  let { client, userId, workspaceId, workspacePublicId, disabled = false, connected = true, connectionCount, onOpenTask, onUnauthenticated, onWorkspaceUnavailable,
    onDirtyChange, initialReminderPublicId, onCloseLinkedReminder }: ReminderProps = $props();
  const tabs = { list: 'All reminders', due: 'Due', history: 'Occurrence history' } as const;
  const tabSubtitles = {
    list: 'Standalone and task-linked reminders', due: 'Reminders that are due now or overdue',
    history: 'Past occurrences with their delivery status',
  } as const;
  type Tab = keyof typeof tabs;
  type Read = Tab | 'detail';
  type Action = 'activate' | 'remove' | 'dismiss' | 'complete';
  const actions: Record<Action, { label: string; confirm: string; explanation: string }> = {
    activate: { label: 'Activate reminder', confirm: 'Confirm activation', explanation: 'Activate this dormant reminder and create its current occurrence.' },
    remove: { label: 'Remove reminder', confirm: 'Confirm removal', explanation: 'Permanently remove this reminder and cancel its current occurrence.' },
    dismiss: { label: 'Dismiss occurrence', confirm: 'Confirm dismissal', explanation: 'Dismiss this occurrence. A repeating reminder advances to its next scheduled time.' },
    complete: { label: 'Complete reminder', confirm: 'Confirm completion', explanation: 'Complete this reminder and end its schedule.' },
  };
  const resultMessages = {
    create: 'Reminder created.', update: 'Reminder updated.', activate: 'Reminder activated.', remove: 'Reminder removed.',
    dismiss: 'Occurrence dismissed.', complete: 'Reminder completed.', snooze: 'Reminder snoozed.',
  };
  const deliveryLabels = {
    disabled: 'Delivery disabled', scheduled: 'Delivery scheduled', attempted: 'Delivery attempted',
    accepted_by_provider: 'Accepted by push provider', failed: 'Delivery failed', cancelled: 'Delivery cancelled',
  };
  const delayOptions = [5, 15, 30, 60];

  function stateLabel(reminder: Reminder) {
    if (!reminder.dormant) return occurrenceStates[reminder.state];
    return reminder.state === 'pending' ? 'Dormant' : occurrenceStates[reminder.state] + ' · Dormant';
  }

  let tab = $state<Tab>('list');
  let cursors = $state<(string | null)[]>([null]);
  type Stamp = { at: Date; connection: number };
  type PagedRead = { tab: 'list'; data: Page<Reminder> } | { tab: 'history'; data: Page<Occurrence> };
  let pagedRead = $state.raw<PagedRead & { cursor: string | null; stamp: Stamp }>();
  let checkingPage = $state(true);
  let upcoming = $state.raw<{ items: Reminder[]; partial: boolean }>();
  let dueStamp = $state.raw<Stamp & { asOf: number }>();
  let checkingDue = $state(true);
  let detailRead = $state.raw<{ id: string; value: Reminder | null; stamp: Stamp }>();
  let checkingDetail = $state(true);
  let selectedId = $state<string | undefined>(untrack(() => initialReminderPublicId));
  const linkedDetail = $derived(Boolean(selectedId && selectedId === initialReminderPublicId));
  const selected = $derived(detailRead?.id === selectedId ? detailRead?.value : undefined);
  let linkedTask = $state.raw<Task | null>();
  let readErrors = $state<Partial<Record<Read, boolean>>>({});
  let readAttempts = $state({ list: 0, due: 0, history: 0, detail: 0 });
  let asOf = $state(0);
  let edit = $state<{ original?: Reminder; values: ReminderDraft; baseline: ReminderDraft }>();
  let confirmation = $state.raw<{ kind: Action; target: Reminder }>();
  let snooze = $state.raw<Reminder>();
  let snoozeMinutes = $state(15);
  let pending = $state(false);
  let attempt = $state.raw<ReminderWrite>();
  let review = $state<number | null>();
  let notice = $state('');
  let writeError = $state('');
  let deliveryDirty = $state(false);
  let container = $state<HTMLElement>();
  let detailHeading = $state<HTMLHeadingElement>();
  let newButton = $state<HTMLButtonElement>();
  let alive = true;

  const edited = $derived(Boolean(edit && JSON.stringify(edit.values) !== JSON.stringify(edit.baseline)));
  const busy = $derived(disabled || pending || Boolean(attempt));
  const hasPanel = $derived(Boolean(edit || confirmation || snooze));
  const dirty = $derived(edited || Boolean(attempt || confirmation || snooze) || deliveryDirty);
  const canSelect = $derived(!busy && !hasPanel && !deliveryDirty);
  const cursor = $derived(cursors.at(-1) ?? null);
  const visiblePage = $derived(pagedRead?.tab === tab && pagedRead?.cursor === cursor ? pagedRead : undefined);
  const list = $derived(visiblePage?.tab === 'list' ? visiblePage.data : undefined);
  const history = $derived(visiblePage?.tab === 'history' ? visiblePage.data : undefined);
  const page = $derived(visiblePage?.data);
  const viewStamp = $derived(linkedDetail ? detailRead?.stamp : tab === 'due' ? dueStamp : visiblePage?.stamp);
  function current(stamp: Stamp | undefined) {
    return !!stamp && connected && (connectionCount === undefined || stamp.connection === connectionCount);
  }
  const detailConfirmed = $derived(!checkingDetail && detailRead?.id === selectedId && current(detailRead?.stamp) && !readErrors.detail);
  const viewCurrent = $derived(linkedDetail ? detailConfirmed : current(viewStamp) && !readErrors[tab] &&
    (tab === 'due' ? !checkingDue && dueStamp?.asOf === asOf : !checkingPage));
  const selectedRow = $derived((tab === 'due' ? upcoming?.items : list?.page)?.find(item => item.publicId === selectedId));
  // A history row describes a past occurrence. Its current reminder comes from the detail query.
  // A newly created reminder may also be outside the current list page.
  const detailCurrent = $derived(viewCurrent && detailConfirmed &&
    ((tab !== 'due' && !selectedRow) || sameReminder(selectedRow, selected)));
  const staleStamp = $derived(!viewCurrent ? viewStamp : selectedId && detailRead?.id === selectedId && !detailConfirmed ? detailRead.stamp : undefined);

  const conflictingTime = $derived.by(() => {
    if (!edit?.original || !selected || !detailCurrent || selected.revision <= edit.original.revision ||
        selected.publicId !== edit.original.publicId || sameDraftTime(edit.values, edit.baseline)) return;
    if (selected.dueAt === edit.original.dueAt && selected.timezone === edit.original.timezone) return;
    const { due, timezone } = edit.values;
    const instant = draftInstant(edit.values);
    if (instant === selected.dueAt && timezone.trim() === selected.timezone) return;
    return {
      mine: instant === undefined ? due + ' ' + timezone : dateLabel(instant, timezone.trim()),
      saved: dateLabel(selected.dueAt, selected.timezone),
    };
  });

  function sameReminder(a: Reminder | null | undefined, b: Reminder | null | undefined) {
    return !!a && !!b && a.publicId === b.publicId && a.revision === b.revision && a.dormant === b.dormant &&
      a.state === b.state && a.occurrence?.publicId === b.occurrence?.publicId;
  }

  function currentSocket(generation: number | undefined) {
    const socket = client.connectionState();
    return connected && socket.isWebSocketConnected && (generation === undefined || generation === socket.connectionCount);
  }

  function ready(target: Reminder | undefined = undefined) {
    return viewCurrent && currentSocket(viewStamp?.connection) &&
      (!target || (detailCurrent && currentSocket(detailRead?.stamp.connection) && sameReminder(target, selected)));
  }

  // A successful write can remove its own target before the receipt arrives.
  // A retry reuses the entire recorded request, including its operation ID.
  const retryReady = $derived(viewCurrent && (attempt?.kind === 'create' || detailConfirmed));

  const restored = recoverDraft('reminders', () => dirty ? {
    tab, selectedId, confirmation, snooze, snoozeMinutes, attempt, review, writeError, edit: $state.snapshot(edit),
  } : undefined);
  if (restored) {
    tab = restored.tab;
    selectedId = restored.selectedId;
    confirmation = restored.confirmation;
    snooze = restored.snooze;
    snoozeMinutes = restored.snoozeMinutes;
    attempt = restored.attempt;
    review = restored.review;
    writeError = restored.writeError;
    edit = restored.edit;
  }

  $effect(() => {
    const value = dirty;
    const report = onDirtyChange;
    untrack(() => report?.(value));
  });
  onDestroy(() => { alive = false; onDirtyChange?.(false); });

  function watch<Query extends FunctionReference<'query'>>(
    reference: Query, args: FunctionArgs<Query>, kind: Read, receive: (value: FunctionReturnType<Query>) => void,
  ) {
    readErrors[kind] = false;
    let active = true;
    const generation = connectionCount;
    const accept = (result: FunctionReturnType<Query>) => {
      if (!active || !currentSocket(generation)) return;
      receive(result);
      readErrors[kind] = false;
    };
    const fail = (reason: Error) => {
      if (!active) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') onUnauthenticated();
      else if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') onWorkspaceUnavailable?.();
      else readErrors[kind] = true;
    };
    const stop = watchQuery(client, reference, args, accept, fail);
    return () => { active = false; stop(); };
  }

  function updateClock() { asOf = Date.now(); }
  const clockActive = $derived(connected && (tab === 'due' || (tab === 'history' && viewCurrent)));

  function occurrenceOverdue(item: Occurrence, cutoff: number) {
    return item.triggerAt < cutoff && item.rolledOverAt === undefined &&
      (item.state === 'pending' || item.state === 'snoozed' || item.state === 'fired');
  }

  $effect(() => {
    if (!clockActive) return;
    void connectionCount;
    updateClock();
    const timer = window.setInterval(updateClock, minuteMs);
    return () => window.clearInterval(timer);
  });

  $effect(() => {
    checkingDue = true;
    if (tab !== 'due') {
      upcoming = undefined;
      dueStamp = undefined;
      return;
    }
    if (!connected || !asOf) return;
    const cutoff = asOf;
    void readAttempts.due;
    return watch(remindersApi.due, { workspaceId, asOf: cutoff, limit: 50 }, 'due', result => {
      upcoming = result;
      dueStamp = { at: new Date(), asOf: cutoff, connection: client.connectionState().connectionCount };
      checkingDue = false;
    });
  });

  $effect(() => {
    checkingPage = true;
    const kind = tab;
    if (linkedDetail || kind === 'due') { pagedRead = undefined; return; }
    if (!connected) return;
    void readAttempts[kind];
    const pageCursor = cursor;
    const args = { workspaceId, paginationOpts: { cursor: pageCursor, numItems: pageSize } };
    function accept(next: PagedRead) {
      pagedRead = { ...next, cursor: pageCursor, stamp: { at: new Date(), connection: client.connectionState().connectionCount } };
      checkingPage = false;
    }
    return kind === 'list'
      ? watch(remindersApi.list, args, kind, data => accept({ tab: kind, data }))
      : watch(remindersApi.history, args, kind, data => accept({ tab: kind, data }));
  });

  $effect(() => {
    checkingDetail = true;
    void readAttempts.detail;
    const id = selectedId;
    if (!id) { detailRead = undefined; return; }
    if (!connected) return;
    return watch(remindersApi.get, { workspaceId, publicId: id }, 'detail', value => {
      detailRead = { id, value, stamp: { at: new Date(), connection: client.connectionState().connectionCount } };
      checkingDetail = false;
    });
  });

  $effect(() => {
    const publicId = selected?.taskPublicId;
    linkedTask = undefined;
    if (!publicId) return;
    let active = true;
    const stop = client.onUpdate(api.getTask, { workspaceId, publicId }, value => {
      if (active) linkedTask = value;
    }, reason => {
      if (!active) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') onUnauthenticated();
      else if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') onWorkspaceUnavailable?.();
      else linkedTask = null;
    });
    return () => { active = false; stop(); };
  });

  function resetMessages() { notice = ''; writeError = ''; review = undefined; }

  function closeReminder() {
    if (linkedDetail && onCloseLinkedReminder) onCloseLinkedReminder();
    else selectedId = undefined;
    resetMessages();
  }

  function changeTab(next: Tab) {
    if (!canSelect || tab === next) return;
    selectedId = undefined;
    cursors = [null];
    resetMessages();
    tab = next;
  }

  function changePage(direction: -1 | 1) {
    if (!canSelect || !ready() || !page) return;
    if (direction < 0 && cursors.length > 1) cursors = cursors.slice(0, -1);
    if (direction > 0 && !page.isDone) cursors = [...cursors, page.continueCursor];
  }

  async function open(publicId: string) {
    if (!canSelect || !ready()) return;
    resetMessages();
    selectedId = publicId;
    await tick();
    if (alive) detailHeading?.focus();
  }

  async function startEdit(original: Reminder | undefined = undefined) {
    if (!canSelect || !ready(original)) return;
    resetMessages();
    let preferredTimezone: string | undefined;
    if (!original) {
      const generation = client.connectionState().connectionCount;
      pending = true;
      try {
        const preferences = await client.query(calendarApi.preferences, { workspaceId });
        if (!alive || disabled || !currentSocket(generation) || !ready()) return;
        if (preferences.revision > 0) preferredTimezone = preferences.timezone;
      } catch (reason) {
        if (!alive || !currentSocket(generation)) return;
        const code = errorCode(reason);
        if (code === 'UNAUTHENTICATED') onUnauthenticated();
        else if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') onWorkspaceUnavailable?.();
        else writeError = 'Could not load the planning time zone. Choose New reminder to retry.';
        return;
      } finally {
        pending = false;
      }
    }
    const baseline = createDraft(original, preferredTimezone);
    edit = { original, values: structuredClone(baseline), baseline };
    await tick();
    if (alive) container?.querySelector<HTMLInputElement>('[data-reminder-editor-title]')?.focus();
  }

  async function closeAction() {
    edit = undefined;
    confirmation = undefined;
    snooze = undefined;
    review = undefined;
    await tick();
    if (alive) (detailHeading ?? newButton)?.focus();
  }

  function reviewLatest(useSavedTime: boolean) {
    if (!edit?.original || !selected || !ready(selected) || selected.publicId !== edit.original.publicId ||
        selected.revision < (review ?? edit.original.revision + 1)) return;
    const baseline = createDraft(selected);
    edit = { original: selected, values: mergeDraft(edit.values, edit.baseline, baseline, useSavedTime), baseline };
    resetMessages();
  }

  function save() {
    if (!edit || busy || review !== undefined || !ready(edit.original)) return;
    try {
      const values = readDraft(edit.values);
      const operation = { workspaceId, operationId: crypto.randomUUID() };
      if (edit.original) {
        const patch = reminderPatch(values, edit.original);
        if (!Object.keys(patch).length) { void closeAction(); return; }
        void apply({ kind: 'update', args: { ...operation, publicId: edit.original.publicId, expectedRevision: edit.original.revision, patch } });
      } else {
        const { title, timezone, dueAt, priority, description, taskPublicId, recurrence } = values;
        void apply({ kind: 'create', args: { ...operation, reminder: { title, timezone, dueAt,
          ...(priority !== 'normal' && { priority }), ...(description && { description }),
          ...(taskPublicId && { taskPublicId }), ...(recurrence && { recurrence }) } } });
      }
    } catch (reason) {
      writeError = reason instanceof Error ? reason.message : 'Check the reminder fields.';
    }
  }

  function startAction(kind: Action, target: Reminder) {
    if (!canSelect || !ready(target)) return;
    resetMessages();
    confirmation = { kind, target };
  }

  function runConfirmation() {
    if (!confirmation || busy || !ready(confirmation.target)) return;
    const { kind, target } = confirmation;
    const args = { workspaceId, operationId: crypto.randomUUID(), publicId: target.publicId, expectedRevision: target.revision };
    if (kind === 'activate' || kind === 'remove') void apply({ kind, args });
    else if (target.occurrence) void apply({ kind, args: { ...args, occurrencePublicId: target.occurrence.publicId } });
  }

  function startSnooze(reminder: Reminder) {
    if (!canSelect || !ready(reminder)) return;
    resetMessages();
    snoozeMinutes = 15;
    snooze = reminder;
  }

  function runSnooze() {
    if (!snooze?.occurrence || busy || !ready(snooze)) return;
    const snoozeUntil = Math.max(Date.now(), snooze.occurrence.triggerAt) + snoozeMinutes * minuteMs;
    void apply({ kind: 'snooze', args: { workspaceId, operationId: crypto.randomUUID(), publicId: snooze.publicId,
      expectedRevision: snooze.revision, occurrencePublicId: snooze.occurrence.publicId, snoozeUntil } });
  }

  async function apply(write: ReminderWrite) {
    if (disabled || pending || !ready() || (attempt && !retryReady)) return;
    attempt = write;
    pending = true;
    resetMessages();
    try {
      const receipt = await client.mutation(remindersApi[write.kind], write.args);
      if (!alive) return;
      attempt = undefined;
      if (write.kind === 'remove' && !linkedDetail) selectedId = undefined;
      if (write.kind === 'create') selectedId = receipt.targetPublicId;
      await closeAction();
      if (alive) notice = resultMessages[write.kind];
    } catch (reason) {
      if (!alive) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') onUnauthenticated();
      else if (code === 'WORKSPACE_UNAVAILABLE') onWorkspaceUnavailable?.();
      else if (!code) writeError = 'Could not confirm the change. Retry to check the same operation.';
      else {
        attempt = undefined;
        const changed = ['REVISION_CONFLICT', 'REMINDER_UNAVAILABLE', 'OCCURRENCE_UNAVAILABLE', 'INVALID_STATE'].includes(code);
        if (changed && write.kind === 'update') review = conflictRevision(reason) ?? null;
        else if (changed) void closeAction();
        writeError = changed ? 'This reminder changed elsewhere. Review its latest state.' :
          code === 'TASK_UNAVAILABLE' ? 'This task is no longer available. Select another task or unlink it.' :
          'The workspace rejected the reminder change. Check your settings or access.';
      }
    } finally {
      if (alive) pending = false;
    }
  }
</script>

<svelte:window onfocus={() => { if (clockActive) updateClock(); }} />

{#snippet reminderRow(reminder: Reminder)}
  {@const at = reminder.snoozeUntil ?? reminder.dueAt}
  <li class="reminder-row" class:reminder-row-current={selectedId === reminder.publicId}>
    <span class="reminder-icon" class:reminder-icon-overdue={reminder.overdue}>
      <Icon name={reminder.overdue ? 'alert' : reminder.state === 'snoozed' ? 'hourglass' : 'reminder'} />
    </span>
    <div class="reminder-main">
      <button class="reminder-title" aria-current={selectedId === reminder.publicId ? 'true' : undefined}
        disabled={!canSelect || !viewCurrent} onclick={() => void open(reminder.publicId)}>{reminder.title}</button>
      <div class="reminder-statuses">
        <time datetime={new Date(at).toISOString()}>{dateLabel(at, reminder.timezone)}</time>
        <span class="reminder-sep" aria-hidden="true">·</span>
        <span>{stateLabel(reminder)}</span>
        {#if reminder.overdue}<span class="reminder-sep" aria-hidden="true">·</span><span class="reminder-overdue"><Icon name="alert" />Overdue</span>{/if}
        {#if reminder.recurrence}<span class="reminder-sep" aria-hidden="true">·</span><span class="reminder-repeat"><Icon name="upcoming" />Repeating</span>{/if}
      </div>
    </div>
    {#if reminder.taskPublicId}
      <button class="reminder-ghost" disabled={dirty || disabled || !viewCurrent}
        onclick={() => { if (reminder.taskPublicId && ready()) onOpenTask(reminder.taskPublicId); }}><Icon name="link" />Open linked task</button>
    {/if}
  </li>
{/snippet}

<section class="reminders-view" aria-label="Reminders" bind:this={container}>
  <PageHeader eyebrow="Workspace" title="Reminders"
    subtitle={linkedDetail ? 'A reminder linked from another view' : 'Standalone and task-linked reminders, snoozes and delivery'}>
    {#snippet actions()}
      {#if !linkedDetail}
        <button class="reminder-primary k-primary" bind:this={newButton} disabled={!canSelect || !viewCurrent} onclick={() => void startEdit()}>
          <Icon name="plus" />New reminder</button>
      {/if}
    {/snippet}
  </PageHeader>
  {#if !linkedDetail}
    <nav class="reminder-tabs" aria-label="Reminder views">
      {#each Object.entries(tabs) as [key, value] (key)}
        <button aria-pressed={tab === key} disabled={!canSelect} onclick={() => changeTab(key as Tab)}>{value}</button>
      {/each}
    </nav>
  {/if}

  <div class="reminder-notices">
    {#if staleStamp}
      <p class="reminder-notice" role="status"><Icon name="clock" /><span>Last confirmed <time datetime={staleStamp.at.toISOString()}>{staleStamp.at.toLocaleString()}</time>.
        {#if !connected}Offline.{:else if !readErrors[tab] && !readErrors.detail}Checking for updates…{/if}</span></p>
    {/if}
    {#if notice}<p class="reminder-notice" role="status"><Icon name="checkcircle" /><span>{notice}</span></p>{/if}
    {#if writeError}<p class="reminder-notice reminder-problem" role="alert"><Icon name="alert" /><span>{writeError}</span></p>{/if}
    {#if attempt && !pending}
      <button class="reminder-ghost" disabled={disabled || !retryReady} onclick={() => { if (attempt) void apply(attempt); }}>Retry reminder change</button>
    {/if}
    {#if edit?.original && selected && (review !== undefined || selected.revision > edit.original.revision)}
      {@const reviewBlocked = busy || !detailCurrent || selected.revision < (review ?? edit.original.revision + 1)}
      {#if conflictingTime}
        <fieldset class="reminder-conflict" disabled={reviewBlocked}>
          <legend>Review reminder time</legend>
          <p>Your edit is {conflictingTime.mine}.</p>
          <p>The latest saved time is {conflictingTime.saved}.</p>
          <div class="reminder-actions">
            <button type="button" onclick={() => reviewLatest(true)}>Use saved time</button>
            <button type="button" onclick={() => reviewLatest(false)}>Keep my time</button>
          </div>
        </fieldset>
      {:else}
        <button class="reminder-ghost" disabled={reviewBlocked} onclick={() => reviewLatest(false)}>Review latest reminder</button>
      {/if}
    {/if}
  </div>

  {#if edit}
    <ReminderEditor {client} {workspaceId} bind:draft={edit.values} editing={Boolean(edit.original)} blocked={busy}
      legacyUtc={edit.original?.recurrenceBasis === 'legacy_utc'}
      reviewRequired={review !== undefined} canSave={Boolean(!edit.original || edited) && ready(edit.original)} onSave={save}
      onCancel={() => { resetMessages(); void closeAction(); }} {onUnauthenticated} />
  {:else if selectedId}
    <section class="reminder-detail" aria-label="Reminder details">
      <header class="reminder-panel-head">
        <span class="reminder-icon"><Icon name="reminder" /></span>
        <h2 tabindex="-1" bind:this={detailHeading}>{selected?.title ?? 'Reminder details'}</h2>
      </header>
      <div class="reminder-detail-body">
        {#if readErrors.detail}
          <p role="alert">Could not load this reminder.</p><button onclick={() => { readAttempts.detail++; }}>Retry loading reminder</button>
        {:else if selected === null}<p>This reminder is no longer available.</p>
        {:else if selected && selected.publicId === selectedId}
          {@const reviewedTarget = confirmation?.target ?? snooze}
          {@const canActivate = selected.dormant && (selected.state === 'pending' || selected.state === 'snoozed')}
          {#if reviewedTarget && !busy && detailCurrent && !sameReminder(reviewedTarget, selected)}
            <p class="reminder-notice" role="status"><Icon name="alert" /><span>This reminder changed. Cancel to review the current reminder.</span></p>
          {/if}
          <div class="reminder-facts">
            {#if selected.state === 'snoozed' && selected.snoozeUntil !== undefined}
              <p class="reminder-fact"><Icon name="hourglass" />Snoozed until <time datetime={new Date(selected.snoozeUntil).toISOString()}>{dateLabel(selected.snoozeUntil, selected.timezone)}</time>{selected.dormant ? ' · Dormant' : ''}</p>
              <p class="reminder-fact"><Icon name="clock" />Originally due <time datetime={new Date(selected.dueAt).toISOString()}>{dateLabel(selected.dueAt, selected.timezone)}</time></p>
            {:else}
              <p class="reminder-fact"><Icon name="clock" />{dateLabel(selected.snoozeUntil ?? selected.dueAt, selected.timezone)} · {stateLabel(selected)}</p>
            {/if}
            {#if selected.recurrence}
              <p class="reminder-fact"><Icon name="upcoming" />{recurrenceLabel(selected.recurrence, selected.recurrenceBasis)}</p>
            {/if}
            {#if selected.overdue}<p class="reminder-fact reminder-overdue"><Icon name="alert" />Past due</p>{/if}
          </div>
          {#if canActivate}
            <p class="reminder-hint">Activate this reminder to create its next occurrence.</p>
          {:else if selected.dormant && selected.state === 'fired'}
            <p class="reminder-hint">{selected.recurrence
              ? 'Dismiss this occurrence to review and activate the next one.'
              : 'Dismiss or complete this reminder to close it.'}</p>
          {/if}
          {#if selected.description}<p class="reminder-description">{selected.description}</p>{/if}
          {#if selected.taskPublicId}
            <button class="reminder-ghost reminder-task" disabled={dirty || disabled || !detailCurrent} onclick={() => { if (selected?.taskPublicId && ready(selected)) onOpenTask(selected.taskPublicId); }}>
              <Icon name="link" />{linkedTask ? `Open ${linkedTask.title}` : 'Open linked task'}
            </button>
          {/if}
          {#if confirmation}
            <div class="reminder-confirmation" role="group" aria-label={actions[confirmation.kind].label}>
              <p>{actions[confirmation.kind].explanation}</p>
              <div class="reminder-actions">
                <button class="reminder-confirm" disabled={busy || !ready(confirmation.target)} onclick={runConfirmation}>{actions[confirmation.kind].confirm}</button>
                <button disabled={busy} onclick={() => void closeAction()}>Cancel</button>
              </div>
            </div>
          {:else if snooze}
            <form class="reminder-confirmation" aria-label="Snooze reminder" onsubmit={event => { event.preventDefault(); runSnooze(); }}>
              <label>Delay after the current due time or now, whichever is later
                <select bind:value={snoozeMinutes} disabled={busy}>
                  {#each delayOptions as value (value)}<option {value}>{value} minutes</option>{/each}
                </select>
              </label>
              <div class="reminder-actions">
                <button class="reminder-confirm" type="submit" disabled={busy || !ready(snooze)}>Confirm snooze</button>
                <button type="button" disabled={busy} onclick={() => void closeAction()}>Cancel</button>
              </div>
            </form>
          {:else}
            <div class="reminder-actions reminder-detail-actions">
              <button disabled={!canSelect || !detailCurrent} onclick={() => { if (selected) void startEdit(selected); }}>Edit reminder</button>
              {#if canActivate}
                <button disabled={!canSelect || !detailCurrent} onclick={() => { if (selected) startAction('activate', selected); }}>{actions.activate.label}</button>
              {/if}
              {#if selected.occurrence}
                <button disabled={!canSelect || !detailCurrent} onclick={() => { if (selected) startSnooze(selected); }}><Icon name="hourglass" />Snooze reminder</button>
                <button disabled={!canSelect || !detailCurrent} onclick={() => { if (selected) startAction('dismiss', selected); }}><Icon name="close" />{actions.dismiss.label}</button>
                <button disabled={!canSelect || !detailCurrent} onclick={() => { if (selected) startAction('complete', selected); }}><Icon name="check" />{actions.complete.label}</button>
              {/if}
              <button class="reminder-danger" disabled={!canSelect || !detailCurrent} onclick={() => { if (selected) startAction('remove', selected); }}>{actions.remove.label}</button>
            </div>
          {/if}
        {:else}<p role="status">Loading reminder…</p>{/if}
        {#if !selected && (confirmation || snooze)}
          <button disabled={busy} onclick={() => void closeAction()}>Cancel</button>
        {:else if !confirmation && !snooze}
          <button class="reminder-ghost reminder-close" disabled={linkedDetail ? dirty || pending : !canSelect} onclick={closeReminder}>Close reminder</button>
        {/if}
      </div>
    </section>
  {/if}

  {#if !linkedDetail}
    <Panel title={tabs[tab]} subtitle={tabSubtitles[tab]} class="reminder-list-panel">
      {#if readErrors[tab]}
        <div class="reminder-state"><p role="alert">Could not load {tabs[tab].toLowerCase()}.</p>
          <button disabled={!connected} onclick={() => { readAttempts[tab]++; }}>Retry loading</button></div>
      {/if}
      {#if tab === 'history' && (!readErrors.history || history)}
        {#if history?.page.length}
          <ul class="reminder-list">
            {#each history.page as item (item.publicId)}
              {@const overdue = occurrenceOverdue(item, asOf)}
              <li class="reminder-row">
                <span class="reminder-icon" class:reminder-icon-overdue={overdue}><Icon name={overdue ? 'alert' : 'reminder'} /></span>
                <div class="reminder-main">
                  {#if item.reminderPublicId}
                    <button class="reminder-title" disabled={!canSelect || !viewCurrent} onclick={() => { if (item.reminderPublicId) void open(item.reminderPublicId); }}>
                      {item.reminderTitle ?? 'Reminder'}
                    </button>
                  {:else}<strong class="reminder-title-text">{item.reminderTitle ?? 'Reminder'}</strong>{/if}
                  <div class="reminder-statuses">
                    <span>{dateLabel(item.triggerAt, item.timezone)} · {occurrenceStates[item.state]}</span>
                    {#if overdue}<span class="reminder-sep" aria-hidden="true">·</span><span class="reminder-overdue"><Icon name="alert" />Overdue</span>{/if}
                  </div>
                  {#if deliveryLabels[item.deliveryState]}
                    <div class="reminder-delivery-state" data-state={item.deliveryState}>
                      <Icon name={item.deliveryState === 'failed' ? 'alert' : item.deliveryState === 'accepted_by_provider' ? 'checkcircle'
                        : item.deliveryState === 'disabled' || item.deliveryState === 'cancelled' ? 'close' : 'clock'} />{deliveryLabels[item.deliveryState]}
                    </div>
                  {/if}
                </div>
              </li>
            {/each}
          </ul>
        {:else if history}<p class="reminder-state">No occurrence history yet.</p>
        {:else}<p class="reminder-state" role="status">Loading occurrence history…</p>{/if}
      {:else if (tab === 'list' && (!readErrors.list || list)) || (tab === 'due' && (!readErrors.due || upcoming))}
        {@const rows = tab === 'due' ? upcoming?.items : list?.page}
        {#if rows?.length}
          <ul class="reminder-list">{#each rows as reminder (reminder.publicId)}{@render reminderRow(reminder)}{/each}</ul>
        {:else if rows}<p class="reminder-state">{tab === 'due' ? 'No reminders due.' : 'No reminders yet.'}</p>
        {:else}<p class="reminder-state" role="status">Loading reminders…</p>{/if}
        {#if tab === 'due' && upcoming?.partial}<p class="reminder-more">Showing part of the due list. View all reminders for more.</p>{/if}
      {/if}
    </Panel>
    {#if tab !== 'due' && page && (cursors.length > 1 || !page.isDone)}
      <div class="reminder-actions reminder-pager" role="group" aria-label="Reminder pages">
        <button class="reminder-ghost" disabled={!canSelect || !viewCurrent || cursors.length === 1} onclick={() => changePage(-1)}><Icon name="left" />Previous page</button>
        <button class="reminder-ghost" disabled={!canSelect || !viewCurrent || page.isDone} onclick={() => changePage(1)}>Next page<Icon name="right" /></button>
      </div>
    {/if}
  {/if}

  <DeliverySettings {client} {userId} {workspaceId} {workspacePublicId} disabled={disabled || dirty && !deliveryDirty}
    {onUnauthenticated} onDirtyChange={value => { deliveryDirty = value; }} />
</section>
