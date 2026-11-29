<script lang="ts">
  import ReminderPanel from './ReminderPanel.svelte';
  import type { ReminderProps } from './reminder-contract';
  import './reminders.css';

  let props: ReminderProps = $props();
  const scope = $derived([props.client, props.userId, props.workspaceId, props.workspacePublicId]);
  let denied = $state.raw<typeof scope>();

  function deny(callback: (() => void) | undefined) {
    if (denied === scope) return;
    denied = scope;
    callback?.();
  }
</script>

{#key scope}
  {#if denied === scope}
    <p role="alert">Reminders are no longer available.</p>
  {:else}
    <ReminderPanel {...props} onUnauthenticated={() => deny(props.onUnauthenticated)}
      onWorkspaceUnavailable={() => deny(props.onWorkspaceUnavailable)} />
  {/if}
{/key}
