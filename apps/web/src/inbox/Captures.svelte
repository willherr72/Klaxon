<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte';
  import type { ConvexClient } from 'convex/browser';
  import { ConvexError } from 'convex/values';
  import { errorCode, pageSize, titleLimit } from '../contracts';
  import { taskHref } from '../planner-route';
  import { watchQuery } from '../watch-query';
  import Icon from '../ui/Icon.svelte';
  import PageHeader from '../ui/PageHeader.svelte';
  import Panel from '../ui/Panel.svelte';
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
    (editButton || createInput || heading || document.getElementById(`${id}-heading`))?.focus();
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

{#snippet notices()}
  {#if draft?.attempt && !pending}
    {@const attempt = draft.attempt}
    <div class="notice error">
      <Icon name="alert" />
      <div>
        <p role="alert">Could not confirm the capture change. You can safely retry it.</p>
        <div class="controls">
          <button class="strong" onclick={() => apply(attempt)} disabled={!connected || disabled || Boolean(slotAction)
            || (attempt.command.kind === 'capture.create' ? !slotFree : !pageCurrent)}>Retry capture change</button>
          <button onclick={discard} {disabled}>Discard capture draft</button>
        </div>
      </div>
    </div>
  {:else if writeError}
    <div class="notice error">
      <Icon name="alert" />
      <div>
        <p role="alert">{writeError}</p>
        {#if conflict && latestCapture}
          <dl>
            <dt>Latest saved text</dt>
            <dd class="capture-body">{latestCapture.body}</dd>
            <dt>Latest saved tags</dt>
            <dd class="capture-body">{tagsText(latestCapture) || 'None'}</dd>
          </dl>
          <div class="controls"><button class="strong" onclick={useLatest} disabled={!canChange}>Use latest revision</button></div>
        {:else if conflict && editor}
          {#if conflictReadFailed}<p>Could not load the latest capture.</p>
          {:else if reviewed === null || (reviewed && !canTriage(reviewed))}<p>This capture is no longer available to edit.</p>
          {:else if lookupId && reviewed === undefined}<p role="status">Loading the latest capture…</p>{/if}
        {/if}
      </div>
    </div>
  {/if}

  {#if scopeKey && !disabled}
    {#if slotReadError}
      <div class="notice error">
        <Icon name="alert" />
        <div>
          <p role="alert">Could not check this device for a pending capture.</p>
          <div class="controls"><button onclick={() => slotRefresh++}>Retry loading pending capture</button></div>
        </div>
      </div>
    {:else if currentEntry}
      {@const entry = currentEntry}
      <div class="notice pending">
        <Icon name="clock" />
        <div>
          <p role="status">Pending capture on this device.</p>
          <p class="capture-body">{entry.body}</p>
          <div class="controls">
            <button class="strong" onclick={() => resolvePending()} disabled={!connected || Boolean(slotAction || draft?.attempt)}>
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
      </div>
    {/if}
    {#if slotAction}<p class="status-line" role="status">{slotAction === 'save' ? 'Saving on this device…' : slotAction === 'sync' ? 'Syncing capture…' : 'Discarding capture…'}</p>{/if}
    {#if slotMessage}<p class="status-line problem" role="alert">{slotMessage}</p>{/if}
  {/if}

  {#if pending || confirmation}
    <p class="status-line" role="status">
      {#if !pending}<Icon name="check" />{/if}<span>{pending ? 'Saving capture…' : confirmation}</span>
      {#if promotedPublicId}
        {@const publicId = promotedPublicId}
        <a href={taskHref(publicId)} onclick={event => onOpenTask(event, publicId)}>Open created task</a>
      {/if}
    </p>
  {/if}
{/snippet}

{#if mode === 'capture'}
  <section class="captures capture-mode" aria-labelledby={`${id}-heading`}>
    <PageHeader eyebrow="Workspace" title="Capture" subtitle="Get it out of your head. Sort it later from the Inbox."
      headingId={`${id}-heading`} bind:heading />
    <Panel title="Quick capture" subtitle="Free text only. No project, date or time block needed.">
      {@render notices()}
      <form class="editor" onsubmit={event => { event.preventDefault(); submitCreate(); }}>
        <label for={`${id}-body`}>Capture text</label>
        <textarea id={`${id}-body`} data-quick-capture bind:this={createInput} rows="6" maxlength={captureBodyLimit} required
          placeholder="What’s on your mind?" aria-describedby={`${id}-shortcut`}
          value={draft?.body ?? ''} readonly={checkingSlot} disabled={!canCreate && !canSaveOffline && !checkingSlot}
          oninput={event => updateDraft({ body: event.currentTarget.value })}
          onkeydown={event => {
            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.isComposing) {
              event.preventDefault();
              submitCreate();
            }
          }}></textarea>
        <div class="editor-foot">
          <small id={`${id}-shortcut`}>{scopeKey && !connected ? 'Offline: saves on this device and syncs later.' : 'Ctrl+Enter saves.'}</small>
          <div class="controls">
            {#if draft?.body && !draft.attempt}
              <button type="button" disabled={disabled || pending || Boolean(slotAction)} onclick={discard}>Discard capture draft</button>
            {/if}
            <button class="primary" disabled={(!canCreate && !canSaveOffline) || !draft?.body?.trim()}>
              <Icon name="capture" />{scopeKey && !connected ? 'Save on this device' : 'Save capture'}
            </button>
          </div>
        </div>
      </form>
    </Panel>
  </section>
{:else}
  <Panel title="Captures" subtitle="Thoughts and shares waiting to become tasks" headingId={`${id}-heading`} class="captures">
    <form class="search" role="search" onsubmit={event => { event.preventDefault(); changeSearch(searchInput); }}>
      <label class="sr-only" for={`${id}-search`}>Search captures</label>
      <div class="search-field">
        <Icon name="search" />
        <input id={`${id}-search`} type="search" placeholder="Search captures" bind:value={searchInput} maxlength={captureSearchLimit} disabled={lockPages} />
      </div>
      <button disabled={lockPages}>Search</button>
      {#if searchText}
        <button type="button" disabled={lockPages} onclick={() => { searchInput = ''; changeSearch(''); }}>Clear search</button>
      {/if}
    </form>

    {@render notices()}

    {#if editor}
      <form class="editor inline" onsubmit={submitEditor}>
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
        <div class="controls end">
          {#if !draft?.attempt}<button type="button" onclick={discard}>Cancel capture edit</button>{/if}
          <button class="primary" disabled={!canChange || conflict || !hasCaptureDraft(draft)
            || !(editor.kind === 'edit' ? editor.body.trim() : editor.title.trim())}>
            {editor.kind === 'edit' ? 'Save changes' : 'Create task'}
          </button>
        </div>
      </form>
    {/if}

    {#if page && snapshot && (!connected || !pageCurrent)}
      <p class="stale">Captures last confirmed <time datetime={snapshot.at.toISOString()}>{snapshot.at.toLocaleString()}</time>.
        {#if !connected}Offline.{:else if !pageCurrent}Checking for updates…{/if}</p>
    {/if}
    {#if readError}
      <div class="notice error">
        <Icon name="alert" />
        <div>
          <p role="alert">Could not load captures.</p>
          <div class="controls"><button onclick={() => reload++} disabled={!connected || denied}>Retry loading captures</button></div>
        </div>
      </div>
    {:else if !page}
      {#if connected}<p class="empty" role="status">Loading captures…</p>
      {:else}<p class="empty" role="status">Offline. Captures load when you reconnect.</p>{/if}
    {:else if !page.page.length}
      <p class="empty" role="status">{searchText ? 'No matching captures.' : 'No captures to triage.'}</p>
    {:else}
      <ul aria-label="Captures" bind:this={list}>
        {#each page.page as capture, rowIndex (capture.publicId)}
          <li>
            <p class="capture-body" id={`${id}-result-${rowIndex}`}>{capture.body}</p>
            <div class="metadata">
              <!-- Manual is the common case; only unusual provenance earns a label on every row. -->
              {#if capture.source?.kind !== 'manual'}<span class="origin">{sourceLabel(capture.source)}</span>{/if}
              {#each capture.tags as tag, index (index)}<span class="tag">{tag}</span>{/each}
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
      <nav class="pager" aria-label="Capture pages">
        <button onclick={() => goToPage(-1)} disabled={lockPages || pageIndex === 0}>Previous capture page</button>
        <button onclick={() => goToPage(1)} disabled={lockPages || !page || page.isDone}>Next capture page</button>
      </nav>
    {/if}
  </Panel>
{/if}

<style>
  .sr-only { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .capture-mode { max-inline-size: 900px; }
  label { color: var(--planner-text-secondary); font-size: 12px; font-weight: 550; }
  input, textarea, button {
    box-sizing: border-box;
    min-inline-size: 0;
    font: inherit;
  }
  textarea {
    inline-size: 100%;
    max-inline-size: 100%;
    padding: 10px 12px;
    border: 1px solid var(--planner-border);
    border-radius: 8px;
    background: var(--planner-surface-sunken);
    color: var(--planner-text);
    font-size: 13.5px;
    line-height: 1.5;
    resize: vertical;
  }
  textarea:focus-visible, input:focus-visible { border-color: var(--planner-accent); }
  .controls { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .controls.end { justify-content: flex-end; }
  .controls button, .pager button, .search button {
    min-block-size: 32px;
    padding: 5px 11px;
    border: 1px solid var(--planner-border);
    border-radius: 6px;
    background: transparent;
    color: var(--planner-text-secondary);
    font-size: 12.5px;
    font-weight: 550;
  }
  .controls button.strong:enabled { border-color: transparent; background: var(--planner-accent); color: var(--planner-on-accent); font-weight: 650; }
  .controls .primary {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    border-color: transparent;
    background: var(--planner-accent);
    color: var(--planner-on-accent);
    font-weight: 650;
  }
  .controls .primary :global(.k-icon) { inline-size: 15px; block-size: 15px; }
  @media (hover: hover) {
    .controls :is(.primary, .strong):not(:disabled):hover { background: var(--planner-accent-strong); color: var(--planner-on-accent); }
  }
  a { color: var(--planner-accent); font-weight: 550; }

  /* Capture page: one roomy field, the save action under it. */
  .editor { display: grid; gap: 6px; padding: 14px 16px 16px; }
  .editor.inline {
    border-block-end: 1px solid var(--planner-border);
    background: color-mix(in srgb, var(--planner-surface-active) 35%, var(--planner-surface));
  }
  .editor input {
    min-block-size: 36px;
    padding: 6px 10px;
    border: 1px solid var(--planner-border);
    border-radius: 7px;
    background: var(--planner-surface-sunken);
    color: var(--planner-text);
    font-size: 13.5px;
  }
  .editor-foot { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; margin-block-start: 4px; }
  .editor-foot small { color: var(--planner-text-muted); font-size: 11.5px; }

  /* Inbox search: a toolbar under the panel head. */
  .search { display: flex; align-items: center; gap: 6px; padding: 8px 12px; border-block-end: 1px solid var(--planner-border); }
  .search-field { display: flex; flex: 1 1 9rem; align-items: center; gap: 6px; min-inline-size: 0; padding-inline: 9px;
    border: 1px solid var(--planner-border); border-radius: 7px; background: var(--planner-surface-sunken); color: var(--planner-text-muted); }
  .search-field:focus-within { border-color: var(--planner-accent); }
  .search-field :global(.k-icon) { inline-size: 14px; block-size: 14px; }
  .search-field input { flex: 1; min-block-size: 32px; padding: 4px 0; border: 0; background: transparent; color: var(--planner-text); font-size: 12.5px; outline: none; }
  .search-field input:disabled { border: 0; background: transparent; }
  .search button { border-color: transparent; }

  /* Notices: recovery and device-pending states stay next to the list they affect. */
  .notice {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    margin: 12px 16px 0;
    padding: 10px 12px;
    border: 1px solid var(--planner-border);
    border-radius: 8px;
    color: var(--planner-text);
    font-size: 12.5px;
  }
  .notice > :global(.k-icon) { inline-size: 16px; block-size: 16px; margin-block-start: 1px; color: var(--planner-warning); }
  .notice.error { border-color: color-mix(in srgb, var(--planner-error) 40%, var(--planner-border)); }
  .notice.error > :global(.k-icon) { color: var(--planner-error); }
  .notice > div { display: grid; gap: 8px; min-inline-size: 0; }
  .notice p, .notice dl { margin: 0; }
  .notice dt { color: var(--planner-text-muted); }
  .notice dd { margin: 0 0 4px; }
  .status-line { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin: 10px 16px 0; color: var(--planner-text-muted); font-size: 12.5px; }
  .status-line :global(.k-icon) { inline-size: 14px; block-size: 14px; color: var(--planner-success); }
  .status-line.problem { color: var(--planner-error); }
  .stale { margin: 10px 16px 0; color: var(--planner-warning); font-size: 12px; }
  .empty { margin: 0; padding: 25px 16px; color: var(--planner-text-muted); font-size: 13px; text-align: center; }

  /* Capture rows: the body carries the row; provenance and tags are a quiet metadata line. */
  ul { margin: 0; padding: 0; list-style: none; }
  li {
    --row-background: var(--planner-surface);
    display: grid;
    gap: 6px;
    padding: 10px 16px;
    border-block-end: 1px solid var(--planner-border);
    background: var(--row-background);
  }
  li:last-child { border-block-end: 0; }
  .capture-body { margin: 0; color: var(--planner-text); font-size: 13.5px; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; }
  .metadata { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; color: var(--planner-text-muted); font-size: 11.5px; overflow-wrap: anywhere; }
  .metadata:empty { display: none; }
  .metadata .tag { padding: 0 6px; border: 1px solid var(--planner-border); border-radius: 5px; background: var(--planner-hover); }
  .row-actions { gap: 2px; margin-inline-start: -8px; }
  .row-actions button { border-color: transparent; color: var(--planner-text-muted); }
  :global(.k-panel.captures) { container-type: inline-size; }
  @media (hover: hover) and (pointer: fine) {
    li:hover { --row-background: var(--planner-hover); }
  }
  /* In a wide panel a fine pointer floats the actions over the row's end on hover or keyboard focus,
     so they reserve no space beneath each capture. Touch and the narrow Inbox column keep a visible row. */
  @container (min-width: 36rem) {
    @media (hover: hover) and (pointer: fine) {
      li { position: relative; }
      li .row-actions {
        position: absolute;
        inset-block-start: 5px;
        inset-inline-end: 8px;
        flex-wrap: nowrap;
        margin: 0;
        padding-inline-start: 24px;
        background: linear-gradient(to right, transparent, var(--row-background) 24px);
      }
      li:not(:hover, :focus-within) .row-actions { opacity: 0; }
    }
  }
  @media (hover: hover) {
    .controls button:not(:disabled, .primary, .strong):hover, .search button:not(:disabled):hover {
      background: var(--planner-hover); color: var(--planner-text);
    }
    li:hover .row-actions button:not(:disabled):hover { background: var(--planner-surface); border-color: var(--planner-border); }
  }
  .pager { display: flex; justify-content: space-between; gap: 8px; padding: 8px 12px; border-block-start: 1px solid var(--planner-border); }

  @media (max-width: 50rem) {
    .controls button, .pager button, .search button { min-block-size: var(--planner-target); }
    .search-field input, .editor input { min-block-size: var(--planner-target); font-size: 16px; }
    textarea { font-size: 16px; }
    .editor { padding: 12px 13px 14px; }
    .editor-foot .controls { flex: 1; justify-content: flex-end; }
    li { padding: 11px 13px; }
    .notice, .status-line, .stale { margin-inline: 13px; }
  }
</style>
