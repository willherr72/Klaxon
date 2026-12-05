<script lang="ts">
  import { onDestroy, onMount, tick, untrack, type Snippet } from 'svelte';
  import type { ConvexClient } from 'convex/browser';
  import { ConvexError } from 'convex/values';
  import { errorCode, pageSize, titleLimit } from '../contracts';
  import { taskHref } from '../planner-route';
  import { watchQuery } from '../watch-query';
  import Icon from '../ui/Icon.svelte';
  import '../ui/phone-pages.css';
  import { nativeSession, nativeInvoke } from '../native-development';
  import { captureCreate, confirmsCapture, type CaptureScope, type PendingCapture } from './pending-capture';
  import {
    captureApi, captureBodyLimit, captureSearchLimit, hasCaptureDraft, sourceLabel, tagsText,
    type Capture, type CaptureCommand, type CaptureDraft, type CaptureEditor, type CaptureOperation, type CapturePage,
  } from './capture-contract';

  /**
   * Thoughts: quick captures, shares from other apps and Klaxon 1 thoughts, on the Notes page's Thoughts tab. The list
   * searches, edits, promotes to a task and archives; the composer saves a new thought, or keeps it on this device
   * while offline. On a phone the composer sits at the bottom of the screen, above the tab bar and the keyboard.
   */
  interface Props {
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
    /** The Notes and Thoughts tabs, shown in the header. */
    tabs?: Snippet;
  }

  let {
    client, workspaceId, connected, connectionCount, disabled, offlineScope, confirmOfflineScope,
    draft = $bindable(), onUnauthenticated, onWorkspaceUnavailable, onOpenTask, tabs,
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
  /** The composer's height, so the end of the list can scroll clear of it on a phone. */
  let composerHeight = $state(0);
  /** How much of the window the on-screen keyboard covers, where the browser leaves the page its full height. */
  let keyboard = $state(0);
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
  /** Nothing is being written, so a new write can start. */
  const canWrite = $derived(connected && !denied && !disabled && !pending && !draft?.attempt && !slotAction);
  /** Changes to a listed thought also need the list to be current, so they are made over its latest revision. */
  const canChange = $derived(canWrite && pageCurrent);
  const canCreate = $derived(canWrite && slotFree && !editor);
  /** The editor's thought is on the shown page, so the editor opens in its row. */
  const editorInRow = $derived(Boolean(editor && page?.page.some(item => item.publicId === editor.capture.publicId)));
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

  // An on-screen keyboard that covers the page without resizing it would cover the composer too; lift it clear.
  onMount(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const measure = () => {
      keyboard = Math.max(0, Math.round(window.innerHeight - viewport.height - viewport.offsetTop));
    };
    measure();
    viewport.addEventListener('resize', measure);
    viewport.addEventListener('scroll', measure);
    return () => {
      viewport.removeEventListener('resize', measure);
      viewport.removeEventListener('scroll', measure);
    };
  });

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
      writeError = 'Shorten the thought and save again. Your draft is still here.';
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
      settle({ body: undefined, localSave: undefined });
    } catch (reason) {
      if (isCurrent(key)) slotMessage = reason === 'pending-capture-exists'
        ? 'This device already has a pending thought. Sync or discard it in its original workspace. Your draft is still here.'
        : 'Could not confirm the save on this device. Check the pending thought and retry.';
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
      confirmation = discard ? 'Pending thought discarded.' : 'Thought synced.';
    } catch (reason) {
      if (!isCurrent(key)) return;
      const code = errorCode(reason);
      if (accessLost(code)) return;
      if (code === 'INVALID_ARGUMENT' || code === 'OPERATION_ID_CONFLICT' || code === 'ALREADY_EXISTS') {
        slotMessage = 'The workspace rejected this thought. Copy its text before discarding it.';
      } else {
        slotMessage = received || discard ? 'Could not confirm removal of the local copy. Retry to check.'
          : 'Could not confirm the sync. Retry with the same thought.';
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
    if (!connected || generation === undefined || denied) return;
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

  /** Apply a change that clears part of the draft; a draft with nothing left in it is no draft. */
  function settle(patch: Partial<CaptureDraft>) {
    const next = { ...draft, ...patch };
    draft = next.body || next.editor || next.attempt || next.localSave ? next : undefined;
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

  /** Give up the composer's text. */
  function discardBody() {
    if (disabled || pending || slotAction) return;
    settle({ body: undefined, localSave: undefined });
    writeError = '';
    void tick().then(() => createInput?.focus());
  }

  /** Close the editor, or give up a change that could not be confirmed, keeping whatever the composer holds. */
  function discard() {
    if (disabled || pending || slotAction) return;
    const attempt = draft?.attempt;
    const publicId = editor?.capture.publicId ?? attempt?.command.publicId;
    settle(attempt?.command.kind === 'capture.create'
      ? { attempt: undefined, body: undefined, localSave: undefined } : { attempt: undefined, editor: undefined });
    writeError = '';
    conflict = false;
    void restoreFocus(publicId);
  }

  function startChange(command: CaptureCommand) {
    // A new thought does not wait for the list; a change to a listed one does.
    if (command.kind === 'capture.create' ? !canCreate : !canChange) return;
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
      'capture.create': 'Thought saved.',
      'capture.update': 'Thought updated.',
      'capture.promote': 'Task created.',
      'capture.archive': 'Thought archived.',
    };
    try {
      await client.mutation(captureApi.apply, attempt);
      if (destroyed || denied) return;
      // A new thought empties the composer; a change to a listed one closes its editor and leaves the composer be.
      settle(attempt.command.kind === 'capture.create' ? { attempt: undefined, body: undefined, localSave: undefined }
        : { attempt: undefined, editor: undefined });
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
          writeError = 'Shorten the thought and save again. Your draft is still here.';
        } else {
          writeError = conflict ? 'This thought changed elsewhere.' : 'The workspace rejected this thought change.';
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

{#snippet changeNotices()}
  {#if draft?.attempt && !pending}
    {@const attempt = draft.attempt}
    <div class="thought-notice error">
      <Icon name="alert" />
      <div>
        <p role="alert">Could not confirm the thought change. You can safely retry it.</p>
        <div class="thought-controls">
          <button type="button" class="kp-sm kp-sm-primary" onclick={() => apply(attempt)} disabled={!connected || disabled || Boolean(slotAction)
            || (attempt.command.kind === 'capture.create' ? !slotFree : !pageCurrent)}>Retry thought change</button>
          <button type="button" class="kp-sm" onclick={discard} {disabled}>{attempt.command.kind === 'capture.create' ? 'Discard thought draft' : 'Discard change'}</button>
        </div>
      </div>
    </div>
  {:else if writeError}
    <div class="thought-notice error">
      <Icon name="alert" />
      <div>
        <p role="alert">{writeError}</p>
        {#if conflict && latestCapture}
          <dl>
            <dt>Latest saved text</dt>
            <dd class="thought-body">{latestCapture.body}</dd>
            <dt>Latest saved tags</dt>
            <dd class="thought-body">{tagsText(latestCapture) || 'None'}</dd>
          </dl>
          <div class="thought-controls"><button type="button" class="kp-sm kp-sm-primary" onclick={useLatest} disabled={!canChange}>Use latest revision</button></div>
        {:else if conflict && editor}
          {#if conflictReadFailed}<p>Could not load the latest thought.</p>
          {:else if reviewed === null || (reviewed && !canTriage(reviewed))}<p>This thought is no longer available to edit.</p>
          {:else if lookupId && reviewed === undefined}<p role="status">Loading the latest thought…</p>{/if}
        {/if}
      </div>
    </div>
  {/if}
{/snippet}

{#snippet deviceNotices()}
  {#if scopeKey && !disabled}
    {#if slotReadError}
      <div class="thought-notice error">
        <Icon name="alert" />
        <div>
          <p role="alert">Could not check this device for a pending thought.</p>
          <div class="thought-controls"><button class="kp-sm" onclick={() => slotRefresh++}>Retry loading pending thought</button></div>
        </div>
      </div>
    {:else if currentEntry}
      {@const entry = currentEntry}
      <div class="thought-notice pending">
        <Icon name="clock" />
        <div>
          <p role="status">Pending thought on this device.</p>
          <p class="thought-body">{entry.body}</p>
          <div class="thought-controls">
            <button class="kp-sm kp-sm-primary" onclick={() => resolvePending()} disabled={!connected || Boolean(slotAction || draft?.attempt)}>
              Sync pending thought
            </button>
            {#if discardId !== entry.operationId}
              <button class="kp-sm" disabled={Boolean(slotAction || draft?.attempt)} onclick={() => discardId = entry.operationId}>Discard pending thought</button>
            {/if}
          </div>
          {#if discardId === entry.operationId}
            <p>Remove the local copy? An earlier sync may have already saved a copy in the workspace.</p>
            <div class="thought-controls">
              <button class="kp-sm" onclick={() => discardId = ''}>Keep pending thought</button>
              <button class="kp-sm" disabled={Boolean(slotAction || draft?.attempt)} onclick={() => resolvePending(true)}>Confirm discard</button>
            </div>
          {/if}
        </div>
      </div>
    {/if}
    {#if slotAction}<p class="thought-status" role="status">{slotAction === 'save' ? 'Saving on this device…' : slotAction === 'sync' ? 'Syncing thought…' : 'Discarding thought…'}</p>{/if}
    {#if slotMessage}<p class="thought-status problem" role="alert">{slotMessage}</p>{/if}
  {/if}

  {#if pending || confirmation}
    <p class="thought-status" role="status">
      {#if !pending}<Icon name="check" />{/if}<span>{pending ? 'Saving thought…' : confirmation}</span>
      {#if promotedPublicId}
        {@const publicId = promotedPublicId}
        <a href={taskHref(publicId)} onclick={event => onOpenTask(event, publicId)}>Open created task</a>
      {/if}
    </p>
  {/if}
{/snippet}

{#snippet editorForm()}
  {#if editor}
    <form class="thought-editor" onsubmit={submitEditor}>
      {@render changeNotices()}
      {#if editor.kind === 'edit'}
        <label for={`${id}-body`}>Thought text</label>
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
      <div class="thought-controls end">
        {#if !draft?.attempt}<button type="button" class="kp-sm" onclick={discard}>Cancel edit</button>{/if}
        <button class="kp-sm kp-sm-primary" disabled={!canChange || conflict || !hasCaptureDraft(draft)
          || !(editor.kind === 'edit' ? editor.body.trim() : editor.title.trim())}>
          {editor.kind === 'edit' ? 'Save changes' : 'Create task'}
        </button>
      </div>
    </form>
  {/if}
{/snippet}

<section class="kp thoughts" aria-label="Thoughts" style:--thought-composer={composerHeight + 'px'} style:--thought-keyboard={keyboard + 'px'}>
  <header class="kp-head thoughts-head">
    <div class="kp-title">
      <h1 id={`${id}-heading`} tabindex="-1" bind:this={heading}>Notes</h1>
      <p>Thoughts and things you share</p>
    </div>
    {@render tabs?.()}
  </header>

  <!-- The composer. On a phone it is fixed above the tab bar, or above the keyboard while one is open. -->
  <form class="thought-composer" data-no-swipe data-keyboard={keyboard > 0 || undefined} bind:offsetHeight={composerHeight}
    onsubmit={event => { event.preventDefault(); submitCreate(); }}>
    {#if !editor}{@render changeNotices()}{/if}
    {#if scopeKey && !connected}<small class="thought-hint">Offline: saves on this device and syncs later.</small>{/if}
    <div class="thought-composer-row">
      <label class="kp-sr" for={`${id}-new`}>New thought</label>
      <textarea id={`${id}-new`} data-quick-capture bind:this={createInput} rows="1" maxlength={captureBodyLimit} required
        placeholder="What’s on your mind?" aria-describedby={`${id}-shortcut`}
        value={draft?.body ?? ''} readonly={checkingSlot} disabled={!canCreate && !canSaveOffline && !checkingSlot}
        oninput={event => updateDraft({ body: event.currentTarget.value })}
        onkeydown={event => {
          if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.isComposing) {
            event.preventDefault();
            submitCreate();
          }
        }}></textarea>
      <div class="thought-composer-actions">
        {#if draft?.body && !draft.attempt}
          <button type="button" class="kp-iconbtn thought-discard" aria-label="Discard thought draft"
            disabled={disabled || pending || Boolean(slotAction)} onclick={discardBody}><Icon name="close" /></button>
        {/if}
        <!-- A phone shows the action as an arrow beside the field, which keeps the field wide; the name stays for every reader. -->
        <button class="kp-sm kp-sm-primary thought-save" disabled={(!canCreate && !canSaveOffline) || !draft?.body?.trim()}>
          <Icon name="right" /><span class="thought-save-label">{scopeKey && !connected ? 'Save on this device' : 'Save thought'}</span>
        </button>
      </div>
    </div>
    <small class="kp-sr" id={`${id}-shortcut`}>Ctrl+Enter saves.</small>
  </form>

  <form class="thought-search" role="search" onsubmit={event => { event.preventDefault(); changeSearch(searchInput); }}>
    <div class="kp-add thought-search-field">
      <Icon name="search" />
      <label class="kp-sr" for={`${id}-search`}>Search thoughts</label>
      <input id={`${id}-search`} type="search" placeholder="Search thoughts" bind:value={searchInput} maxlength={captureSearchLimit} disabled={lockPages} />
    </div>
    <button class="kp-sm" disabled={lockPages}>Search</button>
    {#if searchText}
      <button type="button" class="kp-sm" disabled={lockPages} onclick={() => { searchInput = ''; changeSearch(''); }}>Clear search</button>
    {/if}
  </form>

  {@render deviceNotices()}
  {#if editor && !editorInRow}{@render editorForm()}{/if}

  {#if page && snapshot && (!connected || !pageCurrent)}
    <p class="thought-stale">Thoughts last confirmed <time datetime={snapshot.at.toISOString()}>{snapshot.at.toLocaleString()}</time>.
      {#if !connected}Offline.{:else if !pageCurrent}Checking for updates…{/if}</p>
  {/if}
  {#if readError}
    <div class="thought-notice error">
      <Icon name="alert" />
      <div>
        <p role="alert">Could not load thoughts.</p>
        <div class="thought-controls"><button class="kp-sm" onclick={() => reload++} disabled={!connected || denied}>Retry loading thoughts</button></div>
      </div>
    </div>
  {:else if !page}
    {#if connected}<p class="kp-empty" role="status">Loading thoughts…</p>
    {:else}<p class="kp-empty" role="status">Offline. Thoughts load when you reconnect.</p>{/if}
  {:else if !page.page.length}
    <p class="kp-empty" role="status">{searchText ? 'No matching thoughts.' : 'No thoughts yet.'}</p>
  {:else}
    <ul class="kp-list thought-list" aria-label="Thoughts" bind:this={list}>
      {#each page.page as capture, rowIndex (capture.publicId)}
        {@const editing = editor?.capture.publicId === capture.publicId}
        <li class="kp-card thought" data-editing={editing || undefined}>
          {#if !editing || editor?.kind === 'promote'}
            <p class="thought-body" id={`${id}-result-${rowIndex}`}>{capture.body}</p>
          {/if}
          {#if editing}
            {@render editorForm()}
          {:else}
            <div class="kp-meta kp-meta-flush thought-meta">
              <!-- Typed here is the common case; only other provenance earns a label on every row. -->
              {#if capture.source?.kind !== 'manual'}<span class="thought-origin">{sourceLabel(capture.source)}</span>{/if}
              {#each capture.tags as tag, index (index)}<span class="kp-badge">{tag}</span>{/each}
              {#if capture.promotedTaskPublicId}
                {@const publicId = capture.promotedTaskPublicId}
                <a href={taskHref(publicId)} aria-describedby={`${id}-result-${rowIndex}`}
                  onclick={event => onOpenTask(event, publicId)}>Open promoted task</a>
              {:else if capture.promotedTaskId}<span>Promoted to task</span>{/if}
              {#if capture.archivedAt !== undefined}<span>Archived</span>{/if}
            </div>
            {#if canTriage(capture)}
              <div class="row-actions">
                <button class="kp-sm" data-capture-edit={capture.publicId} aria-describedby={`${id}-result-${rowIndex}`}
                  onclick={() => openEditor(capture, 'edit')} disabled={!canChange || Boolean(editor)}>Edit</button>
                <button class="kp-sm" aria-describedby={`${id}-result-${rowIndex}`}
                  onclick={() => openEditor(capture, 'promote')} disabled={!canChange || Boolean(editor)}>Promote to task</button>
                <button class="kp-sm" aria-describedby={`${id}-result-${rowIndex}`}
                  onclick={() => startChange({ kind: 'capture.archive', publicId: capture.publicId, expectedRevision: capture.revision })}
                  disabled={!canChange || Boolean(editor)}>Archive</button>
              </div>
            {/if}
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  {#if pageIndex > 0 || (page && !page.isDone)}
    <nav class="thought-pager" aria-label="Thought pages">
      <button class="kp-sm" onclick={() => goToPage(-1)} disabled={lockPages || pageIndex === 0}>Previous page</button>
      <button class="kp-sm" onclick={() => goToPage(1)} disabled={lockPages || !page || page.isDone}>Next page</button>
    </nav>
  {/if}
</section>

<style>
  .thoughts { --thought-composer: 0px; --thought-keyboard: 0px; }
  .thoughts-head { flex-wrap: wrap; row-gap: 8px; }
  .thoughts :is(textarea, input) { box-sizing: border-box; min-inline-size: 0; }
  label { color: var(--planner-text-secondary); font-size: 12px; font-weight: 550; }
  a { color: var(--planner-accent); font-weight: 550; }

  /* The composer: a field that grows with what is typed, and its Save beside it. */
  .thought-composer { display: flex; flex-direction: column; gap: 8px; }
  .thought-composer-row { display: flex; align-items: flex-end; gap: 8px; }
  .thought-composer textarea {
    flex: 1 1 auto;
    /* Only the height follows the text; the width is the row's. */
    inline-size: 100%;
    field-sizing: content;
    min-block-size: 44px;
    max-block-size: 40dvh;
    padding: 11px 14px;
    border: 1px solid var(--planner-border);
    border-radius: 22px;
    background: var(--planner-surface-sunken, var(--kp-card));
    color: var(--planner-text);
    font-size: 16px;
    line-height: 20px;
    resize: none;
  }
  .thought-composer textarea:focus-visible { border-color: var(--planner-accent); outline: none; }
  .thought-composer-actions { display: flex; align-items: center; gap: 4px; flex: none; min-block-size: 44px; }
  .thought-composer-actions .kp-sm { border-radius: 22px; }
  .thought-save :global(.k-icon) { display: none; }
  .thought-hint { color: var(--planner-text-muted); font-size: 12px; }

  /* Search: a field with its button, like the Add rows. */
  .thought-search { display: flex; align-items: center; gap: 8px; }
  .thought-search-field { flex: 1; min-inline-size: 0; }
  .thoughts .thought-search-field input { font-size: 16px; }

  /* Rows: the text carries the row; where it came from and its tags are a quiet line under it. */
  .thought-list { container-type: inline-size; }
  .thought { gap: 6px; }
  .thought-body { margin: 0; color: var(--planner-text); font-size: 15px; line-height: 22px; white-space: pre-wrap; overflow-wrap: anywhere; }
  .thought-meta:empty { display: none; }
  .thought-origin { color: var(--planner-text-secondary); }
  .row-actions { display: flex; flex-wrap: wrap; gap: 4px; margin-inline-start: -12px; }
  /* Quiet text buttons, also while another thought is being edited (the shell would frame a disabled button). */
  .thoughts .row-actions .kp-sm, .thoughts .row-actions .kp-sm:disabled { border-color: transparent; color: var(--planner-text-secondary); }

  /* Editing happens in the thought's row. */
  .thought-editor { display: grid; gap: 6px; }
  .thought-editor textarea, .thought-editor input {
    inline-size: 100%;
    padding: 10px 12px;
    border: 1px solid var(--planner-border);
    border-radius: 8px;
    background: var(--planner-surface-sunken, var(--kp-card));
    color: var(--planner-text);
    font-size: 16px;
    line-height: 22px;
    resize: vertical;
  }
  .thought-editor input { min-block-size: 44px; }
  .thought-editor :is(textarea, input):focus-visible { border-color: var(--planner-accent); outline: none; }
  .thoughts > .thought-editor { padding: 10px 12px; border-radius: 10px; background: var(--kp-card); box-shadow: var(--kp-shadow); }

  .thought-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .thought-controls.end { justify-content: flex-end; margin-block-start: 4px; }

  /* Notices: what could not be saved, and a thought waiting on this device, next to what they concern. */
  .thought-notice { display: flex; align-items: flex-start; gap: 9px; padding: 10px 12px; border: 1px solid var(--planner-border);
    border-radius: 10px; background: var(--kp-card); color: var(--planner-text); font-size: 13px; }
  .thought-notice > :global(.k-icon) { flex: none; inline-size: 16px; block-size: 16px; margin-block-start: 2px; color: var(--planner-warning); }
  .thought-notice.error { border-color: color-mix(in srgb, var(--planner-error) 40%, var(--planner-border)); }
  .thought-notice.error > :global(.k-icon) { color: var(--planner-error); }
  .thought-notice > div { display: grid; gap: 8px; min-inline-size: 0; }
  .thought-notice p, .thought-notice dl { margin: 0; }
  .thought-notice dt { color: var(--planner-text-muted); }
  .thought-notice dd { margin: 0 0 4px; }
  .thought-notice .thought-body { font-size: 13px; line-height: 18px; }
  .thought-status { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin: 0; color: var(--planner-text-muted); font-size: 13px; }
  .thought-status :global(.k-icon) { inline-size: 14px; block-size: 14px; color: var(--planner-success); }
  .thought-status.problem { color: var(--planner-error); }
  .thought-stale { margin: 0; color: var(--planner-warning); font-size: 12px; }
  .thought-pager { display: flex; justify-content: space-between; gap: 8px; }

  /*
   * A phone keeps every input at the bottom: the composer is fixed above the tab bar, and above the keyboard while
   * one covers the page. The page leaves room under its last thought, so nothing hides behind the composer.
   */
  @media (max-width: 50rem) {
    .thoughts { padding-block-end: calc(var(--thought-composer) + 8px); }
    .thought-composer {
      position: fixed;
      z-index: 14;
      inset-inline: 0;
      inset-block-end: calc(var(--planner-mobile-bar, 57px) + env(safe-area-inset-bottom, 0px));
      box-sizing: border-box;
      padding: 8px max(16px, env(safe-area-inset-right, 0px)) 8px max(16px, env(safe-area-inset-left, 0px));
      border-block-start: 1px solid color-mix(in srgb, var(--planner-border) 70%, transparent);
      background: var(--planner-surface);
    }
    .thought-composer[data-keyboard] { inset-block-end: var(--thought-keyboard); }
    .thought-composer-actions .thought-save { inline-size: 44px; block-size: 44px; min-block-size: 44px; padding: 0; }
    .thought-save :global(.k-icon) { display: block; inline-size: 20px; block-size: 20px; stroke-width: 2.2; }
    .thought-save-label { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
    .thought-composer .thought-notice { max-block-size: 30dvh; overflow: auto; }
  }

  /* On a computer the composer leads the list as a card of its own, the size of the desktop controls. */
  @media (min-width: 50.01rem) {
    .thought-composer { padding: 8px; border-radius: 8px; background: var(--kp-card); box-shadow: var(--kp-shadow); }
    .thought-composer textarea { min-block-size: 64px; padding: 6px 8px; border: 0; border-radius: 6px; background: transparent; font-size: 14px; }
    .thought-composer-actions { min-block-size: 28px; }
    .thought-composer-actions .kp-sm { border-radius: 6px; }
    .thought-composer:focus-within { box-shadow: 0 0 0 1px var(--planner-accent), var(--kp-shadow); }
    .thoughts .thought-search-field input { font-size: 14px; }
    .thought-body { font-size: 14px; line-height: 20px; }
    .thought-editor :is(textarea, input) { font-size: 14px; line-height: 20px; }
    .thought-editor input { min-block-size: 32px; }
    .row-actions { margin-inline-start: -10px; }
  }

  /* As wide as the Notes tab, so the tabs stay put when switching. */
  @media (min-width: 64rem) {
    .thoughts { max-inline-size: 1040px; }
  }

  @media (hover: hover) and (pointer: fine) {
    .thought:not([data-editing]):hover { --kp-card: var(--kp-card-hover, var(--planner-hover)); }
    .row-actions .kp-sm:not(:disabled):hover { border-color: var(--planner-border); }
  }
  /* In a wide list a fine pointer floats the actions over the row's end on hover or keyboard focus, so they reserve no
     space beneath each thought. Touch, and a narrow window, keep them as a visible row. */
  @container (min-width: 36rem) {
    @media (hover: hover) and (pointer: fine) {
      .thought .row-actions {
        position: absolute;
        inset-block-start: 4px;
        inset-inline-end: 8px;
        flex-wrap: nowrap;
        margin: 0;
        padding-inline-start: 24px;
        background: linear-gradient(to right, transparent, var(--kp-card) 24px);
      }
      .thought:not(:hover, :focus-within) .row-actions { opacity: 0; }
    }
  }
</style>
