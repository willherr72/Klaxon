<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference, type FunctionArgs, type FunctionReference, type FunctionReturnType } from 'convex/server';
  import { boardMutations } from '../board/board-contract';
  import { errorCode, titleLimit } from '../contracts';
  import { addDays, localDate, queries } from '../overview/queries';
  import { backLayer } from '../ui/back-layer.svelte';
  import Icon from '../ui/Icon.svelte';
  import Toast from '../ui/Toast.svelte';
  import { watchQuery } from '../watch-query';
  import { projectsApi, type Command, type LanePage, type Page, type Project, type ProjectArea, type ProjectTask } from './contracts';
  import '../ui/phone-pages.css';

  /** The phone Projects page, from the approved artboard: projects by area, and one project's open tasks. */
  let { client, workspaceId, connectionCount, disabled = false, onOpenTask, onDirtyChange, onUnauthenticated, onWorkspaceUnavailable }: {
    client: ConvexClient; workspaceId: string; connectionCount?: number; disabled?: boolean;
    onOpenTask: (publicId: string) => void;
    /** True while a form holds text that is not saved yet. */
    onDirtyChange?: (dirty: boolean) => void;
    onUnauthenticated: () => void; onWorkspaceUnavailable: () => void;
  } = $props();

  type Filter = 'all' | ProjectArea;
  /** A task as tasks:list returns it; the shared type names only the fields the desktop page reads. */
  type Row = ProjectTask & { plannedDate?: string; waitingPerson?: string };
  /** The largest page the server returns. */
  const pageRows = 50;
  /** tasks:apply for a new task in a project; the Board's command type has no project field. */
  const createTask = makeFunctionReference<'mutation', { workspaceId: string; operationId: string;
    command: { kind: 'task.create'; publicId: string; title: string; status: 'ready'; projectId: string } }>('tasks:apply');
  const filters = [['all', 'All'], ['work', 'Work'], ['personal', 'Personal']] as const;
  const areas = [['work', 'Work'], ['personal', 'Personal']] as const;
  const statusGroups = [['in_progress', 'In progress'], ['ready', 'Ready'], ['waiting', 'Waiting'], ['inbox', 'Inbox']] as const;

  let filter = $state<Filter>('all');
  /** One cursor per loaded page of projects; Show more adds the next. */
  let projectCursors = $state<(string | null)[]>([null]);
  const projectPages = new SvelteMap<number, Page<Project>>();
  /** Pages of tasks by `projectId/page`. Every listed project has page 0, for its counts and its cards. */
  const taskPages = new SvelteMap<string, Page<Row>>();
  /** The open project's `_id`, and the cursors of the task pages loaded for it after the first. */
  let openId = $state<string>();
  let taskCursors = $state<string[]>([]);
  let lanes = $state.raw<{ projectId: string; value: LanePage }>();
  let timezone = $state('');
  let now = $state(Date.now());
  /** Text typed into Add task, kept per project so going back to the list does not lose it. */
  let drafts = $state<Record<string, string>>({});
  let sheetMode = $state<'create' | 'options'>();
  let newName = $state('');
  let newArea = $state<ProjectArea>('work');
  let editName = $state('');
  let confirming = $state(false);
  let sheetError = $state('');
  let errors = $state<Record<string, string>>({});
  let busy = $state<string>();
  let toast = $state<{ message: string; tone?: 'error'; key: number }>();
  let toastKey = 0;
  let denied = false;
  let root = $state<HTMLElement>();
  let heading = $state<HTMLHeadingElement>();
  let sheet = $state<HTMLDialogElement>();
  let nameInput = $state<HTMLInputElement>();
  let archiveButton = $state<HTMLButtonElement>();
  let confirmButton = $state<HTMLButtonElement>();
  let opener: HTMLElement | undefined;

  const offline = $derived(connectionCount === undefined);
  const locked = $derived(disabled || offline);
  const today = $derived(timezone ? localDate(now, timezone) : '');
  const monthDay = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'short', day: 'numeric' });

  onMount(() => {
    const timer = window.setInterval(() => { now = Date.now(); }, 60_000);
    return () => window.clearInterval(timer);
  });

  function notify(message: string, tone: 'error' | undefined = undefined) {
    toast = { message, tone, key: ++toastKey };
  }

  function refuse(error: unknown) {
    const code = errorCode(error);
    if (code === 'UNAUTHENTICATED') onUnauthenticated();
    else if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') onWorkspaceUnavailable();
    else return false;
    return true;
  }

  function watch<Query extends FunctionReference<'query'>>(query: Query, args: FunctionArgs<Query>, where: string | undefined,
    receive: (value: FunctionReturnType<Query>) => void, label = '') {
    let active = true;
    const stop = watchQuery(client, query, args, value => {
      if (!active || denied) return;
      if (where) delete errors[where];
      receive(value);
    }, error => {
      if (!active || denied) return;
      if (refuse(error)) denied = true;
      else if (where) errors[where] = `Could not load ${label}.`;
    });
    return () => { active = false; stop(); };
  }

  /** Keeps one subscription per key: a new key starts one and a missing key stops its own, so the rest are not restarted. */
  function keep(live: Map<string, () => void>, wanted: Map<string, () => () => void>) {
    for (const [key, stop] of live) {
      if (wanted.has(key)) continue;
      stop();
      live.delete(key);
    }
    untrack(() => { for (const [key, start] of wanted) if (!live.has(key)) live.set(key, start()); });
  }

  const projectWatches = new Map<string, () => void>();
  const taskWatches = new Map<string, () => void>();
  onDestroy(() => {
    for (const stop of [...projectWatches.values(), ...taskWatches.values()]) stop();
    onDirtyChange?.(false);
  });

  // A planner without a time zone still lists tasks; their dates then show as "Dec 9" only.
  $effect(() => watch(queries.preferences, { workspaceId }, undefined, value => { timezone = value.timezone; }));

  $effect(() => {
    keep(projectWatches, new Map(projectCursors.map((cursor, index) => [`${workspaceId}/${index}/${cursor}`, () =>
      watch(projectsApi.projects, { workspaceId, paginationOpts: { cursor, numItems: pageRows } }, 'projects',
        value => { projectPages.set(index, value); }, 'projects')])));
  });

  const loaded = $derived(projectPages.has(0));
  /** Every loaded project that is not archived, in the server's order. */
  const projects = $derived.by(() => {
    const rows = projectCursors.flatMap((_, index) => projectPages.get(index)?.page ?? []);
    // Pages are read at different moments, so a project that moved between them can appear twice.
    return [...new Map(rows.map(project => [project._id, project])).values()].filter(project => project.archivedAt === undefined);
  });
  const lastProjectPage = $derived(projectPages.get(projectCursors.length - 1));
  const loadingProjects = $derived(loaded && !lastProjectPage);
  const moreProjects = $derived(loadingProjects || (lastProjectPage !== undefined && !lastProjectPage.isDone));
  const projectCount = $derived(!projects.length ? 'No projects'
    : `${projects.length}${moreProjects ? '+' : ''} ${projects.length === 1 ? 'project' : 'projects'}`);

  function areaOf(project: Project): Filter {
    const area = project.area?.trim().toLowerCase();
    return area === 'work' || area === 'personal' ? area : 'all';
  }

  /** Work, then Personal, then projects in neither area under Other. */
  const groups = $derived(([['work', 'Work'], ['personal', 'Personal'], ['all', 'Other']] as const)
    .filter(([area]) => filter === 'all' || filter === area)
    .map(([area, label]) => ({ label, items: projects.filter(project => areaOf(project) === area) }))
    .filter(group => group.items.length));
  const selected = $derived(projects.find(project => project._id === openId));
  const selectedId = $derived(selected?._id);

  $effect(() => {
    const page = (projectId: string, index: number, cursor: string | null): [string, () => () => void] => {
      const slot = `${projectId}/${index}`;
      return [`${workspaceId}/${slot}/${cursor}`, () => {
        const stop = watch(projectsApi.tasks, { workspaceId, filter: { kind: 'project', projectId }, paginationOpts: { cursor, numItems: pageRows } },
          `tasks/${projectId}`, value => { taskPages.set(slot, value); }, 'this project’s tasks');
        return () => { stop(); taskPages.delete(slot); };
      }];
    };
    const projectId = selectedId;
    keep(taskWatches, new Map([...projects.map(project => page(project._id, 0, null)),
      ...(projectId ? taskCursors.map((cursor, index) => page(projectId, index + 1, cursor)) : [])]));
  });

  $effect(() => {
    const projectId = selectedId;
    if (!projectId) return;
    return watch(projectsApi.lanes, { workspaceId, projectId }, 'lanes', value => { lanes = { projectId, value }; }, 'lanes');
  });

  // A project archived on another device closes, along with its options.
  $effect(() => {
    if (!openId || !loaded || selected) return;
    openId = undefined;
    taskCursors = [];
    if (sheetMode === 'options') sheet?.close();
  });

  /** The loaded tasks of a project, and whether the server has more of them. */
  function tasksOf(projectId: string) {
    let page = taskPages.get(`${projectId}/0`);
    if (!page) return undefined;
    const rows: Row[] = [];
    let pages = 0;
    let last = page;
    while (page) {
      rows.push(...page.page);
      last = page;
      page = taskPages.get(`${projectId}/${++pages}`);
    }
    const open = [...new Map(rows.map(task => [task.publicId, task])).values()]
      .filter(task => task.status !== 'done' && task.status !== 'archived');
    return { open, waiting: open.filter(task => task.status === 'waiting').length, pages, more: !last.isDone, next: last.continueCursor };
  }

  /** "6 open · 1 waiting". Empty until the tasks have loaded; a lower bound when the project has more tasks than are loaded. */
  function countLine(projectId: string) {
    const tasks = tasksOf(projectId);
    if (!tasks) return '';
    const plus = tasks.more ? '+' : '';
    if (!tasks.open.length) return tasks.more ? `Nothing open in the first ${tasks.pages * pageRows}` : 'Nothing open';
    return `${tasks.open.length}${plus} open${tasks.waiting ? ` · ${tasks.waiting}${plus} waiting` : ''}`;
  }

  /** The area as the owner wrote it, for projects outside Work and Personal. */
  function areaLabel(project: Project) {
    const area = areaOf(project);
    return area === 'work' ? 'Work' : area === 'personal' ? 'Personal' : project.area?.trim() ?? '';
  }

  const initial = (name: string) => [...name.trim()][0]?.toUpperCase() ?? '?';
  const openTasks = $derived(selectedId ? tasksOf(selectedId) : undefined);
  const openLanes = $derived(lanes && lanes.projectId === selectedId ? lanes.value.lanes : undefined);
  /** Cards wait for the lanes, so they do not regroup a moment after they appear. */
  const tasksReady = $derived(openTasks !== undefined && (openLanes !== undefined || Boolean(errors.lanes)));
  const loadingTasks = $derived(openTasks !== undefined && openTasks.pages <= taskCursors.length);
  const taskGroups = $derived.by(() => {
    const rows = openTasks?.open ?? [];
    const known = openLanes ?? [];
    const sections = known.length ? [
      { key: 'none', label: 'No lane', items: rows.filter(task => !task.laneId) },
      ...known.map(lane => ({ key: lane._id, label: lane.name, items: rows.filter(task => task.laneId === lane._id) })),
      // Only the first lanes of a large board are listed; the rest of its tasks stay reachable here.
      { key: 'other', label: 'Other lanes', items: rows.filter(task => task.laneId && !known.some(lane => lane._id === task.laneId)) },
    ] : statusGroups.map(([status, label]) => ({ key: status, label, items: rows.filter(task => task.status === status) }));
    return sections.filter(section => section.items.length);
  });

  function dayLabel(date: string) {
    if (today && date === today) return 'Today';
    if (today && date === addDays(today, 1)) return 'Tomorrow';
    return monthDay.format(new Date(date + 'T12:00:00Z'));
  }

  // Only what is on screen counts. Text left in another project's Add task field is kept for when that project is
  // opened again, but it is not shown on the list, so it must not hold back leaving the page.
  const dirty = $derived(Boolean(selectedId && drafts[selectedId]?.trim())
    || (sheetMode === 'create' && Boolean(newName.trim()))
    || (sheetMode === 'options' && selected !== undefined && editName.trim() !== selected.name));
  $effect(() => {
    const value = dirty;
    untrack(() => onDirtyChange?.(value));
  });

  function openProject(project: Project) {
    openId = project._id;
    taskCursors = [];
    void tick().then(() => heading?.focus());
  }

  // The back button closes the sheet, then the open project, before it leaves Projects.
  // A task drawer over the page takes the back button first.
  backLayer(() => openId !== undefined && !disabled, back);
  backLayer(() => sheetMode !== undefined && !disabled, () => sheet?.close());

  /** Returns to the list and puts focus back on the card of the project that was open. */
  function back() {
    const previous = openId;
    openId = undefined;
    taskCursors = [];
    void tick().then(() => {
      const card = previous ? root?.querySelector<HTMLElement>(`[data-project="${CSS.escape(previous)}"]`) : undefined;
      (card ?? heading)?.focus();
    });
  }

  /** Run one write at a time. A failure shows in the open sheet, or as a toast when none is open. */
  async function send(what: string, run: () => Promise<unknown>, failed: string) {
    if (locked || busy) return false;
    busy = what;
    sheetError = '';
    try {
      await run();
      return true;
    } catch (error) {
      if (refuse(error)) return false;
      const code = errorCode(error);
      const message = code === 'REVISION_CONFLICT' || code === 'NOT_FOUND' || code === 'INVALID_STATE'
        ? 'This changed on another device. Try again.' : failed;
      if (sheetMode) sheetError = message;
      else notify(message, 'error');
      return false;
    } finally {
      busy = undefined;
    }
  }

  const change = (command: Command) => client.mutation(projectsApi.change, { workspaceId, operationId: crypto.randomUUID(), command });

  async function complete(task: Row) {
    const done = await send(task.publicId, () => client.mutation(boardMutations.apply, { workspaceId, operationId: crypto.randomUUID(),
      command: { kind: 'task.update', publicId: task.publicId, expectedRevision: task.revision, patch: { status: 'done' } } }),
      `Could not complete “${task.title}”.`);
    if (done) notify(`Completed “${task.title}”`);
  }

  /** Adds a ready task to the open project. The field keeps focus, for adding several in a row. */
  async function addTask() {
    const projectId = selectedId;
    const title = projectId ? (drafts[projectId] ?? '').trim() : '';
    if (!projectId || !title) return;
    const added = await send('add', () => client.mutation(createTask, { workspaceId, operationId: crypto.randomUUID(),
      command: { kind: 'task.create', publicId: crypto.randomUUID(), title, status: 'ready', projectId } }), 'Could not add the task.');
    if (added && (drafts[projectId] ?? '').trim() === title) drafts[projectId] = '';
  }

  async function createProject() {
    const name = newName.trim();
    if (!name) return;
    const area = newArea;
    const created = await send('project', () => change({ kind: 'project.create', publicId: crypto.randomUUID(), name,
      area: area === 'work' ? 'Work' : 'Personal' }), 'Could not create the project.');
    if (!created) return;
    // Show the new project even when the list was filtered to the other area.
    if (filter !== 'all' && filter !== area) filter = 'all';
    sheet?.close();
    notify(`Created “${name}”`);
  }

  async function rename() {
    const project = selected;
    const name = editName.trim();
    if (!project || !name || name === project.name) return;
    const saved = await send('project', () => change({ kind: 'project.update', publicId: project.publicId,
      expectedRevision: project.revision, patch: { name } }), 'Could not rename the project.');
    if (!saved) return;
    sheet?.close();
    notify(`Renamed to “${name}”`);
  }

  async function moveTo(area: ProjectArea) {
    const project = selected;
    if (!project || areaOf(project) === area) return;
    const label = area === 'work' ? 'Work' : 'Personal';
    const saved = await send('project', () => change({ kind: 'project.update', publicId: project.publicId,
      expectedRevision: project.revision, patch: { area: label } }), 'Could not change the area.');
    if (!saved) return;
    sheet?.close();
    notify(`Moved “${project.name}” to ${label}`);
  }

  async function archive() {
    const project = selected;
    if (!project) return;
    const archived = await send('project', () => change({ kind: 'project.archive', publicId: project.publicId,
      expectedRevision: project.revision }), 'Could not archive the project.');
    if (!archived) return;
    openId = undefined;
    taskCursors = [];
    sheet?.close();
    notify(`Archived “${project.name}”`);
  }

  $effect(() => {
    if (!sheet) return;
    if (sheetMode && !sheet.open) sheet.showModal();
    else if (!sheetMode && sheet.open) sheet.close();
  });

  /** Opens the sheet. Focus returns to the control that asked when it closes. */
  function showSheet(mode: 'create' | 'options') {
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    newName = '';
    newArea = filter === 'personal' ? 'personal' : 'work';
    editName = selected?.name ?? '';
    confirming = false;
    sheetError = '';
    sheetMode = mode;
    if (mode === 'create') void tick().then(() => nameInput?.focus());
  }

  /** Closing discards what was typed. If the opener is gone, as after archiving, focus goes to the page title. */
  function sheetClosed() {
    const asked = opener;
    opener = undefined;
    sheetMode = undefined;
    newName = '';
    editName = '';
    confirming = false;
    void tick().then(() => (asked?.isConnected ? asked : heading)?.focus());
  }

  /** A tap on the backdrop lands on the dialog element itself, outside its content box. */
  function sheetClick(event: MouseEvent) {
    if (event.target !== sheet) return;
    const box = sheet.getBoundingClientRect();
    if (event.clientY < box.top || event.clientY > box.bottom || event.clientX < box.left || event.clientX > box.right) sheet.close();
  }

  function askArchive(ask: boolean) {
    confirming = ask;
    void tick().then(() => (ask ? confirmButton : archiveButton)?.focus());
  }
