<script lang="ts">
  /**
   * Shown where reminders are, when Android keeps them from arriving: notifications denied or never allowed, a reminder
   * category turned off, the app restricted in the background, or exact alarms withdrawn. Each line has the way to allow it.
   * It shows nothing on Windows, in a browser, or while everything is allowed.
   */
  import { onMount } from 'svelte';
  import Icon from '../ui/Icon.svelte';
  import { alertIssues, alertsEvent, nativeAlerts, type AlertFix, type AlertState, type AlertsInvoke } from './alert-contract';

  let { invoke = nativeAlerts, onState }: {
    invoke?: AlertsInvoke; onState?: (state: AlertState | undefined) => void;
  } = $props();
  let device = $state.raw<AlertState>();
  let alive = true;
  let request = 0;
  const blocking = $derived(alertIssues(device).filter(issue => issue.blocking));

  async function read() {
    if (!invoke) return;
    const current = ++request;
    let next: AlertState | undefined;
    try {
      next = await invoke<AlertState>({ action: 'state' });
    } catch {
      // The summary reports the failed read. Only show warnings that the device confirmed.
    }
    if (!alive || request !== current) return;
    device = next;
    onState?.(next);
  }

  async function fix(what: AlertFix) {
    try {
      await invoke?.({ action: 'fix', payload: JSON.stringify(what) });
    } catch {
      // The line stays, with its button, until Android allows it.
    }
  }

  onMount(() => {
    const changed = () => { void read(); };
    const visible = () => { if (document.visibilityState === 'visible') void read(); };
    window.addEventListener(alertsEvent, changed);
    window.addEventListener('focus', visible);
    document.addEventListener('visibilitychange', visible);
    void read();
    return () => {
      alive = false;
      window.removeEventListener(alertsEvent, changed);
      window.removeEventListener('focus', visible);
      document.removeEventListener('visibilitychange', visible);
    };
  });
</script>

{#if blocking.length}
  <section class="alerts-blocked" aria-label="Reminder alerts are blocked">
    <ul>
      {#each blocking as issue (issue.key)}
        <li>
          <Icon name="alert" />
          <span>{issue.text}</span>
          <button onclick={() => fix(issue.fix)}>{issue.action}</button>
        </li>
      {/each}
    </ul>
  </section>
{/if}

<style>
  .alerts-blocked { margin: 0 0 12px; }
  ul { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
  li { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; padding: 10px 12px; border: 1px solid var(--planner-border);
    border-inline-start: 3px solid var(--planner-warning); border-radius: 10px; background: var(--planner-surface); color: var(--planner-text);
    font-size: 13px; line-height: 1.45; }
  li :global(.k-icon) { flex: none; inline-size: 16px; block-size: 16px; color: var(--planner-warning); }
  span { flex: 1 1 12rem; min-inline-size: 0; }
  button { box-sizing: border-box; min-block-size: 36px; padding: 0 12px; border: 1px solid var(--planner-accent); border-radius: 8px;
    background: var(--planner-accent); color: var(--planner-on-accent); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; }
</style>
