<script lang="ts">
  import Icon from '../ui/Icon.svelte';
  import MonthGrid from '../ui/MonthGrid.svelte';

  // WebKitGTK keeps its native calendar open after selection and fires change even on month navigation.
  let { label, text, value, today, required = false, onSelect }: {
    label: 'Planned date' | 'Due date'; text: string; value: string; today: string; required?: boolean;
    onSelect: (date: string) => void;
  } = $props();

  const id = $props.id();
  let trigger: HTMLButtonElement;
  let calendar: HTMLDialogElement;
  let first = $state('');

  function toggle() {
    if (!calendar.matches(':popover-open')) {
      first = '';
      return;
    }
    const box = trigger.getBoundingClientRect();
    calendar.style.setProperty('--left', box.left + 'px');
    calendar.style.setProperty('--top', box.bottom + 'px');
    calendar.querySelector<HTMLButtonElement>(value ? '[aria-pressed="true"]' : '[aria-current="date"]')?.focus();
  }

  function select(date: string) {
    calendar.hidePopover();
    trigger.focus({ preventScroll: true });
    onSelect(date);
  }
</script>

<span class="task-detail-chip" data-set={value ? '' : undefined}>
  <Icon name={label === 'Planned date' ? 'calendar' : 'alert'} /><span id={id + "-value"} aria-hidden="true">{text}</span>
  <button type="button" bind:this={trigger} aria-label={label} aria-describedby={id + "-value"} aria-haspopup="dialog"
    popovertarget={id} onclick={() => first = (value || today || new Date().toISOString()).slice(0, 7) + '-01'}></button>
</span>
<dialog popover="auto" {id} aria-label={label} bind:this={calendar} ontoggle={toggle}>
  {#if first}
    <MonthGrid bind:first selected={value} {today} onSelect={select} />
    <div class="actions">
      {#if today}<button type="button" onclick={() => select(today)}>Today</button>{/if}
      {#if value && !required}<button type="button" onclick={() => select('')}>Clear date</button>{/if}
      <button type="button" popovertarget={id} popovertargetaction="hide">Cancel</button>
    </div>
  {/if}
</dialog>

<style>
  dialog[popover] {
    position: fixed; margin: 0; inset: auto; padding: 12px;
    inline-size: min(314px, 100vw - 16px); max-block-size: calc(100dvh - 16px); overflow: auto;
    left: clamp(8px, var(--left), 100vw - 322px);
    top: clamp(8px, var(--top), 100dvh - 380px);
  }
  dialog[popover]::backdrop { background: transparent; }
  .actions { display: flex; gap: 4px; margin-top: 8px; border-top: 1px solid var(--td-border); padding-top: 8px; }
  .actions button { padding: 4px 8px; min-block-size: 34px; }
  .actions button:last-child { margin-left: auto; }
</style>
