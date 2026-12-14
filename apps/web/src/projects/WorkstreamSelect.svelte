<script lang="ts">
  let { choices, value, disabled = false, onChange }: {
    choices: string[]; value: string; disabled?: boolean; onChange: (name: string) => void;
  } = $props();
</script>

<select aria-label="Workstream" {value} {disabled} onchange={event => {
  const name = event.currentTarget.value;
  // Quick edit waits for the live read. Details immediately renders its new draft.
  event.currentTarget.value = value;
  if (name !== value) onChange(name);
}}>
  <option value="">Unassigned</option>
  {#if value && !choices.includes(value)}<option value={value} disabled>{value}</option>{/if}
  {#each choices as name (name)}<option value={name}>{name}</option>{/each}
</select>

<style>
  select { min-width: 0; max-width: 100%; text-overflow: ellipsis; }
</style>
