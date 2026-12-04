<script lang="ts">
  import { recoverDraft } from '../draft-recovery';
  import { untrack } from 'svelte';
  import Icon from '../ui/Icon.svelte';
  import type { Preferences, PreferenceValues, WorkWindow } from './calendar-contract';

  let { base, disabled, cancelDisabled, onSubmit, onCancel }: {
    base: Preferences; disabled: boolean; cancelDisabled: boolean;
    onSubmit: (values: PreferenceValues, revision: number) => void; onCancel: () => void;
  } = $props();

  const weekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  const lists = [{ key: 'workHours', plural: 'Work hours', label: 'Work window' }, { key: 'breaks', plural: 'Breaks', label: 'Break' }] as const;
  let nextId = 0;
  type WindowDraft = { id: number; weekday: number; start: string; end: string };
  const initial = untrack(() => base);
  let timezone = $state(initial.timezone);
  let bufferMinutes = $state<number | undefined>(initial.bufferMinutes);
  let discretionaryMinutes = $state<number | undefined>(initial.discretionaryMinutes);
  let lockManuallyMovedBlocks = $state(initial.lockManuallyMovedBlocks);
  let windows = $state({ workHours: initial.workHours.map(windowDraft), breaks: initial.breaks.map(windowDraft) });
  let validation = $state('');

  const restored = recoverDraft('preference-editor', () => ({
    nextId, timezone, bufferMinutes, discretionaryMinutes, lockManuallyMovedBlocks, windows: $state.snapshot(windows),
  }));
  if (restored) {
    nextId = restored.nextId;
    timezone = restored.timezone;
    bufferMinutes = restored.bufferMinutes;
    discretionaryMinutes = restored.discretionaryMinutes;
    lockManuallyMovedBlocks = restored.lockManuallyMovedBlocks;
    windows = restored.windows;
  }

  function asTime(minutes: number) {
    return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  }

  function windowDraft(window: WorkWindow): WindowDraft {
    return { id: nextId++, weekday: window.weekday, start: asTime(window.startMinute), end: asTime(window.endMinute) };
  }

  function asMinute(time: string) {
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) return time === '24:00' ? 1440 : NaN;
    return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  }

  function readWindows(rows: WindowDraft[], label: string) {
    const values = rows.map(({ weekday, start, end }) => ({ weekday, startMinute: asMinute(start), endMinute: asMinute(end) }));
    if (values.some(({ startMinute, endMinute }) => !(startMinute < endMinute))) {
      throw new Error(`${label} need an end after their start. Enter times as HH:MM, with 24:00 for midnight at the end of a day.`);
    }
    values.sort((a, b) => a.weekday - b.weekday || a.startMinute - b.startMinute);
    if (values.some((value, index) => index > 0 && value.weekday === values[index - 1].weekday && value.startMinute < values[index - 1].endMinute)) {
      throw new Error(`${label} on the same day cannot overlap.`);
    }
    return values;
  }

  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (disabled) return;
    validation = '';
    const requestedZone = timezone.trim();
    try {
      if (!/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(requestedZone)) throw new RangeError();
      new Intl.DateTimeFormat('en', { timeZone: requestedZone });
    } catch {
      validation = 'Enter an IANA time zone such as America/Chicago or UTC.';
      return;
    }
    if (bufferMinutes === undefined || discretionaryMinutes === undefined) return;
    try {
      onSubmit({ timezone: requestedZone, workHours: readWindows(windows.workHours, 'Work hours'),
        breaks: readWindows(windows.breaks, 'Breaks'), bufferMinutes, discretionaryMinutes, lockManuallyMovedBlocks }, initial.revision);
    } catch (error) {
      if (error instanceof Error) validation = error.message;
    }
  }
</script>

