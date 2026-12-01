<script lang="ts">
  import { onMount } from 'svelte';
  import Icon from '../ui/Icon.svelte';

  type InstallEvent = Event & {
    prompt: () => Promise<unknown>;
    userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
  };

  let { blocked = false }: { blocked?: boolean } = $props();
  let waiting = $state.raw<ServiceWorker>();
  let stalePage = $state(false);
  let applying = $state(false);
  let online = $state(navigator.onLine);
  let installEvent = $state.raw<InstallEvent>();
  let notice = $state('');
  let requestedWorker: ServiceWorker | undefined;

  onMount(() => {
    const manifest = document.querySelector<HTMLLinkElement>('link[rel="manifest"][data-klaxon-pwa]');
    if (!manifest || !('serviceWorker' in navigator)) return;
    const url = new URL('pwa-sw.js', manifest.href);
    if (url.origin !== location.origin) return;
    const stop = new AbortController();
    const { signal } = stop;
    const workers = navigator.serviceWorker;
    let controller = workers.controller;
    let registration: ServiceWorkerRegistration | undefined;
    let checkedAt = Date.now();

    function syncWaiting() {
      if (signal.aborted) return;
      waiting = registration?.waiting?.state === 'installed' ? registration.waiting : undefined;
    }

    function watchInstalling() {
      registration?.installing?.addEventListener('statechange', syncWaiting, { signal });
      syncWaiting();
    }

    function checkForUpdate() {
      const now = Date.now();
      if (!registration || !navigator.onLine || now - checkedAt < 60_000) return;
      checkedAt = now;
      void registration.update().catch(() => {});
    }

    workers.addEventListener('controllerchange', () => {
      const previous = controller;
      controller = workers.controller;
      if (!controller || controller === previous) return;
      const requested = requestedWorker === controller;
      requestedWorker = undefined;
      applying = false;
      stalePage = Boolean(previous || requested);
      syncWaiting();
      if (requested && !blocked && navigator.onLine) location.reload();
    }, { signal });

    window.addEventListener('beforeinstallprompt', event => {
      event.preventDefault();
      installEvent = event as InstallEvent;
    }, { signal });
    window.addEventListener('appinstalled', () => { installEvent = undefined; }, { signal });
    window.addEventListener('focus', checkForUpdate, { signal });
    window.addEventListener('online', () => { online = true; checkForUpdate(); }, { signal });
    window.addEventListener('offline', () => { online = false; }, { signal });

    void workers.register(url, { updateViaCache: 'none' }).then(result => {
      if (signal.aborted) return;
      registration = result;
      registration.addEventListener('updatefound', watchInstalling, { signal });
      watchInstalling();
    }).catch(() => {
      // The online planner can still run if service workers are disabled.
    });

    return () => stop.abort();
  });

  async function install() {
    const prompt = installEvent;
    if (!prompt) return;
    installEvent = undefined;
    try {
      await prompt.prompt();
      await prompt.userChoice;
    } catch {
      notice = 'Install prompt unavailable.';
    }
  }

  function reloadToUpdate() {
    if (blocked || applying || !navigator.onLine) return;
    notice = '';
    if (waiting) {
      try {
        requestedWorker = waiting;
        applying = true;
        waiting.postMessage({ type: 'KLAXON_ACTIVATE_UPDATE' });
      } catch {
        requestedWorker = undefined;
        applying = false;
        notice = 'Could not activate the update. Try again.';
      }
    } else if (stalePage) {
      location.reload();
    }
  }
</script>

{#if installEvent || waiting || stalePage || applying || notice}
  <div class="pwa-controls">
    <span class="pwa-mark" aria-hidden="true"><Icon name={waiting || stalePage || applying ? 'undo' : 'bell'} /></span>
    {#if installEvent}<button onclick={install}>Install Klaxon</button>{/if}
    {#if waiting || stalePage || applying}
      <button class="pwa-primary" onclick={reloadToUpdate} disabled={blocked || applying || !online} aria-describedby={blocked ? 'pwa-update-blocked' : undefined}>
        {applying ? 'Updating…' : 'Reload to update'}
      </button>
      {#if blocked}<span id="pwa-update-blocked" role="status">Save or discard your draft to update.</span>{/if}
    {/if}
    {#if notice}<span role="status">{notice}</span>{/if}
  </div>
{/if}

<style>
  /* Rendered outside the planner shell: the values mirror its light/dark tokens and follow the page color scheme. */
  .pwa-controls {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px 10px;
    padding: 8px max(15px, env(safe-area-inset-left, 0px));
    border-block-end: 1px solid light-dark(#e0e2e9, #2c2e36);
    background: light-dark(#ffffff, #1b1d23);
    color: light-dark(#515567, #b9bbc7);
    font: 12.5px/1.45 Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  }
  .pwa-mark {
    display: inline-grid;
    place-items: center;
    inline-size: 26px;
    block-size: 26px;
    border-radius: 7px;
    background: light-dark(#e0f0f1, #173539);
    color: light-dark(#0e6a73, #72cfd2);
  }
  .pwa-mark :global(.k-icon) { inline-size: 15px; block-size: 15px; }
  button {
    min-block-size: var(--planner-target, 2.25rem);
    padding: 0.35rem 0.8rem;
    color: light-dark(#515567, #b9bbc7);
    background: transparent;
    border: 1px solid light-dark(#e0e2e9, #2c2e36);
    border-radius: 7px;
    font: inherit;
    font-weight: 550;
  }
  button.pwa-primary {
    border-color: transparent;
    background: light-dark(#0e6a73, #72cfd2);
    color: light-dark(#ffffff, #042a2e);
    font-weight: 650;
  }
  button:not(:disabled) { cursor: pointer; }
  button:disabled {
    border-color: light-dark(#e0e2e9, #2c2e36);
    background: light-dark(#eef0f3, #202228);
    color: light-dark(#666979, #9295a4);
  }
  button:focus-visible { outline: 2px solid light-dark(#0e6a73, #72cfd2); outline-offset: 2px; }
  @media (max-width: 50rem) {
    button { min-block-size: max(44px, 2.75rem); }
  }
</style>
