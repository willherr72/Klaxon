<script lang="ts">
  import { onDestroy } from 'svelte';
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { errorCode } from '../contracts';
  import { nativeInvoke, nativeSession } from '../native-development';
  import WorkspaceRestore from './WorkspaceRestore.svelte';
  import { fileHash } from './file-hash';

  const exportWorkspace = makeFunctionReference<'query', { workspaceId: string }, { archive: string }>('backups:exportWorkspace');
  let { client, workspaceId, workspacePublicId, disabled, onUnauthenticated, onStateChange, onWorkspaceLink }: {
    client: ConvexClient; workspaceId: string; workspacePublicId: string; disabled: boolean; onUnauthenticated: () => void;
    onStateChange: (dirty: boolean, uncertain: boolean) => void; onWorkspaceLink: (event: MouseEvent) => void;
  } = $props();
  type DownloadDetails = { workspacePublicId: string; requestedAt: string; filename: string; sha256: Promise<string> };
  let stop = $state.raw<(() => void) | undefined>();
  let details = $state.raw<DownloadDetails>();
  const android = nativeSession?.platform === 'android';
  let saving = $state(false);
  let status = $state('');
  let requestNumber = 0;
  let error = $state('');

  function cancel() {
    requestNumber++;
    stop?.();
    stop = undefined;
    saving = false;
  }
  onDestroy(cancel);
  $effect(() => { if (disabled) cancel(); });

  async function saveJson(contents: string, filename: string) {
    if (android) return nativeInvoke<boolean>('android_save_workspace_document', { filename, contents });
    const url = URL.createObjectURL(new Blob([contents], { type: 'application/json;charset=utf-8' }));
    try {
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 0);
    }
    return true;
  }

  async function saveDetails({ workspacePublicId, requestedAt, filename }: DownloadDetails, sha256: string) {
    if (saving || stop) return;
    const request = ++requestNumber;
    saving = true;
    error = '';
    status = '';
    const record = { format: 'klaxon-workspace-download', version: 1, workspacePublicId, requestedAt, filename, sha256 };
    try {
      const saved = await saveJson(JSON.stringify(record, null, 2), filename.replace(/\.json$/, '.details.json'));
      if (request !== requestNumber) return;
      status = saved ? (android ? 'Download details saved.' : 'Download requested.') : 'Save canceled.';
    } catch {
      if (request === requestNumber) error = 'Could not save the download details. Try again.';
    } finally {
      if (request === requestNumber) saving = false;
    }
  }

  function start() {
    if (disabled || stop || saving) return;
    details = undefined;
    error = '';
    status = '';
    const request = ++requestNumber;
    const source = workspacePublicId;
    try {
      stop = client.onUpdate(exportWorkspace, { workspaceId }, async ({ archive }) => {
        if (request !== requestNumber) return;
        stop?.();
        stop = undefined;
        if (disabled) return;
        saving = true;
        try {
          const requestedAt = new Date().toISOString();
          const filename = 'klaxon-workspace-' + requestedAt.replaceAll(':', '-') + '.json';
          const saved = await saveJson(archive, filename);
          if (request !== requestNumber) return;
          if (saved) {
            details = { workspacePublicId: source, requestedAt, filename, sha256: fileHash(new TextEncoder().encode(archive)) };
            status = android ? 'Workspace backup saved.' : 'Download requested.';
          } else {
            status = 'Save canceled.';
          }
        } catch {
          if (request === requestNumber) error = 'Could not save the workspace backup. Try again.';
        } finally {
          if (request === requestNumber) saving = false;
        }
      }, reason => {
        if (request !== requestNumber) return;
        cancel();
        if (disabled) return;
        const code = errorCode(reason);
        if (code === 'UNAUTHENTICATED') onUnauthenticated();
        else if (code === 'BACKUP_LIMIT') error = 'This workspace exceeds the backup size or record limit.';
        else if (code === 'FORBIDDEN' || code === 'WORKSPACE_UNAVAILABLE') error = 'Workspace owner access is required to export.';
        else error = 'Could not export this workspace. Try again.';
      });
    } catch {
      error = 'Could not export this workspace. Try again.';
    }
  }
</script>

<section class="k-settings-section" aria-labelledby="workspace-backup-title">
  <div class="k-settings-row">
    <div class="k-settings-row-text">
      <h2 class="k-settings-title" id="workspace-backup-title">Workspace backup</h2>
      <p class="k-settings-desc">Save your planning data as a readable JSON file.</p>
    </div>
    <div class="k-settings-row-control">
      <button disabled={disabled || Boolean(stop) || saving} onclick={start}>{stop ? 'Preparing export…' : 'Export workspace'}</button>
    </div>
  </div>
  {#if status || details || error}
    <div class="k-settings-body">
      {#if status}<p role="status">{status}</p>{/if}
      {#if details}
        {@const record = details}
        <details>
          <summary>Download details</summary>
          <dl>
            <dt>Source workspace ID</dt><dd>{record.workspacePublicId}</dd>
            <dt>Requested at (UTC)</dt><dd><time datetime={record.requestedAt}>{record.requestedAt}</time></dd>
            <dt>Suggested filename</dt><dd>{record.filename}</dd>
            <dt>File SHA-256</dt>
            <dd>
              {#await record.sha256}Calculating…
              {:then digest}
                <span>{digest}</span>
                <button disabled={saving} onclick={() => saveDetails(record, digest)}>Save download details</button>
              {:catch}Unavailable. Check the saved file locally.{/await}
            </dd>
          </dl>
        </details>
      {/if}
      {#if error}<p role="alert">{error}</p>{/if}
    </div>
  {/if}
  <WorkspaceRestore {client} {disabled} {onUnauthenticated} {onStateChange} {onWorkspaceLink} />
</section>

<style>
  dd button { display: flex; margin-block-start: 0.5rem; }
</style>
