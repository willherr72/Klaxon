<script lang="ts">
  import { recoverDraft } from '../draft-recovery';
  import { nativeSession } from '../native-development';
  import { onMount, tick, untrack } from 'svelte';
  import { conflictRevision, errorCode, taskPlanReviewLimitMessage, taskStatuses, titleLimit } from '../contracts';
  import {
    canEditRepeat, detailApi, detailPageSize, sourceLabel, type DetailCommand, type DetailOperation,
    type DetailProps, type Lifecycle, type Project, type Step, type TaskDetail,
  } from './detail-contract';
  import {
    awaitingDeadline, isTaskDirty, rebaseTaskDraft, reviewTaskChanges, savedTask, taskDraft, taskPatch, type TaskDraft,
  } from './draft';
  import { readPreference, writePreference } from '../board/board-contract';
  import { watchPages } from '../watch-pages';
  import Icon from '../ui/Icon.svelte';
  import ExternalLinks from './ExternalLinks.svelte';
  import TimelineEditor from './TimelineEditor.svelte';
  import { workspaceDates } from './workspace-dates.svelte';
  import TaskFields from './TaskFields.svelte';
  import { watchTags } from '../tags/tags.svelte';
  let { client, workspaceId, publicId, disabled, showWorkstreams, taskLink, onClose, onDirtyChange, onUnauthenticated,
    confirmedTask, confirmedAt, checking }: Omit<DetailProps, 'connectionCount'> & {
      confirmedTask: TaskDetail; confirmedAt: Date; checking: boolean;
    } = $props();
  const dates = workspaceDates(() => ({ client, workspaceId }));
  $effect(() => watchTags(client, workspaceId));

  /** `draft` is set on a save of the draft itself: the draft as it was sent, so a later Complete is never mistaken for it. */
  type Attempt = { operation: DetailOperation; success: string; draft?: string };
  type Conflict = { command: DetailCommand; revision?: number; missing: boolean };
  /** `paused` is a close asked for while an edit waits for the connection: it is unsaved, not refused. */
  type Confirmation = { kind: 'close'; paused?: boolean } | { kind: 'delete'; step: Step };
  const confirmationId = $props.id();
  const taskLinkLabel = nativeSession?.platform === 'android' ? 'Android task link'
    : nativeSession?.platform === 'linux' ? 'Linux task link' : 'Windows task link';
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
  /** Edits save by themselves this long after the last change, so several quick changes go out as one. */
  const autosaveDelay = 800;
  /** A complete, reopen, archive or restore to send once the draft is saved. False when it could not be sent. */
  let afterSave = $state.raw<() => boolean>();
  /** Close was asked for: the panel closes once the draft is saved and any queued action above has finished. */
  let closeQueued = $state(false);
  /** The draft that last failed to save. It is not sent again until it changes. */
  let rejectedDraft: string | undefined;
  /** The invalid-field message is on screen: set by a save that found the draft invalid, cleared when it is valid again. */
  let showInvalid = $state(false);
  /** `problem` is the workspace refusing the draft, so it goes away with the edits it refused. */
  let draftProblem = false;
  /** The step whose actions (move, edit, delete) are showing. */
  let stepMenu = $state<string>();
  /** A complete, reopen, archive or restore is on its way. */
  let lifecycleBusy = $state(false);
  // More options stays the way it was last left, for people who work with it open.
  const moreKey = 'klaxon.task.more';
  let moreOpen = $state(readPreference(moreKey, ['open', 'closed'] as const, 'closed') === 'open');
  let more = $state<HTMLDetailsElement>();
  $effect(() => writePreference(moreKey, moreOpen ? 'open' : 'closed'));

  /** The change the draft would save: empty when nothing differs, an Error when a field is invalid. */
  const pendingPatch = $derived.by(() => {
    if (!base || !draft) return {};
    try {
      return taskPatch(base, draft);
    } catch (error) {
      return error instanceof Error ? error : new Error('Check the task fields.');
    }
  });
  const taskInvalid = $derived(pendingPatch instanceof Error);
  const taskDirty = $derived(taskInvalid || Object.keys(pendingPatch).length > 0);
  const fieldProblem = $derived(showInvalid && pendingPatch instanceof Error ? pendingPatch.message : '');
  const stepDirty = $derived(Boolean(newStep.trim() || (stepEdit && stepTitle !== stepEdit.title)));
  const dirty = $derived(taskDirty || stepDirty || linksDirty || pending || Boolean(retry || conflict));
  const busy = $derived(pending || linksBusy);
  const lockWrites = $derived(disabled || busy || Boolean(retry || conflict || waitingRevision) || linksUnconfirmed || !serverTask);
  // Fields stay editable while a save is in flight; typing is never interrupted by saving.
  const lockFields = $derived(disabled || Boolean(retry || conflict) || linksUnconfirmed || !serverTask || base?.status === 'archived');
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
      untrack(() => syncTask(latest));
    } else if (!base || (!taskDirty && !pending && !retry && !taskConflict && !waitingRevision && latest !== base)) {
      untrack(() => syncTask(latest));
    }
  });

  // Preferences may arrive after the task. Reformat untouched deadlines without losing in-progress edits.
  $effect(() => {
    const zone = dates.timezone;
    const task = base, edit = draft;
    if (task && edit && edit.workspaceTimezone !== zone) {
      draft = untrack(() => rebaseTaskDraft(task, edit, task, zone));
    }
  });

  // Autosave: a pause after the last edit saves it. A draft the workspace rejected waits for another edit.
  // A link save in progress holds it back; it starts again when that ends.
  $effect(() => {
    if (!base || !draft || !taskDirty || lockFields || linksBusy || pending || waitingRevision !== undefined) return;
    if (JSON.stringify($state.snapshot(draft)) === rejectedDraft) return;
    const timer = setTimeout(() => autosave(), autosaveDelay);
    return () => clearTimeout(timer);
  });

  // Switching away from the app, or locking the phone, sends a waiting edit at once: the app may not come back.
  $effect(() => {
    const hidden = () => {
      if (document.visibilityState === 'hidden' && JSON.stringify($state.snapshot(draft)) !== rejectedDraft) autosave();
    };
    document.addEventListener('visibilitychange', hidden);
    return () => document.removeEventListener('visibilitychange', hidden);
  });

  // A message about the draft goes away once the draft is valid again, or has nothing left to save.
  $effect(() => {
    if (!taskInvalid) showInvalid = false;
    if (!taskDirty) untrack(() => {
      if (draftProblem) problem = '';
      draftProblem = false;
    });
  });

  // Each save or action that finishes moves the queue on.
  $effect(() => {
    if ((!afterSave && !closeQueued) || pending || linksBusy || waitingRevision !== undefined) return;
    untrack(runQueue);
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
    draft = task ? taskDraft(task, dates.timezone) : undefined;
  }

  /** Follow the server's task while keeping what was typed since the last save (and how it was typed). */
  function syncTask(task: TaskDetail | null) {
    if (task && base && draft && task.status !== 'archived') {
      draft = rebaseTaskDraft(base, draft, task);
      base = task;
    } else {
      adoptTask(task);
    }
  }

  function draftSnapshot() {
    return JSON.stringify($state.snapshot(draft));
  }

  /** Save the draft now. False when there is nothing to send, a field is invalid, or nothing can be sent yet. */
  function autosave() {
    if (!base || !draft || lockFields || linksBusy || pending || waitingRevision !== undefined) return false;
    const patch = pendingPatch;
    const snapshot = draftSnapshot();
    if (patch instanceof Error) {
      // A deadline type chosen a moment ago has no date yet. That is not a mistake to point out.
      showInvalid = !awaitingDeadline(base, draft);
      rejectedDraft = snapshot;
      return false;
    }
    if (Object.keys(patch).length === 0) return false;
    void apply({ operation: { workspaceId, operationId: crypto.randomUUID(),
      command: { kind: 'task.update', publicId, expectedRevision: base.revision, patch } }, success: 'Saved', draft: snapshot });
    return true;
  }

  function clearQueue() {
    afterSave = undefined;
    closeQueued = false;
  }

  /**
   * One step of the queue: save the draft, then send the queued action (complete, archive), then close if that was
   * asked for. Each waits for the one before it, and a failure clears the queue so the panel stays open on the reason.
   */
  function runQueue() {
    if ((!afterSave && !closeQueued) || pending || linksBusy || waitingRevision !== undefined) return;
    if (retry || conflict) {
      clearQueue();
    } else if (taskDirty) {
      if (!autosave()) clearQueue();
    } else if (afterSave) {
      const action = afterSave;
      afterSave = undefined;
      if (!action()) closeQueued = false;
    } else {
      closeQueued = false;
      onClose();
    }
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

  /** Complete, reopen, archive or restore, after saving any edit still in the draft. */
  function lifecycle(kind: Lifecycle | 'complete') {
    // One at a time: a second press while the first is saving or queued, or once Close was asked for, must not send it twice.
    if (!base || lockLifecycle || afterSave || closeQueued) return;
    afterSave = () => {
      if (!base || lockWrites || taskDirty) return false;
      const target = { publicId, expectedRevision: base.revision };
      lifecycleBusy = true;
      const sent = kind === 'complete'
        ? change({ ...target, kind: 'task.update', patch: { status: 'done' } }, 'Task completed.')
        : change({ ...target, kind }, { 'task.reopen': 'Task reopened.', 'task.archive': 'Task archived.', 'task.restore': 'Task restored.' }[kind]);
      void sent.finally(() => { lifecycleBusy = false; });
      return true;
    };
    runQueue();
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
    draftProblem = false;
    retry = undefined;
    try {
      const result = await client.mutation(detailApi.apply, attempt.operation);
      if (!active || inFlight !== attempt) return;
      if (command.kind.startsWith('task.')) {
        rejectedDraft = undefined;
        // What the draft held when it was sent is saved now. Only text typed since then, or a field the
        // server's copy has not changed, is carried onto that copy: a rename made elsewhere in the meantime wins.
        if (attempt.draft !== undefined && command.kind === 'task.update' && base) base = savedTask(base, command.patch, result.revision);
        // The SDK delivers live-query transitions before acknowledging the mutation.
        if (!serverTask || serverTask.revision >= result.revision) syncTask(serverTask);
        else waitingRevision = result.revision;
      } else {
        if (command.kind === 'step.create') newStep = '';
        if (command.kind === 'step.update' && command.patch.title !== undefined) clearStepEdit();
      }
      if (active) confirmedMessage = attempt.success;
    } catch (error) {
      if (!active || inFlight !== attempt) return;
      // Whatever was waiting on this (complete, close) does not go ahead after a failure.
      clearQueue();
      const code = errorCode(error);
      if (command.kind === 'step.move' && code === 'ORDER_CHANGED') {
        stepPages.restart();
        problem = 'Step order changed. Review the steps before moving again.';
      } else if (command.kind === 'step.move' && code === 'ORDER_RANGE_LIMIT') {
        problem = 'Too many steps need renumbering for this move. The order was preserved.';
      } else if (code === 'TASK_PLAN_REVIEW_LIMIT') {
        problem = taskPlanReviewLimitMessage;
        refuseDraft(attempt);
      } else if (code === 'REVISION_CONFLICT' || code === 'NOT_FOUND') {
        conflict = { command, revision: conflictRevision(error), missing: code === 'NOT_FOUND' };
      } else if (code) {
        problem = code === 'UNAUTHENTICATED' ? 'Sign in again to save your changes.' : 'The workspace rejected this change.';
        refuseDraft(attempt);
        reportAuth(error);
      } else {
        retry = attempt;
      }
    } finally {
      if (inFlight === attempt) inFlight = undefined;
    }
  }

  /** The workspace refused a save of the draft: hold that draft back until it changes. A refused Complete is not one. */
  function refuseDraft(attempt: Attempt) {
    if (attempt.draft === undefined) return;
    rejectedDraft = attempt.draft;
    draftProblem = true;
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
  const lockLifecycle = $derived(disabled || linksBusy || lifecycleBusy || Boolean(retry || conflict) || linksUnconfirmed || !serverTask
    || taskInvalid || stepDirty || linksDirty);
  const stepsDone = $derived(steps.filter(step => step.completed).length);

  async function openMore() {
    moreOpen = true;
    await tick();
    more?.scrollIntoView({ block: 'nearest' });
  }

  async function ask(action: Confirmation) {
    confirmation = action;
    await tick();
    if (active && confirmation === action && dialog && !dialog.open) {
      dialog.showModal();
      cancelConfirmation?.focus();
    }
  }

  /** Closing saves the draft first. Only work that cannot save by itself asks before it is dropped. */
  function requestClose() {
    if (linksBusy) return;
    const refused = taskDirty && draftSnapshot() === rejectedDraft;
    if (taskInvalid || stepDirty || linksDirty || retry || conflict || refused) {
      void ask({ kind: 'close' });
    } else if (taskDirty && lockFields && !pending && waitingRevision === undefined) {
      // Nothing can be sent now (offline, or the task is being checked), so closing would drop the edit unseen.
      void ask({ kind: 'close', paused: disabled });
    } else {
      closeQueued = true;
      runQueue();
    }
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
    <button type="button" class="task-detail-close" aria-label="Close task" title="Close task" onclick={requestClose} disabled={linksBusy}><Icon name="left" /></button>
    <h2>Task details</h2>
    <p class="task-detail-feedback" role="status">{pending || waitingRevision ? 'Saving…' : confirmedMessage}</p>
  </header>

  <!-- Shown only while the task may be out of date; otherwise it is for assistive technology and support. -->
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
  {#if fieldProblem || problem}<p class="task-detail-notice" role="alert">{fieldProblem || problem}</p>{/if}

  {#if base && draft}
    {@const current = base}
    {#snippet lead()}
      <!-- The round check beside the title completes or reopens; Ctrl+Enter reaches Complete from anywhere. -->
      {#if current.status === 'done'}
        <button type="button" class="task-detail-done task-detail-done-on" title="Reopen task" onclick={() => lifecycle('task.reopen')}
          disabled={lockLifecycle}><Icon name="check" /><span class="task-detail-sr">Reopen task</span></button>
      {:else if current.status !== 'archived'}
        <button type="button" class="task-detail-done" bind:this={completeButton} aria-keyshortcuts="Control+Enter Meta+Enter"
          title="Complete task (Ctrl+Enter or ⌘+Enter)" onclick={() => lifecycle('complete')} disabled={lockLifecycle}><span
          class="task-detail-sr">Complete task</span></button>
      {/if}
    {/snippet}
    {#snippet statusNote()}
      <!-- Under the title, as on a Board card: only a status worth noticing. -->
      {#if current.status === 'in_progress' || current.status === 'waiting' || current.status === 'done' || current.status === 'archived'}
        <p class="task-detail-status" data-status={current.status}>{current.status === 'waiting' && current.waitingPerson
          ? `Waiting on ${current.waitingPerson}` : taskStatuses[current.status]}</p>
      {/if}
    {/snippet}
    {#if current.status === 'archived'}
      <div class="task-detail-actions">
        <button type="button" class="task-detail-primary" onclick={() => lifecycle('task.restore')} disabled={lockLifecycle}><Icon
          name="undo" />Restore task</button>
      </div>
    {/if}

    {#if dates.failed}
      <p role="alert">Could not load the workspace time zone. <button type="button" onclick={dates.retry}>Retry</button></p>
    {/if}
    <TaskFields part="main" today={dates.today} task={base} bind:draft locked={lockFields} {lead} {statusNote} onFlush={() => { autosave(); }} onMore={openMore} />

    {#if showWorkstreams && draft.projectId}
      {#key draft.projectId}
        <TimelineEditor {client} {workspaceId} {publicId} bind:draft locked={lockFields} />
      {/key}
    {/if}

    <section class="task-detail-section task-detail-steps-section">
      <h3>Steps{#if steps.length} <span class="task-detail-count">{stepsDone} of {steps.length}{stepsCursor ? '+' : ''}</span>{/if}</h3>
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
              <!-- One quiet button per step; its move, edit and delete actions show only when asked for. -->
              <button type="button" class="task-detail-step-menu" aria-label={'More for ' + step.title} title="Step actions"
                aria-expanded={stepMenu === step.publicId}
                onclick={() => { stepMenu = stepMenu === step.publicId ? undefined : step.publicId; }}><Icon name="more" /></button>
              {#if stepMenu === step.publicId}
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
              {/if}
            </li>
          {/each}
        </ol>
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
          <label><Icon name="plus" /><span class="task-detail-sr">New step</span>
            <input bind:value={newStep} maxlength={titleLimit} required disabled={lockedStepActions} placeholder="Add step" /></label>
          {#if newStep}
            <div class="task-detail-actions">
              <button disabled={lockedStepActions || !newStep.trim()}>Add step</button>
              <button type="button" onclick={() => { newStep = ''; }}
                disabled={pending || Boolean(retry || conflict)}>Clear new step</button>
            </div>
          {/if}
        </form>
      {/if}
    </section>

    <details class="task-detail-more" bind:this={more} bind:open={moreOpen}>
      <summary><span>More options</span><span class="task-detail-more-hint">Status, project, repeat, links</span><Icon name="right" /></summary>
      <TaskFields part="more" task={base} {showWorkstreams} bind:draft {projects} {projectError} {projectsLoading} moreProjects={Boolean(projectsCursor)}
        {loadProjects} locked={lockFields} onFlush={() => { autosave(); }} />

    <ExternalLinks {client} {workspaceId} taskId={base._id} description={base.description}
      disabled={Boolean(disabled || pending || retry || conflict || !serverTask)}
      blockRefresh={taskDirty || stepDirty || Boolean(waitingRevision)}
      readOnly={base.status === 'archived'} {onUnauthenticated}
      onStateChange={(state) => {
        linksDirty = state.dirty;
        linksBusy = state.busy;
        linksUnconfirmed = state.unconfirmed;
      }} />

      {#if taskLink && serverTask}
        <details class="task-detail-link">
          <summary>{taskLinkLabel}</summary>
          <input aria-label={taskLinkLabel} value={taskLink} readonly onclick={event => event.currentTarget.select()} />
        </details>
      {/if}
      <p class="task-detail-source task-detail-provenance"><span>Source</span> <strong>{sourceLabel(base.source)}</strong></p>
      {#if base.status !== 'archived'}
        <div class="task-detail-actions">
          <button type="button" class="task-detail-ghost" onclick={() => lifecycle('task.archive')} disabled={lockLifecycle}>Archive task</button>
        </div>
      {/if}
    </details>
  {/if}

  <dialog bind:this={dialog} onclose={() => { confirmation = undefined; }} aria-labelledby={confirmationId}>
    {#if confirmation}
      <h3 id={confirmationId}>{confirmation.kind === 'delete' ? 'Delete step?' : 'Close task details?'}</h3>
      <p>{confirmation.kind === 'delete'
        ? `“${confirmation.step.title}” will be permanently deleted.`
        : retry || linksUnconfirmed
          ? 'A change may already have been saved. Closing discards your ability to retry it from this panel.'
          : confirmation.paused
            ? 'Your last edit is not saved yet because the planner is offline or busy. If you stay, it is saved as soon as the planner is back. Closing discards it.'
            : 'Closing discards the edits that could not be saved.'}</p>
      <div class="task-detail-actions">
        <button type="button" bind:this={cancelConfirmation} onclick={() => dialog?.close()}>Cancel</button>
        <button type="button" class="task-detail-destructive" onclick={confirmAction}>
          {confirmation.kind === 'delete' ? 'Delete permanently' : 'Discard and close'}
        </button>
      </div>
    {/if}
  </dialog>
</div>
