<script lang="ts">
  /**
   * Settings for reminder alerts on this device. They belong to the device, not the workspace: another computer or
   * phone keeps its own. The native side holds them, since it is the one that rings.
   */
  import { onMount } from 'svelte';
  import { alertLevels, alertPlatform, alertSounds, alertsEvent, nativeAlerts, type AlertLevel, type AlertSound, type AlertState,
    type AlertsInvoke } from './alert-contract';

  let { invoke = nativeAlerts, platform = alertPlatform, onState }: {
    invoke?: AlertsInvoke;
    platform?: 'windows' | 'android';
    /** The device's state whenever it is read or changes, for a summary elsewhere. */
    onState?: (state: AlertState | undefined) => void;
  } = $props();

  const levelNames: Record<AlertLevel, string> = { quiet: 'Low priority', normal: 'Normal priority', urgent: 'High priority' };
  let device = $state.raw<AlertState>();
  let failed = $state(false);
  let busy = $state(false);
  let message = $state('');
  let level = $state<AlertLevel>('normal');
  let alive = true;

  function receive(next: AlertState) {
    device = next;
    failed = false;
    onState?.(next);
  }

  async function read() {
    if (!invoke) return;
    try {
      const next = await invoke<AlertState>({ action: 'state' });
      if (alive) receive(next);
    } catch {
      if (!alive) return;
      failed = true;
      onState?.(undefined);
    }
  }

  async function change(patch: Partial<Pick<AlertState, 'enabled' | 'sound' | 'autostart'>>, failure: string) {
    if (!invoke || busy) return;
    busy = true;
    message = '';
    try {
      const next = await invoke<AlertState>({ action: 'set', payload: JSON.stringify(patch) });
      if (alive) receive(next);
    } catch {
      if (alive) message = failure;
      // The control goes back to what the device still has.
      await read();
    } finally {
      busy = false;
    }
  }

  /** A switch or list shows what the device has, also when the device refused the change just made on it. */
  async function toggle(input: HTMLInputElement, key: 'enabled' | 'autostart', failure: string) {
    await change({ [key]: input.checked }, failure);
    if (alive) input.checked = device?.[key] ?? false;
  }

  async function choose(list: HTMLSelectElement) {
    await change({ sound: list.value as AlertSound }, 'The sound could not be changed.');
    if (alive && device?.sound) list.value = device.sound;
  }

  async function test() {
    if (!invoke || busy) return;
    busy = true;
    message = '';
    try {
      await invoke({ action: 'test', payload: JSON.stringify(level) });
    } catch {
      if (alive) message = 'The test alert could not be shown.';
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    const changed = () => { void read(); };
    window.addEventListener(alertsEvent, changed);
    void read();
    return () => {
      alive = false;
      window.removeEventListener(alertsEvent, changed);
    };
  });
</script>

{#if invoke}
  <div class="k-settings-panel alert-settings">
    <section class="k-settings-section" aria-labelledby="alerts-heading">
      <div class="k-settings-row">
        <div class="k-settings-row-text">
          <h2 class="k-settings-title" id="alerts-heading">Reminder alerts</h2>
          <p class="k-settings-desc" id="alerts-desc">
            {#if platform === 'windows'}
              When a reminder comes due, Klaxon shows it on this computer and plays a sound. Low priority shows a small card that
              leaves by itself, normal a card that stays, and high or urgent fills the screen. Klaxon rings while it is running,
              including from the tray.
            {:else}
              When a reminder comes due, Klaxon notifies you on this device.
            {/if}
          </p>
        </div>
        <div class="k-settings-row-control">
          {#if device}
            <label class="alert-switch">
              <input type="checkbox" role="switch" checked={device.enabled} disabled={busy} aria-describedby="alerts-desc"
                onchange={event => toggle(event.currentTarget, 'enabled', 'Alerts could not be changed.')} />
              <span>Alert on this device</span>
            </label>
          {:else if failed}
            <button onclick={read}>Retry</button>
          {/if}
        </div>
      </div>
      {#if failed || message}
        <div class="k-settings-body alert-settings-note">
          <p role="alert">{message || 'Alert settings could not be read from this device.'}</p>
        </div>
      {/if}
    </section>

    {#if device?.sound !== undefined}
      <section class="k-settings-section" aria-labelledby="alerts-sound-heading">
        <div class="k-settings-row">
          <div class="k-settings-row-text">
            <h2 class="k-settings-title" id="alerts-sound-heading">Sound</h2>
            <p class="k-settings-desc" id="alerts-sound-desc">By priority plays a chime for low, the klaxon for normal and the siren for high and
              urgent. A normal alert repeats its sound 5 times and a high one 30 times, until it is answered.</p>
          </div>
          <div class="k-settings-row-control">
            <select value={device.sound} disabled={busy || !device.enabled} aria-labelledby="alerts-sound-heading" aria-describedby="alerts-sound-desc"
              onchange={event => choose(event.currentTarget)}>
              {#each alertSounds as [value, label] (value)}<option {value}>{label}</option>{/each}
            </select>
          </div>
        </div>
      </section>
    {/if}

    {#if device?.autostart !== undefined}
      <section class="k-settings-section" aria-labelledby="alerts-autostart-heading">
        <div class="k-settings-row">
          <div class="k-settings-row-text">
            <h2 class="k-settings-title" id="alerts-autostart-heading">Start with Windows</h2>
            <p class="k-settings-desc" id="alerts-autostart-desc">Klaxon starts in the tray when you sign in to Windows, so reminders ring without
              opening it first. Without this, nothing rings until Klaxon has been opened.</p>
          </div>
          <div class="k-settings-row-control">
            <label class="alert-switch">
              <input type="checkbox" role="switch" checked={device.autostart} disabled={busy} aria-describedby="alerts-autostart-desc"
                onchange={event => toggle(event.currentTarget, 'autostart', 'Windows did not accept the change.')} />
              <span>Start Klaxon when I sign in to Windows</span>
            </label>
          </div>
        </div>
      </section>
    {/if}

    {#if device}
      <section class="k-settings-section" aria-labelledby="alerts-test-heading">
        <div class="k-settings-row">
          <div class="k-settings-row-text">
            <h2 class="k-settings-title" id="alerts-test-heading">Test alert</h2>
            <p class="k-settings-desc" id="alerts-test-desc">Shows an alert now, as a reminder of the chosen priority would. It changes no reminder.</p>
          </div>
          <div class="k-settings-row-control">
            <select bind:value={level} disabled={busy || !device.enabled} aria-label="Test alert priority">
              {#each alertLevels as value (value)}<option {value}>{levelNames[value]}</option>{/each}
            </select>
            <button disabled={busy || !device.enabled} aria-describedby="alerts-test-desc" onclick={test}>Test alert</button>
          </div>
        </div>
      </section>
    {/if}
  </div>
{/if}

<style>
  .alert-switch { display: inline-flex; align-items: center; gap: 8px; color: var(--planner-text-secondary); font-size: 12.5px; cursor: pointer; }
  .alert-switch input { inline-size: 18px; block-size: 18px; margin: 0; accent-color: var(--planner-accent); cursor: pointer; }
  .alert-switch input:disabled { cursor: default; }
  .alert-settings-note { padding: 0 16px 14px; }
  select { min-inline-size: 9rem; }
</style>
