<script lang="ts">
  import { recoverDraft } from '../draft-recovery';
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onDestroy } from 'svelte';
  import { errorCode, taskPlanReviewLimitMessage } from '../contracts';
  import { watchQuery } from '../watch-query';
  type Entry = {eventId:string;actor:string;origin:string;action:string;createdAt:number;reason?:string;
    reorderedNeighbors?:number;targetKind:string;targetPublicId:string;revision?:number;undoEligible:boolean};
  type HistoryPage = {page:Entry[];isDone:boolean;continueCursor:string};
  type Undo = {workspaceId:string;eventId:string;expectedRevision:number;operationId:string};
  const list = makeFunctionReference<'query',{workspaceId:string;paginationOpts:{cursor:string|null;numItems:number}},HistoryPage>('activity:list');
  const undo = makeFunctionReference<'mutation',Undo,{revision:number}>('activity:undo');
  let {client,workspaceId,connectionCount,disabled,onOpenTask,onDirtyChange,onUnauthenticated,onWorkspaceUnavailable}: {
    client:ConvexClient;workspaceId:string;connectionCount:number|undefined;disabled:boolean;onOpenTask:(id:string)=>void;
    onDirtyChange:(dirty:boolean)=>void;onUnauthenticated:()=>void;onWorkspaceUnavailable:()=>void;
  } = $props();
  let snapshot = $state.raw<{ data:HistoryPage; cursor:string|null; connection:number; read:number; at:Date }>();
  let cursors = $state<(string|null)[]>([null]);
  const cursor = $derived(cursors.at(-1) ?? null);
  const page = $derived(snapshot?.cursor === cursor ? snapshot.data : undefined);
  let selected = $state.raw<Entry>();
  let attempt = $state.raw<Undo>();
  let pending = $state(false);
  let notice = $state('');
  let error = $state('');
  let loadError = $state(false);
  let reload = $state(0);
  const current = $derived(!!page && !loadError && connectionCount !== undefined &&
    snapshot?.connection === connectionCount && snapshot.read === reload);
  const selectedOnPage = $derived(selected && page?.page.some(row => row.eventId === selected?.eventId &&
    row.revision === selected.revision && row.undoEligible));
  let alive = true;
  onDestroy(() => { alive = false; onDirtyChange(false); });
  const format = new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short'});
  const actionLabels: Record<string, string> = {
    'linear.task_waiting': 'Linear moved the imported task to Waiting',
    'block.continue': 'Scheduled another block for unfinished work',
  };
  const restored = recoverDraft('activity', () => selected || attempt ? {
    selected, attempt, cursors: [...cursors],
  } : undefined);
  if (restored) {
    selected = restored.selected;
    attempt = restored.attempt;
    cursors = restored.cursors;
  }

  function sameSocket(generation: number) {
    const socket = client.connectionState();
    return socket.isWebSocketConnected && socket.connectionCount === generation;
  }

  $effect(() => {
    const read = reload;
    const generation = connectionCount;
    const pageCursor = cursor;
    loadError = false;
    if (generation === undefined) return;
    let active = true;
    const stop = watchQuery(client, list, {workspaceId,paginationOpts:{cursor:pageCursor,numItems:25}}, value => {
      if (!active || !sameSocket(generation)) return;
      snapshot = { data: value, cursor: pageCursor, connection: generation, read, at: new Date() };
      loadError = false;
    }, reason => {
      if (!active) return;
      loadError = true;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') {
        snapshot = undefined;
        onUnauthenticated();
      } else if (code === 'FORBIDDEN' || code === 'WORKSPACE_UNAVAILABLE') {
        snapshot = undefined;
        selected = undefined;
        attempt = undefined;
        onWorkspaceUnavailable();
      }
    });
    return () => { active = false; stop(); };
  });
  $effect(() => { onDirtyChange(Boolean(selected || attempt || pending)); });
  function ready() {
    return !disabled && current && connectionCount !== undefined && sameSocket(connectionCount);
  }
  function review(row: Entry) {
    if (!ready() || selected || !row.undoEligible) return;
    selected = row; notice = ''; error = '';
  }
  async function confirm() {
    // A committed undo can make its own event ineligible before the receipt arrives.
    if (!selected || selected.revision === undefined || pending || !ready() || (!attempt && !selectedOnPage)) return;
    attempt ??= {workspaceId,eventId:selected.eventId,expectedRevision:selected.revision,operationId:crypto.randomUUID()};
    pending = true;
    try {
      const result = await client.mutation(undo,attempt);
      if (!alive || !attempt) return;
      notice = 'Change undone at revision ' + result.revision + '.';
      error = '';
      selected = attempt = undefined;
    } catch (reason) {
      if (!alive || !attempt) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') onUnauthenticated();
      else if (code) {
        const preserved = selected?.action === 'step.move' ? 'The current step order was preserved.' : 'The latest task was preserved.';
        selected = attempt = undefined;
        error = code === 'REVISION_CONFLICT' ? 'A newer edit prevented this undo. ' + preserved
          : code === 'TASK_PLAN_REVIEW_LIMIT' ? taskPlanReviewLimitMessage : 'This change cannot be undone.';
      } else error = 'The undo was not confirmed. Retry to check the same request.';
    } finally { if (alive) pending = false; }
  }
