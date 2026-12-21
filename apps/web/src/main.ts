/// <reference types="vite/client" />

import { mount } from 'svelte';
import { nativeInvoke, nativeOwner, nativeSession, packagedPage } from './native-development';
import { installExternalLinks } from './external-links';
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

// The planner window cannot open new windows itself: outside links go to the system browser.
if (nativeOwner) installExternalLinks(url => nativeInvoke('open_external', { url }));

// Desktop Planner draws the window controls even before sign-in.
if ((import.meta.env.KLAXON_OWNER_PLATFORM === 'windows' || import.meta.env.KLAXON_OWNER_PLATFORM === 'linux') && nativeOwner) {
  void import('./ui/WindowFrame.svelte').then(({ default: WindowFrame }) => { mount(WindowFrame, { target: document.body }); });
}

/**
 * The desktop app opens a second window, labelled "alert-" and a number, when a reminder comes due. It loads this
 * same page and shows only the alert: it is not the planner's window, so it has no session and none of the planner's
 * commands.
 */
const windowLabel = (window as Window & { __TAURI_INTERNALS__?: { metadata?: { currentWindow?: { label: string } } } })
  .__TAURI_INTERNALS__?.metadata?.currentWindow?.label;
const alertWindow = (import.meta.env.KLAXON_OWNER_PLATFORM === 'windows' || import.meta.env.KLAXON_OWNER_PLATFORM === 'linux')
  && window.top === window && packagedPage() && /^alert-\d+$/.test(windowLabel ?? '');

if (alertWindow) {
  void import('./alerts/AlertWindow.svelte').then(({ default: AlertWindow }) => { mount(AlertWindow, { target }); });
} else if (pwaDirectory && !location.pathname.endsWith(`/${pwaDirectory}/`) && !location.pathname.endsWith(`/${pwaDirectory}/index.html`)) {
  target.textContent = `Open this planner from its deployment path ending in /${pwaDirectory}/.`;
} else if (origin) {
  void import('./Development.svelte').then(({ default: Development }) => {
    mount(Development, { target, props: { origin } });
  });
} else {
  mount(App, { target });
}
