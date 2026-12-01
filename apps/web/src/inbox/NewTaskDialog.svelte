<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import { recoverDraft } from '../draft-recovery';
  import type { ConvexClient } from 'convex/browser';
  import { api, errorCode, taskPlanReviewLimitMessage, titleLimit, type TaskCommand } from '../contracts';
  import { addDays, localDate, queries, type ProjectSummary } from '../overview/queries';
  import { watchQuery } from '../watch-query';
  import Icon from '../ui/Icon.svelte';

  type Priority = 'none' | 'low' | 'normal' | 'high' | 'urgent';
  type Plan = 'inbox' | 'today' | 'tomorrow';
  // task.create also accepts planning fields; the shared contract only names the ones the Inbox list sends.
  type CreateCommand = Extract<TaskCommand, { kind: 'task.create' }> & { plannedDate?: string; priority?: Priority; projectId?: string };
  type Attempt = { operationId: string; command: CreateCommand; plan: Plan };
  type Draft = { title: string; plan: Plan; priority: Priority; projectId: string; attempt?: Attempt; unconfirmed: boolean };
  export type NewTaskState = 'clean' | 'draft' | 'uncertain';
  export type CreatedTask = { publicId: string; title: string; message: string };

  interface Props {
    client: ConvexClient;
    workspaceId: string;
    connected: boolean;
    open: boolean;
    onClose: () => void;
    onCreated: (task: CreatedTask) => void;
    /** Reports whether a typed draft or an unconfirmed create would be lost by leaving. */
    onStateChange: (state: NewTaskState) => void;
    onUnauthenticated: () => void;
    onWorkspaceUnavailable: () => void;
    /** Asks the parent to reopen the dialog for a draft recovered after the session was renewed. */
    onRecovered?: () => void;
  }

  let { client, workspaceId, connected, open, onClose, onCreated, onStateChange, onUnauthenticated, onWorkspaceUnavailable,
    onRecovered }: Props = $props();
  const id = $props.id();
  const priorityLabels: Record<Priority, string> = { none: 'No priority', low: 'Low', normal: 'Normal', high: 'High', urgent: 'Urgent' };
  const planToasts: Record<Plan, string> = { inbox: 'Task added to Inbox', today: 'Task planned for today', tomorrow: 'Task planned for tomorrow' };

  let dialog = $state<HTMLDialogElement>();
  let titleInput = $state<HTMLInputElement>();
  let title = $state('');
  let plan = $state<Plan>('inbox');
  let priority = $state<Priority>('none');
  let projectId = $state('');
  let timezone = $state<string>();
  let projects = $state.raw<ProjectSummary[]>([]);
  let attempt = $state.raw<Attempt>();
  let saving = $state(false);
  let unconfirmed = $state(false);
  let error = $state('');
  let destroyed = false;

  // Whether Today/Tomorrow can be offered. The date itself is read at submit time so a long-open app never plans yesterday.
  const today = $derived(timezone ? localDate(Date.now(), timezone) : undefined);
  const locked = $derived(saving || unconfirmed);
  const canSubmit = $derived(connected && !locked && Boolean(title.trim()) && (plan === 'inbox' || Boolean(today)));
  const draftState = $derived<NewTaskState>(locked ? 'uncertain' : open && title.trim() ? 'draft' : 'clean');

  $effect(() => onStateChange(draftState));

  // Keep a typed draft or an unconfirmed create (with its operation ID) across a session renewal, like other editors.
  const recovered = recoverDraft<Draft>('new-task', () => open && (title.trim() || attempt)
    ? { title, plan, priority, projectId, attempt, unconfirmed: unconfirmed || saving } : undefined);
  if (recovered) {
    title = recovered.title;
    plan = recovered.plan;
    priority = recovered.priority;
    projectId = recovered.projectId;
    attempt = recovered.attempt;
    unconfirmed = recovered.unconfirmed && Boolean(recovered.attempt);
    queueMicrotask(() => { if (!destroyed) onRecovered?.(); });
  }

  onDestroy(() => {
    destroyed = true;
    onStateChange('clean');
    if (open) onClose();
  });

  $effect(() => {
    const element = dialog;
    if (!element) return;
    if (open && !element.open) {
      element.showModal();
      void tick().then(() => titleInput?.focus());
    } else if (!open && element.open) {
      element.close();
    }
  });

  // Planning context is read only while the dialog is open. Without a timezone, Today and Tomorrow stay unavailable.
  $effect(() => {
    if (!open) return;
    const stopPreferences = watchQuery(client, queries.preferences, { workspaceId }, value => { timezone = value.timezone; }, failQuietly);
    const stopProjects = watchQuery(client, queries.projects, { workspaceId, paginationOpts: { cursor: null, numItems: 100 } },
      value => { projects = value.page; }, failQuietly);
    return () => { stopPreferences(); stopProjects(); };
  });

  function failQuietly(failure: Error) {
    // Planning context only adds options; access errors surface through the page's own reads.
    if (errorCode(failure) === 'UNAUTHENTICATED' && !destroyed) onUnauthenticated();
  }

  function reset() {
    title = '';
    plan = 'inbox';
    priority = 'none';
    projectId = '';
    attempt = undefined;
    unconfirmed = false;
    error = '';
  }

  /** Escape, Cancel and a backdrop click discard the typed draft, never an unconfirmed create. */
  function dismiss() {
    if (locked) return;
    reset();
    onClose();
  }

  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!canSubmit) return;
    const command: CreateCommand = {
      kind: 'task.create', publicId: crypto.randomUUID(), title: title.trim(), status: plan === 'inbox' ? 'inbox' : 'ready',
    };
    const current = timezone ? localDate(Date.now(), timezone) : undefined;
    if (plan !== 'inbox' && current) command.plannedDate = plan === 'today' ? current : addDays(current, 1);
    if (priority !== 'none') command.priority = priority;
    if (projectId) command.projectId = projectId;
    void send({ operationId: crypto.randomUUID(), command, plan: command.plannedDate ? plan : 'inbox' });
  }

  /** A retry repeats the exact operation, so the server applies it at most once. */
  async function send(next: Attempt) {
    if (saving || !connected) return;
    attempt = next;
    saving = true;
    unconfirmed = false;
    error = '';
    try {
      await client.mutation(api.applyTask, { workspaceId, operationId: next.operationId, command: next.command });
      if (destroyed || attempt !== next) return;
      const created = { publicId: next.command.publicId, title: next.command.title, message: planToasts[next.plan] };
      saving = false;
      reset();
      onClose();
      onCreated(created);
    } catch (failure) {
      if (destroyed || attempt !== next) return;
      const code = errorCode(failure);
      if (code === 'UNAUTHENTICATED') onUnauthenticated();
      else if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') onWorkspaceUnavailable();
      else if (code) {
        attempt = undefined;
        error = code === 'TASK_PLAN_REVIEW_LIMIT' ? taskPlanReviewLimitMessage : 'The workspace rejected this task. Your draft is still here.';
      } else unconfirmed = true;
    } finally {
      if (!destroyed && attempt === next) saving = false;
    }
  }

  function cancelled(event: Event) {
    event.preventDefault();
    dismiss();
  }

  function closed() {
    // Browsers may close a modal on a repeated Escape even when cancel is prevented; keep an unconfirmed create on screen.
    if (open && locked && dialog && !dialog.open) dialog.showModal();
    else if (open && !locked) dismiss();
  }

  function backdrop(event: MouseEvent) {
    if (event.target === dialog) dismiss();
  }

