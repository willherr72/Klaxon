<script lang="ts">
  import { destinations } from '../planner-route';
  import { routeLabels } from '../planner-shell/routes';

  type TaskView = 'today' | 'upcoming' | 'waiting';
  let { view, onNavigate }: { view: TaskView; onNavigate: (href: string) => void } = $props();

  const views: readonly TaskView[] = ['today', 'upcoming', 'waiting'];
  const links = views.map(id => ({ id, href: destinations.find(destination => destination.id === id)!.href }));

  // Plain clicks go through the planner's navigation guards; modified clicks keep the browser's own behavior.
  function follow(event: MouseEvent, href: string) {
    if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    onNavigate(href);
  }
</script>

<nav class="task-tabs" aria-label="Tasks">
  {#each links as link (link.id)}
    <a href={link.href} aria-current={link.id === view ? 'page' : undefined} onclick={event => follow(event, link.href)}>
      {routeLabels[link.id]}</a>
  {/each}
</nav>

<style>
  .task-tabs {display:inline-flex;gap:2px;margin:0 0 14px;padding:3px;border:1px solid var(--planner-border);border-radius:9px;
    background:var(--planner-surface)}
  a {display:inline-flex;align-items:center;min-block-size:30px;padding:0 14px;border-radius:6px;color:var(--planner-text-secondary);
    font-size:13px;font-weight:550;text-decoration:none}
  a[aria-current='page'] {background:var(--planner-surface-active);color:var(--planner-text);box-shadow:var(--planner-shadow-sm, none)}
  a:focus-visible {outline:2px solid var(--planner-focus);outline-offset:1px}
  @media (hover:hover) {a:not([aria-current='page']):hover {background:var(--planner-hover);color:var(--planner-text)}}
  @media (max-width:50rem) {
    .task-tabs {display:flex}
    a {flex:1;justify-content:center;min-block-size:44px}
  }
</style>
