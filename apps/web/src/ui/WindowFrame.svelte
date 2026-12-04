<script lang="ts">
  /**
   * The Windows app has no title bar of its own. The planner's top bar is the place to drag the window by, and where
   * there is no top bar (signing in, or a window narrow enough for the phone layout) a thin strip does that job.
   * Minimize, maximize and close sit at the top right of every screen.
   */
  import { onMount } from 'svelte';
  import { nativeInvoke } from '../native-development';
  import './window-frame.css';

  type Action = 'state' | 'minimize' | 'maximize' | 'close';
  let maximized = $state(false);

  /** Every action answers with whether the window is now maximized. */
  async function act(action: Action) {
    try {
      maximized = await nativeInvoke<boolean>('windows_window', { action });
    } catch {
      // The window still answers the keyboard and the taskbar.
    }
  }

  onMount(() => {
    const root = document.documentElement;
    root.classList.add('k-frameless');
    let frame = 0;
    // Snapping, the keyboard and a double click on the bar change the size without these buttons. The window opens
    // at its normal size, so nothing is asked until it changes.
    const resized = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => void act('state'));
    };
    window.addEventListener('resize', resized);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', resized);
      root.classList.remove('k-frameless');
    };
  });
</script>

<div class="window-strip" aria-hidden="true"></div>
<!-- As on any Windows title bar, these are for the pointer; the keyboard has Alt+F4 and the Windows key. -->
<div class="window-controls" role="group" aria-label="Window">
  <button tabindex="-1" aria-label="Minimize" onclick={() => act('minimize')}>
    <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M0 5.5h10" /></svg>
  </button>
  <button tabindex="-1" aria-label={maximized ? 'Restore' : 'Maximize'} onclick={() => act('maximize')}>
    {#if maximized}
      <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2.5 2.5v-2h7v7h-2M0.5 2.5h7v7h-7z" /></svg>
    {:else}
      <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M0.5 0.5h9v9h-9z" /></svg>
    {/if}
  </button>
  <button tabindex="-1" class="window-close" aria-label="Close" onclick={() => act('close')}>
    <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M0.5 0.5l9 9M9.5 0.5l-9 9" /></svg>
  </button>
</div>
