<script lang="ts">
  let { tasks }: { tasks: { taskPublicId: string; taskTitle: string }[] } = $props();
</script>

<h3 class="calendar-grouphead">Keep scheduled time</h3>
<p class="calendar-muted calendar-caption">Applying the plan clears the review flag for each task listed here.</p>
<ul class="calendar-plan-list" aria-label="Tasks keeping their scheduled time">
  {#each tasks as task (task.taskPublicId)}
    <li data-action="keep">{task.taskTitle}</li>
  {/each}
</ul>