</script>

<!-- A click on the dialog itself lands on its backdrop; Escape is the keyboard equivalent. -->
<dialog class="k-dialog" bind:this={dialog} aria-labelledby={`${id}-title`} oncancel={cancelled} onclose={closed} onclick={backdrop}>
  {#if open}
    <form class="k-dialog-body" onsubmit={submit} novalidate>
      <h2 id={`${id}-title`}>New task</h2>
      <p class="k-dialog-hint">Only a title is needed. It lands in your Inbox unless you plan it.</p>

      <label for={`${id}-name`}>Task title</label>
      <input id={`${id}-name`} bind:this={titleInput} bind:value={title} maxlength={titleLimit} required autocomplete="off"
        enterkeyhint="done" placeholder="What needs to happen?" disabled={locked} />

      <div class="k-dialog-grid">
        <div class="k-field">
          <label for={`${id}-plan`}>Plan</label>
          <select id={`${id}-plan`} bind:value={plan} disabled={locked} aria-describedby={today ? undefined : `${id}-plan-hint`}>
            <option value="inbox">Inbox / unscheduled</option>
            <option value="today" disabled={!today}>Today</option>
            <option value="tomorrow" disabled={!today}>Tomorrow</option>
          </select>
          {#if !today}<small id={`${id}-plan-hint`} class="k-field-hint">Loading your timezone…</small>{/if}
        </div>
        <div class="k-field">
          <label for={`${id}-priority`}>Priority</label>
          <select id={`${id}-priority`} bind:value={priority} disabled={locked}>
            {#each Object.entries(priorityLabels) as [value, label] (value)}<option {value}>{label}</option>{/each}
          </select>
        </div>
        {#if projects.length}
          <div class="k-field k-field-wide">
            <label for={`${id}-project`}>Project</label>
            <select id={`${id}-project`} bind:value={projectId} disabled={locked}>
              <option value="">No project</option>
              {#each projects as project (project._id)}<option value={project._id}>{project.name}</option>{/each}
            </select>
          </div>
        {/if}
      </div>

      {#if !connected}
        <p class="k-dialog-note" role="status"><Icon name="alert" />Offline. Reconnect to create this task; your draft stays here.</p>
      {/if}
      {#if unconfirmed}
        <div class="k-dialog-note k-dialog-error" role="alert">
          <Icon name="alert" />
          <p>Could not confirm the new task. It may already have been created. Retrying sends the same request, so it is never created twice.</p>
        </div>
      {:else if error}
        <p class="k-dialog-note k-dialog-error" role="alert"><Icon name="alert" />{error}</p>
      {/if}

      <div class="k-dialog-foot">
        {#if unconfirmed && attempt}
          {@const retry = attempt}
          <button type="button" class="k-ghost" onclick={() => { unconfirmed = false; dismiss(); }}>Discard</button>
          <button type="button" class="k-primary" disabled={!connected} onclick={() => send(retry)}>Retry</button>
        {:else}
          <button type="button" class="k-ghost" disabled={saving} onclick={dismiss}>Cancel</button>
          <button type="submit" class="k-primary" disabled={!canSubmit}>
            {#if saving}Creating…{:else}<Icon name="plus" />Create task{/if}
          </button>
        {/if}
      </div>
    </form>
  {/if}
</dialog>

<style>
  .k-dialog {
    inline-size: min(460px, calc(100vw - 32px));
    max-block-size: calc(100dvh - 32px);
    padding: 0;
    border: 1px solid var(--planner-border);
    border-radius: 13px;
    background: var(--planner-surface);
    color: var(--planner-text);
    box-shadow: var(--planner-shadow);
    font-family: var(--planner-font);
  }
  .k-dialog::backdrop { background: var(--planner-scrim); }
  .k-dialog-body { display: grid; padding: 23px; }
  h2 { margin: 0; font-size: 19px; font-weight: 650; letter-spacing: -0.3px; }
  .k-dialog-hint { margin: 4px 0 16px; color: var(--planner-text-muted); font-size: 12px; }
  label { color: var(--planner-text-secondary); font-size: 12px; font-weight: 550; }
  input, select {
    display: block;
    inline-size: 100%;
    box-sizing: border-box;
    min-block-size: 40px;
    margin: 5px 0 15px;
    padding: 9px 10px;
    border: 1px solid var(--planner-border);
    border-radius: 7px;
    background: var(--planner-surface-sunken);
    color: var(--planner-text);
    font: inherit;
    font-size: 13.5px;
  }
  input:focus-visible, select:focus-visible { border-color: var(--planner-accent); }
  .k-dialog-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 12px; }
  .k-field { min-inline-size: 0; }
  .k-field-wide { grid-column: 1 / -1; }
  .k-field select { margin-block-end: 4px; }
  .k-field { margin-block-end: 11px; }
  .k-field-hint { display: block; color: var(--planner-text-muted); font-size: 11px; }
  .k-dialog-note { display: flex; align-items: flex-start; gap: 8px; margin: 0 0 12px; padding: 10px 12px; border: 1px solid var(--planner-border);
    border-radius: 8px; color: var(--planner-text-secondary); font-size: 12.5px; }
  .k-dialog-note p { margin: 0; }
  .k-dialog-note :global(.k-icon) { inline-size: 15px; block-size: 15px; margin-block-start: 1px; color: var(--planner-warning); }
  .k-dialog-error { border-color: color-mix(in srgb, var(--planner-error) 40%, var(--planner-border)); color: var(--planner-text); }
  .k-dialog-error :global(.k-icon) { color: var(--planner-error); }
  .k-dialog-foot { display: flex; justify-content: flex-end; gap: 8px; margin-block-start: 4px; }
  .k-dialog-foot button { min-block-size: 36px; padding: 8px 13px; font-size: 12.5px; }
  .k-ghost { border: 1px solid var(--planner-border); border-radius: 7px; background: transparent; color: var(--planner-text-secondary); }
  .k-dialog-foot :global(.k-icon) { inline-size: 15px; block-size: 15px; }
  @media (max-width: 50rem) {
    .k-dialog { inline-size: calc(100vw - 24px); }
    .k-dialog-body { padding: 19px 17px; }
    input, select { min-block-size: 44px; font-size: 16px; }
    .k-dialog-foot button { min-block-size: 44px; flex: 1; }
    .k-dialog-grid { grid-template-columns: minmax(0, 1fr); }
  }
  @media (prefers-reduced-motion: no-preference) {
    .k-dialog[open] { animation: k-dialog-in 140ms ease-out; }
    @keyframes k-dialog-in { from { opacity: 0; transform: translateY(6px); } }
  }
</style>
