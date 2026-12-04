<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte';
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { errorCode } from '../contracts';
  import { recoverDraft } from '../draft-recovery';
  import { fileHash } from './file-hash';
  import { backupAccept, BackupError, canOpenBackups, maxBackups, openBackups, tooLarge } from './legacy-backup';
  import { maxRehearsalBytes, checkRehearsalSelection, type BatchProgress, type PendingRehearsal } from './legacy-rehearsal-capacity';
  import PendingRehearsals from './PendingRehearsals.svelte';

  const keys = ['manifest', 'projection', 'report'] as const;
  type Artifacts = Record<(typeof keys)[number], string>;
  // `backups` names the Klaxon 1 backups a selection was converted from. Without it the three files were chosen directly.
  type Selection = { artifacts: Artifacts; bytes: number; manifestHash: string; batched: boolean; backups?: string[] };
  // A backup waiting to be opened. It is never part of the saved draft: the passphrase stays in this component.
  type Backup = { id: number; file?: File; passphrase: string };
  type Draft = { workspaceId: string; selection?: Selection; timezone: string; reviewed: boolean; operationId?: string; batch?: PendingRehearsal };
  type Upload = Artifacts & { workspaceId: string; operationId: string; timezone: string };
  const rehearse = makeFunctionReference<'mutation', Upload,
    { workspacePublicId: string; runPublicId: string }>('imports:rehearse');
  const begin = makeFunctionReference<'mutation', Upload, BatchProgress>('imports:beginRehearsal');
  const advance = makeFunctionReference<'mutation', { workspaceId: string; operationId: string; expectedBatch: number },
    BatchProgress>('imports:continueRehearsal');
  const errors: Record<string, string> = {
    LEGACY_IMPORT_INVALID: 'The files contain invalid or inconsistent export data. Verify the export and select its three files again.',
    LEGACY_IMPORT_CHECKSUM: 'A file checksum differs from the manifest. Select all three files from the same verified export.',
    LEGACY_IMPORT_VERSION: 'Choose a supported schema-17 export.',
    LEGACY_IMPORT_LIMIT: 'The service found that the export exceeds a rehearsal limit. Keep the original snapshots and all three export files together.',
    LEGACY_IMPORT_CHECKPOINT: 'The saved checkpoint differs. Choose Find unfinished rehearsals to load the current one.',
    LEGACY_IMPORT_WORKSPACE: 'Could not find this unfinished rehearsal. Check Your workspaces for the completed import.',
    LEGACY_IMPORT_TIMEZONE: 'Enter a valid IANA timezone and select the files again.',
    WORKSPACE_UNAVAILABLE: 'You need owner access to create a rehearsal here.',
  };
  // The same refusals when the import data came from a backup opened in the app, where there are no files to select.
  const backupErrors: Record<string, string> = {
    LEGACY_IMPORT_INVALID: 'The service did not accept the import data from the backup. Open the backup again to retry.',
    LEGACY_IMPORT_CHECKSUM: 'The import data changed on its way to the service. Open the backup again to retry.',
    LEGACY_IMPORT_VERSION: 'The service does not support the import data from this backup. Update Klaxon Planner and open the backup again.',
    LEGACY_IMPORT_LIMIT: 'The service found that the backup exceeds a rehearsal limit. ' + tooLarge,
    LEGACY_IMPORT_TIMEZONE: 'Enter a valid IANA timezone and open the backup again.',
  };

  let { client, workspaceId, disabled, onDirtyChange, onUnauthenticated, onWorkspaceLink }: {
    client: ConvexClient; workspaceId: string; disabled: boolean;
    onDirtyChange: (dirty: boolean, uncertain: boolean) => void;
    onUnauthenticated: () => void; onWorkspaceLink: (event: MouseEvent) => void;
  } = $props();
  const defaultTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  let timezone = $state(defaultTimezone);
  let selection = $state.raw<Selection>();
  let reviewed = $state(false);
  let operationId = $state<string>();
  let batch = $state.raw<PendingRehearsal>();
  let reading = $state(false);
  let writing = $state(false);
  let error = $state('');
  let notice = $state('');
  let result = $state('');
  let backupId = 0;
  const emptyBackup = (): Backup => ({ id: backupId++, passphrase: '' });
  let backups = $state<Backup[]>([emptyBackup()]);
  // The apps start from a backup. A browser can only take the three files an exporter wrote.
  let fromFiles = $state(!canOpenBackups);
  let opening = $state(false);
  const backupDraft = $derived(backups.length > 1 || backups.some(backup => backup.file || backup.passphrase));
  let backupPickers = $state<HTMLInputElement[]>([]);
  let passphraseInputs = $state<HTMLInputElement[]>([]);
  let picker = $state<HTMLInputElement>();
  let zoneInput = $state<HTMLInputElement>();
  let reviewHeading = $state<HTMLHeadingElement>();
  let resultLink = $state<HTMLAnchorElement>();
  let alive = true;
  let readGeneration = 0;
  let writeGeneration = 0;
  let scope = untrack(() => ({ client, workspaceId }));

  const restored = recoverDraft<Draft>('legacy-rehearsal', () =>
    selection || batch || timezone !== defaultTimezone ? { workspaceId: scope.workspaceId, selection, batch, timezone, reviewed, operationId } : undefined);
  if (restored?.workspaceId === scope.workspaceId) {
    selection = restored.selection;
    timezone = restored.timezone;
    reviewed = restored.reviewed;
    operationId = restored.operationId;
    batch = restored.batch;
    if (restored.selection && !restored.selection.backups) fromFiles = true;
  }

  function reset() {
    selection = undefined;
    batch = undefined;
    backups = [emptyBackup()];
    reviewed = reading = opening = writing = false;
    operationId = undefined;
    timezone = defaultTimezone;
    result = notice = error = '';
  }

  $effect(() => {
    if (scope.client !== client || scope.workspaceId !== workspaceId) {
      scope = { client, workspaceId };
      reset();
    }
  });
  $effect(() => {
    if (disabled) {
      ++writeGeneration;
      writing = false;
    }
  });
  $effect(() => onDirtyChange(reading || opening || backupDraft || Boolean(selection || batch) || timezone !== defaultTimezone,
    Boolean(operationId)));
  onDestroy(() => { alive = false; });
  function current(request: typeof scope) {
    return alive && request === scope && client === request.client && workspaceId === request.workspaceId;
  }

  async function choose(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (!files.length || disabled || reviewed) return;
    const request = scope;
    const generation = ++readGeneration;
    const currentRead = () => current(request) && generation === readGeneration;
    reading = false;
    selection = undefined;
    result = notice = error = '';
    const byName = new Map(files.map(file => [file.name, file]));
    if (files.length !== keys.length || !keys.every(key => byName.has(key + '.json'))) {
      error = 'Select manifest.json, projection.json and report.json together from the same export.';
      return;
    }
    const bytes = files.reduce((total, file) => total + file.size, 0);
    if (bytes > maxRehearsalBytes) {
      error = `The selected files total ${bytes.toLocaleString()} bytes. The rehearsal limit is 1 MiB (${maxRehearsalBytes.toLocaleString()} bytes).`;
      return;
    }
    reading = true;
    try {
      const [manifest, projection, report] = await Promise.all(keys.map(async key => {
        const file = byName.get(key + '.json')!;
        return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
      }));
      if (!currentRead()) return;
      const artifacts = { manifest, projection, report };
      const [check, manifestHash] = await Promise.all([
        checkRehearsalSelection(artifacts, bytes), fileHash(new TextEncoder().encode(manifest)),
      ]);
      if (!currentRead()) return;
      error = check.error;
      if (!error) selection = { artifacts, bytes, manifestHash, batched: check.batched === true };
    } catch {
      if (currentRead()) error = 'Could not read the archive counts. Select the three UTF-8 JSON files from a verified schema-17 export.';
    } finally {
      if (currentRead()) reading = false;
    }
  }

  function checkTimezone() {
    timezone = timezone.trim();
    try {
      if (timezone.length > 100 || !/^[A-Za-z][A-Za-z0-9_+./-]*$/.test(timezone)) throw new RangeError();
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    } catch {
      error = 'Enter a valid IANA timezone such as America/Chicago.';
      zoneInput?.focus();
      return false;
    }
    return true;
  }

  async function review() {
    if (!selection || disabled || reviewed || !checkTimezone()) return;
    error = '';
    reviewed = true;
    await tick();
    reviewHeading?.focus();
  }

  function chooseBackup(backup: Backup, event: Event) {
    backup.file = (event.currentTarget as HTMLInputElement).files?.[0];
    result = notice = error = '';
  }

  async function changeBackups(change: () => void, focus: () => HTMLElement | undefined) {
    if (opening) return;
    change();
    result = notice = error = '';
    await tick();
    focus()?.focus();
  }

  // Open the chosen backups in the app and go straight to the review, where nothing has been sent yet.
  async function openChosen() {
    if (disabled || reviewed || opening || writing) return;
    result = notice = error = '';
    const numbered = (index: number) => backups.length > 1 ? ' ' + (index + 1) : '';
    const unchosen = backups.findIndex(backup => !backup.file);
    if (unchosen >= 0) {
      error = `Choose the .klaxonbak file for backup${numbered(unchosen)}.`;
      backupPickers[unchosen]?.focus();
      return;
    }
    const unlocked = backups.findIndex(backup => !backup.passphrase);
    if (unlocked >= 0) {
      error = `Enter the passphrase for backup${numbered(unlocked)}.`;
      passphraseInputs[unlocked]?.focus();
      return;
    }
    if (!checkTimezone()) return;
    const request = scope;
    const generation = ++readGeneration;
    const currentRead = () => current(request) && generation === readGeneration;
    const chosen = backups.map(backup => ({ file: backup.file!, passphrase: backup.passphrase }));
    opening = true;
    try {
      const artifacts = await openBackups(chosen, currentRead);
      if (!artifacts || !currentRead()) return;
      const encoder = new TextEncoder();
      const manifestBytes = encoder.encode(artifacts.manifest);
      const bytes = manifestBytes.length + encoder.encode(artifacts.projection).length + encoder.encode(artifacts.report).length;
      const [check, manifestHash] = await Promise.all([checkRehearsalSelection(artifacts, bytes), fileHash(manifestBytes)]);
      if (!currentRead()) return;
      if (check.entries > 2000) {
        error = `The backup holds ${check.entries.toLocaleString()} rows and review entries. The rehearsal limit is 2,000. ${tooLarge}`;
      } else if (check.error) {
        error = 'The app could not prepare the backup for import. Choose the file and try again.';
      } else {
        selection = { artifacts, bytes, manifestHash, batched: check.batched === true, backups: chosen.map(({ file }) => file.name) };
        // The passphrases have done their work.
        backups = [emptyBackup()];
        reviewed = true;
        await tick();
        reviewHeading?.focus();
      }
    } catch (reason) {
      if (!currentRead()) return;
      const failure = reason instanceof BackupError ? reason : undefined;
      error = failure?.message ?? 'The app could not read the backup. Choose the file and try again.';
      opening = false;
      await tick();
      if (failure?.backup !== undefined) (failure.passphrase ? passphraseInputs : backupPickers)[failure.backup]?.focus();
    } finally {
      if (currentRead()) opening = false;
    }
  }

  async function cancel() {
    if (writing || reading || opening) return;
    const savedBatch = batch || (selection?.batched && operationId);
    const discardedRetry = Boolean(operationId);
    reset();
    if (savedBatch) notice = 'Use Find unfinished rehearsals to resume a saved batch. Completed rehearsals appear in Your workspaces.';
    else if (discardedRetry) notice = 'Check Your workspaces for the rehearsal before starting another.';
    await tick();
    (picker ?? backupPickers[0])?.focus();
  }

  function resume(row: PendingRehearsal) {
    if (disabled || writing || opening || selection || batch) return;
    result = notice = '';
    batch = row;
    operationId = row.operationId;
    timezone = row.timezone;
    reviewed = true;
    void submit();
  }

  async function submit() {
    if (disabled || !reviewed || (!selection && !batch) || writing) return;
    const request = scope;
    const generation = ++writeGeneration;
    const currentWrite = () => current(request) && generation === writeGeneration && !disabled;
    const id = operationId ??= crypto.randomUUID();
    writing = true;
    error = '';
    try {
      let target: string;
      if (selection && !selection.batched) {
        const receipt = await client.mutation(rehearse, { workspaceId, operationId: id, timezone, ...selection.artifacts });
        if (!currentWrite()) return;
        target = receipt.workspacePublicId;
      } else {
        let checkpoint: PendingRehearsal;
        if (batch) checkpoint = batch;
        else {
          if (!selection) return;
          const { artifacts, manifestHash } = selection;
          const receipt = await client.mutation(begin, { workspaceId, operationId: id, timezone, ...artifacts });
          if (!currentWrite()) return;
          checkpoint = { ...receipt, operationId: id, manifestHash, timezone };
          batch = checkpoint;
          selection = undefined;
        }
        while (!checkpoint.complete) {
          const progress: BatchProgress = await client.mutation(advance, { workspaceId, operationId: id, expectedBatch: checkpoint.completedBatches });
          if (!currentWrite()) return;
          if (progress.runPublicId !== checkpoint.runPublicId || progress.workspacePublicId !== checkpoint.workspacePublicId
            || progress.totalBatches !== checkpoint.totalBatches || progress.completedBatches <= checkpoint.completedBatches) {
            throw new Error('Unexpected batch checkpoint');
          }
          checkpoint = { ...checkpoint, ...progress };
          batch = checkpoint;
        }
        target = checkpoint.workspacePublicId;
      }
      reset();
      result = '?workspace=' + encodeURIComponent(target) + '#/settings';
      await tick();
      if (current(request)) resultLink?.focus();
    } catch (reason) {
      if (!currentWrite()) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') onUnauthenticated();
      else if (batch && !code) {
        error = 'The next batch could not be confirmed. Resume to check the saved checkpoint.';
      } else if (code) {
        const fromBackup = Boolean(selection?.backups);
        reset();
        error = fromBackup ? backupErrors[code] ?? errors[code] ?? 'The service did not accept the import data from the backup. Open the backup again to retry.'
          : errors[code] ?? 'The rehearsal was rejected. Check the export and select the files again.';
        await tick();
        if (current(request)) (picker ?? backupPickers[0])?.focus();
      } else {
        error = 'The rehearsal could not be confirmed. Retry to check the same rehearsal.';
      }
    } finally {
      if (currentWrite()) writing = false;
    }
  }
