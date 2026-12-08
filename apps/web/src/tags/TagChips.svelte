<script lang="ts">
  import { orderedTags, tagState } from './tags.svelte';
  import './tags.css';

  let { tags, label = 'Tags' }: { tags: string[] | undefined; label?: string } = $props();
  const shown = $derived(orderedTags(tags, tagState.tags));
</script>

{#if shown.length}
  <span class="tag-chips" role="list" aria-label={label}>
    {#each shown as tag (tag.name)}
      <span class="tag-chip" role="listitem" data-tag-color={tag.color ?? 'slate'} title={tag.name}><span>{tag.name}</span></span>
    {/each}
  </span>
{/if}
