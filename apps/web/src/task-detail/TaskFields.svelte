<script lang="ts">
  import { editableStatuses, taskStatuses, titleLimit } from '../contracts';
  import { taskHref } from '../planner-route';
  import { canEditRepeat, priorities, repeatOptions, type Project, type TaskDetail } from './detail-contract';
  import { estimateLimit, rankLimit, type TaskDraft } from './draft';

  let {
    task, draft = $bindable(), projects, projectError, projectsLoading, moreProjects, loadProjects,
    locked, discardDisabled, dirty, onSave, onReset,
  }: {
    task: TaskDetail;
    draft: TaskDraft;
    projects: Project[];
    projectError: string;
    projectsLoading: boolean;
    moreProjects: boolean;
    loadProjects: () => void;
    locked: boolean;
    discardDisabled: boolean;
    dirty: boolean;
    onSave: (event: SubmitEvent) => void;
    onReset: () => void;
  } = $props();
  const fieldId = $props.id();
  const repeatEditable = $derived(canEditRepeat(task));
  const projectMissing = $derived(Boolean(draft.projectId && !projects.some(project => project._id === draft.projectId)));
  const usesExtendedYear = $derived(/^[-+]|^0000-/.test(draft.deadlineTime));
  // The saved project names the task, as the eyebrow does in the reference design.
  const eyebrow = $derived(task.projectId === undefined ? 'No project'
    : projects.find(project => project._id === task.projectId)?.name ?? '');
</script>

