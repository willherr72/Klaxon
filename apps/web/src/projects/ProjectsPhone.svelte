<script lang="ts">
  import QuickButton from '../quick-edit/QuickButton.svelte';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference, type FunctionArgs, type FunctionReference, type FunctionReturnType } from 'convex/server';
  import { completionUndo, keyboardFocus, type UndoNotice } from '../activity/task-undo.svelte';
  import { boardMutations, readPreference, writePreference } from '../board/board-contract';
  import { editableStatuses, errorCode, taskStatuses, titleLimit, type TaskStatus } from '../contracts';
  import { recoverDraft } from '../draft-recovery';
  import { addDays, localDate, queries } from '../overview/queries';
  import { workstreamOf } from './workstreams';
  import ProjectTimeline from './ProjectTimeline.svelte';
  import StatusMark from '../planner-shell/StatusMark.svelte';
  import AutoLoadMore from '../ui/AutoLoadMore.svelte';
  import { backLayer } from '../ui/back-layer.svelte';
  import BottomComposer from '../ui/BottomComposer.svelte';
  import Icon from '../ui/Icon.svelte';
  import { swipeViews } from '../ui/swipe-views';
  import Toast from '../ui/Toast.svelte';
  import ViewTabs, { viewTabId } from '../ui/ViewTabs.svelte';
  import { watchQuery } from '../watch-query';
  import { projectsApi, type LanePage, type Page, type Project, type ProjectArea, type ProjectTask } from './contracts';
  import '../ui/phone-pages.css';

  /**
   * The Projects page at every width, from the approved artboard: projects by area, and one project's open tasks.
   * A phone shows it edge to edge; a computer shows it in a centred column with its sheet as a dialog.
   */
  let { client, workspaceId, connectionCount, disabled = false, onOpenTask, onDirtyChange, onUnauthenticated, onWorkspaceUnavailable }: {
    client: ConvexClient; workspaceId: string;
    /** The live connection's number, or nothing while offline. Reads confirmed on an earlier connection are not acted on. */
    connectionCount?: number; disabled?: boolean;
    onOpenTask: (publicId: string) => void;
    /** True while a form holds text that is not saved yet, or a change waits to be retried. */
    onDirtyChange?: (dirty: boolean) => void;
    onUnauthenticated: () => void; onWorkspaceUnavailable: () => void;
  } = $props();

  /** The view of the list: every area, Work, Personal, or an area of the owner's own as `area:<name in lower case>`. */
  type Filter = 'all' | ProjectArea | `area:${string}`;
  /** Where a new project goes: one of the two named areas, or an area of the owner's own (or none). */
  type AreaChoice = ProjectArea | 'other';
  /** A task as tasks:list returns it; the shared type names only the fields every page reads. */
  type Row = ProjectTask & { plannedDate?: string; waitingPerson?: string; repeat?: string; repeatSuccessorPublicId?: string };
  type Layout = 'list' | 'board' | 'timeline';
  /** The largest page the server returns. */
  const pageRows = 50;
  /** tasks:apply for a new task in a project; the Board's command type has no project field. */
  const createTask = makeFunctionReference<'mutation', { workspaceId: string; operationId: string;
    command: { kind: 'task.create'; publicId: string; title: string; status: 'ready'; projectId: string } }>('tasks:apply');
  /**
   * One change, with everything it sends decided before the first try. A reply that never arrives leaves the change
   * unconfirmed; trying again sends the same operation, which the workspace applies once.
   */
  type Write =
    | { fn: 'change'; args: FunctionArgs<typeof projectsApi.change> }
    | { fn: 'lane'; args: FunctionArgs<typeof projectsApi.createLane> }
    | { fn: 'complete'; args: FunctionArgs<typeof boardMutations.apply> }
    | { fn: 'add'; args: FunctionArgs<typeof createTask> };
  type Attempt = {
    write: Write;
    /** What is being changed, for the control that waits on it. */
    what: string;
    /** Said when it is saved, and when the workspace refuses it. */
    done?: string; failed: string;
    /** The task this completes, so the message can offer Undo. Completing a repeating task adds its next occurrence. */
    completed?: { publicId: string; title: string; addedNext: boolean };
    /** What follows a saved change: which form to clear, whether to leave the sheet or the project. */
    then?: { close?: true; leave?: true; showArea?: Filter; clearTask?: { projectId: string; title: string }; clearLane?: true; clearWorkstream?: true;
      focusMove?: string };
  };
  const areas = [['work', 'Work'], ['personal', 'Personal']] as const;
  const openStatuses = editableStatuses.filter(status => status !== 'done');
  type TaskGroup = { key: string; label: string; items: Row[]; status?: TaskStatus; lane?: true };
  const desktopQuery = '(min-width: 50.01rem)';

  let filter = $state<Filter>('all');
  /** One cursor per loaded page of projects; scrolling to the end of the list adds the next. */
  let projectCursors = $state<(string | null)[]>([null]);
  const projectPages = new SvelteMap<number, Page<Project>>();
  /** Pages of tasks by `projectId/page`. Every listed project has page 0, for its counts and its cards. */
  const taskPages = new SvelteMap<string, Page<Row>>();
  /** When each read was last confirmed, and on which connection. */
  const stamps = new SvelteMap<string, { at: number; connection: number }>();
  /** The open project's `_id`, and the cursors of the task pages loaded for it after the first. */
  let openId = $state<string>();
  let taskCursors = $state<string[]>([]);
  let lanes = $state.raw<{ projectId: string; value: LanePage }>();
  let timezone = $state('');
  let now = $state(Date.now());
  /** Text typed into Add task, kept per project so going back to the list does not lose it. */
  let drafts = $state<Record<string, string>>({});
  let sheetMode = $state<'create' | 'options'>();
  let addingTask = $state(false);
  let newName = $state('');
  let newArea = $state<AreaChoice>('work');
  let newAreaName = $state('');
  let editName = $state('');
  /** The options sheet's own area field is showing, for an area that is neither Work nor Personal. */
  let editOther = $state(false);
  let editAreaName = $state('');
  let laneName = $state('');
  let streamName = $state('');
  let confirming = $state(false);
  let sheetError = $state('');
  let errors = $state<Record<string, string>>({});
  let busy = $state<string>();
  /** A change whose reply never arrived. Nothing else is sent until it is retried or let go. */
  let unconfirmed = $state.raw<Attempt>();
  /** The change being sent. If the session ends before its reply, it comes back after signing in as one to retry. */
  let inFlight = $state.raw<Attempt>();
  let showArchived = $state(false);
  let showFinished = $state(false);
  let wide = $state(typeof window !== 'undefined' && window.matchMedia(desktopQuery).matches);
  let toast = $state.raw<UndoNotice & { key: number }>();
  let toastKey = 0;
  /** The workspace refused a read. Everything it had shown is withdrawn until a fresh read succeeds. */
  let denied = $state(false);
  /** Raised to read everything again. */
  let round = $state(0);
  /** Raised when access is refused, so a reply from before the refusal changes nothing. */
  let access = 0;
  let alive = true;
  let root = $state<HTMLElement>();
  let listPanel = $state<HTMLElement>();
  let heading = $state<HTMLHeadingElement>();
  let sheet = $state<HTMLDialogElement>();
  let taskInput = $state<HTMLInputElement>();
  let nameInput = $state<HTMLInputElement>();
  let streamInput = $state<HTMLInputElement>();
  let laneInput = $state<HTMLInputElement>();
  let archiveButton = $state<HTMLButtonElement>();
  let confirmButton = $state<HTMLButtonElement>();
  let opener: HTMLElement | undefined;

  const offline = $derived(connectionCount === undefined);
  const today = $derived(timezone ? localDate(now, timezone) : '');
  const monthDay = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'short', day: 'numeric' });
  const clockTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

  onMount(() => {
    const timer = window.setInterval(() => { now = Date.now(); }, 60_000);
    const media = window.matchMedia(desktopQuery);
    const resized = () => { wide = media.matches; };
    media.addEventListener('change', resized);
    return () => {
      window.clearInterval(timer);
      media.removeEventListener('change', resized);
    };
  });

  function show(notice: UndoNotice) {
    toast = { ...notice, key: ++toastKey };
  }
  const notify = (message: string, tone: 'error' | undefined = undefined) => show({ message, tone });

  /** A read is current when the workspace confirmed it on the connection that is open now. */
  function current(name: string) {
    return connectionCount !== undefined && stamps.get(name)?.connection === connectionCount && !errors[name];
  }

  /** Withdraws the page when the workspace refuses it: what was shown, what was typed and what waited to be retried. */
  function deny() {
    access++;
    denied = true;
    projectPages.clear();
    taskPages.clear();
    stamps.clear();
    lanes = undefined;
    openId = undefined;
    taskCursors = [];
    projectCursors = [null];
    drafts = {};
    unconfirmed = undefined;
    inFlight = undefined;
    busy = undefined;
    errors = { projects: 'Could not load projects.' };
    if (sheet?.open) sheet.close();
    onWorkspaceUnavailable();
  }

  function refuse(error: unknown) {
    const code = errorCode(error);
    if (code === 'UNAUTHENTICATED') onUnauthenticated();
    else if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') deny();
    else return false;
    return true;
  }

  /** Reads everything again after a failed read, or after the workspace refused the page. */
  function reload() {
    denied = false;
    errors = {};
    round++;
  }

  function watch<Query extends FunctionReference<'query'>>(query: Query, args: FunctionArgs<Query>, where: string | undefined,
    receive: (value: FunctionReturnType<Query>) => void, label = '', stamp: string | undefined = undefined) {
    let active = true;
    const granted = access;
    const live = () => active && alive && granted === access;
    const stop = watchQuery(client, query, args, value => {
      if (!live()) return;
      const socket = client.connectionState();
      // A reopened socket can replay what it held before it has asked the workspace again.
      if (!socket.isWebSocketConnected) return;
      if (where) delete errors[where];
      if (stamp) stamps.set(stamp, { at: Date.now(), connection: socket.connectionCount });
      receive(value);
    }, error => {
      if (!live() || refuse(error)) return;
      if (where) errors[where] = `Could not load ${label}.`;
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
    alive = false;
    for (const stop of [...projectWatches.values(), ...taskWatches.values()]) stop();
    onDirtyChange?.(false);
  });

  // A planner without a time zone still lists tasks; their dates then show as "Dec 9" only.
  $effect(() => {
    void round;
    if (denied) return;
    return watch(queries.preferences, { workspaceId }, undefined, value => { timezone = value.timezone; });
  });

  $effect(() => {
    const again = round;
    keep(projectWatches, new Map(denied ? [] : projectCursors.map((cursor, index) => [`${workspaceId}/${again}/${index}/${cursor}`, () =>
      watch(projectsApi.projects, { workspaceId, paginationOpts: { cursor, numItems: pageRows } }, 'projects',
        value => { projectPages.set(index, value); }, 'projects', index === 0 ? 'projects' : undefined)])));
  });

  const loaded = $derived(projectPages.has(0));
  /** Every loaded project, in the server's order. Pages are read at different moments, so one that moved can appear twice. */
  const everyProject = $derived([...new Map(projectCursors.flatMap((_, index) => projectPages.get(index)?.page ?? [])
    .map(project => [project._id, project])).values()]);
  const projects = $derived(everyProject.filter(project => project.archivedAt === undefined));
  const archivedProjects = $derived(everyProject.filter(project => project.archivedAt !== undefined));
  const lastProjectPage = $derived(projectPages.get(projectCursors.length - 1));
  const loadingProjects = $derived(loaded && !lastProjectPage);
  const moreProjects = $derived(loadingProjects || (lastProjectPage !== undefined && !lastProjectPage.isDone));
  const projectCount = $derived(!projects.length ? 'No projects'
    : `${projects.length}${moreProjects ? '+' : ''} ${projects.length === 1 ? 'project' : 'projects'}`);

  function areaOf(project: Project): Filter {
    const area = project.area?.trim().toLowerCase();
    return area === 'work' || area === 'personal' ? area : 'all';
  }

  /** The view a project belongs to besides All: Work, Personal, its own area, or none ('all') when it has no area. */
  function filterOf(project: Project): Filter {
    const area = areaOf(project);
    if (area !== 'all') return area;
    const own = project.area?.trim().toLowerCase();
    return own ? `area:${own}` : 'all';
  }

  /** The views: All, Work and Personal, then each area of the owner's own that a loaded project is in. */
  const tabs = $derived.by(() => {
    // Each area once, named as its first project writes it.
    const own: Record<string, string> = {};
    for (const project of everyProject) {
      const key = filterOf(project);
      if (key.startsWith('area:') && !(key in own)) own[key] = project.area?.trim() ?? '';
    }
    return [{ value: 'all' as Filter, label: 'All' }, { value: 'work' as Filter, label: 'Work' }, { value: 'personal' as Filter, label: 'Personal' },
      ...Object.entries(own).sort((a, b) => a[1].localeCompare(b[1])).map(([value, label]) => ({ value: value as Filter, label }))];
  });
  /** The chosen view, or All while the area it names has no loaded project. */
  const shown = $derived<Filter>(tabs.some(tab => tab.value === filter) ? filter : 'all');
  const shownLabel = $derived(tabs.find(tab => tab.value === shown)?.label ?? '');
  const matches = (project: Project) => shown === 'all' || filterOf(project) === shown;

  /** Work, then Personal, then projects in neither area under Other. An area of the owner's own is one group. */
  function byArea(list: Project[]) {
    if (shown.startsWith('area:')) return [{ label: shownLabel, items: list.filter(matches) }].filter(group => group.items.length);
    return ([['work', 'Work'], ['personal', 'Personal'], ['all', 'Other']] as const)
      .filter(([area]) => shown === 'all' || shown === area)
      .map(([area, label]) => ({ label, items: list.filter(project => areaOf(project) === area) }))
      .filter(group => group.items.length);
  }
  const groups = $derived(byArea(projects));
  const archivedShown = $derived(archivedProjects.filter(matches));
  /** The open project. An archived one stays open, to be read and restored. */
  const selected = $derived(everyProject.find(project => project._id === openId));
  const selectedId = $derived(selected?._id);
  const archived = $derived(selected?.archivedAt !== undefined);
  // Keep the old device-wide preference as the default until a project has its own choice.
  const defaultLayout = readPreference('klaxon.projects.layout', ['list', 'board'] as const, 'list');
  const layoutKey = $derived(`klaxon.projects.layout.${workspaceId}.${selectedId}`);
  let layout = $derived(readPreference<Layout>(layoutKey, ['list', 'board', 'timeline'], defaultLayout));
  const timeline = $derived(layout === 'timeline');

  $effect(() => {
    const again = round;
    const page = (projectId: string, index: number, cursor: string | null): [string, () => () => void] => {
      const slot = `${projectId}/${index}`;
      const name = `tasks/${projectId}`;
      return [`${workspaceId}/${again}/${slot}/${cursor}`, () => {
        const stop = watch(projectsApi.tasks, { workspaceId, filter: { kind: 'project', projectId }, paginationOpts: { cursor, numItems: pageRows } },
          name, value => { taskPages.set(slot, value); }, 'this project’s tasks', index === 0 ? name : undefined);
        return () => {
          stop();
          taskPages.delete(slot);
          if (index === 0) stamps.delete(name);
        };
      }];
    };
    const projectId = selectedId;
    // Archived projects are counted only when they are shown, or open.
    const listed = [...projects, ...(showArchived ? archivedProjects : [])];
    const counted = [...new Set([...listed.map(project => project._id), ...(projectId ? [projectId] : [])])];
    keep(taskWatches, new Map(denied ? [] : [...counted.map(id => page(id, 0, null)),
      ...(projectId ? taskCursors.map((cursor, index) => page(projectId, index + 1, cursor)) : [])]));
  });

  $effect(() => {
    void round;
    const projectId = selectedId;
    if (!projectId || denied) return;
    const stop = watch(projectsApi.lanes, { workspaceId, projectId }, 'lanes', value => { lanes = { projectId, value }; }, 'lanes', 'lanes');
    return () => {
      stop();
      stamps.delete('lanes');
      delete errors.lanes;
    };
  });

  // A project that is gone from the list closes, along with its options.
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
    const every = [...new Map(rows.map(task => [task.publicId, task])).values()];
    const open = every.filter(task => task.status !== 'done' && task.status !== 'archived');
    return { open, finished: every.filter(task => task.status === 'done' || task.status === 'archived'),
      waiting: open.filter(task => task.status === 'waiting').length, pages, more: !last.isDone, next: last.continueCursor };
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

  /** Under a project's name on the list: its own area when it has one outside Work and Personal, then its counts. */
  function listLine(project: Project) {
    return [areaOf(project) === 'all' ? areaLabel(project) : '', project.archivedAt === undefined ? '' : 'Archived', countLine(project._id)]
      .filter(Boolean).join(' · ');
  }

  const initial = (name: string) => [...name.trim()][0]?.toUpperCase() ?? '?';
  const openTasks = $derived(selectedId ? tasksOf(selectedId) : undefined);
  const openLanes = $derived(lanes && lanes.projectId === selectedId ? lanes.value.lanes : undefined);
  const lanesPartial = $derived(Boolean(lanes && lanes.projectId === selectedId && lanes.value.partial));
  // Imported workspace lanes can appear on every project, even when no task uses them.
  const groupingKey = $derived(`klaxon.projects.grouping.${workspaceId}.${selectedId}`);
  let grouping = $derived(readPreference(groupingKey, ['status', 'workstream', 'lanes'] as const, 'status'));
  const custom = $derived(grouping === 'lanes' && Boolean(openLanes?.length));
  const workstreams = $derived(selected?.workstreams ?? []);
  const hasStreams = $derived(Boolean(workstreams.length || openTasks?.open.some(task => workstreamOf(task))
    || openTasks?.finished.some(task => workstreamOf(task))));
  const byStream = $derived(grouping === 'workstream' && hasStreams);
  const newStream = $derived(streamName.trim().replace(/\s+/g, ' '));
  const streamProblem = $derived(newStream.toLowerCase() === 'unassigned' ? 'Unassigned is reserved for tasks without a workstream.'
    : workstreams.some(name => name.toLowerCase() === newStream.toLowerCase()) ? 'This workstream already exists.' : '');
  const tasksReady = $derived(grouping !== 'lanes' || openLanes !== undefined || Boolean(errors.lanes));
  const loadingTasks = $derived(openTasks !== undefined && openTasks.pages <= taskCursors.length);
  const board = $derived(Boolean(selectedId) && wide && layout === 'board');
  const taskGroups = $derived.by((): TaskGroup[] => {
    const rows = openTasks?.open ?? [];
    if (byStream) {
      const groups = new SvelteMap<string, TaskGroup>();
      for (const name of workstreams) groups.set(name.toLowerCase(), { key: name, label: name, items: [] });
      const unassigned: TaskGroup = { key: '', label: 'Unassigned', items: [] };
      for (const task of showFinished && openTasks ? [...rows, ...openTasks.finished] : rows) {
        const name = workstreamOf(task);
        const key = name.toLowerCase();
        if (!name || key === 'unassigned') { unassigned.items.push(task); continue; }
        if (!groups.has(key)) groups.set(key, { key: name, label: name, items: [] });
        groups.get(key)!.items.push(task);
      }
      const sections = [...groups.values()].filter(group => board || group.items.length);
      if (unassigned.items.length) sections.push(unassigned);
      return sections;
    }
    if (!custom) {
      const byStatus = (status: TaskStatus, tasks: Row[]) => ({
        key: status, status, label: taskStatuses[status], items: tasks.filter(task => task.status === status),
      });
      const groups = openStatuses.map(status => byStatus(status, rows)).filter(group => board || group.items.length);
      if (showFinished && openTasks) {
        for (const status of ['done', 'archived'] as const) {
          const group = byStatus(status, openTasks.finished);
          if (group.items.length) groups.push(group);
        }
      }
      return groups;
    }
    const known = openLanes ?? [];
    // Keep empty custom lanes visible, including ones that were just created.
    const sections: TaskGroup[] = [
      { key: 'none', label: 'No lane', items: rows.filter(task => !task.laneId) },
      ...known.map(lane => ({ key: lane._id, label: lane.name, items: rows.filter(task => task.laneId === lane._id), lane: true as const })),
      // Only the first lanes of a large board are listed; the rest of its tasks stay reachable here.
      { key: 'other', label: 'Other lanes', items: rows.filter(task => task.laneId && !known.some(lane => lane._id === task.laneId)) },
    ];
    return sections.filter(section => section.items.length || section.lane);
  });

  function dayLabel(date: string) {
    if (today && date === today) return 'Today';
    if (today && date === addDays(today, 1)) return 'Tomorrow';
    return monthDay.format(new Date(date + 'T12:00:00Z'));
  }

  const fresh = $derived(current('projects'));
  /** Nothing is sent while the page is read-only, offline, or waiting for the workspace to confirm what it shows. */
  const blocked = $derived(disabled || offline || denied || !fresh);
  const locked = $derived(blocked || Boolean(unconfirmed));
  const tasksFresh = $derived(Boolean(selectedId) && current(`tasks/${selectedId}`));
  const lanesFresh = $derived(current('lanes'));
  /** The oldest confirmation among the reads on screen that this connection has not confirmed yet. */
  const staleAt = $derived.by(() => {
    if (!loaded) return undefined;
    const names = ['projects', ...(selectedId ? [`tasks/${selectedId}`, 'lanes'] : [])];
    const stale = names.filter(name => !errors[name] && stamps.has(name) && !current(name)).map(name => stamps.get(name)!.at);
    return stale.length ? Math.min(...stale) : undefined;
  });

  // Only what is on screen counts. Text left in another project's Add task field is kept for when that project is
  // opened again, but it is not shown on the list, so it must not hold back leaving the page.
  const dirty = $derived(Boolean(selectedId && drafts[selectedId]?.trim())
    || Boolean(unconfirmed || inFlight)
    || (sheetMode === 'create' && Boolean(newName.trim()))
    || (sheetMode === 'options' && (Boolean(laneName.trim() || streamName.trim()) || (selected !== undefined && (editName.trim() !== selected.name
      || (editOther && editAreaName.trim() !== (areaOf(selected) === 'all' ? selected.area?.trim() ?? '' : '')))))));

  // What is typed, and a change that waits to be retried, come back after signing in again.
  const restored = recoverDraft(untrack(() => JSON.stringify(['projects', workspaceId])), () => dirty ? {
    filter, openId, taskCursors: $state.snapshot(taskCursors), projectCursors: $state.snapshot(projectCursors), drafts: $state.snapshot(drafts),
    sheetMode, addingTask, newName, newArea, newAreaName, editName, editOther, editAreaName, laneName, streamName, unconfirmed: unconfirmed ?? inFlight, showArchived, showFinished,
  } : undefined);
  if (restored) {
    filter = restored.filter;
    openId = restored.openId;
    taskCursors = restored.taskCursors;
    projectCursors = restored.projectCursors;
    drafts = restored.drafts;
    sheetMode = restored.sheetMode;
    addingTask = restored.addingTask;
    newName = restored.newName;
    newArea = restored.newArea;
    newAreaName = restored.newAreaName;
    editName = restored.editName;
    editOther = restored.editOther;
    editAreaName = restored.editAreaName;
    laneName = restored.laneName;
    streamName = restored.streamName;
    unconfirmed = restored.unconfirmed;
    showArchived = restored.showArchived;
    showFinished = restored.showFinished;
  }

  $effect(() => {
    const value = dirty;
    untrack(() => onDirtyChange?.(value));
  });

  function openProject(project: Project) {
    openId = project._id;
    taskCursors = [];
    showFinished = false;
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

  /** Whether the workspace has confirmed, on this connection, everything a change depends on. */
  function ready(write: Write) {
    const socket = client.connectionState();
    const confirmed = (name: string) => current(name) && stamps.get(name)?.connection === socket.connectionCount;
    if (!socket.isWebSocketConnected || !confirmed('projects')) return false;
    if (write.fn === 'lane') return confirmed('lanes');
    if (write.fn === 'change' && write.args.command.kind === 'task.update') return confirmed(`tasks/${selectedId}`) && confirmed('lanes');
    return true;
  }

  function run(write: Write) {
    switch (write.fn) {
      case 'change': return client.mutation(projectsApi.change, write.args);
      case 'lane': return client.mutation(projectsApi.createLane, write.args);
      case 'complete': return client.mutation(boardMutations.apply, write.args);
      case 'add': return client.mutation(createTask, write.args);
    }
  }

  /**
   * Sends one change at a time. A refusal shows in the open sheet, or as a toast when none is open. A reply that never
   * comes keeps the change, to be sent again exactly as it was.
   */
  async function perform(attempt: Attempt) {
    if (blocked || busy || (unconfirmed && unconfirmed !== attempt) || attempt.write.args.workspaceId !== workspaceId || !ready(attempt.write)) return;
    const granted = access;
    const live = () => alive && granted === access;
    busy = attempt.what;
    inFlight = attempt;
    sheetError = '';
    unconfirmed = undefined;
    // A completed task leaves its list and takes the keyboard's place with it; the message is the nearest thing left.
    const control = attempt.completed ? keyboardFocus() : undefined;
    let result;
    try {
      result = await run(attempt.write);
    } catch (error) {
      if (!live()) return;
      busy = undefined;
      inFlight = undefined;
      const code = errorCode(error);
      // No reply, or a session that ended first: the change is kept, to be sent again exactly as it was.
      if (!code || code === 'UNAUTHENTICATED') unconfirmed = attempt;
      if (refuse(error) || !code) return;
      const message = code === 'REVISION_CONFLICT' || code === 'NOT_FOUND' || code === 'INVALID_STATE'
        ? 'This changed on another device. Try again.'
        : code === 'WORKSTREAM_IN_USE' ? 'Reassign or clear the tasks in this workstream first, including finished tasks.' : attempt.failed;
      if (sheetMode) sheetError = message;
      else notify(message, 'error');
      return;
    }
    if (!live()) return;
    busy = undefined;
    inFlight = undefined;
    const { then } = attempt;
    if (then?.clearTask && (drafts[then.clearTask.projectId] ?? '').trim() === then.clearTask.title) {
      drafts[then.clearTask.projectId] = '';
      // Return to the same view unless another field in Project options still has unsaved edits.
      if (addingTask && selectedId === then.clearTask.projectId && !dirty) sheet?.close();
    }
    if (then?.clearWorkstream) {
      streamName = '';
      void tick().then(() => streamInput?.focus());
    }
    if (then?.clearLane) {
      if (attempt.write.fn === 'lane' && attempt.write.args.projectId === selectedId) chooseGrouping('lanes');
      laneName = '';
      void tick().then(() => laneInput?.focus());
    }
    // Show a project even when the list was filtered to another area.
    if (then?.showArea && shown !== 'all' && shown !== then.showArea) filter = 'all';
    if (then?.leave) {
      openId = undefined;
      taskCursors = [];
    }
    if (then?.close) sheet?.close();
    if (then?.focusMove) void restoreMoveFocus(then.focusMove);
    const { completed } = attempt;
    if (completed && result && 'activityEventId' in result) {
      await tick();
      show({ ...undo.offer(completed, result, completed.addedNext), focus: Boolean(control && !control.isConnected) });
    } else if (attempt.done) notify(attempt.done);
  }

  /** The keyboard goes back to the check of a task that Undo returned to its list. */
  function focusTask(publicId: string) {
    const check = root?.querySelector<HTMLElement>(`[data-check="${CSS.escape(publicId)}"]`);
    check?.focus();
    return Boolean(check);
  }
  const undo = completionUndo({ key: 'projects-undo', client: () => client, workspaceId: () => workspaceId, offline: () => offline,
    disabled: () => disabled, offered: () => toast?.undo, notify: show, refuse, focusTask });

  function toastAction() {
    if (toast?.undo) void undo.run(toast.undo);
    else if (toast?.open) {
      const publicId = toast.open;
      toast = undefined;
      onOpenTask(publicId);
    }
  }

  const operation = () => ({ workspaceId, operationId: crypto.randomUUID() });

  function complete(task: Row) {
    void perform({ what: task.publicId, done: `Completed “${task.title}”`, failed: `Could not complete “${task.title}”.`,
      completed: { publicId: task.publicId, title: task.title, addedNext: Boolean(task.repeat && !task.repeatSuccessorPublicId) },
      write: { fn: 'complete', args: { ...operation(),
        command: { kind: 'task.update', publicId: task.publicId, expectedRevision: task.revision, patch: { status: 'done' } } } } });
  }

  /** The composer and Project options share one draft, independent of the project's layout. */
  function addTask() {
    const projectId = selectedId;
    const title = projectId ? (drafts[projectId] ?? '').trim() : '';
    if (!projectId || !title || archived) return;
    void perform({ what: 'add', done: addingTask ? `Added “${title}”` : undefined, failed: 'Could not add the task.', then: { clearTask: { projectId, title } },
      write: { fn: 'add', args: { ...operation(), command: { kind: 'task.create', publicId: crypto.randomUUID(), title, status: 'ready', projectId } } } });
  }

  /** Puts a task in another lane, or in none. The list draws it there once the workspace confirms. */
  function moveTask(event: Event & { currentTarget: HTMLSelectElement }, task: Row) {
    const laneId = event.currentTarget.value;
    const previous = task.laneId ?? '';
    event.currentTarget.value = previous;
    if (laneId === previous || archived) return;
    const lane = openLanes?.find(item => item._id === laneId);
    void perform({ what: task.publicId, done: lane ? `Moved “${task.title}” to ${lane.name}` : `Took “${task.title}” out of its lane`,
      failed: `Could not move “${task.title}”.`, then: { focusMove: task.publicId },
      write: { fn: 'change', args: { ...operation(),
        command: { kind: 'task.update', publicId: task.publicId, expectedRevision: task.revision, patch: { laneId: laneId || null } } } } });
  }

  /** A moved card is drawn again in its new lane; focus follows it there. */
  async function restoreMoveFocus(publicId: string) {
    await tick();
    if (!alive || document.activeElement !== document.body) return;
    (root?.querySelector<HTMLElement>(`select[data-move-task="${CSS.escape(publicId)}"]:enabled`) ?? heading)?.focus();
  }

  function createProject() {
    const name = newName.trim();
    if (!name) return;
    const area = newArea === 'work' ? 'Work' : newArea === 'personal' ? 'Personal' : newAreaName.trim();
    const typed = area.toLowerCase();
    const showArea: Filter = newArea !== 'other' ? newArea : typed === 'work' || typed === 'personal' ? typed : typed ? `area:${typed}` : 'all';
    void perform({ what: 'project', done: `Created “${name}”`, failed: 'Could not create the project.',
      then: { close: true, showArea },
      write: { fn: 'change', args: { ...operation(), command: { kind: 'project.create', publicId: crypto.randomUUID(), name, ...(area ? { area } : {}) } } } });
  }

  function rename() {
    const project = selected;
    const name = editName.trim();
    if (!project || !name || name === project.name) return;
    void perform({ what: 'project', done: `Renamed to “${name}”`, failed: 'Could not rename the project.', then: { close: true },
      write: { fn: 'change', args: { ...operation(),
        command: { kind: 'project.update', publicId: project.publicId, expectedRevision: project.revision, patch: { name } } } } });
  }

  function moveTo(area: ProjectArea) {
    const project = selected;
    if (!project || areaOf(project) === area) return;
    const label = area === 'work' ? 'Work' : 'Personal';
    void perform({ what: 'project', done: `Moved “${project.name}” to ${label}`, failed: 'Could not change the area.', then: { close: true },
      write: { fn: 'change', args: { ...operation(),
        command: { kind: 'project.update', publicId: project.publicId, expectedRevision: project.revision, patch: { area: label } } } } });
  }

  /** Saves an area of the owner's own, or none. Work and Personal typed here count as those areas. */
  function saveArea() {
    const project = selected;
    const area = editAreaName.trim();
    if (!project || area === (project.area?.trim() ?? '')) return;
    void perform({ what: 'project', done: area ? `Moved “${project.name}” to ${area}` : `Took “${project.name}” out of its area`,
      failed: 'Could not change the area.', then: { close: true },
      write: { fn: 'change', args: { ...operation(),
        command: { kind: 'project.update', publicId: project.publicId, expectedRevision: project.revision, patch: { area: area || null } } } } });
  }

  function addWorkstream() {
    const project = selected;
    if (!project || archived || !newStream || streamProblem || workstreams.length >= 64) return;
    void perform({ what: 'workstream', failed: 'Could not add the workstream.', then: { clearWorkstream: true },
      write: { fn: 'change', args: { ...operation(), command: { kind: 'project.update', publicId: project.publicId,
        expectedRevision: project.revision, patch: { workstreams: [...workstreams, newStream] } } } } });
  }

  function removeWorkstream(name: string) {
    const project = selected;
    if (!project || archived || !workstreams.includes(name)) return;
    void perform({ what: 'workstream', failed: 'Could not remove the workstream.',
      write: { fn: 'change', args: { ...operation(), command: { kind: 'project.update', publicId: project.publicId,
        expectedRevision: project.revision, patch: { workstreams: workstreams.filter(item => item !== name) } } } } });
  }

  function addLane() {
    const project = selected;
    const name = laneName.trim();
    if (!project || !name || archived) return;
    void perform({ what: 'lane', failed: 'Could not add the lane.', then: { clearLane: true },
      write: { fn: 'lane', args: { ...operation(), projectId: project._id, name, publicId: crypto.randomUUID() } } });
  }

  function archive() {
    const project = selected;
    if (!project) return;
    void perform({ what: 'project', done: `Archived “${project.name}”`, failed: 'Could not archive the project.', then: { close: true, leave: true },
      write: { fn: 'change', args: { ...operation(),
        command: { kind: 'project.archive', publicId: project.publicId, expectedRevision: project.revision } } } });
  }

  function restore() {
    const project = selected;
    if (!project) return;
    void perform({ what: 'project', done: `Restored “${project.name}”`, failed: 'Could not restore the project.', then: { close: true },
      write: { fn: 'change', args: { ...operation(),
        command: { kind: 'project.restore', publicId: project.publicId, expectedRevision: project.revision } } } });
  }

  $effect(() => {
    if (!sheet) return;
    if (sheetMode && !sheet.open) sheet.showModal();
    else if (!sheetMode && sheet.open) sheet.close();
  });

  /** Opens the sheet. Focus returns to the control that asked when it closes. */
  function showSheet(mode: 'create' | 'options', focus: 'name' | 'lane' | undefined = mode === 'create' ? 'name' : undefined) {
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    newName = '';
    // A new project starts in the area on screen.
    newArea = shown === 'personal' ? 'personal' : shown.startsWith('area:') ? 'other' : 'work';
    newAreaName = shown.startsWith('area:') ? shownLabel : '';
    editName = selected?.name ?? '';
    editOther = selected !== undefined && areaOf(selected) === 'all';
    editAreaName = selected && areaOf(selected) === 'all' ? selected.area?.trim() ?? '' : '';
    laneName = '';
    streamName = '';
    confirming = false;
    sheetError = '';
    sheetMode = mode;
    if (focus) void tick().then(() => (focus === 'lane' ? laneInput : nameInput)?.focus());
  }

  /** Closing discards what was typed. If the opener is gone, as after archiving, focus goes to the page title. */
  function sheetClosed() {
    const asked = opener;
    opener = undefined;
    sheetMode = undefined;
    addingTask = false;
    newName = '';
    editName = '';
    laneName = '';
    streamName = '';
    editOther = false;
    confirming = false;
    void tick().then(() => {
      // Only when nothing else has taken focus since: the browser has usually handed it back to the opener already.
      const active = document.activeElement;
      if (!active || active === document.body || sheet?.contains(active)) (asked?.isConnected ? asked : heading)?.focus();
    });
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

  function chooseGrouping(next: 'status' | 'workstream' | 'lanes') {
    grouping = next;
    writePreference(groupingKey, next);
  }

  function chooseLayout(next: Layout) {
    layout = next;
    writePreference(layoutKey, next);
  }
</script>

{#snippet retryNotice()}
  {#if unconfirmed && !busy}
    {@const attempt = unconfirmed}
    <div class="projects-retry">
      <p role="alert">Could not confirm that change. It is safe to try again.</p>
      <div class="projects-actions">
        <button class="kp-sm kp-sm-primary" disabled={blocked} onclick={() => perform(attempt)}>Try again</button>
        <button class="kp-sm" onclick={() => { unconfirmed = undefined; }}>Discard</button>
      </div>
    </div>
  {/if}
{/snippet}

{#snippet readFailure(name: string)}
  {#if errors[name]}
    <div class="projects-failure">
      <p class="kp-error" role="alert">{errors[name]}</p>
      <button class="kp-sm" disabled={offline} onclick={reload}>Try again</button>
    </div>
  {/if}
{/snippet}

{#snippet taskCard(task: Row)}
  {@const finished = task.status === 'done' || task.status === 'archived'}
  {@const progress = (custom || byStream) && task.status === 'in_progress'}
  {@const waiting = task.status === 'waiting' && (custom || byStream || task.waitingPerson)}
  <li class="kp-card" class:projects-done={finished} data-quick-task={archived || task.status === 'archived' ? undefined : task.publicId}>
    <div class="kp-card-row">
      {#if finished}
        <span class="kp-check kp-check-on" aria-hidden="true"><Icon name="check" /></span>
      {:else}
        <button class="kp-check" disabled={locked || archived || busy === task.publicId} aria-label={`Mark “${task.title}” done`}
          data-check={task.publicId} onclick={() => complete(task)}></button>
      {/if}
      <button class="kp-card-title" onclick={() => onOpenTask(task.publicId)}>{task.title}</button>
      {#if !archived && task.status !== 'archived'}<QuickButton title={task.title} disabled={locked} />{/if}
      {#if !finished && custom && openLanes?.length && !archived}
        <!-- In a list the control names the lane. On a board the column does, and the control is the arrow that moves the card. -->
        <span class="projects-mover" title="Move to another lane">
          <select class="kp-sm projects-move" data-move-task={task.publicId} aria-label={`Move “${task.title}” to lane`} value={task.laneId ?? ''}
            disabled={locked || !tasksFresh || !lanesFresh || Boolean(busy)} onchange={event => moveTask(event, task)}>
            <option value="">No lane</option>
            {#if task.laneId && !openLanes.some(lane => lane._id === task.laneId)}<option value={task.laneId} disabled>Another lane</option>{/if}
            {#each openLanes as lane (lane._id)}<option value={lane._id}>{lane.name}</option>{/each}
          </select>
          <Icon name="down" />
        </span>
      {/if}
    </div>
    {#if finished && (custom || byStream)}
      <div class="kp-meta"><span>{taskStatuses[task.status]}</span></div>
    {:else if !finished && (task.plannedDate || progress || waiting || byStream)}
      <div class="kp-meta">
        {#if task.plannedDate}<span>Planned <time datetime={task.plannedDate}>{dayLabel(task.plannedDate)}</time></span>{/if}
        {#if byStream && !progress && !waiting}<span>{taskStatuses[task.status]}</span>{/if}
        {#if progress}<span data-tone="progress">{taskStatuses.in_progress}</span>{/if}
        {#if waiting}<span data-tone="warning">{task.waitingPerson ? `Waiting on ${task.waitingPerson}` : taskStatuses.waiting}</span>{/if}
      </div>
    {/if}
  </li>
{/snippet}

{#snippet layouts()}
  <div class="kp-seg projects-layout" role="group" aria-label="Layout">
    <button aria-pressed={!timeline && !board} onclick={() => chooseLayout('list')}>List</button>
    {#if wide}<button aria-pressed={board} onclick={() => chooseLayout('board')}>Board</button>{/if}
    <button aria-pressed={timeline} onclick={() => chooseLayout('timeline')}>Timeline</button>
  </div>
{/snippet}

{#snippet projectRow(project: Project)}
  <li>
    <button class="kp-nav" class:projects-archived={project.archivedAt !== undefined} data-project={project._id} onclick={() => openProject(project)}>
      <span class="kp-mark" aria-hidden="true">{initial(project.name)}</span>
      <span class="kp-nav-text">{project.name} <span class="kp-sub">{listLine(project) || ' '}</span></span>
      <Icon name="right" />
    </button>
  </li>
{/snippet}

<section class="kp projects" class:projects-board={board} class:projects-timeline={timeline && Boolean(selected)} class:projects-list={!selected} aria-labelledby="projects-heading" bind:this={root}
  {@attach swipeViews({ index: () => tabs.findIndex(tab => tab.value === shown), count: () => tabs.length,
    onSwipe: index => { filter = tabs[index].value; }, panel: () => listPanel, enabled: () => !selected && !sheetMode })}>
  {#if selected}
    {@const project = selected}
    {@const summary = [areaLabel(project), archived ? 'Archived' : '', countLine(project._id)].filter(Boolean).join(' · ')}
    <div class="kp-back projects-top">
      <button class="kp-iconbtn" aria-label="Back to Projects" onclick={back}><Icon name="left" /></button>
      <span class="projects-crumb" aria-hidden="true">Projects</span>
      {#if !timeline && (openLanes?.length || hasStreams)}
        <label class="projects-grouping">
          {#if wide}Group by{/if}
          <select class="kp-sm" aria-label="Group by" value={byStream ? 'workstream' : custom ? 'lanes' : 'status'}
            onchange={event => chooseGrouping(event.currentTarget.value as typeof grouping)}>
            <option value="status">Status</option>
            {#if hasStreams}<option value="workstream">Workstream</option>{/if}
            {#if openLanes?.length}<option value="lanes">Custom lanes</option>{/if}
          </select>
        </label>
      {/if}
      {#if wide}{@render layouts()}{/if}
      <button class="kp-iconbtn projects-more" aria-label="Project options" aria-haspopup="dialog" disabled={locked}
        onclick={() => showSheet('options')}><Icon name="more" /></button>
    </div>
    <header class="kp-head projects-name">
      <div class="kp-title">
        <h1 id="projects-heading" tabindex="-1" bind:this={heading}>{project.name}</h1>
        <p>{summary || ' '}</p>
      </div>
    </header>

    {#if !wide}{@render layouts()}{/if}

    {#if staleAt !== undefined}
      <p class="kp-note" role="status">{offline ? 'Offline.' : 'Checking for updates…'} Last confirmed
        <time datetime={new Date(staleAt).toISOString()}>{clockTime.format(staleAt)}</time>.</p>
    {/if}
    {#if !sheetMode}{@render retryNotice()}{/if}

    {#if timeline}
      {#if drafts[project._id]?.trim()}<p class="kp-note">Continue your unsaved task in Project options.</p>{/if}
    {:else if archived}
      <div class="projects-notice">
        <p>This project is archived. Restore it to add tasks, add lanes or move its tasks.</p>
        <button class="kp-sm" disabled={locked || Boolean(busy)} onclick={restore}>Restore project</button>
      </div>
    {:else}
      <BottomComposer>
        <form class="kp-add" onsubmit={event => { event.preventDefault(); addTask(); }}>
          <Icon name="plus" />
          <input aria-label={`Add a task to ${project.name}`} placeholder="Add task" maxlength={titleLimit} autocomplete="off" enterkeyhint="done"
            bind:value={drafts[project._id]} disabled={locked} />
        </form>
      </BottomComposer>
    {/if}

    {@render readFailure(`tasks/${project._id}`)}
    {@render readFailure('lanes')}
    {#if (!timeline && !tasksReady) || !openTasks}
      {#if !errors[`tasks/${project._id}`]}<p class="kp-empty" role="status">{offline ? 'Offline. Tasks load when you reconnect.' : 'Loading tasks…'}</p>{/if}
    {:else}
      {#if timeline}
        {#key project._id}
          <ProjectTimeline {client} {workspaceId} {timezone} {today} {wide} {onOpenTask} {refuse} {showFinished}
            tasks={openTasks.open} finished={openTasks.finished} lanes={openLanes ?? []} {workstreams} partial={openTasks.more} />
        {/key}
      {:else}
        {#if custom && lanesPartial && openLanes}<p class="kp-note">Showing the first {openLanes.length} lanes.</p>{/if}
        {#if !taskGroups.length}<p class="kp-empty">No open tasks in this project.</p>{/if}
        <div class="projects-groups">
          {#each taskGroups as group (group.key)}
            <div class="projects-group">
              <h2 class="kp-group">
                {#if group.status}<StatusMark status={group.status} decorative />{/if}{group.label}{#if board || group.status || byStream}
                  <span class="projects-count"><span class="kp-sr">,</span> {group.items.length}</span>{/if}
              </h2>
              {#if group.items.length}
                <ul class="kp-list" aria-label={group.label}>
                  {#each group.items as task (task.publicId)}{@render taskCard(task)}{/each}
                </ul>
              {:else}
                <p class="projects-none">No open tasks</p>
              {/if}
            </div>
          {/each}
          {#if custom && board && !archived}
            <div class="projects-group">
              <button class="kp-sm projects-newlane" aria-haspopup="dialog" disabled={locked} onclick={() => showSheet('options', 'lane')}>
                <Icon name="plus" />New lane</button>
            </div>
          {/if}
        </div>
        {#if custom && showFinished && openTasks.finished.length}
          <h2 class="kp-group">Finished</h2>
          <ul class="kp-list" aria-label="Finished">
            {#each openTasks.finished as task (task.publicId)}{@render taskCard(task)}{/each}
          </ul>
        {/if}
      {/if}
      <!-- A long project lists its finished tasks too, so open ones can sit past the first page. -->
      <AutoLoadMore more={openTasks.more} loading={loadingTasks} cursor={loadingTasks ? undefined : openTasks.next}
        failed={Boolean(errors[`tasks/${project._id}`])} disabled={offline}
        onLoad={() => { if (openTasks.more && !loadingTasks) taskCursors.push(openTasks.next); }} onRetry={reload} />
      {#if openTasks.finished.length}
        <div class="projects-foot">
          <button class="kp-sm kp-more" aria-pressed={showFinished} onclick={() => { showFinished = !showFinished; }}>
            {showFinished ? 'Hide finished tasks' : 'Show finished tasks'}</button>
        </div>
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
    <ViewTabs {tabs} selected={shown} label="Areas" id="projects" panel="projects-panel" onSelect={value => { filter = value; }} />

    <div class="kp projects-panel" role="tabpanel" id="projects-panel" aria-labelledby={viewTabId('projects', tabs.findIndex(tab => tab.value === shown))}
      bind:this={listPanel}>

    {#if staleAt !== undefined}
      <p class="kp-note" role="status">{offline ? 'Offline.' : 'Checking for updates…'} Last confirmed
        <time datetime={new Date(staleAt).toISOString()}>{clockTime.format(staleAt)}</time>.</p>
    {/if}
    {#if !sheetMode}{@render retryNotice()}{/if}
    {@render readFailure('projects')}
    {#if !loaded}
      {#if !errors.projects}<p class="kp-empty" role="status">{offline ? 'Offline. Projects load when you reconnect.' : 'Loading projects…'}</p>{/if}
    {:else}
      {#if !projects.length}
        <p class="kp-empty">No projects yet.</p>
      {:else if !groups.length}
        <p class="kp-empty">No {shownLabel} projects.</p>
      {/if}
      {#each groups as group (group.label)}
        <h2 class="kp-group">{group.label}</h2>
        <ul class="kp-list" aria-label={group.label}>
          {#each group.items as project (project._id)}{@render projectRow(project)}{/each}
        </ul>
      {/each}
      {#if showArchived && archivedShown.length}
        <h2 class="kp-group">Archived</h2>
        <ul class="kp-list" aria-label="Archived">
          {#each archivedShown as project (project._id)}{@render projectRow(project)}{/each}
        </ul>
      {/if}
      <AutoLoadMore more={moreProjects} loading={loadingProjects} cursor={lastProjectPage?.continueCursor}
        failed={Boolean(errors.projects)} disabled={offline}
        onLoad={() => { if (lastProjectPage && !lastProjectPage.isDone) projectCursors.push(lastProjectPage.continueCursor); }} onRetry={reload} />
      {#if archivedShown.length}
        <div class="projects-foot">
          <button class="kp-sm kp-more" aria-pressed={showArchived} onclick={() => { showArchived = !showArchived; }}>
            {showArchived ? 'Hide archived' : 'Show archived'}</button>
        </div>
      {/if}
    {/if}
    </div>
  {/if}

  <!-- One sheet for both forms. A backdrop tap, Escape or Close dismisses it. -->
  <dialog class="kp-sheet" bind:this={sheet} aria-labelledby="projects-sheet-title" onclose={sheetClosed} onclick={sheetClick}>
    <span class="kp-sheet-grab" aria-hidden="true"></span>
    <div class="kp-sheet-head">
      <h2 id="projects-sheet-title">{sheetMode === 'options' ? 'Project options' : 'New project'}</h2>
      <button class="kp-iconbtn" aria-label="Close" onclick={() => sheet?.close()}><Icon name="close" /></button>
    </div>
    <div class="kp-sheet-body">
      {#if sheetError}
        <p class="kp-error" role="alert">{sheetError}</p>
        {#if sheetMode === 'options' && selected}<p class="kp-note">It is now “{selected.name}”{areaLabel(selected) ? ` in ${areaLabel(selected)}` : ''}.</p>{/if}
      {/if}
      {#if sheetMode}{@render retryNotice()}{/if}
      {#if sheetMode === 'create'}
        <form class="projects-form" onsubmit={event => { event.preventDefault(); createProject(); }}>
          <label class="projects-field"><span class="projects-label">Name</span>
            <input bind:this={nameInput} bind:value={newName} maxlength={titleLimit} required autocomplete="off" disabled={locked} /></label>
          <div class="projects-field">
            <span class="projects-label" id="projects-new-area">Area</span>
            <div class="kp-chips" role="group" aria-labelledby="projects-new-area">
              {#each areas as [value, label] (value)}
                <button type="button" class="kp-chip" aria-pressed={newArea === value} onclick={() => { newArea = value; }}>{label}</button>
              {/each}
              <button type="button" class="kp-chip" aria-pressed={newArea === 'other'} onclick={() => { newArea = 'other'; }}>Other</button>
            </div>
            {#if newArea === 'other'}
              <label class="projects-field"><span class="kp-sr">Other area</span>
                <input bind:value={newAreaName} maxlength={titleLimit} autocomplete="off" placeholder="Area, or leave empty for none" disabled={locked} /></label>
            {/if}
          </div>
          <button class="kp-sm kp-sm-primary projects-submit" disabled={locked || Boolean(busy) || !newName.trim()}>Create</button>
        </form>
      {:else if sheetMode === 'options' && selected}
        {@const project = selected}
        {@const ownArea = areaOf(project) === 'all' ? project.area?.trim() ?? '' : ''}
        {#if !archived}
          {#if addingTask}
            <form class="projects-rename" onsubmit={event => { event.preventDefault(); addTask(); }}>
              <label class="projects-field"><span class="projects-label">Add a task to {project.name}</span>
                <input bind:this={taskInput} bind:value={drafts[project._id]} maxlength={titleLimit} required autocomplete="off"
                  placeholder="Task title" enterkeyhint="done" disabled={locked || busy === 'add'} /></label>
              <button class="kp-sm kp-sm-primary" disabled={locked || Boolean(busy) || !drafts[project._id]?.trim()}>Add task</button>
            </form>
          {:else}
            <button class="kp-sm" disabled={locked || Boolean(busy)}
              onclick={() => { addingTask = true; void tick().then(() => taskInput?.focus()); }}>Add task to this project</button>
          {/if}
        {/if}
        <form class="projects-rename" onsubmit={event => { event.preventDefault(); rename(); }}>
          <label class="projects-field"><span class="projects-label">Name</span>
            <input bind:this={nameInput} bind:value={editName} maxlength={titleLimit} required autocomplete="off" disabled={locked} /></label>
          <button class="kp-sm kp-sm-primary" disabled={locked || Boolean(busy) || !editName.trim() || editName.trim() === project.name}>Save</button>
        </form>
        <div class="projects-field">
          <span class="projects-label" id="projects-edit-area">Area</span>
          <div class="kp-chips" role="group" aria-labelledby="projects-edit-area">
            {#each areas as [value, label] (value)}
              <button class="kp-chip" aria-pressed={!editOther && areaOf(project) === value} disabled={locked || Boolean(busy)}
                onclick={() => { if (areaOf(project) === value) editOther = false; else moveTo(value); }}>{label}</button>
            {/each}
            <button class="kp-chip" aria-pressed={editOther} disabled={locked || Boolean(busy)} onclick={() => { editOther = true; }}>Other</button>
          </div>
          {#if editOther}
            <form class="projects-rename" onsubmit={event => { event.preventDefault(); saveArea(); }}>
              <label class="projects-field"><span class="kp-sr">Other area</span>
                <input bind:value={editAreaName} maxlength={titleLimit} autocomplete="off" placeholder="Area, or leave empty for none" disabled={locked} /></label>
              <button class="kp-sm" disabled={locked || Boolean(busy) || (editAreaName.trim() === ownArea && areaOf(project) === 'all')}>Save area</button>
            </form>
          {/if}
        </div>
        {#if !archived}
          <div class="projects-field">
            <span class="projects-label" id="projects-streams-label">Workstreams</span>
            <p class="kp-note">Group tasks by type, such as Mechanical or Firmware. Assign one in Quick edit or task details.</p>
            {#if workstreams.length}
              <ul class="projects-lanes" aria-labelledby="projects-streams-label">
                {#each workstreams as name (name)}
                  <li class="projects-stream"><span>{name}</span>
                    <button type="button" aria-label={`Remove workstream “${name}”`} disabled={locked || Boolean(busy)}
                      onclick={() => removeWorkstream(name)}><Icon name="close" size={14} /></button>
                  </li>
                {/each}
              </ul>
            {/if}
            {#if workstreams.length < 64}
              <form class="projects-rename" onsubmit={event => { event.preventDefault(); addWorkstream(); }}>
                <label class="projects-field"><span class="kp-sr">New workstream</span>
                  <input bind:this={streamInput} bind:value={streamName} maxlength="64" autocomplete="off" placeholder="New workstream"
                    disabled={locked || busy === 'workstream'} /></label>
                <button class="kp-sm" disabled={locked || Boolean(busy || streamProblem) || !newStream}>Add workstream</button>
              </form>
              {#if streamProblem && busy !== 'workstream' && !unconfirmed}<p class="kp-note" role="status">{streamProblem}</p>{/if}
            {:else}
              <p class="kp-note">This project has reached 64 workstreams.</p>
            {/if}
          </div>
          <div class="projects-field">
            <span class="projects-label" id="projects-lanes-label">Custom lanes</span>
            {#if openLanes?.length}
              <ul class="projects-lanes" aria-labelledby="projects-lanes-label">
                {#each openLanes as lane (lane._id)}<li>{lane.name}</li>{/each}
              </ul>
              {#if lanesPartial}<p class="kp-note">Showing the first {openLanes.length} lanes.</p>{/if}
            {:else if errors.lanes}
              <p class="kp-error">{errors.lanes}</p>
            {:else}
              <p class="kp-note">None yet. A lane is a column for this project’s tasks, such as “This week” or “Later”.</p>
            {/if}
            <form class="projects-rename" onsubmit={event => { event.preventDefault(); addLane(); }}>
              <label class="projects-field"><span class="kp-sr">New lane</span>
                <input bind:this={laneInput} bind:value={laneName} maxlength={titleLimit} autocomplete="off" placeholder="New lane"
                  disabled={locked || !lanesFresh} /></label>
              <button class="kp-sm" disabled={locked || !lanesFresh || Boolean(busy) || !laneName.trim()}>Add lane</button>
            </form>
          </div>
        {/if}
        <label class="projects-field"><span class="projects-label">Project ID</span>
          <input class="projects-id" value={project.publicId} readonly /></label>
        {#if archived}
          <button class="kp-sm projects-archive" disabled={locked || Boolean(busy)} onclick={restore}>Restore project</button>
        {:else if confirming}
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
      <Toast message={toast.message} spoken={toast.spoken} tone={toast.tone} focus={toast.focus}
        actionLabel={toast.undo ? 'Undo' : toast.open ? 'Open' : undefined} actionBusy={undo.sending || disabled}
        onAction={toastAction} onDismiss={() => { toast = undefined; }} />
    {/key}
  {/if}
</section>

<style>
  /* The artboard's card shadow. light-dark() takes colors only, so each theme's own layer is transparent in the other theme. */
  .projects { --kp-shadow: 0 0 0 1px light-dark(rgb(16 24 40 / 0.05), rgb(255 255 255 / 0.06)), 0 1px 3px light-dark(rgb(16 24 40 / 0.1), transparent),
    0 1px 2px light-dark(transparent, rgb(0 0 0 / 0.6)); }
  /* The back row reaches 4px from both screen edges, as drawn: the shell pads the page by 16px. */
  .projects-top { margin-inline-end: -12px; }
  .projects-crumb { flex: 1; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; }
  .projects-grouping { display: flex; align-items: center; gap: 8px; margin-inline-end: 4px; }
  .projects-grouping select { padding-inline: 8px 4px; color: var(--planner-text); }
  .projects-group .kp-group { display: flex; align-items: center; gap: 6px; color: var(--planner-text-secondary); overflow-wrap: anywhere; }
  .projects-count { min-inline-size: 20px; padding-inline: 4px; box-sizing: border-box; border-radius: 10px; background: var(--planner-hover);
    color: var(--planner-text-secondary); font-variant-numeric: tabular-nums; font-weight: 500; text-align: center; line-height: 18px; }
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
  .projects-archived .kp-mark { background: var(--planner-hover); color: var(--planner-text-muted); }

  /* A project's groups are plain siblings in the page's column, except when a computer lays its lanes side by side. */
  .projects-groups, .projects-group { display: contents; }
  .projects-none { margin: 0; color: var(--planner-text-muted); font-size: 13px; }
  .projects-foot { display: flex; flex-wrap: wrap; gap: 8px; }
  /* On a phone the areas swipe; the list fills the screen below the tabs, so a swipe can start anywhere under them. */
  @media (max-width: 50rem) {
    .projects-panel { min-block-size: calc(100dvh - 240px); }
  }
  .projects-notice, .projects-retry, .projects-failure { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
  .projects-notice, .projects-retry { padding: 10px 12px; border-radius: 10px; background: var(--kp-card); box-shadow: var(--kp-shadow); }
  .projects-notice p, .projects-retry p { flex: 1 1 14rem; margin: 0; color: var(--planner-text-secondary); font-size: 13px; }
  .projects-retry p { color: var(--planner-error); }
  .projects-failure .kp-error { flex: 0 1 auto; }
  /* The lane a task is in, as a control: drawn like the small buttons, at the end of the card's first line. */
  .projects-mover { display: contents; }
  .projects-mover :global(.k-icon) { display: none; }
  .projects .projects-move { max-inline-size: 9.5rem; padding-inline: 8px 4px; color: var(--planner-text-secondary); text-overflow: ellipsis; }
  .projects .kp-card-row:has(.projects-move) { align-items: center; }
  .projects-done .kp-card-title { color: var(--planner-text-muted); text-decoration: line-through; }
  .projects-done .kp-check { cursor: default; }

  .projects-form, .projects-confirm { display: flex; flex-direction: column; gap: 12px; }
  .projects-rename { display: flex; align-items: flex-end; gap: 8px; }
  .projects-rename .projects-field { flex: 1; min-inline-size: 0; }
  .projects-rename .kp-sm { margin-block-end: 4px; }
  .projects-field { display: flex; flex-direction: column; gap: 6px; }
  .projects-label { color: var(--planner-text-muted); font-size: 12px; font-weight: 600; letter-spacing: 0.02em; overflow-wrap: anywhere; }
  .projects-field input { box-sizing: border-box; inline-size: 100%; block-size: 44px; min-block-size: 44px; padding: 0 12px;
    border: 1px solid var(--planner-border); border-radius: 8px; background: transparent; }
  .projects-field .projects-id { color: var(--planner-text-secondary); font-family: ui-monospace, monospace; font-size: 12px; }
  .projects-lanes { display: flex; flex-wrap: wrap; gap: 6px; margin: 0; padding: 0; list-style: none; }
  .projects-lanes li { overflow-wrap: anywhere; padding: 2px 8px; border-radius: 4px; background: var(--planner-hover); color: var(--planner-text-secondary); font-size: 12px; }
  .projects-lanes .projects-stream { display: flex; align-items: center; padding-inline-end: 0; max-width: 100%; }
  .projects-stream button { display: grid; place-items: center; width: 32px; height: 32px; flex: none;
    background: transparent; border: 0; color: var(--planner-text-secondary); }
  .projects-stream button:hover { color: var(--planner-error); }
  .projects-field .kp-note, .projects-field .kp-error { margin: 0; }
  .projects-submit, .projects-archive { align-self: flex-start; }
  .projects-confirm p { margin: 0; }
  .projects-actions { display: flex; gap: 8px; }
  /* The shell draws disabled buttons at full strength, which would leave an unusable Save looking ready. */
  .projects .kp-sm-primary:disabled { opacity: 0.55; }
  .projects .projects-danger { border-color: var(--planner-error); color: var(--planner-error); }

  /* On a computer: pointer sizes, and a project's lanes as columns when Board is chosen. */
  @media (min-width: 50.01rem) {
    /* The project list's area tabs sit beside the title, at the size of their labels, as on Tasks and Notes. */
    .projects-list { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 8px 16px; }
    .projects-list > :global(.kp-head) { padding-block-end: 0; }
    .projects-list > :global(.kp-seg) { justify-self: end; }
    .projects-list > :global(.kp-seg button) { flex: none; }
    .projects-list > :global(:not(.kp-head):not(.kp-seg)) { grid-column: 1 / -1; }
    .projects-top { gap: 4px; margin: 0 0 0 -6px; }
    .projects-name { margin-block-start: 0; }
    .projects .kp-card-title { font-size: 14px; line-height: 20px; }
    .projects .projects-more :global(.k-icon) { inline-size: 18px; block-size: 18px; }
    .projects-layout button { flex: none; padding-inline: 12px; }
    .projects-layout { flex: none; margin-inline-end: 4px; }
    .projects .projects-move { block-size: 24px; min-block-size: 24px; margin-block: -2px; font-size: 12px; }
    .projects-notice, .projects-retry { border-radius: 8px; }
    .projects-field input { block-size: 32px; min-block-size: 32px; padding: 0 10px; border-radius: 6px; font-size: 13px; }
    .projects-rename .kp-sm { margin-block-end: 2px; }

    /* Lanes side by side fill the window instead of the centred column; the title and Add task keep the column's width. */
    .projects.projects.projects-board, .projects.projects.projects-timeline { max-inline-size: none; }
    .projects-board > :is(:global(.bc), .projects-notice, .projects-retry) { max-inline-size: 760px; }
    .projects-board .projects-groups { display: flex; align-items: flex-start; gap: 20px; margin: 0 -4px; padding: 2px 4px 8px; overflow-x: auto; }
    .projects-board .projects-group { display: flex; flex: 1 0 260px; flex-direction: column; gap: 6px; min-inline-size: 0; max-inline-size: 340px; }
    .projects-board .projects-group:has(.projects-newlane) { flex: none; }
    .projects-board .projects-mover { position: relative; z-index: 1; display: inline-flex; flex: none; align-items: center; justify-content: center;
      inline-size: 24px; block-size: 24px; margin-block: -2px; border-radius: 6px; color: var(--planner-text-muted); }
    .projects-board .projects-mover :global(.k-icon) { display: block; inline-size: 14px; block-size: 14px; stroke-width: 2; }
    .projects-board .projects-mover:has(select:enabled):hover { background: var(--planner-hover); color: var(--planner-text); }
    .projects-board .projects-mover:has(select:focus-visible) { outline: 2px solid var(--planner-focus); outline-offset: 1px; }
    .projects.projects-board .kp-card-row:has(.projects-move) { align-items: flex-start; }
    .projects-board .projects-move.projects-move.projects-move, .projects-board .projects-move.projects-move.projects-move:disabled { position: absolute; inset: 0; inline-size: 100%; max-inline-size: none; block-size: 100%; margin: 0; padding: 0;
      opacity: 0; }
    .projects-board .projects-none { padding: 14px 12px; border: 1px dashed var(--planner-border); border-radius: 8px; text-align: center; }
    .projects-newlane { gap: 6px; align-self: flex-start; margin-block-start: 30px; border-style: dashed; color: var(--planner-text-secondary); }
    .projects-newlane :global(.k-icon) { inline-size: 14px; block-size: 14px; stroke-width: 2; }
  }
</style>