</script>

<section class="k-settings-section" aria-labelledby="legacy-rehearsal-title">
  <div class="k-settings-row">
    <div class="k-settings-row-text">
      <h2 class="k-settings-title" id="legacy-rehearsal-title">Legacy import rehearsal</h2>
      <p class="k-settings-desc">{canOpenBackups ? 'Try your Klaxon 1 data in a separate workspace before you move to it.'
        : 'Try a Klaxon 1 export in a separate workspace before you move to it.'}</p>
    </div>
  </div>
  <div class="k-settings-body">
  {#if batch}
    <h3>Rehearsal progress</h3>
    <dl>
      <dt>Source manifest SHA-256</dt><dd class="digest">{batch.manifestHash}</dd>
      <dt>Reminder timezone</dt><dd>{batch.timezone}</dd>
    </dl>
    <p role="status">Saved {batch.completedBatches} of {batch.totalBatches} batches.</p>
    {#if !writing}
      <div class="k-settings-actions">
        <button class="k-primary" {disabled} onclick={submit}>Resume rehearsal</button>
        <button onclick={cancel}>Leave rehearsal</button>
      </div>
    {/if}
  {:else if reviewed && selection}
    <h3 tabindex="-1" bind:this={reviewHeading}>Review legacy import</h3>
    {#if selection.backups}
      <p>Creating the rehearsal sends the tasks, reminders, thoughts and day notes from {selection.backups.length > 1 ? 'these backups' : 'this backup'} to your connected Klaxon service. The backup file, its passphrase and the device identity inside it stay on this device.</p>
      <ul>{#each selection.backups as name, index (index)}<li>{name}</li>{/each}</ul>
    {:else}
      <p>Creating the rehearsal sends the full contents of these files to your connected Klaxon service.</p>
      <ul>{#each keys as key (key)}<li>{key}.json</li>{/each}</ul>
    {/if}
    <dl>
      <dt>{selection.backups ? 'Import data' : 'Total size'}</dt><dd>{selection.bytes.toLocaleString()} bytes</dd>
      <dt>Source manifest SHA-256</dt><dd class="digest">{selection.manifestHash}</dd>
      <dt>Destination</dt><dd>A new workspace named “Legacy import rehearsal” owned by you</dd>
      <dt>Reminder timezone</dt><dd>{timezone}</dd>
    </dl>
    <p>Imported reminders stay dormant.</p>
    {#if selection.batched}<p>This {selection.backups ? 'import' : 'export'} will be saved in batches. You can resume an unfinished rehearsal from this workspace.</p>{/if}
    <div class="k-settings-actions">
      <button class="k-primary" disabled={disabled || writing} onclick={submit}>
        {writing ? 'Creating rehearsal…' : operationId ? 'Retry rehearsal' : 'Create rehearsal'}
      </button>
      <button disabled={writing} onclick={cancel}>{operationId ? 'Discard rehearsal retry' : 'Cancel rehearsal'}</button>
    </div>
  {:else if !fromFiles}
    <p>Choose the backup file that Klaxon 1 saved and enter its passphrase. The app opens the backup on this device and reads its tasks, reminders, thoughts and day notes. Nothing is sent until you create the rehearsal.</p>
    {#each backups as backup, index (backup.id)}
      {@const number = backups.length > 1 ? ' ' + (index + 1) : ''}
      <div class="backup" role="group" aria-label={'Backup' + number}>
        <label>Klaxon 1 backup{number} <input type="file" accept={backupAccept} bind:this={backupPickers[index]}
          disabled={disabled || opening} onchange={event => chooseBackup(backup, event)} /></label>
        <label>Backup passphrase{number} <input type="password" autocomplete="off" autocapitalize="none" spellcheck="false"
          bind:this={passphraseInputs[index]} bind:value={backup.passphrase} disabled={disabled || opening}
          onkeydown={event => { if (event.key === 'Enter') void openChosen(); }} /></label>
        {#if backups.length > 1}
          <button disabled={opening} onclick={() => changeBackups(() => { backups.splice(index, 1); },
            () => backupPickers[Math.min(index, backups.length - 1)])}>Remove backup{number}</button>
        {/if}
      </div>
    {/each}
    {#if backups.length < maxBackups}
      <p>If you used Klaxon 1 on more than one device, add the backup from each so the import can reconcile them.</p>
      <button disabled={disabled || opening} onclick={() => changeBackups(() => { backups.push(emptyBackup()); },
        () => backupPickers[backups.length - 1])}>Add another backup</button>
    {/if}
    <label>Rehearsal timezone <input bind:this={zoneInput} bind:value={timezone} disabled={disabled || opening}
      spellcheck="false" placeholder="America/Chicago" /></label>
    <p>Each rehearsal takes up to 1 MiB of import data and 2,000 rows and review entries combined.</p>
    {#if opening}<p role="status">Opening {backups.length > 1 ? 'the backups' : 'the backup'}…</p>{/if}
    <div class="k-settings-actions">
      <button class="k-primary" disabled={disabled || opening} onclick={openChosen}>Review rehearsal</button>
      {#if backupDraft || timezone !== defaultTimezone}
        <button disabled={opening} onclick={cancel}>Cancel rehearsal</button>
      {/if}
    </div>
    <button disabled={opening} onclick={() => changeBackups(() => { backups = [emptyBackup()]; fromFiles = true; }, () => picker)}>Use exported files instead</button>
    {#if !backupDraft && !opening && timezone === defaultTimezone}
      <PendingRehearsals {client} {workspaceId} {disabled} {onUnauthenticated} onResume={resume} />
    {/if}
  {:else}
    <p>Select manifest.json, projection.json and report.json from one schema-17 export. Each rehearsal supports up to 1 MiB total, 2,000 projected rows and review entries combined, and 8 source labels.</p>
    <label>Legacy export files <input type="file" bind:this={picker} multiple accept=".json,application/json"
      {disabled} onchange={choose} /></label>
    {#if reading}<p role="status">Reading export files…</p>{/if}
    {#if selection}<p>Selected manifest.json, projection.json and report.json.</p>{/if}
    <label>Rehearsal timezone <input bind:this={zoneInput} bind:value={timezone} {disabled}
      spellcheck="false" placeholder="America/Chicago" /></label>
    <div class="k-settings-actions">
      <button disabled={disabled || !selection || reading} onclick={review}>Review rehearsal</button>
      {#if selection || timezone !== defaultTimezone}
        <button disabled={reading} onclick={cancel}>Cancel rehearsal</button>
      {/if}
    </div>
    {#if canOpenBackups}
      <button disabled={reading} onclick={async () => { await cancel(); if (!reading) await changeBackups(() => { fromFiles = false; }, () => backupPickers[0]); }}>Use a Klaxon 1 backup instead</button>
    {/if}
    {#if !selection && !reading && timezone === defaultTimezone}
      <PendingRehearsals {client} {workspaceId} {disabled} {onUnauthenticated} onResume={resume} />
    {/if}
  {/if}
  {#if error}<p role="alert">{error}</p>{/if}
  {#if result}<p role="status">Imported into a separate copy so you can check it. Open it, then choose <strong>Move into my planner</strong> in its Settings to put it in your planner. <a bind:this={resultLink} href={result} onclick={onWorkspaceLink}>Open the imported copy</a></p>{/if}
  {#if notice}<p role="status">{notice}</p>{/if}
  </div>
</section>

<style>
  label { display: grid; gap: .25rem; }
  button, input { min-height: var(--planner-target, 44px); }
  input { max-width: 100%; box-sizing: border-box; }
  ul { margin: 0; padding-inline-start: 1.2rem; }
  .backup { display: grid; gap: 10px; }
  .backup + .backup { padding-block-start: 10px; border-block-start: 1px solid var(--ks-border); }
  .digest { overflow-wrap: anywhere; }
</style>
