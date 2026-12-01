<script lang="ts">
  import { recoverDraft } from '../draft-recovery';
  import { nativeSession } from '../native-development';
  import { onMount, tick, untrack } from 'svelte';
  import { conflictRevision, errorCode, taskPlanReviewLimitMessage, taskStatuses, titleLimit } from '../contracts';
  import {
    canEditRepeat, detailApi, detailPageSize, sourceLabel, type DetailCommand, type DetailOperation,
    type DetailProps, type Lifecycle, type Project, type Step, type TaskDetail,
  } from './detail-contract';
  import { isTaskDirty, rebaseTaskDraft, reviewTaskChanges, taskDraft, taskPatch, type TaskDraft } from './draft';
  import { watchPages } from '../watch-pages';
  import Icon from '../ui/Icon.svelte';
  import ExternalLinks from './ExternalLinks.svelte';
  import TaskFields from './TaskFields.svelte';
  let { client, workspaceId, publicId, disabled, taskLink, onClose, onDirtyChange, onUnauthenticated,
    confirmedTask, confirmedAt, checking }: Omit<DetailProps, 'connectionCount'> & {
      confirmedTask: TaskDetail; confirmedAt: Date; checking: boolean;
    } = $props();

  type Attempt = { operation: DetailOperation; success: string };
  type Conflict = { command: DetailCommand; revision?: number; missing: boolean };
  type Confirmation = { kind: 'close' } | { kind: 'delete'; step: Step };
  const confirmationId = $props.id();
  const taskLinkLabel = nativeSession?.platform === 'android' ? 'Android task link' : 'Windows task link';
  let editor: HTMLDivElement;
  let completeButton = $state<HTMLButtonElement>();

  let serverTask = $derived<TaskDetail | null>(confirmedTask);
  let base = $state.raw<TaskDetail>();
  let draft = $state<TaskDraft>();
  let waitingRevision = $state<number>();
  let confirmedMessage = $state('');
  let problem = $state('');
  let retry = $state.raw<Attempt>();
  let inFlight = $state.raw<Attempt>();
  const pending = $derived(Boolean(inFlight));
  let conflict = $state.raw<Conflict>();
  let reviewing = $state(false);
  let reviewed = $state(false);
  let reviewError = $state('');
  let latestTask = $state.raw<TaskDetail | null>();
  let reviewedStep = $state.raw<Step>();
  let confirmation = $state.raw<Confirmation>();
  let dialog = $state<HTMLDialogElement>();
  let cancelConfirmation = $state<HTMLButtonElement>();

  let projects = $state.raw<Project[]>([]);
  let projectsCursor = $state<string | null>(null);
  let projectsLoading = $state(false);
  let projectError = $state('');
  let steps = $state.raw<Step[]>([]);
  let stepsCursor = $state<string | null>(null);
  let stepsLoading = $state(false);
  let stepError = $state('');
  let stepPages: ReturnType<typeof watchPages<Step>>;
  let newStep = $state('');
  let stepEdit = $state.raw<Step>();
  let stepTitle = $state('');
  let stepInput = $state<HTMLInputElement>();
  let linksDirty = $state(false);
  let linksBusy = $state(false);
  let linksUnconfirmed = $state(false);
  let active = false;

  const taskDirty = $derived(Boolean(base && draft && isTaskDirty(base, draft)));
  const stepDirty = $derived(Boolean(newStep.trim() || (stepEdit && stepTitle !== stepEdit.title)));
  const dirty = $derived(taskDirty || stepDirty || linksDirty || pending || Boolean(retry || conflict));
  const busy = $derived(pending || linksBusy);
  const lockWrites = $derived(disabled || busy || Boolean(retry || conflict || waitingRevision) || linksUnconfirmed || !serverTask);
  const lockSteps = $derived(lockWrites || base?.status === 'archived' || stepsLoading || Boolean(stepError));
  const taskConflict = $derived(conflict?.command.kind.startsWith('task.') === true);
  const taskComparison = $derived(base && draft && latestTask
    ? reviewTaskChanges(base, draft, latestTask, projectName) : []);

  const restored = recoverDraft('task-detail', () => dirty || busy ? {
    base, newStep, stepEdit, stepTitle, conflict, draft: $state.snapshot(draft), retry: retry ?? inFlight,
  } : undefined);
  if (restored) {
    base = restored.base;
    newStep = restored.newStep;
    stepEdit = restored.stepEdit;
    stepTitle = restored.stepTitle;
    conflict = restored.conflict;
    draft = restored.draft;
    retry = restored.retry;
  }

  $effect(() => {
    const report = onDirtyChange;
    const value = dirty || busy;
    untrack(() => report?.(value));
  });

  $effect(() => {
    const latest = serverTask;
    if (waitingRevision !== undefined && (!latest || latest.revision >= waitingRevision)) {
      waitingRevision = undefined;
      adoptTask(latest);
    } else if (!base || (!taskDirty && !pending && !retry && !taskConflict && !waitingRevision && latest !== base)) {
      untrack(() => adoptTask(latest));
    }
  });

  onMount(() => {
    active = true;
    const shortcutRegion = editor.closest<HTMLElement>('[data-planner-detail]') ?? editor;
    shortcutRegion.addEventListener('keydown', completeShortcut);
    stepPages = watchPages<Step>(detailPageSize, (paginationOpts, receive, fail) => client.onUpdate(detailApi.steps,
      { workspaceId, taskId: confirmedTask._id, paginationOpts }, receive, fail), (rows, cursor, loading) => {
      steps = rows;
      stepsCursor = cursor;
      stepsLoading = loading;
      stepError = '';
    }, failStepPages);
    void loadProjects();
    return () => {
      active = false;
      stepPages.stop();
      shortcutRegion.removeEventListener('keydown', completeShortcut);
      onDirtyChange?.(false);
    };
  });

  function projectName(id: string) {
    return projects.find(project => project._id === id)?.name ?? 'Project outside the loaded list';
  }

  function reportAuth(error: unknown) {
    if (errorCode(error) === 'UNAUTHENTICATED') onUnauthenticated?.();
  }

  function adoptTask(task: TaskDetail | null) {
    base = task ?? undefined;
    draft = task ? taskDraft(task) : undefined;
  }

  async function loadProjects() {
    if (projectsLoading) return;
    projectsLoading = true;
    projectError = '';
    try {
      const page = await client.query(detailApi.projects, {
        workspaceId, paginationOpts: { cursor: projectsCursor, numItems: detailPageSize },
      });
      if (!active) return;
      const unique = new Map([...projects, ...page.page].map(project => [project._id, project]));
      projects = [...unique.values()];
      projectsCursor = page.isDone ? null : page.continueCursor;
    } catch (error) {
      if (!active) return;
      projectError = 'Could not load projects.';
      reportAuth(error);
    } finally {
      if (active) projectsLoading = false;
    }
  }

  function failStepPages(error: unknown) {
    reviewedStep = undefined;
    stepError = 'Could not load steps.';
    const code = errorCode(error);
    if (code === 'UNAUTHENTICATED' || code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN' || code === 'NOT_FOUND') {
      // Session expiry captures the draft for the same authenticated owner before unmounting.
      reportAuth(error);
      clearStepEdit();
      newStep = '';
      if (confirmation?.kind === 'delete') {
        confirmation = undefined;
        dialog?.close();
      }
      if (conflict?.command.kind.startsWith('step.')) {
        conflict = undefined;
        reviewed = false;
      }
      if (retry?.operation.command.kind.startsWith('step.')) retry = undefined;
      if (inFlight?.operation.command.kind.startsWith('step.')) inFlight = undefined;
    }
  }

  function resetTask() {
    adoptTask(serverTask ?? null);
    problem = '';
  }

  function saveTask(event: SubmitEvent) {
    event.preventDefault();
    if (!base || !draft || lockWrites || base.status === 'archived') return;
    try {
      const patch = taskPatch(base, draft);
      if (Object.keys(patch).length === 0) return resetTask();
      change({ kind: 'task.update', publicId, expectedRevision: base.revision, patch }, 'Task saved.');
    } catch (error) {
      problem = error instanceof Error ? error.message : 'Check the task fields.';
    }
  }

  function lifecycle(kind: Lifecycle | 'complete') {
    if (!base || lockWrites || taskDirty || stepDirty || linksDirty) return;
    const target = { publicId, expectedRevision: base.revision };
    if (kind === 'complete') {
      change({ ...target, kind: 'task.update', patch: { status: 'done' } }, 'Task completed.');
    } else {
      change({ ...target, kind }, { 'task.reopen': 'Task reopened.', 'task.archive': 'Task archived.', 'task.restore': 'Task restored.' }[kind]);
    }
  }

  function completeShortcut(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.key !== 'Enter' || event.ctrlKey === event.metaKey
      || event.altKey || event.shiftKey || !(event.target instanceof HTMLElement)) return;
    if (event.target.isContentEditable || event.target.closest('input, textarea, select, a[href], dialog, [role="textbox"]')) return;
    event.preventDefault();
    if (!event.repeat && !confirmation) completeButton?.click();
  }

  function change(command: DetailCommand, success: string) {
    return apply({ operation: { workspaceId, operationId: crypto.randomUUID(), command }, success });
  }

  async function apply(attempt: Attempt) {
    if (!active || disabled || pending || linksBusy) return;
    const { command } = attempt.operation;
    if (command.kind.startsWith('step.') && (stepError || stepsLoading)) return;
    inFlight = attempt;
    confirmedMessage = '';
    problem = '';
    retry = undefined;
    try {
      const result = await client.mutation(detailApi.apply, attempt.operation);
      if (!active || inFlight !== attempt) return;
      if (command.kind.startsWith('task.')) {
        // The SDK delivers live-query transitions before acknowledging the mutation.
        if (!serverTask || serverTask.revision >= result.revision) adoptTask(serverTask);
        else waitingRevision = result.revision;
      } else {
        if (command.kind === 'step.create') newStep = '';
        if (command.kind === 'step.update' && command.patch.title !== undefined) clearStepEdit();
      }
      if (active) confirmedMessage = attempt.success;
    } catch (error) {
      if (!active || inFlight !== attempt) return;
      const code = errorCode(error);
      if (command.kind === 'step.move' && code === 'ORDER_CHANGED') {
        stepPages.restart();
        problem = 'Step order changed. Review the steps before moving again.';
      } else if (command.kind === 'step.move' && code === 'ORDER_RANGE_LIMIT') {
        problem = 'Too many steps need renumbering for this move. The order was preserved.';
      } else if (code === 'TASK_PLAN_REVIEW_LIMIT') {
        problem = taskPlanReviewLimitMessage;
      } else if (code === 'REVISION_CONFLICT' || code === 'NOT_FOUND') {
        conflict = { command, revision: conflictRevision(error), missing: code === 'NOT_FOUND' };
      } else if (code) {
        problem = code === 'UNAUTHENTICATED' ? 'Sign in again to save your changes.' : 'The workspace rejected this change.';
        reportAuth(error);
      } else {
        retry = attempt;
      }
    } finally {
      if (inFlight === attempt) inFlight = undefined;
    }
  }

  async function reviewLatest() {
    if (!conflict || reviewing || disabled) return;
    const current = conflict;
    reviewing = true;
    reviewError = '';
    try {
      if (taskConflict) {
        const fetched = await client.query(detailApi.task, { workspaceId, publicId });
        if (!active) return;
        const latest = fetched && serverTask && serverTask.revision > fetched.revision ? serverTask : fetched;
        if (latest && latest.revision < (current.revision ?? 0)) {
          reviewError = 'The latest revision is still syncing. Try again.';
          return;
        }
        serverTask = latest;
        latestTask = latest;
        reviewed = true;
      } else if (!stepError && !stepsLoading) {
        reviewedStep = steps.find(step => step.publicId === current.command.publicId && step.revision >= (current.revision ?? 0));
        reviewed = true;
      }
    } catch (error) {
      if (active) {
        reviewError = 'Could not load the latest task.';
        reportAuth(error);
      }
    } finally {
      if (active) reviewing = false;
    }
  }

  function finishReview(keepEdits: boolean) {
    if (taskConflict) {
      if (!reviewed || latestTask === undefined) {
        if (keepEdits) return;
        resetTask();
      } else if (keepEdits && base && draft && latestTask && latestTask.status !== 'archived') {
        draft = rebaseTaskDraft(base, draft, latestTask);
        base = latestTask;
      } else {
        adoptTask(latestTask);
      }
    } else if (stepEdit) {
      if (keepEdits && reviewedStep) stepEdit = reviewedStep;
      else clearStepEdit();
    }
    conflict = undefined;
    latestTask = undefined;
    reviewedStep = undefined;
    reviewed = false;
    reviewError = '';
  }

  async function editStep(step: Step) {
    stepEdit = step;
    stepTitle = step.title;
    await tick();
    stepInput?.focus();
  }

  function clearStepEdit() {
    stepEdit = undefined;
    stepTitle = '';
  }

  function saveStep(event: SubmitEvent) {
    event.preventDefault();
    if (lockSteps || !stepTitle.trim() || !stepEdit) return;
    const { publicId, revision, title } = stepEdit;
    if (title === stepTitle.trim()) return clearStepEdit();
    change({ kind: 'step.update', publicId, expectedRevision: revision, patch: { title: stepTitle.trim() } }, 'Step saved.');
  }

  function addStep(event: SubmitEvent) {
    event.preventDefault();
    if (!base || lockedStepActions || !newStep.trim()) return;
    change({ kind: 'step.create', taskId: base._id, publicId: crypto.randomUUID(), title: newStep.trim() }, 'Step added.');
  }

  async function moveStep(step: Step, neighbor: Step | undefined, direction: 'up' | 'down', button: HTMLButtonElement) {
    if (lockedStepActions || !base || !neighbor) return;
    const hadFocus = document.activeElement === button;
    await change({ kind: 'step.move', publicId: step.publicId, taskId: base._id, expectedRevision: step.revision,
      direction, neighborPublicId: neighbor.publicId, expectedNeighborRevision: neighbor.revision }, 'Step moved.');
    await tick();
    if (!hadFocus || !active || !button.isConnected || lockedStepActions || problem) return;
    if (document.activeElement !== document.body && document.activeElement !== button) return;
    // At either end the same direction is disabled. Keep focus on a usable action for this step.
    const next = button.disabled ? button.parentElement?.querySelector<HTMLButtonElement>('button:enabled') : button;
    next?.focus();
  }

  function updateStep(step: Step, patch: { completed: boolean }, message: string) {
    if (lockedStepActions) return;
    change({ kind: 'step.update', publicId: step.publicId, expectedRevision: step.revision, patch }, message);
  }

  const lockedStepActions = $derived(lockSteps || Boolean(stepEdit));

  async function ask(action: Confirmation) {
    confirmation = action;
    await tick();
    if (active && confirmation === action && dialog && !dialog.open) {
      dialog.showModal();
      cancelConfirmation?.focus();
    }
  }

  function requestClose() {
    if (busy) return;
    if (dirty) void ask({ kind: 'close' });
    else onClose();
  }

  function confirmAction() {
    const action = confirmation;
    dialog?.close();
    if (action?.kind === 'close') onClose();
    else if (action?.kind === 'delete' && !lockedStepActions) {
      change({ kind: 'step.delete', publicId: action.step.publicId, expectedRevision: action.step.revision }, 'Step deleted.');
    }
  }
