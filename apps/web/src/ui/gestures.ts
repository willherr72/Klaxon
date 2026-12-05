/**
 * Touch gestures for phone lists and bottom sheets, as Svelte actions (`use:swipeRow`, `use:sheetDrag`).
 *
 * The decisions (which way a finger is moving, how far is far enough) are plain functions so they can be tested
 * without a browser. The actions only follow pointers and move elements; what a gesture does is up to the caller.
 * Every gesture here is a shortcut: the same thing must stay reachable with a tap or the keyboard.
 */

export type Axis = 'x' | 'y';

/** How far a finger moves before a gesture is decided, in CSS pixels, and how much one direction must dominate. */
export const gestureSlop = 10;
export const gestureRatio = 1.5;

/**
 * The direction a pointer is moving once that is clear: `x` when it is clearly sideways (past the slop and more than
 * `ratio` times its vertical travel), `y` when it is clearly up or down, and undefined while it could still be a tap.
 */
export function gestureAxis(dx: number, dy: number, slop = gestureSlop, ratio = gestureRatio): Axis | undefined {
  const across = Math.abs(dx), along = Math.abs(dy);
  if (across > slop && across > ratio * along) return 'x';
  if (along > slop && along * ratio > across) return 'y';
  return undefined;
}

/** A row swipe that does something: left past `half`, left past `full`, or right past `move`. */
export type SwipeAction = 'half' | 'full' | 'move';
export type SwipeThresholds = { half: number; full: number; move: number };
/** Fractions of the row's width. */
export const swipeThresholds: SwipeThresholds = { half: 0.35, full: 0.7, move: 0.35 };

/** What letting go of a row moved `dx` pixels across a row `width` pixels wide would do, if anything. */
export function swipeZone(dx: number, width: number, thresholds: SwipeThresholds = swipeThresholds): SwipeAction | undefined {
  if (!(width > 0)) return undefined;
  const share = -dx / width;
  if (share >= thresholds.full) return 'full';
  if (share >= thresholds.half) return 'half';
  if (share <= -thresholds.move) return 'move';
  return undefined;
}

/** How far a row may follow the finger: up to its own width to the left and most of it to the right. */
export function swipeOffset(dx: number, width: number) {
  return Math.max(-width, Math.min(0.6 * width, dx));
}

export type SheetDismissal = { fraction: number; flick: number; flickDistance: number };
/** Past a quarter of the sheet's height, or a downward flick faster than 0.5 px/ms that travelled at least 16px. */
export const sheetDismissal: SheetDismissal = { fraction: 0.25, flick: 0.5, flickDistance: 16 };

/** Whether a sheet dragged down `dy` pixels, moving at `velocity` px/ms (down is positive) when let go, closes. */
export function sheetDismiss(dy: number, height: number, velocity: number, rule: SheetDismissal = sheetDismissal) {
  if (dy <= 0) return false;
  if (height > 0 && dy >= rule.fraction * height) return true;
  return velocity >= rule.flick && dy >= rule.flickDistance;
}

/** How far a sheet follows a drag: all the way down, and only a little way up before it resists. */
export function sheetOffset(dy: number) {
  return dy >= 0 ? dy : -Math.min(12, Math.sqrt(-dy) * 2);
}

/** Speed over the last tenth of a second of samples, in px/ms. */
export function recentVelocity(samples: readonly { t: number; v: number }[], window = 100) {
  const last = samples.at(-1);
  if (!last) return 0;
  const first = samples.find(sample => last.t - sample.t <= window) ?? last;
  const elapsed = last.t - first.t;
  return elapsed > 0 ? (last.v - first.v) / elapsed : 0;
}

const settleMs = 200;