</script>

<section class="kp projects" aria-labelledby="projects-heading" bind:this={root}>
  {#if selected}
    {@const project = selected}
    {@const summary = [areaLabel(project), countLine(project._id)].filter(Boolean).join(' · ')}
    <div class="kp-back projects-top">
      <button class="kp-iconbtn" aria-label="Back to Projects" onclick={back}><Icon name="left" /></button>
      <span class="projects-crumb" aria-hidden="true">Projects</span>
      <button class="kp-iconbtn projects-more" aria-label="Project options" aria-haspopup="dialog" disabled={locked}
        onclick={() => showSheet('options')}><Icon name="more" /></button>
    </div>
    <header class="kp-head projects-name">
      <div class="kp-title">
        <h1 id="projects-heading" tabindex="-1" bind:this={heading}>{project.name}</h1>
        <p>{summary || ' '}</p>
      </div>
    </header>

    <form class="kp-add" onsubmit={event => { event.preventDefault(); void addTask(); }}>
      <Icon name="plus" />
      <input aria-label={`Add a task to ${project.name}`} placeholder="Add task" maxlength={titleLimit} autocomplete="off" enterkeyhint="done"
        bind:value={drafts[project._id]} disabled={locked} />
    </form>

    {#if errors[`tasks/${project._id}`]}<p class="kp-error" role="alert">{errors[`tasks/${project._id}`]}</p>{/if}
    {#if errors.lanes}<p class="kp-error" role="alert">{errors.lanes}</p>{/if}
    {#if !tasksReady || !openTasks}
      {#if !errors[`tasks/${project._id}`]}<p class="kp-empty" role="status">{offline ? 'Offline. Tasks load when you reconnect.' : 'Loading tasks…'}</p>{/if}
    {:else}
      {#if !taskGroups.length}<p class="kp-empty">No open tasks in this project.</p>{/if}
      {#each taskGroups as group (group.key)}
        <h2 class="kp-group">{group.label}</h2>
        <ul class="kp-list" aria-label={group.label}>
          {#each group.items as task (task.publicId)}
            <li class="kp-card">
              <div class="kp-card-row">
                <button class="kp-check" disabled={locked || busy === task.publicId} aria-label={`Mark “${task.title}” done`}
                  onclick={() => complete(task)}></button>
                <button class="kp-card-title" onclick={() => onOpenTask(task.publicId)}>{task.title}</button>
              </div>
              {#if task.plannedDate || task.status === 'in_progress' || task.status === 'waiting'}
                <div class="kp-meta">
                  {#if task.plannedDate}<span>{dayLabel(task.plannedDate)}</span>{/if}
                  {#if task.status === 'in_progress'}<span data-tone="progress">In progress</span>{/if}
                  {#if task.status === 'waiting'}<span data-tone="warning">{task.waitingPerson ? `Waiting on ${task.waitingPerson}` : 'Waiting'}</span>{/if}
                </div>
              {/if}
            </li>
          {/each}
        </ul>
      {/each}
      {#if openTasks.more}
        <!-- A long project lists its finished tasks too, so open ones can sit past the first page. -->
        <button class="kp-sm kp-more" disabled={offline || loadingTasks} onclick={() => { taskCursors.push(openTasks.next); }}>
          {loadingTasks ? 'Loading…' : 'Show more'}</button>
      {/if}
    {/if}
  {:else}
    <header class="kp-head">
      <div class="kp-title">
        <h1 id="projects-heading" tabindex="-1" bind:this={heading}>Projects</h1>
        <p>{loaded ? projectCount : ' '}</p>
      </div>
      <button class="kp-iconbtn" aria-label="New project" aria-haspopup="dialog" disabled={locked || !loaded}
        onclick={() => showSheet('create')}><Icon name="plus" /></button>
    </header>
    <div class="kp-chips" role="group" aria-label="Area">
      {#each filters as [value, label] (value)}
        <button class="kp-chip" aria-pressed={filter === value} onclick={() => { filter = value; }}>{label}</button>
      {/each}
    </div>

    {#if errors.projects}<p class="kp-error" role="alert">{errors.projects}</p>{/if}
    {#if !loaded}
      {#if !errors.projects}<p class="kp-empty" role="status">{offline ? 'Offline. Projects load when you reconnect.' : 'Loading projects…'}</p>{/if}
    {:else}
      {#if !projects.length}
        <p class="kp-empty">No projects yet.</p>
      {:else if !groups.length}
        <p class="kp-empty">No {filter === 'work' ? 'Work' : 'Personal'} projects.</p>
      {/if}
      {#each groups as group (group.label)}
        <h2 class="kp-group">{group.label}</h2>
        <ul class="kp-list" aria-label={group.label}>
          {#each group.items as project (project._id)}
            <li>
              <button class="kp-nav" data-project={project._id} onclick={() => openProject(project)}>
                <span class="kp-mark" aria-hidden="true">{initial(project.name)}</span>
                <span class="kp-nav-text">{project.name} <span class="kp-sub">{countLine(project._id) || ' '}</span></span>
                <Icon name="right" />
              </button>
            </li>
          {/each}
        </ul>
      {/each}
      {#if moreProjects}
        <button class="kp-sm kp-more" disabled={offline || loadingProjects}
          onclick={() => { if (lastProjectPage) projectCursors.push(lastProjectPage.continueCursor); }}>{loadingProjects ? 'Loading…' : 'Show more'}</button>
      {/if}
    {/if}
  {/if}

  <!-- One sheet for both forms. A backdrop tap, Escape or Close dismisses it. -->
  <dialog class="kp-sheet" bind:this={sheet} aria-labelledby="projects-sheet-title" onclose={sheetClosed} onclick={sheetClick}>
    <span class="kp-sheet-grab" aria-hidden="true"></span>
    <div class="kp-sheet-head">
      <h2 id="projects-sheet-title">{sheetMode === 'options' ? 'Project options' : 'New project'}</h2>
      <button class="kp-iconbtn" aria-label="Close" onclick={() => sheet?.close()}><Icon name="close" /></button>
    </div>
    <div class="kp-sheet-body">
      {#if sheetError}<p class="kp-error" role="alert">{sheetError}</p>{/if}
      {#if sheetMode === 'create'}
        <form class="projects-form" onsubmit={event => { event.preventDefault(); void createProject(); }}>
          <label class="projects-field"><span class="projects-label">Name</span>
            <input bind:this={nameInput} bind:value={newName} maxlength={titleLimit} required autocomplete="off" disabled={locked} /></label>
          <div class="projects-field">
            <span class="projects-label" id="projects-new-area">Area</span>
            <div class="kp-chips" role="group" aria-labelledby="projects-new-area">
              {#each areas as [value, label] (value)}
                <button type="button" class="kp-chip" aria-pressed={newArea === value} onclick={() => { newArea = value; }}>{label}</button>
              {/each}
            </div>
          </div>
          <button class="kp-sm kp-sm-primary projects-submit" disabled={locked || Boolean(busy) || !newName.trim()}>Create</button>
        </form>
      {:else if sheetMode === 'options' && selected}
        {@const project = selected}
        <form class="projects-rename" onsubmit={event => { event.preventDefault(); void rename(); }}>
          <label class="projects-field"><span class="projects-label">Name</span>
            <input bind:value={editName} maxlength={titleLimit} required autocomplete="off" disabled={locked} /></label>
          <button class="kp-sm kp-sm-primary" disabled={locked || Boolean(busy) || !editName.trim() || editName.trim() === project.name}>Save</button>
        </form>
        <div class="projects-field">
          <span class="projects-label" id="projects-edit-area">Area</span>
          <div class="kp-chips" role="group" aria-labelledby="projects-edit-area">
            {#each areas as [value, label] (value)}
              <button class="kp-chip" aria-pressed={areaOf(project) === value} disabled={locked || Boolean(busy)}
                onclick={() => moveTo(value)}>{label}</button>
            {/each}
          </div>
        </div>
        {#if confirming}
          <div class="projects-confirm">
            <p id="projects-archive-note">Archive “{project.name}”? It leaves this list. Its tasks are kept.</p>
            <div class="projects-actions">
              <button class="kp-sm projects-danger" aria-describedby="projects-archive-note" bind:this={confirmButton}
                disabled={locked || Boolean(busy)} onclick={archive}>Archive</button>
              <button class="kp-sm" onclick={() => askArchive(false)}>Cancel</button>
            </div>
          </div>
        {:else}
          <button class="kp-sm projects-archive" bind:this={archiveButton} disabled={locked || Boolean(busy)}
            onclick={() => askArchive(true)}>Archive project</button>
        {/if}
      {/if}
    </div>
  </dialog>

  {#if toast}
    {#key toast.key}
      <Toast message={toast.message} tone={toast.tone} onDismiss={() => { toast = undefined; }} />
    {/key}
  {/if}
</section>

<style>
  /* The artboard's card shadow. light-dark() takes colors only, so each theme's own layer is transparent in the other theme. */
  .projects { --kp-shadow: 0 0 0 1px light-dark(rgb(16 24 40 / 0.05), rgb(255 255 255 / 0.06)), 0 1px 3px light-dark(rgb(16 24 40 / 0.1), transparent),
    0 1px 2px light-dark(transparent, rgb(0 0 0 / 0.6)); }
  /* The back row reaches 4px from both screen edges, as drawn: the shell pads the page by 16px. */
  .projects-top { margin-inline-end: -12px; }
  .projects-crumb { flex: 1; min-inline-size: 0; }
  .projects-name { margin-block-start: -4px; margin-inline-end: 0; }
  .projects-name h1 { overflow-wrap: anywhere; }
  /* The shared reset for controls inside .kp (inherit font and colour) outranks the one-class rules for these two, so
     the card title would be 14px and the back row's buttons muted like its label. */
  .projects .kp-card-title { font-size: 15px; line-height: 22px; }
  .projects-top .kp-iconbtn:not(:disabled) { color: var(--planner-text); }
  /* The artboard draws the three dots at 20px and heavier than the shared icon, and the plus with a 2px stroke. */
  .projects .projects-more :global(.k-icon) { inline-size: 20px; block-size: 20px; stroke-width: 5; }
  .projects .kp-add :global(.k-icon) { stroke-width: 2; }
  /* A text field sets its line 1px lower than a label; the padding lifts the placeholder back onto the artboard's baseline. */
  .projects .kp-add input { padding-block-end: 2px; }
  .projects .kp-add input:disabled { border: 0; background: transparent; }
  .kp-nav-text { overflow-wrap: anywhere; }

  .projects-form, .projects-confirm { display: flex; flex-direction: column; gap: 12px; }
  .projects-rename { display: flex; align-items: flex-end; gap: 8px; }
  .projects-rename .projects-field { flex: 1; min-inline-size: 0; }
  .projects-rename .kp-sm { margin-block-end: 4px; }
  .projects-field { display: flex; flex-direction: column; gap: 6px; }
  .projects-label { color: var(--planner-text-muted); font-size: 12px; font-weight: 600; letter-spacing: 0.02em; }
  .projects-field input { box-sizing: border-box; inline-size: 100%; block-size: 44px; min-block-size: 44px; padding: 0 12px;
    border: 1px solid var(--planner-border); border-radius: 8px; background: transparent; }
  .projects-submit, .projects-archive { align-self: flex-start; }
  .projects-confirm p { margin: 0; }
  .projects-actions { display: flex; gap: 8px; }
  /* The shell draws disabled buttons at full strength, which would leave an unusable Save looking ready. */
  .projects .kp-sm-primary:disabled { opacity: 0.55; }
  .projects .projects-danger { border-color: var(--planner-error); color: var(--planner-error); }
</style>
