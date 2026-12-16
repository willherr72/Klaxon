<script module lang="ts">
  import { plannerUpdates } from '../native-development';

  const changes = import.meta.env.KLAXON_CHANGES as { title?: string; text: string }[];
  export const hasReleaseNotes = Boolean(plannerUpdates && changes.length);
  const key = 'klaxon.planner.lastVersion:' + import.meta.env.KLAXON_NATIVE_STORAGE_SCOPE;

  // Older builds had no marker. An existing native session distinguishes an upgrade
  // from the first signed-out launch on a new device. Never move the marker backwards.
  export function recordVersion(version: string, signedOut = false) {
    if (!hasReleaseNotes) return false;
    try {
      const previous = localStorage.getItem(key);
      if (previous !== null) {
        if (signedOut || previous === version) return false;
        const before = previous.split('.').map(Number);
        const after = version.split('.').map(Number);
        const index = after.findIndex((part, i) => part !== before[i]);
        if (index < 0 || !(after[index] > before[index])) return false;
      }
      localStorage.setItem(key, version);
      return !signedOut;
    } catch {
      // Keep the manual entry in Settings even if the device can't remember dismissal.
      return false;
    }
  }
</script>

<script lang="ts">
  import { onMount } from 'svelte';
  import { backLayer } from '../ui/back-layer.svelte';
  import KlaxonMark from '../ui/KlaxonMark.svelte';

  let { version, onClose }: { version: string; onClose: () => void } = $props();
  let dialog: HTMLDialogElement;
  const id = $props.id();

  onMount(() => {
    dialog.showModal();
    return () => dialog.close();
  });
  backLayer(() => true, () => dialog.close());
</script>

<dialog bind:this={dialog} aria-labelledby={id} onclose={onClose}>
  <header>
    <KlaxonMark size={40} />
    <div>
      <p>Klaxon Planner · {version}</p>
      <h2 {id}>What’s new</h2>
    </div>
  </header>
  <ul>
    {#each changes as change (change)}
      <li>
        {#if change.title}<strong>{change.title}</strong>{/if}
        {change.text}
      </li>
    {/each}
  </ul>
  <footer><button type="button" onclick={() => dialog.close()}>Got it</button></footer>
</dialog>

<style>
  dialog {
    box-sizing: border-box; margin: auto; padding: 0; width: min(460px, calc(100% - 32px));
    max-height: calc(100dvh - 64px); border: 1px solid var(--planner-border); border-radius: 16px;
    background: var(--planner-surface-raised); color: var(--planner-text); box-shadow: var(--planner-shadow);
    font: inherit; overflow: hidden;
  }
  dialog[open] { display: flex; flex-direction: column; }
  dialog::backdrop { background: var(--planner-scrim); }
  header, footer { display: flex; align-items: center; flex: none; padding: 18px 22px; gap: 12px; }
  header { border-bottom: 1px solid var(--planner-border); }
  header p { margin: 0; color: var(--planner-accent); font-size: 12px; font-weight: 600; }
  h2 { margin: 2px 0 0; font-size: 21px; line-height: 1.2; letter-spacing: -0.025em; }
  ul { margin: 0; padding: 18px 22px; overflow: auto; overscroll-behavior: contain; list-style: none; }
  li { position: relative; padding-left: 17px; color: var(--planner-text-secondary); line-height: 1.5; overflow-wrap: anywhere; }
  li + li { margin-top: 16px; }
  li::before { content: ''; position: absolute; top: 0.52em; left: 0; width: 6px; height: 6px;
    background: var(--planner-accent); border-radius: 50%; }
  strong { display: block; margin-bottom: 2px; color: var(--planner-text); font-weight: 600; }
  footer { border-top: 1px solid var(--planner-border); justify-content: flex-end; padding-block: 14px; }
  footer button { padding: 0 24px; min-height: 36px; border: 0; border-radius: 8px; font-weight: 600;
    color: var(--planner-on-accent); background: var(--planner-accent); }
  footer button:hover { background: var(--planner-accent-strong); }
  @media (max-width: 50rem) {
    dialog { margin: auto 0 0; width: 100%; max-width: 100%; max-height: 86dvh; border-radius: 18px 18px 0 0; }
    footer { padding-bottom: calc(14px + env(safe-area-inset-bottom, 0px)); }
    footer button { width: 100%; min-height: 44px; }
  }
</style>
