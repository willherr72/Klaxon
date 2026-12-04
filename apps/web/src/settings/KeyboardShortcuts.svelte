<script lang="ts">
  import { nativeOwner } from '../native-development';

  // Every shortcut the planner handles, so there is one place to find them. Keep this list in step with the handlers:
  // CommandPalette (Ctrl+K), TaskDetailPanel and Captures (Ctrl+Enter), task-undo (Ctrl+Z), PlannerShell (Escape) and,
  // in the Windows app, windows_capture_shortcut.rs (Ctrl+Alt+T).
  type Shortcut = { keys: string[]; does: string; where?: string };
  const shortcuts: Shortcut[] = [
    { keys: ['Ctrl', 'K'], does: 'Search and commands', where: 'Find a task or a note, go to a page, or start a new task or a quick capture.' },
    { keys: ['Ctrl', 'Enter'], does: 'Complete the open task', where: 'While a task is open and you are not typing in one of its fields.' },
    { keys: ['Ctrl', 'Enter'], does: 'Save a capture', where: 'While typing in the Capture box.' },
    { keys: ['Ctrl', 'Z'], does: 'Undo completing a task', where: 'While the “Completed” message with Undo is showing on Tasks, the Board or a project, and you are not typing.' },
    { keys: ['Enter'], does: 'Save a task’s title', where: 'While typing the title of an open task.' },
    { keys: ['Esc'], does: 'Close the open task, dialog or menu' },
    ...(nativeOwner?.platform === 'windows' ? [{ keys: ['Ctrl', 'Alt', 'T'], does: 'Quick capture from any app',
      where: 'Off until you turn it on: right-click the Klaxon icon in the system tray and choose “Enable Ctrl+Alt+T for quick capture”. It turns off again when Klaxon quits.' }] : []),
  ];
</script>

<section class="k-settings-section" aria-labelledby="shortcuts-heading">
  <div class="k-settings-row">
    <div class="k-settings-row-text">
      <h2 class="k-settings-title" id="shortcuts-heading">Keyboard shortcuts</h2>
      <p class="k-settings-desc">On a Mac, use ⌘ in place of Ctrl.</p>
    </div>
  </div>
  <div class="k-settings-body">
    <dl class="shortcuts">
      {#each shortcuts as shortcut (shortcut.keys.join('+') + shortcut.does)}
        <div>
          <dt>{#each shortcut.keys as key, index (key)}{#if index}<span aria-hidden="true">+</span><span class="shortcut-plus">plus</span>{/if}<kbd>{key}</kbd>{/each}</dt>
          <dd><b>{shortcut.does}</b>{#if shortcut.where}<span>{shortcut.where}</span>{/if}</dd>
        </div>
      {/each}
    </dl>
  </div>
</section>

<style>
  .shortcuts { display: grid; gap: 0; margin: 0; }
  .shortcuts > div { display: grid; grid-template-columns: 9.5rem minmax(0, 1fr); gap: 12px; align-items: baseline; padding-block: 8px;
    border-block-start: 1px solid var(--planner-border); }
  .shortcuts > div:first-child { border-block-start: 0; padding-block-start: 0; }
  .shortcuts > div:last-child { padding-block-end: 0; }
  dt { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin: 0; color: var(--planner-text-muted); font-size: 12px; }
  dd { display: grid; gap: 1px; margin: 0; }
  dd b { color: var(--planner-text); font-size: 13px; font-weight: 550; }
  dd span { color: var(--planner-text-muted); font-size: 12px; line-height: 1.45; }
  kbd { box-sizing: border-box; min-inline-size: 22px; padding: 2px 6px; border: 1px solid var(--planner-border); border-radius: 5px;
    background: var(--planner-surface-sunken); color: var(--planner-text); font: inherit; font-size: 11.5px; text-align: center; }
  .shortcut-plus { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  @media (max-width: 30rem) { .shortcuts > div { grid-template-columns: minmax(0, 1fr); gap: 4px; } }
</style>
