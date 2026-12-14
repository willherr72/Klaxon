<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { day } from '../projects/timeline';
  import { projectsApi, type ProjectTask } from '../projects/contracts';
  import { watchPages } from '../watch-pages';
  import Icon from '../ui/Icon.svelte';
  import type { TaskDraft } from './draft';

  let { client, workspaceId, publicId, draft = $bindable(), locked }: {
    client: ConvexClient; workspaceId: string; publicId: string; draft: TaskDraft; locked: boolean;
  } = $props();

  const linked = $derived(draft.timelineEnd === 'due');
  const hasDue = $derived(draft.deadlineType === 'date' ? !!draft.deadlineDate : draft.deadlineType === 'instant' && !!draft.deadlineTime);
  const dueLabel = $derived(!hasDue ? 'No due date' : draft.deadlineType === 'date' ? 'Due ' + day(draft.deadlineDate) : 'Due date');
  const ids = $derived(draft.dependsOn.split('\n').filter(Boolean));
  let choosing = $state(false);
  let search = $state('');
  let tasks = $state.raw<ProjectTask[]>([]);
  let loading = $state(false);
  let failed = $state(false);
  let retry = $state(0);
  const needsTasks = $derived(choosing || ids.length > 0);
  const candidates = $derived(tasks.filter(task => task.publicId !== publicId && !ids.includes(task.publicId)
    && task.status !== 'archived' && task.title.toLowerCase().includes(search.trim().toLowerCase())));

  $effect(() => {
    if (!needsTasks) return;
    const projectId = draft.projectId;
    void retry;
    failed = false;
    const pages = watchPages<ProjectTask>(50, (paginationOpts, receive, fail) =>
      client.onUpdate(projectsApi.tasks, { workspaceId, filter: { kind: 'project', projectId }, paginationOpts }, receive, fail),
    (rows, cursor, pending) => {
      tasks = rows;
      loading = pending || !!cursor;
      if (cursor && !pending) pages.loadMore();
    }, () => { failed = true; });
    return pages.stop;
  });

  function choose(id: string) {
    draft.dependsOn = [...ids, id].join('\n');
    search = '';
    choosing = false;
  }
</script>

<section class="task-detail-section schedule" aria-label="Timeline">
  <fieldset disabled={locked}>
    <div class="line">
      <h3>Timeline</h3>
      <button type="button" class="flag" aria-pressed={draft.milestone} onclick={() => { draft.milestone = !draft.milestone; }}>
        <Icon name="flag" />Milestone
      </button>
    </div>
    <div class="dates">
      <label>Start<input type="date" aria-label="Timeline start" bind:value={draft.timelineStart} /></label>
      <div>
        {#if linked}
          <span>End</span>
          <button type="button" class="due" aria-label="Stop using due date" onclick={() => { draft.timelineEnd = ''; }}>
            <Icon name="link" />{dueLabel}<Icon name="close" />
          </button>
        {:else}
          <label>End<input type="date" aria-label="Timeline end" bind:value={draft.timelineEnd} /></label>
        {/if}
      </div>
    </div>
    {#if hasDue && !linked}
      <button type="button" class="follow" onclick={() => { draft.timelineEnd = 'due'; }}><Icon name="link" />Use due date as end</button>
    {:else if linked && !hasDue}
      <p>Set a due date above or unlink the end.</p>
    {:else if draft.milestone && !draft.timelineEnd && !hasDue}
      <p>A milestone uses the due date, end date or Linear deadline.</p>
    {/if}
    <div class="line">
      <span>Depends on</span>
      <button type="button" class="add" aria-expanded={choosing} disabled={ids.length >= 100}
        onclick={() => { choosing = !choosing; search = ''; }}>
        <Icon name={choosing ? 'close' : 'plus'} />{choosing ? 'Cancel' : 'Add task'}
      </button>
    </div>
    {#each ids as id (id)}
      {@const name = tasks.find(task => task.publicId === id)?.title ?? (loading ? 'Loading task…' : 'Task unavailable in this project')}
      <div class="dependency">
        <Icon name="link" /><span>{name}</span>
        <button type="button" aria-label={'Remove dependency ' + name} onclick={() => { draft.dependsOn = ids.filter(item => item !== id).join('\n'); }}>
          <Icon name="close" />
        </button>
      </div>
    {/each}
    {#if failed}
      <p role="alert">Couldn’t load project tasks. <button type="button" onclick={() => retry++}>Retry</button></p>
    {:else if choosing}
      <input type="search" aria-label="Find a dependency" placeholder="Find a project task" bind:value={search} />
      <div class="choices">
        {#each candidates as task (task.publicId)}
          <button type="button" onclick={() => choose(task.publicId)}>{task.title}</button>
        {/each}
        {#if loading}<p role="status">Loading tasks…</p>{:else if !candidates.length}<p>No matching tasks</p>{/if}
      </div>
    {/if}
  </fieldset>
</section>

<style>
  .schedule { container-type: inline-size; }
  .schedule fieldset { gap: 5px; }
  .line, .dependency { display: flex; align-items: center; gap: 8px; justify-content: space-between; }
  .dates { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  .dates label, .dates > div, .line > span, .schedule p { color: var(--td-secondary); font-size: 0.8125rem; font-weight: 500; min-width: 0; }
  .dates input, .dates button.due { margin-top: 5px; width: 100%; min-height: 40px; padding-inline: 7px; font-size: 0.875rem; }
  .schedule .line button, .schedule button.follow, .schedule .dependency button { min-height: 36px; padding-inline: 6px; border-color: transparent; }
  .schedule button.follow { justify-self: end; }
  .schedule button.follow, .schedule button.add { color: var(--td-accent); }
  .schedule .line button[aria-pressed=true] { background: var(--td-accent); color: var(--td-on-accent); }
  .schedule button.due { color: var(--td-accent); background: var(--td-sunken); border-color: var(--td-accent); }
  .dependency { padding-left: 10px; background: var(--td-sunken); border-radius: var(--td-radius); color: var(--td-secondary); }
  .dependency span { flex: 1; color: var(--td-text); }
  .dependency button { min-width: 40px; }
  .choices { display: grid; max-height: 200px; overflow: auto; }
  .choices button { justify-content: start; text-align: left; border-color: transparent; }
  @container (max-width: 312px) { .dates { grid-template-columns: minmax(0, 1fr); } }
</style>
