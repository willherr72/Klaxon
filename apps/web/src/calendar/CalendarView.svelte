<script lang="ts">
  import CalendarDesk from './CalendarDesk.svelte';
  import type { CalendarProps } from './calendar-contract';
  import '../ui/phone-pages.css';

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
    <p class="kp-error" role="alert">Calendar is no longer available.</p>
  {:else}
    <CalendarDesk {...props} onWorkspaceUnavailable={denyWorkspace} />
  {/if}
{/key}
