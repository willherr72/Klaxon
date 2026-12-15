<script lang="ts">
  import { onMount } from 'svelte';
  import type { ConvexClient } from 'convex/browser';
  import type { FunctionArgs } from 'convex/server';
  import { undoChange } from '../activity/task-undo.svelte';
  import { conflictRevision, editableStatuses, errorCode, taskPlanReviewLimitMessage, taskStatuses } from '../contracts';
  import { addDays } from '../overview/queries';
  import WorkstreamSelect from '../projects/WorkstreamSelect.svelte';
  import { assignWorkstream, workstreamOf } from '../projects/workstreams';
  import { detailApi, type DetailPatch, type TaskDetail } from '../task-detail/detail-contract';
  import { deadlineInput, deadlineLabel, deviceEquivalent } from '../task-detail/deadline';
  import { workspaceDates } from '../task-detail/workspace-dates.svelte';
  import { taskDraft, taskPatch } from '../task-detail/draft';
  import { backLayer } from '../ui/back-layer.svelte';
  import { sheetDrag } from '../ui/gestures';
  import Icon from '../ui/Icon.svelte';
  import { watchQuery } from '../watch-query';
  import DueCalendar from './DueCalendar.svelte';
  import type { QuickTarget } from './trigger';

  let { client, workspaceId, connectionCount, target, alreadyOpen, showWorkstreams, onClose, onWorkspaceUnavailable, onUnauthenticated }: {
    client: ConvexClient; workspaceId: string; connectionCount?: number; target: QuickTarget; alreadyOpen: boolean; showWorkstreams: boolean;
    onClose: () => void; onWorkspaceUnavailable: () => void; onUnauthenticated: () => void;
  } = $props();

  const icons = { inbox: 'inbox', ready: 'circle', in_progress: 'progress', waiting: 'hourglass', done: 'checkcircle' } as const;
  const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const label = (date: string) => shortDate.format(Date.parse(date + 'T12:00:00Z'));
  const dates = workspaceDates(() => ({ client, workspaceId }));
  const today = $derived(dates.today);
  const monday = $derived(today && addDays(today, 7 - (new Date(today + 'T12:00:00Z').getUTCDay() + 6) % 7));
  const presets = $derived(today ? [['Today', today], ['Tomorrow', addDays(today, 1)], ['Next Mon', monday]] : []);
  let dialog: HTMLDialogElement;
  // Releasing the finger that opened the sheet can generate a click on the backdrop or a control under it.
  let pressedInside = false;
  function clicked(event: MouseEvent) {
    if (event.detail && !pressedInside) {
      event.preventDefault();
      event.stopPropagation();
    } else if (event.target === dialog) onClose();
    pressedInside = false;
  }
  let phone = $state(false);
  let task = $state.raw<TaskDetail | null>();
  let observed = $state<number>();
  let requiredRevision = $state(0);
  let busy = $state(false);
  let failed = $state(false);
  let reload = $state(0);
  let error = $state('');
  let message = $state('');
  let calendar = $state.raw<{ task: TaskDetail; timezone: string }>();
  let undo = $state.raw<FunctionArgs<typeof undoChange>>();
  let alive = true;
  const workstream = $derived(task && workstreamOf(task, task.projectWorkstreams));
  const due = $derived(task?.deadline);
  const timezone = $derived((due?.kind === 'instant' && due.timezone) || dates.timezone);
  const wall = $derived(due?.kind === 'instant' && timezone ? deadlineInput(due.at, timezone) : '');
  const date = $derived(due?.kind === 'date' ? due.date : wall.split('T')[0]);
  const time = $derived(wall.split('T')[1] ?? '');
  const equivalent = $derived(due?.kind === 'instant' && timezone ? deviceEquivalent(due.at, timezone) : '');
  const ready = $derived(!busy && !failed && connectionCount !== undefined && observed === connectionCount &&
    task && task.revision >= requiredRevision && task.status !== 'archived');

  function position() {
    if (phone) { dialog.style.removeProperty('left'); dialog.style.removeProperty('top'); return; }
    const box = target.box;
    const width = dialog.offsetWidth;
    const room = window.innerWidth - width - 10;
    // Prefer the side of a narrow card. For a full-width row, open at the pointer.
    const left = box.right + 12 <= room ? box.right + 12 : box.left >= width + 22 ? box.left - width - 12 : target.x;
    dialog.style.left = Math.max(10, Math.min(left, room)) + 'px';
    dialog.style.top = Math.max(10, Math.min(target.y - 16, window.innerHeight - dialog.offsetHeight - 10)) + 'px';
  }

  onMount(() => {
    const media = matchMedia('(max-width: 50rem)');
    const resize = () => { phone = media.matches; position(); };
    const row = target.row;
    row.dataset.quickOpen = '';
    dialog.showModal();
    resize();
    const observer = new ResizeObserver(position);
    observer.observe(dialog);
    window.addEventListener('resize', resize);
    return () => {
      alive = false;
      delete row.dataset.quickOpen;
      observer.disconnect();
      window.removeEventListener('resize', resize);
      dialog.close();
    };
  });

  function back() {
    if (calendar) { calendar = undefined; error = ''; }
    else onClose();
  }
  backLayer(() => phone, () => onClose());
  backLayer(() => phone && !!calendar, back);

  function refused(reason: unknown) {
    const code = errorCode(reason);
    if (code === 'UNAUTHENTICATED') onUnauthenticated();
    else if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') onWorkspaceUnavailable();
    else return false;
    return true;
  }

  // Lists have different projections. Read the actual deadline and revision only while this task is open.
  $effect(() => {
    void reload;
    failed = false;
    let watching = true;
    const stop = watchQuery(client, detailApi.task, { workspaceId, publicId: target.publicId,
      ...(showWorkstreams && { includeProjectWorkstreams: true }) }, value => {
      if (!watching) return;
      task = value;
      observed = client.connectionState().connectionCount;
      failed = false;
    }, reason => {
      if (!watching || refused(reason)) return;
      failed = true;
      task = undefined;
    // An open detail panel already holds this live subscription. Convex will only send another result on change.
    }, { showCached: alreadyOpen });
    return () => { watching = false; stop(); };
  });

  async function change(patch: DetailPatch) {
    const current = task;
    if (!current || !ready) return;
    calendar = undefined;
    if (!Object.keys(patch).length || (patch.status && patch.status === current.status)) return;
    busy = true;
    error = message = '';
    undo = undefined;
    try {
      const result = await client.mutation(detailApi.apply, { workspaceId, operationId: crypto.randomUUID(),
        command: { kind: 'task.update', publicId: current.publicId, expectedRevision: current.revision, patch } });
      if (!alive) return;
      requiredRevision = result.revision;
      if (patch.status === 'done' && current.repeat && !current.repeatSuccessorPublicId) {
        message = 'Done · Next occurrence added';
      } else {
        message = patch.status ? 'Moved to ' + taskStatuses[patch.status]
          : 'workstream' in patch ? (patch.workstream ? 'Workstream saved' : 'Workstream cleared')
          : patch.deadline ? 'Due date saved' : 'Due date cleared';
        undo = { workspaceId, eventId: result.activityEventId, expectedRevision: result.revision, operationId: crypto.randomUUID() };
      }
    } catch (reason) {
      if (!alive || refused(reason)) return;
      error = conflictRevision(reason) !== undefined ? 'This task changed on another device. Review it and try again.'
        : errorCode(reason) === 'TASK_PLAN_REVIEW_LIMIT' ? taskPlanReviewLimitMessage
        : 'Could not confirm the change. Check the task before trying again.';
    } finally { busy = false; }
  }

  async function revert() {
    if (!ready || !undo) return;
    busy = true;
    error = '';
    try {
      const result = await client.mutation(undoChange, undo);
      if (!alive) return;
      requiredRevision = result.revision;
      message = 'Change undone';
      undo = undefined;
    } catch (reason) {
      if (!alive || refused(reason)) return;
      if (errorCode(reason)) { undo = undefined; message = ''; error = 'This change can no longer be undone.'; }
      else error = 'Could not confirm Undo. Try again.';
    } finally { busy = false; }
  }

  function setDue(day: string, at: string) {
    if (!task || !ready) return;
    if (calendar && calendar.task.revision !== task.revision) {
      calendar = undefined;
      error = 'This task changed while you were choosing a date. Review it and try again.';
      return;
    }
    if (calendar && calendar.timezone !== timezone) {
      calendar = undefined;
      error = 'The time zone changed. Review the date and try again.';
      return;
    }
    const draft = taskDraft(task, dates.timezone);
    try {
      void change(taskPatch(task, { ...draft, deadlineType: at ? 'instant' : 'date',
        deadlineDate: day, deadlineTime: day + 'T' + at }));
    } catch (reason) {
      error = reason instanceof Error ? reason.message : 'Choose a valid date and time.';
    }
  }
