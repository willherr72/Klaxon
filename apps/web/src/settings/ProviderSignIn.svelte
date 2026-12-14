<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onDestroy } from 'svelte';
  import { errorCode } from '../contracts';

  type StartArgs = {
    workspaceId: string; publicId: string; expectedRevision: number; operationId: string;
  };
  type StartResult = { authorizationUrl: string };
  const commands = {
    linear: makeFunctionReference<'mutation', StartArgs, StartResult>('linearAuthorization:start'),
    outlook: makeFunctionReference<'mutation', StartArgs, StartResult>('outlookAuthorization:start'),
    github: makeFunctionReference<'mutation', StartArgs, StartResult>('githubAuthorization:start'),
  };
  let { client, workspaceId, publicId, provider, revision, disabled, onUnauthenticated }: {
    client: ConvexClient; workspaceId: string; publicId: string; revision: number; disabled: boolean;
    provider: keyof typeof commands;
    onUnauthenticated: () => void;
  } = $props();
  const names = { linear: 'Linear', outlook: 'Microsoft', github: 'GitHub' };
  const name = $derived(names[provider]);
  let busy = $state(false), notice = $state(''), error = $state('');
  let waiting: Window | null = null;
  let operationId: string | undefined;

  function cancelWaiting() {
    waiting?.close();
    waiting = null;
    operationId = undefined;
    busy = false;
    notice = error = '';
  }
  onDestroy(cancelWaiting);
  $effect(() => { if (disabled) cancelWaiting(); });

  function isProviderAddress(destination: URL) {
    if (destination.username || destination.password || destination.hash) return false;
    if (provider === 'linear') {
      return destination.origin === 'https://linear.app' && destination.pathname === '/oauth/authorize';
    }
    if (provider === 'github') {
      const params = destination.searchParams;
      return destination.origin === 'https://github.com' && destination.pathname === '/login/oauth/authorize' &&
        !params.has('scope') && params.getAll('code_challenge_method').length === 1 &&
        params.get('code_challenge_method') === 'S256' && params.getAll('code_challenge').length === 1 &&
        /^[A-Za-z0-9_-]{43}$/.test(params.get('code_challenge') ?? '');
    }
    return destination.origin === 'https://login.microsoftonline.com' &&
      /^\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/oauth2\/v2\.0\/authorize$/.test(destination.pathname) &&
      destination.searchParams.getAll('scope').length === 1 &&
      destination.searchParams.get('scope') === 'openid profile https://graph.microsoft.com/Calendars.ReadBasic';
  }

  async function start() {
    if (disabled || busy) return;
    notice = error = '';
    // Open during the owner's click, before the asynchronous authorization request.
    const tab = window.open('about:blank', '_blank');
    if (!tab) {
      error = `Allow pop-ups for the planner, then choose Sign in with ${name} again.`;
      return;
    }
    tab.opener = null;
    tab.document.title = `${name} sign-in`;
    tab.document.body.textContent = `Preparing ${name} sign-in…`;
    waiting = tab;
    busy = true;
    operationId ??= crypto.randomUUID();
    try {
      const response = await client.mutation(commands[provider], { workspaceId, publicId, expectedRevision: revision, operationId });
      if (waiting !== tab || disabled || tab.closed) return;
      operationId = undefined;
      const destination = new URL(response.authorizationUrl);
      if (!isProviderAddress(destination)) {
        error = `Klaxon could not verify the ${name} sign-in address.`;
        return;
      }
      tab.location.replace(destination.href);
      waiting = null;
      busy = false;
      notice = provider === 'github'
        ? 'Finish sign-in in the GitHub tab, then return here to check the granted repository permissions.'
        : `Finish sign-in in the ${name} tab, then return here to check the granted scope.`;
    } catch (reason) {
      if (waiting !== tab || disabled) return;
      const code = errorCode(reason);
      if (code) operationId = undefined;
      if (code === 'UNAUTHENTICATED') onUnauthenticated();
      else if (code === 'FORBIDDEN' || code === 'WORKSPACE_UNAVAILABLE') error = 'The workspace owner must authorize this connection.';
      else if (code === 'REVISION_CONFLICT') error = 'The saved connection changed. Review its current settings before signing in.';
      else if (provider === 'outlook' && code === 'OUTLOOK_CONSENT_REQUIRED') {
        error = 'Disconnect this Outlook connection, then choose Connect another way and save fresh consent for the intended Microsoft tenant.';
      }
      else if (provider === 'github' && code === 'GITHUB_CONSENT_REQUIRED') {
        error = 'Sign in with GitHub needs a GitHub App installation ID. Use a personal access token for this connection, or disconnect it and save consent with the App installation ID.';
      }
      else if (code === 'GITHUB_AUTHORIZATION_UNAVAILABLE') {
        error = 'GitHub sign-in is unavailable. Check the saved consent and the deployment’s GitHub App configuration.';
      }
      else if (code === 'LINEAR_AUTHORIZATION_UNAVAILABLE' || code === 'OUTLOOK_AUTHORIZATION_UNAVAILABLE') {
        error = `${name} sign-in is unavailable. Check the saved consent and the deployment’s ${name} OAuth configuration.`;
      } else error = `Could not start ${name} sign-in. Try again.`;
    } finally {
      if (waiting === tab) {
        tab.close();
        waiting = null;
        busy = false;
      }
    }
  }
</script>

<button disabled={disabled || busy} onclick={start} aria-describedby={provider === 'linear' ? undefined : 'identity-' + publicId}>Sign in with {name}</button>
{#if busy}<span role="status">Preparing {name} sign-in…</span>{/if}
{#if notice}<span role="status">{notice}</span>{/if}
{#if error}<span role="alert">{error}</span>{/if}

<style>
  button { min-height: var(--planner-target, 44px); max-width: 100%; }
</style>
