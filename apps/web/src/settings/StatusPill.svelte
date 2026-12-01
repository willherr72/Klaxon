<script lang="ts">
  import Icon from '../ui/Icon.svelte';
  import type { IconName } from '../ui/icons';

  type Tone = 'success' | 'waiting' | 'warning' | 'error' | 'muted';
  let { tone = 'muted', label }: { tone?: Tone; label: string } = $props();
  const icons: Record<Tone, IconName> = {
    success: 'checkcircle', waiting: 'clock', warning: 'alert', error: 'alert', muted: 'circle',
  };
</script>

<!-- Icon and label together: the state never relies on colour alone. The label is the only text. -->
<span class="k-status" data-tone={tone}><Icon name={icons[tone]} />{label}</span>

<style>
  .k-status {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex: none;
    padding: 2px 8px 2px 6px;
    border: 1px solid var(--planner-border, #e0e2e9);
    border-radius: 5px;
    background: var(--planner-surface, #ffffff);
    color: var(--planner-text-secondary, #515567);
    font-size: 11px;
    font-weight: 600;
    line-height: 1.6;
    white-space: nowrap;
  }
  .k-status :global(.k-icon) { inline-size: 13px; block-size: 13px; stroke-width: 2; }
  .k-status[data-tone='success'] :global(.k-icon) { color: var(--planner-success, #207d58); }
  .k-status[data-tone='waiting'] :global(.k-icon) { color: var(--planner-waiting, #8f5f14); }
  .k-status[data-tone='warning'] :global(.k-icon) { color: var(--planner-warning, #8f5f14); }
  .k-status[data-tone='error'] :global(.k-icon) { color: var(--planner-error, #b84a4c); }
  .k-status[data-tone='muted'] :global(.k-icon) { color: var(--planner-text-muted, #666979); }
</style>