</script>

<dialog bind:this={dialog} aria-label="Quick edit" aria-describedby="quick-title"
  oncancel={event => { event.preventDefault(); back(); }}
  onpointerdown={() => { pressedInside = true; }} onclickcapture={clicked}
  use:sheetDrag={{ enabled: phone, handle: 'header', onClose }}>
  <div class="body">
    <header>
      <div class="line">
        <Icon name="bolt" size={15} />Quick edit
        <button class="close" aria-label="Close quick edit" onclick={onClose}><Icon name="close" /></button>
      </div>
      <h2 id="quick-title">{task?.title ?? 'Task'}</h2>
    </header>
    {#if failed}
      <p role="alert">Could not load this task. <button onclick={() => reload++}>Retry</button></p>
    {:else if task === null || task?.status === 'archived'}
      <p role="status">{task ? 'This task is archived.' : 'This task is no longer available.'}</p>
    {:else if !task}
      <p role="status">{connectionCount === undefined ? 'Reconnect to edit this task.' : 'Loading task…'}</p>
    {:else}
      {#if dates.failed}
        <p role="alert">Could not load the workspace time zone. <button onclick={dates.retry}>Retry</button></p>
      {/if}
      {#if calendar}
        <DueCalendar initial={date || today} initialTime={time} {today} timezone={calendar.timezone} saved={calendar.task.deadline}
          disabled={!ready || !today} onBack={back} onSet={setDue} />
      {:else}
        <section aria-label="Due date">
          <div class="line label"><Icon name="flag" size={14} />Due date
            <strong>{due?.kind === 'instant' ? (timezone ? deadlineLabel(due.at, timezone) : 'Time zone unavailable')
              : date ? label(date) : 'No date'}</strong>
          </div>
          {#if equivalent}<div class="equivalent">On this device {equivalent}</div>{/if}
          <div class="days">
            {#each presets as [name, day] (name)}
              <button disabled={!ready} aria-pressed={day === date} onclick={() => setDue(day, time)}>{name}<small>{label(day)}</small></button>
            {/each}
          </div>
          <div class="line dates">
            <button disabled={!ready || !today} onclick={() => { if (task) calendar = { task, timezone }; error = ''; }}>
              <Icon name="calendar" size={15} />Pick date &amp; time <Icon name="right" size={13} />
            </button>
            {#if due}<button disabled={!ready} onclick={() => change({ deadline: null })}>Clear date</button>{/if}
          </div>
        </section>
        {#if showWorkstreams && task.projectId && (task.projectWorkstreams?.length || workstream)}
          <label class="workstream">
            Workstream
            <WorkstreamSelect choices={task.projectWorkstreams ?? []} value={workstream ?? ''}
              disabled={!ready || task.projectArchived} onChange={name => task && change(assignWorkstream(task, name))} />
          </label>
        {/if}
        <section class="statuses" aria-label="Move to">
          <div class="label">Move to</div>
          {#each editableStatuses as status (status)}
            <button data-status={status} aria-pressed={status === task.status} disabled={!ready} onclick={() => change({ status })}>
              <span><Icon name={icons[status]} size={17} /></span>{taskStatuses[status]}
              {#if task.status === status}<Icon name="check" size={16} />{/if}
            </button>
          {/each}
        </section>
      {/if}
      {#if error}<p role="alert">{error}</p>{/if}
      {#if connectionCount === undefined}
        <p role="status">Reconnect to edit this task.</p>
      {:else if !calendar && (message || busy)}
        <footer><span role="status">{busy ? 'Saving…' : message}</span>
          {#if undo}<button disabled={!ready} onclick={revert}><Icon name="undo" size={14} />Undo</button>{/if}
        </footer>
      {/if}
    {/if}
  </div>
</dialog>

<style>
  :global(.planner-shell [data-quick-open]) { box-shadow: 0 0 0 1.5px var(--planner-accent); background: var(--planner-surface-active); }
  dialog {
    position: fixed; box-sizing: border-box; inset: auto; margin: 0; padding: 0; width: min(314px, calc(100vw - 20px)); max-width: none;
    max-height: calc(100dvh - 20px); overscroll-behavior: contain; border: 1px solid var(--planner-border);
    border-radius: 13px; color: var(--planner-text); background: var(--planner-surface-raised);
    box-shadow: var(--planner-shadow), 0 3px 10px rgb(0 0 0 / 12%); font-size: 13px; line-height: 1.4;
  }
  dialog::backdrop { background: transparent; }
  header { padding: 10px 14px 13px; border-bottom: 1px solid var(--planner-border); }
  .line, .body button, footer { display: flex; align-items: center; gap: 6px; }
  header .line { color: var(--planner-accent); font-size: 12px; font-weight: 580; }
  .body h2 { font-weight: 620; font-size: 15px; line-height: 20px; margin: 3px 0 0; letter-spacing: -0.2px; overflow-wrap: anywhere; }
  .body button { min-height: 30px; padding: 0 6px; font-size: 12px; border: none; background: transparent; font-weight: 500; }
  .body button:hover:not(:disabled) { background: var(--planner-hover); }
  header .close { margin-left: auto; }
  section { padding: 13px 14px; }
  .label { margin-bottom: 10px; font-size: 12px; color: var(--planner-text-secondary); font-weight: 590; }
  .label strong { margin-left: auto; color: var(--planner-accent); font-weight: 520; }
  .equivalent { text-align: right; color: var(--planner-text-secondary); font-size: 12px; margin: -6px 0 10px; }
  .days { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
  .days button { display: block; border: 1px solid color-mix(in srgb, var(--planner-border) 78%, var(--planner-text-muted));
    padding: 7px 1px; border-radius: 7px; color: var(--planner-text); line-height: 18px; font-weight: 550; font-size: 12.5px; }
  .days small { display: block; font-weight: 440; font-size: 11px; color: var(--planner-text-muted); }
  .days button[aria-pressed='true'] { border-color: var(--planner-accent); }
  .days button[aria-pressed='true'] small { color: inherit; }
  .body button[aria-pressed='true'] { color: var(--planner-accent); background: var(--planner-surface-active); font-weight: 560; }
  .dates { margin: 7px -5px -4px; justify-content: space-between; gap: 0; }
  .workstream { display: flex; align-items: center; gap: 12px; padding: 10px 14px; color: var(--planner-text-secondary);
    border-top: 1px solid var(--planner-border); font-size: 12px; font-weight: 590; }
  .workstream :global(select) { flex: 1; min-height: 34px; padding-inline: 8px; border-radius: 6px;
    background: var(--planner-surface-raised); color: var(--planner-text); border: 1px solid var(--planner-control-border); }
  .statuses, footer { border-top: 1px solid var(--planner-border); padding: 12px 9px 9px; }
  .statuses .label { margin: 0 6px 6px; }
  .statuses button { width: 100%; padding: 0 10px; min-height: 34px; gap: 10px; font-size: 13px; font-weight: 460; color: var(--planner-text); }
  .statuses span { display: inline-flex; color: var(--planner-text-secondary); }
  .statuses button :global(.k-icon[data-icon='check']) { margin-left: auto; }
  [data-status='in_progress'] span { color: var(--planner-progress); }
  [data-status='waiting'] span { color: var(--planner-waiting); }
  [data-status='done'] span { color: var(--planner-success); }
  .statuses [aria-pressed='true'] span { color: inherit; }
  p, footer { margin: 0; padding: 10px 14px; font-size: 12px; color: var(--planner-text-secondary); }
  p[role='alert'] { color: var(--planner-error); }
  footer { min-height: 48px; justify-content: space-between; }
  footer button { color: var(--planner-accent); font-weight: 600; }
  @media (max-width: 50rem) {
    dialog { inset: auto 0 0; width: 100%; padding-bottom: env(safe-area-inset-bottom, 0px); border-radius: 16px 16px 0 0; }
    dialog::backdrop { background: var(--planner-scrim); }
    header { touch-action: none; padding-top: 8px; }
    header::before { content: ''; display: block; width: 35px; height: 4px; border-radius: 4px; margin: 0 auto; background: var(--planner-control-border); }
    .body button { min-height: 44px; }
    .workstream :global(select) { min-height: 44px; }
    .statuses button { font-size: 14px; }
  }
</style>
