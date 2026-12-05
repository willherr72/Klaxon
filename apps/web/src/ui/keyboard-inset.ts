/**
 * How much of the layout viewport's bottom the on-screen keyboard covers, in CSS pixels. Where the keyboard resizes
 * the page instead (or there is none) this is 0. A pinch-zoomed page also has a smaller visual viewport, so a zoomed
 * page reports no keyboard rather than a wrong one.
 */
export function keyboardCover(layoutHeight: number, viewport: { height: number; offsetTop: number; scale: number }) {
  if (Math.abs(viewport.scale - 1) > 0.01) return 0;
  return Math.max(0, Math.round(layoutHeight - viewport.height - viewport.offsetTop));
}

/**
 * Svelte action for an element docked to the bottom of the screen, such as a composer above the tab bar. It sets
 * `--keyboard-inset` on the element to the keyboard's height while the keyboard covers the page, so CSS can lift it
 * clear (`inset-block-end: max(<usual>, var(--keyboard-inset))`), and `data-keyboard` while it does.
 */
export function keyboardInset(node: HTMLElement) {
  const viewport = typeof window === 'undefined' ? undefined : window.visualViewport;
  if (!viewport) return {};
  const update = () => {
    const cover = keyboardCover(window.innerHeight, viewport);
    node.style.setProperty('--keyboard-inset', `${cover}px`);
    node.toggleAttribute('data-keyboard', cover > 0);
  };
  update();
  viewport.addEventListener('resize', update);
  viewport.addEventListener('scroll', update);
  return {
    destroy() {
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
    },
  };
}
