/**
 * Swiping left or right between a page's views (its tabs), as an attachment: `{@attach swipeViews({ ... })}`.
 *
 * The attached element takes the touch; `panel` is what follows the finger, usually the tab panel. A swipe starts
 * only once the finger has clearly moved sideways (more than 10px, and half as far again sideways as up or down), so
 * scrolling the page up and down is never taken over: the element is `touch-action: pan-y`, and a move that turns
 * out to be vertical is left to the browser. A touch that starts in a text field, or in something that scrolls
 * sideways itself, is not a swipe. A mouse never swipes; it has the tabs.
 */
export type SwipeViews = {
  /** The view on screen, and how many there are, in tab order. */
  index: () => number;
  count: () => number;
  /** Show another view: the one before or after the current one. Swiping does not wrap around. */
  onSwipe: (index: number) => void;
  /** What moves with the finger. The attached element itself when there is none. */
  panel?: () => HTMLElement | null | undefined;
  /** False while swiping makes no sense, such as while a sheet is open. */
  enabled?: () => boolean;
};

/** How far, in pixels, a finger moves before it counts as a swipe or as a scroll. */
export const swipeSlop = 10;
/** A sideways move must be this many times longer than the up-or-down one. */
export const swipeRatio = 1.5;
/** Past this share of the panel's width, or this fast (px/ms), letting go moves on to the next view. */
const commitShare = 0.25;
const commitSpeed = 0.4;
const duration = 180;

/** True when the touch began somewhere that owns sideways moves: a text field, or something that scrolls sideways. */
export function ownsSideways(target: EventTarget | null, root: Element) {
  if (!(target instanceof Element)) return false;
  if (target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [data-no-swipe]')) return true;
  for (let element: Element | null = target; element && element !== root; element = element.parentElement) {
    if (element.scrollWidth <= element.clientWidth + 1) continue;
    const overflow = getComputedStyle(element).overflowX;
    if (overflow === 'auto' || overflow === 'scroll') return true;
  }
  return false;
}

export function swipeViews(options: SwipeViews) {
  return (node: HTMLElement) => {
    const enabled = options.enabled ?? (() => true);
    const panel = () => options.panel?.() ?? node;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    let touch: { id: number; x: number; y: number; swiping: boolean; lastX: number; lastT: number; speed: number } | undefined;
    let offset = 0;
    /** Letting go after a swipe must not also press the button the finger ended on. */
    let swallowUntil = 0;
    let settling: number | undefined;

    node.style.touchAction = 'pan-y pinch-zoom';

    function place(target: HTMLElement, x: number, animate: boolean) {
      target.style.transition = animate ? `transform ${duration}ms cubic-bezier(0.2, 0.7, 0.3, 1)` : 'none';
      target.style.transform = x ? `translate3d(${x}px, 0, 0)` : 'translate3d(0, 0, 0)';
    }

    function clear(target: HTMLElement) {
      target.style.transition = '';
      target.style.transform = '';
      target.style.willChange = '';
      node.style.overflowX = '';
    }

    /** Runs `then` once the panel has moved, or straight away when motion is reduced. */
    function after(then: () => void) {
      window.clearTimeout(settling);
      settling = window.setTimeout(then, reduced.matches ? 0 : duration + 20);
    }

    function down(event: PointerEvent) {
      if (event.pointerType === 'mouse' || !event.isPrimary || !enabled() || options.count() < 2) return;
      if (ownsSideways(event.target, node)) return;
      touch = { id: event.pointerId, x: event.clientX, y: event.clientY, swiping: false, lastX: event.clientX, lastT: event.timeStamp, speed: 0 };
    }

    function move(event: PointerEvent) {
      if (!touch || event.pointerId !== touch.id) return;
      const dx = event.clientX - touch.x;
      const dy = event.clientY - touch.y;
      if (!touch.swiping) {
        if (Math.abs(dx) > swipeSlop && Math.abs(dx) > swipeRatio * Math.abs(dy)) {
          touch.swiping = true;
          window.clearTimeout(settling);
          try { node.setPointerCapture(event.pointerId); } catch { /* The pointer may already be gone. */ }
          // A view moved aside must not widen the page.
          node.style.overflowX = 'clip';
          panel().style.willChange = 'transform';
        } else {
          // Up or down first: that is a scroll, and the browser has it.
          if (Math.abs(dy) > swipeSlop) touch = undefined;
          return;
        }
      }
      event.preventDefault();
      const elapsed = event.timeStamp - touch.lastT;
      if (elapsed > 0) touch.speed = (event.clientX - touch.lastX) / elapsed;
      touch.lastX = event.clientX;
      touch.lastT = event.timeStamp;
      // Past the first or last view the panel gives a little, then stops following.
      const index = options.index();
      const edge = (dx > 0 && index === 0) || (dx < 0 && index === options.count() - 1);
      offset = edge ? dx / 4 : dx;
      place(panel(), offset, false);
    }

    function up(event: PointerEvent) {
      if (!touch || event.pointerId !== touch.id) return;
      const { swiping, speed } = touch;
      touch = undefined;
      if (!swiping) return;
      swallowUntil = event.timeStamp + 400;
      const target = panel();
      const width = target.getBoundingClientRect().width || node.clientWidth;
      const step = offset < 0 ? 1 : -1;
      const next = options.index() + step;
      const flung = Math.abs(speed) > commitSpeed && Math.sign(speed) === -step;
      if (event.type === 'pointerup' && next >= 0 && next < options.count() && (Math.abs(offset) > width * commitShare || flung)) {
        if (reduced.matches) {
          clear(target);
          options.onSwipe(next);
          return;
        }
        // Out the way the finger went, then the next view in from the other side.
        place(target, -step * width, true);
        after(() => {
          options.onSwipe(next);
          place(target, step * width, false);
          void target.offsetWidth;
          place(target, 0, true);
          after(() => clear(target));
        });
      } else {
        place(target, 0, !reduced.matches);
        after(() => clear(target));
      }
      offset = 0;
    }

    function click(event: MouseEvent) {
      if (event.timeStamp > swallowUntil) return;
      swallowUntil = 0;
      event.preventDefault();
      event.stopPropagation();
    }

    node.addEventListener('pointerdown', down);
    node.addEventListener('pointermove', move);
    node.addEventListener('pointerup', up);
    node.addEventListener('pointercancel', up);
    node.addEventListener('click', click, true);
    return () => {
      window.clearTimeout(settling);
      node.removeEventListener('pointerdown', down);
      node.removeEventListener('pointermove', move);
      node.removeEventListener('pointerup', up);
      node.removeEventListener('pointercancel', up);
      node.removeEventListener('click', click, true);
      node.style.touchAction = '';
      clear(panel());
    };
  };
}
