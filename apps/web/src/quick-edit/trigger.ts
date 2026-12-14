import { gestureSlop } from '../ui/gestures';

export type QuickTarget = { publicId: string; row: HTMLElement; box: DOMRect; x: number; y: number };

/** One listener per page, including rows that arrive through pagination. Leave links to other apps and form controls alone. */
export function quickEdit(node: HTMLElement, open: (target: QuickTarget) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  let hold: { id: number; x: number; y: number; timer: number } | undefined;

  function target(event: Event) {
    const element = event.target;
    if (!(element instanceof Element) || element.closest('input, textarea, select, [contenteditable], a:not([href^="#"]), :disabled')) return;
    return element.closest<HTMLElement>('[data-quick-task]');
  }

  function show(row: HTMLElement, pointer?: MouseEvent) {
    const publicId = row.dataset.quickTask;
    if (!publicId || !row.isConnected) return;
    const box = row.getBoundingClientRect();
    open({ publicId, row, box, x: pointer?.clientX || box.right, y: pointer?.clientY || box.top });
  }

  function cancel() {
    window.clearTimeout(hold?.timer);
    hold = undefined;
  }

  node.addEventListener('contextmenu', event => {
    const row = target(event);
    if (!row) return;
    event.preventDefault();
    cancel();
    show(row, event);
  }, { signal });
  node.addEventListener('keydown', event => {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    const row = target(event);
    if (!row) return;
    event.preventDefault();
    show(row);
  }, { signal });
  node.addEventListener('click', event => {
    if (!(event.target instanceof Element) || !event.target.closest('[data-quick-trigger]')) return;
    const row = target(event);
    if (row) show(row);
  }, { signal });

  // Some WebViews never send contextmenu on a button. Cancel the hold as soon as a swipe or scroll starts.
  node.addEventListener('pointerdown', event => {
    cancel();
    if (event.pointerType !== 'touch' || !event.isPrimary) return;
    const row = target(event);
    if (!row) return;
    hold = { id: event.pointerId, x: event.clientX, y: event.clientY, timer: window.setTimeout(() => {
      hold = undefined;
      show(row, event);
    }, 500) };
  }, { signal });
  node.addEventListener('pointermove', event => {
    if (hold && hold.id === event.pointerId && Math.hypot(event.clientX - hold.x, event.clientY - hold.y) > gestureSlop) cancel();
  }, { signal });
  for (const name of ['pointerup', 'pointercancel', 'dragstart', 'scroll']) {
    node.addEventListener(name, cancel, { signal, capture: true });
  }
  return { destroy() { cancel(); controller.abort(); } };
}
