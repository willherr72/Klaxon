<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { untrack } from 'svelte';
  import type { AssignmentDesk } from '../assignment-desk.svelte';
  import { assignmentMessage, type Queue, type Route } from '../automatic-assignment';
  import { nativeInvoke } from '../native-development';
  import { queries, type ProjectSummary } from '../overview/queries';
  import { t3ThreadUrl } from '../task-detail/t3-thread';
  import { watchPages } from '../watch-pages';
  import Icon from '../ui/Icon.svelte';

  let { client, workspaceId, desk, disabled, onOpenTask }: {
    client: ConvexClient; workspaceId: string; desk: AssignmentDesk; disabled: boolean; onOpenTask: (id: string) => void;
  } = $props();

  const initial = untrack(() => desk.settings?.route);
  let projectId = $state(initial?.projectId ?? '');
  let thread = $state(initial?.url ?? '');
  let guidance = $state(initial?.guidance ?? '');
  let share = $state(initial?.captainQuestions === true);
  let projects = $state.raw<ProjectSummary[]>([]);
  let expanded = $state(false);
  let checking = $state(false);
  let error = $state('');
  let captains = $state.raw<{ title: string; url: string }[]>();
  let preview = $state.raw<{ route: Route; result: Queue }>();
  const url = $derived(t3ThreadUrl(thread.trim()));
  const enabled = $derived(Boolean(desk.settings?.enabled));
  const saved = $derived(desk.settings?.route);
  const unchanged = $derived(saved && saved.projectId === projectId && saved.url === url && saved.guidance === guidance.trim());
  const selected = $derived(enabled ? saved : preview && { ...preview.route,
    ...(preview.route.target.captain && { captainQuestions: share }) });
  const result = $derived(enabled ? desk.current : preview?.result);
  const active = $derived(result?.active);
  const summary = $derived(!enabled ? (saved ? 'Paused' : 'Off') : disabled ? 'Offline' :
    desk.notice || result?.hold ? 'Waiting' : active ? (active.confirmed ? 'Assigned' : 'Check delivery') :
    result?.next ? 'Ready' : 'Listening');

  $effect(() => {
    if (!expanded || enabled || disabled) return;
    const pages = watchPages<ProjectSummary>(25, (paginationOpts, receive, fail) =>
      client.onUpdate(queries.projects, { workspaceId, paginationOpts }, receive, fail),
    rows => { projects = rows.filter(row => row.archivedAt === undefined); }, () => { error = 'Could not load projects.'; }, Infinity);
    return pages.stop;
  });

  function edit() {
    preview = undefined;
    error = '';
  }

  async function findCaptains() {
    checking = true;
    edit();
    try {
      captains = await nativeInvoke('t3_captains', {});
    } catch {
      error = 'Could not read local Captains. Check T3 or paste a thread link.';
    } finally {
      checking = false;
    }
  }

  async function check() {
    if (!url || !projectId || checking || disabled) return;
    checking = true;
    edit();
    try {
      const checked = await desk.preview(projectId, url, guidance.trim());
      share = saved?.projectId === projectId && saved.url === url &&
        saved.target.binding === checked.route.target.binding && saved.captainQuestions === true;
      preview = checked;
    } catch (reason) {
      error = reason === 'busy' ? 'Choose an idle top-level thread without questions, background work or PR watches.'
        : reason === 'disabled' ? 'Enable T3 Captains in Labs on this computer.'
        : reason === 'role' ? 'Could not verify the thread role. Check the installed T3 version and local profile.'
        : reason === 'remote' ? 'This thread belongs to another computer.'
        : 'Could not preview. Check your local T3 installation, thread link and connection.';
    } finally {
      checking = false;
    }
  }

  function pause() {
    if (saved) desk.save(saved, false);
    edit();
  }
</script>

