import { onDestroy, tick } from 'svelte';
import type { ConvexClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import { conflictRevision, errorCode, taskPlanReviewLimitMessage } from '../contracts';
import { recoverDraft } from '../draft-recovery';

/**
 * A completion that can be reversed: the change to undo and the revision it left the task at. The operation ID is
 * chosen once, so an undo that is sent again is the same operation and cannot apply twice.
 */
export type Completion = { publicId: string; title: string; eventId: string; revision: number; operationId: string };
/** What a page says about a completion or its undo. `open` names a task the message offers to open. */
export type UndoNotice = { message: string; spoken?: string; tone?: 'error'; undo?: Completion; open?: string; focus?: boolean };

export const undoChange = makeFunctionReference<'mutation',
  { workspaceId: string; eventId: string; expectedRevision: number; operationId: string }, { revision: number }>('activity:undo');

/** The control the keyboard is on. A pointer's click leaves focus on a button too, without the keyboard's ring. */
export function keyboardFocus() {
  const active = document.activeElement;
  return active instanceof HTMLElement && active.matches(':focus-visible') ? active : undefined;
}

/**
 * Undo for a task completed from a list or a card. The page shows one message at a time, so only the latest
 * completion keeps its Undo; earlier ones stay in Activity. Ctrl+Z undoes the completion on offer.
 */
export function completionUndo(page: {
  /** Names this page's undo to the recovery that follows a lost session. */
  key: string;
  client: () => ConvexClient;
  workspaceId: () => string;
  offline: () => boolean;
  /** The page is behind a task or a dialog. */
  disabled: () => boolean;
  /** The undo the page is offering now. */
  offered: () => Completion | undefined;
  notify: (notice: UndoNotice) => void;
  /** Hands a lost session or workspace to the app; true when it did. */
  refuse: (error: unknown) => boolean;
  /** Moves the keyboard to the task's own control once it is back; false when the task is not on the page. */
  focusTask: (publicId: string) => boolean;
}) {
  let sending = $state(false);
  /** The undo that was sent and has no answer yet. */
  let sent: Completion | undefined;
  let alive = true;
  onDestroy(() => { alive = false; });

  // An undo cut off by the end of the session comes back with the page after signing in again.
  const restored = recoverDraft<Completion>(page.key, () => sent);
  if (restored) {
    page.notify({ message: `Your session ended before “${restored.title}” was put back. Undo to try again.`, tone: 'error', undo: restored });
  }

  async function run(change: Completion) {
    if (sending || page.disabled()) return;
    const title = `“${change.title}”`;
    // Undo pressed from the keyboard sits in a message that is about to be replaced.
    const inMessage = Boolean(keyboardFocus()?.closest('.k-toast'));
    if (page.offline()) {
      page.notify({ message: `You are offline. Undo ${title} when you reconnect.`, tone: 'error', undo: change, focus: inMessage });
      return;
    }
    sending = true;
    sent = change;
    try {
      await page.client().mutation(undoChange, { workspaceId: page.workspaceId(), eventId: change.eventId,
        expectedRevision: change.revision, operationId: change.operationId });
      if (!alive) return;
      sent = undefined;
      await tick();
      // The task is back in its list: the keyboard returns to it, or stays with the message when it is elsewhere.
      page.notify({ message: `Put ${title} back`, focus: inMessage && !page.focusTask(change.publicId) });
    } catch (error) {
      if (!alive) return;
      const code = errorCode(error);
      // Signed out with no answer: the undo stays with the page, which offers it again after signing in.
      if (code !== 'UNAUTHENTICATED') sent = undefined;
      if (page.refuse(error)) return;
      const open = change.publicId;
      const focus = inMessage;
      if (!code) page.notify({ message: `Could not confirm that ${title} was put back. Undo to try again.`, tone: 'error', undo: change, focus });
      else if (conflictRevision(error) !== undefined) {
        page.notify({ message: `${title} changed after you completed it, so it was not put back.`, tone: 'error', open, focus });
      } else if (code === 'UNDO_UNAVAILABLE') {
        page.notify({ message: `Completing ${title} can no longer be undone here. Open it to reopen it.`, tone: 'error', open, focus });
      } else if (code === 'NOT_FOUND') page.notify({ message: `${title} is no longer available.`, tone: 'error', focus });
      else if (code === 'TASK_PLAN_REVIEW_LIMIT') page.notify({ message: taskPlanReviewLimitMessage, tone: 'error', open, focus });
      else page.notify({ message: `Klaxon did not accept the undo. ${title} is still complete.`, tone: 'error', open, focus });
    } finally {
      sending = false;
    }
  }

  function shortcut(event: KeyboardEvent) {
    if (event.defaultPrevented || event.key.toLowerCase() !== 'z' || !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return;
    const change = page.offered();
    const { target } = event;
    // Typing keeps its own undo, and a dialog covers the message this one belongs to.
    if (!change || page.disabled() || (target instanceof Element && target.closest('input, textarea, select, [contenteditable], dialog'))) return;
    event.preventDefault();
    void run(change);
  }
  $effect(() => {
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  });

  return {
    /** An undo is on its way to the server. */
    get sending() { return sending; },
    run,
    /**
     * The message for a task that was just completed. Completing a repeating task also creates its next occurrence,
     * which the server does not reverse, so that completion carries no Undo.
     */
    offer(task: { publicId: string; title: string }, result: { activityEventId: string; revision: number }, addedNext: boolean): UndoNotice {
      const message = `Completed “${task.title}”`;
      if (addedNext) return { message: `${message}. The next occurrence was added.` };
      return { message, spoken: `${message}. Undo is available.`, undo: { publicId: task.publicId, title: task.title,
        eventId: result.activityEventId, revision: result.revision, operationId: crypto.randomUUID() } };
    },
  };
}
