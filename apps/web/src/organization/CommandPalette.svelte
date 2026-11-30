<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { tick } from 'svelte';
  import { errorCode } from '../contracts';
  import { dayNoteHref } from '../planner-route';
  import { routeLabels, type PlannerDestination } from '../planner-shell/routes';

  type Matches = {tasks:{publicId:string;title:string;status:string}[];notes:{publicId:string;localDate:string;excerpt:string}[];partial:boolean};
  const search = makeFunctionReference<'query',{workspaceId:string;text:string},Matches>('organization:search');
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
  const routes = $derived(destinations.filter(d => routeLabels[d.id].toLowerCase().includes(term.toLowerCase())));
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
</script>

<svelte:window onkeydown={shortcut}/>
<button {disabled} onclick={show} aria-label="Search and commands" aria-haspopup="dialog" aria-keyshortcuts="Control+K Meta+K" class="palette-trigger"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM15.25 15.25 20 20" /></svg><span>Search</span></button>
<dialog bind:this={modal} aria-label="Search and commands" onclose={() => {
  if (!modal.open) { open = false; text = ''; }
}}>
  <header><h2>Search and commands</h2><button onclick={() => modal.close()}>Close</button></header>
  <label>Search workspace<input bind:this={input} type="search" bind:value={text} maxlength="256" autocomplete="off" /></label>
  {#if !term}
    <section aria-label="Create"><button onclick={() => choose(() => onCreate('task'))}>New task</button>
      <button onclick={() => choose(() => onCreate('capture'))}>Quick capture</button></section>
  {/if}
  {#if routes.length}
    <nav aria-label="Go to">{#each routes as destination (destination.id)}
      <button onclick={() => choose(() => onNavigate(destination.href))}>{routeLabels[destination.id]}</button>
    {/each}</nav>
  {/if}
  {#if term}
    {#if error}<p role="alert">{error}</p>
    {:else if !result}<p role="status">Searching…</p>
    {:else}
      {#if result.tasks.length}<h3>Tasks</h3>
        <ul>{#each result.tasks as task (task.publicId)}
          <li><button onclick={() => choose(() => onOpenTask(task.publicId))}>{task.title}</button></li>
        {/each}</ul>{/if}
      {#if result.notes.length}<h3>Day notes</h3>
        <ul>{#each result.notes as note (note.publicId)}
          <li><button onclick={() => choose(() => onNavigate(dayNoteHref(note.localDate)))}>{note.localDate}</button>
            <p>{note.excerpt}</p></li>
        {/each}</ul>{/if}
      {#if !result.notes.length && !result.tasks.length}<p>No matching tasks or day notes.</p>{/if}
      {#if result.partial}<p>Refine your search to see more matches.</p>{/if}
    {/if}
  {/if}
</dialog>

<style>
  dialog {box-sizing:border-box;width:min(36rem, calc(100vw - 2rem));max-height:min(80svh, 40rem);overflow:auto;
    margin:max(1rem, 8svh) auto auto;
    color:var(--planner-text);background:var(--planner-surface);border:1px solid var(--planner-border);border-radius:.875rem;
    box-shadow:0 1rem 3rem rgb(0 0 0 / .25);padding:1rem}
  dialog::backdrop {background:rgb(19 21 24 / .45)}
  header,section {display:flex;align-items:center;gap:.5rem;flex-wrap:wrap}
  header {justify-content:space-between} h2 {margin:0;font-size:1.125rem}
  h3 {margin:1rem 0 .25rem;font-size:.875rem;color:var(--planner-text-muted)}
  label {display:grid;gap:.375rem;margin:.75rem 0;font-weight:600;font-size:.875rem}
  input {font:inherit;min-height:48px;font-weight:400}
  nav {display:grid;grid-template-columns:repeat(auto-fill, minmax(8.5rem, 1fr));gap:.375rem;margin:.75rem 0}
  section {margin:.75rem 0} button {min-height:44px;cursor:pointer}
  nav button {text-align:start}
  ul {list-style:none;padding:0;margin:0} li {border-top:1px solid var(--planner-border);padding:.25rem 0}
  li p {margin:0 0 .375rem;color:var(--planner-text-muted);font-size:var(--planner-caption)}
  .palette-trigger {display:inline-flex;align-items:center;gap:.5rem;border-color:transparent;background:transparent;color:var(--planner-text-muted);font-weight:550}
  .palette-trigger svg {inline-size:1.125rem;block-size:1.125rem;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round}
  @media (hover: hover) {.palette-trigger:not(:disabled):hover {background:var(--planner-hover);color:var(--planner-text)}}
  li button {font:inherit;font-weight:500;text-align:left;width:100%;background:none;color:inherit;border:0;padding-inline:0}
</style>