<form class="prefs" aria-label="Scheduling preferences" onsubmit={submit}>
  <p class="kp-note">Enter weekly times in 24-hour format. Use 24:00 for the end of a day.</p>
  <fieldset class="prefs-fields" {disabled}>
    <label class="prefs-field prefs-wide"><span>Time zone</span><input type="text" maxlength="100" placeholder="America/Chicago" required bind:value={timezone} /></label>
    <label class="prefs-field"><span>Buffer (minutes)</span><input type="number" min="0" max="1440" step="1" required bind:value={bufferMinutes} /></label>
    <label class="prefs-field"><span>Discretionary time (minutes)</span><input type="number" min="0" max="1440" step="1" required bind:value={discretionaryMinutes} /></label>
    <label class="prefs-check prefs-wide"><input type="checkbox" bind:checked={lockManuallyMovedBlocks} /> Lock manually moved blocks</label>
  </fieldset>
  {#each lists as list (list.key)}
    <fieldset class="prefs-list" {disabled}>
      <legend>{list.plural}</legend>
      {#each windows[list.key] as row, index (row.id)}
        <fieldset class="prefs-window">
          <legend class="kp-sr">{list.label} {index + 1}</legend>
          <label class="prefs-field prefs-day"><span>Day</span><select bind:value={row.weekday}>
            {#each weekdays as day, value (day)}<option {value}>{day}</option>{/each}
          </select></label>
          <label class="prefs-field"><span>Start</span><input type="text" inputmode="text" placeholder="09:00" maxlength="5" required bind:value={row.start} /></label>
          <label class="prefs-field"><span>End</span><input type="text" inputmode="text" placeholder="17:00" maxlength="5" required bind:value={row.end} /></label>
          <button type="button" class="kp-iconbtn" aria-label={'Remove ' + list.label.toLowerCase() + ' ' + (index + 1)}
            onclick={() => windows[list.key].splice(index, 1)}><Icon name="close" /></button>
        </fieldset>
      {:else}
        <p class="kp-note">None.</p>
      {/each}
      <button type="button" class="kp-sm prefs-add" disabled={windows[list.key].length >= 56}
        onclick={() => windows[list.key].push(windowDraft({ weekday: 0, startMinute: 720, endMinute: 750 }))}>Add {list.label.toLowerCase()}</button>
    </fieldset>
  {/each}
  {#if validation}<p role="alert" class="kp-error">{validation}</p>{/if}
  <div class="prefs-actions">
    <button type="submit" class="kp-sm kp-sm-primary" {disabled}>Save preferences</button>
    <button type="button" class="kp-sm" disabled={cancelDisabled} onclick={onCancel}>Cancel</button>
  </div>
</form>

<style>
  /* The form of a sheet: 12px labels over 32px fields, as the planner's other dialogs are drawn. */
  .prefs { display: flex; flex-direction: column; gap: 14px; min-inline-size: 0; }
  .prefs :global(.kp-note), .prefs :global(.kp-error) { margin: 0; }
  .prefs-fields, .prefs-list, .prefs-window { min-inline-size: 0; margin: 0; padding: 0; border: 0; }
  .prefs-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .prefs-wide { grid-column: 1 / -1; }
  .prefs-field { display: flex; flex-direction: column; gap: 4px; min-inline-size: 0; }
  .prefs-field > span, .prefs-list > legend { color: var(--planner-text-muted); font-size: 12px; font-weight: 600; letter-spacing: 0.02em; }
  .prefs .prefs-field :is(input, select) { box-sizing: border-box; inline-size: 100%; block-size: 32px; min-block-size: 32px; padding: 0 10px;
    border: 1px solid var(--planner-border); border-radius: 6px; background: transparent; font-size: 13px; }
  .prefs-check { display: flex; align-items: center; gap: 8px; min-block-size: 28px; font-size: 13px; }
  .prefs-check input { flex: none; inline-size: 15px; block-size: 15px; margin: 0; accent-color: var(--planner-accent); }
  .prefs-list { display: flex; flex-direction: column; gap: 8px; }
  .prefs-list > legend { margin-block-end: 6px; padding: 0; }
  .prefs-window { display: grid; grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr) minmax(0, 1fr) auto; align-items: end; gap: 8px; }
  .prefs-window :global(.kp-iconbtn) { margin-block-end: 2px; }
  .prefs-add { align-self: flex-start; }
  .prefs-actions { display: flex; gap: 8px; }
  @media (max-width: 50rem) {
    .prefs-fields { grid-template-columns: minmax(0, 1fr); }
    .prefs .prefs-field :is(input, select) { block-size: 44px; min-block-size: 44px; }
  }
</style>
