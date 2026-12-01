<script lang="ts">
  /** The Klaxon lamp: the same mark as the app and launcher icons. Decorative; the visible "Klaxon" text names it. */
  let { size = 31 }: { size?: number } = $props();
</script>

<svg class="k-mark" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
  <rect width="64" height="64" rx="15" fill="#0c0c0c" />
  <circle cx="32" cy="32" r="27" fill="#47300c" />
  <circle cx="32" cy="32" r="20.5" fill="#9a6200" />
  <circle cx="32" cy="32" r="14.5" fill="#ff9d00" />
  <circle cx="27.5" cy="27.5" r="5.25" fill="#ffd88a" />
</svg>

<style>
  .k-mark { display: block; flex: none; }
  @media (forced-colors: active) { .k-mark { forced-color-adjust: none; } }
</style>
