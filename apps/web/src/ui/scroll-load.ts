/** How close to the end of a list, in pixels, the next page starts loading. */
export const loadAhead = 400;

/**
 * The element that scrolls the page `node` is in: the phone shell scrolls its workspace, a computer scrolls the
 * window (null). Only an ancestor that scrolls now counts; an `overflow: auto` box that is not scrolling would hold the
 * end of the list "in view" however far down the window it is.
 */
export function scrollRoot(node: Element): Element | null {
  for (let element = node.parentElement; element && element !== document.body; element = element.parentElement) {
    const overflow = getComputedStyle(element).overflowY;
    if ((overflow === 'auto' || overflow === 'scroll') && element.scrollHeight > element.clientHeight + 1) return element;
  }
  return null;
}

/**
 * Calls `near(true)` while `node` is within `loadAhead` pixels of the visible end of the page, and `near(false)` once it
 * is not. The root is chosen when the observer starts; call the returned function to stop.
 */
export function watchNearEnd(node: Element, near: (value: boolean) => void) {
  if (typeof IntersectionObserver === 'undefined') {
    near(true);
    return () => {};
  }
  const observer = new IntersectionObserver(entries => {
    const entry = entries.at(-1);
    if (entry) near(entry.isIntersecting);
  }, { root: scrollRoot(node), rootMargin: `0px 0px ${loadAhead}px 0px` });
  observer.observe(node);
  return () => observer.disconnect();
}
