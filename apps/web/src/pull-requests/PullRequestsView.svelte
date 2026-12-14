<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { taskStatuses, errorCode } from '../contracts';
  import { watchPages } from '../watch-pages';
  import AutoLoadMore from '../ui/AutoLoadMore.svelte';
  import Icon from '../ui/Icon.svelte';
  import Panel from '../ui/Panel.svelte';
  import { untrack } from 'svelte';
  import { pullRequestLane, pullRequestLanes, pullRequestQueries, refreshNow, type PullRequestLane, type TrackedPullRequest } from './contract';

  let { client, workspaceId, connectionCount, disabled = false, onOpenTask, onUnauthenticated, onWorkspaceUnavailable }: {
    client: ConvexClient; workspaceId: string; connectionCount: number | undefined; disabled?: boolean;
    onOpenTask: (id: string) => void; onUnauthenticated: () => void; onWorkspaceUnavailable: () => void;
  } = $props();

  type Fact = { mark?: string; text: string; tone?: 'ok' | 'run' | 'bad' | 'warn' };
  type Snapshot = { rows: TrackedPullRequest[]; cursor: string | null; generation: number; at: Date };

  const pageSize = 50;

  // Pull requests are only checked when someone looks: opening the page, coming back to the app and the
  // Refresh button each ask GitHub for every tracked pull request, one batched read per repository.
  // The backend reads a repository at most once a minute, so repeats are cheap.
  let refreshing = $state(false);
  let refreshNote = $state('');
  /** An automatic check is on its way to GitHub; the status line says so. */
  let checking = $state(false);
  /** When GitHub was last asked, and whether the last automatic ask failed. */
  let checkedAt = $state<number>();
  let checkFailed = $state(false);
  async function refresh(manual: boolean) {
    if (refreshing || connectionCount === undefined || (manual && disabled)) return;
    refreshing = true;
    checking = !manual;
    if (manual) refreshNote = '';
    try {
      const result = await client.mutation(refreshNow, { workspaceId });
      // Nothing was asked when no repository is connected, so there is no check to report.
      if (result.repositories || result.recent) {
        checkedAt = Date.now();
        now = checkedAt;
      }
      checkFailed = false;
      if (!manual) return;
      refreshNote = result.repositories || result.recent
        ? 'Asked GitHub for updates. Changes appear here as they arrive.'
        : 'No connected GitHub repositories to check.';
    } catch (reason) {
      if (errorCode(reason) === 'UNAUTHENTICATED') onUnauthenticated();
      else if (manual) refreshNote = 'Could not ask GitHub for updates. Try again in a moment.';
      else checkFailed = true;
    } finally {
      refreshing = false;
      checking = false;
    }
  }
  $effect(() => {
    const online = connectionCount !== undefined;
    void workspaceId;
    if (online) untrack(() => void refresh(false));
  });
  $effect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') void refresh(false); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  });
  const lists: { key: 'unverified' | 'finished'; title: string; subtitle: string }[] = [
    { key: 'unverified', title: 'No live status', subtitle: 'Connect GitHub with access to these repositories in Settings to see their status' },
    { key: 'finished', title: 'Recently merged or closed', subtitle: 'Linked tasks stay open until you complete them' },
  ];
  // Lane order and wording follow the approved Pull requests mockup.
  const laneRules = ['Merging — has the mergify-queue label', 'Approved — human approval, no open change requests',
    'In review — a comment or review from another human', 'In progress — everything else'];

  let snapshot = $state.raw<Snapshot>();
  let loadingMore = $state(false);
  let loadError = $state('');
  let reload = $state(0);
  let now = $state(Date.now());
  const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  /** The quiet line beside Refresh: an automatic check under way, or when GitHub was last asked. */
  const checkLine = $derived(checking ? 'Checking GitHub…' : checkFailed ? 'Could not check GitHub'
    : checkedAt === undefined ? '' : now - checkedAt < 60_000 ? 'Checked just now' : `Updated ${clock.format(checkedAt)}`);
  /** Repository shown, or undefined for all of them. */
  let repository = $state<string>();
  let showRules = $state(false);
  let pages: ReturnType<typeof watchPages<TrackedPullRequest>> | undefined;

  const current = $derived(!!snapshot && !loadError && connectionCount !== undefined && snapshot.generation === connectionCount);
  const newestFirst = (a: TrackedPullRequest, b: TrackedPullRequest) =>
    (b.pullRequest?.sourceUpdatedAt ?? 0) - (a.pullRequest?.sourceUpdatedAt ?? 0) || a.reference.localeCompare(b.reference);
  const repositories = $derived([...new Set((snapshot?.rows ?? []).map(row => row.repository))].sort((a, b) => a.localeCompare(b)));
  // A repository that leaves the list (its last PR was unlinked) falls back to all repositories.
  const shownRepository = $derived(repository && repositories.includes(repository) ? repository : undefined);
  const grouped = $derived.by(() => {
    const out = new Map<PullRequestLane | 'unverified' | 'finished', TrackedPullRequest[]>(
      [...pullRequestLanes.map(lane => lane.key), 'unverified' as const, 'finished' as const].map(key => [key, []]));
    for (const row of snapshot?.rows ?? []) {
      if (shownRepository && row.repository !== shownRepository) continue;
      const key = pullRequestLane(row) ?? (row.verification === 'verified' ? 'finished' : 'unverified');
      out.get(key)!.push(row);
    }
    for (const rows of out.values()) rows.sort(newestFirst);
    return out;
  });
  const openCount = $derived(pullRequestLanes.reduce((sum, lane) => sum + (grouped.get(lane.key)?.length ?? 0), 0));
  const attentionCount = $derived(pullRequestLanes.flatMap(lane => grouped.get(lane.key) ?? []).filter(row =>
    row.pullRequest?.followUp === 'changes_requested' || row.pullRequest?.followUp === 'checks_failed').length);
  const summary = $derived(!snapshot?.rows.length ? '' : `${openCount} open${attentionCount ? ` · ${attentionCount} need${attentionCount === 1 ? 's' : ''} attention` : ''}`);
  const shortName = (name: string) => name.slice(name.indexOf('/') + 1);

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

  /** The card's one-line status facts: checks, then review, as the mockup lists them. */
  function facts(row: TrackedPullRequest, lane: PullRequestLane): Fact[] {
    if (row.verification !== 'verified') return [];
    const { review, checks } = row.pullRequest;
    const out: Fact[] = [];
    if (checks === 'passed') out.push({ mark: '✓', text: 'Checks pass', tone: 'ok' });
    else if (checks === 'pending') out.push({ mark: '●', text: lane === 'merging' ? 'Queue checks running' : 'Checks running', tone: 'run' });
    else if (checks === 'failed') out.push({ mark: '✗', text: 'Checks failing', tone: 'bad' });
    if (review === 'changes_requested') out.push({ text: 'Changes requested', tone: 'bad' });
    else if (lane === 'merging') out.push({ text: review === 'approved' ? 'Approved · in merge queue' : 'In merge queue', tone: 'ok' });
    else if (review === 'approved') out.push({ text: 'Approved', tone: 'ok' });
    else if (lane === 'review') out.push({ text: 'Feedback from a reviewer' });
    else if (review === 'required') out.push({ text: 'Review required', tone: 'warn' });
    else out.push({ text: 'No reviews yet' });
    return out;
  }

  const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  const absolute = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  function freshness(at: number) {
    const minutes = Math.round((at - now) / 60_000);
    if (Math.abs(minutes) < 1) return 'updated just now';
    if (Math.abs(minutes) < 60) return 'updated ' + relative.format(minutes, 'minute');
    const hours = Math.round(minutes / 60);
    if (Math.abs(hours) < 24) return 'updated ' + relative.format(hours, 'hour');
    const days = Math.round(hours / 24);
    return Math.abs(days) < 30 ? 'updated ' + relative.format(days, 'day') : 'updated ' + absolute.format(at);
  }

  function githubHref(row: TrackedPullRequest) {
    try {
      const url = new URL(row.canonicalUrl ?? '');
      return url.origin === 'https://github.com' && !url.username && !url.password ? url.href : undefined;
    } catch { return undefined; }
  }

  /** GitHub blocks nothing here, but browsers block bursts of new tabs; the first always opens. */
  function openAll(rows: TrackedPullRequest[]) {
    for (const row of rows) {
      const href = githubHref(row);
      if (href) window.open(href, '_blank', 'noopener,noreferrer');
    }
  }

  function openTask(row: TrackedPullRequest) {
    if (!disabled) onOpenTask(row.task.publicId);
  }
