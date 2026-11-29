<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { conflictRevision, errorCode } from '../contracts';
  import { recoverDraft } from '../draft-recovery';
  import { watchQuery } from '../watch-query';
  import { getNote, saveNote, type DayNoteProps, type Note, type Save } from './contract';

  let { client, workspaceId, localDate, connectionCount, disabled, onDirtyChange, onUnauthenticated,
    onWorkspaceUnavailable }: DayNoteProps = $props();
  type Draft = { body: string; expectedRevision: number };
  let confirmed = $state.raw<Note | null>();
  let confirmedAt = $state.raw<Date>();
  let confirmedConnection = $state<number>();
  let draft = $state.raw<Draft>();
  let attempt = $state.raw<Save>();
  let reviewRevision = $state<number>();
  let pending = $state(false);
  let readError = $state<'duplicate' | 'unavailable'>();
  let reload = $state(0);
  let message = $state('');
  let writeError = $state('');
  let alive = true;

  const revision = $derived(confirmed?.revision ?? 0);
  const current = $derived(confirmed !== undefined && !readError && connectionCount !== undefined
    && connectionCount === confirmedConnection);
  const blocked = $derived(disabled || !current);
  const dirty = $derived(Boolean(draft || attempt));
  const showEditor = $derived(confirmed !== undefined || Boolean(draft && readError === 'duplicate'));
  const conflict = $derived(Boolean(draft && !attempt && (reviewRevision !== undefined || revision !== draft.expectedRevision)));
  const readyToReview = $derived(!blocked && conflict && revision >= (reviewRevision ?? 0));

  const restored = recoverDraft(untrack(() => JSON.stringify(['day-note', workspaceId, localDate])),
    () => dirty ? { draft, attempt, reviewRevision } : undefined);
  if (restored) {
    draft = restored.draft;
    attempt = restored.attempt;
    reviewRevision = restored.reviewRevision;
  }
  $effect(() => {
    const value = dirty;
    untrack(() => onDirtyChange(value));
  });
  onDestroy(() => { alive = false; onDirtyChange(false); });

  function clearDraft() {
    draft = undefined;
    attempt = undefined;
    reviewRevision = undefined;
    writeError = '';
    message = '';
  }

  function accessLost(code: string | undefined) {
    if (code === 'UNAUTHENTICATED') {
      confirmed = undefined;
      onUnauthenticated();
      return true;
    }
    if (code === 'FORBIDDEN' || code === 'WORKSPACE_UNAVAILABLE' || code === 'NOT_FOUND') {
      confirmed = undefined;
      readError = 'unavailable';
      clearDraft();
      if (code === 'WORKSPACE_UNAVAILABLE') onWorkspaceUnavailable?.();
      return true;
    }
    return false;
  }

  $effect(() => {
    void reload;
    readError = undefined;
    confirmedConnection = undefined;
    let active = true;
    const stop = watchQuery(client, getNote, { workspaceId, localDate }, ({ note }) => {
      if (!active) return;
      readError = undefined;
      confirmed = note;
      confirmedAt = new Date();
      confirmedConnection = client.connectionState().connectionCount;
    }, reason => {
      if (!active) return;
      const code = errorCode(reason);
      if (code === 'DAY_NOTE_DATE_CONFLICT') {
        readError = 'duplicate';
        confirmed = undefined;
      } else {
        readError = 'unavailable';
        accessLost(code);
      }
    });
    return () => { active = false; stop(); };
  });

  function edit(body: string) {
    if (blocked || attempt) return;
    writeError = '';
    message = '';
    if (!conflict && body === (confirmed?.body ?? '')) draft = undefined;
    else draft = { body, expectedRevision: draft?.expectedRevision ?? revision };
  }

  function keepDraft() {
    if (!readyToReview || !draft) return;
    draft = draft.body === confirmed?.body ? undefined : { body: draft.body, expectedRevision: revision };
    reviewRevision = undefined;
    writeError = '';
  }

  async function save() {
    const socket = client.connectionState();
    if (blocked || !socket.isWebSocketConnected || socket.connectionCount !== confirmedConnection || pending || conflict || !draft) return;
    const request = attempt ?? { workspaceId, localDate, operationId: crypto.randomUUID(), ...draft };
    attempt = request;
    pending = true;
    writeError = '';
    try {
      const receipt = await client.mutation(saveNote, request);
      if (!alive || attempt !== request) return;
      if (confirmed !== undefined && revision < receipt.revision) {
        confirmed = { publicId: receipt.targetPublicId, localDate, revision: receipt.revision, body: request.body };
      }
      clearDraft();
      message = 'Note saved.';
    } catch (reason) {
      if (!alive || attempt !== request) return;
      const code = errorCode(reason);
      if (accessLost(code)) return;
      if (!code) {
        writeError = 'Could not confirm the save. Retry to check the same change.';
      } else {
        attempt = undefined;
        if (code === 'REVISION_CONFLICT') reviewRevision = conflictRevision(reason) ?? request.expectedRevision + 1;
        else if (code === 'DAY_NOTE_DATE_CONFLICT') {
          confirmed = undefined;
          readError = 'duplicate';
        } else if (code === 'INVALID_ARGUMENT' && [...request.body].length > 65_536) {
          writeError = 'Day notes can contain up to 65,536 characters. Shorten the note and save again.';
        } else writeError = 'The workspace rejected this note. Check the text and try again.';
      }
    } finally {
      if (alive) pending = false;
    }
  }
