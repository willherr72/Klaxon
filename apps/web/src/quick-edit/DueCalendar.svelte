<script lang="ts">
  import { untrack } from 'svelte';
  import MonthGrid from '../ui/MonthGrid.svelte';
  import type { Deadline } from '../task-detail/detail-contract';
  import { deadlineInstant, deviceEquivalent } from '../task-detail/deadline';
  import Icon from '../ui/Icon.svelte';

  let { initial, initialTime, today, timezone, saved, disabled, onBack, onSet }: {
    initial: string; initialTime: string; today: string; timezone: string; saved?: Deadline; disabled: boolean;
    onBack: () => void; onSet: (date: string, time: string) => void;
  } = $props();

  const zoneId = $props.id();
  // Out-of-range instants can be displayed in Task details but do not fit this four-digit calendar.
  let selected = $state(untrack(() => /^\d{4}-/.test(initial) ? initial : today));
  let time = $state(untrack(() => initialTime));
  let timed = $state(Boolean(untrack(() => initialTime)));
  const equivalent = $derived(timed && time ? deviceEquivalent(deadlineInstant(selected + 'T' + time, timezone, saved), timezone) : '');
  let first = $state(untrack(() => selected.slice(0, 7) + '-01'));
</script>

<form onsubmit={event => { event.preventDefault(); onSet(selected, timed ? time : ''); }}>
  <button type="button" class="back" onclick={onBack}><Icon name="left" size={16} />Due date</button>
  <MonthGrid bind:first {selected} {today} onSelect={date => selected = date} />
  <div class="time">
    {#if timed}
      <input type="time" aria-label="Due time" aria-describedby={zoneId} required bind:value={time} />
      <button type="button" aria-label="Remove time" onclick={() => timed = false}><Icon name="close" size={16} /></button>
    {:else}
      <button type="button" onclick={() => { time ||= '17:00'; timed = true; }}><Icon name="clock" size={15} />Add time</button>
    {/if}
    <button class="k-primary" type="submit" disabled={disabled || selected.slice(0, 7) !== first.slice(0, 7)}>Set date</button>
  </div>
  {#if timed}
    <div class="zone" id={zoneId}>{timezone}{#if equivalent}<br />On this device {equivalent}{/if}</div>
  {/if}
</form>

<style>
  form { padding: 10px 14px 14px; font-size: 13px; }
  .time { display: flex; align-items: center; justify-content: space-between; gap: 5px;
    margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--planner-border); }
  .zone { color: var(--planner-text-secondary); font-size: 12px; margin-top: 6px; }
  .time input { min-width: 0; max-width: 140px; padding-inline: 6px; }
  .time .k-primary { margin-left: auto; }
  form button:where([type='button']) { display: flex; align-items: center; justify-content: center; gap: 5px; padding: 0 5px;
    min-height: 32px; min-width: 0; border: 0; background: transparent; font-weight: 500; }
  form .back { color: var(--planner-accent); }
  @media (max-width: 50rem) { form button[type='button'] { min-height: 39px; } }
</style>
