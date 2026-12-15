<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { tick } from 'svelte';
  import { errorCode } from '../contracts';
  import { dayNoteHref } from '../planner-route';
  import { routeLabels, type PlannerDestination, type PlannerRoute } from '../planner-shell/routes';
  import Icon from '../ui/Icon.svelte';
  import type { IconName } from '../ui/icons';

  type Matches = {tasks:{publicId:string;title:string;status:string}[];notes:{publicId:string;localDate:string;excerpt:string}[];partial:boolean};
  const search = makeFunctionReference<'query',{workspaceId:string;text:string},Matches>('organization:search');
  const routeIcons: Record<PlannerRoute, IconName> = {
    board: 'board', today: 'home', inbox: 'inbox', upcoming: 'upcoming', calendar: 'calendar', projects: 'layers', waiting: 'hourglass', pullRequests: 'github',
    capture: 'pluscircle', dayNotes: 'note', reminders: 'reminder', activity: 'activity', dot: 'spark', settings: 'settings',
  };
  let {client,workspaceId,destinations,disabled,onNavigate,onOpenTask,onCreate,onUnauthenticated}: {
    client:ConvexClient;workspaceId:string;destinations:readonly PlannerDestination[];disabled:boolean;
    onNavigate:(href:string)=>void;onOpenTask:(publicId:string)=>void;onCreate:(kind:'task'|'capture')=>void;onUnauthenticated:()=>void;
  } = $props();
  let modal: HTMLDialogElement;
  let input: HTMLInputElement;
  let open = $state(false);
  let text = $state('');
  let result = $state.raw<Matches>();
  let error = $state('');
  const term = $derived(text.trim());
  // The legacy #/today route is the Tasks overview. “Today” in navigation always opens the Day Board.
  const routes = $derived(destinations.flatMap(destination => {
    const labels = destination.id === 'board' ? ['Board', 'Today']
      : destination.id === 'today' ? ['Tasks'] : [routeLabels[destination.id]];
    return labels.filter(label => label.toLowerCase().includes(term.toLowerCase())).map(label => ({ ...destination, label }));
  }));
  $effect(() => {
    result = undefined;
    error = '';
    if (!open || !term) return;
    const args = {workspaceId,text:term};
    const currentClient = client;
    let stop: (()=>void) | undefined;
    const timer = window.setTimeout(() => {
      stop = currentClient.onUpdate(search,args,value => { result = value; error = ''; }, reason => {
        if (errorCode(reason) === 'UNAUTHENTICATED') onUnauthenticated();
        else error = 'Could not search this workspace.';
      });
    },160);
    return () => { window.clearTimeout(timer); stop?.(); };
  });
  async function show() {
    if (disabled || modal.open) return;
    text = '';
    open = true;
    modal.showModal();
    await tick();
    input.focus();
  }
  function shortcut(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey
      || event.key.toLowerCase() !== 'k' || disabled || modal.open || (event.target instanceof Element &&
        event.target.closest('dialog:modal,input,textarea,select,[contenteditable="true"]'))) return;
    event.preventDefault();
    void show();
  }
  function choose(action: () => void) {
    modal.close();
    action();
  }
  // Arrow keys move between results like a menu; Tab and Shift+Tab keep working as usual.
  function moveFocus(event: KeyboardEvent) {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const onInput = event.target === input;
    if (onInput && (event.key === 'Home' || event.key === 'End')) return;
    const items = [...modal.querySelectorAll<HTMLButtonElement>('button[data-palette-item]:not(:disabled)')];
    if (!items.length) return;
    const index = items.indexOf(event.target as HTMLButtonElement);
    if (!onInput && index < 0) return;
    event.preventDefault();
    let next: HTMLElement | undefined;
    if (event.key === 'Home') next = items[0];
    else if (event.key === 'End') next = items.at(-1);
    else if (event.key === 'ArrowDown') next = onInput ? items[0] : items[index + 1] ?? items[0];
    else next = onInput ? items.at(-1) : index === 0 ? input : items[index - 1];
    next?.focus();
  }
</script>

