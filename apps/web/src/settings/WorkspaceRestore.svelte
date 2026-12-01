<script lang="ts">
  import { onDestroy } from 'svelte';
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { ConvexError } from 'convex/values';
  import { errorCode } from '../contracts';
  import { recoverDraft } from '../draft-recovery';

  type Selection = { name: string; archive: string; operationId?: string };
  const restoreWorkspace = makeFunctionReference<'mutation', { archive: string; operationId: string },
    { workspacePublicId: string; workspaceId: string }>('backups:restoreWorkspace');
  const errors: Record<string, string> = {
    BACKUP_INVALID: 'Choose a valid Klaxon workspace JSON backup.',
    BACKUP_CHECKSUM: 'The backup checksum does not match its contents.',
    BACKUP_LIMIT: 'The backup exceeds the size or record limit.',
    BACKUP_VERSION: 'This backup version is unsupported.',
    BACKUP_RELATIONSHIP: 'Records in this backup have inconsistent links.',
  };
  let { client, disabled, onUnauthenticated, onStateChange, onWorkspaceLink }: {
    client: ConvexClient; disabled: boolean; onUnauthenticated: () => void;
    onStateChange: (dirty: boolean, uncertain: boolean) => void; onWorkspaceLink: (event: MouseEvent) => void;
  } = $props();
  let selected = $state.raw<Selection>();
  const draft = recoverDraft('workspace-restore', () => selected);
  if (draft) selected = draft;
  let error = $state('');
  let result = $state('');
  let retryDiscarded = $state(false);
  let reading = $state(false);
  let writing = $state(false);
  let alive = true;
  onDestroy(() => { alive = false; });
  $effect(() => onStateChange(reading || Boolean(selected), Boolean(selected?.operationId)));

  async function choose(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || disabled || reading || selected?.operationId) return;
    error = result = '';
    retryDiscarded = false;
    selected = undefined;
    if (file.size > 1280 * 1024) {
      error = 'Choose a workspace backup of 1.25 MiB or less.';
      return;
    }
    reading = true;
    try {
      const archive = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      if (alive) selected = { name: file.name, archive };
    } catch {
      if (alive) error = 'Could not read this file as UTF-8 JSON.';
    } finally {
      if (alive) reading = false;
    }
  }

  async function restore() {
    if (disabled || !selected || writing) return;
    const operationId = selected.operationId ?? crypto.randomUUID();
    selected = { ...selected, operationId };
    writing = true;
    error = '';
    try {
      const copy = await client.mutation(restoreWorkspace, { archive: selected.archive, operationId });
      if (!alive) return;
      result = '?workspace=' + encodeURIComponent(copy.workspacePublicId) + '#/inbox';
      selected = undefined;
    } catch (reason) {
      if (!alive) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') onUnauthenticated();
      else if (code) {
        if (code === 'BACKUP_DATE_CONFLICT' && reason instanceof ConvexError) {
          const { collection, localDate } = reason.data;
          const records = collection === 'dayPlans' ? 'day plans' : 'day notes';
          error = `This backup contains multiple ${records} for ${localDate}. Keep the original file and choose a reconciled backup.`;
        } else if (code === 'BACKUP_TIME_RANGE' && reason instanceof ConvexError) {
          const { collection, index, field } = reason.data;
          error = `The time in ${collection}[${index}].${field} is outside the supported date range. Keep the original file and choose a reconciled backup.`;
        } else {
          error = errors[code] ?? 'The workspace restore was rejected.';
        }
        selected = undefined;
      } else {
        error = 'The restore could not be confirmed. Retry to check the same copy.';
      }
    } finally {
      if (alive) writing = false;
    }
  }
</script>

<div class="k-settings-row restore-row">
  <div class="k-settings-row-text">
    <h3 class="k-settings-title">Restore a workspace</h3>
    <p class="k-settings-desc">Restore into a separate copy. Reminders in the copy stay dormant until you activate them.</p>
  </div>
</div>
<div class="k-settings-body">
  <label>Workspace backup file <input type="file" accept=".json,application/json" onchange={choose}
    disabled={disabled || reading || Boolean(selected?.operationId)} /></label>
  {#if selected}
    <p>{selected.name}</p>
    <div class="k-settings-actions">
      <button class="k-primary" disabled={disabled || writing} onclick={restore}>
        {writing ? 'Restoring…' : selected.operationId ? 'Retry restore' : 'Restore as new workspace'}
      </button>
      {#if !selected.operationId}
        <button onclick={() => { selected = undefined; }}>Cancel restore</button>
      {:else if !writing}
        <button onclick={() => { selected = undefined; error = ''; retryDiscarded = true; }}>Discard restore retry</button>
      {/if}
    </div>
  {/if}
  {#if error}<p role="alert">{error}</p>{/if}
  {#if result}<p role="status">Workspace restored. <a href={result} onclick={onWorkspaceLink}>Open restored workspace</a></p>{/if}
  {#if retryDiscarded}<p role="status">Check Your workspaces for the copy before starting another restore.</p>{/if}
</div>

<style>
  .restore-row { border-block-start: 1px solid var(--planner-border, #e0e2e9); }
  input { max-inline-size: 100%; }
</style>
