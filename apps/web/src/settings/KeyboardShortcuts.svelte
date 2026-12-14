<script lang="ts">
  import { nativeOwner } from '../native-development';

  // Every shortcut the planner handles, so there is one place to find them. Keep this list in step with the handlers:
  // CommandPalette (Ctrl+K), TaskDetailPanel and Captures (Ctrl+Enter), task-undo (Ctrl+Z), PlannerShell (Escape) and,
  // in the Windows app, windows_capture_shortcut.rs (Ctrl+Alt+T).
  type Shortcut = { keys: string[]; does: string; where?: string; note?: string };
  const shortcuts: Shortcut[] = [
    { keys: ['Ctrl', 'K'], does: 'Search and commands', where: 'Find a task or a note, go to a page, or start a new task or a quick capture.' },
    { keys: ['Ctrl', 'Enter'], does: 'Complete the open task, or save a capture',
      where: 'While a task is open and you are not typing in one of its fields, or while typing in the Capture box.' },
    { keys: ['Ctrl', 'Z'], does: 'Undo completing a task', where: 'While the “Completed” message with Undo is showing on Tasks, the Board or a project, and you are not typing.' },
    { keys: ['Enter'], does: 'Save a task’s title', where: 'While typing the title of an open task.' },
    { keys: ['Esc'], does: 'Close the open task, dialog or menu' },
    ...(nativeOwner?.platform === 'windows' ? [{ keys: ['Ctrl', 'Alt', 'T'], does: 'Quick capture from any app',
      note: 'Off until you turn it on: right-click the Klaxon icon in the system tray and choose “Enable Ctrl+Alt+T for quick capture”. It turns off again when Klaxon quits.' }] : []),
  ];
</script>

<section class="ks-stack" aria-labelledby="shortcuts-heading">
<h2 class="ks-group" id="shortcuts-heading">Keyboard shortcuts</h2>
<dl class="ks-list shortcuts" aria-labelledby="shortcuts-heading">
  {#each shortcuts as shortcut (shortcut.keys.join('+') + shortcut.does)}
    <div class="ks-row ks-row-slim" title={shortcut.where}>
      <dt>{#each shortcut.keys as key, index (key)}{#if index}<span class="shortcut-plus">plus</span>{/if}<kbd class="ks-kbd">{key}</kbd>{/each}</dt>
      <dd class="ks-txt">{shortcut.does}{#if shortcut.note}<span class="ks-sub">{shortcut.note}</span>{/if}</dd>
    </div>
  {/each}
</dl>
<p class="ks-note">On a Mac, use ⌘ in place of Ctrl.</p>
</section>

<style>
  dt { display: flex; flex: 0 0 150px; flex-wrap: wrap; gap: 4px; margin: 0; }
  dd { margin: 0; }
  .shortcut-plus { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  @media (max-width: 30rem) { dt { flex-basis: 96px; } }
</style>
