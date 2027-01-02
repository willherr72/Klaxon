<script lang="ts">
  import QuickButton from './quick-edit/QuickButton.svelte';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { SvelteMap, SvelteURL } from 'svelte/reactivity';
  import type { ConnectionState } from 'convex/browser';
  import { watchPages } from './watch-pages';
  import { AssignmentDesk } from './assignment-desk.svelte';
  import { captainDelivery } from './captain-replies';
  import { createWorkTracker, observe, tracked, type Thread } from './work-tracking';
  import { watchQuery } from './watch-query';
  import { watchWork } from './watch-work';
  import { suggestions } from './dot/suggestions.svelte';
  import {
    api, conflictRevision, editableStatuses, errorCode, pageSize, taskPlanReviewLimitMessage, taskStatuses, titleLimit,
    type EditableStatus, type Task, type TaskCommand, type TaskOperation, type TaskPage,
    type TaskPatch, type TaskStatus, type Workspace,
  } from './contracts';
  import Captures from './inbox/Captures.svelte';
  import { captureBodyLimit, hasCaptureDraft, type CaptureDraft } from './inbox/capture-contract';
  import { quickEdit, type QuickTarget } from './quick-edit/trigger';
  import QuickEdit from './quick-edit/QuickEdit.svelte';
  import BoardView from './board/BoardView.svelte';
  import { queries as overviewQueries, type NavCounts } from './overview/queries';
  import Icon from './ui/Icon.svelte';
  import KlaxonMark from './ui/KlaxonMark.svelte';
  import { theme } from './ui/theme.svelte';
  import './auth.css';
  import PageHeader from './ui/PageHeader.svelte';
  import Panel from './ui/Panel.svelte';
  import Toast from './ui/Toast.svelte';
  import { taskOrigin, type TaskOrigin } from './ui/task-origin';
  import NewTaskDialog, { type CreatedTask, type NewTaskState } from './inbox/NewTaskDialog.svelte';
  import CommandPalette from './organization/CommandPalette.svelte';
  import CalendarView from './calendar/CalendarView.svelte';
  import ActivityView from './activity/ActivityView.svelte';
  import PullRequestsView from './pull-requests/PullRequestsView.svelte';
  import CalendarPhone from './calendar/CalendarPhone.svelte';
  import NotesPhone from './day-notes/NotesPhone.svelte';
  import NotesPage, { type NotesView } from './day-notes/NotesPage.svelte';
  import DotPhone from './dot/DotPhone.svelte';
  import { takeLayerEntry, withoutLayer } from './ui/back-layer.svelte';
  import TasksPhone from './overview/TasksPhone.svelte';
  import ProjectsPhone from './projects/ProjectsPhone.svelte';
  import RemindersPhone from './reminders/RemindersPhone.svelte';
  import PwaControls from './pwa/PwaControls.svelte';
  import AndroidReminders from './reminders/AndroidReminders.svelte';
  import { clearReminderPushDevice, reconcileReminderPushBinding } from './reminders/push-device';
  import { createWaybarIndicator } from './waybar';
  import { nativeTaskLink, parseNativeTaskLink } from './native-task-link';
  import {
    captureHref, dayNoteHref, destinations, readRoute, reminderHref, routeHref, taskHref, validReminderLinkId, type Route,
  } from './planner-route';
  import { validDate } from './calendar/calendar-clock';
  import PlannerShell from './planner-shell/PlannerShell.svelte';
  import { pullRequestQueries } from './pull-requests/contract';
  import { remindersApi } from './reminders/reminder-contract';
  import NativeAlerts from './alerts/NativeAlerts.svelte';
  import { nativeAlerts, scopeOf, type ScopedBriefing } from './alerts/alert-contract';
  import BriefingNotice from './alerts/BriefingNotice.svelte';
  import StatusMark from './planner-shell/StatusMark.svelte';
  import { nativeDevelopment, nativeInvoke, nativeOwner, nativeServerLabel, nativeSession } from './native-development';
  import { openNativeSession, signIn, SignInError, type Session } from './session';
  import PublicAccountForm from './PublicAccountForm.svelte';
  import Settings from './settings/Settings.svelte';
  import { discoverPlannerUpdate, updateSummary } from './settings/PlannerUpdates.svelte';
  import WhatsNew, { hasReleaseNotes, recordVersion } from './settings/WhatsNew.svelte';
  import TaskDetail from './task-detail/TaskDetail.svelte';
  import { createDraftRecovery } from './draft-recovery';
  import './development.css';

  let { origin }: { origin: string } = $props();

  type Attempt<Command extends TaskCommand = TaskCommand> = {
    operation: TaskOperation & { command: Command };
    status: TaskStatus;
    cursor: string | null;
  };
  type Update = Extract<TaskCommand, { kind: 'task.update' }>;
  type Recovery =
    | { kind: 'unconfirmed'; attempt: Attempt }
    | { kind: 'conflict'; attempt: Attempt<Update>; code: 'REVISION_CONFLICT' | 'NOT_FOUND'; revision?: number };
  type SuspendedDraft = {
    recovery?: Recovery;
    editor?: { task: Task; title: string; status: EditableStatus };
    capture?: CaptureDraft;
    children: Map<string, unknown>;
    route: Route;
    newTitle: string;
    filter: TaskStatus;
  };
  type HistoryPosition = { index: number; parentIndex?: number; taskView?: Route['view']['id']; taskViewDate?: string; taskViewReminder?: string };
  type PlannerHistory = HistoryPosition & { key: number };

  let session = $state.raw<Session>();
  let connection = $state.raw<ConnectionState>();
  let workspace = $state.raw<Workspace>();
  let page = $state.raw<TaskPage>();
  let pageConfirmation = $state.raw<{ at: Date; connectionCount: number }>();
  let workspaceLoading = $state(false);
  let workspaceError = $state('');
  let createFocus = $state<'task'|'capture'>();
  let readError = $state('');
  let username = $state('');
  let password = $state('');
  let showPassword = $state(false);
  let signInMessage = $state('');
  let accountMode = $state<'register' | 'recover'>();
  let accountNotice = $state('');
  const publicAccountOrigin = import.meta.env.KLAXON_PLANNER_ORIGIN as string | null;
  let resumeRetry = $state<{ launchLink: string | null }>();
  const withdrawnDeliveryCleanup = new WeakMap<Session, Promise<boolean>>();
  let signingIn = $state(Boolean(nativeSession));
  let signingOut = $state(false);
  let confirmSignOut = $state(false);
  let signOutError = $state('');
  let quickTarget = $state.raw<QuickTarget>();
  let browserOnline = $state(navigator.onLine);
  let pageVisible = $state(document.visibilityState !== 'hidden');
  // ADB reverse reaches loopback even when Android reports no default network.
  const networkAvailable = $derived(browserOnline || nativeDevelopment?.androidLoopback === true);
  const interactiveSignIn = nativeSession?.interactiveSignIn === true;
  const standaloneNativeSignIn = interactiveSignIn && !nativeSession?.userId;
  const showSignInFields = !nativeSession || interactiveSignIn;
  const publicAccountsAvailable = $derived(publicAccountOrigin && publicAccountOrigin === origin
    && !session && !resumeRetry && !signingIn && !signingOut);
  const entryUrl = new SvelteURL(location.href);
  const selectedPublicId = entryUrl.searchParams.get('workspace');
  const entryRoute = readRoute(entryUrl.hash);
  // Older record links have no workspace query and were issued from Personal.
  const personalEntry = entryUrl.searchParams.get('personal') === '1'
    || (selectedPublicId === null && (entryRoute.publicId !== undefined
      || entryRoute.reminderPublicId !== undefined || entryRoute.localDate !== undefined));
  let startupSelection = $state.raw<{ userId: string; publicId: string | null }>();
  const documentWorkspaceId = $derived(selectedPublicId ?? startupSelection?.publicId ?? null);
  entryUrl.searchParams.delete('workspace');
  entryUrl.searchParams.set('personal', '1');
  entryUrl.hash = '#/inbox';
  const personalHref = entryUrl.href;
  const savedPosition: PlannerHistory | undefined = history.state?.klaxonPlanner;
  let historyKey = savedPosition?.key ?? performance.timeOrigin;
  let routePosition: HistoryPosition = savedPosition ?? { index: 0 };
  let route = $state.raw(readRoute(location.hash, routePosition.taskView, routePosition.taskViewDate, routePosition.taskViewReminder));
  /** Thoughts, the Notes page's other tab. `#/capture`, the old Capture page, opens it ready to type. */
  const thoughtsHref = routeHref(readRoute(captureHref));
  /** The day the Notes tab last showed, so coming back from Thoughts returns to it. */
  let notesDate: string | undefined = untrack(() => route.view.id === 'dayNotes' ? route.localDate : undefined);
  const childRecovery = createDraftRecovery(() => routeHref(route));
  let routeWarning = $state('');
  let shareMessage = $state('');
  let androidIntentsMounted = $state(false);
  let takingAndroidIntents = false;
  let androidIntentsRequested = false;
  let detailDirty = $state(false);
  let pageDirty = $state(false);
  let workspaceCreationUncertain = $state(false);
  let startupWritePending = $state(false);
  let captureDraft = $state.raw<CaptureDraft>();
  let restoringHistory = false;
  let taskOpener: { publicId: string; element: HTMLElement } | undefined;

  let filter = $state<TaskStatus>('inbox');
  // Inbox, Ready and Done stay one tap away; the less-used statuses sit behind a labeled overflow.
  const pinnedFilters: TaskStatus[] = ['inbox', 'ready', 'done'];
  const overflowFilters: TaskStatus[] = ['in_progress', 'waiting', 'archived'];
  let moreFiltersOpen = $state(false);
  const filterSubtitles: Record<TaskStatus, string> = {
    inbox: 'New captures and imported tickets waiting for triage',
    ready: 'Clarified and ready to plan',
    in_progress: 'Work already under way',
    waiting: 'Delegated or blocked',
    done: 'Completed work',
    archived: 'Set aside and out of your plan',
  };
  function sourceCaption(task: Task) {
    if (task.source?.kind === 'integration') return 'Imported by integration';
    if (task.source?.kind === 'legacy') return 'Imported from Klaxon 1';
  }
  /** Visible provenance for every non-manual row, so imports never pass for manual capture. */
  function rowOrigin(task: Task) {
    const source = task.source;
    if (!source || source.kind === 'manual') return undefined;
    const origin: TaskOrigin = source.kind === 'legacy' ? { kind: 'legacy', label: 'Klaxon 1' } : { kind: source.kind };
    return taskOrigin(origin);
  }
  // The shell's New task button opens a dialog that works from any view without leaving it.
  let newTaskOpen = $state(false);
  let newTaskState = $state<NewTaskState>('clean');
  let toast = $state.raw<CreatedTask>();
  function openNewTask() {
    if (!workspace || accountBusy || document.querySelector('dialog:modal')) return;
    newTaskOpen = true;
  }
  let cursors = $state<(string | null)[]>([null]);
  let pageIndex = $state(0);
  let newTitle = $state('');
  let editing = $state.raw<Task>();
  let editTitle = $state('');
  let editStatus = $state<EditableStatus>('inbox');
  let editInput = $state<HTMLInputElement>();
  let taskHeading = $state<HTMLHeadingElement>();
  let taskList = $state<HTMLUListElement>();
  let pending = $state.raw<Attempt>();
  let recovery = $state.raw<Recovery>();
  let latestTask = $state.raw<Task | null | undefined>();
  let reviewingConflict = $state(false);
  let reviewError = $state('');
  // A session may expire mid-write. Keep drafts only in this page and scoped to the server-confirmed owner and workspace.
  const suspended = new SvelteMap<string, SuspendedDraft>();
  let changeError = $state('');
  let confirmation = $state('');
  let stopWatching: (() => void) | undefined;
  let watchGeneration = 0;
  let destroyed = false;
  // Only an initial automatic desktop resume may carry a capture request across authentication.
  let startupCapture: 'idle' | 'waiting' | 'requested' = 'idle';

  const desktop = nativeSession?.platform === 'windows' || nativeSession?.platform === 'linux' ? nativeSession.platform : undefined;
  const desktopOwner = desktop && nativeOwner;
  const waybar = createWaybarIndicator();
  $effect(() => {
    if (!workspace) waybar?.([]);
  });
  const taskLinkScheme = import.meta.env.KLAXON_TASK_LINK_SCHEME as string;
  let startupOwnerTaskLink: string | null = null;

  const connected = $derived(networkAvailable && connection?.isWebSocketConnected === true);
  let navCounts = $state.raw<NavCounts>();
  /** A phone gets its own Calendar page and bottom bar. Tasks, Projects, Notes and Reminders are one page each at every width. */
  const phoneQuery = '(max-width: 50rem)';
  /** The release version, set at build time; fixture builds have none. */
  const appVersion = import.meta.env.KLAXON_VERSION as string | undefined;
  let launchNotes = $state<'waiting' | 'ready' | 'open' | 'done'>('waiting');
  let alertsReady = $state(!nativeAlerts);
  let desktopBriefing = $state.raw<ScopedBriefing>();
  function openBriefing() {
    navigate('#/dot');
    requestAnimationFrame(() => document.getElementById('dot-briefing-heading')?.scrollIntoView({ block: 'nearest' }));
  }
  let phone = $state(typeof window !== 'undefined' && window.matchMedia(phoneQuery).matches);
  /** What the screen's width says now. `phone` follows it, except while a page holds unsaved work. */
  let narrow = $state(untrack(() => phone));
  $effect(() => {
    const media = window.matchMedia(phoneQuery);
    const update = () => { narrow = media.matches; };
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  });
  // Turning a wide phone swaps the phone page for the desktop one, which would discard what is typed in it.
  // The swap waits until that is saved or discarded.
  $effect(() => {
    if (!hasDraft) phone = narrow;
  });
  /** Open pull requests waiting on the owner: changes requested or failing checks. Shown on the phone's PRs tab. */
  let pullRequestAttention = $state<number>();
  const shellCounts = $derived(navCounts ? {
    // Numbers, not strings, so the shell can hide an empty (0) badge; a partial count reads "99+".
    inbox: navCounts.inbox.partial ? navCounts.inbox.count + '+' : navCounts.inbox.count,
    waiting: navCounts.waiting.partial ? navCounts.waiting.count + '+' : navCounts.waiting.count,
    pullRequests: pullRequestAttention,
  } : { pullRequests: pullRequestAttention });
  /** What the phone More sheet says beside Dot's plan and Reminders. Conveniences: a failed read only hides them. */
  const dot = suggestions(() => pageVisible && session && workspace ? { client: session.client, workspaceId: workspace._id } : undefined);
  const dotPending = $derived(dot.count());
  let phoneMoreOpen = $state(false);
  let remindersDue = $state<number | string>();
  $effect(() => {
    const active = session;
    const current = workspace;
    remindersDue = undefined;
    // This count is only shown in the phone More sheet. Native alerts own their separate schedule.
    if (!active || !current || !phoneMoreOpen || !pageVisible) return;
    // Keep the previous count while refreshing the same workspace on the minute.
    let minute = $state(Math.floor(Date.now() / 60_000));
    const timer = setInterval(() => { minute = Math.floor(Date.now() / 60_000); }, 60_000);
    $effect(() => watchQuery(active.client, remindersApi.due, { workspaceId: current._id, asOf: minute * 60_000 + 59_999, limit: 20 },
      value => { remindersDue = value.partial ? value.items.length + '+' : value.items.length; }, () => { remindersDue = undefined; },
      { showCached: true }));
    return () => clearInterval(timer);
  });
  $effect(() => {
    pullRequestAttention = undefined;
    const active = session;
    const current = workspace;
    if (!active || !current || !pageVisible) return;
    return watchQuery(active.client, pullRequestQueries.list, { workspaceId: current._id, paginationOpts: { cursor: null, numItems: 50 } },
      value => {
        pullRequestAttention = value.page.filter(row => row.verification === 'verified' && row.pullRequest.state === 'open'
          && (row.pullRequest.followUp === 'changes_requested' || row.pullRequest.followUp === 'checks_failed')).length;
      }, () => {}, { showCached: true });
  });
  $effect(() => {
    navCounts = undefined;
    const active = session;
    const current = workspace;
    if (!active || !current || !pageVisible) return;
    // Badge counts are a convenience; a failed read only hides them.
    return watchQuery(active.client, overviewQueries.navCounts, { workspaceId: current._id }, value => { navCounts = value; },
      () => {}, { showCached: true });
  });
  const offline = $derived(!networkAvailable || connection?.isWebSocketConnected === false
    && (connection.hasEverConnected || connection.connectionRetries > 0));
  const pageCurrent = $derived(connected && pageConfirmation !== undefined
    && pageConfirmation.connectionCount === connection?.connectionCount);
  const primaryView = $derived(route.view);
  const detailId = $derived(route.publicId);
  const accountBusy = $derived(signingOut || confirmSignOut || Boolean(signOutError));
  const assignments = $derived(desktopOwner && session && workspace?.ownerId === session.userId
    ? new AssignmentDesk(session.client, workspace._id, JSON.stringify([origin, scopeKey(session, workspace)]))
    : undefined);
  $effect(() => {
    if (connected && !accountBusy) return assignments?.connect();
  });
  // Keep tracking when the window is in the tray. Disconnect, sign-out and
  // workspace changes tear down both the subscription and outstanding reads.
  $effect(() => {
    if (!desktopOwner || !session || !workspace || !connected || accountBusy || workspace.ownerId !== session.userId) return;
    const { client } = session;
    const workspaceId = workspace._id;
    const settings = assignments?.settings;
    const tracker = createWorkTracker((url, runKey, captainQuestions) =>
      nativeInvoke('t3_thread_status', { url, ...(runKey && { runKey }), ...(captainQuestions && { captainQuestions }) }),
      report => client.mutation(observe, { workspaceId, ...report }),
      (projectId, sessions) => nativeInvoke('t3_resumed', { projectId, sessions }),
      settings?.enabled && settings.route.captainQuestions ? captainDelivery(client, workspaceId, settings.route) : undefined);
    const statuses = watchWork<Thread>(client, workspaceId, (links, snapshots) => {
      void tracker.update(links.flatMap(link => {
        const work = snapshots.get(link.publicId);
        if (!work) return [];
        const { state, sourceUpdatedAt, unavailableAt, checkedAt, question, reply } = work;
        const last = unavailableAt !== undefined ? null :
          state && sourceUpdatedAt !== undefined ? { state, sourceUpdatedAt, question } : undefined;
        return [{ ...link, previousAttempt: unavailableAt ?? checkedAt ?? null, last, reply }];
      }));
    });
    const pages = watchPages<Thread>(25, (paginationOpts, receive, fail) =>
      client.onUpdate(tracked, { workspaceId, paginationOpts }, receive, fail),
    statuses.update, tracker.stop, Infinity);
    return () => { tracker.stop(); pages.stop(); statuses.stop(); };
  });

  // Wait for automatic session recovery before consuming a cold launch. Null disarms both slots.
  const androidIntentScope = $derived(!androidIntentsMounted || signingIn || (session && !workspace && !workspaceError)
    ? undefined : session && workspace && !accountBusy ? scopeKey(session, workspace) : null);
  const nativeCaptureScope = $derived(nativeSession
    && session && workspace && workspace.ownerId === session.userId
    ? workspaceScope(session, workspace) : undefined);
  const captureDirty = $derived(hasCaptureDraft(captureDraft));
  const readyToEdit = $derived(Boolean(page && pageCurrent && !readError && !pending && !recovery
    && !accountBusy && !detailId && !captureDirty));
  const editDirty = $derived(Boolean(editing && (editTitle !== editing.title || editStatus !== editing.status)));
  const hasTaskDraft = $derived(Boolean(pending || recovery || editDirty || newTitle));
  const hasDraft = $derived(hasTaskDraft || captureDirty || detailDirty || pageDirty || newTaskState !== 'clean');
  const uncertainWrite = $derived(Boolean(pending || recovery?.kind === 'unconfirmed' || captureDraft?.attempt || workspaceCreationUncertain
    || startupWritePending || newTaskState === 'uncertain'));
  const navigationLocked = $derived(!connected || Boolean(pending || detailId) || editDirty || captureDirty || confirmSignOut);
  // Only a normal launch on the Board may interrupt with release notes. Let the
  // native share, reminder, capture and task-link handlers take priority.
  $effect(() => {
    if (!hasReleaseNotes || !appVersion || launchNotes !== 'ready' || !alertsReady || !workspace || !pageVisible) return;
    const eligible = entryRoute.view.id === 'board' && primaryView.id === 'board' && !detailId && !accountBusy
      && !hasDraft && !newTaskOpen && !quickTarget && !document.querySelector('dialog:modal');
    launchNotes = eligible && recordVersion(appVersion) ? 'open' : 'done';
  });
  const tasks = $derived.by(() => {
    const rows = page?.page ?? [];
    if (!pageCurrent || !pending || pending.status !== filter || pending.cursor !== cursors[pageIndex]) return rows;
    const { command } = pending.operation;
    if (command.kind === 'task.create') return rows;
    return rows.flatMap(row => {
      if (row.publicId !== command.publicId) return [row];
      if (command.patch.status && command.patch.status !== filter) return [];
      return [{ ...row, ...command.patch }];
    });
  });

  onMount(() => {
    discoverPlannerUpdate();
    const launchLink = nativeDevelopment?.platform === 'windows' && location.hash.startsWith('#taskLink=')
      ? new URLSearchParams(location.hash.slice(1)).get('taskLink') : null;
    function activateTask(event: Event) {
      if (event instanceof CustomEvent && typeof event.detail === 'string') {
        if (desktopOwner && startupCapture !== 'idle') {
          if (parseNativeTaskLink(event.detail, taskLinkScheme)) startupOwnerTaskLink = event.detail;
        } else {
          openNativeTaskLink(event.detail, session, workspace);
        }
      }
    }
    // Linux and Windows dispatch the same desktop activation events.
    if (desktop) {
      startupCapture = nativeDevelopment && location.hash === '#quickCapture=1' ? 'requested' : 'waiting';
      window.addEventListener('klaxon-windows-task-link', activateTask);
      window.addEventListener('klaxon-windows-quick-capture', requestDesktopCapture);
    }
    routePosition = { ...routePosition, taskView: detailId ? route.view.id : undefined };
    // The old Capture address opens Thoughts with its composer ready, once the workspace is open.
    if (location.hash === captureHref) createFocus = 'capture';
    writeHistory(route, routePosition, true);
    if (nativeSession) {
      if (nativeSession.platform === 'android') {
        window.addEventListener('klaxon-android-intent-ready', takeAndroidIntents);
        document.addEventListener('visibilitychange', resumeAndroidIntents);
        androidIntentsMounted = true;
      }
      void openSession(true, launchLink);
    }
    const workers = navigator.serviceWorker;
    function openReminder(event: MessageEvent) {
      if (!workers?.controller || event.source !== workers.controller) return;
      const publicId = session && workspace?.ownerId === session.userId ? workspace.publicId : null;
      if (event.data?.type === 'KLAXON_REMINDER_WORKSPACE') {
        event.ports[0]?.postMessage({ workspacePublicId: publicId });
      } else if (publicId && event.data?.workspacePublicId === publicId
          && event.data.type === 'KLAXON_OPEN_REMINDERS' && event.data.route === '#/reminders') {
        if (!Object.hasOwn(event.data, 'reminderPublicId')) navigate('#/reminders');
        else if (validReminderLinkId(event.data.reminderPublicId)) navigate(reminderHref(event.data.reminderPublicId));
      }
    }
    workers?.addEventListener('message', openReminder);
    return () => {
      workers?.removeEventListener('message', openReminder);
      if (androidIntentsMounted) {
        window.removeEventListener('klaxon-android-intent-ready', takeAndroidIntents);
        document.removeEventListener('visibilitychange', resumeAndroidIntents);
        androidIntentsMounted = false;
      }
      if (desktop) {
        window.removeEventListener('klaxon-windows-task-link', activateTask);
        window.removeEventListener('klaxon-windows-quick-capture', requestDesktopCapture);
      }
    };
  });

  function requestDesktopCapture() {
    if (startupCapture === 'idle') openDesktopCapture();
    else startupCapture = 'requested';
  }

  function openDesktopCapture() {
    if (!nativeCaptureScope || accountBusy
      || destroyed || uncertainWrite || restoringHistory
      || (launchNotes !== 'open' && document.querySelector('dialog:modal'))) return;
    if (routeHref(route) === thoughtsHref) {
      createFocus = 'capture';
    } else {
      quickCreate('capture');
    }
  }

  $effect(() => {
    if (!hasDraft && suspended.size === 0) return;
    function preventUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener('beforeunload', preventUnload);
    return () => window.removeEventListener('beforeunload', preventUnload);
  });

  $effect(() => {
    if (!hasDraft && !accountBusy) routeWarning = '';
  });

  onDestroy(() => {
    destroyed = true;
    waybar?.([]);
    watchGeneration++;
    stopWatching?.();
    session?.dispose();
  });

  // A connection can stop recovering by itself, for example after the phone sleeps, until the app is reopened. While
  // the planner is in view and the device is online, a connection that stays down this long is opened again on the same
  // sign-in, keeping drafts as a session renewal does. Each further attempt waits longer, until one connects.
  const stalledConnectionDelaysMs = [20_000, 60_000, 120_000, 300_000];
  // Coming back to the app with the socket down asks the client to retry now rather than wait out its backoff, which
  // grows to 16 seconds while the app is in the background. If that has not connected after this long, reopen it.
  const returnedReconnectDelayMs = 4_000;
  // A socket that drops usually comes back within a moment. Only then does the planner say it is reconnecting.
  const reconnectNoticeDelayMs = 3_000;
  let reconnectAttempts = 0;
  let returnedDisconnected = $state(0);
  let reconnectNoticeDue = $state(false);
  const socketDown = $derived(connection?.isWebSocketConnected === false);
  $effect(() => {
    if (connection?.isWebSocketConnected) {
      reconnectAttempts = 0;
      returnedDisconnected = 0;
    }
  });
  $effect(() => {
    // Count only time in the foreground. A desktop focus event may arrive without a visibility change.
    void returnedDisconnected;
    reconnectNoticeDue = false;
    if (!socketDown || !pageVisible || !networkAvailable) return;
    const timer = setTimeout(() => { reconnectNoticeDue = true; }, reconnectNoticeDelayMs);
    return () => clearTimeout(timer);
  });
  $effect(() => {
    const active = session;
    const returned = returnedDisconnected;
    if (!active || !socketDown || !pageVisible || !networkAvailable || signingIn || signingOut || accountBusy) return;
    const delay = returned ? returnedReconnectDelayMs
      : stalledConnectionDelaysMs[Math.min(reconnectAttempts, stalledConnectionDelaysMs.length - 1)];
    const timer = setTimeout(() => {
      returnedDisconnected = 0;
      reconnectSession(active);
    }, delay);
    return () => clearTimeout(timer);
  });

  function reconnectSession(active: Session) {
    if (destroyed || session !== active || signingIn || signingOut) return;
    reconnectAttempts++;
    const next = active.reconnect();
    clearSession('', true, true);
    active.dispose();
    session = next;
    next.start();
  }

  function visibilityChanged() {
    pageVisible = document.visibilityState !== 'hidden';
    if (pageVisible) returnedToApp();
  }

  // Phones report a return as a visibility change. A desktop window can come back without one, after the computer
  // sleeps or from behind other windows, so focus and pageshow count too.
  function returnedToApp() {
    if (document.visibilityState === 'hidden') return;
    // The online and offline events can be missed while the app is in the background; ask again on return.
    discoverPlannerUpdate(!browserOnline);
    browserOnline = navigator.onLine;
    if (!session || !socketDown || !browserOnline) return;
    session.reconnectNow();
    returnedDisconnected = Date.now();
  }

  $effect(() => {
    if (androidIntentScope !== undefined) untrack(takeAndroidIntents);
  });

  function resumeAndroidIntents() {
    if (document.visibilityState === 'visible') void takeAndroidIntents();
  }

  async function takeAndroidIntents() {
    if (destroyed || androidIntentScope === undefined) return;
    androidIntentsRequested = true;
    if (takingAndroidIntents) return;
    takingAndroidIntents = true;
    try {
      do {
        androidIntentsRequested = false;
        await takeAndroidShare();
        await takeAndroidTaskLink();
      } while (androidIntentsRequested && !destroyed && androidIntentScope !== undefined);
    } finally {
      takingAndroidIntents = false;
      if (androidIntentScope && launchNotes === 'waiting') launchNotes = 'ready';
    }
  }

  async function takeAndroidSlot(command: 'take_android_share' | 'take_android_task_link', args: {accept: boolean; scope?: string}) {
    const active = session;
    const personal = workspace;
    const scope = androidIntentScope;
    try {
      return await nativeInvoke<string | null>(command, args);
    } catch {
      // A rejected IPC call can leave the one-shot native delivery in its slot.
      if (destroyed || active !== session || personal !== workspace || scope !== androidIntentScope) return null;
      return nativeInvoke<string | null>(command, args);
    }
  }

  async function takeAndroidTaskLink() {
    if (destroyed || androidIntentScope === undefined) return;
    const active = session;
    const personal = workspace;
    const accept = androidIntentScope !== null;
    try {
      const uri = await takeAndroidSlot('take_android_task_link', { accept });
      if (uri && accept) openNativeTaskLink(uri, active, personal);
    } catch {
      // Leave the current view intact if the native bridge is unavailable.
    }
  }

  function openNativeTaskLink(uri: string, active: Session | undefined, personal: Workspace | undefined) {
    if (destroyed || !active || active !== session || !personal || personal !== workspace || accountBusy) return;
    const link = parseNativeTaskLink(uri, taskLinkScheme);
    if (!link || link.workspaceId !== personal.publicId || uncertainWrite || !canNavigate()) return;
    openTaskFrom(link.taskId);
  }

  async function takeAndroidShare() {
    try {
      const active = session;
      const personal = workspace;
      const args = androidIntentScope
        ? { accept: true, scope: androidIntentScope }
        : { accept: false };
      const text = await takeAndroidSlot('take_android_share', args);
      if (!text || text.length > captureBodyLimit || !text.trim() || !args.accept
        || destroyed || active !== session || personal !== workspace || accountBusy) return;
      if (hasDraft || uncertainWrite || restoringHistory) {
        shareMessage = 'Shared text was discarded because another draft is open. Share it again after saving or discarding your draft.';
        return;
      }
      // A share lands in Thoughts, in the composer, ready to save.
      navigate(captureHref);
      if (routeHref(route) !== thoughtsHref) return;
      shareMessage = '';
      captureDraft = { body: text };
      createFocus = 'capture';
    } catch {
      // A failed or missing native bridge leaves the current view and draft intact.
    }
  }

  function scopeKey(active: Session, personal: Workspace) {
    return JSON.stringify([active.userId, personal._id, personal.publicId]);
  }

  function workspaceScope(active: Session, personal: Workspace) {
    return { userId: active.userId, workspaceId: personal._id, workspacePublicId: personal.publicId };
  }

  function workspaceUnavailable(active: Session, personal: Workspace) {
    if (session !== active || workspace !== personal) return;
    withdrawnDeliveryCleanup.set(active, clearReminderPushDevice(active.client, workspaceScope(active, personal), false));
    suspended.delete(scopeKey(active, personal));
    stopTaskPage();
    clearWorkspaceDrafts();
    workspace = undefined;
    quickTarget = undefined;
    workspaceError = 'This workspace is no longer available.';
  }

  async function confirmCaptureWorkspace(active: Session, personal: Workspace) {
    const count = active.client.connectionState().connectionCount;
    const current = () => !destroyed && !accountBusy && session === active && workspace === personal && connected
      && active.client.connectionState().isWebSocketConnected && active.client.connectionState().connectionCount === count;
    if (!current()) return false;
    try {
      const confirmed = await active.readCurrentOwnedWorkspace(personal.publicId);
      if (!current()) return false;
      if (confirmed.ownerId === active.userId && confirmed._id === personal._id && confirmed.publicId === personal.publicId) return true;
    } catch (error) {
      if (!current()) return false;
      const code = errorCode(error);
      if (code === 'UNAUTHENTICATED') active.expire();
      if (code !== 'WORKSPACE_UNAVAILABLE' && code !== 'FORBIDDEN') return false;
    }
    workspaceUnavailable(active, personal);
    return false;
  }

  function writeHistory(next: Route, position: HistoryPosition, replace: boolean) {
    // An open sheet or sub-page holds the entry on top (see ui/back-layer). A new page takes that entry over.
    const overLayer = takeLayerEntry();
    const state = { ...withoutLayer(history.state), klaxonPlanner: { ...position, key: historyKey } };
    const url = new SvelteURL(location.href);
    let href = routeHref(next);
    if (url.searchParams.get('workspace') !== documentWorkspaceId) {
      if (documentWorkspaceId === null) url.searchParams.delete('workspace');
      else url.searchParams.set('workspace', documentWorkspaceId);
      url.hash = href;
      href = url.href;
    }
    if (replace || overLayer) history.replaceState(state, '', href);
    else history.pushState(state, '', href);
  }

  function canNavigate() {
    if (restoringHistory) return false;
    if (!hasDraft && !accountBusy) return true;
    // An open task saves by itself, so it has no Save or Discard to point to: closing it saves, or asks first.
    routeWarning = detailDirty ? 'This task has changes that are not saved yet. Try again in a moment, or close the task first.'
      : hasDraft ? 'Save or discard your draft before leaving this view.' : 'Finish signing out before leaving this view.';
    return false;
  }

  function guardWorkspaceLink(event: MouseEvent) {
    if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && !canNavigate()) event.preventDefault();
  }

  function commitRoute(next: Route, position: HistoryPosition) {
    const previous = route;
    routePosition = position;
    if (routeHref(next) === routeHref(previous) && next.view.id === previous.view.id) return;
    launchNotes = 'done';
    routeWarning = '';
    shareMessage = '';
    childRecovery.restore();
    quickTarget = undefined;
    route = next;
    if (previous.view.id !== next.view.id) {
      if (next.view.id === 'inbox') {
        // Let Waiting release its task subscription before opening the Inbox page.
        void tick().then(() => { if (!destroyed && !stopWatching) watchPage(); });
      } else stopTaskPage();
    }
    clearEdit();
    captureDraft = undefined;
    if (next.view.id === 'dayNotes') notesDate = next.localDate;
    detailDirty = false;
    pageDirty = false;
    workspaceCreationUncertain = false;
    startupWritePending = false;
    if (previous.publicId && previous.view.id === next.view.id && !next.publicId) {
      void restoreTaskFocus(previous.publicId);
    } else if (previous.view.id !== next.view.id) {
      taskOpener = undefined;
    }
  }

  function positionFor(next: Route): HistoryPosition {
    return {
      index: routePosition.index + 1,
      taskView: next.publicId ? next.view.id : undefined,
      taskViewDate: next.publicId ? next.localDate : undefined,
      taskViewReminder: next.publicId ? next.reminderPublicId : undefined,
      parentIndex: next.publicId ? (route.publicId ? routePosition.parentIndex : routePosition.index) : undefined,
    };
  }

  function navigate(href: string) {
    const next = readRoute(href, route.view.id, route.localDate, route.reminderPublicId);
    if (routeHref(next) === routeHref(route) || !canNavigate()) return;
    const position = positionFor(next);
    writeHistory(next, position, false);
    commitRoute(next, position);
  }

  function openUpdates(event: MouseEvent) {
    event.preventDefault();
    navigate('#/settings');
    if (route.view.id !== 'settings') return;
    // Let the shell reset its scroll position and focus the page first.
    requestAnimationFrame(() => {
      const updates = document.getElementById('app-updates');
      updates?.focus({ preventScroll: true });
      updates?.scrollIntoView({ block: 'center' });
    });
  }

  function quickCreate(kind: 'task'|'capture') {
    if (!canNavigate()) return;
    const href = kind === 'task' ? '#/inbox' : thoughtsHref;
    navigate(href);
    if (routeHref(route) !== href) return;
    if (kind === 'task') {
      clearEdit();
      if (filter !== 'inbox') {
        filter = 'inbox';
        cursors = [null];
        pageIndex = 0;
        watchPage();
      }
    }
    createFocus = kind;
  }

  $effect(() => {
    const kind = createFocus;
    if (!kind || (kind === 'task' ? !readyToEdit : !connected && !nativeCaptureScope)) return;
    createFocus = undefined;
    void tick().then(() => {
      document.querySelector<HTMLElement>(kind === 'task' ? '#new-title' : 'textarea[data-quick-capture]')?.focus();
    });
  });

  function historyChanged() {
    const hash = location.hash;
    const state: PlannerHistory | undefined = history.state?.klaxonPlanner;
    const position: HistoryPosition | undefined = state?.key === historyKey ? state : undefined;
    if ((state && !position) || new SvelteURL(location.href).searchParams.get('workspace') !== documentWorkspaceId) {
      // A same-document Back can reach a previous account's pinned task, even
      // when the current workspace contains the very same task public ID.
      routePosition = { ...routePosition, index: state?.index ?? routePosition.index + 1, parentIndex: undefined };
      restoringHistory = false;
      writeHistory(route, routePosition, true);
      return;
    }
    if (restoringHistory) {
      if (position?.index === routePosition.index && hash === routeHref(route)) restoringHistory = false;
      return;
    }
    const next = readRoute(hash, position?.taskView ?? route.view.id, position ? position.taskViewDate : route.localDate,
      position ? position.taskViewReminder : route.reminderPublicId);
    if (hash === routeHref(route) && next.view.id === route.view.id) {
      if (position) routePosition = position;
      return;
    }
    if (!position && routeHref(next) === routeHref(route) && next.view.id === route.view.id) {
      // An older address of the page that is showing, such as #/capture on Thoughts: tidy the address and stay,
      // keeping whatever is typed.
      routePosition = { ...routePosition, index: routePosition.index + 1 };
      writeHistory(route, routePosition, true);
      if (hash === captureHref) createFocus = 'capture';
      return;
    }
    if (!canNavigate()) {
      if (position && position.index !== routePosition.index) {
        restoringHistory = true;
        history.go(routePosition.index - position.index);
      } else {
        // Restore the URL after an address-bar edit, which has no app history state.
        if (!position) routePosition = { ...routePosition, index: routePosition.index + 1 };
        writeHistory(route, routePosition, true);
      }
      return;
    }
    const nextPosition = position ?? positionFor(next);
    if (!position || hash !== routeHref(next)) writeHistory(next, nextPosition, true);
    commitRoute(next, nextPosition);
    if (hash === captureHref && routeHref(route) === thoughtsHref) createFocus = 'capture';
  }

  /** Show the Notes page's other tab. Notes comes back on the day it last showed. */
  function selectNotesView(view: NotesView) {
    navigate(view === 'thoughts' ? thoughtsHref : notesDate ? dayNoteHref(notesDate) : '#/day-notes');
  }

  function openTask(event: MouseEvent, publicId: string) {
    if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    openTaskFrom(publicId, event.currentTarget);
  }

  function openTaskFrom(publicId: string, opener: EventTarget | null = document.activeElement) {
    const previous = route;
    navigate(taskHref(publicId));
    if (route !== previous && route.publicId === publicId && opener instanceof HTMLElement) {
      taskOpener = { publicId, element: opener };
    }
  }

  function closeTask() {
    if (hasTaskDraft || captureDirty || accountBusy || restoringHistory) return;
    // TaskDetail completes its discard confirmation before calling onClose.
    detailDirty = false;
    if (routePosition.parentIndex !== undefined) {
      history.go(routePosition.parentIndex - routePosition.index);
      return;
    }
    const next = { view: route.view, localDate: route.localDate, reminderPublicId: route.reminderPublicId };
    const position = { index: routePosition.index };
    writeHistory(next, position, true);
    commitRoute(next, position);
  }

  function reportDetailDirty(dirty: boolean) {
    detailDirty = dirty;
  }

  async function restoreTaskFocus(publicId: string) {
    await tick();
    await new Promise(requestAnimationFrame);
    if (destroyed || detailId || !session) return;
    const focused = document.activeElement;
    if (focused !== document.body && !focused?.classList.contains('planner-main')) return;
    const opener = taskOpener?.publicId === publicId ? taskOpener.element : undefined;
    taskOpener = undefined;
    const link = taskList?.querySelector<HTMLAnchorElement>(`a[data-task-link="${CSS.escape(publicId)}"]`);
    const returnTarget = opener?.getClientRects().length ? opener : link ?? taskHeading;
    returnTarget?.focus();
  }

  /** `renewing` keeps this device's reminder delivery: the same sign-in continues on a new connection. */
  function clearSession(message = '', preserveDraft = false, renewing = false) {
    launchNotes = 'done';
    startupCapture = 'idle';
    startupOwnerTaskLink = null;
    if (preserveDraft && !renewing && session && workspace) {
      void clearReminderPushDevice(session.client, workspaceScope(session, workspace), false);
    }
    const children = preserveDraft ? childRecovery.capture() : new Map();
    if (!preserveDraft) clearStartupSelection();
    if (preserveDraft && session && workspace && (hasDraft || children.size)) {
      suspended.set(scopeKey(session, workspace), {
        recovery: pending ? { kind: 'unconfirmed', attempt: pending } : recovery,
        editor: editing && editDirty ? { task: editing, title: editTitle, status: editStatus } : undefined,
        capture: captureDirty ? captureDraft : undefined,
        children,
        route,
        newTitle,
        filter,
      });
    }
    watchGeneration++;
    stopWatching = undefined;
    session = undefined;
    connection = undefined;
    workspace = undefined;
    quickTarget = undefined;
    workspaceError = '';
    workspaceLoading = false;
    page = undefined;
    pageConfirmation = undefined;
    readError = '';
    filter = 'inbox';
    cursors = [null];
    pageIndex = 0;
    clearWorkspaceDrafts();
    signOutError = '';
    confirmSignOut = false;
    signInMessage = message;
  }

  function clearWorkspaceDrafts() {
    childRecovery.restore();
    shareMessage = '';
    clearEdit();
    newTitle = '';
    pending = undefined;
    clearRecovery();
    captureDraft = undefined;
    pageDirty = false;
    workspaceCreationUncertain = false;
    startupWritePending = false;
    detailDirty = false;
    taskOpener = undefined;
    routeWarning = '';
    changeError = '';
    confirmation = '';
  }

  async function submitSignIn(event: SubmitEvent) {
    event.preventDefault();
    const login = username.trim();
    if (signingIn || signingOut || resumeRetry || accountMode || !networkAvailable || (showSignInFields && (!login || !password))) return;
    await openSession(false);
  }

  function enterAccountForm(mode: 'register' | 'recover') {
    if (!publicAccountsAvailable || !networkAvailable) return;
    password = '';
    signInMessage = '';
    accountNotice = '';
    accountMode = mode;
  }

  async function returnToSignIn(login: string, notice = '') {
    accountMode = undefined;
    accountNotice = notice;
    username = login;
    password = '';
    await tick();
    document.getElementById(login ? 'password' : 'username')?.focus();
  }

  async function openSession(resume: boolean, launchLink: string | null = null) {
    const login = username.trim();
    const secret = password;
    password = '';
    signingIn = true;
    signInMessage = '';
    accountNotice = '';
    try {
      if (resume && desktop && startupCapture !== 'idle') {
        try {
          if (await nativeInvoke<boolean>(`${desktop}_capture_ready`)) startupCapture = 'requested';
        } catch {
          // A failed tray handoff must still allow the protected planner session to resume.
        }
        if (destroyed) return;
        if (desktopOwner) {
          try {
            const uri = await nativeInvoke<string | null>(`${desktop}_take_task_link`);
            // A warm event can arrive after the native take but before its reply.
            if (uri && parseNativeTaskLink(uri, taskLinkScheme)) startupOwnerTaskLink ??= uri;
          } catch {
            // Session recovery also works when native task-link delivery is unavailable.
          }
          if (destroyed) return;
        }
      }
      if (!resume && nativeSession?.platform === 'android') {
        await nativeInvoke('take_android_share', { accept: false });
        await nativeInvoke('take_android_task_link', { accept: false });
      }
      const events: Parameters<typeof signIn>[3] = {
        connection: state => { connection = state; },
        authenticated: () => {
          if (!workspace && !workspaceError) {
            void loadWorkspace(launchLink);
            launchLink = null;
          }
        },
        expired: message => {
          // A native revoke can require a later resume after the owner has confirmed discard.
          clearSession(standaloneNativeSignIn ? 'The saved session could not be confirmed.' : message, !signingOut);
          if (standaloneNativeSignIn) resumeRetry = { launchLink: null };
        },
      };
      const credentials = interactiveSignIn && !resume ? { username: login, password: secret } : undefined;
      const opened = nativeSession
        ? await openNativeSession(events, resume, credentials)
        : await signIn(origin, login, secret, events);
      resumeRetry = undefined;
      if (!opened) {
        if (appVersion) recordVersion(appVersion, true);
        startupCapture = 'idle';
        startupOwnerTaskLink = null;
        return;
      }
      if (destroyed) {
        opened.dispose();
        return;
      }
      if (credentials) username = '';
      session = opened;
      opened.start();
    } catch (error) {
      if (!destroyed) {
        session?.dispose();
        clearSession(error instanceof SignInError ? error.message : 'Could not start your session. Try again.');
        if (resume && standaloneNativeSignIn) resumeRetry = { launchLink };
      }
    } finally {
      signingIn = false;
    }
  }

  function clearStartupSelection() {
    if (!startupSelection) return;
    startupSelection = undefined;
    // Personal has a bare URL for every owner. Retire this selection's history
    // even when only its account, and not its workspace query, changes.
    historyKey++;
    const next = { view: route.view };
    const position = { index: routePosition.index };
    writeHistory(next, position, true);
    commitRoute(next, position);
  }

  async function loadWorkspace(launchLink: string | null = null) {
    const active = session;
    if (!active || workspaceLoading || signingOut) return;
    workspaceLoading = true;
    workspaceError = '';
    try {
      if (startupSelection && startupSelection.userId !== active.userId) clearStartupSelection();
      const requestedId = selectedPublicId ?? startupSelection?.publicId ?? null;
      const useStartup = requestedId === null && !personalEntry && !startupSelection;
      const selected = requestedId === null
        ? await active.client.mutation(api.ensurePersonal, useStartup ? { openStartup: true } : {})
        : await active.client.query(api.getOwned, { publicId: requestedId });
      if (active !== session || destroyed) return;
      if (selected.ownerId !== active.userId || (requestedId !== null && selected.publicId !== requestedId)) {
        throw new Error('Workspace did not match the session and requested public ID');
      }
      if (useStartup) {
        // Keep this document in the same workspace across session renewal. A
        // link copied from the chosen workspace must also work after a reset.
        startupSelection = { userId: active.userId, publicId: selected.startupOverride ? selected.publicId : null };
        if (startupSelection.publicId) writeHistory(route, routePosition, true);
      }
      const key = scopeKey(active, selected);
      const draft = suspended.get(key);
      if (draft) {
        suspended.delete(key);
        if (routeHref(draft.route) !== routeHref(route)) {
          const position = { index: routePosition.index, taskView: draft.route.publicId ? draft.route.view.id : undefined,
            taskViewDate: draft.route.publicId ? draft.route.localDate : undefined,
            taskViewReminder: draft.route.publicId ? draft.route.reminderPublicId : undefined };
          writeHistory(draft.route, position, true);
          commitRoute(draft.route, position);
        }
        filter = draft.filter;
        newTitle = draft.newTitle;
        recovery = draft.recovery;
        captureDraft = draft.capture;
        if (draft.editor) {
          editing = draft.editor.task;
          editTitle = draft.editor.title;
          editStatus = draft.editor.status;
        }
      }
      childRecovery.restore(draft?.children);
      workspace = selected;
      void reconcileReminderPushBinding(active.client, workspaceScope(active, selected));
      watchPage();
      const captureRequested = startupCapture === 'requested';
      const taskLink = startupOwnerTaskLink ?? launchLink;
      startupOwnerTaskLink = null;
      startupCapture = 'idle';
      if (captureRequested) openDesktopCapture();
      else if (taskLink) openNativeTaskLink(taskLink, active, selected);
      else if (desktopOwner && launchNotes === 'waiting') launchNotes = 'ready';
    } catch (error) {
      if (active !== session || destroyed) return;
      startupCapture = 'idle';
      startupOwnerTaskLink = null;
      if (errorCode(error) === 'UNAUTHENTICATED') active.expire();
      else if (selectedPublicId === null && !personalEntry && errorCode(error) === 'WORKSPACE_UNAVAILABLE') {
        workspaceError = 'Your startup workspace is no longer available.';
      } else workspaceError = selectedPublicId !== null ? 'Could not open the selected workspace.' : 'Could not open your workspace.';
    } finally {
      if (active === session) workspaceLoading = false;
    }
  }

  function watchPage() {
    const active = session;
    const personal = workspace;
    if (!active || !personal || route.view.id !== 'inbox') return;
    const generation = ++watchGeneration;
    stopWatching?.();
    page = undefined;
    pageConfirmation = undefined;
    readError = '';
    stopWatching = watchQuery(active.client, api.listTasks, {
      workspaceId: personal._id,
      // Inbox and Waiting leave out tasks that track a discovered pull request; Pull requests lists those.
      filter: { kind: filter === 'inbox' || filter === 'waiting' ? 'backlog' : 'rankedStatus', status: filter },
      paginationOpts: { cursor: cursors[pageIndex], numItems: pageSize },
    }, result => {
      if (generation !== watchGeneration) return;
      page = result;
      pageConfirmation = { at: new Date(), connectionCount: active.client.connectionState().connectionCount };
      readError = '';
    }, error => {
      if (generation !== watchGeneration) return;
      const code = errorCode(error);
      if (code === 'UNAUTHENTICATED') {
        active.expire();
        return;
      }
      if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') {
        workspaceUnavailable(active, personal);
        return;
      }
      page = undefined;
      pageConfirmation = undefined;
      readError = 'Could not load tasks.';
    });
  }

  function stopTaskPage() {
    watchGeneration++;
    stopWatching?.();
    stopWatching = undefined;
    page = undefined;
    pageConfirmation = undefined;
    readError = '';
  }

  function changeFilter(status: TaskStatus) {
    if (navigationLocked || status === filter) return;
    moreFiltersOpen = false;
    filter = status;
    cursors = [null];
    pageIndex = 0;
    clearEdit();
    watchPage();
  }

  function goToPage(direction: -1 | 1) {
    if (navigationLocked || (direction === -1 && pageIndex === 0)) return;
    if (direction === 1) {
      if (!page || page.isDone) return;
      cursors = [...cursors.slice(0, pageIndex + 1), page.continueCursor];
    }
    pageIndex += direction;
    clearEdit();
    watchPage();
  }

  function requestSignOut() {
    if (hasDraft) confirmSignOut = true;
    else void submitSignOut();
  }

  async function submitSignOut() {
    const active = session;
    if (!active || signingOut) return;
    if (workspace) suspended.delete(scopeKey(active, workspace));
    confirmSignOut = false;
    signingOut = true;
    signOutError = '';
    try {
      const cleared = await active.signOut(async () => workspace
        ? clearReminderPushDevice(active.client, workspaceScope(active, workspace))
        : (withdrawnDeliveryCleanup.get(active) ?? true));
      if (active === session) clearSession(cleared ? '' :
        'Signed out. Reminder delivery cleanup could not be confirmed. You can turn off notifications for this site in browser settings.');
    } catch {
      if (active === session) signOutError = 'Sign-out could not be confirmed. Reconnect and try again.';
    } finally {
      signingOut = false;
    }
  }

  function startChange(command: TaskCommand) {
    if (!workspace) return;
    void apply({
      operation: { workspaceId: workspace._id, operationId: crypto.randomUUID(), command },
      status: filter,
      cursor: cursors[pageIndex],
    });
  }

  async function apply(attempt: Attempt) {
    const active = session;
    if (!active || pending || !pageCurrent || signingOut || confirmSignOut
      || attempt.operation.workspaceId !== workspace?._id) return;
    pending = attempt;
    clearRecovery();
    changeError = '';
    confirmation = '';
    try {
      // The live client resolves successful mutations after applying their query transition.
      await active.client.mutation(api.applyTask, attempt.operation);
      if (active === session && pending === attempt && !destroyed) {
        confirmation = attempt.operation.command.kind === 'task.create' ? 'Task added.' : 'Task updated.';
      }
    } catch (error) {
      if (active !== session || pending !== attempt || destroyed) return;
      const code = errorCode(error);
      if (code === 'UNAUTHENTICATED') {
        active.expire();
      } else if (workspace && (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN')) {
        workspaceUnavailable(active, workspace);
      } else if ((code === 'REVISION_CONFLICT' || code === 'NOT_FOUND') && attempt.operation.command.kind === 'task.update') {
        const { operation } = attempt;
        recovery = {
          kind: 'conflict', code, revision: conflictRevision(error),
          attempt: { ...attempt, operation: { ...operation, command: attempt.operation.command } },
        };
      } else if (code) {
        changeError = code === 'TASK_PLAN_REVIEW_LIMIT' ? taskPlanReviewLimitMessage : 'The workspace rejected this change.';
      } else {
        recovery = { kind: 'unconfirmed', attempt };
      }
    } finally {
      if (active === session && pending === attempt) {
        pending = undefined;
        if (attempt.operation.command.kind === 'task.update') void restoreEditFocus(attempt.operation.command.publicId);
      }
    }
  }

  function clearRecovery() {
    recovery = undefined;
    latestTask = undefined;
    reviewingConflict = false;
    reviewError = '';
  }

  async function reviewLatest() {
    const active = session;
    const conflict = recovery;
    if (!active || !connected || conflict?.kind !== 'conflict' || reviewingConflict || confirmSignOut) return;
    const { workspaceId, command } = conflict.attempt.operation;
    reviewingConflict = true;
    latestTask = undefined;
    reviewError = '';
    try {
      const task = await active.client.query(api.getTask, { workspaceId, publicId: command.publicId });
      if (active !== session || conflict !== recovery || destroyed) return;
      if (task && conflict.revision !== undefined && task.revision < conflict.revision) {
        reviewError = 'The latest revision is not available yet. Try again.';
      } else {
        latestTask = task;
      }
    } catch (error) {
      if (active !== session || conflict !== recovery || destroyed) return;
      const code = errorCode(error);
      if (code === 'UNAUTHENTICATED') active.expire();
      else if (workspace && (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN')) workspaceUnavailable(active, workspace);
      else reviewError = 'Could not load the latest task. Try again.';
    } finally {
      if (active === session && conflict === recovery) reviewingConflict = false;
    }
  }

  function continueEditing() {
    if (recovery?.kind !== 'conflict' || !latestTask || latestTask.status === 'archived'
      || !page || !connected || confirmSignOut) return;
    const task = latestTask;
    const { patch } = recovery.attempt.operation.command;
    clearRecovery();
    void openEditor(task, patch);
  }

  function submitNewTask(event: SubmitEvent) {
    event.preventDefault();
    const title = newTitle.trim();
    if (!readyToEdit || !title || filter === 'archived') return;
    newTitle = '';
    startChange({ kind: 'task.create', publicId: crypto.randomUUID(), title, status: filter });
  }

  function startEdit(task: Task) {
    if (!readyToEdit || editDirty || task.publicId === editing?.publicId) return;
    void openEditor(task);
  }

  async function openEditor(task: Task, patch: TaskPatch = {}) {
    if (task.status === 'archived') return;
    editing = task;
    editTitle = patch.title ?? task.title;
    editStatus = patch.status ?? task.status;
    await tick();
    editInput?.focus();
  }

  function clearEdit() {
    editing = undefined;
    editTitle = '';
  }

  function cancelEdit() {
    const publicId = editing?.publicId;
    clearEdit();
    if (publicId) void restoreEditFocus(publicId);
  }

  async function restoreEditFocus(publicId: string) {
    const active = session;
    await tick();
    if (!active || active !== session || !taskHeading) return;
    const focused = document.activeElement;
    if (focused !== document.body && focused !== taskHeading) return;
    const button = taskList?.querySelector<HTMLButtonElement>(`button[data-task-id="${CSS.escape(publicId)}"]:enabled`);
    (button ?? taskHeading).focus();
  }

  function submitEdit(event: SubmitEvent) {
    event.preventDefault();
    const title = editTitle.trim();
    if (!readyToEdit || !editing || !title) return;
    const patch: TaskPatch = {};
    if (title !== editing.title) patch.title = title;
    if (editStatus !== editing.status) patch.status = editStatus;
    if (!Object.keys(patch).length) return;
    const { publicId, revision } = editing;
    clearEdit();
    startChange({ kind: 'task.update', publicId, expectedRevision: revision, patch });
    void restoreEditFocus(publicId);
  }
</script>

<svelte:window ononline={() => { browserOnline = true; discoverPlannerUpdate(true); }} onoffline={() => { browserOnline = false; }}
  onfocus={returnedToApp} onpageshow={returnedToApp} onpopstate={historyChanged} onhashchange={historyChanged} />
<svelte:document onvisibilitychange={visibilityChanged} />

{#snippet tasksView()}
  {@const count = page && pageIndex === 0 ? tasks.length + (page.isDone ? '' : '+') : undefined}
  <Panel title="Tasks" subtitle={filterSubtitles[filter]} {count} class="task-panel">
    <div class="status-strip" role="group" aria-label="Task status filter">
      {#each pinnedFilters as status (status)}
        <button aria-pressed={status === filter} disabled={navigationLocked} onclick={() => changeFilter(status)}>
          {taskStatuses[status]}
        </button>
      {/each}
      {#each overflowFilters as status (status)}
        {#if status === filter || moreFiltersOpen}
          <button aria-pressed={status === filter} disabled={navigationLocked} onclick={() => changeFilter(status)}>
            {taskStatuses[status]}
          </button>
        {/if}
      {/each}
      <button class="more-statuses" aria-expanded={moreFiltersOpen} disabled={navigationLocked}
        onclick={() => { moreFiltersOpen = !moreFiltersOpen; }}>More statuses<Icon name={moreFiltersOpen ? 'left' : 'right'} /></button>
    </div>

    {#if readError}
      <div class="inline-notice error" role="alert">
        <Icon name="alert" />
        <div><p>{readError}</p>
          <div class="actions"><button onclick={watchPage} disabled={!connected}>Retry loading tasks</button></div></div>
      </div>
    {/if}

    {#if recovery?.kind === 'unconfirmed'}
      {@const attempt = recovery.attempt}
      <div class="inline-notice error" role="alert">
        <Icon name="alert" />
        <div>
          <p>Could not confirm the change. It may already have been applied. You can safely retry.</p>
          <div class="actions">
            <button class="strong" onclick={() => apply(attempt)} disabled={!pageCurrent || confirmSignOut}>Retry change</button>
            <button onclick={clearRecovery} disabled={confirmSignOut}>Discard retry</button>
          </div>
        </div>
      </div>
    {:else if recovery?.kind === 'conflict'}
      {@const { patch } = recovery.attempt.operation.command}
      <div class="inline-notice error" role="alert">
        <Icon name="alert" />
        <div>
          <p>{recovery.code === 'NOT_FOUND' ? 'This task could not be found.' : 'This task changed elsewhere.'}</p>
          <dl class="change-review">
            {#if patch.title !== undefined}<dt>Your draft title</dt><dd>{patch.title}</dd>{/if}
            {#if patch.status !== undefined}<dt>Your draft status</dt><dd>{taskStatuses[patch.status]}</dd>{/if}
            {#if latestTask}
              <dt>Latest title</dt><dd>{latestTask.title}</dd>
              <dt>Latest status</dt><dd>{taskStatuses[latestTask.status]}</dd>
              <dt>Latest revision</dt><dd>{latestTask.revision}</dd>
            {/if}
          </dl>
          {#if reviewError}
            <p>{reviewError}</p>
          {:else if latestTask === null}
            <p>This task is no longer available.</p>
          {:else if latestTask?.status === 'archived'}
            <p>This task is archived.</p>
          {/if}
          <div class="actions">
            {#if latestTask && latestTask.status !== 'archived'}
              <button class="strong" onclick={continueEditing} disabled={!page || !connected || confirmSignOut}>Continue editing</button>
            {:else}
              <button class="strong" onclick={reviewLatest} disabled={!connected || reviewingConflict || confirmSignOut}>
                {reviewingConflict ? 'Loading latest task…' : 'Review latest task'}
              </button>
            {/if}
            <button onclick={() => {
              if (recovery?.kind !== 'conflict') return;
              const { publicId } = recovery.attempt.operation.command;
              clearRecovery();
              void restoreEditFocus(publicId);
            }} disabled={confirmSignOut}>Discard draft</button>
          </div>
        </div>
      </div>
    {:else if changeError}
      <div class="inline-notice error" role="alert"><Icon name="alert" /><p>{changeError}</p></div>
    {/if}
    {#if pending || confirmation}
      <p class="confirmation" role="status">
        {#if pending}<span class="saving-dot" aria-hidden="true"></span>{:else}<Icon name="check" />{/if}
        <span>{pending ? 'Saving…' : confirmation}</span>
        {#if pending?.operation.command.kind === 'task.create' && !tasks.some(row => row.publicId === pending?.operation.command.publicId)}
          <span class="pending-title">{pending.operation.command.title}</span>
        {/if}
      </p>
    {/if}

    {#if pageConfirmation && !pageCurrent}
      <!-- Freshness only matters when this page may be stale: offline or reconnecting. -->
      <p class="list-message stale">
        Last confirmed <time datetime={pageConfirmation.at.toISOString()}>{pageConfirmation.at.toLocaleString()}</time>
        {#if connected}<span role="status">· Checking for task updates…</span>{/if}
      </p>
    {/if}

    {#if editing}
      <form class="task-form edit" onsubmit={submitEdit}>
        <div class="edit-fields">
          <div class="edit-field edit-title">
            <label for="edit-title">Task title</label>
            <input id="edit-title" bind:this={editInput} bind:value={editTitle} maxlength={titleLimit} required disabled={!readyToEdit} />
          </div>
          <div class="edit-field">
            <label for="edit-status">Task status</label>
            <select id="edit-status" bind:value={editStatus} disabled={!readyToEdit}>
              {#each editableStatuses as status (status)}
                <option value={status}>{taskStatuses[status]}</option>
              {/each}
            </select>
          </div>
        </div>
        <div class="actions">
          <button type="button" onclick={cancelEdit}>Cancel</button>
          <button class="strong" disabled={!readyToEdit || !editTitle.trim()
            || (editTitle.trim() === editing.title && editStatus === editing.status)}>Save</button>
        </div>
        {#if editDirty}<p class="list-message">Save or cancel your edit to switch tasks or pages.</p>{/if}
      </form>
    {:else if filter !== 'archived' && filter !== 'done'}
      <form class="quick-add" onsubmit={submitNewTask}>
        <Icon name="plus" />
        <label class="sr-only" for="new-title">New task title</label>
        <input id="new-title" placeholder={'Add task to ' + taskStatuses[filter]} bind:value={newTitle} maxlength={titleLimit}
          required disabled={!readyToEdit} enterkeyhint="done" autocomplete="off" />
        <button class="add-task" class:armed={Boolean(newTitle.trim())} disabled={!readyToEdit || !newTitle.trim()}>Add task</button>
      </form>
    {/if}

    {#if !page}
      {#if !readError && !offline}<p class="list-message empty" role="status">Loading tasks…</p>{/if}
      {#if !readError && offline}<p class="list-message empty" role="status">Offline. Tasks load when you reconnect.</p>{/if}
    {:else if tasks.length === 0}
      <p class="list-message empty" role="status">
        {offline ? 'No cached tasks on this page.' : `No ${taskStatuses[filter].toLowerCase()} tasks.`}
      </p>
    {:else}
      <ul class="task-rows" aria-label={taskStatuses[filter] + ' tasks'} bind:this={taskList}>
        {#each tasks as task, i (task.publicId)}
          {@const source = sourceCaption(task)}
          {@const sourceId = source ? 'inbox-task-source-' + i : undefined}
          {@const origin = rowOrigin(task)}
          <li data-status={task.status} data-quick-task={task.status === 'archived' ? undefined : task.publicId}>
            <span class="row-mark"><StatusMark status={task.status} /></span>
            <div class="task-summary">
              <a class="task-title" data-task-link={task.publicId} href={taskHref(task.publicId)}
                aria-describedby={sourceId} onclick={event => openTask(event, task.publicId)}>{task.title}</a>
              <!-- The visible origin is paired with a fuller accessible description on imported rows. -->
              {#if origin}<span class="task-meta" aria-hidden={sourceId ? 'true' : undefined}><Icon name={origin.icon} />{origin.label}</span>{/if}
              {#if sourceId}<small class="sr-only" id={sourceId}>{source}</small>{/if}
            </div>
            {#if task.status !== 'archived'}
              <QuickButton title={task.title} disabled={!readyToEdit || editDirty} />
              <button class="row-action" data-task-id={task.publicId} aria-label={'Edit ' + task.title} title="Rename or change status"
                onclick={() => startEdit(task)} disabled={!readyToEdit || editDirty || task.publicId === editing?.publicId}><svg
                  viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4.5 19.5h4l10-10a2.83 2.83 0 0 0-4-4l-10 10v4ZM13.5 6.5l4 4" /></svg></button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}

    {#if pageIndex > 0 || (page && !page.isDone)}
      <nav class="pager" aria-label="Task pages">
        <button onclick={() => goToPage(-1)} disabled={pageIndex === 0 || navigationLocked}><Icon name="left" />Previous page</button>
        <span aria-live="polite">Page {pageIndex + 1}</span>
        <button onclick={() => goToPage(1)} disabled={!page || page.isDone || navigationLocked}>Next page<Icon name="right" /></button>
      </nav>
    {/if}
  </Panel>
{/snippet}

{#snippet signInView()}
  <main class="planner-shell k-auth" data-planner-theme={theme.value}>
    <section class="k-auth-card" aria-labelledby="klaxon-title">
      <div class="k-auth-brand">
        <KlaxonMark size={44} />
        <h1 id="klaxon-title">Klaxon</h1>
        <p>Your tasks, schedule, reminders and Dot in one planner.</p>
      </div>
      <div class="k-auth-panel">
        {#if accountMode && publicAccountsAvailable && publicAccountOrigin}
          <PublicAccountForm mode={accountMode} origin={publicAccountOrigin} initialUsername={username} available={networkAvailable}
            onReturn={returnToSignIn} />
        {:else}
          <h2>Sign in</h2>
          {#if !networkAvailable}<p class="k-auth-notice" role="status"><Icon name="alert" />Offline. Reconnect to sign in.</p>{/if}
          {#if accountNotice}<p class="k-auth-notice" role="status"><Icon name="checkcircle" />{accountNotice}</p>{/if}
          {#if signInMessage}<div class="k-auth-notice k-auth-error" role="alert"><Icon name="alert" /><p>{signInMessage}</p></div>{/if}
          {#if resumeRetry}
            <button class="k-primary k-auth-submit" disabled={signingIn || !networkAvailable}
              onclick={() => openSession(true, resumeRetry?.launchLink)}>{signingIn ? 'Checking saved session…' : 'Retry saved session'}</button>
          {:else}
            <form class="k-auth-form" onsubmit={submitSignIn}>
              {#if standaloneNativeSignIn && !nativeOwner}
                <p class="k-auth-hint">Use a Development account enrolled on {nativeServerLabel}.</p>
              {/if}
              {#if showSignInFields}
                <label for="username">Username</label>
                <input id="username" autocomplete={interactiveSignIn ? 'off' : 'username'} autocapitalize="none" spellcheck="false"
                  bind:value={username} required disabled={signingIn || signingOut} />
                <label for="password">Password</label>
                <div class="k-auth-password">
                  <input id="password" type={showPassword ? 'text' : 'password'} autocomplete={interactiveSignIn ? 'off' : 'current-password'}
                    bind:value={password} required disabled={signingIn || signingOut} />
                  <button type="button" class="k-auth-reveal" aria-pressed={showPassword} aria-controls="password"
                    onclick={() => { showPassword = !showPassword; }}>{showPassword ? 'Hide' : 'Show'}</button>
                </div>
              {/if}
              <button class="k-primary k-auth-submit" disabled={signingIn || signingOut || !networkAvailable}>
                {signingIn ? 'Signing in…' : 'Sign in'}
              </button>
            </form>
            {#if publicAccountsAvailable}
              <nav class="k-auth-options" aria-label="Account options">
                <button class="k-auth-link" disabled={!networkAvailable} onclick={() => enterAccountForm('register')}>Create account</button>
                <span aria-hidden="true">·</span>
                <button class="k-auth-link" disabled={!networkAvailable} onclick={() => enterAccountForm('recover')}>Recover account</button>
              </nav>
            {/if}
          {/if}
        {/if}
      </div>
    </section>
  </main>
{/snippet}

{#snippet inboxView()}
  <div class="inbox">
    <PageHeader eyebrow="Workspace" title="Inbox" subtitle="Capture now. Organize later." headingId="tasks-heading" bind:heading={taskHeading} />
    {@render tasksView()}
  </div>
{/snippet}

{#snippet projectsPage(active: Session, personal: Workspace)}
  {#key [active, personal._id]}
    <ProjectsPhone client={active.client} workspaceId={personal._id} connectionCount={connected ? connection?.connectionCount : undefined}
      disabled={accountBusy} onOpenTask={openTaskFrom} onDirtyChange={dirty => pageDirty = dirty}
      onUnauthenticated={active.expire} onWorkspaceUnavailable={() => workspaceUnavailable(active, personal)} />
  {/key}
{/snippet}

{#snippet calendarPage(active: Session, personal: Workspace)}
  {#if phone}
    <CalendarPhone client={active.client} workspaceId={personal._id} connectionCount={connected ? connection?.connectionCount : undefined}
      disabled={accountBusy} onOpenTask={openTaskFrom} onUnauthenticated={active.expire}
      onWorkspaceUnavailable={() => workspaceUnavailable(active, personal)} />
  {:else}
    <CalendarView client={active.client} workspaceId={personal._id} {connected} connectionCount={connection?.connectionCount}
      disabled={!connected || accountBusy}
      onWorkspaceUnavailable={() => workspaceUnavailable(active, personal)}
      onDirtyChange={dirty => pageDirty = dirty} onOpenTask={openTask} onUnauthenticated={active.expire} />
  {/if}
{/snippet}

{#snippet pullRequestsPage(active: Session, personal: Workspace)}
  {#key [active.client, personal._id]}
    <PullRequestsView client={active.client} workspaceId={personal._id} disabled={!connected || accountBusy}
      connectionCount={connected ? connection?.connectionCount : undefined}
      onWorkspaceUnavailable={() => workspaceUnavailable(active, personal)}
      onOpenTask={openTaskFrom} onUnauthenticated={active.expire} />
  {/key}
{/snippet}

{#snippet activityPage(active: Session, personal: Workspace)}
  {#key [active.client, personal._id]}
    <ActivityView client={active.client} workspaceId={personal._id} disabled={!connected || accountBusy}
      connectionCount={connected ? connection?.connectionCount : undefined}
      onWorkspaceUnavailable={() => workspaceUnavailable(active, personal)}
      onDirtyChange={dirty => pageDirty = dirty} onOpenTask={openTaskFrom} onUnauthenticated={active.expire} />
  {/key}
{/snippet}

{#snippet dotPage(active: Session, personal: Workspace)}
  {#key [active, personal._id]}
    <DotPhone {assignments} client={active.client} workspaceId={personal._id} connectionCount={connected ? connection?.connectionCount : undefined}
      disabled={accountBusy} onOpenTask={openTaskFrom} onDirtyChange={dirty => pageDirty = dirty} onUnauthenticated={active.expire}
      onWorkspaceUnavailable={() => workspaceUnavailable(active, personal)} />
  {/key}
{/snippet}

<!-- Notes has two tabs, day notes and thoughts, each with its own address. One page shows both, so the tabs and
  their swipe stay in place while the route changes between them. -->
{#snippet notesPage(active: Session, personal: Workspace)}
  {@const view = route.view.id === 'capture' ? 'thoughts' : 'notes'}
  <NotesPage {view} onSelect={selectNotesView}>
    {#snippet page(tabs)}
      {#if view === 'thoughts'}
        {#key active}
          {#key personal}
            <Captures {tabs} client={active.client} workspaceId={personal._id} {connected}
              connectionCount={connected ? connection?.connectionCount : undefined}
              onWorkspaceUnavailable={() => workspaceUnavailable(active, personal)}
              offlineScope={nativeCaptureScope} confirmOfflineScope={() => confirmCaptureWorkspace(active, personal)}
              disabled={accountBusy || hasTaskDraft} bind:draft={captureDraft}
              onUnauthenticated={active.expire} onOpenTask={openTask} />
          {/key}
        {/key}
      {:else}
        {#key [active, personal._id]}
          <!-- The note saves itself and keeps unsaved text for each day, so choosing another day is never held back.
            Leaving Notes is, while some text could not be saved. -->
          <NotesPhone {tabs} client={active.client} workspaceId={personal._id} connectionCount={connected ? connection?.connectionCount : undefined}
            disabled={accountBusy} localDate={route.localDate}
            onSelectDate={date => {
              if (!validDate(date)) return;
              const held = pageDirty;
              pageDirty = false;
              navigate(dayNoteHref(date));
              if (route.localDate !== date) pageDirty = held;
            }}
            onDirtyChange={dirty => pageDirty = dirty} onUnauthenticated={active.expire}
            onWorkspaceUnavailable={() => workspaceUnavailable(active, personal)} />
        {/key}
      {/if}
    {/snippet}
  </NotesPage>
{/snippet}

{#snippet remindersPage(active: Session, personal: Workspace)}
  {#key route.reminderPublicId}
      <RemindersPhone client={active.client} userId={active.userId} workspaceId={personal._id} workspacePublicId={personal.publicId}
        initialReminderPublicId={route.reminderPublicId} onCloseLinkedReminder={() => navigate('#/reminders')}
        {connected} connectionCount={connected ? connection?.connectionCount : undefined}
        onWorkspaceUnavailable={() => workspaceUnavailable(active, personal)}
        disabled={accountBusy} onOpenTask={openTaskFrom}
        onDirtyChange={dirty => pageDirty = dirty} onUnauthenticated={active.expire} />
  {/key}
{/snippet}

{#snippet workspaceCard()}
  {#if workspace}
    <span class="workspace-avatar" aria-hidden="true">{workspace.name.trim().charAt(0).toUpperCase() || 'K'}</span>
    <div class="workspace-name"><span>{workspace.name}</span>
      <small>{selectedPublicId !== null || startupSelection?.publicId ? 'Workspace ID ' + workspace.publicId : 'Work & personal'}</small></div>
  {/if}
{/snippet}

{#snippet taskDetail()}
  {#if session && workspace && detailId}
    <div hidden={signingOut || Boolean(signOutError)}>
      <TaskDetail client={session.client} workspaceId={workspace._id} publicId={detailId} showWorkstreams={primaryView.id === 'projects'}
        connectionCount={connected ? connection?.connectionCount : undefined}
        taskLink={nativeSession ? nativeTaskLink(workspace.publicId, detailId, taskLinkScheme) : undefined}
        disabled={!connected || accountBusy} onClose={closeTask}
        onDirtyChange={reportDetailDirty} onUnauthenticated={session.expire} />
    </div>
  {/if}
{/snippet}

<PwaControls blocked={hasDraft || suspended.size > 0 || signingIn || Boolean(accountMode) || accountBusy} />
{#if nativeAlerts}
  <!-- The native app rings for reminders itself. Only a known sign-out silences it; a session still being confirmed does not. -->
  <NativeAlerts invoke={nativeAlerts} {connected} signedOut={!session && !signingIn && !signingOut && !resumeRetry}
    active={session && workspace ? { client: session.client, userId: session.userId, workspaceId: workspace._id, workspacePublicId: workspace.publicId } : undefined}
    onReady={() => { alertsReady = true; }}
    bind:desktopBriefing onBriefing={openBriefing}
    onOpen={publicId => { if (validReminderLinkId(publicId)) navigate(reminderHref(publicId)); }} />
{/if}
{#snippet settingsPage(active: Session, personal: Workspace)}
  {#key active}
    {#key personal._id}
      <!-- A phone gets a short list that opens one page at a time; a computer gets the list beside the open page.
           The desktop top bar holds search, New task and Settings only, so Sign out is here on both. -->
      <Settings layout={phone ? 'phone' : 'desktop'} client={active.client} workspaceId={personal._id} workspacePublicId={personal.publicId}
        workspaceName={personal.name} legacyImport={personal.legacyImport === true} account={accountControl} version={appVersion}
        disabled={!connected || accountBusy}
        installBlocked={hasDraft || uncertainWrite || suspended.size > 0 || accountBusy || Boolean(connection?.hasInflightRequests)}
        onWorkspaceCreationUncertain={uncertain => workspaceCreationUncertain = uncertain}
        onStartupWritePending={pending => startupWritePending = pending}
        onWorkspaceLink={guardWorkspaceLink}
        onDirtyChange={dirty => pageDirty = dirty} onUnauthenticated={active.expire} />
    {/key}
  {/key}
{/snippet}

{#snippet accountControl()}
  <button onclick={requestSignOut} disabled={signingOut || confirmSignOut || !networkAvailable}>Sign out</button>
  {#if confirmSignOut && !signingOut && !signOutError}
    <div class="account-confirm">
      <p role="alert">
        {#if workspaceCreationUncertain}
          The new workspace may already exist. Signing out discards this retry.
        {:else if uncertainWrite}
          The save may already have been applied. Signing out discards your ability to retry this change.
        {:else if detailDirty}
          This task has changes that are not saved yet. Signing out discards them.
        {:else if hasDraft}
          Signing out discards your draft.
        {:else}
          Sign out of this workspace?
        {/if}
      </p>
      <div class="account-actions">
        <button onclick={() => { confirmSignOut = false; }}>Stay signed in</button>
        <button onclick={submitSignOut} disabled={!networkAvailable}>{hasDraft ? 'Sign out and discard' : 'Sign out'}</button>
      </div>
    </div>
  {/if}
{/snippet}

{#if !session}
  {@render signInView()}
{:else}
  {@const active = session}
  {@const views = { inbox: inboxView, capture: notesPage, projects: projectsPage, calendar: calendarPage,
    reminders: remindersPage, activity: activityPage, pullRequests: pullRequestsPage, settings: settingsPage, dayNotes: notesPage, dot: dotPage }}
  <!-- Thoughts is a tab of Notes, so Notes stays the current page in the navigation. -->
  <PlannerShell destinations={workspace ? destinations : []} active={primaryView.id === 'capture' ? 'dayNotes' : primaryView.id} routeKey={routeHref(route)}
    onNavigate={destination => navigate(destination.href)} detail={workspace && detailId ? taskDetail : undefined}
    counts={shellCounts} {dotPending} {remindersDue} onPhoneMoreChange={open => { phoneMoreOpen = open; }}
    workspace={workspace ? workspaceCard : undefined}
    sync={!workspace ? undefined : !networkAvailable ? { label: 'Offline', tone: 'offline' }
      : offline && reconnectNoticeDue ? { label: 'Reconnecting…', tone: 'offline' }
      : connected ? { label: 'Synced', tone: 'online' } : { label: 'Connecting…', tone: 'checking' }}>
    {#snippet assistant()}
      <a class="k-assistant-card" href="#/dot"><b><span class="assistant-dot" aria-hidden="true"></span>Dot · Chief of staff</b>
        <span>{dotPending === undefined ? 'Briefing and suggestions' : dotPending ? `${dotPending} ${dotPending === 1 ? 'suggestion' : 'suggestions'} waiting for you` : 'No suggestions waiting'}</span></a>
    {/snippet}
    {#snippet primaryAction()}
      {#if workspace}<button onclick={openNewTask} disabled={accountBusy} aria-haspopup="dialog"><Icon name="plus" />New task</button>{/if}
    {/snippet}
    {#snippet status()}
      {@const update = updateSummary()}
      {#if workspace && update && primaryView.id !== 'settings'}
        <a class="update-link" href="#/settings" onclick={openUpdates}>{update}</a>
      {/if}
      {#if selectedPublicId !== null || startupSelection?.publicId || (workspaceError && !personalEntry)}
        <a class="personal-link" href={personalHref} onclick={guardWorkspaceLink}>Return to personal workspace</a>
      {/if}
      {#if !networkAvailable}<p class="connection" role="status">Offline. Task changes are paused.</p>
      {:else if offline && reconnectNoticeDue}<p class="connection" role="status">Reconnecting. Task changes are paused.</p>{/if}
      {#if shareMessage}<p class="route-warning" role="status">{shareMessage}</p>{/if}
      {#if routeWarning}<p class="route-warning" role="alert">{routeWarning}</p>{/if}
      {#if signingOut}
        <p role="status">Signing out…</p>
      {:else if signOutError}
        <p class="route-warning" role="alert">{signOutError}</p>
      {/if}
    {/snippet}
    {#snippet actions()}
      {#if nativeDevelopment?.androidLoopback && workspace && connected && !accountBusy}
        {@const personal = workspace}
        {@const count = connection?.connectionCount}
        {#key active}
          {#key personal}
            {#key count}
              <AndroidReminders session={active} workspace={personal._id}
                current={() => session === active && workspace === personal && !accountBusy && connected
                  && active.client.connectionState().connectionCount === count} />
            {/key}
          {/key}
        {/key}
      {/if}
      {#if workspace}
        <CommandPalette client={active.client} workspaceId={workspace._id} {destinations} disabled={accountBusy}
          onNavigate={navigate} onOpenTask={openTaskFrom} onCreate={quickCreate} onUnauthenticated={active.expire}/>
      {/if}
    {/snippet}
    {#snippet account()}{@render accountControl()}{/snippet}
    {#if workspaceError}
      <div class="route-warning" role="alert">
        <p>{workspaceError}</p>
        <button onclick={() => loadWorkspace()} disabled={!connected}>Retry opening workspace</button>
      </div>
    {:else if workspace}
      {#if launchNotes === 'open' && appVersion}
        <WhatsNew version={appVersion} onClose={() => { launchNotes = 'done'; }} />
      {/if}
      <div class="planner-page" hidden={signingOut || Boolean(signOutError)} use:quickEdit={target => {
        if (accountBusy || quickTarget || editDirty || recovery || uncertainWrite) return;
        if (target.publicId === detailId && detailDirty) {
          routeWarning = 'Finish the open task edit before using Quick edit.';
          return;
        }
        quickTarget = target;
      }}>
        {#if primaryView.kind === 'board'}
          {#key [active, workspace._id]}
            {@const selectedWorkspace = workspace}
            <BoardView onTodayEvents={waybar} client={active.client} workspaceId={selectedWorkspace._id} counts={navCounts} {dotPending}
              connectionCount={connected ? connection?.connectionCount : undefined}
              disabled={accountBusy} onOpenTask={openTaskFrom} onUnauthenticated={active.expire}
              onWorkspaceUnavailable={() => workspaceUnavailable(active, selectedWorkspace)} />
          {/key}
        {:else if primaryView.kind === 'overview'}
          {#key [active, workspace._id, primaryView.id]}
            {@const selectedWorkspace = workspace}
            <TasksPhone client={active.client} workspaceId={selectedWorkspace._id} view={primaryView.id} counts={navCounts}
              connectionCount={connected ? connection?.connectionCount : undefined} disabled={accountBusy}
              onOpenTask={openTaskFrom} onUnauthenticated={active.expire}
              onWorkspaceUnavailable={() => workspaceUnavailable(active, selectedWorkspace)} />
          {/key}
        {:else}
          {@render views[primaryView.id](active, workspace)}
        {/if}
      </div>
      {#key [active, workspace._id]}
        {@const selectedWorkspace = workspace}
        {#if quickTarget && !accountBusy}
          <QuickEdit client={active.client} workspaceId={selectedWorkspace._id} target={quickTarget} showWorkstreams={primaryView.id === 'projects'}
            alreadyOpen={quickTarget.publicId === detailId}
            connectionCount={connected ? connection?.connectionCount : undefined}
            onClose={() => { quickTarget = undefined; }} onUnauthenticated={active.expire}
            onWorkspaceUnavailable={() => workspaceUnavailable(active, selectedWorkspace)} />
        {/if}
        <NewTaskDialog client={active.client} workspaceId={selectedWorkspace._id} {connected} open={newTaskOpen}
          onClose={() => { newTaskOpen = false; }} onStateChange={state => { newTaskState = state; }}
          onCreated={created => { toast = created; }} onUnauthenticated={active.expire}
          onWorkspaceUnavailable={() => workspaceUnavailable(active, selectedWorkspace)}
          onRecovered={() => { newTaskOpen = true; }} />
      {/key}
      {#if toast}
        {@const created = toast}
        <Toast message={created.message} actionLabel="Open" onAction={() => { toast = undefined; openTaskFrom(created.publicId); }}
          onDismiss={() => { toast = undefined; }} />
      {:else if nativeAlerts && desktopBriefing?.scope === scopeOf(active.userId, workspace._id)
        && !accountBusy && !newTaskOpen && !quickTarget && launchNotes !== 'open'}
        <BriefingNotice invoke={nativeAlerts} scope={desktopBriefing.scope} windowInfo={desktopBriefing.value}
          reading={primaryView.id === 'dot' && !detailId} onOpen={openBriefing} />
      {/if}
    {:else if !offline}
      <p role="status">Loading workspace…</p>
    {/if}
  </PlannerShell>
{/if}

<style>
  :global(body) { margin: 0; }
  /* Inbox: page header, then the task list. Thoughts have moved to the Notes page. */
  .inbox { max-inline-size: 1040px; }
  .sr-only { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .actions button {
    min-block-size: 32px;
    padding: 5px 11px;
    border: 1px solid var(--planner-border);
    border-radius: 6px;
    background: transparent;
    color: var(--planner-text-secondary);
    font-size: 12.5px;
    font-weight: 550;
  }
  .actions button.strong:enabled { border-color: transparent; background: var(--planner-accent); color: var(--planner-on-accent); font-weight: 650; }
  @media (hover: hover) {
    .actions button.strong:not(:disabled):hover { background: var(--planner-accent-strong); color: var(--planner-on-accent); }
  }

  /* Status filter: a segmented toolbar under the panel head. Pressed is fill plus weight, not colour alone. */
  .status-strip {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px;
    padding: 8px 12px;
    border-block-end: 1px solid var(--planner-border);
  }
  .status-strip button {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    flex: none;
    min-block-size: 30px;
    padding: 3px 10px;
    border: 1px solid transparent;
    border-radius: 6px;
    background: transparent;
    color: var(--planner-text-muted);
    font-size: 12.5px;
    font-weight: 550;
    white-space: nowrap;
  }
  .status-strip button:disabled { border-color: transparent; background: transparent; }
  .status-strip button[aria-pressed='true'] {
    border-color: color-mix(in srgb, var(--planner-accent) 22%, transparent);
    background: var(--planner-surface-active);
    color: var(--planner-accent);
    font-weight: 650;
  }
  .status-strip .more-statuses { margin-inline-start: auto; padding-inline-end: 6px; }
  .status-strip .more-statuses :global(.k-icon) { inline-size: 14px; block-size: 14px; }
  .status-strip button:focus-visible { outline-offset: -2px; }
  @media (hover: hover) {
    .status-strip button:not(:disabled):not([aria-pressed='true']):hover { background: var(--planner-hover); color: var(--planner-text); }
  }

  /* Notices sit inside the panel, between the toolbar and the list, so recovery stays next to the rows it affects. */
  .inline-notice {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    margin: 12px 16px 0;
    padding: 10px 12px;
    border: 1px solid var(--planner-border);
    border-radius: 8px;
    color: var(--planner-text);
    font-size: 12.5px;
  }
  .inline-notice.error { border-color: color-mix(in srgb, var(--planner-error) 40%, var(--planner-border)); }
  .inline-notice > :global(.k-icon) { inline-size: 16px; block-size: 16px; margin-block-start: 1px; color: var(--planner-error); }
  .inline-notice > div { display: grid; gap: 8px; min-inline-size: 0; }
  .inline-notice p { margin: 0; }
  .change-review {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 3px 12px;
    margin: 0;
    color: var(--planner-text-secondary);
  }
  .change-review dt { color: var(--planner-text-muted); }
  .change-review dd { margin: 0; overflow-wrap: anywhere; }
  .confirmation {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    margin: 10px 16px 0;
    color: var(--planner-text-muted);
    font-size: 12.5px;
  }
  .confirmation :global(.k-icon) { inline-size: 14px; block-size: 14px; color: var(--planner-success); }
  .saving-dot { inline-size: 7px; block-size: 7px; border-radius: 50%; background: var(--planner-warning); }
  .pending-title { color: var(--planner-text); font-weight: 550; overflow-wrap: anywhere; }
  .list-message { margin: 0; color: var(--planner-text-muted); font-size: 12.5px; }
  .list-message.empty { padding: 25px 16px; text-align: center; font-size: 13px; }
  .stale { margin: 10px 16px 0; color: var(--planner-warning); font-size: 12px; }

  /* Inline edit: a compact two-field form at the top of the list. */
  .edit {
    display: grid;
    gap: 10px;
    padding: 14px 16px;
    border-block-end: 1px solid var(--planner-border);
    background: color-mix(in srgb, var(--planner-surface-active) 35%, var(--planner-surface));
  }
  .edit-fields { display: grid; grid-template-columns: minmax(0, 1fr) minmax(9rem, auto); gap: 10px; }
  .edit-field { display: grid; gap: 4px; min-inline-size: 0; }
  .edit label { color: var(--planner-text-secondary); font-size: 12px; font-weight: 550; }
  .edit input, .edit select { min-block-size: 36px; padding: 6px 10px; font-size: 13.5px; }
  .edit .actions { justify-content: flex-end; }

  /* Create row: the prototype's add-row, made an inline field. Enter submits; the button arms once there is text. */
  .quick-add {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 8px 4px 15px;
    border-block-end: 1px solid var(--planner-border);
    color: var(--planner-text-muted);
  }
  .quick-add:focus-within { background: var(--planner-hover); }
  .quick-add > :global(.k-icon) { inline-size: 15px; block-size: 15px; }
  .quick-add:focus-within > :global(.k-icon) { color: var(--planner-accent); }
  .quick-add input {
    flex: 1;
    min-inline-size: 0;
    min-block-size: 36px;
    padding: 6px 0;
    border: 0;
    background: transparent;
    color: var(--planner-text);
    font-size: 13px;
    outline: none;
  }
  .quick-add input:disabled { background: transparent; border: 0; }
  .quick-add .add-task {
    flex: none;
    min-block-size: 30px;
    padding: 3px 10px;
    border: 1px solid transparent;
    border-radius: 6px;
    background: transparent;
    color: var(--planner-text-muted);
    font-size: 12px;
  }
  .quick-add .add-task:disabled { border-color: transparent; background: transparent; }
  .quick-add .add-task.armed:enabled { background: var(--planner-accent); color: var(--planner-on-accent); font-weight: 650; }
  .quick-add:has(input:focus-visible) { outline: 2px solid var(--planner-focus); outline-offset: -2px; }

  /* Rows: 10px/15px rhythm, hairlines, title plus a quiet origin line. */
  .task-rows { margin: 0; padding: 0; list-style: none; }
  .task-rows li {
    display: flex;
    align-items: center;
    gap: 10px;
    min-inline-size: 0;
    padding: 4px 8px 4px 15px;
    border-block-end: 1px solid var(--planner-border);
  }
  .task-rows li:last-child { border-block-end: 0; }
  @media (hover: hover) {
    .task-rows li:hover { background: var(--planner-hover); }
  }
  .row-mark { display: inline-grid; place-items: center; inline-size: 18px; flex: none; }
  .task-summary { display: grid; flex: 1; min-inline-size: 0; padding-block: 6px; }
  .task-title {
    color: var(--planner-text);
    font-size: 13.5px;
    font-weight: 550;
    line-height: 1.4;
    overflow-wrap: anywhere;
    text-decoration: none;
  }
  .task-title:hover { text-decoration: underline; text-decoration-color: var(--planner-border); }
  .task-title:focus-visible { outline-offset: 2px; border-radius: 2px; }
  li[data-status='done'] .task-title { color: var(--planner-text-muted); text-decoration: line-through; text-decoration-color: var(--planner-border); }
  .task-meta { display: inline-flex; align-items: center; gap: 4px; margin-block-start: 2px; color: var(--planner-text-muted); font-size: 11.5px; }
  .task-meta :global(.k-icon) { inline-size: 12px; block-size: 12px; }
  .row-action {
    display: grid;
    place-items: center;
    flex: none;
    inline-size: 32px;
    min-block-size: 32px;
    padding: 0;
    border: 1px solid transparent;
    border-radius: 7px;
    background: transparent;
    color: var(--planner-text-muted);
  }
  .row-action svg { inline-size: 16px; block-size: 16px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
  .row-action:disabled { border-color: transparent; background: transparent; }
  @media (hover: hover) {
    .row-action:not(:disabled):hover { background: var(--planner-surface); color: var(--planner-text); border-color: var(--planner-border); }
    .task-rows li:not(:hover, :focus-within) .row-action { opacity: 0; }
  }

  /* Paging is secondary to the list: quiet controls in a footer row. */
  .pager {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    border-block-start: 1px solid var(--planner-border);
  }
  .pager span { color: var(--planner-text-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
  .pager button {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    min-block-size: 30px;
    padding: 3px 10px;
    border: 1px solid var(--planner-border);
    border-radius: 6px;
    background: transparent;
    color: var(--planner-text-secondary);
    font-size: 12px;
  }
  .pager button:last-child { margin-inline-start: auto; }
  .pager :global(.k-icon) { inline-size: 14px; block-size: 14px; }

  /* Phones: every control keeps a 44px target. */
  @media (max-width: 50rem) {
    .status-strip { gap: 4px; padding: 8px; overflow-x: auto; flex-wrap: nowrap; scrollbar-width: none; }
    .status-strip button, .quick-add .add-task, .pager button, .actions button { min-block-size: var(--planner-target); }
    .quick-add input { min-block-size: var(--planner-target); font-size: 16px; }
    .task-rows li { min-block-size: var(--planner-row); padding-inline-start: 13px; }
    .task-title { font-size: 14px; }
    .row-action { inline-size: var(--planner-target); min-block-size: var(--planner-target); }
    .edit-fields { grid-template-columns: minmax(0, 1fr); }
    .edit input, .edit select { min-block-size: var(--planner-target); font-size: 16px; }
    .inline-notice, .confirmation, .stale { margin-inline: 13px; }
  }

  .connection, .route-warning { margin-block: 0.25rem; }
  .personal-link { color: var(--planner-accent); }
  .update-link { display: inline-flex; align-items: center; min-block-size: var(--planner-target); font-weight: 550; }
  .update-link:only-child { margin-block: -8px; }
  .connection { color: var(--planner-warning); }
  .route-warning, .account-confirm p { color: var(--planner-error); }
  .account-confirm p { margin-block: 0.5rem; }
  .account-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
  button {
    min-block-size: var(--planner-target);
    padding: 0.5rem 0.65rem;
    border: 1px solid var(--planner-control-border);
    border-radius: var(--planner-radius);
    background: var(--planner-surface);
    color: var(--planner-text);
    font: inherit;
  }
  button:not(:disabled) { cursor: pointer; }
  button:disabled { opacity: 0.6; }

</style>
