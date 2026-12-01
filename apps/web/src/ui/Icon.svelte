<script lang="ts">
  import { iconPaths, type IconName } from './icons';

  let { name, size, class: className = '' }: { name: IconName; size?: number; class?: string } = $props();
</script>

<!-- Decorative: the surrounding control or text names the action. -->
<svg class={['k-icon', className]} data-icon={name} viewBox="0 0 24 24" aria-hidden="true" focusable="false"
  style:inline-size={size ? `${size}px` : undefined} style:block-size={size ? `${size}px` : undefined}><path d={iconPaths[name]} /></svg>

<style>
  .k-icon {
    inline-size: 18px;
    block-size: 18px;
    flex: none;
    vertical-align: middle;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.7;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .k-icon[data-icon='more'] { stroke-width: 3; }
</style>
