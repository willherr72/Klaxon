<script lang="ts">
  /**
   * Settings for reminder alerts on this device. They belong to the device, not the workspace: another computer or
   * phone keeps its own. The native side holds them, since it is the one that rings.
   */
  import { blockInstallWhile } from '../settings/install-guard';
  import { onMount } from 'svelte';
  import type { NativePlatform } from '../native-development';
  import { alertIssues, alertLevels, alertPlatform, alertSounds, alertsEvent, nativeAlerts, type AlertFix, type AlertLevel, type AlertSound,
    type AlertState, type AlertsInvoke } from './alert-contract';

  let { invoke = nativeAlerts, platform = alertPlatform, onState }: {
    invoke?: AlertsInvoke;
    platform?: NativePlatform;
    /** The device's state whenever it is read or changes, for a summary elsewhere. */
    onState?: (state: AlertState | undefined) => void;
  } = $props();

  const levelNames: Record<AlertLevel, string> = { quiet: 'Low priority', normal: 'Normal priority', urgent: 'High priority' };
  let device = $state.raw<AlertState>();
  let failed = $state(false);
  let busy = $state(false);
  blockInstallWhile(() => busy);
  let message = $state('');
  let level = $state<AlertLevel>('normal');
  let alive = true;
  const issues = $derived(alertIssues(device));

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

  async function change(patch: Partial<Pick<AlertState, 'enabled' | 'sound' | 'autostart' | 'briefings'>>, failure: string) {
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
  async function toggle(input: HTMLInputElement, key: 'enabled' | 'autostart' | 'briefings', failure: string) {
    await change({ [key]: input.checked }, failure);
    if (alive) input.checked = device?.[key] ?? false;
  }

  async function choose(list: HTMLSelectElement) {
    await change({ sound: list.value as AlertSound }, 'The sound could not be changed.');
    if (alive && device?.sound) list.value = device.sound;
  }

  /** Asks Android, or opens the Android settings screen where the owner can allow it. The page reads the result on return. */
  async function fix(what: AlertFix) {
    if (!invoke || busy) return;
    message = '';
    try {
      await invoke({ action: 'fix', payload: JSON.stringify(what) });
    } catch {
      if (alive) message = 'Android’s settings could not be opened. Open them from the phone’s Settings app.';
    }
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
    // Coming back from Android's settings: what it allows may have changed there.
    const visible = () => { if (document.visibilityState === 'visible') void read(); };
    window.addEventListener(alertsEvent, changed);
    document.addEventListener('visibilitychange', visible);
    void read();
    return () => {
      alive = false;
      window.removeEventListener(alertsEvent, changed);
      document.removeEventListener('visibilitychange', visible);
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
            {#if platform === 'windows' || platform === 'linux'}
              When a reminder comes due, Klaxon shows it on this computer and plays a sound. Low priority shows a small card that
              leaves by itself, normal a card that stays, and high or urgent fills the screen. Klaxon rings while it is running,
              including from the tray.
            {:else}
              When a reminder comes due, this phone notifies you, also when Klaxon is closed and after a restart. Low priority arrives
              silently, normal with the notification sound, and high or urgent appears over what you are doing with the alarm sound.
              <strong>Snooze 10 min</strong> and <strong>Done</strong> work without opening Klaxon.
              The phone also checks for changes in the background.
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
      {#if platform === 'android' && device?.briefings !== undefined}
        <div class="k-settings-row">
          <div class="k-settings-row-text">
            <h3 class="k-settings-title">Daily briefing</h3>
            <p class="k-settings-desc" id="briefing-desc">Once a day when Dot’s briefing is ready, starting at 7 AM in your planner’s time zone.
              Tap to read it in Dot. Background checks can arrive later.</p>
            {#if device.briefings && device.briefingBlocked}
              <p class="k-settings-desc">Allow Daily briefing in Android notification settings.</p>
            {/if}
          </div>
          <div class="k-settings-row-control">
            <label class="alert-switch">
              <input type="checkbox" role="switch" checked={device.briefings} disabled={busy || !device.enabled}
                aria-describedby="briefing-desc" onchange={event => toggle(event.currentTarget, 'briefings', 'Briefing alerts could not be changed.')} />
              <span>Notify when ready</span>
            </label>
          </div>
        </div>
      {/if}
      {#if failed || message}
        <div class="k-settings-body alert-settings-note">
          <p role="alert">{message || 'Alert settings could not be read from this device.'}</p>
        </div>
      {/if}
    </section>

    {#if device?.notifications !== undefined}
      <section class="k-settings-section" aria-labelledby="alerts-android-heading">
        <div class="k-settings-row">
          <div class="k-settings-row-text">
            <h2 class="k-settings-title" id="alerts-android-heading">What Android allows</h2>
            {#if !device.enabled}
              <p class="k-settings-desc">Alerts are off on this phone.</p>
            {:else if !issues.length}
              <p class="k-settings-desc" data-tone="success">Android lets Klaxon notify you at the exact time.</p>
            {/if}
          </div>
        </div>
        {#if issues.length}
          <ul class="k-settings-body alert-issues" aria-labelledby="alerts-android-heading">
            {#each issues as issue (issue.key)}
              <li data-blocking={issue.blocking}>
                <span>{issue.text}</span>
                <button class={issue.blocking ? 'k-primary' : undefined} disabled={busy} onclick={() => fix(issue.fix)}>{issue.action}</button>
              </li>
            {/each}
          </ul>
        {/if}
      </section>

      <section class="k-settings-section" aria-labelledby="alerts-sounds-heading">
        <div class="k-settings-row">
          <div class="k-settings-row-text">
            <h2 class="k-settings-title" id="alerts-sounds-heading">Sounds</h2>
            <p class="k-settings-desc" id="alerts-sounds-desc">Android keeps a sound, vibration and lock screen choice for each kind of reminder:
              low priority, normal, and high priority. On a locked screen Android shows a reminder’s text only if you let notifications show
              their content there.</p>
          </div>
          <div class="k-settings-row-control">
            <button disabled={busy} aria-describedby="alerts-sounds-desc" onclick={() => fix('notifications')}>Notification settings</button>
          </div>
        </div>
      </section>
    {/if}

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
            <h2 class="k-settings-title" id="alerts-autostart-heading">Start with {platform === 'linux' ? 'Linux' : 'Windows'}</h2>
            <p class="k-settings-desc" id="alerts-autostart-desc">
              {#if platform === 'linux'}
                Start Klaxon when you sign in so it can send reminders without you opening it first.
              {:else}
                Klaxon starts in the tray when you sign in to Windows, so reminders ring without opening it first.
                Without this, nothing rings until Klaxon has been opened.
              {/if}
            </p>
          </div>
          <div class="k-settings-row-control">
            <label class="alert-switch">
              <input type="checkbox" role="switch" checked={device.autostart} disabled={busy} aria-describedby="alerts-autostart-desc"
                onchange={event => toggle(event.currentTarget, 'autostart', platform === 'linux' ? 'Could not change automatic startup.' : 'Windows did not accept the change.')} />
              <span>Start Klaxon when I sign in to {platform === 'linux' ? 'Linux' : 'Windows'}</span>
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
  .alert-settings [data-tone='success'] { color: var(--planner-success); }
  .alert-issues { margin: 0; padding: 0 16px 14px; list-style: none; }
  .alert-issues li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; padding: 10px 12px;
    border: 1px solid var(--planner-border); border-inline-start: 3px solid var(--planner-text-muted); border-radius: var(--planner-radius, 7px);
    background: var(--planner-surface-sunken); color: var(--planner-text-secondary); font-size: 13px; line-height: 1.45; }
  .alert-issues li[data-blocking='true'] { border-inline-start-color: var(--planner-warning); color: var(--planner-text); }
  .alert-issues span { flex: 1 1 16rem; min-inline-size: 0; }
  select { min-inline-size: 9rem; }
</style>
