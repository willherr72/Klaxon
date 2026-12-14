<script lang="ts">
  import { errorCode } from '../contracts';
  import Icon from '../ui/Icon.svelte';
  import { watchQuery } from '../watch-query';
  import TaskDetailPanel from './TaskDetailPanel.svelte';
  import { detailApi, type DetailProps, type TaskDetail } from './detail-contract';
  import './task-detail.css';

  let { client, workspaceId, publicId, connectionCount, disabled, onClose, onUnauthenticated, ...rest }: DetailProps = $props();
  let confirmed = $state.raw<{ task: TaskDetail; at: Date; connectionCount: number } | null>();
  let readFailed = $state(false);
  let retryRead: () => void;

  $effect(() => {
    const source = client;
    const args = { workspaceId, publicId, ...(rest.showWorkstreams && { includeProjectWorkstreams: true }) };
    let stop: (() => void) | undefined;
    confirmed = undefined;
    readFailed = false;
    function watch() {
      stop?.();
      let active = true;
      const unsubscribe = watchQuery(source, detailApi.task, args, task => {
        if (!active) return;
        readFailed = false;
        confirmed = task && { task, at: new Date(), connectionCount: source.connectionState().connectionCount };
      }, error => {
        if (!active) return;
        const code = errorCode(error);
        if (code === 'UNAUTHENTICATED') onUnauthenticated?.();
        if (code === 'UNAUTHENTICATED' || code === 'WORKSPACE_UNAVAILABLE' || code === 'FORBIDDEN' || code === 'NOT_FOUND') {
          confirmed = undefined;
        }
        readFailed = true;
      });
      stop = () => { active = false; unsubscribe(); };
    }
    retryRead = watch;
    watch();
    return () => stop?.();
  });
</script>

{#if readFailed}
  <div class="task-detail-notice">
    <p role="alert">Could not load task details.</p>
    <button type="button" onclick={() => retryRead()} {disabled}>Retry loading task</button>
  </div>
{/if}
{#if confirmed}
  {#key [client, workspaceId, publicId]}
    <TaskDetailPanel {client} {workspaceId} {publicId} {onClose} {onUnauthenticated} {...rest}
      confirmedTask={confirmed.task} confirmedAt={confirmed.at} checking={confirmed.connectionCount !== connectionCount}
      disabled={disabled || readFailed || confirmed.connectionCount !== connectionCount} />
  {/key}
{:else}
  <div class="task-detail-editor">
    <header class="task-detail-heading">
      <h2>Task details</h2>
      <button type="button" class="task-detail-close" aria-label="Close task" title="Close task" onclick={onClose}><Icon name="close" /></button>
    </header>
    {#if !readFailed}
      <p class="task-detail-empty" role="status">{confirmed === null ? 'This task is no longer available.' : 'Loading task…'}</p>
    {/if}
  </div>
{/if}
