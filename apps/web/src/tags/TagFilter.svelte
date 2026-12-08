<script lang="ts">
  import { tagKey, tagState } from './tags.svelte';
  import './tags.css';

  /** The key of the tag shown, or '' for every task. */
  let { selected = $bindable('') }: { selected?: string } = $props();
  const tags = $derived(tagState.tags ?? []);
</script>

{#if tags.length}
  <div class="tag-filter" role="group" aria-label="Show tasks tagged">
    <button type="button" aria-pressed={selected === ''} onclick={() => { selected = ''; }}>All</button>
    {#each tags as tag (tag.publicId)}
      {@const key = tagKey(tag.name)}
      <button type="button" data-tag-color={tag.color} aria-pressed={selected === key}
        onclick={() => { selected = selected === key ? '' : key; }}><span class="tag-swatch" aria-hidden="true"></span>{tag.name}</button>
    {/each}
  </div>
{/if}
