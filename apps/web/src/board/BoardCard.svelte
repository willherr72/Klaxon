<script lang="ts">
  import { hasVisibleTags } from '../tags/tags.svelte';
  import QuickButton from '../quick-edit/QuickButton.svelte';
  import TagChips from '../tags/TagChips.svelte';
  import Icon from '../ui/Icon.svelte';
  import { taskOrigin } from '../ui/task-origin';
  import { formatMinutes, priorityChips, spokenMinutes, type BoardTask } from './board-contract';

  let { task, busy = false, disabled = false, deadlineLabel, timeLabel, carryLabel, onToggle, onOpen, onDragStart, onDragEnd }: {
    task: BoardTask; busy?: boolean; disabled?: boolean;
    /** Formatted deadline in the planner's time zone, when the task has one. */
    deadlineLabel?: string;
    /** Start of the task's time block on the shown day. */
    timeLabel?: string;
    /** Why the task is in today's column without being planned for it ("From Mon", "Follow up"). */
    carryLabel?: string;
    onToggle: (task: BoardTask) => void; onOpen: (publicId: string) => void;
    onDragStart?: (event: DragEvent, task: BoardTask) => void; onDragEnd?: () => void;
  } = $props();

  const done = $derived(task.status === 'done');
  const origin = $derived(task.reference ? undefined : taskOrigin(task.origin, task.originProvider));
  const priority = $derived(done ? undefined : priorityChips[task.priority]);
  const status = $derived(task.status === 'in_progress' ? 'In progress' : task.status === 'waiting'
    ? (task.waitingPerson ? `Waiting on ${task.waitingPerson}` : 'Waiting') : undefined);
</script>

<article class="board-card" class:board-card-done={done} data-task={task.publicId} data-quick-task={busy ? undefined : task.publicId}
  draggable={!disabled && !done && Boolean(onDragStart)}
  ondragstart={event => onDragStart?.(event, task)} ondragend={() => onDragEnd?.()}>
  <div class="board-card-row">
    <button class="board-check" class:board-check-on={done} disabled={disabled || busy}
      aria-label={done ? `Mark “${task.title}” not done` : `Mark “${task.title}” done`}
      onclick={() => onToggle(task)}>{#if done}<Icon name="check" size={11} />{/if}</button>
    <button class="board-card-title" onclick={() => onOpen(task.publicId)}>{task.title}</button>
    {#if task.estimateMinutes}
      <span class="board-duration"><span aria-hidden="true">{formatMinutes(task.estimateMinutes)}</span><span
        class="board-sr">, estimated {spokenMinutes(task.estimateMinutes)}</span></span>
    {/if}
    <QuickButton title={task.title} disabled={disabled || busy} />
  </div>
  {#if timeLabel || carryLabel || task.reference || origin || priority || status || deadlineLabel || task.repeats || hasVisibleTags(task.tags)}
    <div class="board-card-meta">
      {#if timeLabel}<span class="board-meta-item board-meta-time"><span class="board-sr">Scheduled </span>{timeLabel}</span>{/if}
      {#if carryLabel}<span class="board-meta-item board-meta-carry">{carryLabel}</span>{/if}
      {#if task.reference}
        <a class="board-badge" data-provider={task.reference.provider} href={task.reference.url} target="_blank" rel="noopener noreferrer"
          aria-label={`${task.reference.label} on ${task.reference.provider === 'linear' ? 'Linear' : 'GitHub'} (opens in a new tab)`}>{task.reference.label}</a>
      {:else if origin}
        <span class="board-badge" data-provider={task.originProvider ?? task.origin?.kind}>{origin.label}</span>
      {/if}
      {#if priority}<span class="board-priority" data-priority={task.priority}><span aria-hidden="true">{priority.label}</span><span
        class="board-sr">{priority.spoken}</span></span>{/if}
      {#if deadlineLabel}<span class="board-meta-item"><Icon name="flag" size={12} /><span class="board-sr">Due </span>{deadlineLabel}</span>{/if}
      {#if status}<span class="board-meta-item" data-status={task.status}>{status}</span>{/if}
      {#if task.repeats}<span class="board-meta-item">Repeats</span>{/if}
      <TagChips tags={task.tags} />
    </div>
  {/if}
</article>