</script>

<section class="prs" aria-label="Pull requests">
  <header class="head">
    <h1>Pull requests</h1>
    {#if summary}<span class="summary">{summary}</span>{/if}
    <span class="spacer"></span>
    <span class="checked" role="status" aria-live="polite">{#if checkLine}{#if checkedAt !== undefined && !checking && !checkFailed}<time
      datetime={new Date(checkedAt).toISOString()}>{checkLine}</time>{:else}{checkLine}{/if}{/if}</span>
    {#if repositories.length > 1}
      <div class="chips" role="group" aria-label="Repository filter">
        <button class="chip" aria-pressed={!shownRepository} onclick={() => { repository = undefined; }}>All repositories</button>
        {#each repositories as name (name)}
          <button class="chip" aria-pressed={shownRepository === name} onclick={() => { repository = name; }}>{shortName(name)}</button>
        {/each}
      </div>
    {/if}
    <button class="sm" disabled={disabled || refreshing || connectionCount === undefined}
      onclick={() => refresh(true)}>{refreshing ? 'Refreshing…' : 'Refresh'}</button>
    {#if snapshot?.rows.length}
      <button class="sm" aria-expanded={showRules} aria-controls="pr-lane-rules" onclick={() => { showRules = !showRules; }}>Lane rules</button>
    {/if}
  </header>
  {#if showRules}
    <div class="rules" id="pr-lane-rules">
      <strong>Checked in this order, imported from MergeLane:</strong>
      <ol>{#each laneRules as rule (rule)}<li>{rule}</li>{/each}</ol>
      <span class="rulesnote">Bots and your own comments don't count.</span>
    </div>
  {/if}

  {#if refreshNote}<p class="caption" role="status">{refreshNote}</p>{/if}
  {#if snapshot && !current}
    <p class="caption" role="status">Last confirmed <time datetime={snapshot.at.toISOString()}>{snapshot.at.toLocaleString()}</time>.
      {#if connectionCount === undefined}Offline.{:else if !loadError}Checking for updates…{/if}</p>
  {/if}
  {#if loadError}
    <div class="problem" role="alert">
      <Icon name="alert" /><span>{loadError}</span>
      <button class="sm" disabled={disabled || connectionCount === undefined} onclick={() => reload++}>Retry</button>
    </div>
  {/if}

  {#if !snapshot}
    {#if !loadError}
      <p class="empty" role="status">{connectionCount === undefined ? 'Offline. Pull requests load when you reconnect.' : 'Loading pull requests…'}</p>
    {/if}
  {:else if !snapshot.rows.length}
    <Panel label="No tracked pull requests">
      <div class="emptystate">
        <span class="emptyicon"><Icon name="pullrequest" size={22} /></span>
        <h2>No pull requests tracked yet</h2>
        <p>To track a pull request, open a task and add its GitHub pull request link in the task details.
          Connect GitHub in Settings to see live review, check and merge status here.</p>
      </div>
    </Panel>
  {:else}
    {#if openCount || shownRepository}
      <div class="lanes">
        {#each pullRequestLanes as lane (lane.key)}
          {@const rows = grouped.get(lane.key) ?? []}
          <section class="tray" data-lane={lane.key} aria-labelledby={'lane-' + lane.key}>
            <header class="trayhead">
              <span class="lanedot" aria-hidden="true"></span>
              <h2 id={'lane-' + lane.key}>{lane.title}</h2>
              <span class="count" aria-label={rows.length + (rows.length === 1 ? ' pull request' : ' pull requests')}>{rows.length}</span>
              <span class="spacer"></span>
              {#if rows.filter(githubHref).length > 1}
                <button class="sm openall" aria-label={`Open all ${rows.length} pull requests in ${lane.title} on GitHub`}
                  onclick={() => openAll(rows)}>Open all</button>
              {/if}
            </header>
            <p class="hint">{lane.hint}</p>
            {#if rows.length}
              <ul class="cards">
                {#each rows as row (row.publicId)}
                  {@const href = githubHref(row)}
                  <li class="card">
                    <p class="repo">
                      <span>{shortName(row.repository)} #{row.number}</span>
                      {#if row.pullRequest}
                        <span aria-hidden="true">·</span>
                        <span>{row.pullRequest.draft ? 'draft · ' : ''}<time datetime={new Date(row.pullRequest.sourceUpdatedAt).toISOString()}
                          title={absolute.format(row.pullRequest.sourceUpdatedAt)}>{freshness(row.pullRequest.sourceUpdatedAt)}</time></span>
                      {/if}
                    </p>
                    {#if href}
                      <a class="title" {href} target="_blank" rel="noopener noreferrer">{row.label || row.task.title}</a>
                    {:else}
                      <p class="title">{row.label || row.task.title}</p>
                    {/if}
                    <ul class="facts" aria-label="Status">
                      {#each facts(row, lane.key) as fact (fact.text)}
                        <li data-tone={fact.tone}>{#if fact.mark}<span class="factmark" aria-hidden="true">{fact.mark}</span>{/if}{fact.text}</li>
                      {/each}
                    </ul>
                    <div class="actions">
                      <button class="taskchip" data-quick-task={row.task.publicId} disabled={disabled} aria-label={'Open task ' + row.task.title}
                        onclick={() => openTask(row)}><span>Task: {row.task.title}</span></button>
                      <span class="spacer"></span>
                      {#if href}
                        <a class="sm" {href} target="_blank" rel="noopener noreferrer"
                          aria-label={'Open ' + row.reference + ' on GitHub (opens in a new tab)'}>Open</a>
                      {/if}
                    </div>
                  </li>
                {/each}
              </ul>
            {:else}
              <p class="laneempty">Nothing here</p>
            {/if}
          </section>
        {/each}
      </div>
    {/if}
    {#each lists as group (group.key)}
      {@const rows = grouped.get(group.key) ?? []}
      {#if rows.length}
        <section class="recent" aria-labelledby={'list-' + group.key}>
          <div class="recenthead">
            <h2 id={'list-' + group.key}>{group.title}</h2>
            <span class="hint">{group.subtitle}</span>
          </div>
          <ul class="rows">
            {#each rows as row (row.publicId)}
              {@const href = githubHref(row)}
              {@const state = row.pullRequest?.state}
              <li class="row">
                <span class="state" data-tone={state === 'merged' ? 'ok' : state === 'closed' ? 'warn' : undefined}>{state === 'merged'
                  ? 'Merged' : state === 'closed' ? 'Closed' : 'No status'}</span>
                <span class="rowrepo">{shortName(row.repository)} #{row.number}</span>
                <span class="rowtitle">
                  {#if href}
                    <a class="title" {href} target="_blank" rel="noopener noreferrer"
                      aria-label={`${row.label || row.reference}, open ${row.reference} on GitHub (opens in a new tab)`}>{row.label || row.reference}</a>
                  {:else}
                    <span class="title">{row.label || row.reference}</span>
                  {/if}
                  <button class="taskchip" data-quick-task={row.task.publicId} disabled={disabled} aria-label={'Open task ' + row.task.title}
                    onclick={() => openTask(row)}><span>Task: {row.task.title} <span class="sr">({taskStatuses[row.task.status] ?? row.task.status})</span></span></button>
                </span>
                {#if row.pullRequest}
                  <time class="when" datetime={new Date(row.pullRequest.sourceUpdatedAt).toISOString()}
                    title={absolute.format(row.pullRequest.sourceUpdatedAt)}>{freshness(row.pullRequest.sourceUpdatedAt)}</time>
                {/if}
              </li>
            {/each}
          </ul>
        </section>
      {/if}
    {/each}
    <!-- The next page loads as the list is scrolled near its end. -->
    <AutoLoadMore more={Boolean(snapshot.cursor)} loading={loadingMore} cursor={snapshot.cursor} disabled={disabled || !current}
      onLoad={() => pages?.loadMore()} />
  {/if}
</section>

<style>
  /* Pull requests, from the approved mockup: lane trays of compact cards, then a plain list of finished work. */
  .prs {--tray:light-dark(#eef0f3,#191b20);--merge:light-dark(#5b4bc4,#b3a6f5);
    --shadow:var(--planner-card-shadow, 0 0 0 1px light-dark(rgb(16 24 40 / 0.05), rgb(255 255 255 / 0.06)), 0 1px 3px light-dark(rgb(16 24 40 / 0.1), rgb(0 0 0 / 0.6)));
    --faint:color-mix(in srgb,var(--planner-border) 60%,transparent);
    color:var(--planner-text);font-size:13px;line-height:20px;container-type:inline-size}
  /* Pinned to the start of its chip: left at its place after a long, clipped title, it would hang past the screen's edge
     and let the whole page scroll sideways (seen on Android with a larger system font). */
  .sr {position:absolute;inset-block-start:0;inset-inline-start:0;inline-size:1px;block-size:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
  ul, ol {margin:0;padding:0;list-style:none}
  .spacer {flex:1}

  .head {display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;padding:0 0 10px}
  .prs .head h1 {margin:0;font-size:18px;line-height:28px;font-weight:600;letter-spacing:-.02em}
  .summary {color:var(--planner-text-muted)}
  .chips {display:flex;flex-wrap:wrap;gap:6px}
  .chip {box-sizing:border-box;block-size:28px;min-block-size:28px;padding:0 12px;border:1px solid var(--planner-border);border-radius:14px;
    background:transparent;color:var(--planner-text-secondary);font:inherit;font-weight:500;cursor:pointer}
  .chip[aria-pressed='true'] {border-color:transparent;background:var(--planner-surface-active);color:var(--planner-accent)}
  .sm {box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;block-size:26px;min-block-size:26px;padding:0 10px;
    border:1px solid var(--planner-border);border-radius:6px;background:transparent;color:var(--planner-text);
    font:inherit;font-size:12px;font-weight:500;text-decoration:none;white-space:nowrap;cursor:pointer}
  .sm:disabled {cursor:default;opacity:.55}
  .sm:focus-visible, .chip:focus-visible, .taskchip:focus-visible, .title:focus-visible {outline:2px solid var(--planner-focus);outline-offset:2px}
  @media (hover:hover) {.sm:not(:disabled):hover, .chip:not([aria-pressed='true']):hover {background:var(--planner-hover)}}
  .rules {display:flex;flex-wrap:wrap;gap:6px 18px;margin:0 0 10px;padding:10px 12px;border-radius:8px;background:var(--planner-surface);
    box-shadow:var(--shadow);color:var(--planner-text-secondary);font-size:12px}
  .rules strong {color:var(--planner-text);font-weight:600}
  .rules ol {display:contents;counter-reset:rule}
  .rules li {counter-increment:rule}
  .rules li::before {content:counter(rule) '. '}
  .rulesnote {color:var(--planner-text-muted)}

  .caption {margin:0 0 12px;color:var(--planner-text-muted);font-size:12px}
  .empty {margin:0;padding:16px 0;color:var(--planner-text-muted)}
  .problem {display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin:0 0 12px;padding:10px 12px;font-size:12.5px;border-radius:8px;
    border:1px solid color-mix(in srgb,var(--planner-error) 40%,var(--planner-border));color:var(--planner-text)}
  .problem :global(.k-icon) {color:var(--planner-error);inline-size:16px;block-size:16px}

  .lanes {display:flex;align-items:flex-start;gap:14px;margin-block-end:14px;overflow-x:auto}
  .tray {box-sizing:border-box;flex:1 1 0;min-inline-size:240px;max-inline-size:340px;display:flex;flex-direction:column;padding:8px;border-radius:12px;
    background:var(--tray);--lane:var(--planner-text-muted)}
  .tray[data-lane='review'] {--lane:var(--planner-progress)}
  .tray[data-lane='approved'] {--lane:var(--planner-success)}
  .tray[data-lane='merging'] {--lane:var(--merge)}
  .trayhead {display:flex;align-items:center;gap:8px;min-block-size:36px;padding:0 4px}
  .prs .trayhead h2 {margin:0;font-size:13px;line-height:20px;font-weight:600}
  .lanedot {inline-size:8px;block-size:8px;border-radius:50%;background:var(--lane)}
  .count {color:var(--planner-text-muted);font-size:12px;font-variant-numeric:tabular-nums}
  .openall {block-size:24px;min-block-size:24px;padding:0 8px;font-size:11px}
  .hint {margin:0;padding:0 4px 6px;color:var(--planner-text-muted);font-size:11px;line-height:16px}
  .laneempty {margin:0;padding:16px 8px;color:var(--planner-text-muted);font-size:12px;text-align:center}
  .cards {display:flex;flex-direction:column;gap:8px;padding:4px}
  .card {display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:8px;background:var(--planner-surface);box-shadow:var(--shadow)}
  @media (hover:hover) {.card:hover {background:var(--planner-surface-raised)}}
  .repo {display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:0;color:var(--planner-text-muted);font-size:11px;line-height:16px}
  .title {margin:0;color:var(--planner-text);font-size:14px;line-height:20px;text-decoration:none;overflow-wrap:anywhere}
  @media (hover:hover) {a.title:hover {text-decoration:underline;text-underline-offset:3px}}
  .facts {display:flex;flex-wrap:wrap;gap:4px 10px;color:var(--planner-text-muted);font-size:11px;line-height:16px}
  [data-tone='ok'] {color:var(--planner-success)}
  [data-tone='run'] {color:var(--planner-progress)}
  [data-tone='bad'] {color:var(--planner-error)}
  [data-tone='warn'] {color:var(--planner-warning)}
  .actions {display:flex;align-items:center;gap:6px;min-inline-size:0}
  .factmark {margin-inline-end:.3em}
  .taskchip {position:relative;box-sizing:border-box;display:inline-flex;min-inline-size:0;max-inline-size:100%;block-size:20px;min-block-size:20px;padding:0 6px;border:0;
    border-radius:4px;background:var(--planner-surface-active);color:var(--planner-accent);font:inherit;font-size:11px;font-weight:500;line-height:20px;
    text-align:start;cursor:pointer}
  .taskchip > span {min-inline-size:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .taskchip:disabled {cursor:default;opacity:.7}

  .recent {margin-block-end:14px;border-radius:10px;background:var(--planner-surface);box-shadow:var(--shadow)}
  .recenthead {display:flex;flex-wrap:wrap;align-items:center;gap:2px 8px;padding:10px 12px}
  .prs .recenthead h2 {margin:0;font-size:13px;line-height:20px;font-weight:600}
  .recenthead .hint {padding:0;font-size:12px}
  .row {display:flex;align-items:center;gap:12px;padding:8px 12px;border-block-start:1px solid var(--faint)}
  .state {flex:none;inline-size:56px;color:var(--planner-text-muted);font-size:12px;font-weight:600}
  .rowrepo {flex:none;inline-size:110px;color:var(--planner-text-muted);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .rowtitle {flex:1;min-inline-size:0;display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px}
  .rowtitle .title {font-size:13px}
  .when {flex:none;color:var(--planner-text-muted);font-size:12px}

  .emptystate {display:grid;justify-items:center;gap:6px;padding:34px 20px;text-align:center}
  .emptyicon {display:grid;place-items:center;inline-size:44px;block-size:44px;border-radius:11px;
    background:var(--planner-surface-active);color:var(--planner-accent)}
  .emptystate h2 {margin:6px 0 0;font-size:15px;font-weight:640}
  .emptystate p {margin:0;max-inline-size:34rem;color:var(--planner-text-secondary);font-size:13px;line-height:1.5}
  .checked {color:var(--planner-text-muted);font-size:12px;white-space:nowrap}
  .checked:empty {display:none}

  /* Phones: one tray per row and the phone mockup's sizes. Controls are drawn compact, as designed there (36px buttons),
     with an invisible margin that brings each touch target to 44px. */
  @media (max-width:50rem) {
    .prs {font-size:14px}
    .prs .head h1 {font-size:22px}
    /* Rows of controls sit far enough apart that their touch margins do not overlap. */
    .head {gap:12px;padding-block-end:12px}
    .lanes {flex-direction:column;align-items:stretch;overflow:visible}
    .tray {flex:none;min-inline-size:0;max-inline-size:none}
    .title {font-size:15px;line-height:22px}
    .repo, .facts, .hint {font-size:12px}
    .sm, .chip, .taskchip, a.title {position:relative}
    /* Measured from inside the 1px border, so bordered controls reach one pixel further. */
    .sm::before, .chip::before, .taskchip::before, a.title::before {content:'';position:absolute;inset-inline:0;inset-block:var(--reach)}
    .sm {--reach:-5px;block-size:36px;min-block-size:36px;min-inline-size:56px;padding:0 12px;border-radius:8px;font-size:13px}
    .openall {block-size:36px;min-block-size:36px}
    .chip {--reach:-7px;block-size:32px;min-block-size:32px;min-inline-size:44px;border-radius:16px;font-size:13px}
    .chips {gap:12px 8px}
    .taskchip {--reach:-10px;block-size:24px;min-block-size:24px;min-inline-size:44px;font-size:12px;line-height:24px}
    a.title {--reach:-11px}
    .card {gap:8px}
    .actions {margin-block-start:4px}
    .row {flex-wrap:wrap;gap:6px 12px;padding-block:12px}
    .rowrepo {inline-size:auto;flex:1}
    /* A long task chip wraps under the title: far enough apart that their touch margins do not overlap. */
    .rowtitle {flex-basis:100%;gap:22px 8px}
  }
</style>
