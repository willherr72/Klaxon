<script lang="ts">
  import type { DayNoteProps } from './contract';
  import DayNoteForm from './DayNoteForm.svelte';

  let props: DayNoteProps = $props();
</script>

{#key [props.client, props.workspaceId, props.localDate]}
  <DayNoteForm {...props} />
{/key}
