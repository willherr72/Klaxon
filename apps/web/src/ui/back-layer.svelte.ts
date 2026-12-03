import { untrack } from 'svelte';

/**
 * Lets the back button close what is open on top of a page (a sheet, or a page inside Settings) before it leaves
 * the page. Android's back button and gesture walk the WebView's history, so an open layer holds one history entry
 * at the same address. Going back removes that entry and closes the layer; closing the layer from the screen
 * removes the entry.
 *
 * The planner's router keeps its own position in `history.state.klaxonPlanner`. A layer entry copies that state, so
 * the router sees the same place and does nothing when one comes or goes.
 */
type Layer = { id: number; close: () => void };

let layers: Layer[] = [];
let sequence = 0;
/** Back steps this module asked for itself; their popstate events are not the user's. */
let expected = 0;
let listening = false;

function topId(): unknown {
  return (history.state as { klaxonLayer?: unknown } | null)?.klaxonLayer;
}

function popped() {
  if (expected > 0) { expected -= 1; return; }
  const top = layers.at(-1);
  if (!top || topId() === top.id) return;
  // The user went back off the top layer's entry.
  layers = layers.slice(0, -1);
  top.close();
}

function open(close: () => void) {
  if (!listening) {
    listening = true;
    window.addEventListener('popstate', popped);
  }
  const id = ++sequence;
  history.pushState({ ...history.state, klaxonLayer: id }, '');
  layers = [...layers, { id, close }];
  return () => {
    const index = layers.findIndex(layer => layer.id === id);
    // Already closed by the back button.
    if (index === -1) return;
    const removed = layers.slice(index);
    layers = layers.slice(0, index);
    const last = removed[removed.length - 1].id;
    // Wait a moment: closing often comes just before a navigation, which replaces this entry itself
    // (see `takeLayerEntry`). Going back first would race that navigation and undo it.
    setTimeout(() => {
      if (topId() !== last) return;
      expected += 1;
      history.go(-removed.length);
    });
  };
}

/**
 * For the router, before it writes a history entry: true when the entry on top is a layer's. The router then writes
 * over that entry instead of adding one after it, so going back from the new page does not stop on a closed layer.
 * A layer that is still open simply has no entry of its own until it is opened again.
 */
export function takeLayerEntry() {
  if (typeof topId() !== 'number') return false;
  layers = [];
  return true;
}

/** The router's own state, without a layer's mark, for the entry it is about to write. */
export function withoutLayer(state: unknown): Record<string, unknown> {
  const rest = { ...(state as Record<string, unknown> | null) };
  delete rest.klaxonLayer;
  return rest;
}

/**
 * Call while a component is set up. While `isOpen()` is true the back button calls `close` instead of leaving the page.
 */
export function backLayer(isOpen: () => boolean, close: () => void) {
  $effect(() => {
    if (!isOpen()) return;
    return untrack(() => open(close));
  });
}