<svelte:window onkeydown={shortcut}/>
<button {disabled} onclick={show} aria-label="Search and commands" title="Search and commands (Ctrl+K)" aria-haspopup="dialog" aria-keyshortcuts="Control+K Meta+K" class="palette-trigger"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM15.25 15.25 20 20" /></svg><span>Search</span></button>
<dialog bind:this={modal} aria-label="Search and commands" onkeydown={moveFocus} onclose={event => {
  if (!event.currentTarget.open) { open = false; text = ''; }
}}>
  <header>
    <h2>Search and commands</h2>
    <button class="close" onclick={() => modal.close()}>Close</button>
  </header>
  <label class="field">
    <Icon name="search" />
    <span class="sr">Search workspace</span>
    <input bind:this={input} type="search" bind:value={text} maxlength="256" autocomplete="off"
      placeholder="Search tasks and day notes, or go to a page" />
    <kbd aria-hidden="true">Esc</kbd>
  </label>
  <div class="results">
    {#if !term}
      <section aria-label="Create">
        <p class="group" aria-hidden="true">Create</p>
        <button data-palette-item onclick={() => choose(() => onCreate('task'))}><Icon name="plus" />New task</button>
        <button data-palette-item onclick={() => choose(() => onCreate('capture'))}><Icon name="pluscircle" />Quick capture</button>
      </section>
    {/if}
    {#if routes.length}
      <nav aria-label="Go to">
        <p class="group" aria-hidden="true">Go to</p>
        {#each routes as destination (destination.label)}
          <button data-palette-item onclick={() => choose(() => onNavigate(destination.href))}><Icon
            name={routeIcons[destination.id]} />{destination.label}</button>
        {/each}
      </nav>
    {/if}
    {#if term}
      {#if error}<p class="message" role="alert">{error}</p>
      {:else if !result}<p class="message" role="status">Searching…</p>
      {:else}
        {#if result.tasks.length}<h3>Tasks</h3>
          <ul>{#each result.tasks as task (task.publicId)}
            <li><button data-palette-item onclick={() => choose(() => onOpenTask(task.publicId))}><Icon
              name={task.status === 'done' ? 'checkcircle' : 'circle'} />{task.title}</button></li>
          {/each}</ul>{/if}
        {#if result.notes.length}<h3>Day notes</h3>
          <ul>{#each result.notes as note (note.publicId)}
            <li><button data-palette-item onclick={() => choose(() => onNavigate(dayNoteHref(note.localDate)))}><Icon
              name="note" />{note.localDate}</button>
              <p>{note.excerpt}</p></li>
          {/each}</ul>{/if}
        {#if !result.notes.length && !result.tasks.length}<p class="message">No matching tasks or day notes.</p>{/if}
        {#if result.partial}<p class="message">Refine your search to see more matches.</p>{/if}
      {/if}
    {/if}
  </div>
  <footer aria-hidden="true"><span><kbd>↑</kbd><kbd>↓</kbd> to move</span><span><kbd>Enter</kbd> to open</span></footer>
</dialog>

<style>
  dialog {
    box-sizing: border-box;
    inline-size: min(34rem, calc(100vw - 2rem));
    max-block-size: min(80svh, 38rem);
    margin: max(1rem, 10svh) auto auto;
    padding: 0;
    overflow: hidden;
    border: 1px solid var(--planner-border);
    border-radius: 13px;
    background: var(--planner-surface);
    box-shadow: var(--planner-shadow, 0 14px 40px #0000004d);
    color: var(--planner-text);
    font-family: var(--planner-font, system-ui, sans-serif);
    font-size: 0.875rem;
  }
  dialog[open] { display: flex; flex-direction: column; }
  dialog::backdrop { background: var(--planner-scrim, rgb(0 0 0 / 0.55)); }
  header { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 16px 16px 0 20px; }
  h2 { margin: 0; font-size: 1rem; font-weight: 650; letter-spacing: -0.2px; }
  header .close {
    min-block-size: 32px; padding: 4px 10px; border: 1px solid var(--planner-border); border-radius: 6px;
    background: transparent; color: var(--planner-text-secondary); font-size: 12px; font-weight: 550;
  }
  .field {
    display: flex; align-items: center; gap: 10px; margin: 12px 16px 4px; padding: 0 10px 0 12px;
    border: 1px solid var(--planner-control-border); border-radius: 8px; background: var(--planner-surface-sunken);
    color: var(--planner-text-muted);
  }
  .field:focus-within { outline: 2px solid var(--planner-focus); outline-offset: 1px; }
  .field input {
    flex: 1; min-inline-size: 0; min-block-size: 44px; padding: 0; border: 0; background: transparent;
    color: var(--planner-text); font: inherit; font-size: 0.9375rem; outline: none;
  }
  .field input::placeholder { color: var(--planner-text-muted); opacity: 1; }
  .sr { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  kbd {
    padding: 1px 6px; border: 1px solid var(--planner-border); border-radius: 4px; background: var(--planner-surface);
    color: var(--planner-text-muted); font: 600 10.5px/1.6 var(--planner-font, system-ui, sans-serif);
  }
  .results { display: grid; gap: 2px; min-block-size: 0; overflow: auto; padding: 6px 10px 10px; }
  section, nav { display: grid; gap: 2px; }
  h3, .group {
    margin: 10px 8px 4px; color: var(--planner-text-muted); font-size: 10.5px; font-weight: 650;
    letter-spacing: 1px; text-transform: uppercase;
  }
  ul { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
  [data-palette-item] {
    display: flex; align-items: center; gap: 10px; inline-size: 100%; min-block-size: 38px; padding: 7px 10px;
    border: 0; border-radius: 7px; background: transparent; color: var(--planner-text-secondary);
    font: inherit; font-size: 13px; font-weight: 500; text-align: start; overflow-wrap: anywhere; cursor: pointer;
  }
  [data-palette-item] :global(.k-icon) { inline-size: 17px; block-size: 17px; color: var(--planner-text-muted); }
  [data-palette-item]:focus-visible { outline: 2px solid var(--planner-focus); outline-offset: -2px; }
  [data-palette-item]:focus-visible,
  [data-palette-item]:hover { background: var(--planner-surface-active, var(--planner-hover)); color: var(--planner-accent); }
  [data-palette-item]:focus-visible :global(.k-icon),
  [data-palette-item]:hover :global(.k-icon) { color: var(--planner-accent); }
  li p { margin: 0 10px 6px 37px; color: var(--planner-text-muted); font-size: 12px; }
  .message { margin: 10px 8px; color: var(--planner-text-muted); font-size: 13px; }
  .message[role='alert'] { color: var(--planner-error); }
  footer {
    display: flex; gap: 16px; padding: 9px 20px; border-block-start: 1px solid var(--planner-border);
    color: var(--planner-text-muted); font-size: 11.5px;
  }
  footer kbd { margin-inline-end: 3px; }
  .palette-trigger {display:inline-flex;align-items:center;gap:.5rem;border-color:transparent;background:transparent;color:var(--planner-text-muted);font-weight:550}
  .palette-trigger svg {inline-size:1.125rem;block-size:1.125rem;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round}
  @media (hover: hover) {.palette-trigger:not(:disabled):hover {background:var(--planner-hover);color:var(--planner-text)}}
  @media (max-width: 50rem) {
    dialog { margin-block-start: max(0.75rem, 4svh); }
    [data-palette-item], header .close { min-block-size: 44px; }
    footer { display: none; }
  }
</style>
