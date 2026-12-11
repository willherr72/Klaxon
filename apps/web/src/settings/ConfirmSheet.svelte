<script lang="ts">
  import type { Snippet } from 'svelte';
  import { backLayer } from '../ui/back-layer.svelte';
  import { sheetDrag } from '../ui/gestures';
  import Icon from '../ui/Icon.svelte';
  import './ks.css';

  /**
   * One question before something that cannot be taken back. A phone shows it as a bottom sheet with a grab bar that
   * closes when dragged down; a computer shows a small dialog. Escape, the back button and a tap outside all cancel.
   */
  let { open, title, confirm, cancel = 'Cancel', tone = 'danger', busy = false, children, onConfirm, onCancel }: {
    open: boolean; title: string; confirm: string; cancel?: string; tone?: 'danger' | 'accent'; busy?: boolean;
    children: Snippet; onConfirm: () => void; onCancel: () => void;
  } = $props();
  const uid = $props.id();
  let dialog = $state<HTMLDialogElement>();

  $effect(() => {
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  });
  backLayer(() => open, () => onCancel());

  /** Closed by Escape or the gesture rather than by a button: tell the owner, once. */
  function closed() { if (open) onCancel(); }
  function backdrop(event: MouseEvent) { if (event.target === dialog) onCancel(); }
</script>

<dialog class="kp-sheet ks-confirm" bind:this={dialog} aria-labelledby={uid + '-title'} onclose={closed} onclick={backdrop}
  use:sheetDrag={{ enabled: open, onClose: () => onCancel(), handle: '.kp-sheet-grab, .kp-sheet-head' }}>
  <span class="kp-sheet-grab" aria-hidden="true"></span>
  <div class="kp-sheet-head">
    <h2 id={uid + '-title'}>{title}</h2>
    <button class="kp-iconbtn" aria-label="Close" onclick={onCancel}><Icon name="close" /></button>
  </div>
  <div class="kp-sheet-body">
    {@render children()}
    <div class="ks-confirm-actions">
      <button class="ks-confirm-go" data-tone={tone} disabled={busy} onclick={onConfirm}>{confirm}</button>
      <button onclick={onCancel}>{cancel}</button>
    </div>
  </div>
</dialog>
