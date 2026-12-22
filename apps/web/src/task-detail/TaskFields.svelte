<script lang="ts">
  import type { Snippet } from 'svelte';
  import { editableStatuses, taskStatuses, titleLimit } from '../contracts';
  import { nativeOwner } from '../native-development';
  import DateChip from './DateChip.svelte';
  import { taskHref } from '../planner-route';
  import WorkstreamSelect from '../projects/WorkstreamSelect.svelte';
  import { assignWorkstream, workstreamOf } from '../projects/workstreams';
  import Icon from '../ui/Icon.svelte';
  import { canEditRepeat, priorities, repeatOptions, type Project, type TaskDetail } from './detail-contract';
  import { cleanTagName, isPlanningTag, listedTag, tagInputLimit, tagKey, tagState } from '../tags/tags.svelte';
  import '../tags/tags.css';
  import { addDays } from '../overview/queries';
  import { deadlineInstant, deadlineLabel, deviceEquivalent } from './deadline';
  import { draftTags, estimateLimit, type TaskDraft } from './draft';

  let {
    part, task, today = '', showWorkstreams = false, draft = $bindable(), projects = [], projectError = '', projectsLoading = false, moreProjects = false, loadProjects,
    locked, lead, statusNote, onFlush, onMore,
  }: {
    /** The task itself (title, the four quick chips and notes), or the less used fields behind More options. */
    part: 'main' | 'more';
    task: TaskDetail;
    today?: string;
    showWorkstreams?: boolean;
    draft: TaskDraft;
    projects?: Project[];
    projectError?: string;
    projectsLoading?: boolean;
    moreProjects?: boolean;
    loadProjects?: () => void;
    locked: boolean;
    /** The complete control, drawn beside the title. */
    lead?: Snippet;
    /** A line under the title for a status worth noticing. */
    statusNote?: Snippet;
    /** Save now instead of waiting for the pause after the last edit. */
    onFlush?: () => void;
    /** Open More options, for a deadline with a time, which the due chip cannot edit. */
    onMore?: () => void;
  } = $props();
  const fieldId = $props.id();
  const repeatEditable = $derived(canEditRepeat(task));
  const projectMissing = $derived(Boolean(draft.projectId && !projects.some(project => project._id === draft.projectId)));
  const project = $derived(projects.find(item => item._id === draft.projectId));
  const sameProject = $derived(draft.projectId === task.projectId);
  const choices = $derived((sameProject ? task.projectWorkstreams : undefined) ?? project?.workstreams ?? []);
  const workstream = $derived(workstreamOf({ workstream: draft.workstream, tags: draftTags(draft) }, choices));
  function setWorkstream(name: string) {
    const patch = assignWorkstream({ tags: draftTags(draft) }, name);
    draft.workstream = name;
    if ('tags' in patch) draft.tags = patch.tags?.join('\n') ?? '';
  }
  const usesExtendedYear = $derived(/^[-+]|^0000-/.test(draft.deadlineTime));
  const waitingShown = $derived(draft.status === 'waiting' || Boolean(draft.waitingPerson || draft.waitingReason || draft.followUpDate));

  const estimatePresets = [5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 360, 480];
  // A saved estimate outside the presets stays selectable.
  const estimateOptions = $derived.by(() => {
    const current = Number(draft.estimateMinutes);
    const custom = draft.estimateMinutes !== '' && Number.isSafeInteger(current) && current >= 0 && current <= estimateLimit
      && !estimatePresets.includes(current);
    return custom ? [...estimatePresets, current].sort((a, b) => a - b) : estimatePresets;
  });
  const clock = (minutes: number) => `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
  const spoken = (minutes: number) => {
    const hours = Math.floor(minutes / 60), rest = minutes % 60;
    return [hours ? `${hours} h` : '', rest || !hours ? `${rest} min` : ''].filter(Boolean).join(' ');
  };

  const weekday = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short' });
  const monthDay = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'short', day: 'numeric' });
  const dueAt = $derived(draft.deadlineType === 'instant'
    ? deadlineInstant(draft.deadlineTime, draft.deadlineTimezone, task.deadline) : undefined);
  const equivalent = $derived(deviceEquivalent(dueAt, draft.deadlineTimezone));
  function dayLabel(date: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
    const at = new Date(date + 'T12:00:00Z');
    if (today) {
      if (date === today) return 'today';
      if (date === addDays(today, 1)) return 'tomorrow';
      if (date === addDays(today, -1)) return 'yesterday';
      if (date > today && date < addDays(today, 7)) return weekday.format(at);
    }
    return monthDay.format(at);
  }
  const plannedLabel = $derived(draft.plannedDate ? 'Planned ' + dayLabel(draft.plannedDate) : 'Not planned');
  const dueLabel = $derived.by(() => {
    if (draft.deadlineType === 'date' && draft.deadlineDate) return `Due ${dayLabel(draft.deadlineDate)}`;
    if (dueAt !== undefined) return 'Due ' + deadlineLabel(dueAt, draft.deadlineTimezone);
    return 'Due date';
  });
  const priorityLabel = $derived(draft.priority === 'urgent' ? 'P1' : draft.priority === 'high' ? 'P2'
    : draft.priority === 'none' ? 'Priority' : priorities[draft.priority]);

  /** Desktop browsers open a date field's picker only from its small icon; the chip opens it from anywhere. */
  function openPicker(event: MouseEvent) {
    try { (event.currentTarget as HTMLInputElement).showPicker?.(); } catch { /* The field still takes typed dates. */ }
  }

  // Tags: the chip opens a list of the workspace's tags to switch on and off, and a field for a new one.
  let tagsOpen = $state(false);
  let newTag = $state('');
  const chosenTags = $derived(draftTags(draft).filter(name => !isPlanningTag(name)));
  const reserved = $derived(isPlanningTag(cleanTagName(newTag)));
  const chosenKeys = $derived(new Set(chosenTags.map(tagKey)));
  /** The workspace's tags, then any on this task the list lacks, so each can be switched off. */
  const tagChoices = $derived([
    ...(tagState.tags ?? []).map(tag => ({ name: tag.name, color: tag.color })),
    ...chosenTags.filter(name => !listedTag(name)).map(name => ({ name, color: undefined })),
  ]);
  const tagsLabel = $derived(chosenTags.length ? chosenTags.join(', ') : 'Tags');

  function setTags(names: string[]) {
    draft.tags = [...names, ...draftTags(draft).filter(isPlanningTag)].join('\n');
  }
  function toggleTag(name: string) {
    const key = tagKey(name);
    setTags(chosenKeys.has(key) ? chosenTags.filter(tag => tagKey(tag) !== key) : [...chosenTags, listedTag(name)?.name ?? name]);
  }
  function addTag() {
    if (reserved) return;
    const name = cleanTagName(newTag);
    newTag = '';
    if (!name) return;
    if (!chosenKeys.has(tagKey(name))) setTags([...chosenTags, listedTag(name)?.name ?? name]);
  }

  function setDue(value: string) {
    draft.deadlineType = value ? 'date' : 'none';
    draft.deadlineDate = value;
  }
</script>

{#if part === 'main'}
  <form class="task-detail-form task-detail-main" onsubmit={event => { event.preventDefault(); onFlush?.(); }}>
    <fieldset disabled={locked} aria-label="Task fields">
      <div class="task-detail-lead">
        {@render lead?.()}
        <!-- Title and notes read as the task itself; their names stay available to assistive technology. -->
        <div class="task-detail-headline">
        <label class="task-detail-title"><span class="task-detail-sr">Title</span>
          <!-- A one-line field that wraps long titles; Enter saves at once and line breaks never enter a title. -->
          <textarea rows="1" value={draft.title} maxlength={titleLimit} required
            oninput={event => { draft.title = event.currentTarget.value.replace(/[\r\n]+/g, ' '); event.currentTarget.value = draft.title; }}
            onkeydown={event => {
              if (event.key === 'Enter' && !event.isComposing) {
                event.preventDefault();
                onFlush?.();
              }
            }}></textarea></label>
        {@render statusNote?.()}
        </div>
      </div>

      <!-- Quick chips: each shows its value and is its own control, so one tap changes it. -->
      <div class="task-detail-chips">
        {#if nativeOwner?.platform === 'linux'}
          <DateChip label="Planned date" text={plannedLabel} value={draft.plannedDate} {today}
            required={Boolean(draft.repeat)} onSelect={date => draft.plannedDate = date} />
        {:else}
          <span class="task-detail-chip" data-set={draft.plannedDate ? '' : undefined}>
            <Icon name="calendar" /><span aria-hidden="true">{plannedLabel}</span>
            <input type="date" aria-label="Planned date" bind:value={draft.plannedDate} required={Boolean(draft.repeat)} onclick={openPicker} />
          </span>
        {/if}
        <span class="task-detail-chip" data-set={draft.estimateMinutes ? '' : undefined}>
          <Icon name="clock" /><span aria-hidden="true">{draft.estimateMinutes && Number(draft.estimateMinutes) > 0
            ? clock(Number(draft.estimateMinutes)) : 'Estimate'}</span>
          <select aria-label="Estimate" bind:value={draft.estimateMinutes}>
            <option value="">No estimate</option>
            {#if draft.estimateMinutes === '0'}<option value="0">0 min</option>{/if}
            {#each estimateOptions as minutes (minutes)}
              <option value={String(minutes)}>{spoken(minutes)}</option>
            {/each}
          </select>
        </span>
        <span class="task-detail-chip" data-set={draft.priority !== 'none' ? '' : undefined} data-priority={draft.priority}>
          <Icon name="flag" /><span aria-hidden="true">{priorityLabel}</span>
          <select aria-label="Priority" bind:value={draft.priority}>
            {#each Object.entries(priorities) as [priority, label] (priority)}
              <option value={priority}>{label}</option>
            {/each}
          </select>
        </span>
        {#if nativeOwner?.platform === 'linux' && draft.deadlineType !== 'instant'}
          <DateChip label="Due date" text={dueLabel} value={draft.deadlineType === 'date' ? draft.deadlineDate : ''} {today} onSelect={setDue} />
        {:else}
          <span class="task-detail-chip" data-set={draft.deadlineType !== 'none' ? '' : undefined}>
            <Icon name="alert" /><span aria-hidden="true">{dueLabel}</span>
            {#if draft.deadlineType === 'instant'}
              <!-- A deadline with a time is edited in full under More options. -->
              <button type="button" class="task-detail-chip-control" aria-label={`${dueLabel}. Edit under More options`} onclick={() => onMore?.()}></button>
            {:else}
              <input type="date" aria-label="Due date" value={draft.deadlineType === 'date' ? draft.deadlineDate : ''}
                onchange={event => setDue(event.currentTarget.value)} onclick={openPicker} />
            {/if}
          </span>
        {/if}
        <span class="task-detail-chip task-detail-tag-chip" data-set={chosenTags.length ? '' : undefined}>
          <Icon name="tag" /><span class="task-detail-tag-names" aria-hidden="true">{#if chosenTags.length}{#each chosenTags as name (name)}<span
            class="task-detail-tag-name" data-tag-color={listedTag(name)?.color ?? 'slate'}><span class="tag-swatch"></span>{name}</span>{/each}{:else}Tags{/if}</span>
          <button type="button" aria-expanded={tagsOpen} aria-controls={fieldId + '-tags'} aria-label={`Tags: ${chosenTags.length ? tagsLabel : 'none'}`}
            onclick={() => { tagsOpen = !tagsOpen; }}></button>
        </span>
      </div>
      {#if tagsOpen}
        <div class="task-detail-tags" id={fieldId + '-tags'} role="group" aria-label="Tags">
          {#each tagChoices as tag (tagKey(tag.name))}
            <button type="button" class="task-detail-tag-option" data-tag-color={tag.color ?? 'slate'} aria-pressed={chosenKeys.has(tagKey(tag.name))}
              onclick={() => toggleTag(tag.name)}><span class="tag-swatch" aria-hidden="true"></span>{tag.name}</button>
          {/each}
          <span class="task-detail-tag-new">
            <input aria-label="New tag" placeholder="New tag" maxlength={tagInputLimit} bind:value={newTag} enterkeyhint="done"
              onkeydown={event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); addTag(); } }} />
            <button type="button" onclick={addTag} disabled={!cleanTagName(newTag) || reserved}>Add</button>
          </span>
          {#if reserved}<span role="status">Use project task details for schedule fields.</span>{/if}
        </div>
      {/if}

      <label class="task-detail-notes"><span class="task-detail-kicker" aria-hidden="true">Notes</span>
        <span class="task-detail-sr">Description / notes</span>
        <textarea bind:value={draft.description} maxlength="32768" rows="3" placeholder="Add notes"></textarea></label>
    </fieldset>
  </form>
{:else}
  <form class="task-detail-form" onsubmit={event => { event.preventDefault(); onFlush?.(); }}>
    <fieldset disabled={locked} aria-label="More task fields">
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
        <div class="task-detail-row">
          <label class="task-detail-label" for={fieldId}>Project</label>
          <select id={fieldId} bind:value={draft.projectId} onchange={() => setWorkstream('')} disabled={Boolean(projectError) || projectsLoading}>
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
            <button type="button" class="task-detail-ghost task-detail-hint" onclick={() => loadProjects?.()} disabled={projectsLoading}>
              {projectError ? 'Retry loading projects' : 'Load more projects'}
            </button>
          {/if}
          {#if task.laneId && draft.projectId !== (task.projectId ?? '')}
            <p class="task-detail-hint">Changing the project clears this task’s current lane.</p>
          {/if}
        </div>
        {#if showWorkstreams && draft.projectId && (choices.length || workstream)}
          <label class="task-detail-row">
            <span class="task-detail-label">Workstream</span>
            <WorkstreamSelect {choices} value={workstream} onChange={setWorkstream}
              disabled={Boolean(sameProject && task.projectArchived) || project?.archivedAt !== undefined} />
          </label>
        {/if}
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
        <label class="task-detail-row"><span class="task-detail-label">Deadline</span>
          <select aria-label="Deadline type" bind:value={draft.deadlineType}>
            <option value="none">No deadline</option>
            <option value="date">Date only</option>
            <option value="instant" disabled={!draft.deadlineTimezone}>Specific date and time</option>
          </select>
        </label>
        {#if draft.deadlineType === 'date'}
          <label class="task-detail-row"><span class="task-detail-label">Deadline date</span>
            <input type="date" bind:value={draft.deadlineDate} required /></label>
        {:else if draft.deadlineType === 'instant'}
          <div class="task-detail-row">
            <label class="task-detail-label" for={fieldId + '-time'}>Deadline time</label>
            {#if usesExtendedYear}
              <input id={fieldId + '-time'} aria-describedby={fieldId + '-zone'} value={draft.deadlineTime}
                onchange={event => { draft.deadlineTime = event.currentTarget.value; }} required />
            {:else}
              <input id={fieldId + '-time'} aria-describedby={fieldId + '-zone'} type="datetime-local"
                bind:value={draft.deadlineTime} disabled={!draft.deadlineTimezone} required />
            {/if}
            <small class="task-detail-hint" id={fieldId + '-zone'}>
              {draft.deadlineTimezone || 'Workspace time zone unavailable'}{equivalent ? ' · On this device ' + equivalent : ''}
            </small>
          </div>
        {/if}
        <label class="task-detail-row"><span class="task-detail-label">Waiting for</span>
          <input bind:value={draft.waitingPerson} maxlength="512" placeholder="Nobody" /></label>
        {#if waitingShown}
          <label class="task-detail-row"><span class="task-detail-label">Follow-up date</span>
            <input type="date" bind:value={draft.followUpDate} /></label>
          <label class="task-detail-row task-detail-row-wide"><span class="task-detail-label">Waiting reason</span>
            <textarea bind:value={draft.waitingReason} maxlength="2048" rows="2"></textarea></label>
        {/if}
      </div>
    </fieldset>
  </form>
{/if}
