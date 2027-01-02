<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { errorCode } from '../contracts';
  import { t3ThreadUrl } from '../task-detail/t3-thread';
  import CaptainQuestion from './CaptainQuestion.svelte';
  import WorkStatus from '../WorkStatus.svelte';
  import type { Work } from '../work-tracking';
  import Icon from '../ui/Icon.svelte';
  import { watchWork, type Assignment } from '../watch-work';
  import { watchQuery } from '../watch-query';

  type Task = { publicId: string; title: string; priority: string };
  type Choice = Task & { reasons: string[]; nextStep?: { title: string } };
  type Hold = { kind: 'waiting' | 'future' | 'dependency' | 'schedule'; reason: string;
    tasks: Task[]; count: number; followUpDue: boolean };
  type Queue = { tracked?: (Task & { link: Assignment; sessionUrl?: string })[]; eligibleCount: number; heldCount: number; partial: boolean; recommendations: Choice[]; holds: Hold[] };
  const nextUp = makeFunctionReference<'query', { workspaceId: string; localDate: string }, Queue>('agenda:nextUp');

  let { client, workspaceId, today, connectionCount, disabled, onOpenTask, onUnauthenticated, onWorkspaceUnavailable }: {
    client: ConvexClient; workspaceId: string; today: string; connectionCount?: number; disabled: boolean;
    onOpenTask: (id: string) => void; onUnauthenticated: () => void; onWorkspaceUnavailable?: () => void;
  } = $props();

  let queue = $state.raw<Queue>();
  let snapshots = $state.raw(new Map<string, Work | null>());
  const attention = (work: Work | null | undefined) => Number(work?.state === 'needs_input' || work?.state === 'failed' || work?.state === 'stopped');
  const tracked = $derived((queue?.tracked ?? []).map(item => ({ ...item, work: snapshots.get(item.link.publicId) }))
    .sort((a, b) => attention(b.work) - attention(a.work)));
  let failed = $state(false);
  let retry = $state(0);
  const offline = $derived(connectionCount === undefined);
  const first = $derived(queue?.recommendations[0]);
  const urgentHold = $derived(queue?.holds[0]?.tasks[0]?.priority === 'urgent');

  $effect(() => {
    void retry;
    queue = undefined;
    failed = false;
    if (connectionCount === undefined || !today) return;
    let active = true;
    const statuses = watchWork(client, workspaceId, (_, values) => { snapshots = new Map(values); });
    const stop = watchQuery(client, nextUp, { workspaceId, localDate: today }, value => {
      if (!active) return;
      statuses.update(value.tracked?.map(item => item.link) ?? []);
      queue = value;
      failed = false;
    }, reason => {
      if (!active) return;
      queue = undefined;
      statuses.stop();
      failed = true;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') onUnauthenticated();
      if (code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN') onWorkspaceUnavailable?.();
    }, { showCached: true });
    return () => { active = false; stop(); statuses.stop(); };
  });
</script>

{#snippet choice(item: Choice, place: number)}
  <button type="button" class="pick" {disabled} data-quick-task={item.publicId} onclick={() => onOpenTask(item.publicId)}>
    <span class="number" aria-hidden="true">{place}</span>
    <span class="copy">
      <span class="title">{item.title}</span>
      {#if item.nextStep}<span class="step">{item.nextStep.title}</span>{/if}
      <span class="reason" class:urgent={item.priority === 'urgent'}>{item.reasons.join(' · ')}</span>
    </span>
    <Icon name="right" size={15} />
  </button>
{/snippet}

<section class="next" aria-label="Next up">
  <div class="heading">
    <h2>Next up</h2>
    {#if queue}
      <span>{queue.eligibleCount} available · {queue.heldCount} on hold</span>
    {/if}
  </div>
  {#if offline}
    <p>Offline. Recommendations refresh when you reconnect.</p>
  {:else if failed}
    <p>Could not load Next up. <button type="button" class="retry" onclick={() => retry++}>Try again</button></p>
  {:else if queue}
    {#if queue.partial}<p class="warning">Partial list. Some tasks or prerequisites could not be checked.</p>{/if}
    {#if first}
      {@render choice(first, 1)}
    {:else}
      <p>{queue.partial || queue.heldCount || tracked.length ? 'No available work among the tasks checked.' : 'No ready or in-progress tasks in planning scope.'}</p>
    {/if}
    {#if tracked.length}
      <section class="tracked" aria-label="Work tracking">
        <div class="heading">
          <h3>Work tracking</h3>
          <span>T3 · {tracked.length}</span>
        </div>
        {#each tracked as item (item.publicId)}
          {@const href = t3ThreadUrl(item.sessionUrl ?? '')}
          <div class="work-row">
            <button type="button" {disabled} data-quick-task={item.publicId} onclick={() => onOpenTask(item.publicId)}>
              <span class="copy">
                <span class="title">{#if item.priority === 'urgent'}<strong class="urgent">P1 · </strong>{/if}{item.title}</span>
                {#if item.work}<WorkStatus work={item.work} />
                {:else if item.work === null}<span class="warning">Status unavailable</span>
                {:else}<span class="reason">Loading status…</span>{/if}
              </span>
              <Icon name="right" size={15} />
            </button>
            {#if href}
              <a {href} rel="noopener noreferrer" target="_blank" aria-label={'Open T3 session for ' + item.title}>
                <Icon name="link" size={14} /> T3
              </a>
            {/if}
          </div>
          {#if item.work?.question && !item.work.unavailableAt}
            {#key item.work.question.id}
              <CaptainQuestion {client} {workspaceId} {disabled} taskPublicId={item.publicId}
                question={item.work.question} reply={item.work.reply} />
            {/key}
          {/if}
        {/each}
      </section>
    {/if}
    {#if queue.recommendations.length > 1 || queue.holds.length}
      <details class="queue">
        <summary>
          <span>{queue.recommendations.length > 1 ? (queue.holds.length ? 'Queue and holds' : 'More recommendations') : 'On hold'}</span>
          {#if urgentHold}<span class="attention">P1 on hold</span>{/if}
          <Icon name="down" size={16} />
        </summary>
        {#each queue.recommendations.slice(1) as item, index (item.publicId)}
          {@render choice(item, index + 2)}
        {/each}
        {#if queue.eligibleCount > queue.recommendations.length}
          <p>Showing the first {queue.recommendations.length} of {queue.eligibleCount} available tasks.</p>
        {/if}
        {#if queue.holds.length}
          <h3>On hold</h3>
          {#each queue.holds as group (group.tasks[0].publicId)}
            <div class="hold">
              <div class="why">{group.followUpDue ? 'Follow-up due · ' : ''}{group.reason}</div>
              {#if group.count > 1}
                <details>
                  <summary><span>{group.count} tasks share this wait</span><Icon name="down" size={16} /></summary>
                  {@render held(group)}
                </details>
              {:else}
                {@render held(group)}
              {/if}
            </div>
          {/each}
          {@const shown = queue.holds.reduce((total, group) => total + group.count, 0)}
          {#if queue.heldCount > shown}<p>{queue.heldCount - shown} more on hold.</p>{/if}
        {/if}
        <p class="hint">Recommendations only. Klaxon checks priority, deadlines, dependencies and the planning scope in Settings.</p>
      </details>
    {/if}
  {:else}
    <p role="status">Checking for available work…</p>
  {/if}
</section>

{#snippet held(group: Hold)}
  {#each group.tasks as task (task.publicId)}
    <button type="button" class="held" {disabled} data-quick-task={task.publicId} onclick={() => onOpenTask(task.publicId)}>
      <span>{#if task.priority === 'urgent'}<strong class="urgent">P1 ·</strong>&nbsp;{/if}{task.title}</span><Icon name="right" size={15} />
    </button>
  {/each}
  {#if group.count > group.tasks.length}<p>Showing the first {group.tasks.length} tasks.</p>{/if}
{/snippet}

<style>
  .next {
    color: var(--planner-text);
    margin-block: 8px 0;
    font-size: 13px;
    line-height: 18px;
    min-inline-size: 0;
    overflow-wrap: anywhere;
  }
  .heading, .next summary, .next button {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .heading { flex-wrap: wrap; margin-block-end: 6px; }
  .next .heading h2, .next h3 { font-size: 13px; font-weight: 600; line-height: 20px; margin: 0; }
  .heading span, .next p, .reason, .next summary, .next h3, .why { font-size: 12px; color: var(--planner-text-muted); }
  .next h3 { margin-block: 12px 4px; }
  .next p { margin: 4px 0; }
  .next button, .next summary {
    min-block-size: 44px;
    inline-size: 100%;
    box-sizing: border-box;
    color: inherit;
    font-family: inherit;
    border: 0;
    background: transparent;
    cursor: pointer;
    text-align: start;
    padding: 6px 0;
    border-radius: 7px;
  }
  .next .retry { display: inline-flex; inline-size: auto; color: var(--planner-accent); padding-inline: 6px; }
  .next .pick { padding: 10px 12px; gap: 10px; font-size: 13px; }
  .next > .pick { background: var(--planner-surface); box-shadow: var(--planner-card-shadow); border-radius: 9px; }
  .next button:hover:not(:disabled), .next summary:hover { background: var(--planner-hover); }
  .next summary:focus-visible { outline: 2px solid var(--planner-focus); outline-offset: 2px; }
  .number { align-self: flex-start; min-inline-size: 18px; color: var(--planner-text-muted); text-align: center; font-variant-numeric: tabular-nums; }
  .next > .pick .number { color: var(--planner-accent); background: var(--planner-surface-active); border-radius: 5px; font-weight: 600; }
  .copy { display: grid; flex: 1; min-inline-size: 0; gap: 2px; line-height: 18px; }
  .title { font-weight: 500; }
  .next > .pick .title { font-size: 14px; line-height: 20px; }
  .step { color: var(--planner-text-secondary); }
  .next .reason { color: var(--planner-accent); }
  .next .urgent { color: var(--planner-error); }
  .next .attention { margin-inline-start: auto; color: var(--planner-warning); }
  .next .why, .next .warning { color: var(--planner-warning); }
  .next .queue > summary { color: var(--planner-accent); font-weight: 500; }
  .next summary::-webkit-details-marker { display: none; }
  .next details[open] > summary :global(svg) { transform: rotate(180deg); }
  .next button :global(svg) { color: var(--planner-text-muted); }
  .queue .pick + .pick, .next .hold { border-block-start: 1px solid var(--planner-border); }
  .next .hold, .hint { padding-block-start: 8px; }
  .tracked { margin-block: 12px 4px; }
  .next .tracked h3 { margin: 0; color: var(--planner-text); }
  .work-row { display: flex; align-items: center; gap: 8px; border-block-start: 1px solid var(--planner-border); }
  .next .tracked button { flex: 1; min-inline-size: 0; padding: 8px 4px; font-size: 13px; }
  .work-row a {
    display: inline-flex; align-items: center; justify-content: center; gap: 4px;
    min-inline-size: 44px; min-block-size: 44px; color: var(--planner-accent); font-size: 12px;
  }
  .next .held { font-size: 13px; }
  @media (min-width: 50.01rem) {
    .next button, .next summary { min-block-size: 32px; }
  }
</style>
