<script lang="ts">
  import Icon from '../ui/Icon.svelte';
  let { title, disabled = false }: { title: string; disabled?: boolean } = $props();
</script>

<button type="button" data-quick-trigger aria-label={'Quick edit for ' + title} aria-haspopup="dialog" title="Quick edit (Shift+F10)"
  {disabled}><Icon name="more" size={18} /></button>

<style>
  button[data-quick-trigger] {
    position: relative; z-index: 1; flex: none; align-self: center; display: grid; place-items: center; width: 26px; min-height: 24px;
    padding: 0; border: none; background: transparent; color: var(--planner-text-muted);
  }
  button[data-quick-trigger]:hover, :global([data-quick-open]) button[data-quick-trigger] {
    color: var(--planner-accent); background: var(--planner-surface-active);
  }
  @media (max-width: 50rem) {
    button[data-quick-trigger] { width: 40px; min-height: 44px; margin-block: -10px; margin-inline-end: -6px; }
  }
</style>
