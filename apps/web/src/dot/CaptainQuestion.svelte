<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import type { CaptainQuestion, CaptainReply } from '../work-tracking';

  let { client, workspaceId, taskPublicId, question, reply, disabled }: {
    client: ConvexClient; workspaceId: string; taskPublicId: string;
    question: CaptainQuestion; reply?: CaptainReply; disabled: boolean;
  } = $props();
  const answer = makeFunctionReference<'mutation', {
    workspaceId: string; taskPublicId: string; questionId: string; choice: string;
  }, CaptainReply>('captainReplies:answer');
  const labels = {
    queued: 'Queued · Waiting for your enabled desktop',
    sending: 'Delivery in progress · Check T3 if this persists',
    sent: 'Sent to T3 · Waiting for a status update',
    uncertain: 'Delivery unconfirmed · Check T3 before answering there',
  };
  let selected = $state('');
  let busy = $state(false);
  let failed = $state(false);

  async function submit() {
    if (busy || disabled || reply || !selected) return;
    busy = true;
    failed = false;
    try {
      await client.mutation(answer, { workspaceId, taskPublicId, questionId: question.id, choice: selected });
    } catch {
      failed = true;
    } finally {
      busy = false;
    }
  }
</script>

<section aria-label="Captain question">
  <strong>Captain question</strong>
  <div>{question.text}</div>
  {#if reply}
    <div role="status"><strong>{reply.choice}</strong><br />{labels[reply.state]}</div>
  {:else}
    {#each question.choices as choice (choice)}
      <button type="button" aria-pressed={selected === choice} disabled={disabled || busy}
        onclick={() => { selected = choice; failed = false; }}>{choice}</button>
    {/each}
    <button type="button" class="send" disabled={disabled || busy || !selected} onclick={submit}>
      {busy ? 'Queuing…' : 'Send to Captain'}
    </button>
    {#if failed}<div role="alert">Could not confirm this answer. Check the latest question in T3.</div>{/if}
  {/if}
</section>

<style>
  section { display: grid; gap: 7px; background: var(--planner-surface); padding: 12px;
    border: 1px solid var(--planner-border); border-radius: 10px; margin-block: 3px 12px; }
  section, button { min-inline-size: 0; overflow-wrap: anywhere; }
  section > strong, [role="status"] { color: var(--planner-accent); }
  button { border-radius: 8px; border: 1px solid var(--planner-border); padding: 8px 12px; cursor: pointer;
    min-block-size: 44px; text-align: start; background: none; color: inherit; font: inherit; }
  button[aria-pressed="true"] { background: var(--planner-surface-active); border-color: var(--planner-accent);
    box-shadow: inset 3px 0 var(--planner-accent); }
  button.send { color: var(--planner-accent); text-align: center; font-weight: 600; }
  button:disabled { opacity: .55; cursor: default; }
  [role="alert"] { color: var(--planner-warning); }
</style>
