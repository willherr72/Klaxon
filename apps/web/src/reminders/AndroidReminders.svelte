<script lang="ts">
  import { onMount } from 'svelte';
  import { makeFunctionReference } from 'convex/server';
  import { nativeInvoke } from '../native-development';
  import type { Session } from '../session';

  let { session, workspace, current }: { session: Session; workspace: string; current: () => boolean } = $props();
  let available = $state(false);
  let phase = $state<'off' | 'enabling' | 'checking' | 'enabled'>('off');
  let notice = $state('');
  let checkPairing = $state(false);
  let change: () => Promise<void>;
  const schedule = makeFunctionReference<'query', {
    workspaceId: string; deviceId: string; subscriptionPublicId: string; scheduleVersion: 2;
  }, unknown>('nativeReminders:schedule');

  onMount(() => {
    let mounted = true;
    let generation = 0;
    let lease: string | undefined;
    let deviceId: string;
    let subscriptionPublicId: string;
    let challenge: string | undefined;
    let unsubscribe: (() => void) | undefined;
    let timer: number | undefined;
    const live = () => mounted && !document.hidden && current() && session.client.connectionState().isWebSocketConnected;
    const control = (action: string, id: string | undefined = undefined, args: Record<string, unknown> = {}) =>
      nativeInvoke<string[]>('android_reminder_session', { action, lease: id, workspace, ...args });
    const release = (id: string) => { void control('close', id).catch(() => {}); };

    function reset() {
      generation++;
      window.clearTimeout(timer);
      unsubscribe?.();
      unsubscribe = undefined;
      if (lease) release(lease);
      lease = challenge = undefined;
      available = false;
      phase = 'off';
    }

    async function inspect() {
      reset();
      if (!live()) return;
      const epoch = generation;
      const result = await control('inspect').catch(() => []);
      if (epoch !== generation || !live()) {
        if (result.length === 3) release(result[0]);
        return;
      }
      if (result[0] === 'paused') {
        timer = window.setTimeout(() => void inspect(), 500);
        return;
      }
      if (result.length !== 3) return;
      [lease, deviceId, subscriptionPublicId] = result;
      available = true;
    }

    function stopped(reason: string | undefined = undefined) {
      checkPairing = reason === 'pairing';
      if (checkPairing) notice = 'Android reminder approval changed. Ask the workspace owner to approve and re-pair this installation.';
      else if (reason === 'permission') notice = 'Allow Android reminder notifications in system settings, then enable reminders again.';
      else notice = 'Android reminders stopped. Reconnect the planner and enable them again.';
      void inspect();
    }

    async function confirm() {
      const id = lease;
      if (!id) return;
      if (!live()) { stopped(); return; }
      const result = await control('confirm', id, { challenge }).catch(() => []);
      if (lease !== id) return;
      if (!live()) { stopped(); return; }
      if (result[0] === 'checking' || result[0] === 'enabled') {
        phase = result[0];
        challenge = result[1];
      } else {
        stopped(result[0]);
        return;
      }
      timer = window.setTimeout(confirm, 1000);
    }

    change = async () => {
      const id = lease;
      if (!id || !live() || phase === 'enabling') return;
      notice = '';
      checkPairing = false;
      if (phase !== 'off') { await inspect(); return; }
      phase = 'enabling';
      const result = await control('enable', id).catch(() => []);
      if (lease !== id) return;
      if (!live() || result[0] !== 'checking') { stopped(result[0]); return; }
      phase = 'checking';
      let sequence = 0;
      const cancel = session.client.onUpdate(schedule, { workspaceId: workspace, deviceId, subscriptionPublicId,
        scheduleVersion: 2 }, snapshot => {
        if (lease !== id) return;
        if (!live()) { stopped(); return; }
        // Local IPC supplies only a veto. The native reader obtains its own authenticated rows.
        void control('changed', id, { sequence: ++sequence, observation: JSON.stringify(snapshot) })
          .catch(() => []).then(reply => {
            if (lease === id && reply[0] !== 'checking' && reply[0] !== 'enabled') stopped(reply[0]);
          });
      }, () => { if (lease === id) stopped(); });
      if (lease === id) {
        unsubscribe = cancel;
        timer = window.setTimeout(confirm, 1000);
      } else cancel();
    };
    const visibility = () => { if (document.hidden) reset(); else void inspect(); };
    const focus = () => { if (phase === 'off' && live()) void inspect(); };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', reset);
    window.addEventListener('pageshow', visibility);
    window.addEventListener('focus', focus);
    void inspect();
    return () => {
      mounted = false;
      reset();
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', reset);
      window.removeEventListener('pageshow', visibility);
      window.removeEventListener('focus', focus);
    };
  });
</script>

{#if available}
  <button disabled={phase === 'enabling'} aria-describedby="android-reminder-availability" onclick={() => void change()}>
    {phase === 'enabled' ? 'Stop Android reminders' : phase === 'checking' ? 'Cancel reminder check'
      : checkPairing ? 'Check Android pairing' : 'Enable Android reminders'}
  </button>
  <small id="android-reminder-availability">Keep the planner open and connected for Android reminders.</small>
{/if}
{#if phase === 'checking'}<span role="status">Checking Android reminder access…</span>{/if}
{#if notice}<span role="status">{notice}</span>{/if}
