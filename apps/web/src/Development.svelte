<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { SvelteMap, SvelteURL } from 'svelte/reactivity';
  import type { ConnectionState } from 'convex/browser';
  import { watchQuery } from './watch-query';
  import {
    api, conflictRevision, editableStatuses, errorCode, pageSize, taskPlanReviewLimitMessage, taskStatuses, titleLimit,
    type EditableStatus, type Task, type TaskCommand, type TaskOperation, type TaskPage,
    type TaskPatch, type TaskStatus, type Workspace,
  } from './contracts';
  import Captures from './inbox/Captures.svelte';
  import { captureBodyLimit, hasCaptureDraft, type CaptureDraft } from './inbox/capture-contract';
  import PlannerOverview from './overview/PlannerOverview.svelte';
  import { queries as overviewQueries, type NavCounts } from './overview/queries';
  import Icon from './ui/Icon.svelte';
  import CommandPalette from './organization/CommandPalette.svelte';
  import ProjectsView from './projects/ProjectsView.svelte';
  import CalendarView from './calendar/CalendarView.svelte';
  import ActivityView from './activity/ActivityView.svelte';
  import PwaControls from './pwa/PwaControls.svelte';
  import RemindersView from './reminders/RemindersView.svelte';
  import AndroidReminders from './reminders/AndroidReminders.svelte';
  import { clearReminderPushDevice, reconcileReminderPushBinding } from './reminders/push-device';
  import { nativeTaskLink, parseNativeTaskLink } from './native-task-link';
  import { dayNoteHref, destinations, readRoute, reminderHref, routeHref, taskHref, validReminderLinkId, type Route } from './planner-route';
  import DayNoteEditor from './day-notes/DayNoteEditor.svelte';
  import { validDate } from './calendar/calendar-clock';
  import PlannerShell from './planner-shell/PlannerShell.svelte';
  import StatusMark from './planner-shell/StatusMark.svelte';
  import { nativeDevelopment, nativeInvoke, nativeOwner, nativeServerLabel, nativeSession } from './native-development';
  import { openNativeSession, signIn, SignInError, type Session } from './session';
  import PublicAccountForm from './PublicAccountForm.svelte';
  import WorkspaceSettings from './settings/WorkspaceSettings.svelte';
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
  let browserOnline = $state(navigator.onLine);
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
  function sourceCaption(task: Task) {
    if (task.source?.kind === 'integration') return 'Imported by integration';
    if (task.source?.kind === 'legacy') return 'Imported from Klaxon 1';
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
  // Only an initial automatic Windows resume may carry a capture request across authentication.
  let windowsStartupCapture: 'idle' | 'waiting' | 'requested' = 'idle';

  const ownerWindows = nativeOwner?.platform === 'windows' ? nativeOwner : undefined;
  const taskLinkScheme = import.meta.env.KLAXON_TASK_LINK_SCHEME as string;
  let startupOwnerTaskLink: string | null = null;

  const connected = $derived(networkAvailable && connection?.isWebSocketConnected === true);
  let navCounts = $state.raw<NavCounts>();
  const shellCounts = $derived(navCounts ? {
    inbox: navCounts.inbox.count + (navCounts.inbox.partial ? '+' : ''),
    waiting: navCounts.waiting.count + (navCounts.waiting.partial ? '+' : ''),
  } : {});
  $effect(() => {
    navCounts = undefined;
    const active = session;
    const current = workspace;
    if (!active || !current) return;
    // Badge counts are a convenience; a failed read only hides them.
    return watchQuery(active.client, overviewQueries.navCounts, { workspaceId: current._id }, value => { navCounts = value; }, () => {});
  });
  const offline = $derived(!networkAvailable || connection?.isWebSocketConnected === false
    && (connection.hasEverConnected || connection.connectionRetries > 0));
  const pageCurrent = $derived(connected && pageConfirmation !== undefined
    && pageConfirmation.connectionCount === connection?.connectionCount);
  const primaryView = $derived(route.view);
  const detailId = $derived(route.publicId);
  const accountBusy = $derived(signingOut || confirmSignOut || Boolean(signOutError));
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
  const hasDraft = $derived(hasTaskDraft || captureDirty || detailDirty || pageDirty);
  const uncertainWrite = $derived(Boolean(pending || recovery?.kind === 'unconfirmed' || captureDraft?.attempt || workspaceCreationUncertain || startupWritePending));
  const navigationLocked = $derived(!connected || Boolean(pending || detailId) || editDirty || captureDirty || confirmSignOut);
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
    const windows = nativeSession?.platform === 'windows';
    const launchLink = nativeDevelopment?.platform === 'windows' && location.hash.startsWith('#taskLink=')
      ? new URLSearchParams(location.hash.slice(1)).get('taskLink') : null;
    function activateTask(event: Event) {
      if (event instanceof CustomEvent && typeof event.detail === 'string') {
        if (ownerWindows && windowsStartupCapture !== 'idle') {
          if (parseNativeTaskLink(event.detail, taskLinkScheme)) startupOwnerTaskLink = event.detail;
        } else {
          openNativeTaskLink(event.detail, session, workspace);
        }
      }
    }
    if (windows) {
      windowsStartupCapture = nativeDevelopment && location.hash === '#quickCapture=1' ? 'requested' : 'waiting';
      window.addEventListener('klaxon-windows-task-link', activateTask);
      window.addEventListener('klaxon-windows-quick-capture', requestWindowsCapture);
    }
    routePosition = { ...routePosition, taskView: detailId ? route.view.id : undefined };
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
      if (windows) {
        window.removeEventListener('klaxon-windows-task-link', activateTask);
        window.removeEventListener('klaxon-windows-quick-capture', requestWindowsCapture);
      }
    };
  });

  function requestWindowsCapture() {
    if (windowsStartupCapture === 'idle') openWindowsCapture();
    else windowsStartupCapture = 'requested';
  }

  function openWindowsCapture() {
    if (!nativeCaptureScope || accountBusy
      || destroyed || uncertainWrite || restoringHistory || document.querySelector('dialog:modal')) return;
    if (routeHref(route) === '#/capture') {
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
    watchGeneration++;
    stopWatching?.();
    session?.dispose();
  });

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
      navigate('#/capture');
      if (routeHref(route) !== '#/capture') return;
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
    const state = { ...history.state, klaxonPlanner: { ...position, key: historyKey } };
    const url = new SvelteURL(location.href);
    let href = routeHref(next);
    if (url.searchParams.get('workspace') !== documentWorkspaceId) {
      if (documentWorkspaceId === null) url.searchParams.delete('workspace');
      else url.searchParams.set('workspace', documentWorkspaceId);
      url.hash = href;
      href = url.href;
    }
    if (replace) history.replaceState(state, '', href);
    else history.pushState(state, '', href);
  }

  function canNavigate() {
    if (restoringHistory) return false;
    if (!hasDraft && !accountBusy) return true;
    routeWarning = hasDraft ? 'Save or discard your draft before leaving this view.' : 'Finish signing out before leaving this view.';
    return false;
  }

  function guardWorkspaceLink(event: MouseEvent) {
    if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && !canNavigate()) event.preventDefault();
  }

  function commitRoute(next: Route, position: HistoryPosition) {
    const previous = route;
    routePosition = position;
    if (routeHref(next) === routeHref(previous) && next.view.id === previous.view.id) return;
    routeWarning = '';
    shareMessage = '';
    childRecovery.restore();
    route = next;
    if (previous.view.id !== next.view.id) {
      if (next.view.id === 'inbox') {
        // Let Waiting release its task subscription before opening the Inbox page.
        void tick().then(() => { if (!destroyed && !stopWatching) watchPage(); });
      } else stopTaskPage();
    }
    clearEdit();
    captureDraft = undefined;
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

  function quickCreate(kind: 'task'|'capture') {
    if (!canNavigate()) return;
    const href = kind === 'task' ? '#/inbox' : '#/capture';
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

  function clearSession(message = '', preserveDraft = false) {
    windowsStartupCapture = 'idle';
    startupOwnerTaskLink = null;
    if (preserveDraft && session && workspace) {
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
      if (resume && windowsStartupCapture !== 'idle') {
        try {
          if (await nativeInvoke<boolean>('windows_capture_ready')) windowsStartupCapture = 'requested';
        } catch {
          // A failed tray handoff must still allow the protected planner session to resume.
        }
        if (destroyed) return;
        if (ownerWindows) {
          try {
            const uri = await nativeInvoke<string | null>('windows_take_task_link');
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
        windowsStartupCapture = 'idle';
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
      const captureRequested = windowsStartupCapture === 'requested';
      const taskLink = startupOwnerTaskLink ?? launchLink;
      startupOwnerTaskLink = null;
      windowsStartupCapture = 'idle';
      if (captureRequested) openWindowsCapture();
      else if (taskLink) openNativeTaskLink(taskLink, active, selected);
    } catch (error) {
      if (active !== session || destroyed) return;
      windowsStartupCapture = 'idle';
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
      filter: { kind: 'rankedStatus', status: filter },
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

<svelte:window ononline={() => { browserOnline = true; }} onoffline={() => { browserOnline = false; }}
  onpopstate={historyChanged} onhashchange={historyChanged} />

{#snippet tasksView()}
  <section class="development workspace task-list-view" aria-label="Tasks">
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
        onclick={() => { moreFiltersOpen = !moreFiltersOpen; }}>More statuses<svg viewBox="0 0 24 24" aria-hidden="true"
          focusable="false"><path d={moreFiltersOpen ? 'M15 6l-6 6 6 6' : 'M9 6l6 6-6 6'} /></svg></button>
    </div>

    {#if readError}
      <div class="notice error" role="alert">
        <p>{readError}</p>
        <button onclick={watchPage} disabled={!connected}>Retry loading tasks</button>
      </div>
    {/if}

    {#if recovery?.kind === 'unconfirmed'}
      {@const attempt = recovery.attempt}
      <div class="notice error" role="alert">
        <p>Could not confirm the change. It may already have been applied. You can safely retry.</p>
        <div class="actions">
          <button onclick={() => apply(attempt)} disabled={!pageCurrent || confirmSignOut}>Retry change</button>
          <button onclick={clearRecovery} disabled={confirmSignOut}>Discard retry</button>
        </div>
      </div>
    {:else if recovery?.kind === 'conflict'}
      {@const { patch } = recovery.attempt.operation.command}
      <div class="notice error" role="alert">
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
            <button onclick={continueEditing} disabled={!page || !connected || confirmSignOut}>Continue editing</button>
          {:else}
            <button onclick={reviewLatest} disabled={!connected || reviewingConflict || confirmSignOut}>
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
    {:else if changeError}
      <div class="notice error" role="alert"><p>{changeError}</p></div>
    {/if}
    {#if pending || confirmation}
      <p class="confirmation" role="status">
        <span>{pending ? 'Saving…' : confirmation}</span>
        {#if pending?.operation.command.kind === 'task.create' && !tasks.some(row => row.publicId === pending?.operation.command.publicId)}
          <span>{pending.operation.command.title}</span>
        {/if}
      </p>
    {/if}

    {#if pageConfirmation && !pageCurrent}
      <!-- Freshness only matters when this page may be stale: offline or reconnecting. -->
      <p class="list-message caption stale">
        Last confirmed <time datetime={pageConfirmation.at.toISOString()}>{pageConfirmation.at.toLocaleString()}</time>
        {#if connected}<span role="status">· Checking for task updates…</span>{/if}
      </p>
    {/if}

    {#if editing}
      <form class="task-form edit" onsubmit={submitEdit}>
        <label for="edit-title">Task title</label>
        <input id="edit-title" bind:this={editInput} bind:value={editTitle} maxlength={titleLimit} required disabled={!readyToEdit} />
        <label for="edit-status">Task status</label>
        <select id="edit-status" bind:value={editStatus} disabled={!readyToEdit}>
          {#each editableStatuses as status (status)}
            <option value={status}>{taskStatuses[status]}</option>
          {/each}
        </select>
        <div class="actions">
          <button class="primary" disabled={!readyToEdit || !editTitle.trim()
            || (editTitle.trim() === editing.title && editStatus === editing.status)}>Save</button>
          <button type="button" onclick={cancelEdit}>Cancel</button>
        </div>
        {#if editDirty}<p class="list-message">Save or cancel your edit to switch tasks or pages.</p>{/if}
      </form>
    {:else if filter !== 'archived' && filter !== 'done'}
      <form class="task-form quick-add" onsubmit={submitNewTask}>
        <svg class="quick-add-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 5v14M5 12h14" /></svg>
        <label class="sr-only" for="new-title">New task title</label>
        <input id="new-title" placeholder={'Add task to ' + taskStatuses[filter]} bind:value={newTitle} maxlength={titleLimit}
          required disabled={!readyToEdit} enterkeyhint="done" autocomplete="off" />
        <button class="add-task" class:armed={Boolean(newTitle.trim())} disabled={!readyToEdit || !newTitle.trim()}>Add task</button>
      </form>
    {/if}

    {#if !page}
      {#if !readError && !offline}<p class="list-message" role="status">Loading tasks…</p>{/if}
    {:else if tasks.length === 0}
      <p class="list-message" role="status">
        {offline ? 'No cached tasks on this page.' : `No ${taskStatuses[filter].toLowerCase()} tasks.`}
      </p>
    {:else}
      <ul class="task-rows" aria-label={taskStatuses[filter] + ' tasks'} bind:this={taskList}>
        {#each tasks as task, i (task.publicId)}
          {@const source = sourceCaption(task)}
          {@const sourceId = source ? 'inbox-task-source-' + i : undefined}
          <li data-status={task.status}>
            <StatusMark status={task.status} />
            <div class="task-summary">
              <a class="task-title" data-task-link={task.publicId} href={taskHref(task.publicId)}
                aria-describedby={sourceId} onclick={event => openTask(event, task.publicId)}>{task.title}</a>
              <!-- Provenance repeats on every imported row; it stays in the accessible description and in details. -->
              {#if sourceId}<small class="sr-only" id={sourceId}>{source}</small>{/if}
            </div>
            {#if task.status !== 'archived'}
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
        <button onclick={() => goToPage(-1)} disabled={pageIndex === 0 || navigationLocked}>Previous page</button>
        <button onclick={() => goToPage(1)} disabled={!page || page.isDone || navigationLocked}>Next page</button>
      </nav>
    {/if}
  </section>
{/snippet}

{#snippet signInView()}
  <main class="development account">
    <section class="sign-in" aria-labelledby="klaxon-title">
      <h1 id="klaxon-title">Klaxon</h1>
      {#if accountMode && publicAccountsAvailable && publicAccountOrigin}
        <PublicAccountForm mode={accountMode} origin={publicAccountOrigin} initialUsername={username} available={networkAvailable}
          onReturn={returnToSignIn} />
      {:else}
      <h2>Sign in</h2>
      {#if !networkAvailable}<p class="notice" role="status">Offline. Reconnect to sign in.</p>{/if}
      {#if accountNotice}<p class="notice" role="status">{accountNotice}</p>{/if}
      {#if signInMessage}<div class="notice error" role="alert"><p>{signInMessage}</p></div>{/if}
      {#if resumeRetry}
        <button class="primary" disabled={signingIn || !networkAvailable}
          onclick={() => openSession(true, resumeRetry?.launchLink)}>{signingIn ? 'Checking saved session…' : 'Retry saved session'}</button>
      {:else}
        <form onsubmit={submitSignIn}>
          {#if nativeOwner}
            <p>Sign in to {nativeOwner.origin}.</p>
          {:else if standaloneNativeSignIn}
            <p>Use a Development account enrolled on {nativeServerLabel}.</p>
          {/if}
          {#if showSignInFields}
            <label for="username">Username</label>
            <input id="username" autocomplete={interactiveSignIn ? 'off' : 'username'} bind:value={username} required disabled={signingIn || signingOut} />
            <label for="password">Password</label>
            <input id="password" type="password" autocomplete={interactiveSignIn ? 'off' : 'current-password'} bind:value={password} required disabled={signingIn || signingOut} />
          {/if}
          <button class="primary" disabled={signingIn || signingOut || !networkAvailable}>
            {signingIn ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
        {#if publicAccountsAvailable}
          <nav class="account-options" aria-label="Account options">
            <button disabled={!networkAvailable} onclick={() => enterAccountForm('register')}>Create account</button>
            <button disabled={!networkAvailable} onclick={() => enterAccountForm('recover')}>Recover account</button>
          </nav>
        {/if}
      {/if}
      {/if}
    </section>
  </main>
{/snippet}

{#snippet captureView(mode: 'inbox' | 'capture', active: Session, personal: Workspace)}
  {#key active}
    {#key personal}
      <Captures {mode} client={active.client} workspaceId={personal._id} {connected}
        connectionCount={connected ? connection?.connectionCount : undefined}
        onWorkspaceUnavailable={() => workspaceUnavailable(active, personal)}
        offlineScope={nativeCaptureScope} confirmOfflineScope={() => confirmCaptureWorkspace(active, personal)}
        disabled={accountBusy || Boolean(detailId) || hasTaskDraft} bind:draft={captureDraft}
        onUnauthenticated={active.expire} onOpenTask={openTask} />
    {/key}
  {/key}
{/snippet}

{#snippet inboxView(active: Session, personal: Workspace)}
  <div class="inbox">
    <h1 id="tasks-heading" tabindex="-1" bind:this={taskHeading}>Tasks</h1>
    <div class="inbox-columns">
      {@render tasksView()}
      {@render captureView('inbox', active, personal)}
    </div>
  </div>
{/snippet}

{#snippet capturePage(active: Session, personal: Workspace)}
  <div class="capture-page">{@render captureView('capture', active, personal)}</div>
{/snippet}

{#snippet projectsPage(active: Session, personal: Workspace)}
  <ProjectsView client={active.client} workspaceId={personal._id} {connected} connectionCount={connection?.connectionCount}
    disabled={!connected || accountBusy || Boolean(detailId)}
    onWorkspaceUnavailable={() => workspaceUnavailable(active, personal)}
    onDirtyChange={dirty => pageDirty = dirty} onOpenTask={openTaskFrom} onUnauthenticated={active.expire} />
{/snippet}

{#snippet calendarPage(active: Session, personal: Workspace)}
  <CalendarView client={active.client} workspaceId={personal._id} {connected} connectionCount={connection?.connectionCount}
    disabled={!connected || accountBusy || Boolean(detailId)}
    onWorkspaceUnavailable={() => workspaceUnavailable(active, personal)}
    onDirtyChange={dirty => pageDirty = dirty} onOpenTask={openTask} onUnauthenticated={active.expire} />
{/snippet}

{#snippet activityPage(active: Session, personal: Workspace)}
  {#key [active.client, personal._id]}
    <ActivityView client={active.client} workspaceId={personal._id} disabled={!connected || accountBusy || Boolean(detailId)}
      connectionCount={connected ? connection?.connectionCount : undefined}
      onWorkspaceUnavailable={() => workspaceUnavailable(active, personal)}
      onDirtyChange={dirty => pageDirty = dirty} onOpenTask={openTaskFrom} onUnauthenticated={active.expire} />
  {/key}
{/snippet}

{#snippet dayNotesPage(active: Session, personal: Workspace)}
  <section class="workspace day-notes-page" aria-label="Day notes">
    <h1>Day notes</h1>
    <label>Note date
      <input type="date" value={route.localDate ?? ''} disabled={pageDirty || accountBusy || Boolean(detailId)}
        onchange={event => {
          const input = event.currentTarget;
          if (validDate(input.value)) navigate(dayNoteHref(input.value));
          input.value = route.localDate ?? '';
        }} />
    </label>
    {#if route.localDate}
      <DayNoteEditor client={active.client} workspaceId={personal._id} localDate={route.localDate}
        connectionCount={connected ? connection?.connectionCount : undefined}
        disabled={!connected || accountBusy || Boolean(detailId)}
        onWorkspaceUnavailable={() => workspaceUnavailable(active, personal)}
        onDirtyChange={dirty => pageDirty = dirty} onUnauthenticated={active.expire} />
    {:else}
      <p>Choose a date to read or write its note.</p>
    {/if}
  </section>
{/snippet}

{#snippet remindersPage(active: Session, personal: Workspace)}
  {#key route.reminderPublicId}
    <RemindersView client={active.client} userId={active.userId} workspaceId={personal._id} workspacePublicId={personal.publicId}
      initialReminderPublicId={route.reminderPublicId} onCloseLinkedReminder={() => navigate('#/reminders')}
      {connected} connectionCount={connection?.connectionCount}
      onWorkspaceUnavailable={() => workspaceUnavailable(active, personal)}
      disabled={!connected || accountBusy || Boolean(detailId)} onOpenTask={openTaskFrom}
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
      <TaskDetail client={session.client} workspaceId={workspace._id} publicId={detailId}
        connectionCount={connected ? connection?.connectionCount : undefined}
        taskLink={nativeSession ? nativeTaskLink(workspace.publicId, detailId, taskLinkScheme) : undefined}
        disabled={!connected || accountBusy} onClose={closeTask}
        onDirtyChange={reportDetailDirty} onUnauthenticated={session.expire} />
    </div>
  {/if}
{/snippet}

<PwaControls blocked={hasDraft || suspended.size > 0 || signingIn || Boolean(accountMode) || accountBusy} />
{#snippet settingsPage(active: Session, personal: Workspace)}
  {#key active}
    {#key personal._id}
      <WorkspaceSettings client={active.client} workspaceId={personal._id} workspacePublicId={personal.publicId} workspaceName={personal.name}
        legacyImport={personal.legacyImport === true}
        disabled={!connected || accountBusy || Boolean(detailId)}
        onWorkspaceCreationUncertain={uncertain => workspaceCreationUncertain = uncertain}
        onStartupWritePending={pending => startupWritePending = pending}
        onWorkspaceLink={guardWorkspaceLink}
        onDirtyChange={dirty => pageDirty = dirty} onUnauthenticated={active.expire} />
    {/key}
  {/key}
{/snippet}

{#if !session}
  {@render signInView()}
{:else}
  {@const active = session}
  {@const views = { inbox: inboxView, capture: capturePage, projects: projectsPage, calendar: calendarPage,
    reminders: remindersPage, activity: activityPage, settings: settingsPage, dayNotes: dayNotesPage }}
  <PlannerShell destinations={workspace ? destinations : []} active={primaryView.id} routeKey={routeHref(route)}
    onNavigate={destination => navigate(destination.href)} detail={workspace && detailId ? taskDetail : undefined}
    counts={shellCounts} workspace={workspace ? workspaceCard : undefined}
    sync={!workspace ? undefined : offline ? { label: 'Offline', tone: 'offline' }
      : connected ? { label: 'Synced', tone: 'online' } : { label: 'Connecting…', tone: 'checking' }}>
    {#snippet assistant()}
      <a class="k-assistant-card" href="#/settings"><b><span class="assistant-dot" aria-hidden="true"></span>Dot · Chief of staff</b>
        <span>Planning, briefings and automation settings</span></a>
    {/snippet}
    {#snippet primaryAction()}
      {#if workspace}<button onclick={() => quickCreate('task')} disabled={accountBusy}><Icon name="plus" />New task</button>{/if}
    {/snippet}
    {#snippet status()}
      {#if selectedPublicId !== null || startupSelection?.publicId || (workspaceError && !personalEntry)}
        <a class="personal-link" href={personalHref} onclick={guardWorkspaceLink}>Return to personal workspace</a>
      {/if}
      {#if offline}<p class="connection" role="status">Offline. Task changes are paused.</p>{/if}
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
    {#snippet account()}
      <button onclick={requestSignOut} disabled={signingOut || confirmSignOut || !networkAvailable}>Sign out</button>
      {#if confirmSignOut && !signingOut && !signOutError}
        <div class="account-confirm">
          <p role="alert">
            {#if workspaceCreationUncertain}
              The new workspace may already exist. Signing out discards this retry.
            {:else if uncertainWrite}
              The save may already have been applied. Signing out discards your ability to retry this change.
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
    {#if workspaceError}
      <div class="route-warning" role="alert">
        <p>{workspaceError}</p>
        <button onclick={() => loadWorkspace()} disabled={!connected}>Retry opening workspace</button>
      </div>
    {:else if workspace}
      <div hidden={signingOut || Boolean(signOutError)}>
        {#if primaryView.kind === 'overview'}
          {#key [active, workspace._id]}
            {@const selectedWorkspace = workspace}
            <PlannerOverview client={active.client} workspaceId={selectedWorkspace._id} view={primaryView.id} counts={navCounts}
              connectionCount={connected ? connection?.connectionCount : undefined}
              onOpenTask={openTaskFrom} onUnauthenticated={active.expire}
              onWorkspaceUnavailable={() => workspaceUnavailable(active, selectedWorkspace)} />
          {/key}
        {:else}
          {@render views[primaryView.id](active, workspace)}
        {/if}
      </div>
    {:else if !offline}
      <p role="status">Loading workspace…</p>
    {/if}
  </PlannerShell>
{/if}

<style>
  :global(body) { margin: 0; }
  .workspace {
    min-block-size: 0;
    --surface: var(--planner-surface);
    --text: var(--planner-text);
    --muted: var(--planner-text-muted);
    --line: var(--planner-control-border);
    --accent: var(--planner-accent);
    --action: var(--planner-accent);
    --action-text: var(--planner-on-accent);
    --warning: var(--planner-warning);
    --error: var(--planner-error);
  }
  .workspace h2 { font-size: 1.25rem; }
  /* Status filter: a quiet segmented row. Pressed state is shape (underline) plus weight, not colour alone. */
  .status-strip {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.25rem;
    margin-block: 0 0.5rem;
  }
  .status-strip button {
    position: relative;
    flex: none;
    min-block-size: 2.5rem;
    padding: 0 0.75rem;
    border: 0;
    border-radius: 999px;
    background: transparent;
    color: var(--planner-text-muted);
    font-size: 0.9375rem;
    font-weight: 550;
    white-space: nowrap;
  }
  .status-strip button:disabled { background: transparent; }
  .status-strip button[aria-pressed='true'] {
    background: var(--planner-surface-active);
    color: var(--planner-accent);
    font-weight: 650;
  }
  .status-strip .more-statuses { display: inline-flex; align-items: center; gap: 0.125rem; padding-inline-end: 0.5rem; }
  .status-strip .more-statuses svg { inline-size: 1rem; block-size: 1rem; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
  .status-strip button:focus-visible { outline-offset: -2px; }
  @media (hover: hover) {
    .status-strip button:not(:disabled):not([aria-pressed='true']):hover { background: var(--planner-hover); color: var(--planner-text); }
  }
  @media (max-width: 39.99rem) {
    .status-strip button { min-block-size: var(--planner-target); }
  }

  /* Quick add: one soft field; Enter submits and the touch button arms once there is text. */
  .development .quick-add {
    position: relative;
    display: flex;
    align-items: center;
    gap: 0.25rem;
    margin-block: 0.25rem 0.5rem;
    padding-inline: 0.75rem 0.25rem;
    border-radius: var(--planner-radius);
    background: var(--planner-hover);
  }
  .development .quick-add:focus-within { box-shadow: inset 0 0 0 1px var(--planner-control-border); }
  .quick-add-icon { inline-size: 1.125rem; block-size: 1.125rem; flex: none; fill: none; stroke: var(--planner-text-muted); stroke-width: 2; stroke-linecap: round; }
  .development .quick-add input {
    flex: 1;
    min-inline-size: 0;
    border: 0;
    background: transparent;
    outline: none;
  }
  .development .quick-add input:disabled { background: transparent; }
  .development .quick-add .add-task {
    flex: none;
    min-block-size: 2.25rem;
    border-color: transparent;
    background: transparent;
    color: var(--planner-text-muted);
    font-size: 0.875rem;
    opacity: 1;
  }
  .development .quick-add .add-task:disabled { background: transparent; border-color: transparent; }
  .development .quick-add .add-task.armed { background: var(--planner-accent); color: var(--planner-on-accent); }
  .development .quick-add:has(input:focus-visible) { outline: 2px solid var(--planner-focus); outline-offset: 1px; }

  /* Rows: hairline separators, the title carries the row; the rename action appears on hover or focus. */
  .development .task-rows { margin-block: 0; }
  .development .task-rows li {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    min-block-size: 2.75rem;
    align-items: center;
    gap: 0.75rem;
    padding: 0 0.25rem 0 0.5rem;
    border-block: 0;
    border-block-end: 1px solid var(--planner-border);
    border-radius: 0;
  }
  .development .task-rows li:last-child { border-block-end: 1px solid var(--planner-border); }
  @media (hover: hover) {
    .development .task-rows li:hover { background: var(--planner-hover); }
  }
  .task-summary { display: grid; flex: 1; min-inline-size: 0; }
  .task-title {
    display: flex;
    min-block-size: 2.75rem;
    align-items: center;
    padding-block: 0.375rem;
    box-sizing: border-box;
    color: var(--planner-text);
    font-weight: 450;
    line-height: 1.35;
    text-decoration: none;
  }
  .task-title:hover { text-decoration: none; }
  .task-title:focus-visible { outline-offset: -2px; }
  li[data-status='done'] .task-title { color: var(--planner-text-muted); text-decoration: line-through; text-decoration-color: var(--planner-border); }
  .development .row-action {
    display: grid;
    place-items: center;
    inline-size: 2.25rem;
    min-block-size: 2.25rem;
    padding: 0;
    border-color: transparent;
    background: transparent;
    color: var(--planner-text-muted);
  }
  .row-action svg { inline-size: 1.125rem; block-size: 1.125rem; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
  .development .row-action:disabled { border-color: transparent; background: transparent; }
  @media (hover: hover) {
    .development .row-action:not(:disabled):hover { background: var(--planner-surface); color: var(--planner-text); border-color: var(--planner-border); }
    .development .task-rows li:not(:hover, :focus-within) .row-action { opacity: 0; }
  }
  @media (max-width: 39.99rem) {
    .development .task-rows li { min-block-size: var(--planner-row); padding-inline-start: 0.25rem; }
    .development .row-action { inline-size: var(--planner-target); min-block-size: var(--planner-target); }
  }
  /* Paging is secondary to the list: quiet text controls that still keep a full touch target. */
  .development .pager { margin-block: 0.5rem 1rem; }
  .development .pager button {
    min-block-size: var(--planner-target);
    padding-inline: 0.75rem;
    border-color: transparent;
    background: transparent;
    color: var(--planner-text-muted);
    font-size: 0.875rem;
    font-weight: 550;
  }
  .development .pager button:enabled { color: var(--planner-text); }
  .development .pager button:first-child::before { content: '‹\00a0' / ''; }
  .development .pager button:last-child::after { content: '\00a0›' / ''; }
  @media (hover: hover) {
    .development .pager button:not(:disabled):hover { background: var(--planner-hover); color: var(--planner-text); border-color: transparent; }
  }
  .stale { color: var(--planner-warning); }
  .caption { font-size: var(--planner-caption); }
  .inbox { container-type: inline-size; }
  .inbox h1 { margin: 0.25rem 0 0.75rem; }
  /* One dominant list. Captures follow it as a secondary section instead of a competing column. */
  .inbox-columns { display: grid; gap: 2.5rem; }
  .inbox-columns > :global(*) { min-inline-size: 0; }
  .capture-page { max-inline-size: 46rem; }
  .day-notes-page { display: grid; gap: 1rem; }
  .day-notes-page h1 { margin: 0; }
  .day-notes-page > label { display: grid; justify-items: start; gap: .3rem; }
  .day-notes-page input { font: inherit; color: var(--text); background: var(--surface);
    min-height: var(--planner-target); border: 1px solid var(--line); border-radius: var(--planner-radius); padding-inline: .65rem; }
  .connection, .route-warning { margin-block: 0.25rem; }
  .personal-link { color: var(--planner-accent); }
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