</script>

<div class="task-detail-editor" bind:this={editor}>
  <header class="task-detail-heading">
    <h2>Task details</h2>
    <button type="button" class="task-detail-close" aria-label="Close task" title="Close task" onclick={requestClose} disabled={busy}><Icon name="close" /></button>
  </header>

  {#if taskLink && serverTask}
    <details>
      <summary>{taskLinkLabel}</summary>
      <input aria-label={taskLinkLabel} value={taskLink} readonly onclick={event => event.currentTarget.select()} />
    </details>
  {/if}

  <p class="task-detail-source task-detail-freshness" class:stale={checking} role="status">Task last confirmed
    <time datetime={confirmedAt.toISOString()}>{confirmedAt.toLocaleString()}</time>.
    {checking ? 'Waiting for task updates.' : ''}
  </p>

  {#if retry}
    <div class="task-detail-notice">
      <p role="alert">Could not confirm the change. It may already have been saved.</p>
      <button type="button" onclick={() => retry && apply(retry)}
        disabled={disabled || (retry.operation.command.kind.startsWith('step.') && (Boolean(stepError) || stepsLoading))}>Retry change</button>
    </div>
  {:else if conflict}
    <div class="task-detail-notice">
      <p role="alert">{conflict.missing ? 'This item could not be found.' : 'This item changed elsewhere.'}
        {taskDirty || stepDirty ? ' Your draft is still here.' : ''}</p>
      {#if reviewError}<p role="alert">{reviewError}</p>{/if}
      {#if reviewed && taskConflict}
        {#if latestTask}
          {@const lockedRepeat = draft && draft.repeat !== (base?.repeat ?? '') && !canEditRepeat(latestTask)}
          {@const keepableEdits = lockedRepeat && base && draft
            ? isTaskDirty(latestTask, rebaseTaskDraft(base, draft, latestTask)) : taskDirty}
          {#if lockedRepeat}<p>Repeat is now read-only for this occurrence.</p>{/if}
          {#if !taskComparison.some(comparison => comparison.field === 'Title')}
            <p>Latest task <strong>{latestTask.title}</strong> · {taskStatuses[latestTask.status]}</p>
          {/if}
          {#each taskComparison as comparison (comparison.field)}
            <dl class="task-detail-comparison">
              <dt>{comparison.field} in latest task</dt><dd>{comparison.latest || 'Empty'}</dd>
              <dt>Your {comparison.field.toLowerCase()}</dt><dd>{comparison.mine || 'Empty'}</dd>
            </dl>
          {/each}
          {#if latestTask.status !== 'archived' && keepableEdits}
            <button type="button" onclick={() => finishReview(true)} {disabled}>{lockedRepeat ? 'Keep other edits' : 'Keep my edits'}</button>
          {/if}
        {:else}
          <p>The latest task is unavailable.</p>
        {/if}
      {:else if reviewed && reviewedStep}
        <p>Latest step <strong>{reviewedStep.title}</strong> · {reviewedStep.completed ? 'Complete' : 'Open'}</p>
        {#if stepEdit && stepDirty}
          <button type="button" onclick={() => finishReview(true)} {disabled}>Keep my edits</button>
        {/if}
      {:else if reviewed && !taskConflict && !reviewedStep}
        <p>{stepsCursor ? 'Load more steps to find the current step.' : 'The latest step is unavailable.'}</p>
      {/if}
      {#if !reviewed || (!taskConflict && !reviewedStep)}
        <button type="button" onclick={reviewLatest} disabled={disabled || reviewing || (!taskConflict && (stepsLoading || Boolean(stepError)))}>Review latest</button>
      {/if}
      <button type="button" onclick={() => finishReview(false)} disabled={reviewing}>
        {taskConflict && taskDirty || !taskConflict && stepEdit ? 'Discard conflicting edits' : 'Close conflict review'}
      </button>
    </div>
  {/if}
  {#if problem}<p class="task-detail-notice" role="alert">{problem}</p>{/if}
  <p class="task-detail-feedback" role="status">{pending || waitingRevision ? 'Saving…' : confirmedMessage}</p>

  {#if base && draft}
    {@const locked = lockWrites || taskDirty || stepDirty || linksDirty}
    <p class="task-detail-source task-detail-provenance"><span>Source</span> <strong>{sourceLabel(base.source)}</strong></p>

    <TaskFields task={base} bind:draft {projects} {projectError} {projectsLoading} moreProjects={Boolean(projectsCursor)}
      {loadProjects} locked={lockWrites || base.status === 'archived'} discardDisabled={pending || Boolean(retry || conflict || waitingRevision)}
      dirty={taskDirty} onSave={saveTask} onReset={resetTask} />

    <section class="task-detail-section task-detail-steps-section">
      <h3>Steps</h3>
      {#if stepsLoading}<p role="status">Loading steps…</p>{/if}
      {#if stepError}
        <p role="alert">{stepError}</p>
        <button type="button" onclick={() => stepPages.restart()} disabled={disabled || stepsLoading}>Retry loading steps</button>
      {/if}
      {#if steps.length > 0}
        <ol class="task-detail-steps" aria-label="Task steps">
          {#each steps as step, index (step.publicId)}
            <li>
              <label class="task-detail-check">
                <input type="checkbox" checked={step.completed} disabled={lockedStepActions}
                  onchange={event => {
                    const completed = event.currentTarget.checked;
                    event.currentTarget.checked = step.completed;
                    updateStep(step, { completed }, completed ? 'Step completed.' : 'Step reopened.');
                  }} />
                <span>{step.title}</span>
              </label>
              <div class="task-detail-actions" role="group" aria-label={'Actions for ' + step.title}>
                <button type="button" class="task-detail-step-move" aria-label="Move up" title="Move up"
                  onclick={event => moveStep(step, steps[index - 1], 'up', event.currentTarget)}
                  disabled={lockedStepActions || index === 0}><Icon name="left" /></button>
                <button type="button" class="task-detail-step-move task-detail-step-down" aria-label="Move down" title="Move down"
                  onclick={event => moveStep(step, steps[index + 1], 'down', event.currentTarget)}
                  disabled={lockedStepActions || index + 1 === steps.length}><Icon name="left" /></button>
                <button type="button" aria-label="Edit step" onclick={() => editStep(step)} disabled={lockedStepActions}>Edit</button>
                <button type="button" aria-label="Delete step" onclick={() => ask({ kind: 'delete', step })} disabled={lockedStepActions}>Delete</button>
              </div>
            </li>
          {/each}
        </ol>
      {:else if !stepsLoading && !stepError}
        <p>No steps yet.</p>
      {/if}
      {#if stepsCursor}
        <button type="button" onclick={() => stepPages.loadMore()} disabled={disabled || pending || stepsLoading}>Load more steps</button>
      {/if}
      {#if stepEdit}
        <form class="task-detail-edit-step" onsubmit={saveStep}>
          <label>Step title <input bind:this={stepInput} bind:value={stepTitle} maxlength={titleLimit} required disabled={lockSteps} /></label>
          <div class="task-detail-actions">
            <button class="task-detail-primary" disabled={lockSteps || !stepTitle.trim() || stepTitle.trim() === stepEdit.title}>Save step</button>
            <button type="button" onclick={clearStepEdit} disabled={pending || Boolean(retry || conflict)}>Cancel edit</button>
          </div>
        </form>
      {/if}
      {#if base.status !== 'archived' || newStep}
        <form class="task-detail-add-step" onsubmit={addStep}>
          <label>New step <input bind:value={newStep} maxlength={titleLimit} required disabled={lockedStepActions} /></label>
          <div class="task-detail-actions">
            <button disabled={lockedStepActions || !newStep.trim()}>Add step</button>
            {#if newStep}
              <button type="button" onclick={() => { newStep = ''; }}
                disabled={pending || Boolean(retry || conflict)}>Clear new step</button>
            {/if}
          </div>
        </form>
      {/if}
    </section>

    <ExternalLinks {client} {workspaceId} taskId={base._id}
      disabled={Boolean(disabled || pending || retry || conflict || !serverTask)}
      blockRefresh={taskDirty || stepDirty || Boolean(waitingRevision)}
      readOnly={base.status === 'archived'} {onUnauthenticated}
      onStateChange={(state) => {
        linksDirty = state.dirty;
        linksBusy = state.busy;
        linksUnconfirmed = state.unconfirmed;
      }} />

    <!-- The lifecycle action closes the panel, as in the reference design; Ctrl+Enter reaches Complete from anywhere. -->
    <div class="task-detail-actions task-detail-lifecycle">
      {#if base.status === 'archived'}
        <button type="button" class="task-detail-primary" onclick={() => lifecycle('task.restore')} disabled={locked}><Icon
          name="undo" />Restore task</button>
      {:else}
        {#if base.status === 'done'}
          <button type="button" class="task-detail-primary" onclick={() => lifecycle('task.reopen')} disabled={locked}><Icon
            name="undo" />Reopen task</button>
        {:else}
          <button type="button" class="task-detail-primary" bind:this={completeButton} aria-keyshortcuts="Control+Enter Meta+Enter"
            title="Complete task (Ctrl+Enter or ⌘+Enter)" onclick={() => lifecycle('complete')} disabled={locked}><Icon
            name="check" />Complete task</button>
        {/if}
        <button type="button" class="task-detail-ghost" onclick={() => lifecycle('task.archive')} disabled={locked}>Archive task</button>
      {/if}
    </div>
  {/if}

  <dialog bind:this={dialog} onclose={() => { confirmation = undefined; }} aria-labelledby={confirmationId}>
    {#if confirmation}
      <h3 id={confirmationId}>{confirmation.kind === 'delete' ? 'Delete step?' : 'Close task details?'}</h3>
      <p>{confirmation.kind === 'delete'
        ? `“${confirmation.step.title}” will be permanently deleted.`
        : retry || linksUnconfirmed
          ? 'A change may already have been saved. Closing discards your ability to retry it from this panel.'
          : 'Closing discards your unsaved edits.'}</p>
      <div class="task-detail-actions">
        <button type="button" bind:this={cancelConfirmation} onclick={() => dialog?.close()}>Cancel</button>
        <button type="button" class="task-detail-destructive" onclick={confirmAction}>
          {confirmation.kind === 'delete' ? 'Delete permanently' : 'Discard and close'}
        </button>
      </div>
    {/if}
  </dialog>
</div>
