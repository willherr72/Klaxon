<script lang="ts">
  import Toast from '../ui/Toast.svelte';
  import type { AlertsInvoke, AlertState, BriefingWindow } from './alert-contract';

  let { invoke, scope, windowInfo, reading, onOpen }: {
    invoke: AlertsInvoke; scope: string; windowInfo: BriefingWindow; reading: boolean; onOpen: () => void;
  } = $props();

  let visible = $state(false);
  let shown: string | undefined;

  // A desktop notice waits until the planner is visible. A briefing the
  // owner is already reading counts as seen on this desktop.
  $effect(() => {
    const { day, notBefore, expiresAt } = windowInfo;
    const key = 'klaxon.briefing.v1.' + scope;
    const alreadyOpen = reading;
    let live = true;
    let timer: number | undefined;
    async function check() {
      window.clearTimeout(timer);
      const now = Date.now();
      if (now >= expiresAt || alreadyOpen) visible = false;
      if (now >= expiresAt || document.visibilityState !== 'visible') return;
      if (now < notBefore) {
        timer = window.setTimeout(check, notBefore - now);
        return;
      }
      if (shown === key + day) return;
      try { if (localStorage.getItem(key) === day) return; } catch { /* Use this session. */ }
      try {
        const device = await invoke<AlertState>({ action: 'state' });
        if (!live || !device.enabled || document.visibilityState !== 'visible' || Date.now() >= expiresAt) return;
        shown = key + day;
        try { localStorage.setItem(key, day); } catch { /* Use this session. */ }
        visible = !alreadyOpen;
      } catch { /* Check again when the planner comes back to the front. */ }
    }
    void check();
    document.addEventListener('visibilitychange', check);
    return () => {
      live = false;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', check);
    };
  });
</script>

{#if visible}
  <Toast message="Your daily briefing is ready" actionLabel="Read in Dot" onDismiss={() => visible = false}
    onAction={() => { visible = false; onOpen(); }} />
{/if}
