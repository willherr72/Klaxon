<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onDestroy } from 'svelte';
  import { errorCode } from '../contracts';
  import { watchQuery } from '../watch-query';
  import Icon from '../ui/Icon.svelte';

  /**
   * "Find my pull requests": when Pull requests is opened, Klaxon looks in each selected repository for open pull
   * requests the owner opened and adds the ones it does not track yet to Inbox. This is the switch for that, and the
   * last result for each repository is handed to the list of repositories.
   */
  export type DiscoveryRepository = { repository: string; running: boolean;
    lastResult?: 'success' | 'rate_limited' | 'transient' | 'unavailable' | 'malformed'; lastResultAt?: number; lastCreated?: number };
  type Status = { enabled: boolean; repositories: DiscoveryRepository[] };
  type Target = { workspaceId: string; publicId: string };
  const status = makeFunctionReference<'query', Target, Status>('githubDiscovery:status');
  const setEnabled = makeFunctionReference<'mutation', Target & { operationId: string; expectedRevision: number; enabled: boolean }>(
    'githubDiscovery:setEnabled');
  let { client, workspaceId, publicId, revision, disabled, onRepositories, onUnauthenticated }: Target & {
    client: ConvexClient; revision: number; disabled: boolean;
    onRepositories?: (repositories: DiscoveryRepository[] | undefined) => void; onUnauthenticated: () => void;
  } = $props();
  const uid = $props.id();
  let current = $state.raw<Status>();
  let failed = $state(false), busy = $state(false), error = $state(''), reload = $state(0);
  /** A change whose result is unknown: retried as the same operation. */
  let attempt = $state.raw<{ operationId: string; expectedRevision: number; enabled: boolean }>();
  let alive = true;
  onDestroy(() => { alive = false; onRepositories?.(undefined); });

  $effect(() => {
    void reload;
    let active = true;
    failed = false;
    const stop = watchQuery(client, status, { workspaceId, publicId }, value => {
      if (!active) return;
      current = value;
      onRepositories?.(value.repositories);
    }, reason => {
      if (!active) return;
      current = undefined; failed = true;
      onRepositories?.(undefined);
      if (errorCode(reason) === 'UNAUTHENTICATED') onUnauthenticated();
    });
    return () => { active = false; stop(); };
  });

  async function submit() {
    if (!attempt || busy || disabled) return;
    busy = true; error = '';
    try {
      await client.mutation(setEnabled, { workspaceId, publicId, ...attempt });
      if (alive) attempt = undefined;
    } catch (reason) {
      if (!alive) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') { onUnauthenticated(); return; }
      if (code) {
        attempt = undefined;
        error = code === 'REVISION_CONFLICT' || code === 'INTEGRATION_REVISION_CONFLICT' ? 'The connection changed. Try again.'
          : 'Klaxon could not change this. Try again.';
      } else error = 'The change is unconfirmed. Retry to check its result.';
    } finally {
      if (alive) busy = false;
    }
  }
  async function toggle(input: HTMLInputElement) {
    if (!current || busy || disabled || attempt) { if (current) input.checked = current.enabled; return; }
    attempt = { operationId: crypto.randomUUID(), expectedRevision: revision, enabled: input.checked };
    await submit();
    // The switch shows what Klaxon has, also when the change was refused.
    if (alive && current && !attempt) input.checked = current.enabled;
  }
</script>

<section class="ks-stack" aria-labelledby={uid + '-title'}>
  <h2 class="ks-group" id={uid + '-title'}>Pull requests</h2>
  <div class="ks-list">
    <div class="ks-row">
      <span class="ks-txt"><span id={uid + '-switch'}>Find my pull requests</span>
        <span class="ks-sub" id={uid + '-help'}>Adds each open pull request you opened to Inbox as a task with a link. Review requests are not
          added, and nothing is ever closed or completed. Off: only pull requests you link to a task.</span></span>
      {#if current}
        <input class="ks-switch" type="checkbox" role="switch" checked={current.enabled} aria-labelledby={uid + '-switch'}
          aria-describedby={uid + '-help'} disabled={disabled || busy || !!attempt} onchange={event => toggle(event.currentTarget)} />
      {:else if failed}
        <button class="ks-btn" onclick={() => reload++}>Reload</button>
      {/if}
    </div>
    <div class="ks-row">
      <span class="ks-txt">Checked when you open Pull requests
        <span class="ks-sub">There is no background schedule. Each check adds at most 10 per repository.</span></span>
      <a class="ks-btn ks-only-desktop" href="#/pull-requests">Open Pull requests</a>
    </div>
  </div>
  {#if failed}<p class="ks-note" role="alert">This setting is unavailable.</p>{/if}
  {#if error}
    <p class="ks-callout" data-tone="error" role="alert"><Icon name="alert" /><span>{error}</span></p>
    {#if attempt && !busy}<button class="ks-btn" {disabled} onclick={submit}>Retry change</button>{/if}
  {/if}
</section>
