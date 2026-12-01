<script lang="ts">
  import { setTheme, theme, type Theme } from '../ui/theme.svelte';

  const options: { value: Theme; label: string }[] = [
    { value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }, { value: 'system', label: 'Match system' },
  ];

  function change(event: Event & { currentTarget: HTMLSelectElement }) {
    const value = event.currentTarget.value;
    setTheme(value === 'light' || value === 'system' ? value : 'dark');
  }
</script>

<section class="k-settings-section" aria-labelledby="appearance-heading">
  <div class="k-settings-row">
    <div class="k-settings-row-text">
      <h2 class="k-settings-title" id="appearance-heading">Appearance</h2>
      <p class="k-settings-desc" id="appearance-desc">Theme for this device. The sun/moon button in the top bar switches between light and dark.</p>
    </div>
    <div class="k-settings-row-control">
      <label class="appearance-theme">
        <span>Theme</span>
        <select value={theme.value} onchange={change} aria-describedby="appearance-desc">
          {#each options as option (option.value)}<option value={option.value}>{option.label}</option>{/each}
        </select>
      </label>
    </div>
  </div>
</section>

<style>
  .appearance-theme { display: inline-flex; align-items: center; gap: 8px; color: var(--planner-text-muted); font-size: 12.5px; }
  select { min-inline-size: 9rem; }
</style>
