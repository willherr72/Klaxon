<script lang="ts">
  import { recoverDraft } from '../draft-recovery';
  import { watchQuery } from '../watch-query';
  import { onDestroy, tick, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import type { FunctionArgs, FunctionReference, FunctionReturnType } from 'convex/server';
  import { errorCode, pageSize, taskStatuses, titleLimit } from '../contracts';
  import StatusMark from '../planner-shell/StatusMark.svelte';
  import Icon from '../ui/Icon.svelte';
  import PageHeader from '../ui/PageHeader.svelte';
  import Panel from '../ui/Panel.svelte';
  import {
    projectsApi, type Command, type LanePage, type Page, type Project, type ProjectArea, type ProjectPatch,
    type ProjectsProps, type ProjectTask, type Write,
  } from './contracts';

  let { client, workspaceId, disabled = false, connected = true, connectionCount, onOpenTask, onUnauthenticated, onWorkspaceUnavailable, onDirtyChange }: ProjectsProps = $props();
  const id = $props.id();
  type Read = 'projects' | 'tasks' | 'lanes';
  type Draft = { original?: Project; name: string; area: string };
  let projects = $state.raw<Page<Project>>();
  let tasks = $state.raw<Page<ProjectTask>>();
  let lanes = $state.raw<LanePage>();
  let directoryArea = $state<'all' | ProjectArea>('all');
  let projectCursors = $state<(string | null)[]>([null]);
  let taskCursors = $state<(string | null)[]>([null]);
  let projectId = $state<string>();
  let board = $state(false);
  let draft = $state<Draft>();
  let showLaneEditor = $state(false);
  let laneName = $state('');
  let readErrors = $state<Partial<Record<Read, boolean>>>({});
  let readAttempts = $state({ projects: 0, tasks: 0, lanes: 0 });
  let accessDenied = $state(false);
  let accessRevision = 0;
  let confirmations = $state<Partial<Record<Read, { at: number; connection: number }>>>({});
  let pending = $state(false);
  let attempt = $state.raw<Write>();
  let writeError = $state('');
  let reviewRequired = $state(false);
  let confirmation = $state('');
  let projectInput = $state<HTMLInputElement>();
  let laneInput = $state<HTMLInputElement>();
  let projectPanel = $state<HTMLElement>();
  let projectHeading = $state<HTMLHeadingElement>();
  let directoryHeading = $state<HTMLHeadingElement>();
  let directory = $state<HTMLElement>();
  let areaGroup = $state<HTMLElement>();
  let createButton = $state<HTMLButtonElement>();
  let destroyed = false;

  const selected = $derived(projects?.page.find(project => project._id === projectId));
  const visibleProjectId = $derived(selected?._id);
  const areaLabels = { all: '', work: 'Work', personal: 'Personal' };
  const areaOptions = [['all', 'All areas'], ['work', 'Work'], ['personal', 'Personal']] as const;
  const newProjectArea = $derived(areaLabels[directoryArea]);
  const projectDirty = $derived(Boolean(draft && (draft.name !== (draft.original?.name ?? '')
    || draft.area !== (draft.original ? draft.original.area ?? '' : newProjectArea))));
  const dirty = $derived(projectDirty || Boolean(laneName || attempt));
  function current(name: Read) {
    const stamp = confirmations[name];
    return Boolean(connected && stamp && (connectionCount === undefined || stamp.connection === connectionCount) && !readErrors[name]);
  }
  const writeBlocked = $derived(disabled || accessDenied || !current('projects') || pending);
  const canWrite = $derived(!writeBlocked && !attempt);
  const lanesReady = $derived(current('lanes'));
  const tasksReady = $derived(current('tasks'));
  const staleAt = $derived.by(() => {
    const reads: Read[] = ['projects'];
    if (visibleProjectId) reads.push('tasks');
    if (visibleProjectId && board) reads.push('lanes');
    const stale = reads.filter(name => confirmations[name] && !current(name));
    if (stale.length) return new Date(Math.min(...stale.map(name => confirmations[name]!.at)));
  });
  const rows = $derived(tasks?.page ?? []);
  const groups = $derived.by(() => {
    const byArea = new SvelteMap<string, Project[]>();
    for (const project of projects?.page ?? []) {
      const label = areaLabels[areaView(project.area)] || project.area?.trim() || 'No area';
      const items = byArea.get(label) ?? [];
      items.push(project);
      byArea.set(label, items);
    }
    const rank = (area: string) => area === 'Work' ? 0 : area === 'Personal' ? 1 : 2;
    return [...byArea].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b));
  });
  const otherLaneRows = $derived(board ? rows.filter(task => task.laneId && !lanes?.lanes.some(lane => lane._id === task.laneId)) : []);

  const restored = recoverDraft('projects', () => dirty ? {
    directoryArea, projectId, board, showLaneEditor, laneName, attempt, reviewRequired, projectCursors, taskCursors, draft: $state.snapshot(draft),
  } : undefined);
  if (restored) {
    directoryArea = restored.directoryArea ?? 'all';
    projectId = restored.projectId;
    board = restored.board;
    showLaneEditor = restored.showLaneEditor;
    laneName = restored.laneName;
    attempt = restored.attempt;
    reviewRequired = restored.reviewRequired;
    projectCursors = restored.projectCursors;
    taskCursors = restored.taskCursors;
    draft = restored.draft;
  }

  $effect(() => {
    const value = dirty;
    const report = onDirtyChange;
    untrack(() => report?.(value));
  });

  onDestroy(() => {
    destroyed = true;
    onDirtyChange?.(false);
  });

  function denyWorkspaceRead() {
    accessRevision++;
    accessDenied = true;
    confirmations = {};
    projects = undefined;
    tasks = undefined;
    lanes = undefined;
    attempt = undefined;
    pending = false;
    laneName = '';
    reviewRequired = false;
    directoryArea = 'all';
    showDirectoryPage([null]);
    readErrors = { projects: true };
    onWorkspaceUnavailable?.();
  }

  function watch<Query extends FunctionReference<'query'>>(
    reference: Query, args: FunctionArgs<Query>, name: Read, receive: (value: FunctionReturnType<Query>) => void,
  ) {
    delete confirmations[name];
    readErrors[name] = false;
    let active = true;
    const revision = accessRevision;
    function update(result: FunctionReturnType<Query>) {
      if (!active || destroyed || revision !== accessRevision) return;
      const socket = client.connectionState();
      if (!socket.isWebSocketConnected) return;
      receive(result);
      confirmations[name] = { at: Date.now(), connection: socket.connectionCount };
      readErrors[name] = false;
    }
    function fail(error: Error) {
      if (!active || destroyed || revision !== accessRevision) return;
      const code = errorCode(error);
      if (code === 'UNAUTHENTICATED') onUnauthenticated?.();
      else if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') denyWorkspaceRead();
      else readErrors[name] = true;
    }
    const stop = watchQuery(client, reference, args, update, fail);
    return () => {
      active = false;
      stop();
    };
  }

  $effect(() => {
    void readAttempts.projects;
    projects = undefined;
    if (accessDenied) return;
    return watch(projectsApi.projects, { workspaceId, ...(directoryArea === 'all' ? {} : { area: directoryArea }),
      paginationOpts: { cursor: projectCursors.at(-1) ?? null, numItems: pageSize } },
      'projects', result => { projects = result; });
  });

  $effect(() => {
    void readAttempts.tasks;
    tasks = undefined;
    if (!visibleProjectId) return;
    return watch(projectsApi.tasks, { workspaceId, filter: { kind: 'project', projectId: visibleProjectId },
      paginationOpts: { cursor: taskCursors.at(-1) ?? null, numItems: pageSize } }, 'tasks', result => { tasks = result; });
  });

  $effect(() => {
    void readAttempts.lanes;
    lanes = undefined;
    if (!visibleProjectId || !board) return;
    return watch(projectsApi.lanes, { workspaceId, projectId: visibleProjectId }, 'lanes', result => { lanes = result; });
  });

  function chooseProject(project: Project) {
    if (disabled || !current('projects') || dirty || project._id === projectId) return;
    draft = undefined;
    showLaneEditor = false;
    board = false;
    projectId = project._id;
    taskCursors = [null];
    writeError = '';
    confirmation = '';
    void tick().then(() => projectHeading?.focus());
  }

  /** Returns from a project's drill-down to the directory and puts focus back on that project's card. */
  function showDirectory() {
    if (dirty) return;
    const previous = selected?.publicId;
    projectId = undefined;
    draft = undefined;
    showLaneEditor = false;
    board = false;
    taskCursors = [null];
    writeError = '';
    confirmation = '';
    void tick().then(() => {
      if (destroyed) return;
      const card = previous ? directory?.querySelector<HTMLButtonElement>(`[data-project-card="${CSS.escape(previous)}"]:enabled`) : undefined;
      (card ?? directoryHeading)?.focus();
    });
  }

  function areaSummary(project: Project) {
    const area = areaLabels[areaView(project.area)] || project.area?.trim() || 'No area';
    return project.archivedAt === undefined ? area : `${area} · Archived`;
  }

  function showDirectoryPage(cursors: (string | null)[]) {
    projectId = undefined;
    draft = undefined;
    showLaneEditor = false;
    board = false;
    projectCursors = cursors;
    taskCursors = [null];
    writeError = '';
    confirmation = '';
  }

  function areaView(label: string | null | undefined): 'all' | ProjectArea {
    const normalized = label?.trim().toLowerCase();
    return normalized === 'work' || normalized === 'personal' ? normalized : 'all';
  }

  function changeArea(value: string) {
    if (disabled || dirty || value === directoryArea || (value !== 'all' && value !== 'work' && value !== 'personal')) return;
    directoryArea = value;
    showDirectoryPage([null]);
  }

  function changePage(kind: 'projects' | 'tasks', direction: -1 | 1) {
    if (dirty || disabled) return;
    const cursors = kind === 'projects' ? projectCursors : taskCursors;
    const result = kind === 'projects' ? projects : tasks;
    if (direction < 0 && cursors.length === 1 || direction > 0 && (!result || result.isDone)) return;
    const next = direction < 0 ? cursors.slice(0, -1) : [...cursors, result?.continueCursor ?? null];
    if (kind === 'projects') {
      showDirectoryPage(next);
    } else {
      taskCursors = next;
    }
  }

  function openProjectEditor(original: Project | undefined) {
    if (!canWrite || dirty) return;
    draft = { original, name: original?.name ?? '', area: original ? original.area ?? '' : newProjectArea };
    showLaneEditor = false;
    writeError = '';
    reviewRequired = false;
    confirmation = '';
    void tick().then(() => projectInput?.focus());
  }

  function cancelProjectEditor() {
    const editingExisting = Boolean(draft?.original);
    draft = undefined;
    writeError = '';
    reviewRequired = false;
    void tick().then(() => (editingExisting ? projectHeading : createButton)?.focus());
  }

  function saveProject(event: SubmitEvent) {
    event.preventDefault();
    if (!draft || !canWrite || reviewRequired) return;
    const { original } = draft;
    const name = draft.name.trim();
    const area = draft.area.trim();
    if (!name) return;
    if (!original) {
      change({ kind: 'project.create', publicId: crypto.randomUUID(), name, ...(area ? { area } : {}) });
      return;
    }
    const patch: ProjectPatch = {};
    if (name !== original.name) patch.name = name;
    if (draft.area !== (original.area ?? '')) patch.area = area || null;
    if (Object.keys(patch).length) change({ kind: 'project.update', publicId: original.publicId, expectedRevision: original.revision, patch });
  }

  function reviewLatestProject() {
    if (!draft?.original || !selected || selected.publicId !== draft.original.publicId || !canWrite) return;
    const original = draft.original;
    draft = {
      original: selected,
      name: draft.name === original.name ? selected.name : draft.name,
      area: draft.area === (original.area ?? '') ? selected.area ?? '' : draft.area,
    };
    writeError = '';
    reviewRequired = false;
  }

  function newLane() {
    if (!canWrite || !lanesReady || dirty || !selected || selected.archivedAt !== undefined) return;
    draft = undefined;
    showLaneEditor = true;
    confirmation = '';
    void tick().then(() => laneInput?.focus());
  }

  function saveLane(event: SubmitEvent) {
    event.preventDefault();
    const name = laneName.trim();
    if (!canWrite || !lanesReady || !selected || selected.archivedAt !== undefined || !name) return;
    void apply({ kind: 'lane', args: { workspaceId, projectId: selected._id, name,
      operationId: crypto.randomUUID(), publicId: crypto.randomUUID() } });
  }

  function moveTask(event: Event & { currentTarget: HTMLSelectElement }, task: ProjectTask) {
    const laneId = event.currentTarget.value;
    const previous = task.laneId ?? '';
    event.currentTarget.value = previous;
    if (!canWrite || !lanesReady || !tasksReady || dirty || laneId === previous || task.status === 'archived' || selected?.archivedAt !== undefined) return;
    change({ kind: 'task.update', publicId: task.publicId, expectedRevision: task.revision, patch: { laneId: laneId || null } });
  }

  function change(command: Command) {
    if (!canWrite) return;
    void apply({ kind: 'taskDomain', args: { workspaceId, operationId: crypto.randomUUID(), command } });
  }

  function readyFor(write: Write) {
    const socket = client.connectionState();
    const confirmed = (name: Read) => current(name) && confirmations[name]?.connection === socket.connectionCount;
    if (!socket.isWebSocketConnected || !confirmed('projects')) return false;
    if (write.kind === 'lane') return confirmed('lanes');
    return write.args.command.kind !== 'task.update' || (confirmed('tasks') && confirmed('lanes'));
  }

  async function apply(write: Write) {
    if (writeBlocked || !readyFor(write) || write.args.workspaceId !== workspaceId) return;
    const revision = accessRevision;
    pending = true;
    attempt = write;
    writeError = '';
    reviewRequired = false;
    confirmation = '';
    try {
      if (write.kind === 'lane') await client.mutation(projectsApi.createLane, write.args);
      else await client.mutation(projectsApi.change, write.args);
      if (destroyed || revision !== accessRevision) return;
      const messages = {
        'project.create': 'Project created.', 'project.update': 'Project updated.', 'project.archive': 'Project archived.',
        'project.restore': 'Project restored.', 'task.update': 'Task moved.',
      };
      attempt = undefined;
      if (write.kind === 'lane') {
        confirmation = 'Lane added.';
        laneName = '';
        showLaneEditor = false;
      } else {
        const { command } = write.args;
        confirmation = messages[command.kind];
        draft = undefined;
        if (command.kind === 'task.update') void restoreMoveFocus(command.publicId);
        const savedArea = command.kind === 'project.create' ? command.area ?? null
          : command.kind === 'project.update' ? command.patch.area : undefined;
        if (savedArea !== undefined && directoryArea !== 'all' && areaView(savedArea) !== directoryArea) {
          const target = areaView(savedArea);
          confirmation += ` Choose ${areaLabels[target] || 'All areas'} to see it.`;
          void tick().then(() => {
            if (!destroyed && document.activeElement === document.body) {
              areaGroup?.querySelector<HTMLButtonElement>(`[data-area="${target}"]`)?.focus();
            }
          });
        }
      }
    } catch (error) {
      if (destroyed || revision !== accessRevision) return;
      const code = errorCode(error);
      if (code === 'UNAUTHENTICATED') onUnauthenticated?.();
      else if (code) {
        attempt = undefined;
        const changed = code === 'REVISION_CONFLICT' || code === 'NOT_FOUND' || code === 'INVALID_STATE';
        reviewRequired = changed && write.kind === 'taskDomain' && write.args.command.kind === 'project.update';
        writeError = changed ? 'This item changed elsewhere. Review its latest state.' : 'The workspace rejected the change.';
      }
    } finally {
      if (!destroyed && revision === accessRevision) pending = false;
    }
  }

  async function restoreMoveFocus(publicId: string) {
    await tick();
    if (destroyed || document.activeElement !== document.body) return;
    const control = projectPanel?.querySelector<HTMLSelectElement>(`select[data-move-task="${CSS.escape(publicId)}"]:enabled`);
    (control ?? projectHeading)?.focus();
  }
