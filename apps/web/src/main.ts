/// <reference types="vite/client" />

import { mount } from 'svelte';
import { nativeOwner, nativeSession } from './native-development';
import App from './App.svelte';

const target = document.getElementById('app');
if (!target) throw new Error('Missing Klaxon mount element');

const pwaDirectory = import.meta.env.KLAXON_PWA_DIRECTORY as string | null;
const origin = nativeSession?.origin ?? browserOrigin();

function browserOrigin() {
  if ('__TAURI_INTERNALS__' in window) return undefined;
  if (import.meta.env.MODE === 'browser-planner' || pwaDirectory) return import.meta.env.KLAXON_PLANNER_ORIGIN as string;
  return import.meta.env.MODE === 'development'
    ? document.querySelector<HTMLMetaElement>('meta[name="klaxon-development-origin"]')?.content
    : undefined;
}

// The Windows app has no title bar; the app draws the window's frame on every screen, signed in or not.
if (nativeOwner?.platform === 'windows') {
  void import('./ui/WindowFrame.svelte').then(({ default: WindowFrame }) => { mount(WindowFrame, { target: document.body }); });
}

if (pwaDirectory && !location.pathname.endsWith(`/${pwaDirectory}/`) && !location.pathname.endsWith(`/${pwaDirectory}/index.html`)) {
  target.textContent = `Open this planner from its deployment path ending in /${pwaDirectory}/.`;
} else if (origin) {
  void import('./Development.svelte').then(({ default: Development }) => {
    mount(Development, { target, props: { origin } });
  });
} else {
  mount(App, { target });
}
