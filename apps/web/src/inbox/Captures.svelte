<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte';
  import type { ConvexClient } from 'convex/browser';
  import { ConvexError } from 'convex/values';
  import { errorCode, pageSize, titleLimit } from '../contracts';
  import { taskHref } from '../planner-route';
  import { watchQuery } from '../watch-query';
  import { nativeSession, nativeInvoke } from '../native-development';
  import { captureCreate, confirmsCapture, type CaptureScope, type PendingCapture } from './pending-capture';
  import {
    captureApi, captureBodyLimit, captureSearchLimit, hasCaptureDraft, sourceLabel, tagsText,
    type Capture, type CaptureCommand, type CaptureDraft, type CaptureEditor, type CaptureOperation, type CapturePage,
  } from './capture-contract';

  interface Props {
    mode: 'inbox' | 'capture';
    client: ConvexClient;
    workspaceId: string;
    connected: boolean;
    connectionCount: number | undefined;
    disabled: boolean;
    offlineScope?: CaptureScope;
    confirmOfflineScope?: () => Promise<boolean>;
    draft: CaptureDraft | undefined;
    onUnauthenticated: () => void;
    onWorkspaceUnavailable?: () => void;
    onOpenTask: (event: MouseEvent, publicId: string) => void;
  }

  let {
    mode, client, workspaceId, connected, connectionCount, disabled, offlineScope, confirmOfflineScope,
    draft = $bindable(), onUnauthenticated, onWorkspaceUnavailable, onOpenTask,
  }: Props = $props();
  const id = $props.id();
  const nativeSlot = nativeSession?.platform === 'android' ? 'android_pending_capture' : 'windows_pending_capture';

  let searchInput = $state('');
  let searchText = $state('');
  let cursors = $state<(string | null)[]>([null]);
  let pageIndex = $state(0);
  let snapshot = $state.raw<{ page: CapturePage; search: string; cursor: string | null; at: Date; connection: number }>();
  let readError = $state(false);
  const cursor = $derived(cursors[pageIndex]);
  const page = $derived(snapshot?.search === searchText && snapshot.cursor === cursor ? snapshot.page : undefined);
  const pageCurrent = $derived(connected && page !== undefined && snapshot?.connection === connectionCount && !readError);
  let reload = $state(0);
  let denied = $state(false);
  let pending = $state(false);
  let writeError = $state('');
  let conflict = $state(false);
  let conflictRecord = $state.raw<Capture | null>();
  let conflictReadFailed = $state(false);
  let confirmation = $state('');
  let promotedPublicId = $state<string>();
  let editorInput = $state<HTMLTextAreaElement | HTMLInputElement>();
  let createInput = $state<HTMLTextAreaElement>();
  let heading = $state<HTMLHeadingElement>();
  let list = $state<HTMLUListElement>();
  let destroyed = false;
  let slot = $state.raw<PendingCapture | null>();
  let slotGeneration = 0;
  let slotReadError = $state(false);
  let slotRefresh = $state(0);
  let slotAction = $state<'save' | 'sync' | 'discard'>();
  let slotMessage = $state('');
  let discardId = $state('');

  const scopeKey = $derived(offlineScope?.workspaceId === workspaceId
    ? JSON.stringify([offlineScope.userId, workspaceId, offlineScope.workspacePublicId]) : '');
  const currentEntry = $derived(!disabled && scopeKey ? slot : undefined);
  const slotFree = $derived(!offlineScope || (Boolean(scopeKey) && currentEntry === null && !slotAction));

  const editor = $derived(draft?.editor);
  const canChange = $derived(connected && !denied && !disabled && !pending && !draft?.attempt && !slotAction
    && (mode === 'capture' || pageCurrent));
  const canCreate = $derived(canChange && slotFree && !editor);
  const canSaveOffline = $derived(!connected && !denied && Boolean(scopeKey) && slotFree
    && !disabled && !pending && !editor && !draft?.attempt);
  const checkingSlot = $derived(Boolean(scopeKey) && !disabled && !slotReadError && !slotAction
    && !pending && !draft?.attempt && currentEntry === undefined);
  const lockPages = $derived(!connected || disabled || Boolean(editor || draft?.attempt));
  const newerOnPage = $derived(pageCurrent && editor ? page?.page.find(item => item.publicId === editor.capture.publicId
    && item.revision > editor.capture.revision) : undefined);
  const lookupId = $derived(conflict && pageCurrent && !newerOnPage ? editor?.capture.publicId : undefined);
  const reviewed = $derived(newerOnPage ?? (lookupId ? conflictRecord : undefined));
  const latestCapture = $derived(editor && reviewed?.publicId === editor.capture.publicId
    && reviewed.revision > editor.capture.revision && canTriage(reviewed) ? reviewed : undefined);

  onDestroy(() => { destroyed = true; });

  // Invalidate both the displayed entry and any in-flight replay when its authenticated context changes.
  $effect.pre(() => {
    void scopeKey;
    void connected;
    void disabled;
    slotGeneration++;
    slot = undefined;
    discardId = '';
  });

  $effect.pre(() => {
    const key = scopeKey;
    const online = connected;
    const blocked = disabled;
    const action = slotAction;
    void slotRefresh;
    if (action && !blocked) return;
    slot = undefined;
    slotReadError = false;
    if (!key || blocked || denied) return;
    let active = true;
    void untrack(async () => {
      try {
        const entry = await nativeInvoke<PendingCapture | null>(nativeSlot + '_read', { scope: offlineScope });
        if (!active || !isCurrent(key) || online !== connected) return;
        if (entry && online && !await confirmOfflineScope?.()) throw new Error('Workspace unconfirmed');
        if (!active || !isCurrent(key) || online !== connected) return;
        slot = entry;
        const lastSave = draft?.localSave;
        if (entry && lastSave?.scopeKey === key && entry.operationId === lastSave.entry.operationId
            && entry.publicId === lastSave.entry.publicId && entry.body === lastSave.entry.body
            && draft?.body?.trim() === entry.body && !draft.editor && !draft.attempt) {
          draft = undefined;
          slotMessage = '';
        }
      } catch {
        if (active && isCurrent(key) && online === connected) slotReadError = true;
      }
    });
    return () => { active = false; };
  });

  function isCurrent(key: string) {
    return !destroyed && !denied && !disabled && scopeKey === key;
  }

  async function saveOffline(body: string) {
    if (!canSaveOffline) return;
    const key = scopeKey;
    const lastSave = draft?.localSave;
    const entry = lastSave?.scopeKey === key && lastSave.entry.body === body ? lastSave.entry
      : { operationId: crypto.randomUUID(), publicId: crypto.randomUUID(), body };
    if (entry.body.length > captureBodyLimit) {
      writeError = 'Shorten the capture and save again. Your draft is still here.';
      return;
    }
    updateDraft({ localSave: { scopeKey: key, entry } });
    slotAction = 'save';
    slotMessage = '';
    confirmation = '';
    writeError = '';
    try {
      await nativeInvoke(nativeSlot + '_save', { scope: offlineScope, entry });
      if (!isCurrent(key)) return;
      slot = undefined;
      draft = undefined;
    } catch (reason) {
      if (isCurrent(key)) slotMessage = reason === 'pending-capture-exists'
        ? 'This device already has a pending capture. Sync or discard it in its original workspace. Your draft is still here.'
        : 'Could not confirm the save on this device. Check the pending capture and retry.';
    } finally {
      if (!destroyed) slotAction = undefined;
    }
  }

  async function resolvePending(discard = false) {
    const scope = offlineScope;
    const key = scopeKey;
    const online = connected;
    const generation = slotGeneration;
    const entry = currentEntry;
    if (!scope || !entry || !isCurrent(key) || pending || slotAction || draft?.attempt
        || (discard ? discardId !== entry.operationId : !online)) return;
    slotAction = discard ? 'discard' : 'sync';
    slotMessage = '';
    discardId = '';
    confirmation = '';
    let received = false;
    try {
      if (online && !await confirmOfflineScope?.()) return;
      if (!isCurrent(key) || online !== connected || generation !== slotGeneration) return;
      if (!discard) {
        const receipt = await client.mutation(captureApi.apply, {
          workspaceId: scope.workspaceId, operationId: entry.operationId, command: captureCreate(entry),
        });
        if (!isCurrent(key) || !connected || generation !== slotGeneration) return;
        if (!confirmsCapture(receipt, scope, entry)) throw new Error('Unexpected capture receipt');
        received = true;
      }
      await nativeInvoke(nativeSlot + '_clear', { scope, operationId: entry.operationId });
      if (!isCurrent(key)) return;
      slot = null;
      confirmation = discard ? 'Pending capture discarded.' : 'Capture synced.';
    } catch (reason) {
      if (!isCurrent(key)) return;
      const code = errorCode(reason);
      if (accessLost(code)) return;
      if (code === 'INVALID_ARGUMENT' || code === 'OPERATION_ID_CONFLICT' || code === 'ALREADY_EXISTS') {
        slotMessage = 'The workspace rejected this capture. Copy its text before discarding it.';
      } else {
        slotMessage = received || discard ? 'Could not confirm removal of the local copy. Retry to check.'
          : 'Could not confirm the sync. Retry with the same capture.';
      }
    } finally {
      if (!destroyed) slotAction = undefined;
    }
  }

  function accessLost(code: string | undefined) {
    if (code === 'UNAUTHENTICATED') {
      onUnauthenticated();
      return true;
    }
    if (code !== 'FORBIDDEN' && code !== 'WORKSPACE_UNAVAILABLE') return false;
    denied = true;
    snapshot = undefined;
    conflictRecord = undefined;
    draft = undefined;
    slot = undefined;
    searchInput = searchText = '';
    confirmation = writeError = slotMessage = '';
    promotedPublicId = undefined;
    onWorkspaceUnavailable?.();
    return true;
  }

  function sameSocket(generation: number) {
    const socket = client.connectionState();
    return socket.isWebSocketConnected && socket.connectionCount === generation;
  }

  // A concurrent edit can move this capture off the page or out of the active search.
  $effect(() => {
    conflictRecord = undefined;
    conflictReadFailed = false;
    const generation = connectionCount;
    if (generation === undefined || !lookupId || denied) return;
    let watching = true;
    const stop = watchQuery(client, captureApi.get, { workspaceId, publicId: lookupId }, row => {
      if (!watching || !sameSocket(generation)) return;
      conflictRecord = row;
      conflictReadFailed = false;
    }, error => {
      if (!watching || !sameSocket(generation)) return;
      conflictRecord = undefined;
      if (!accessLost(errorCode(error))) conflictReadFailed = true;
    });
    return () => { watching = false; stop(); };
  });

  $effect(() => {
    void reload;
    const generation = connectionCount;
    if (mode !== 'inbox' || !connected || generation === undefined || denied) return;
    const search = searchText;
    const pageCursor = cursor;
    const args = { workspaceId, paginationOpts: { cursor: pageCursor, numItems: pageSize } };
    readError = false;
    let watching = true;
    const success = (result: CapturePage) => {
      if (!watching || !sameSocket(generation)) return;
      snapshot = { page: result, cursor: pageCursor, search, connection: generation, at: new Date() };
      readError = false;
    };
    const failure = (error: Error) => {
      if (!watching || !sameSocket(generation)) return;
      snapshot = undefined;
      readError = true;
      accessLost(errorCode(error));
    };
    const stop = search
      ? watchQuery(client, captureApi.search, { ...args, text: search }, success, failure)
      : watchQuery(client, captureApi.list, args, success, failure);

    return () => {
      watching = false;
      stop();
    };
  });

  function updateDraft(patch: Partial<CaptureDraft>) {
    draft = { ...draft, ...patch };
  }

  function changeSearch(text: string) {
    if (lockPages) return;
    const term = text.trim();
    if (searchText !== term || pageIndex !== 0) snapshot = undefined;
    searchText = term;
    cursors = [null];
    pageIndex = 0;
  }

  function goToPage(direction: -1 | 1) {
    if (lockPages || (direction === -1 && pageIndex === 0)) return;
    if (direction === 1) {
      if (!page || page.isDone) return;
      cursors = [...cursors.slice(0, pageIndex + 1), page.continueCursor];
    }
    snapshot = undefined;
    pageIndex += direction;
  }

  function canTriage(capture: Capture) {
    return !capture.promotedTaskId && capture.archivedAt === undefined;
  }

  function suggestedTitle(body: string) {
    const firstLine = body.trim().split(/[\r\n]/, 1)[0];
    return firstLine.slice(0, titleLimit).replace(/[\uD800-\uDBFF]$/u, '');
  }

  function openEditor(capture: Capture, kind: CaptureEditor['kind']) {
    if (!canChange || editor || !canTriage(capture)) return;
    writeError = '';
    confirmation = '';
    promotedPublicId = undefined;
    updateDraft({ editor: kind === 'edit'
      ? { kind, capture, body: capture.body, tags: tagsText(capture) }
      : { kind, capture, title: suggestedTitle(capture.body) } });
    void tick().then(() => editorInput?.focus());
  }

  async function restoreFocus(publicId: string | undefined) {
    await tick();
    if (destroyed || document.activeElement !== document.body) return;
    const editButton = publicId && list?.querySelector<HTMLButtonElement>(
      `button[data-capture-edit="${CSS.escape(publicId)}"]:enabled`,
    );
    (editButton || createInput || heading)?.focus();
  }

  function discard() {
    if (disabled || pending || slotAction) return;
    const publicId = editor?.capture.publicId ?? draft?.attempt?.command.publicId;
    draft = undefined;
    writeError = '';
    conflict = false;
    void restoreFocus(publicId);
  }

  function startChange(command: CaptureCommand) {
    if (!canChange) return;
    void apply({ workspaceId, operationId: crypto.randomUUID(), command });
  }

  async function apply(attempt: CaptureOperation) {
    if (!connected || denied || disabled || pending || slotAction || attempt.workspaceId !== workspaceId) return;
    if (attempt.command.kind === 'capture.create' ? !slotFree
        : !pageCurrent || connectionCount === undefined || !sameSocket(connectionCount)) return;
    pending = true;
    updateDraft({ attempt });
    writeError = '';
    conflict = false;
    confirmation = '';
    promotedPublicId = undefined;
    const messages = {
      'capture.create': 'Capture saved.',
      'capture.update': 'Capture updated.',
      'capture.promote': 'Task created.',
      'capture.archive': 'Capture archived.',
    };
    try {
      await client.mutation(captureApi.apply, attempt);
      if (destroyed || denied) return;
      draft = undefined;
      confirmation = messages[attempt.command.kind];
      if (attempt.command.kind === 'capture.promote') promotedPublicId = attempt.command.taskPublicId;
    } catch (error) {
      if (destroyed || denied) return;
      const code = errorCode(error);
      if (accessLost(code)) return;
      if (code) {
        updateDraft({ attempt: undefined });
        conflict = code === 'REVISION_CONFLICT' || code === 'NOT_FOUND' || code === 'INVALID_STATE';
        if (code === 'INVALID_ARGUMENT' && error instanceof ConvexError
          && (error.data?.message === 'Operation input is too large' || error.data?.field === 'body')) {
          writeError = 'Shorten the capture and save again. Your draft is still here.';
        } else {
          writeError = conflict ? 'This capture changed elsewhere.' : 'The workspace rejected this capture change.';
        }
      }
    } finally {
      if (!destroyed) {
        pending = false;
        if (!draft?.editor && !draft?.attempt) void restoreFocus(attempt.command.publicId);
      }
    }
  }

  function submitCreate() {
    const body = draft?.body?.trim();
    if (!body || editor) return;
    if (canSaveOffline) void saveOffline(body);
    else if (canCreate) {
      const localSave = draft?.localSave;
      if (localSave?.scopeKey === scopeKey && localSave.entry.body === body) {
        void apply({ workspaceId, operationId: localSave.entry.operationId, command: captureCreate(localSave.entry) });
      } else startChange({ kind: 'capture.create', publicId: crypto.randomUUID(), body });
    }
  }

  function submitEditor(event: SubmitEvent) {
    event.preventDefault();
    if (!editor || conflict) return;
    const { publicId, revision: expectedRevision } = editor.capture;
    if (editor.kind === 'promote') {
      const title = editor.title.trim();
      if (title) startChange({ kind: 'capture.promote', publicId, expectedRevision, taskPublicId: crypto.randomUUID(), title });
    } else {
      const body = editor.body.trim();
      const tags = editor.tags === tagsText(editor.capture) ? undefined : editor.tags.split('\n').map(tag => tag.trim()).filter(Boolean);
      if (!body || !hasCaptureDraft(draft)) return;
      if (tags && (tags.length > 32 || tags.some(tag => tag.length > 128))) {
        writeError = 'Use up to 32 tags with 128 characters each.';
        return;
      }
      startChange({ kind: 'capture.update', publicId, expectedRevision, body, ...(tags && { tags }) });
    }
  }

  function useLatest() {
    if (!editor || !latestCapture || !canChange) return;
    const updated = editor.kind === 'edit'
      ? { ...editor, capture: latestCapture,
          body: editor.body === editor.capture.body ? latestCapture.body : editor.body,
          tags: editor.tags === tagsText(editor.capture) ? tagsText(latestCapture) : editor.tags }
      : { ...editor, capture: latestCapture,
          title: editor.title === suggestedTitle(editor.capture.body) ? suggestedTitle(latestCapture.body) : editor.title };
    updateDraft({ editor: updated });
    conflict = false;
    writeError = '';
    void tick().then(() => editorInput?.focus());
  }
