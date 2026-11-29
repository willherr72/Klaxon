<script lang="ts">
  let { tasks }: { tasks: { taskPublicId: string; taskTitle: string }[] } = $props();
</script>

<h4>Keep scheduled time</h4>
<p>Applying the plan clears the review flag for each task listed here.</p>
<ul aria-label="Tasks keeping their scheduled time">
  {#each tasks as task (task.taskPublicId)}
    <li>{task.taskTitle}</li>
  {/each}
</ul>
