<script lang="ts">
  /**
   * Keeps the app's native side told of the reminders that are coming up, and passes on what was answered on an alert.
   * It draws nothing. The native side owns the clock: it rings while this page is hidden and its timers are slowed.
   */
  import { onMount } from 'svelte';
  import type { NativePlatform } from '../native-development';
  import type { ConvexClient } from 'convex/browser';
  import { errorCode } from '../contracts';
  import { remindersApi } from '../reminders/reminder-contract';
  import { watchQuery } from '../watch-query';
  import { alertKeysApi, alertPlatform, alertsEvent, planItems, scheduleAsOf, scheduleLimit, scopeOf, type AlertAction, type AlertCheck,
    type AlertItem, type AlertPlan, type AlertState, type AlertsInvoke, type ScopedBriefing, type BriefingTap } from './alert-contract';

  let { invoke, platform = alertPlatform, active, signedOut, connected, onOpen, onReady, onBriefing, desktopBriefing = $bindable() }: {
    invoke: AlertsInvoke;
    platform?: NativePlatform;
    /** The signed-in workspace on screen. Undefined while starting, while a session is being renewed, and signed out. */
    active?: { client: ConvexClient; userId: string; workspaceId: string; workspacePublicId: string };
    /** The owner is known to be signed out, which is different from not yet knowing: only this silences the device. */
    signedOut: boolean;
    connected: boolean;
    /** The initial check for a queued Open has finished for the active workspace. */
    onReady?: () => void;
    /** An alert's Open: show this reminder. */
    onOpen: (reminderPublicId: string) => void;
    onBriefing: () => void;
    desktopBriefing?: ScopedBriefing;
  } = $props();

  /** How long an answer waits for the server before it is put back to be sent again. */
  const answerTimeout = 30_000;
  /** How long to wait before trying answers that could not be sent. */
  const retryDelay = 30_000;
  const openStates = ['pending', 'snoozed', 'fired'];
  const scope = $derived(active ? scopeOf(active.userId, active.workspaceId) : undefined);

  let sent: string | undefined;
  let sending = Promise.resolve();
  let draining = false;
  let again = false;
  let asked = false;
  let retry: number | undefined;
  let alive = true;

  /** One plan at a time, in order, and the same plan only once. A plan that could not be handed over is offered again. */
  function send(plan: AlertPlan) {
    const payload = JSON.stringify(plan);
    if (payload === sent) return;
    sent = payload;
    sending = sending.then(async () => {
      if (sent !== payload) return;
      try {
        await invoke({ action: 'sync', payload });
      } catch {
        if (sent === payload) sent = undefined;
      }
    });
  }

  /**
   * Android reads its plan again while the planner is closed (AlertCheck). Each page asks once per account and
   * workspace for a new read-only key; until it arrives, or if it cannot be had, the plan goes without one.
   */
  let check = $state<{ scope: string; check: AlertCheck }>();
  let checkAsked: string | undefined;

  $effect(() => {
    const current = active;
    if (!current || platform !== 'android') return;
    const key = scopeOf(current.userId, current.workspaceId);
    if (checkAsked === key) return;
    checkAsked = key;
    current.client.mutation(alertKeysApi.issue, { workspaceId: current.workspaceId }).then(issued => {
      if (issued && alive) check = { scope: key, check: issued };
    }, () => {
      // Without a key the phone still rings from its saved plan; the next session asks again.
      if (checkAsked === key) checkAsked = undefined;
    });
  });

  let latest = $state<{ scope: string; workspace: string; items: AlertItem[] }>();
  let briefing = $state.raw<ScopedBriefing>();

  // One indexed day-plan subscription, independent of the agenda and its
  // many tasks. Only midnight needs a new read on an otherwise idle desktop.
  $effect(() => {
    const current = active;
    if (!current || !connected || signedOut) return;
    const { workspaceId, userId, client } = current;
    const key = scopeOf(userId, workspaceId);
    let live = true;
    let timer: number | undefined;
    let stop: (() => void) | undefined;
    const subscribe = () => {
      stop?.();
      stop = watchQuery(client, alertKeysApi.briefing, { workspaceId, tick: Date.now() }, value => {
        if (!live || !value) return;
        briefing = { scope: key, value };
        window.clearTimeout(timer);
        timer = window.setTimeout(subscribe, Math.max(60_000, value.expiresAt - Date.now() + 1000));
        if (value.ready) void askToNotify(true);
      }, () => { if (live) briefing = undefined; });
    };
    subscribe();
    return () => { live = false; stop?.(); window.clearTimeout(timer); };
  });

  $effect(() => {
    if (!latest || latest.scope !== scope || signedOut) return;
    const extra = check?.scope === latest.scope ? check.check : undefined;
    const info = platform === 'android' && briefing?.scope === latest.scope ? briefing.value : undefined;
    send({ ...latest, ...(extra && { check: extra }), ...(info && { briefing: info }) });
  });

  $effect(() => {
    desktopBriefing = platform !== 'android' && connected && !signedOut && scope && briefing?.scope === scope && briefing.value.ready
      ? briefing : undefined;
  });

  $effect(() => {
    const current = active;
    if (!current) return;
    const key = scopeOf(current.userId, current.workspaceId);
    let live = true;
    const stop = watchQuery(current.client, remindersApi.due,
      { workspaceId: current.workspaceId, asOf: scheduleAsOf, limit: scheduleLimit }, value => {
        if (!live) return;
        const items = planItems(value.items);
        latest = { scope: key, workspace: current.workspacePublicId, items };
        if (items.length) void askToNotify();
        void drain();
      }, error => {
        if (!live) return;
        // This account no longer has the workspace: nothing of it may ring here.
        const code = errorCode(error);
        if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') { latest = undefined; send({ scope: null }); }
      });
    return () => { live = false; stop(); };
  });

  $effect(() => {
    if (signedOut) { briefing = undefined; latest = undefined; check = undefined; checkAsked = undefined; send({ scope: null }); }
  });

  $effect(() => {
    if (connected && scope) void drain();
  });

  onMount(() => {
    const wake = () => { void drain(); };
    const visible = () => {
      if (document.visibilityState !== 'visible') return;
      if (scope && briefing?.scope === scope && briefing.value.ready) void askToNotify(true);
      void drain();
    };
    window.addEventListener(alertsEvent, wake);
    document.addEventListener('visibilitychange', visible);
    void drain();
    return () => {
      alive = false;
      window.clearTimeout(retry);
      window.removeEventListener(alertsEvent, wake);
      document.removeEventListener('visibilitychange', visible);
    };
  });

  /**
   * Android asks its own question before an app may notify. Ask once for a reminder or a published briefing
   * while the app is in front. Settings then shows what is blocked and how to allow it.
   */
  async function askToNotify(forBriefing = false) {
    if (platform !== 'android' || asked || document.visibilityState !== 'visible') return;
    asked = true;
    try {
      await sending;
      const device = await invoke<AlertState>({ action: 'state' });
      if (forBriefing && device.briefings === false && !latest?.items.length) { asked = false; return; }
      if (device.enabled && device.notifications === 'unasked') await invoke({ action: 'fix', payload: JSON.stringify('notifications') });
    } catch {
      // Settings shows what the phone allows.
    }
  }

  /** Applies the answers the native side is holding, oldest first, and tells it which ones are finished with. */
  async function drain() {
    if (draining) { again = true; return; }
    draining = true;
    let checkedScope: string | undefined;
    try {
      do {
        checkedScope = scope;
        again = false;
        const { actions, openBriefing } = await invoke<{ actions: AlertAction[]; openBriefing?: BriefingTap }>({ action: 'take' });
        if (!alive) return;
        const settled: string[] = [];
        if (openBriefing && (scope || signedOut)) {
          if (openBriefing.scope === scope && openBriefing.expiresAt > Date.now() && !signedOut) onBriefing();
          settled.push(openBriefing.key);
        }
        let waiting = false;
        for (const action of actions) {
          if (!alive) return;
          const outcome = await answer(action);
          if (outcome === 'settled') settled.push(action.key);
          else waiting = true;
          if (outcome === 'stop') break;
        }
        if (settled.length) await invoke({ action: 'settle', payload: JSON.stringify(settled) });
        window.clearTimeout(retry);
        // Without a signed-in, connected workspace there is nothing to retry with; its arrival starts the next attempt.
        if (waiting && alive && active && connected) retry = window.setTimeout(() => { void drain(); }, retryDelay);
      } while (again && alive);
    } catch {
      // The native side could not be reached; the answers stay with it for the next attempt.
    } finally {
      draining = false;
      if (alive && checkedScope && checkedScope === scope) onReady?.();
    }
  }

  /**
   * settled: finished with, applied or no longer applicable. keep: cannot be judged yet, try the next one.
   * stop: the server cannot be reached, so the rest wait too and keep their order.
   */
  async function answer(action: AlertAction): Promise<'settled' | 'keep' | 'stop'> {
    const current = active;
    if (!current) return action.kind === 'open' && signedOut ? 'settled' : 'keep';
    // An answer given under another account or workspace cannot be applied to this one.
    if (action.scope !== scope) return 'settled';
    if (action.kind === 'open') {
      onOpen(action.reminder);
      return 'settled';
    }
    if (!connected) return 'stop';
    let revision = action.revision;
    let occurrence = action.occurrence;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await withinTime(apply(current, action, revision, occurrence));
        return 'settled';
      } catch (error) {
        const code = errorCode(error);
        if (code === 'UNAUTHENTICATED' || !code) return 'stop';
        if (code !== 'REVISION_CONFLICT') return 'settled';
        // The reminder changed somewhere else. If it still rings at the time this alert rang for, the answer is
        // still meant for it; otherwise it was answered or moved elsewhere and this answer is dropped.
        try {
          const fresh = await withinTime(current.client.query(remindersApi.get, { workspaceId: current.workspaceId, publicId: action.reminder }));
          if (!fresh || fresh.dormant || !fresh.occurrence || !openStates.includes(fresh.state)
              || fresh.occurrence.triggerAt !== action.at || fresh.revision === revision) return 'settled';
          revision = fresh.revision;
          occurrence = fresh.occurrence.publicId;
        } catch (readError) {
          const readCode = errorCode(readError);
          return readCode && readCode !== 'UNAUTHENTICATED' ? 'settled' : 'stop';
        }
      }
    }
    return 'settled';
  }

  function apply(current: NonNullable<typeof active>, action: AlertAction, expectedRevision: number, occurrencePublicId: string) {
    const args = { workspaceId: current.workspaceId, publicId: action.reminder, operationId: action.key, expectedRevision, occurrencePublicId };
    if (action.kind === 'snooze') return current.client.mutation(remindersApi.snooze, { ...args, snoozeUntil: action.until ?? 0 });
    // Done ends a one-time reminder. A repeating one moves on to its next time, which the server calls dismissing.
    return current.client.mutation(action.kind === 'done' && !action.repeats ? remindersApi.complete : remindersApi.dismiss, args);
  }

  /** A write sent while the connection is failing waits without an answer; give up on waiting and send it again later. */
  function withinTime<T>(work: Promise<T>) {
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('No answer')), answerTimeout);
      work.then(resolve, reject).finally(() => window.clearTimeout(timer));
    });
  }
</script>