</script>

<section class="captures" aria-labelledby={`${id}-heading`}>
  {#if mode === 'capture'}
    <h1 id={`${id}-heading`} tabindex="-1" bind:this={heading}>Capture</h1>
  {:else}
    <h2 id={`${id}-heading`} tabindex="-1" bind:this={heading}>Captures</h2>
    <form class="search" onsubmit={event => { event.preventDefault(); changeSearch(searchInput); }}>
      <label class="sr-only" for={`${id}-search`}>Search captures</label>
      <div class="controls">
        <input id={`${id}-search`} type="search" placeholder="Search captures" bind:value={searchInput} maxlength={captureSearchLimit} disabled={lockPages} />
        <button disabled={lockPages}>Search</button>
        {#if searchText}
          <button type="button" disabled={lockPages} onclick={() => { searchInput = ''; changeSearch(''); }}>Clear search</button>
        {/if}
      </div>
    </form>
  {/if}

  {#if draft?.attempt && !pending}
    {@const attempt = draft.attempt}
    <div class="notice">
      <p role="alert">Could not confirm the capture change. You can safely retry it.</p>
      <div class="controls">
        <button onclick={() => apply(attempt)} disabled={!connected || disabled || Boolean(slotAction)
          || (attempt.command.kind === 'capture.create' ? !slotFree : !pageCurrent)}>Retry capture change</button>
        <button onclick={discard} {disabled}>Discard capture draft</button>
      </div>
    </div>
  {:else if writeError}
    <div class="notice">
      <p role="alert">{writeError}</p>
      {#if conflict && latestCapture}
        <dl>
          <dt>Latest saved text</dt>
          <dd class="capture-body">{latestCapture.body}</dd>
          <dt>Latest saved tags</dt>
          <dd class="capture-body">{tagsText(latestCapture) || 'None'}</dd>
        </dl>
        <button onclick={useLatest} disabled={!canChange}>Use latest revision</button>
      {:else if conflict && editor}
        {#if conflictReadFailed}<p>Could not load the latest capture.</p>
        {:else if reviewed === null || (reviewed && !canTriage(reviewed))}<p>This capture is no longer available to edit.</p>
        {:else if lookupId && reviewed === undefined}<p role="status">Loading the latest capture…</p>{/if}
      {/if}
    </div>
  {/if}

  {#if scopeKey && !disabled}
    {#if slotReadError}
      <div class="notice">
        <p role="alert">Could not check this device for a pending capture.</p>
        <button onclick={() => slotRefresh++}>Retry loading pending capture</button>
      </div>
    {:else if currentEntry}
      {@const entry = currentEntry}
      <div class="notice">
        <p role="status">Pending capture on this device.</p>
        <p class="capture-body">{entry.body}</p>
        <div class="controls">
          <button onclick={() => resolvePending()} disabled={!connected || Boolean(slotAction || draft?.attempt)}>
            Sync pending capture
          </button>
          {#if discardId !== entry.operationId}
            <button disabled={Boolean(slotAction || draft?.attempt)} onclick={() => discardId = entry.operationId}>Discard pending capture</button>
          {/if}
        </div>
        {#if discardId === entry.operationId}
          <p>Remove the local copy? An earlier sync may have already saved a copy in the workspace.</p>
          <div class="controls">
            <button onclick={() => discardId = ''}>Keep pending capture</button>
            <button disabled={Boolean(slotAction || draft?.attempt)} onclick={() => resolvePending(true)}>Confirm discard</button>
          </div>
        {/if}
      </div>
    {/if}
    {#if slotAction}<p role="status">{slotAction === 'save' ? 'Saving on this device…' : slotAction === 'sync' ? 'Syncing capture…' : 'Discarding capture…'}</p>{/if}
    {#if slotMessage}<p role="alert">{slotMessage}</p>{/if}
  {/if}

  {#if pending || confirmation}
    <p role="status">{pending ? 'Saving capture…' : confirmation}</p>
    {#if promotedPublicId}
      {@const publicId = promotedPublicId}
      <a href={taskHref(publicId)} onclick={event => onOpenTask(event, publicId)}>Open created task</a>
    {/if}
  {/if}

  {#if mode === 'capture'}
    <form class="editor" onsubmit={event => { event.preventDefault(); submitCreate(); }}>
      <label for={`${id}-body`}>Capture text</label>
      <textarea id={`${id}-body`} data-quick-capture bind:this={createInput} rows="5" maxlength={captureBodyLimit} required
        value={draft?.body ?? ''} readonly={checkingSlot} disabled={!canCreate && !canSaveOffline && !checkingSlot}
        oninput={event => updateDraft({ body: event.currentTarget.value })}
        onkeydown={event => {
          if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.isComposing) {
            event.preventDefault();
            submitCreate();
          }
        }}></textarea>
      <div class="controls">
        <button class="primary" disabled={(!canCreate && !canSaveOffline) || !draft?.body?.trim()}>
          {scopeKey && !connected ? 'Save on this device' : 'Save capture'}
        </button>
        {#if draft?.body && !draft.attempt}
          <button type="button" disabled={disabled || pending || Boolean(slotAction)} onclick={discard}>Discard capture draft</button>
        {/if}
      </div>
    </form>
  {:else}
    {#if editor}
      <form class="editor" onsubmit={submitEditor}>
        {#if editor.kind === 'edit'}
          <label for={`${id}-body`}>Capture text</label>
          <textarea id={`${id}-body`} bind:this={editorInput} rows="4" maxlength={captureBodyLimit} required
            value={editor.body} disabled={!canChange}
            oninput={event => updateDraft({ editor: { ...editor, body: event.currentTarget.value } })}></textarea>
          <label for={`${id}-tags`}>Tags</label>
          <textarea id={`${id}-tags`} rows="2" placeholder="One tag per line" value={editor.tags} disabled={!canChange}
            oninput={event => updateDraft({ editor: { ...editor, tags: event.currentTarget.value } })}></textarea>
        {:else}
          <label for={`${id}-title`}>Promoted task title</label>
          <input id={`${id}-title`} bind:this={editorInput} maxlength={titleLimit} required value={editor.title}
            disabled={!canChange} oninput={event => updateDraft({ editor: { ...editor, title: event.currentTarget.value } })} />
        {/if}
        <div class="controls">
          <button class="primary" disabled={!canChange || conflict || !hasCaptureDraft(draft)
            || !(editor.kind === 'edit' ? editor.body.trim() : editor.title.trim())}>
            {editor.kind === 'edit' ? 'Save changes' : 'Create task'}
          </button>
          {#if !draft?.attempt}<button type="button" onclick={discard}>Cancel capture edit</button>{/if}
        </div>
      </form>
    {/if}

    {#if page && snapshot && (!connected || !pageCurrent)}
      <p class="stale">Captures last confirmed <time datetime={snapshot.at.toISOString()}>{snapshot.at.toLocaleString()}</time>.
        {#if !connected}Offline.{:else if !pageCurrent}Checking for updates…{/if}</p>
    {/if}
    {#if readError}
      <div class="notice">
        <p role="alert">Could not load captures.</p>
        <button onclick={() => reload++} disabled={!connected || denied}>Retry loading captures</button>
      </div>
    {:else if !page}
      {#if connected}<p role="status">Loading captures…</p>{/if}
    {:else if !page.page.length}
      <p role="status">{searchText ? 'No matching captures.' : 'No captures to triage.'}</p>
    {:else}
      <ul aria-label="Captures" bind:this={list}>
        {#each page.page as capture, rowIndex (capture.publicId)}
          <li>
            <p class="capture-body" id={`${id}-result-${rowIndex}`}>{capture.body}</p>
            <div class="metadata">
              <!-- Manual is the common case; only unusual provenance earns a label on every row. -->
              {#if capture.source?.kind !== 'manual'}<span>{sourceLabel(capture.source)}</span>{/if}
              {#each capture.tags as tag, index (index)}<span>{tag}</span>{/each}
              {#if capture.promotedTaskPublicId}
                {@const publicId = capture.promotedTaskPublicId}
                <a href={taskHref(publicId)} aria-describedby={`${id}-result-${rowIndex}`}
                  onclick={event => onOpenTask(event, publicId)}>Open promoted task</a>
              {:else if capture.promotedTaskId}<span>Promoted to task</span>{/if}
              {#if capture.archivedAt !== undefined}<span>Archived</span>{/if}
            </div>
            {#if canTriage(capture)}
              <div class="controls row-actions">
                <button data-capture-edit={capture.publicId} onclick={() => openEditor(capture, 'edit')} disabled={!canChange || Boolean(editor)}>Edit capture</button>
                <button onclick={() => openEditor(capture, 'promote')} disabled={!canChange || Boolean(editor)}>Promote to task</button>
                <button onclick={() => startChange({ kind: 'capture.archive', publicId: capture.publicId, expectedRevision: capture.revision })}
                  disabled={!canChange || Boolean(editor)}>Archive capture</button>
              </div>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}

    {#if pageIndex > 0 || (page && !page.isDone)}
      <nav class="controls" aria-label="Capture pages">
        <button onclick={() => goToPage(-1)} disabled={lockPages || pageIndex === 0}>Previous capture page</button>
        <button onclick={() => goToPage(1)} disabled={lockPages || !page || page.isDone}>Next capture page</button>
      </nav>
    {/if}
  {/if}
</section>

<style>
  .captures { min-inline-size: 0; }
  h1, h2 { margin: 0; line-height: 1.15; }
  h1 { font-size: clamp(1.55rem, 5vw, 2rem); }
  /* In the Tasks page this is a secondary section: a small heading and quiet controls. */
  h2 { font-size: 0.9375rem; font-weight: 650; color: var(--planner-text-muted); }
  .search { display: block; margin-block: 0.5rem; }
  .search .controls { flex-wrap: nowrap; }
  .editor, li { display: grid; gap: 0.375rem; }
  .editor, .notice { margin-block: 1rem; }
  .controls, .metadata { display: flex; flex-wrap: wrap; gap: 0.5rem; }
  .metadata { color: var(--planner-text-muted); font-size: 0.8125rem; overflow-wrap: anywhere; }
  .metadata:empty { display: none; }
  label { font-size: 0.9rem; font-weight: 600; }
  input, textarea, button {
    box-sizing: border-box;
    min-block-size: var(--planner-target);
    min-inline-size: 0;
    padding: 0.5rem 0.65rem;
    border: 1px solid var(--planner-control-border);
    border-radius: var(--planner-radius);
    background: var(--planner-surface);
    color: var(--planner-text);
    font: inherit;
  }
  input[type='search'] { flex: 1 1 9rem; border-color: transparent; background: var(--planner-hover); }
  input[type='search']:focus-visible { border-color: var(--planner-control-border); }
  .search button, .row-actions button {
    border-color: transparent;
    background: transparent;
    color: var(--planner-text-muted);
    font-size: 0.875rem;
    font-weight: 550;
  }
  .row-actions { gap: 0.125rem; margin-inline-start: -0.65rem; }
  /* A fine pointer at any width floats the actions over the row's end on hover or keyboard focus,
     so they reserve no space beneath each capture. Touch keeps them as a visible row. */
  @media (hover: hover) and (pointer: fine) {
    li { position: relative; }
    li .row-actions {
      position: absolute;
      inset-block-start: 0.25rem;
      inset-inline-end: 0;
      flex-wrap: nowrap;
      margin: 0;
      padding-inline-start: 1.5rem;
      background: linear-gradient(to right, transparent, var(--planner-background) 1.5rem);
    }
    li:not(:hover, :focus-within) .row-actions { opacity: 0; }
  }
  @media (hover: hover) {
    .search button:not(:disabled):hover, .row-actions button:not(:disabled):hover { background: var(--planner-hover); color: var(--planner-text); border-color: transparent; }
    .row-actions button { min-block-size: 2.25rem; }
  }
  textarea { max-inline-size: 100%; resize: vertical; }
  button:not(:disabled) { cursor: pointer; }
  button:disabled { opacity: 0.6; }
  .primary { border-color: var(--planner-accent); background: var(--planner-accent); color: var(--planner-on-accent); }
  a { color: var(--planner-accent); }
  ul { list-style: none; margin-block: 0.5rem; padding: 0; }
  li { padding-block: 0.625rem 0.375rem; border-block-start: 1px solid var(--planner-border); }
  li:last-child { border-block-end: 1px solid var(--planner-border); }
  .capture-body { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
  .stale { color: var(--planner-warning); font-size: var(--planner-caption); }
  .notice { border-inline-start: 0.2rem solid var(--planner-error); padding-inline-start: 0.75rem; }
  .notice p { margin: 0 0 0.5rem; }
  .sr-only { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
</style>
