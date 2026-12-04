<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { tick } from 'svelte';
  import { errorCode } from '../contracts';

  type Step = { done: boolean; moved: number; skipped: number; destinationPublicId: string; retried?: true };
  const moveStep = makeFunctionReference<'mutation', { workspacePublicId: string }, Step>('imports:moveIntoPlanner');
  const errors: Record<string, string> = {
    LEGACY_MOVE_UNFINISHED: 'This import has not finished. Finish or discard it before moving it.',
    LEGACY_MOVE_SHARED: 'Someone else is a member of this copy, so it cannot be moved.',
    LEGACY_MOVE_UNSUPPORTED: 'This copy has projects, plans, links or connections added after the import. Move those by hand, then try again.',
    LEGACY_MOVE_NO_PLANNER: 'Could not find your planner to move this into.',
  };

  let { client, workspacePublicId, disabled, onUnauthenticated, onWorkspaceLink }: {
    client: ConvexClient; workspacePublicId: string; disabled: boolean;
    onUnauthenticated: () => void; onWorkspaceLink: (event: MouseEvent) => void;
  } = $props();
  let moving = $state(false);
  let moved = $state(0);
  let error = $state('');
  let result = $state.raw<Step>();
  let link = $state<HTMLAnchorElement>();

  async function move() {
    if (disabled || moving) return;
    moving = true;
    error = '';
    try {
      // Each call moves one bounded batch; the last one deletes this copy.
      let step: Step;
      do {
        step = await client.mutation(moveStep, { workspacePublicId });
        moved = step.moved;
      } while (!step.done);
      result = step;
      await tick();
      link?.focus();
    } catch (reason) {
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') onUnauthenticated();
      error = (code && errors[code]) ?? 'The move stopped before it finished. Nothing is lost: choose Move into my planner again to continue.';
    } finally {
      moving = false;
    }
  }
</script>

<section class="k-settings-section" aria-labelledby="move-into-planner">
  <div class="k-settings-row">
    <div class="k-settings-row-text">
      <h2 class="k-settings-title" id="move-into-planner">Move into my planner</h2>
      <p class="k-settings-desc">This is a separate copy of your Klaxon 1 data. Moving it puts everything in your planner
        and deletes this copy. Nothing is added twice, and a note for a day that already has one is added to its end.
        Reminders stay off unless you turned them on here.</p>
    </div>
    <div class="k-settings-row-control">
      {#if !result}
        <button class="k-primary" disabled={disabled || moving} onclick={move}>{moving ? 'Moving…' : 'Move into my planner'}</button>
      {/if}
    </div>
  </div>
  <div class="k-settings-body">
    {#if moving}<p role="status">Moving… {moved} moved so far.</p>{/if}
    {#if error}<p role="alert">{error}</p>{/if}
    {#if result}
      <p role="status">
        {#if result.retried}Moved into your planner.{:else}Moved into your planner: {result.moved} moved{#if result.skipped}, {result.skipped} already there or added to an existing note{/if}.{/if}
        This copy is deleted.
        <a bind:this={link} href={'?workspace=' + encodeURIComponent(result.destinationPublicId) + '#/'}
          onclick={onWorkspaceLink}>Open your planner</a>
      </p>
    {/if}
  </div>
</section>