<section aria-label="Automatic assignment" class="assignment">
  <div class="line">
    <button type="button" class="toggle" aria-expanded={expanded} onclick={() => expanded = !expanded}>
      <Icon name={expanded ? 'down' : 'right'} size={15} />
      <strong>Automatic assignment</strong>
      <span class:enabled>{summary}</span>
    </button>
    {#if enabled}<button type="button" class="kp-sm" onclick={pause}>Pause</button>{/if}
  </div>
  {#if desk.notice || desk.error}<p role="status" class="attention">{desk.error || desk.notice}</p>{/if}
  {#if enabled && active && !active.confirmed && !desk.notice}
    <p class="attention">Delivery unconfirmed. Check T3 before taking over. This task will stay on hold.</p>
  {/if}
  {#if expanded}
    <div class="body">
      {#if !enabled}
        <p>Choose one project and a dedicated T3 thread on this computer. Klaxon sends one task at a time with fresh context.</p>
        <label>Klaxon project
          <select bind:value={projectId} onchange={edit} disabled={checking || disabled}>
            <option value="">Select a project</option>
            {#each projects as project (project._id)}<option value={project._id}>{project.name}</option>{/each}
          </select>
        </label>
        <div class="line">
          <button type="button" class="kp-sm" disabled={disabled || checking} onclick={findCaptains}>Find local Captains</button>
          {#each captains ?? [] as item (item.url)}
            <button type="button" class="kp-sm" disabled={disabled || checking} aria-pressed={url === item.url}
              onclick={() => { thread = item.url; edit(); }}>{item.title}</button>
          {/each}
        </div>
        {#if captains && !captains.length}
          <p role="status">No local Captains found. In a dedicated T3 thread, use /captain, then search again.</p>
        {/if}
        <label>T3 thread link
          <input type="text" bind:value={thread} oninput={edit} maxlength="4096" disabled={checking || disabled}
            spellcheck="false" placeholder="Paste a local T3 thread link" />
        </label>
        <label>Project guidance <span>Optional · saved on this computer</span>
          <textarea rows="3" bind:value={guidance} oninput={edit} maxlength="4000" disabled={checking || disabled}
            placeholder="Prior designs, reference paths, test commands and boundaries"></textarea>
        </label>
        <p>Use the <strong>t3</strong> tag on Ready tasks with a description and 1–12 open steps. Klaxon uses those steps as acceptance checks and follows your autonomy settings. P1s get the next available turn.</p>
        <div class="line">
          <button type="button" class="kp-sm" disabled={checking || disabled || !url || !projectId} onclick={check}>
            {checking ? 'Checking…' : 'Preview assignment'}
          </button>
          {#if saved && unchanged && !preview}
            <button type="button" class="kp-sm kp-sm-primary" disabled={checking || disabled} onclick={() => saved && desk.save(saved, true)}>Resume</button>
          {/if}
        </div>
        {#if thread.trim() && !url}<p class="attention">Paste a link copied from T3.</p>{/if}
        {#if error}<p role="alert" class="attention">{error}</p>{/if}
      {/if}
      {#if selected}
        <div class="destination">
          <span>{selected.target.captain ? 'T3 Captain' : 'Dedicated thread'} · {selected.target.runtimeMode}</span>
          {#if selected.target.captain}
            <p>A worker does the task, then a separate reviewer checks it. Klaxon waits for both and the Captain’s report before sending more work.</p>
            {#if !enabled}
              <label class="share"><input type="checkbox" bind:checked={share} {disabled} /> Answer Captain questions in Dot</label>
            {/if}
            {#if selected.captainQuestions}
              <p>Klaxon syncs marked design questions and choices. You can answer in Next up or through an app with Captain reply access. Replies use a short-lived local T3 session. Keep approvals and secrets in T3.</p>
            {:else}
              <p>Answer questions in T3.</p>
            {/if}
          {/if}
          <a href={selected.url} rel="noopener noreferrer" target="_blank">{selected.target.title}</a>
        </div>
        {#if active}
          <strong>{active.title}</strong>
          <p>Pause before taking over. Open the task and choose Stop tracking in External links. Stop any running work in T3 separately.</p>
          {#if active.taskPublicId}
            <button type="button" class="kp-sm" {disabled} onclick={() => onOpenTask(active.taskPublicId!)}>Open assigned task</button>
          {/if}
        {:else if result?.hold}
          <p class="attention">{result.hold}</p>
        {:else if result?.next}
          {@const first = result.next}
          <div class="candidate">
            <span>{first.project} · {result.eligible} eligible · {first.reasons.join(' · ')}</span>
            <strong>{first.title}</strong>
            <details>
              <summary>View exact brief</summary>
              <pre>{assignmentMessage(selected.guidance, first, selected.target.captain, selected.captainQuestions)}</pre>
            </details>
          </div>
        {:else if result}
          <p>No eligible task yet. {enabled ? 'Listening for changes.' : 'You can enable this now and add tasks later.'}</p>
        {/if}
        {#each result?.skipped ?? [] as task (task.publicId)}
          <button type="button" class="skipped" {disabled} onclick={() => onOpenTask(task.publicId)}>
            <strong>{task.title}</strong> · {task.reason}
          </button>
        {/each}
        {#if result?.partial}<p class="attention">Partial queue. Klaxon checks the first 20 Ready tasks per priority and a limited number of dependencies.</p>{/if}
        {#if enabled}
          <p>Keep Klaxon and T3 running. Pause stops new assignments and queued replies on this computer. Work already sent continues in T3.</p>
        {:else}
          <p class="attention">Anyone who can edit these tasks can queue work under this thread’s permissions. Use a trusted project and check T3’s permissions first. This also applies to future tasks.</p>
          <button type="button" class="kp-sm kp-sm-primary" disabled={disabled || checking || !!result?.active}
            onclick={() => selected && desk.save(selected, true)}>Enable on this computer</button>
        {/if}
      {/if}
    </div>
  {/if}
</section>

<style>
  .assignment { padding: 5px 12px; border-radius: 10px; background: var(--kp-card); box-shadow: var(--kp-shadow); }
  .line, .toggle { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .toggle { flex: 1; min-block-size: 40px; padding: 0; border: 0; background: none; cursor: pointer; }
  .toggle span { margin-inline-start: auto; }
  .body, label, .destination, .candidate { display: grid; gap: 5px; min-inline-size: 0; overflow-wrap: anywhere; }
  .body { gap: 12px; padding-block: 5px 10px; }
  label { font-size: 13px; font-weight: 500; }
  p, span { margin: 0; font-size: 12px; line-height: 18px; color: var(--planner-text-muted); font-weight: 400; }
  .skipped { text-align: start; padding: 0; border: 0; background: none; font-size: 12px; color: var(--planner-accent); cursor: pointer; }
  .attention { color: var(--planner-warning); }
  a, summary, .enabled { color: var(--planner-accent); }
  summary { cursor: pointer; font-size: 13px; }
  .share { display: flex; gap: 8px; align-items: center; min-block-size: 44px; }
  .share input { accent-color: var(--planner-accent); inline-size: 18px; block-size: 18px; }
  input[type="text"], select, textarea {
    min-inline-size: 0; inline-size: 100%; box-sizing: border-box; padding: 8px;
    border: 1px solid var(--planner-border); border-radius: 7px; background: var(--planner-surface); font-weight: 400;
  }
  textarea { resize: vertical; }
  .destination { border-block-start: 1px solid var(--planner-border); padding-block-start: 10px; }
  .body > button { justify-self: start; }
  pre { white-space: pre-wrap; font: inherit; font-size: 12px; margin: 6px 0; color: var(--planner-text-secondary); }
</style>
