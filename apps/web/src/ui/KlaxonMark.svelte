<script lang="ts">
  /** Three day columns on the planner's dark tile: the same mark as the app and launcher icons. Decorative; the visible "Klaxon" text names it. */
  let { size = 31 }: { size?: number } = $props();
</script>

<svg class="k-mark" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
  <rect width="64" height="64" rx="15" fill="#141519" />
  <!-- A faint edge, so the tile still reads on the planner's dark surfaces. -->
  <rect x="0.75" y="0.75" width="62.5" height="62.5" rx="14.25" fill="none" stroke="#fff" stroke-opacity="0.08" stroke-width="1.5" />
  <rect x="15" y="16" width="10" height="32" rx="3" fill="#72cfd2" />
  <rect x="27" y="16" width="10" height="20" rx="3" fill="#72cfd2" opacity="0.7" />
  <rect x="39" y="16" width="10" height="26" rx="3" fill="#72cfd2" opacity="0.45" />
</svg>

<style>
  .k-mark { display: block; flex: none; }
  @media (forced-colors: active) { .k-mark { forced-color-adjust: none; } }
</style>
