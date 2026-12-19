<script lang="ts">
  /**
   * Desktop Planner has no native title bar. The planner's top bar is the place to drag the window by, and where
   * there is no top bar (signing in, or a window narrow enough for the phone layout) a thin strip does that job.
   * Minimize, maximize and close sit at the top right of every screen.
   */
  import { onMount } from 'svelte';
  import { nativeInvoke, nativeOwner } from '../native-development';
  import './window-frame.css';

  type Action = 'state' | 'minimize' | 'maximize' | 'close' | 'drag';
  let maximized = $state(false);

  /** Every action answers with whether the window is now maximized. */
  async function act(action: Action) {
    try {
      maximized = await nativeInvoke<boolean>(`${nativeOwner?.platform}_window`, { action });
    } catch {
      // The window still answers the keyboard and the taskbar.
    }
  }

  // WebKitGTK doesn't handle app-region. Use the same hit areas as WebView2.
  function press(event: MouseEvent) {
    cancelDrag();
    if (event.defaultPrevented || event.button !== 0 || !(event.target instanceof Element)
      || !event.target.closest('.planner-header, .window-strip')
      || getComputedStyle(event.target).getPropertyValue('--window-region').trim() !== 'drag') return;
    event.preventDefault();
    if (event.detail === 2) return void act('maximize');
    // Starting a GTK move on the first press grabs the pointer and breaks double-clicks.
    document.addEventListener('mousemove', startDrag);
    document.addEventListener('mouseup', cancelDrag);
    window.addEventListener('blur', cancelDrag);
  }

  function startDrag(event: MouseEvent) {
    cancelDrag();
    if (event.buttons === 1) void act('drag');
  }

  function cancelDrag() {
    document.removeEventListener('mousemove', startDrag);
    document.removeEventListener('mouseup', cancelDrag);
    window.removeEventListener('blur', cancelDrag);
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
    if (nativeOwner?.platform === 'linux') document.addEventListener('mousedown', press);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', resized);
      document.removeEventListener('mousedown', press);
      cancelDrag();
      root.classList.remove('k-frameless');
    };
  });
</script>

<div class="window-strip" aria-hidden="true"></div>
<!-- The desktop's window shortcuts remain available from the keyboard. -->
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