</script>


{#snippet taskRow(task: ProjectTask)}
  <li class="ptask" class:ptask-done={task.status === 'done'} data-status={task.status}>
    <span class="ptask-mark"><StatusMark status={task.status} decorative /></span>
    <div class="ptask-main">
      <button class="ptask-title" onclick={() => onOpenTask(task.publicId)} disabled={disabled || dirty || !current('projects') || !tasksReady}>{task.title}</button>
      <div class="ptask-meta">{taskStatuses[task.status]}</div>
    </div>
    {#if board && lanes && task.status !== 'archived' && selected?.archivedAt === undefined}
      <select class="lane-select" data-move-task={task.publicId} aria-label={`Move ${task.title} to lane`} value={task.laneId ?? ''}
        disabled={!canWrite || !lanesReady || !tasksReady || dirty} onchange={event => moveTask(event, task)}>
        <option value="">No lane</option>
        {#if task.laneId && !lanes.lanes.some(lane => lane._id === task.laneId)}
          <option value={task.laneId} disabled>Current lane</option>
        {/if}
        {#each lanes.lanes as lane (lane._id)}<option value={lane._id}>{lane.name}</option>{/each}
      </select>
    {/if}
  </li>
{/snippet}

{#snippet column(label: string, items: ProjectTask[])}
  <section class="lane" aria-label={label}>
    <header class="lanehead"><h3>{label}</h3><span class="pill">{items.length}<span class="sr"> {items.length === 1 ? 'task' : 'tasks'}</span></span></header>
    {#if items.length}
      <ul class="rows">{#each items as task (task.publicId)}{@render taskRow(task)}{/each}</ul>
    {:else}
      <p class="empty">No tasks on this page.</p>
    {/if}
  </section>
{/snippet}

{#snippet newProjectButton()}
  <button class="k-primary" bind:this={createButton} onclick={() => openProjectEditor(undefined)} disabled={!canWrite || dirty}>
    <Icon name="plus" />New project
  </button>
{/snippet}

<section class="projects" aria-label="Projects">
  {#if selected}
    <PageHeader eyebrow="Projects" title={selected.name} headingId={`${id}-project`} bind:heading={projectHeading}
      subtitle={areaSummary(selected)} actions={newProjectButton} />
  {:else}
    <PageHeader eyebrow="Workspace" title="Projects" subtitle="Organize tasks by area of responsibility" headingId={`${id}-title`}
      bind:heading={directoryHeading} actions={newProjectButton} />
  {/if}

  <div class="notices">
    {#if staleAt}
      <p class="notice" role="status"><Icon name="clock" /><span>Last confirmed <time datetime={staleAt.toISOString()}>{staleAt.toLocaleString()}</time>.
        {#if !connected}Offline.{:else}Checking project updates…{/if}</span></p>
    {/if}
    {#if attempt && !pending}
      {@const retry = attempt}
      <div class="notice notice-problem">
        <Icon name="alert" />
        <div class="notice-body">
          <p role="alert">Could not confirm the project change. You can safely retry it.</p>
          <div class="controls">
            <button class="ghost" onclick={() => apply(retry)} disabled={writeBlocked || !readyFor(retry)}>Retry project change</button>
            <button class="ghost" onclick={() => { attempt = undefined; }}>Discard retry</button>
          </div>
        </div>
      </div>
    {:else if writeError}
      <div class="notice notice-problem">
        <Icon name="alert" />
        <div class="notice-body">
          <p role="alert">{writeError}</p>
          {#if reviewRequired && draft?.original && selected && selected.revision > draft.original.revision}
            <p>Latest project: {selected.name}{selected.area ? ` · ${selected.area}` : ''}</p>
            <div class="controls"><button class="ghost" onclick={reviewLatestProject} disabled={!canWrite}>Use latest revision</button></div>
          {/if}
        </div>
      </div>
    {/if}
    {#if pending || confirmation}<p class="notice" role="status"><Icon name={pending ? 'clock' : 'checkcircle'} /><span>{pending ? 'Saving…' : confirmation}</span></p>{/if}
  </div>

  {#if draft}
    <Panel title={draft.original ? 'Edit project' : 'New project'} class="editor-panel">
      <form class="editor" onsubmit={saveProject}>
        <div class="fields">
          <div class="field">
            <label for={`${id}-name`}>Project name</label>
            <input id={`${id}-name`} bind:this={projectInput} bind:value={draft.name} maxlength={titleLimit} required disabled={!canWrite} />
          </div>
          <div class="field">
            <label for={`${id}-area`}>Area</label>
            <input id={`${id}-area`} bind:value={draft.area} list={`${id}-areas`} maxlength={titleLimit} disabled={!canWrite} />
            <datalist id={`${id}-areas`}><option value="Work"></option><option value="Personal"></option></datalist>
          </div>
        </div>
        <div class="controls">
          <button class="k-primary" disabled={!canWrite || !draft.name.trim() || !projectDirty || reviewRequired}>
            {draft.original ? 'Save project' : 'Create project'}
          </button>
          <button class="ghost" type="button" onclick={cancelProjectEditor} disabled={Boolean(attempt)}>Cancel</button>
        </div>
      </form>
    </Panel>
  {/if}

  {#if selected}
    <div class="project-view" bind:this={projectPanel}>
      <div class="toolbar">
        <button class="ghost" onclick={showDirectory} disabled={dirty}><Icon name="left" />All projects</button>
        <div class="segmented" role="group" aria-label="Project layout">
          <button aria-pressed={!board} onclick={() => { board = false; showLaneEditor = false; }} disabled={dirty}><Icon name="list" />List</button>
          <button aria-pressed={board} onclick={() => { board = true; }} disabled={dirty}><Icon name="layers" />Board</button>
        </div>
        <div class="toolbar-end">
          {#if selected.archivedAt === undefined}
            {#if board}<button class="ghost" onclick={newLane} disabled={!canWrite || !lanesReady || dirty}><Icon name="plus" />New lane</button>{/if}
            <button class="ghost" onclick={() => openProjectEditor(selected)} disabled={!canWrite || dirty}>Edit project</button>
            <button class="ghost" onclick={() => selected && change({ kind: 'project.archive', publicId: selected.publicId, expectedRevision: selected.revision })}
              disabled={!canWrite || dirty}>Archive project</button>
          {:else}
            <button class="ghost" onclick={() => selected && change({ kind: 'project.restore', publicId: selected.publicId, expectedRevision: selected.revision })}
              disabled={!canWrite || dirty}>Restore project</button>
          {/if}
        </div>
      </div>
      {#if selected.archivedAt !== undefined}
        <p class="notice"><Icon name="lock" /><span>This project is archived. Restore it to change its lanes or move its tasks.</span></p>
      {/if}

      {#if board && showLaneEditor}
        <Panel title="New lane" class="editor-panel">
          <form class="editor" onsubmit={saveLane}>
            <div class="field">
              <label for={`${id}-lane`}>Lane name</label>
              <input id={`${id}-lane`} bind:this={laneInput} bind:value={laneName} maxlength={titleLimit} required disabled={!canWrite || !lanesReady} />
            </div>
            <div class="controls">
              <button class="k-primary" disabled={!canWrite || !lanesReady || !laneName.trim() || selected.archivedAt !== undefined}>Add lane</button>
              <button class="ghost" type="button" onclick={() => { laneName = ''; showLaneEditor = false; }} disabled={Boolean(attempt)}>Cancel</button>
            </div>
          </form>
        </Panel>
      {/if}

      {#if readErrors.tasks}
        <div class="state-box"><p role="alert">Could not load project tasks.</p>
          <button class="ghost" onclick={() => { readAttempts.tasks++; }} {disabled}>Retry loading tasks</button></div>
      {:else if !tasks}
        <p class="state-box" role="status">Loading tasks…</p>
      {:else if board}
        {#if readErrors.lanes}
          <div class="state-box"><p role="alert">Could not load lanes.</p>
            <button class="ghost" onclick={() => { readAttempts.lanes++; }} {disabled}>Retry loading lanes</button></div>
        {:else if !lanes}
          <p class="state-box" role="status">Loading lanes…</p>
        {:else}
          {#if lanes.partial}<p class="caption">Showing the first {lanes.lanes.length} lanes.</p>{/if}
          <div class="board">
            {@render column('No lane', rows.filter(task => !task.laneId))}
            {#each lanes.lanes as lane (lane._id)}
              {@render column(lane.name, rows.filter(task => task.laneId === lane._id))}
            {/each}
            {#if otherLaneRows.length}{@render column('Other lanes', otherLaneRows)}{/if}
          </div>
        {/if}
      {:else}
        <Panel title="Tasks" subtitle="All statuses, in project order" count={taskCursors.length === 1 && tasks.isDone ? rows.length : undefined}>
          {#if rows.length}
            <ul class="rows" aria-label="Project tasks">{#each rows as task (task.publicId)}{@render taskRow(task)}{/each}</ul>
          {:else}
            <p class="empty">No tasks on this page.</p>
          {/if}
        </Panel>
      {/if}

      {#if taskCursors.length > 1 || (tasks && !tasks.isDone)}
        <nav class="pager" aria-label="Project task pages">
          <button class="ghost" onclick={() => changePage('tasks', -1)} disabled={disabled || dirty || taskCursors.length === 1}><Icon name="left" />Previous task page</button>
          <button class="ghost" onclick={() => changePage('tasks', 1)} disabled={disabled || dirty || !tasks || tasks.isDone}>Next task page<Icon name="right" /></button>
        </nav>
      {/if}

      <details class="public-id">
        <summary>Project public ID</summary>
        <input aria-label="Project public ID" value={selected.publicId} readonly />
      </details>
    </div>
  {:else}
    <div class="directory" bind:this={directory}>
      <div class="toolbar">
        <div class="segmented" role="group" aria-label="Project area" bind:this={areaGroup}>
          {#each areaOptions as [value, label] (value)}
            <button data-area={value} aria-pressed={directoryArea === value} onclick={() => changeArea(value)}
              disabled={disabled || dirty || accessDenied}>{label}</button>
          {/each}
        </div>
      </div>
      {#if readErrors.projects}
        <div class="state-box"><p role="alert">Could not load projects.</p>
          <button class="ghost" onclick={() => { accessDenied = false; readAttempts.projects++; }} {disabled}>Retry loading projects</button></div>
      {:else if !projects}
        <p class="state-box" role="status">Loading projects…</p>
      {:else if !groups.length}
        <p class="state-box">{directoryArea === 'all' ? 'No projects on this page.' : `No ${newProjectArea} projects on this page.`}</p>
      {:else}
        {#each groups as [area, items] (area)}
          <div class="group">
            <div class="grouphead"><h2>{area}</h2><span class="pill">{items.length}<span class="sr"> {items.length === 1 ? 'project' : 'projects'}</span></span></div>
            <ul class="projectgrid">
              {#each items as project (project.publicId)}
                <li class="project-card" class:archived={project.archivedAt !== undefined}>
                  <span class="folder"><Icon name="folder" /></span>
                  <div class="card-main">
                    <button class="card-link" data-project-card={project.publicId} onclick={() => chooseProject(project)}
                      disabled={disabled || !current('projects') || dirty}>{project.name}</button>
                    <p class="card-summary">{#if project.archivedAt !== undefined}<Icon name="lock" />Archived{:else}Active project{/if}</p>
                  </div>
                  <span class="chevron"><Icon name="right" /></span>
                </li>
              {/each}
            </ul>
          </div>
        {/each}
      {/if}
      {#if projectCursors.length > 1 || (projects && !projects.isDone)}
        <nav class="pager" aria-label="Project pages">
          <button class="ghost" onclick={() => changePage('projects', -1)} disabled={disabled || dirty || projectCursors.length === 1}><Icon name="left" />Previous project page</button>
          <button class="ghost" onclick={() => changePage('projects', 1)} disabled={disabled || dirty || !projects || projects.isDone}>Next project page<Icon name="right" /></button>
        </nav>
      {/if}
    </div>
  {/if}
</section>

<style>
  .projects { min-inline-size: 0; overflow-wrap: anywhere; color: var(--planner-text); container-type: inline-size; }
  h2, h3, p { margin: 0; }
  ul { margin: 0; padding: 0; list-style: none; }
  .sr { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

  /* Small controls shared by the directory and the drill-down. */
  .ghost {
    display: inline-flex; align-items: center; gap: 6px; min-block-size: 32px; padding: 5px 10px;
    border: 1px solid var(--planner-border); border-radius: 6px; background: transparent;
    color: var(--planner-text-secondary); font-size: 12px; font-weight: 550; white-space: nowrap;
  }
  .ghost :global(.k-icon) { inline-size: 14px; block-size: 14px; }
  .k-primary :global(.k-icon) { inline-size: 15px; block-size: 15px; }
  .controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .pill {
    font-size: 11px; border-radius: 5px; background: var(--planner-hover); padding: 2px 7px;
    color: var(--planner-text-secondary); border: 1px solid var(--planner-border); font-variant-numeric: tabular-nums;
  }
  .segmented { display: inline-flex; padding: 2px; border: 1px solid var(--planner-border); border-radius: 8px; background: var(--planner-surface); }
  .segmented button {
    display: inline-flex; align-items: center; gap: 6px; min-block-size: 30px; padding: 4px 11px;
    border: 0; border-radius: 6px; background: transparent; color: var(--planner-text-secondary); font-size: 12px;
  }
  .segmented button :global(.k-icon) { inline-size: 14px; block-size: 14px; }
  .segmented button[aria-pressed='true'] { background: var(--planner-surface-active); color: var(--planner-accent); font-weight: 650; }
  .segmented.segmented button:disabled { border: 0; background: transparent; }
  .segmented.segmented button[aria-pressed='true']:disabled { background: var(--planner-surface-active); color: var(--planner-text-secondary); }

  .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; margin-block-end: 15px; }
  .toolbar-end { display: flex; flex-wrap: wrap; gap: 6px; margin-inline-start: auto; }

  /* Status and problem messages. Icons and words carry the meaning; colour only reinforces it. */
  .notices { display: grid; gap: 8px; }
  .notices:not(:empty) { margin-block-end: 15px; }
  .notice {
    display: flex; align-items: flex-start; gap: 8px; padding: 10px 12px; border: 1px solid var(--planner-border);
    border-radius: 8px; background: var(--planner-surface); color: var(--planner-text); font-size: 12.5px;
  }
  .project-view > .notice { margin-block-end: 15px; }
  .notice > :global(.k-icon) { inline-size: 16px; block-size: 16px; margin-block-start: 1px; color: var(--planner-text-muted); }
  .notice-problem { border-color: color-mix(in srgb, var(--planner-error) 45%, var(--planner-border)); }
  .notice-problem > :global(.k-icon) { color: var(--planner-error); }
  .notice-body { display: grid; gap: 8px; min-inline-size: 0; }
  .state-box {
    display: grid; justify-items: center; gap: 10px; padding: 25px 16px; border: 1px dashed var(--planner-border);
    border-radius: 10px; color: var(--planner-text-muted); font-size: 13px; text-align: center;
  }
  .caption { margin-block-end: 10px; color: var(--planner-text-muted); font-size: 12px; }
  .empty { padding: 22px 16px; color: var(--planner-text-muted); font-size: 13px; text-align: center; }

  /* Editor forms. */
  .projects :global(.editor-panel) { margin-block-end: 15px; }
  .editor { display: grid; gap: 14px; padding: 16px; }
  .fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr)); gap: 12px; }
  .field { display: grid; gap: 5px; min-inline-size: 0; }
  .field label { color: var(--planner-text-secondary); font-size: 12px; font-weight: 600; }
  .field input { inline-size: 100%; }

  /* Project directory. */
  .group + .group { margin-block-start: 20px; }
  .grouphead { display: flex; align-items: center; gap: 8px; margin-block-end: 9px; }
  .grouphead.grouphead h2 {
    color: var(--planner-text-muted); font-size: 11px; font-weight: 650; letter-spacing: 0.65px; text-transform: uppercase;
  }
  .grouphead .pill { font-size: 10.5px; padding: 0 6px; }
  .projectgrid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .project-card {
    position: relative; display: flex; align-items: flex-start; gap: 11px; min-inline-size: 0; padding: 16px 17px;
    border: 1px solid var(--planner-border); border-radius: 10px; background: var(--planner-surface);
  }
  @media (hover: hover) {
    .project-card:has(.card-link:enabled):hover { background: var(--planner-hover); }
    .project-card:has(.card-link:enabled):hover .chevron { color: var(--planner-accent); }
  }
  .project-card:has(.card-link:focus-visible) { outline: 2px solid var(--planner-focus); outline-offset: 2px; }
  .folder {
    display: grid; place-items: center; flex: none; inline-size: 32px; block-size: 32px; border-radius: 8px;
    background: var(--planner-surface-active); color: var(--planner-accent);
  }
  .archived .folder { background: var(--planner-hover); color: var(--planner-text-muted); }
  .card-main { flex: 1; min-inline-size: 0; }
  .project-card .card-link {
    display: block; inline-size: 100%; min-block-size: 0; padding: 0; border: 0; background: none;
    color: var(--planner-text); font-size: 14.5px; font-weight: 640; letter-spacing: -0.2px; line-height: 1.35; text-align: start;
  }
  /* The whole card is the pointer target; the button keeps the keyboard path and accessible name. */
  .card-link::after { content: ''; position: absolute; inset: 0; border-radius: 10px; }
  .card-link:focus-visible { outline: none; }
  .project-card .card-link:disabled { border: 0; background: none; color: var(--planner-text-muted); }
  .card-summary { display: flex; align-items: center; gap: 5px; margin-block-start: 4px; color: var(--planner-text-muted); font-size: 12px; }
  .card-summary :global(.k-icon) { inline-size: 13px; block-size: 13px; }
  .chevron { flex: none; align-self: center; color: var(--planner-text-muted); }
  .chevron :global(.k-icon) { inline-size: 16px; block-size: 16px; }
  .pager { display: flex; flex-wrap: wrap; gap: 8px; margin-block-start: 15px; }

  /* Drill-down rows mirror the shared TaskRow layout; titles stay real buttons that pause with the connection. */
  .ptask {
    display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; min-inline-size: 0; padding: 10px 15px;
    border-block-end: 1px solid var(--planner-border);
  }
  .ptask:last-child { border-block-end: 0; }
  @media (hover: hover) { .ptask:hover { background: var(--planner-hover); } }
  .ptask-mark { display: inline-grid; place-items: center; inline-size: 18px; flex: none; }
  .ptask-main { flex: 1 1 10rem; min-inline-size: 0; }
  .ptask .ptask-title {
    display: block; inline-size: 100%; min-block-size: 0; padding: 0; border: 0; background: none;
    color: var(--planner-text); font-size: 13.5px; font-weight: 550; line-height: 1.4; text-align: start;
  }
  @media (hover: hover) { .ptask .ptask-title:enabled:hover { background: none; text-decoration: underline; text-underline-offset: 0.18em; } }
  .ptask .ptask-title:disabled { border: 0; background: none; color: var(--planner-text-secondary); }
  .ptask-done .ptask-title.ptask-title { color: var(--planner-text-muted); text-decoration: line-through; }
  .ptask-meta { margin-block-start: 3px; color: var(--planner-text-muted); font-size: 11.5px; }
  .lane-select { flex: 0 1 11rem; min-inline-size: 0; max-inline-size: 100%; min-block-size: 32px; padding-block: 4px; font-size: 12px; }

  .board { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 15rem), 1fr)); gap: 12px; align-items: start; }
  .lane { min-inline-size: 0; overflow: hidden; border: 1px solid var(--planner-border); border-radius: 10px; background: var(--planner-surface); }
  .lanehead { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 12px 14px; border-block-end: 1px solid var(--planner-border); }
  .lanehead h3 { font-size: 13px; font-weight: 650; }
  .lane .ptask { padding: 10px 12px; }
  .lane .lane-select { flex-basis: 100%; }
  .lane .empty { padding: 16px 12px; font-size: 12.5px; }

  .public-id { margin-block-start: 18px; color: var(--planner-text-muted); font-size: 12px; }
  .public-id summary { inline-size: fit-content; min-block-size: 32px; display: flex; align-items: center; }
  .public-id input { margin-block-start: 6px; inline-size: min(100%, 24rem); font-family: ui-monospace, monospace; font-size: 12px; }

  @container (max-width: 40rem) {
    .projectgrid { grid-template-columns: minmax(0, 1fr); }
    .toolbar-end { margin-inline-start: 0; }
  }
  @media (max-width: 50rem) {
    .ghost, .segmented button, .lane-select, .public-id summary { min-block-size: 44px; }
    .ghost { padding-inline: 12px; font-size: 12.5px; }
    .segmented button { padding-inline: 13px; font-size: 12.5px; }
    .ptask { padding: 12px 13px; min-block-size: 52px; }
    .ptask .ptask-title { min-block-size: 28px; font-size: 14px; }
    .project-card { padding: 14px; }
  }
</style>
