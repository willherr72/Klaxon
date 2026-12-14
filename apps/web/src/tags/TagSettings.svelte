<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { blockInstallWhile } from '../settings/install-guard';
  import { errorCode } from '../contracts';
  import {
    cleanTagName, isPlanningTag, tagColorNames, tagColors, tagInputLimit, tagKey, tagListLimit, tagsApi, tagState, watchTags,
    type Tag, type TagColor, type TagCommand,
  } from './tags.svelte';
  import Icon from '../ui/Icon.svelte';
  import './tags.css';

  let { client, workspaceId, disabled, onUnauthenticated }: {
    client: ConvexClient; workspaceId: string; disabled: boolean; onUnauthenticated: () => void;
  } = $props();

  $effect(() => watchTags(client, workspaceId));
  const tags = $derived(tagState.workspaceId === workspaceId ? tagState.tags : undefined);

  let newName = $state('');
  let newColor = $state<TagColor | ''>('');
  let busy = $state<string>();
  let message = $state('');
  /** The tag waiting for its delete to be confirmed. */
  let deleting = $state<string>();

  blockInstallWhile(() => Boolean(newName || newColor || busy));

  async function send(key: string, command: TagCommand) {
    if (disabled || busy) return false;
    if ('name' in command && command.name && isPlanningTag(command.name)) {
      message = 'That name is reserved for project schedules.';
      return false;
    }
    busy = key;
    message = '';
    try {
      await client.mutation(tagsApi.apply, { workspaceId, command });
      return true;
    } catch (error) {
      const code = errorCode(error);
      if (code === 'UNAUTHENTICATED') onUnauthenticated();
      message = code === 'ALREADY_EXISTS' ? 'There is already a tag with that name.'
        : code === 'TAG_LIMIT' ? `A workspace holds up to ${tagListLimit} tags.`
        : code === 'REVISION_CONFLICT' ? 'That tag changed elsewhere. Try again.'
        : 'Could not save the tag. Try again.';
      return false;
    } finally {
      busy = undefined;
    }
  }

  async function add(event: SubmitEvent) {
    event.preventDefault();
    const name = cleanTagName(newName);
    if (!name) return;
    if (tags?.some(tag => tagKey(tag.name) === tagKey(name))) {
      message = 'There is already a tag with that name.';
      return;
    }
    if (await send('new', { kind: 'create', name, ...(newColor && { color: newColor }) })) {
      newName = '';
      newColor = '';
    }
  }

  async function rename(tag: Tag, input: HTMLInputElement) {
    const name = cleanTagName(input.value);
    if (!name || name === tag.name) {
      input.value = tag.name;
      return;
    }
    if (!await send(tag.publicId, { kind: 'update', publicId: tag.publicId, expectedRevision: tag.revision, name })) input.value = tag.name;
  }
</script>

<section class="k-settings-section" aria-labelledby="tags-heading">
  <div class="k-settings-row k-settings-head">
    <div class="k-settings-row-text">
      <h2 class="k-settings-title" id="tags-heading">Task tags</h2>
      <p class="k-settings-desc">Short labels such as code or hw that say what a task is for. Tag a task from its chips; the Board can show
        one tag at a time. Dot can read this list and tag tasks too. Renaming or deleting a tag changes every task that has it.</p>
    </div>
  </div>
  <div class="k-settings-body">
    {#if !tags}
      <p role="status">Loading tags…</p>
    {:else if tags.length}
      <ul class="tag-settings-list" aria-label="Tags">
        {#each tags as tag (tag.publicId)}
          <li class="tag-settings-row">
            <span class="tag-swatch tag-settings-swatch" data-tag-color={tag.color} aria-hidden="true"></span>
            <label class="tag-settings-name"><span class="tag-settings-sr">Name of {tag.name}</span>
              <input value={tag.name} maxlength={tagInputLimit > tag.name.length ? tagInputLimit : tag.name.length}
                disabled={disabled || busy !== undefined}
                onkeydown={event => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }}
                onchange={event => rename(tag, event.currentTarget)} /></label>
            <label><span class="tag-settings-sr">Color of {tag.name}</span>
              <select value={tag.color} disabled={disabled || busy !== undefined}
                onchange={event => void send(tag.publicId, { kind: 'update', publicId: tag.publicId, expectedRevision: tag.revision,
                  color: event.currentTarget.value as TagColor })}>
                {#each tagColors as color (color)}<option value={color}>{tagColorNames[color]}</option>{/each}
              </select></label>
            {#if deleting === tag.publicId}
              <span class="tag-settings-confirm" role="group" aria-label={`Delete ${tag.name}?`}>
                <span>Remove from every task?</span>
                <button type="button" disabled={disabled || busy !== undefined}
                  onclick={async () => { if (await send(tag.publicId, { kind: 'delete', publicId: tag.publicId, expectedRevision: tag.revision })) deleting = undefined; }}>Delete</button>
                <button type="button" onclick={() => { deleting = undefined; }}>Keep</button>
              </span>
            {:else}
              <button type="button" class="tag-settings-delete" disabled={disabled || busy !== undefined} aria-label={`Delete ${tag.name}`}
                title="Delete" onclick={() => { deleting = tag.publicId; }}><Icon name="close" size={16} /></button>
            {/if}
          </li>
        {/each}
      </ul>
    {:else}
      <p>No tags yet. Add one here, or type a new one on any task.</p>
    {/if}
    {#if message}<p role="alert">{message}</p>{/if}
    <form class="tag-settings-new" onsubmit={add}>
      <label class="tag-settings-name"><span class="tag-settings-sr">New tag</span>
        <input placeholder="New tag, e.g. code" maxlength={tagInputLimit} bind:value={newName} disabled={disabled || !tags} /></label>
      <label><span class="tag-settings-sr">Color of the new tag</span>
        <select bind:value={newColor} disabled={disabled || !tags}>
          <option value="">Any color</option>
          {#each tagColors as color (color)}<option value={color}>{tagColorNames[color]}</option>{/each}
        </select></label>
      <button class="k-primary" disabled={disabled || !tags || busy !== undefined || !cleanTagName(newName)}>Add tag</button>
    </form>
  </div>
</section>

<style>
  .tag-settings-list { display: grid; gap: 8px; padding: 0; list-style: none; }
  .tag-settings-row, .tag-settings-new { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .tag-settings-row { flex-wrap: nowrap; }
  .tag-settings-row:has(.tag-settings-confirm) { flex-wrap: wrap; }
  .tag-settings-swatch { inline-size: 12px; block-size: 12px; }
  .tag-settings-name { flex: 1 1 6rem; min-inline-size: 0; }
  .tag-settings-row select { inline-size: 6.5rem; }
  .tag-settings-delete { display: inline-flex; align-items: center; justify-content: center; flex: none; inline-size: 40px; padding: 0; }
  .tag-settings-new .tag-settings-name { flex-basis: 8rem; }
  .tag-settings-name input { inline-size: 100%; box-sizing: border-box; }
  .tag-settings-confirm { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .tag-settings-sr {
    position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap;
  }
</style>
