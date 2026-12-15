<script lang="ts">
  import { untrack } from 'svelte';
  import { addDays } from '../overview/queries';
  import type { Deadline } from '../task-detail/detail-contract';
  import { deadlineInstant, deviceEquivalent } from '../task-detail/deadline';
  import Icon from '../ui/Icon.svelte';

  let { initial, initialTime, today, timezone, saved, disabled, onBack, onSet }: {
    initial: string; initialTime: string; today: string; timezone: string; saved?: Deadline; disabled: boolean;
    onBack: () => void; onSet: (date: string, time: string) => void;
  } = $props();

  const zoneId = $props.id();
  // Use UTC only for calendar arithmetic.
  const at = (date: string) => new Date(date + 'T12:00:00Z');
  const monthLabel = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const full = new Intl.DateTimeFormat(undefined, { dateStyle: 'long', timeZone: 'UTC' });
  // Out-of-range instants can be displayed in Task details but do not fit this four-digit calendar.
  let selected = $state(untrack(() => /^\d{4}-/.test(initial) ? initial : today));
  let time = $state(untrack(() => initialTime));
  let timed = $state(Boolean(untrack(() => initialTime)));
  const equivalent = $derived(timed && time ? deviceEquivalent(deadlineInstant(selected + 'T' + time, timezone, saved), timezone) : '');
  let first = $state(untrack(() => selected.slice(0, 7) + '-01'));
  const offset = $derived((at(first).getUTCDay() + 6) % 7);
  const next = $derived(first === '9999-12-01' ? undefined : addDays(first, 31).slice(0, 7) + '-01');
  const days = $derived(Array.from({ length: next ? at(addDays(next, -1)).getUTCDate() : 31 }, (_, i) => addDays(first, i)));
</script>

<form onsubmit={event => { event.preventDefault(); onSet(selected, timed ? time : ''); }}>
  <button type="button" class="back" onclick={onBack}><Icon name="left" size={16} />Due date</button>
  <div class="month">
    <button type="button" aria-label="Previous month" disabled={first === '0000-01-01'}
      onclick={() => first = addDays(first, -1).slice(0, 7) + '-01'}><Icon name="left" /></button>
    <strong aria-live="polite">{monthLabel.format(at(first))}</strong>
    <button type="button" aria-label="Next month" disabled={!next} onclick={() => { if (next) first = next; }}><Icon name="right" /></button>
  </div>
  <div class="dates">
    {#each ['M','T','W','T','F','S','S'] as day, i (i)}<span aria-hidden="true">{day}</span>{/each}
    {#each days as date, index (date)}
      <button type="button" style:grid-column-start={index ? undefined : offset + 1}
        aria-label={full.format(at(date))} aria-current={date === today ? 'date' : undefined} aria-pressed={date === selected}
        onclick={() => selected = date}>{index + 1}</button>
    {/each}
  </div>
  <div class="time">
    {#if timed}
      <input type="time" aria-label="Due time" aria-describedby={zoneId} required bind:value={time} />
      <button type="button" aria-label="Remove time" onclick={() => timed = false}><Icon name="close" size={16} /></button>
    {:else}
      <button type="button" onclick={() => { time ||= '17:00'; timed = true; }}><Icon name="clock" size={15} />Add time</button>
    {/if}
    <button class="k-primary" type="submit" disabled={disabled || !days.includes(selected)}>Set date</button>
  </div>
  {#if timed}
    <div class="zone" id={zoneId}>{timezone}{#if equivalent}<br />On this device {equivalent}{/if}</div>
  {/if}
</form>

<style>
  form { padding: 10px 14px 14px; font-size: 13px; }
  .month, .time { display: flex; align-items: center; justify-content: space-between; gap: 5px; }
  .month { margin: 4px 0 8px; }
  .time { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--planner-border); }
  .zone { color: var(--planner-text-secondary); font-size: 12px; margin-top: 6px; }
  .time input { min-width: 0; max-width: 140px; padding-inline: 6px; }
  .time .k-primary { margin-left: auto; }
  form button:where([type='button']) { display: flex; align-items: center; justify-content: center; gap: 5px; padding: 0 5px;
    min-height: 32px; min-width: 0; border: 0; background: transparent; font-weight: 500; }
  .month button { width: 34px; }
  .dates { display: grid; grid-template-columns: repeat(7, 1fr); gap: 3px; }
  .dates span { text-align: center; color: var(--planner-text-muted); font-size: 11px; padding-bottom: 4px; }
  .dates button[aria-current] { box-shadow: inset 0 0 0 1px var(--planner-accent); }
  .dates button[aria-pressed='true'] { background: var(--planner-accent); color: var(--planner-on-accent); }
  form .back { color: var(--planner-accent); }
  @media (max-width: 50rem) { form button[type='button'] { min-height: 39px; } }
</style>