</script>

<form aria-label="Day note editor" onsubmit={event => { event.preventDefault(); void save(); }}>
  {#if readError === 'duplicate'}
    <p role="alert">Multiple notes share this date. Inspect the workspace export in Settings to see each note.</p>
  {:else if readError}
    <p role="alert">Could not load the note for this date.</p>
    <button type="button" {disabled} onclick={() => reload++}>Retry loading note</button>
  {/if}
  {#if !showEditor}
    {#if !readError}<p role="status">Loading day note…</p>{/if}
  {:else}
    {#if confirmed === null}<p>No note for this date.</p>
    {:else if confirmed?.body === ''}<p>Saved note is empty.</p>{/if}
    {#if !current && confirmed !== undefined && confirmedAt}
      <p role="status">Last confirmed <time datetime={confirmedAt.toISOString()}>{confirmedAt.toLocaleString()}</time>.
        {#if connectionCount === undefined}Offline.{:else if !readError}Checking for updates…{/if}</p>
    {/if}
    <label for="day-note-body">Day note</label>
    <textarea id="day-note-body" rows="9" value={draft?.body ?? confirmed?.body ?? ''}
      disabled={(blocked && readError !== 'duplicate') || Boolean(attempt)}
      readonly={readError === 'duplicate'} oninput={event => edit(event.currentTarget.value)}></textarea>
    {#if conflict && !readError}
      <div class="review" role="group" aria-label="Review changes">
        <p role="status">This note changed elsewhere. Review the saved version before saving your draft.</p>
        {#if revision >= (reviewRevision ?? 0)}
          <strong>Saved version</strong>
          <p class="saved-body">{confirmed?.body || 'Empty note'}</p>
        {/if}
        <button type="button" disabled={!readyToReview} onclick={keepDraft}>Keep my draft</button>
      </div>
    {/if}
    {#if writeError}<p role="alert">{writeError}</p>{/if}
    {#if message}<p role="status">{message}</p>{/if}
  {/if}
  {#if showEditor || draft}
    <div class="actions">
      {#if showEditor}
        <button type="submit" class="primary" disabled={blocked || pending || conflict || !draft}>
          {pending ? 'Saving…' : attempt ? 'Retry save' : 'Save note'}
        </button>
      {/if}
      {#if draft && !pending}
        <button type="button" {disabled} onclick={clearDraft}>{attempt ? 'Discard retry' : 'Discard draft'}</button>
      {/if}
    </div>
  {/if}
</form>

<style>
  form { display: grid; gap: .65rem; min-width: 0; max-width: 50rem; }
  p { margin: 0; }
  textarea { box-sizing: border-box; width: 100%; padding: .75rem; resize: vertical;
    border: 1px solid var(--line); border-radius: .35rem; color: var(--text);
    background: var(--surface); font: inherit; line-height: 1.5; }
  .review { display: grid; justify-items: start; gap: .5rem; padding: .8rem; border-inline-start: 3px solid var(--accent); }
  .saved-body { white-space: pre-wrap; overflow-wrap: anywhere; }
  .actions { display: flex; flex-wrap: wrap; gap: .5rem; }
</style>