</script>

<section class="activity"><h1>Activity</h1>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if notice}<p role="status">{notice}</p>{/if}
  {#if page && snapshot && !current}
    <p role="status">Last confirmed <time datetime={snapshot.at.toISOString()}>{snapshot.at.toLocaleString()}</time>.
      {#if connectionCount === undefined}Offline.{:else if !loadError}Checking for updates…{/if}</p>
  {/if}
  {#if selected && page}
    <section class="review" aria-label="Undo review"><h2>Review change</h2>
      <p>{actionLabels[selected.action] ?? selected.action} · {selected.targetPublicId} · Revision {selected.revision}</p>
      {#if current && !selectedOnPage && !attempt}<p>This change is no longer available to undo on this page.</p>
      {:else}<p>Restore the changes from this operation?</p>{/if}
      {#if selected.reorderedNeighbors}<p>This also restores the order of {selected.reorderedNeighbors} neighboring items.</p>{/if}
      <button disabled={disabled || !current || pending || (!selectedOnPage && !attempt)} onclick={confirm}>{attempt ? 'Retry undo' : 'Confirm undo'}</button>
      {#if !attempt}<button onclick={() => selected = undefined}>Cancel</button>{/if}
    </section>
  {/if}
  {#if selected && !attempt && !page && loadError}<button onclick={() => selected = undefined}>Cancel</button>{/if}
  {#if loadError}
    <p role="alert">Could not load activity.</p><button disabled={disabled} onclick={() => reload++}>Retry loading activity</button>
  {/if}
  {#if !page && !loadError}<p role="status">Loading activity…</p>
  {:else if page}
    {#if !page.page.length}<p>No activity on this page.</p>{/if}
    <ol>{#each page.page as row (row.eventId)}
      <li><strong>{actionLabels[row.action] ?? row.action.replaceAll('.', ' · ')}</strong>
        <small>{row.actor} · {row.origin} · <time datetime={new Date(row.createdAt).toISOString()}>{format.format(row.createdAt)}</time></small>
        {#if row.reason}<p>{row.reason}</p>{/if}
        {#if row.targetKind === 'task'}<button disabled={disabled || !current || !!selected} onclick={() => { if (ready()) onOpenTask(row.targetPublicId); }}>Open task</button>{/if}
        {#if row.undoEligible}<button disabled={disabled || !current || !!selected} onclick={() => review(row)}>Review undo</button>{/if}
      </li>
    {/each}</ol>
    {#if cursors.length > 1 || !page.isDone}
      <nav aria-label="Activity pages"><button disabled={disabled || !current || !!selected || cursors.length === 1} onclick={() => cursors = cursors.slice(0,-1)}>Previous page</button>
        <button disabled={disabled || !current || !!selected || page.isDone} onclick={() => page && (cursors = [...cursors,page.continueCursor])}>Next page</button></nav>
    {/if}
  {/if}
</section>
<style>
  .activity {padding:var(--planner-gutter);max-width:56rem} ol {list-style:none;padding:0}
  li, .review {padding:1rem 0;border-bottom:1px solid var(--planner-border)} small {display:block;color:var(--planner-text-muted)}
  button {min-height:44px;margin:.4rem .45rem .1rem 0}
</style>
