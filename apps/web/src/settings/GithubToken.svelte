<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onDestroy, tick } from 'svelte';
  import { blockInstallWhile } from './install-guard';
  import { errorCode } from '../contracts';

  type Args = { workspaceId: string; publicId: string; expectedRevision: number; token: string };
  const connect = makeFunctionReference<'action', Args, null>('githubToken:connect');
  const tokenPattern = /^(?:ghp_[A-Za-z0-9]{36,251}|github_pat_[A-Za-z0-9_]{22,245})$/u;
  const malformed = 'Paste a GitHub personal access token. It starts with github_pat_ or ghp_.';

  let { client, workspaceId, publicId, revision, checks, disabled, onUnauthenticated }: {
    client: ConvexClient; workspaceId: string; publicId: string; revision: number; checks: boolean; disabled: boolean;
    onUnauthenticated: () => void;
  } = $props();
  const uid = $props.id();
  let open = $state(false), token = $state(''), busy = $state(false), error = $state('');
  blockInstallWhile(() => busy || Boolean(token));
  let input = $state<HTMLInputElement>();
  let alive = true;
  onDestroy(() => { alive = false; token = ''; });

  async function show() {
    open = true; error = '';
    await tick();
    input?.focus();
  }
  function hide() { open = false; token = ''; error = ''; }

  function detail(reason: unknown, field: string) {
    const data = (reason as { data?: unknown })?.data;
    const value = typeof data === 'object' && data !== null ? (data as Record<string, unknown>)[field] : undefined;
    return typeof value === 'string' ? value : undefined;
  }

  function message(reason: unknown, code: string | undefined) {
    const repository = detail(reason, 'repository') ?? 'a selected repository';
    switch (code) {
      case 'GITHUB_TOKEN_REJECTED': return 'GitHub did not accept this token. Check that it is active and has not expired.';
      case 'GITHUB_TOKEN_ACCOUNT_MISMATCH': return 'This token belongs to a different GitHub user than the username saved for this connection.';
      case 'GITHUB_TOKEN_INVALID': return malformed;
      case 'GITHUB_TOKEN_SSO': return 'Your organization uses single sign-on. In GitHub token settings, choose Configure SSO and authorize the token for the organization, then try again.';
      case 'GITHUB_TOKEN_REPOSITORY': return 'This token cannot see ' + repository + '. Add it to the token’s repository access, or check the name.';
      case 'GITHUB_TOKEN_PERMISSION': return detail(reason, 'permission') === 'checks'
        ? 'This token cannot read check status in ' + repository + '. Give it read-only Commit statuses access, or save the connection without check status.'
        : 'This token cannot read pull requests in ' + repository + '. Give it read-only Pull requests access. An organization owner may also need to approve the token.';
      case 'REVISION_CONFLICT': return 'The saved connection changed. Review it, then try again.';
      case 'FORBIDDEN': case 'WORKSPACE_UNAVAILABLE': return 'The workspace owner must connect GitHub.';
      default: return 'Klaxon could not check this token with GitHub. Try again.';
    }
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (disabled || busy) return;
    const value = token.trim();
    if (!tokenPattern.test(value)) { error = malformed; return; }
    busy = true; error = '';
    try {
      await client.action(connect, { workspaceId, publicId, expectedRevision: revision, token: value });
      // On success the connection list updates and this control unmounts; never keep the token around.
      if (alive) { token = ''; open = false; }
    } catch (reason) {
      if (!alive) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') { onUnauthenticated(); return; }
      error = message(reason, code);
    } finally {
      if (alive) busy = false;
    }
  }
</script>

{#if !open}
  <button type="button" {disabled} onclick={show}>Use a personal access token</button>
{:else}
  <form class="token" onsubmit={submit} oninput={() => error = ''} aria-labelledby={uid + '-title'}>
    <p id={uid + '-title'}><strong>Connect with a GitHub personal access token</strong></p>
    <p id={uid + '-help'}>In GitHub, open Settings → Developer settings → Personal access tokens → Fine-grained tokens and generate a token. Under Repository access, choose the selected repositories. Under Permissions, set Pull requests to Read-only{checks ? ' and Commit statuses to Read-only' : ''}. Klaxon checks that the token belongs to the saved GitHub username and can read each repository, stores it encrypted, and only reads pull request status.</p>
    <label for={uid + '-token'}>Personal access token</label>
    <input id={uid + '-token'} bind:this={input} bind:value={token} type="password" autocomplete="off" spellcheck="false"
      aria-describedby={uid + '-help'} disabled={disabled || busy} />
    {#if error}<p role="alert">{error}</p>{/if}
    {#if busy}<p role="status">Checking the token with GitHub…</p>{/if}
    <div class="controls">
      <button type="submit" disabled={disabled || busy}>Connect</button>
      <button type="button" disabled={busy} onclick={hide}>Cancel</button>
    </div>
  </form>
{/if}

<style>
  .token { display: grid; gap: .5rem; flex-basis: 100%; min-width: 0; }
  .token p { margin: 0; }
  input { display: block; box-sizing: border-box; width: min(100%, 35rem); }
  button, input { min-height: var(--planner-target, 44px); }
  .controls { display: flex; gap: .5rem; flex-wrap: wrap; }
</style>
