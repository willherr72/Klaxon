<script lang="ts">
  import CalendarPanel from './CalendarPanel.svelte';
  import type { CalendarProps } from './calendar-contract';
  import './calendar.css';

  let props: CalendarProps = $props();
  const scope = $derived([props.client, props.workspaceId]);
  let denied = $state.raw<typeof scope>();

  function denyWorkspace() {
    if (denied === scope) return;
    denied = scope;
    props.onWorkspaceUnavailable?.();
  }
</script>

{#key scope}
  {#if denied === scope}
    <p role="alert">Calendar is no longer available.</p>
  {:else}
    <CalendarPanel {...props} onWorkspaceUnavailable={denyWorkspace} />
  {/if}
{/key}
