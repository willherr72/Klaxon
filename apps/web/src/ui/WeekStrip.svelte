<script lang="ts">
  /** Seven day buttons, Monday first, for the week that holds the chosen day. Used by the phone Calendar and Notes. */
  let { selected, today, marked, label = 'Week', markedLabel = 'has entries', onSelect }: {
    /** The chosen day, as YYYY-MM-DD. */
    selected: string;
    today?: string;
    /** Days that get a dot. */
    marked?: ReadonlySet<string>;
    label?: string;
    /** What a dot means, for screen readers ("has a note"). */
    markedLabel?: string;
    onSelect: (date: string) => void;
  } = $props();

  const weekday = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short' });
  const full = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' });
  const days = $derived(weekOf(selected));
</script>

<script module lang="ts">
  function shift(date: string, count: number) {
    return new Date(Date.parse(date + 'T12:00:00Z') + count * 86_400_000).toISOString().slice(0, 10);
  }

  /** The Monday-to-Sunday week that holds a day. */
  export function weekOf(date: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
    const monday = shift(date, -((new Date(date + 'T12:00:00Z').getUTCDay() + 6) % 7));
    return Array.from({ length: 7 }, (_, index) => shift(monday, index));
  }
</script>

<div class="kp-week" role="group" aria-label={label}>
  {#each days as date (date)}
    {@const at = new Date(date + 'T12:00:00Z')}
    <button class="kp-day" aria-pressed={date === selected} data-today={date === today || undefined} data-marked={marked?.has(date) || undefined}
      aria-label={`${full.format(at)}${date === today ? ', today' : ''}${marked?.has(date) ? ', ' + markedLabel : ''}`}
      onclick={() => onSelect(date)}>
      <span class="kp-day-name" aria-hidden="true">{weekday.format(at)}</span>
      <span class="kp-day-number" aria-hidden="true">{at.getUTCDate()}</span>
    </button>
  {/each}
</div>
