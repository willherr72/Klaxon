<script module lang="ts">
  export type Decision = 'approve' | 'reject';
  export type Selection = { publicId: string; expectedRevision: number; decision: Decision };
</script>

<script lang="ts">
  import { tick } from 'svelte';
  import type { Proposal } from './suggestions.svelte';

  let { row, selection = $bindable(), disabled, stale, sending, compact = false, onConfirm, onExpired }: {
    row: Proposal; selection: Selection | undefined; disabled: boolean; stale: boolean;
    sending?: Decision; compact?: boolean; onConfirm: (decision: Decision) => void; onExpired: () => void;
  } = $props();

  const primary = $derived(compact ? 'ks-btn ks-btn-primary' : 'kp-sm kp-sm-primary');
  const secondary = $derived(compact ? 'ks-btn' : 'kp-sm');
  const selected = $derived(selection?.publicId === row.publicId && selection.expectedRevision === row.revision
    ? selection.decision : undefined);

  let actions: HTMLDivElement;
  async function cancel() {
    const index = selected === 'reject' ? 1 : 0;
    selection = undefined;
    await tick();
    actions?.querySelectorAll('button')[index]?.focus({ preventScroll: true });
  }

  async function choose(decision: Decision) {
    if (disabled || (decision === 'approve' && stale)) return;
    if (row.expiresAt <= Date.now()) { onExpired(); return; }
    if (selected === decision) {
      selection = undefined;
      onConfirm(decision);
    } else {
      selection = { decision, publicId: row.publicId, expectedRevision: row.revision };
      await tick();
      actions?.querySelector('button')?.focus({ preventScroll: true });
    }
  }
</script>

<div class="actions" class:compact bind:this={actions}>
  {#if selected}
    <button type="button" class={primary} disabled={disabled || (selected === 'approve' && stale)}
      onclick={() => selected && choose(selected)}>{selected === 'approve' ? 'Confirm approval' : 'Confirm rejection'}</button>
    <button type="button" class={secondary} disabled={disabled} onclick={cancel}>Cancel</button>
  {:else}
    <button type="button" class={primary} disabled={disabled || stale}
      onclick={() => choose('approve')}>{sending === 'approve' ? 'Approving…' : 'Approve'}</button>
    <button type="button" class={secondary} {disabled}
      onclick={() => choose('reject')}>{sending === 'reject' ? 'Rejecting…' : 'Reject'}</button>
  {/if}
</div>

<style>
  .actions { display: flex; flex-wrap: wrap; gap: 12px 8px; }
  .compact { gap: 8px; }
  @media (min-width: 50.01rem) { .actions { gap: 8px; } }
</style>
