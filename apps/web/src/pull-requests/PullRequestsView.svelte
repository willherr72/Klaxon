<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { taskStatuses, errorCode } from '../contracts';
  import { watchPages } from '../watch-pages';
  import Icon from '../ui/Icon.svelte';
  import type { IconName } from '../ui/icons';
  import PageHeader from '../ui/PageHeader.svelte';
  import Panel from '../ui/Panel.svelte';
  import { pullRequestGroup, pullRequestQueries, type PullRequestGroup, type TrackedPullRequest } from './contract';

  let { client, workspaceId, connectionCount, disabled = false, onOpenTask, onUnauthenticated, onWorkspaceUnavailable }: {
    client: ConvexClient; workspaceId: string; connectionCount: number | undefined; disabled?: boolean;
    onOpenTask: (id: string) => void; onUnauthenticated: () => void; onWorkspaceUnavailable: () => void;
  } = $props();

  type Tone = 'error' | 'warning' | 'info' | 'success' | 'accent' | 'muted';
  type Pill = { icon: IconName; text: string; tone: Tone };
  type Snapshot = { rows: TrackedPullRequest[]; cursor: string | null; generation: number; at: Date };

  const pageSize = 50;
  const groups: { key: PullRequestGroup; title: string; subtitle: string }[] = [
    { key: 'attention', title: 'Needs attention', subtitle: 'Changes requested, failing checks or a review still required' },
    { key: 'open', title: 'Open', subtitle: 'Open pull requests with nothing waiting on you' },
    { key: 'unverified', title: 'No live status', subtitle: 'Connect GitHub with access to these repositories in Settings to see their status' },
    { key: 'finished', title: 'Recently merged or closed', subtitle: 'Most recently updated first' },
  ];

  let snapshot = $state.raw<Snapshot>();
  let loadingMore = $state(false);
  let loadError = $state('');
  let reload = $state(0);
  let now = $state(Date.now());
  let pages: ReturnType<typeof watchPages<TrackedPullRequest>> | undefined;

  const current = $derived(!!snapshot && !loadError && connectionCount !== undefined && snapshot.generation === connectionCount);
  const grouped = $derived.by(() => {
    const out = new Map<PullRequestGroup, TrackedPullRequest[]>(groups.map(group => [group.key, []]));
    for (const row of snapshot?.rows ?? []) out.get(pullRequestGroup(row))!.push(row);
    for (const rows of out.values()) rows.sort((a, b) => (b.pullRequest?.sourceUpdatedAt ?? 0) - (a.pullRequest?.sourceUpdatedAt ?? 0) ||
      a.reference.localeCompare(b.reference));
    return out;
  });

  $effect(() => {
    const timer = setInterval(() => { now = Date.now(); }, 60_000);
    return () => clearInterval(timer);
  });

  $effect(() => {
    void reload;
    const generation = connectionCount;
    const workspace = workspaceId;
    if (generation === undefined) return;
    let active = true;
    // watchPages publishes an empty list before reporting a failure; keep the last confirmed list instead.
    let failed = false;
    loadError = '';
    const watcher = watchPages<TrackedPullRequest>(pageSize, (paginationOpts, receive, fail) =>
      client.onUpdate(pullRequestQueries.list, { workspaceId: workspace, paginationOpts }, receive, error => {
        failed = true;
        fail(error);
      }),
    (rows, cursor, waiting) => {
      if (!active || failed) return;
      loadingMore = waiting && rows.length > 0;
      // The first page is still in flight: keep showing the last confirmed list.
      if (waiting && !rows.length) return;
      snapshot = { rows, cursor, generation, at: new Date() };
      loadError = '';
    }, reason => {
      if (!active) return;
      loadingMore = false;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') { snapshot = undefined; onUnauthenticated(); }
      else if (code === 'FORBIDDEN' || code === 'WORKSPACE_UNAVAILABLE') { snapshot = undefined; onWorkspaceUnavailable(); }
      loadError = 'Could not load pull requests.';
    });
    pages = watcher;
    return () => { active = false; watcher.stop(); if (pages === watcher) pages = undefined; };
  });

  function pills(row: TrackedPullRequest): Pill[] {
    if (row.verification !== 'verified') return [{ icon: 'lock', text: 'No live status', tone: 'muted' }];
    const { state, review, checks } = row.pullRequest;
    if (state === 'merged') return [{ icon: 'checkcircle', text: 'Merged', tone: 'accent' }];
    if (state === 'closed') return [{ icon: 'close', text: 'Closed', tone: 'muted' }];
    const out: Pill[] = [];
    if (review === 'changes_requested') out.push({ icon: 'alert', text: 'Changes requested', tone: 'warning' });
    else if (review === 'required') out.push({ icon: 'user', text: 'Review required', tone: 'info' });
    else if (review === 'approved') out.push({ icon: 'checkcircle', text: 'Approved', tone: 'success' });
    if (checks === 'failed') out.push({ icon: 'close', text: 'Checks failing', tone: 'error' });
    else if (checks === 'pending') out.push({ icon: 'clock', text: 'Checks pending', tone: 'muted' });
    else if (checks === 'passed') out.push({ icon: 'check', text: 'Checks passing', tone: 'success' });
    return out.length ? out : [{ icon: 'circle', text: 'Open', tone: 'info' }];
  }

  const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  const absolute = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  function freshness(at: number) {
    const minutes = Math.round((at - now) / 60_000);
    if (Math.abs(minutes) < 1) return 'Updated just now';
    if (Math.abs(minutes) < 60) return 'Updated ' + relative.format(minutes, 'minute');
    const hours = Math.round(minutes / 60);
    if (Math.abs(hours) < 24) return 'Updated ' + relative.format(hours, 'hour');
    const days = Math.round(hours / 24);
    return Math.abs(days) < 30 ? 'Updated ' + relative.format(days, 'day') : 'Updated ' + absolute.format(at);
  }

  function githubHref(row: TrackedPullRequest) {
    try {
      const url = new URL(row.canonicalUrl ?? '');
      return url.origin === 'https://github.com' && !url.username && !url.password ? url.href : undefined;
    } catch { return undefined; }
  }

  function openTask(row: TrackedPullRequest) {
    if (!disabled) onOpenTask(row.task.publicId);
  }
