<script lang="ts">
  import { addDays } from '../overview/queries';
  import Icon from './Icon.svelte';

  let { first = $bindable(), today, selected, onSelect }: {
    first: string; today: string; selected: string; onSelect: (date: string) => void;
  } = $props();

  // Use UTC only for calendar arithmetic.
  const at = (date: string) => new Date(date + 'T12:00:00Z');
  const monthLabel = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const full = new Intl.DateTimeFormat(undefined, { dateStyle: 'long', timeZone: 'UTC' });
  const offset = $derived((at(first).getUTCDay() + 6) % 7);
  const next = $derived(first === '9999-12-01' ? undefined : addDays(first, 31).slice(0, 7) + '-01');
  const days = $derived(Array.from({ length: next ? at(addDays(next, -1)).getUTCDate() : 31 }, (_, i) => addDays(first, i)));
</script>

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
      onclick={() => onSelect(date)}>{index + 1}</button>
  {/each}
</div>

<style>
  .month { display: flex; align-items: center; justify-content: space-between; gap: 5px; margin: 4px 0 8px; }
  .month button, .dates button { display: flex; align-items: center; justify-content: center; padding: 0 5px;
    min-height: 32px; min-width: 0; border: 0; background: transparent; font-weight: 500; }
  .month button { width: 34px; }
  .dates { display: grid; grid-template-columns: repeat(7, 1fr); gap: 3px; }
  .dates span { text-align: center; color: var(--planner-text-muted, #666979); font-size: 11px; padding-bottom: 4px; }
  .dates button[aria-current] { box-shadow: inset 0 0 0 1px var(--planner-accent, #0e6a73); }
  .dates button[aria-pressed='true'] { background: var(--planner-accent, #0e6a73); color: var(--planner-on-accent, white); }
  @media (max-width: 50rem) { .month button, .dates button { min-height: 39px; } }
</style>