<form class="task-detail-form" onsubmit={onSave}>
  <fieldset disabled={locked} aria-label="Task fields">
    <p class="task-detail-eyebrow">{eyebrow}</p>
    <!-- Title and notes read as the task itself; their names stay available to assistive technology. -->
    <label class="task-detail-title"><span class="task-detail-sr">Title</span>
      <!-- A one-line field that wraps long titles; Enter still saves and line breaks never enter a title. -->
      <textarea rows="1" value={draft.title} maxlength={titleLimit} required
        oninput={event => { draft.title = event.currentTarget.value.replace(/[\r\n]+/g, ' '); event.currentTarget.value = draft.title; }}
        onkeydown={event => {
          if (event.key === 'Enter' && !event.isComposing) {
            event.preventDefault();
            // Match implicit submission: Enter saves only when Save task itself is available.
            const form = event.currentTarget.form;
            const save = form?.querySelector<HTMLButtonElement>('button.task-detail-primary');
            if (form && save && !save.disabled) form.requestSubmit(save);
          }
        }}></textarea></label>
    <label class="task-detail-notes"><span class="task-detail-sr">Description / notes</span>
      <textarea bind:value={draft.description} maxlength="32768" rows="3" placeholder="Notes"></textarea></label>

    <!-- Property rows: the label sits left of its control on desktop and above it on phones. -->
    <div class="task-detail-rows task-detail-properties">
      <label class="task-detail-row"><span class="task-detail-label">Status</span>
        <select bind:value={draft.status}>
          {#if task.status === 'archived'}
            <option value={task.status}>{taskStatuses[task.status]}</option>
          {:else}
            {#each editableStatuses as status (status)}
              <option value={status}>{taskStatuses[status]}</option>
            {/each}
          {/if}
        </select>
      </label>
      <label class="task-detail-row"><span class="task-detail-label">Priority</span>
        <select bind:value={draft.priority}>
          {#each Object.entries(priorities) as [priority, label] (priority)}
            <option value={priority}>{label}</option>
          {/each}
        </select>
      </label>
      <div class="task-detail-row">
        <label class="task-detail-label" for={fieldId}>Project</label>
        <select id={fieldId} bind:value={draft.projectId} disabled={Boolean(projectError) || projectsLoading}>
          <option value="">No project</option>
          {#if projectMissing}<option value={draft.projectId}>Current project</option>{/if}
          {#each projects as project (project._id)}
            {#if project.archivedAt === undefined || project._id === draft.projectId || project._id === task.projectId}
              <option value={project._id} disabled={project.archivedAt !== undefined && project._id !== task.projectId}>
                {project.name}{project.archivedAt !== undefined ? ' (archived)' : ''}
              </option>
            {/if}
          {/each}
        </select>
        {#if projectsLoading}<p class="task-detail-hint" role="status">Loading projects…</p>{/if}
        {#if projectError}<p class="task-detail-hint task-detail-error" role="alert">{projectError}</p>{/if}
        {#if projectError || moreProjects}
          <button type="button" class="task-detail-ghost task-detail-hint" onclick={loadProjects} disabled={projectsLoading}>
            {projectError ? 'Retry loading projects' : 'Load more projects'}
          </button>
        {/if}
        {#if task.laneId && draft.projectId !== (task.projectId ?? '')}
          <p class="task-detail-hint">Changing the project clears this task’s current lane.</p>
        {/if}
      </div>
      <label class="task-detail-row"><span class="task-detail-label">Planned date</span>
        <input type="date" bind:value={draft.plannedDate} required={Boolean(draft.repeat)} /></label>
      <label class="task-detail-row"><span class="task-detail-label">Estimate (minutes)</span>
        <input type="number" min="0" max={estimateLimit} step="1"
          value={draft.estimateMinutes} oninput={event => { draft.estimateMinutes = event.currentTarget.value; }} />
      </label>
      {#if repeatEditable || task.repeat || task.repeatSuccessorPublicId}
        <div class="task-detail-row">
          <label class="task-detail-label" for={fieldId + '-repeat'}>Repeat</label>
          <select id={fieldId + '-repeat'} bind:value={draft.repeat} disabled={!repeatEditable}
            aria-describedby={draft.repeat && (repeatEditable || task.repeatSuccessorPublicId) ? fieldId + '-repeat-hint' : undefined}>
            {#each Object.entries(repeatOptions) as [value, label] (value)}
              <option {value}>{label}</option>
            {/each}
          </select>
          {#if task.repeatSuccessorPublicId}
            <small class="task-detail-hint" id={fieldId + '-repeat-hint'}>The next occurrence has already been created. Reopening this task keeps it.</small>
            <a class="task-detail-hint" href={taskHref(task.repeatSuccessorPublicId)}>Open next occurrence</a>
          {:else if repeatEditable && draft.repeat}
            <small class="task-detail-hint" id={fieldId + '-repeat-hint'}>Completing this task creates one Ready task {draft.repeat === 'daily' ? 'one day' : 'one week'} after its planned date. This occurrence keeps its deadline and reminders. You can reopen it afterward.</small>
          {/if}
        </div>
      {/if}
      <label class="task-detail-row"><span class="task-detail-label">Deadline type</span>
        <select bind:value={draft.deadlineType}>
          <option value="none">No deadline</option>
          <option value="date">Date only</option>
          <option value="instant">Specific date and time</option>
        </select>
      </label>
      {#if draft.deadlineType === 'date'}
        <label class="task-detail-row"><span class="task-detail-label">Deadline date</span>
          <input type="date" bind:value={draft.deadlineDate} required /></label>
      {:else if draft.deadlineType === 'instant'}
        <label class="task-detail-row"><span class="task-detail-label">Deadline time (UTC)</span>
          {#if usesExtendedYear}
            <input value={draft.deadlineTime} onchange={event => { draft.deadlineTime = event.currentTarget.value; }} required />
          {:else}
            <input type="datetime-local" step="0.001" bind:value={draft.deadlineTime} required />
          {/if}
        </label>
        <label class="task-detail-row"><span class="task-detail-label">Deadline time zone (optional)</span>
          <input bind:value={draft.deadlineTimezone} maxlength="128" placeholder="America/Chicago" />
        </label>
      {/if}
      <div class="task-detail-row">
        <label class="task-detail-label" for={fieldId + '-rank'}>Rank</label>
        <input id={fieldId + '-rank'} type="number" step="any" min={-rankLimit} max={rankLimit} required
          aria-describedby={fieldId + '-rank-hint'}
          value={draft.rank} oninput={event => { draft.rank = event.currentTarget.value; }} />
        <small class="task-detail-hint" id={fieldId + '-rank-hint'}>Lower numbers appear first in Inbox and Waiting.</small>
      </div>
    </div>

    <details class="task-detail-waiting" open={draft.status === 'waiting'}>
      <summary>Waiting details</summary>
      <div class="task-detail-rows">
        <label class="task-detail-row"><span class="task-detail-label">Waiting for</span>
          <input bind:value={draft.waitingPerson} maxlength="512" /></label>
        <label class="task-detail-row"><span class="task-detail-label">Follow-up date</span>
          <input type="date" bind:value={draft.followUpDate} /></label>
        <label class="task-detail-row task-detail-row-wide"><span class="task-detail-label">Waiting reason</span>
          <textarea bind:value={draft.waitingReason} maxlength="2048" rows="2"></textarea></label>
      </div>
    </details>
  </fieldset>
  <div class="task-detail-actions task-detail-save">
    <button class="task-detail-primary" disabled={locked || !dirty}>Save task</button>
    {#if dirty}<button type="button" class="task-detail-ghost" onclick={onReset} disabled={discardDisabled}>Discard task edits</button>{/if}
  </div>
</form>
