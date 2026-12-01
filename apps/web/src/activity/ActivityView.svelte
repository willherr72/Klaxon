<script lang="ts">
  import { recoverDraft } from '../draft-recovery';
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onDestroy } from 'svelte';
  import { errorCode, taskPlanReviewLimitMessage } from '../contracts';
  import { watchQuery } from '../watch-query';
  import Icon from '../ui/Icon.svelte';
  import PageHeader from '../ui/PageHeader.svelte';
  import Panel from '../ui/Panel.svelte';
  import { activityIcon, activityLabel } from './labels';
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
  const originLabels: Record<string, string> = {
    app: 'Klaxon app', mcp: 'MCP', api: 'API', import: 'Import', integration: 'Integration', manual: 'Manual',
  };
  const originLabel = (origin: string) => originLabels[origin] ?? origin;
  const targetLabel = (kind: string) => {
    const words = kind.replaceAll('_', ' ');
    return words.charAt(0).toUpperCase() + words.slice(1);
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

<section class="activity" aria-label="Activity">
  <PageHeader eyebrow="Workspace" title="Activity" subtitle="A transparent history of changes" />

  <div class="notices">
    {#if error}<p class="notice notice-problem" role="alert"><Icon name="alert" /><span>{error}</span></p>{/if}
    {#if notice}<p class="notice" role="status"><Icon name="checkcircle" /><span>{notice}</span></p>{/if}
    {#if page && snapshot && !current}
      <p class="notice" role="status"><Icon name="clock" /><span>Last confirmed <time datetime={snapshot.at.toISOString()}>{snapshot.at.toLocaleString()}</time>.
        {#if connectionCount === undefined}Offline.{:else if !loadError}Checking for updates…{/if}</span></p>
    {/if}
  </div>

  {#if selected && page}
    <section class="review" aria-label="Undo review">
      <header class="review-head">
        <span class="review-icon"><Icon name="undo" /></span>
        <div><h2>Review change</h2><p class="review-label">{activityLabel(selected.action)}</p></div>
      </header>
      <div class="review-body">
        <p class="technical">{selected.action} · {selected.targetPublicId} · Revision {selected.revision}</p>
        {#if current && !selectedOnPage && !attempt}<p>This change is no longer available to undo on this page.</p>
        {:else}<p>Restore the changes from this operation?</p>{/if}
        {#if selected.reorderedNeighbors}<p>This also restores the order of {selected.reorderedNeighbors} neighboring items.</p>{/if}
        <p class="hint">Undo checks the latest revision first. If the item changed since, the newer edit is kept.</p>
        <div class="controls">
          <button class="k-primary" disabled={disabled || !current || pending || (!selectedOnPage && !attempt)} onclick={confirm}>
            <Icon name="undo" />{attempt ? 'Retry undo' : 'Confirm undo'}</button>
          {#if !attempt}<button class="ghost" onclick={() => selected = undefined}>Cancel</button>{/if}
        </div>
      </div>
    </section>
  {/if}
  {#if selected && !attempt && !page && loadError}<button class="ghost standalone" onclick={() => selected = undefined}>Cancel</button>{/if}

  <Panel title="All changes" subtitle="Changes from you, Dot and integrations, newest first">
    {#if loadError}
      <div class="state"><p role="alert">Could not load activity.</p>
        <button class="ghost" disabled={disabled} onclick={() => reload++}>Retry loading activity</button></div>
    {/if}
    {#if !page && !loadError}<p class="state" role="status">Loading activity…</p>
    {:else if page}
      {#if !page.page.length}<p class="state">No activity on this page.</p>{/if}
      <ol class="rows">{#each page.page as row (row.eventId)}
        <li class="activityrow" class:reviewing={selected?.eventId === row.eventId}>
          <span class="act-icon"><Icon name={activityIcon(row.action, row.origin)} /></span>
          <div class="act-main">
            <span class="act-title">{activityLabel(row.action)}</span>
            <small>{row.actor} · {originLabel(row.origin)} · {targetLabel(row.targetKind)}</small>
            {#if row.reason}<p class="act-reason">{row.reason}</p>{/if}
          </div>
          <time datetime={new Date(row.createdAt).toISOString()}>{format.format(row.createdAt)}</time>
          {#if row.targetKind === 'task' || row.undoEligible}
            <div class="act-actions">
              {#if row.targetKind === 'task'}<button class="ghost" disabled={disabled || !current || !!selected} onclick={() => { if (ready()) onOpenTask(row.targetPublicId); }}>Open task</button>{/if}
              {#if row.undoEligible}<button class="ghost" disabled={disabled || !current || !!selected} onclick={() => review(row)}><Icon name="undo" />Review undo</button>{/if}
            </div>
          {/if}
        </li>
      {/each}</ol>
    {/if}
  </Panel>
  {#if page && (cursors.length > 1 || !page.isDone)}
    <nav class="pager" aria-label="Activity pages">
      <button class="ghost" disabled={disabled || !current || !!selected || cursors.length === 1} onclick={() => cursors = cursors.slice(0,-1)}><Icon name="left" />Previous page</button>
      <button class="ghost" disabled={disabled || !current || !!selected || page.isDone} onclick={() => page && (cursors = [...cursors,page.continueCursor])}>Next page<Icon name="right" /></button>
    </nav>
  {/if}
</section>

<style>
  .activity { container-type: inline-size; max-inline-size: 900px; min-inline-size: 0; color: var(--planner-text); overflow-wrap: anywhere; }
  h2, p { margin: 0; }
  ol { margin: 0; padding: 0; list-style: none; }
  .ghost {
    display: inline-flex; align-items: center; gap: 6px; min-block-size: 32px; padding: 5px 10px;
    border: 1px solid var(--planner-border); border-radius: 6px; background: transparent;
    color: var(--planner-text-secondary); font-size: 12px; font-weight: 550; white-space: nowrap;
  }
  .ghost :global(.k-icon), .k-primary :global(.k-icon) { inline-size: 14px; block-size: 14px; }
  .standalone { margin-block-end: 15px; }
  .controls { display: flex; flex-wrap: wrap; gap: 8px; }

  .notices { display: grid; gap: 8px; }
  .notices:not(:empty) { margin-block-end: 15px; }
  .notice {
    display: flex; align-items: flex-start; gap: 8px; padding: 10px 12px; border: 1px solid var(--planner-border);
    border-radius: 8px; background: var(--planner-surface); color: var(--planner-text); font-size: 12.5px;
  }
  .notice :global(.k-icon) { inline-size: 16px; block-size: 16px; margin-block-start: 1px; color: var(--planner-text-muted); }
  .notice-problem { border-color: color-mix(in srgb, var(--planner-error) 45%, var(--planner-border)); }
  .notice-problem :global(.k-icon) { color: var(--planner-error); }

  /* Undo review: an explicit, conflict-aware confirmation. */
  .review {
    margin-block-end: 15px; overflow: hidden; border: 1px solid color-mix(in srgb, var(--planner-accent) 35%, var(--planner-border));
    border-radius: 10px; background: var(--planner-surface);
  }
  .review-head { display: flex; align-items: center; gap: 11px; padding: 14px 16px; border-block-end: 1px solid var(--planner-border); }
  .review-icon { display: grid; place-items: center; flex: none; inline-size: 32px; block-size: 32px; border-radius: 8px;
    background: var(--planner-surface-active); color: var(--planner-accent); }
  .review h2 { font-size: 15px; font-weight: 640; letter-spacing: -0.2px; }
  .review-label { margin-block-start: 2px; color: var(--planner-text-secondary); font-size: 12.5px; }
  .review-body { display: grid; gap: 9px; padding: 14px 16px 16px; font-size: 13px; }
  .technical { color: var(--planner-text-muted); font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11.5px; }
  .hint { color: var(--planner-text-muted); font-size: 12px; }
  .review .controls { margin-block-start: 4px; }

  /* Activity rows follow the reference: icon, plain-language change, who and why, time on the right. */
  .state { display: grid; justify-items: center; gap: 10px; padding: 25px 16px; color: var(--planner-text-muted); font-size: 13px; text-align: center; }
  .activityrow {
    display: grid; grid-template-columns: auto minmax(0, 1fr) auto; grid-template-areas: 'icon main time' '. actions actions';
    align-items: center; column-gap: 10px; padding: 11px 16px; border-block-end: 1px solid var(--planner-border); font-size: 12.5px;
  }
  .activityrow:last-child { border-block-end: 0; }
  .activityrow.reviewing { background: var(--planner-surface-active); }
  .act-icon { grid-area: icon; align-self: start; display: grid; place-items: center; inline-size: 18px; block-size: 20px; color: var(--planner-accent); }
  .act-icon :global(.k-icon) { inline-size: 15px; block-size: 15px; }
  .act-main { grid-area: main; min-inline-size: 0; }
  .act-title { font-weight: 550; color: var(--planner-text); }
  .act-main small { display: block; margin-block-start: 1px; color: var(--planner-text-muted); font-size: 11px; }
  .act-reason { margin-block-start: 4px; color: var(--planner-text-secondary); font-size: 12px; }
  .activityrow time { grid-area: time; align-self: start; color: var(--planner-text-muted); font-size: 11px; white-space: nowrap; }
  .act-actions { grid-area: actions; display: flex; flex-wrap: wrap; gap: 6px; margin-block-start: 8px; }
  .pager { display: flex; flex-wrap: wrap; gap: 8px; margin-block-start: 15px; }

  @container (min-width: 46rem) {
    .activityrow { grid-template-columns: auto minmax(0, 1fr) auto auto; grid-template-areas: 'icon main actions time'; }
    .act-actions { margin-block-start: 0; justify-content: flex-end; }
  }
  @media (max-width: 50rem) {
    .ghost { min-block-size: 44px; padding-inline: 12px; font-size: 12.5px; }
    .activityrow { padding: 12px 13px; }
  }
</style>