</script>

<section class="prs" aria-label="Pull requests">
  <PageHeader eyebrow="Workspace" title="Pull requests" subtitle="Review, check and merge status for PRs linked to your tasks" />

  {#if snapshot && !current}
    <p class="caption" role="status">Last confirmed <time datetime={snapshot.at.toISOString()}>{snapshot.at.toLocaleString()}</time>.
      {#if connectionCount === undefined}Offline.{:else if !loadError}Checking for updates…{/if}</p>
  {/if}
  {#if loadError}
    <div class="problem" role="alert">
      <Icon name="alert" /><span>{loadError}</span>
      <button class="ghost" disabled={disabled || connectionCount === undefined} onclick={() => reload++}>Retry</button>
    </div>
  {/if}

  {#if !snapshot}
    {#if !loadError}
      <p class="empty" role="status">{connectionCount === undefined ? 'Offline. Pull requests load when you reconnect.' : 'Loading pull requests…'}</p>
    {/if}
  {:else if !snapshot.rows.length}
    <Panel label="No tracked pull requests">
      <div class="emptystate">
        <span class="emptyicon"><Icon name="github" size={22} /></span>
        <h2>No pull requests tracked yet</h2>
        <p>To track a pull request, open a task and add its GitHub pull request link in the task details.
          Connect GitHub in Settings to see live review, check and merge status here.</p>
      </div>
    </Panel>
  {:else}
    <div class="stack">
      {#each groups as group (group.key)}
        {@const rows = grouped.get(group.key) ?? []}
        {#if rows.length}
          <Panel title={group.title} subtitle={group.subtitle} count={rows.length}>
            <ul class="rows">
              {#each rows as row (row.publicId)}
                {@const href = githubHref(row)}
                <li class="row">
                  <span class="mark"><Icon name="github" /></span>
                  <div class="main">
                    <p class="title">{row.label || row.reference}</p>
                    <p class="meta">
                      <span class="ref">{row.reference}</span>
                      {#if row.pullRequest}
                        <span aria-hidden="true">·</span>
                        <time datetime={new Date(row.pullRequest.sourceUpdatedAt).toISOString()}
                          title={absolute.format(row.pullRequest.sourceUpdatedAt)}>{freshness(row.pullRequest.sourceUpdatedAt)}</time>
                      {/if}
                      <span aria-hidden="true">·</span>
                      <span class="task">Task: {row.task.title} <span class="sr">({taskStatuses[row.task.status] ?? row.task.status})</span></span>
                    </p>
                    <ul class="pills" aria-label="Status">
                      {#each pills(row) as pill (pill.text)}
                        <li class="pill" data-tone={pill.tone}><Icon name={pill.icon} />{pill.text}</li>
                      {/each}
                    </ul>
                  </div>
                  <div class="actions">
                    <button class="ghost" disabled={disabled} aria-label={'Open task ' + row.task.title} onclick={() => openTask(row)}>
                      <Icon name="list" /><span>Open task</span></button>
                    {#if href}
                      <a class="ghost iconlink" {href} target="_blank" rel="noopener noreferrer"
                        aria-label={'Open ' + row.reference + ' on GitHub (opens in a new tab)'}><Icon name="link" /><span class="wide">GitHub</span></a>
                    {/if}
                  </div>
                </li>
              {/each}
            </ul>
          </Panel>
        {/if}
      {/each}
    </div>
    {#if snapshot.cursor}
      <div class="more">
        <button class="ghost" disabled={disabled || !current || loadingMore} onclick={() => pages?.loadMore()}>
          {loadingMore ? 'Loading more…' : 'Load more pull requests'}</button>
      </div>
    {/if}
  {/if}
</section>

<style>
  .prs {color:var(--planner-text);container-type:inline-size}
  .caption {margin:0 0 12px;color:var(--planner-text-muted);font-size:12px}
  .empty {margin:0;padding:16px;color:var(--planner-text-muted);font-size:13px}
  .problem {display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin:0 0 12px;padding:10px 12px;font-size:12.5px;border-radius:8px;
    border:1px solid color-mix(in srgb,var(--planner-error) 40%,var(--planner-border));color:var(--planner-text)}
  .problem :global(.k-icon) {color:var(--planner-error);inline-size:16px;block-size:16px}
  .sr {position:absolute;inline-size:1px;block-size:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
  ul {margin:0;padding:0;list-style:none}
  .stack {display:grid;gap:17px}

  .ghost {box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-block-size:32px;padding:5px 10px;
    border:1px solid var(--planner-border);border-radius:6px;background:transparent;color:var(--planner-text-secondary);
    font:inherit;font-size:12px;font-weight:550;text-decoration:none;white-space:nowrap;cursor:pointer}
  .ghost:disabled {cursor:default;color:var(--planner-text-muted);background:var(--planner-surface-disabled)}
  .ghost:focus-visible {outline:2px solid var(--planner-focus);outline-offset:2px}
  .ghost :global(.k-icon) {inline-size:15px;block-size:15px}
  @media (hover:hover) {.ghost:not(:disabled):hover {background:var(--planner-hover);color:var(--planner-text)}}

  .row {display:flex;gap:11px;align-items:flex-start;padding:12px 15px;border-block-end:1px solid var(--planner-border)}
  .row:last-child {border-block-end:0}
  .mark {display:grid;place-items:center;flex:none;inline-size:30px;block-size:30px;border-radius:8px;
    background:var(--planner-hover);color:var(--planner-text-secondary)}
  .main {flex:1;min-inline-size:0}
  .title {margin:0;font-size:13.5px;font-weight:580;line-height:1.4;overflow-wrap:anywhere}
  .meta {display:flex;flex-wrap:wrap;align-items:center;gap:5px;margin:2px 0 0;color:var(--planner-text-muted);font-size:11.5px}
  .ref {font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--planner-text-secondary)}
  .task {overflow-wrap:anywhere}
  .pills {display:flex;flex-wrap:wrap;gap:5px;margin-block-start:7px}
  .pill {display:inline-flex;align-items:center;gap:4px;padding:2px 7px 2px 5px;border-radius:999px;font-size:11.5px;font-weight:560;
    border:1px solid color-mix(in srgb,var(--tone) 38%,var(--planner-border));background:color-mix(in srgb,var(--tone) 10%,var(--planner-surface));
    color:var(--tone);--tone:var(--planner-text-secondary)}
  .pill :global(.k-icon) {inline-size:13px;block-size:13px}
  .pill[data-tone='error'] {--tone:var(--planner-error)}
  .pill[data-tone='warning'] {--tone:var(--planner-warning)}
  .pill[data-tone='info'] {--tone:var(--planner-info)}
  .pill[data-tone='success'] {--tone:var(--planner-success)}
  .pill[data-tone='accent'] {--tone:var(--planner-accent)}
  .pill[data-tone='muted'] {--tone:var(--planner-text-muted)}
  .actions {display:flex;flex:none;align-items:center;gap:6px}

  .emptystate {display:grid;justify-items:center;gap:6px;padding:34px 20px;text-align:center}
  .emptyicon {display:grid;place-items:center;inline-size:44px;block-size:44px;border-radius:11px;
    background:var(--planner-surface-active);color:var(--planner-accent)}
  .emptystate h2 {margin:6px 0 0;font-size:15px;font-weight:640}
  .emptystate p {margin:0;max-inline-size:34rem;color:var(--planner-text-secondary);font-size:13px;line-height:1.5}
  .more {display:flex;justify-content:center;margin-block-start:14px}

  @media (max-width:50rem) {
    .row {flex-wrap:wrap;padding:13px}
    .actions {box-sizing:border-box;inline-size:100%;min-inline-size:0;padding-inline-start:41px}
    .ghost {min-block-size:44px;min-inline-size:44px;padding:8px 12px;font-size:13px}
    .actions .ghost:first-child {flex:1}
    .wide {display:none}
    .title {font-size:14px}
  }
</style>