function reducedMotion() {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** The click that ends a drag lands on whatever is under the finger; it must not open or tick that. */
function swallowNextClick(node: HTMLElement) {
  const swallow = (event: Event) => { event.preventDefault(); event.stopPropagation(); };
  node.addEventListener('click', swallow, { capture: true, once: true });
  window.setTimeout(() => node.removeEventListener('click', swallow, { capture: true }), 400);
}

function primary(event: PointerEvent) {
  return event.isPrimary && !(event.pointerType === 'mouse' && event.button !== 0);
}

export type SwipeRowOptions = {
  /** Off on a computer, while a change is being saved, or offline. */
  enabled?: boolean;
  onSwipe: (action: SwipeAction) => void;
  thresholds?: SwipeThresholds;
};

/**
 * A list row that follows a sideways finger and reports a swipe past a threshold when let go. The row itself does not
 * move: it gets `--swipe-x` (the offset), `data-swipe` (`drag` while held, `settle` while springing back),
 * `data-swipe-dir` (`right` or `left`) and `data-swipe-zone` (the action letting go would take, or empty), and its CSS
 * moves whatever should slide. Give the row `touch-action: pan-y` so vertical scrolling stays with the browser: a
 * vertical move abandons the swipe, and the browser cancels the pointer when it starts scrolling.
 */
export function swipeRow(node: HTMLElement, initial: SwipeRowOptions) {
  let options = initial;
  let start: { id: number; x: number; y: number; width: number } | undefined;
  let dragging = false;
  let dx = 0;
  let settling: number | undefined;

  function paint(offset: number, zone: SwipeAction | undefined) {
    node.style.setProperty('--swipe-x', `${offset}px`);
    node.dataset.swipeDir = offset < 0 ? 'left' : 'right';
    node.dataset.swipeZone = zone ?? '';
  }

  function clear() {
    window.clearTimeout(settling);
    settling = undefined;
    node.style.removeProperty('--swipe-x');
    delete node.dataset.swipe;
    delete node.dataset.swipeDir;
    delete node.dataset.swipeZone;
  }

  function settle() {
    node.dataset.swipe = 'settle';
    node.style.setProperty('--swipe-x', '0px');
    window.clearTimeout(settling);
    settling = window.setTimeout(clear, reducedMotion() ? 0 : settleMs);
  }

  function release(pointerId: number) {
    start = undefined;
    dragging = false;
    if (node.hasPointerCapture?.(pointerId)) node.releasePointerCapture(pointerId);
  }

  function down(event: PointerEvent) {
    if (options.enabled === false || !primary(event) || start) return;
    start = { id: event.pointerId, x: event.clientX, y: event.clientY, width: node.getBoundingClientRect().width };
    dragging = false;
    dx = 0;
  }

  function move(event: PointerEvent) {
    if (!start || event.pointerId !== start.id) return;
    dx = event.clientX - start.x;
    if (!dragging) {
      const axis = gestureAxis(dx, event.clientY - start.y);
      if (axis === 'y') { start = undefined; return; }
      if (axis !== 'x') return;
      dragging = true;
      clear();
      node.dataset.swipe = 'drag';
      try { node.setPointerCapture(event.pointerId); } catch { /* A pointer that already ended cannot be captured. */ }
    }
    event.preventDefault();
    paint(swipeOffset(dx, start.width), swipeZone(dx, start.width, options.thresholds));
  }

  function up(event: PointerEvent) {
    if (!start || event.pointerId !== start.id) return;
    const { width } = start;
    const wasDragging = dragging;
    release(event.pointerId);
    if (!wasDragging) return;
    swallowNextClick(node);
    settle();
    const zone = swipeZone(dx, width, options.thresholds);
    if (zone) options.onSwipe(zone);
  }

  function cancel(event: PointerEvent) {
    if (!start || event.pointerId !== start.id) return;
    const wasDragging = dragging;
    release(event.pointerId);
    if (wasDragging) settle();
  }

  node.addEventListener('pointerdown', down);
  node.addEventListener('pointermove', move);
  node.addEventListener('pointerup', up);
  node.addEventListener('pointercancel', cancel);
  return {
    update(next: SwipeRowOptions) {
      options = next;
      if (options.enabled === false && start) {
        const wasDragging = dragging;
        release(start.id);
        if (wasDragging) settle();
      }
    },
    destroy() {
      clear();
      node.removeEventListener('pointerdown', down);
      node.removeEventListener('pointermove', move);
      node.removeEventListener('pointerup', up);
      node.removeEventListener('pointercancel', cancel);
    },
  };
}

export type SheetDragOptions = {
  enabled?: boolean;
  /** Close the sheet for real, once it has slid away. Focus and state are the caller's, as for its Close button. */
  onClose: () => void;
  /** The grab bar and header: a drag from here always moves the sheet. Give them `touch-action: none`. */
  handle: string;
  /** The part of the sheet that scrolls (the sheet itself when omitted). A drag from it moves the sheet only when
   *  it is scrolled to the top and the finger goes down; anything else scrolls it. */
  scroller?: string;
  dismissal?: SheetDismissal;
};

/**
 * A bottom sheet that follows a downward drag from its grab bar or header, or from its content when that is scrolled
 * to the top, and closes when let go past a quarter of its height or flicked down; otherwise it springs back. The
 * sheet's own close button, Escape and the back button stay the way to close it without a gesture.
 */
export function sheetDrag(node: HTMLElement, initial: SheetDragOptions) {
  let options = initial;
  let start: { id: number; x: number; y: number; fromContent: boolean; scroller: HTMLElement } | undefined;
  let dragging = false;
  let dy = 0;
  let height = 0;
  let samples: { t: number; v: number }[] = [];
  let timer: number | undefined;

  function scrollerOf() {
    return (options.scroller && node.querySelector<HTMLElement>(options.scroller)) || node;
  }

  function reset() {
    window.clearTimeout(timer);
    timer = undefined;
    node.style.removeProperty('transform');
    node.style.removeProperty('transition');
    delete node.dataset.sheetDrag;
  }

  function slide(to: number, done: () => void) {
    const duration = reducedMotion() ? 0 : settleMs;
    node.dataset.sheetDrag = 'settle';
    node.style.transition = duration ? `transform ${duration}ms cubic-bezier(0.2, 0, 0, 1)` : 'none';
    node.style.transform = to ? `translateY(${to}px)` : '';
    window.clearTimeout(timer);
    timer = window.setTimeout(done, duration);
  }

  function release(pointerId: number) {
    start = undefined;
    dragging = false;
    if (node.hasPointerCapture?.(pointerId)) node.releasePointerCapture(pointerId);
  }

  function down(event: PointerEvent) {
    if (options.enabled === false || !primary(event) || start || timer !== undefined) return;
    const target = event.target instanceof Element ? event.target : undefined;
    if (!target) return;
    // The dialog's backdrop is the dialog element too; a press outside the sheet's box is not on the sheet.
    const box = node.getBoundingClientRect();
    if (event.clientY < box.top || event.clientY > box.bottom || event.clientX < box.left || event.clientX > box.right) return;
    // Typing and dialogs opened from inside the sheet (search) keep their own pointer handling.
    if (target.closest('input, textarea, select, [contenteditable="true"]')) return;
    const inner = target.closest('dialog');
    if (inner && inner !== node && node.contains(inner)) return;
    const scroller = scrollerOf();
    const fromHandle = Boolean(target.closest(options.handle)) || !scroller.contains(target);
    if (!fromHandle && scroller.scrollTop > 0) return;
    start = { id: event.pointerId, x: event.clientX, y: event.clientY, fromContent: !fromHandle, scroller };
    dragging = false;
    dy = 0;
    samples = [{ t: event.timeStamp, v: 0 }];
  }

  function move(event: PointerEvent) {
    if (!start || event.pointerId !== start.id) return;
    dy = event.clientY - start.y;
    if (!dragging) {
      const axis = gestureAxis(event.clientX - start.x, dy);
      if (axis === 'x' || (axis === 'y' && start.fromContent && (dy < 0 || start.scroller.scrollTop > 0))) {
        start = undefined;
        return;
      }
      if (axis !== 'y') return;
      dragging = true;
      height = node.getBoundingClientRect().height;
      node.dataset.sheetDrag = 'drag';
      node.style.transition = 'none';
      try { node.setPointerCapture(event.pointerId); } catch { /* A pointer that already ended cannot be captured. */ }
    }
    event.preventDefault();
    samples.push({ t: event.timeStamp, v: dy });
    if (samples.length > 12) samples = samples.slice(-12);
    node.style.transform = `translateY(${sheetOffset(dy)}px)`;
  }

  function up(event: PointerEvent) {
    if (!start || event.pointerId !== start.id) return;
    const wasDragging = dragging;
    // A finger that stopped before letting go is not a flick.
    samples.push({ t: event.timeStamp, v: event.clientY - start.y });
    release(event.pointerId);
    if (!wasDragging) return;
    swallowNextClick(node);
    if (sheetDismiss(dy, height, recentVelocity(samples), options.dismissal)) {
      slide(height, () => {
        options.onClose();
        // The sheet is closed by now; put it back in place for the next time it opens.
        requestAnimationFrame(reset);
      });
    } else slide(0, reset);
  }

  function cancel(event: PointerEvent) {
    if (!start || event.pointerId !== start.id) return;
    const wasDragging = dragging;
    release(event.pointerId);
    if (wasDragging) slide(0, reset);
  }

  /**
   * A downward drag at the top of the content would otherwise become the browser's overscroll, which cancels the
   * pointer. Touch moves that can only be that, or that belong to a drag already under way, are kept from scrolling.
   */
  function touchMove(event: TouchEvent) {
    if (!start || !event.cancelable) return;
    const touch = event.touches[0];
    if (!touch) return;
    const down = touch.clientY - start.y, across = Math.abs(touch.clientX - start.x);
    if (dragging || (down > 0 && down >= across && start.scroller.scrollTop <= 0)) event.preventDefault();
  }

  node.addEventListener('pointerdown', down);
  node.addEventListener('pointermove', move);
  node.addEventListener('pointerup', up);
  node.addEventListener('pointercancel', cancel);
  node.addEventListener('touchmove', touchMove, { passive: false });
  return {
    update(next: SheetDragOptions) {
      options = next;
      if (options.enabled === false) {
        if (start) release(start.id);
        reset();
      }
    },
    destroy() {
      reset();
      node.removeEventListener('pointerdown', down);
      node.removeEventListener('pointermove', move);
      node.removeEventListener('pointerup', up);
      node.removeEventListener('pointercancel', cancel);
      node.removeEventListener('touchmove', touchMove);
    },
  };
}
