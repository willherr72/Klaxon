<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { ConvexHttpClient } from 'convex/browser';
  import { api } from './contracts';

  let { mode, origin, initialUsername, available, onReturn }: {
    mode: 'register' | 'recover';
    origin: string;
    initialUsername: string;
    available: boolean;
    onReturn: (username: string, message?: string) => void;
  } = $props();

  const newRecoveryCode = Array.from(crypto.getRandomValues(new Uint8Array(32)),
    byte => byte.toString(16).padStart(2, '0')).join('');
  let username = $state(untrack(() => initialUsername));
  let password = $state('');
  let savedCode = $state('');
  let confirmed = $state(false);
  let submitting = $state(false);
  let error = $state('');
  let heading: HTMLHeadingElement;
  const recovering = $derived(mode === 'recover');
  const title = $derived(recovering ? 'Recover account' : 'Create account');

  onMount(() => { heading.focus(); });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (submitting || !available || !confirmed) return;
    const login = username.trim();
    const passwordLength = [...password].length;
    const recoveryCode = savedCode.trim().toLowerCase();
    if (!login || [...login.toLowerCase().normalize('NFC')].length > 100) {
      error = 'Enter a username between 1 and 100 characters.';
      return;
    }
    if (passwordLength < 10 || passwordLength > 100) {
      error = 'Enter a password between 10 and 100 characters.';
      return;
    }
    if (recovering && !/^[0-9a-f]{64}$/.test(recoveryCode)) {
      error = 'Check your saved recovery code. It should contain 64 hexadecimal characters.';
      return;
    }

    submitting = true;
    error = '';
    let result: unknown;
    try {
      const issuer = new ConvexHttpClient(origin, {
        logger: false,
        fetch: (input, options) => fetch(input, { ...options, cache: 'no-store', credentials: 'omit',
          redirect: 'error', signal: AbortSignal.timeout(15_000) }),
      });
      result = recovering
        ? await issuer.mutation(api.recoverAccount, { username: login, password, recoveryCode, newRecoveryCode })
        : await issuer.mutation(api.registerAccount, { username: login, password, recoveryCode: newRecoveryCode });
    } catch {
      // The server may have committed even though the response never arrived.
    } finally {
      submitting = false;
    }
    const status = result && typeof result === 'object' && 'status' in result ? result.status : undefined;
    if (status === 'ok') {
      onReturn(login, recovering ? 'Password changed. Sign in with your new password. Your new recovery code replaces the old one.'
        : 'Account created. Sign in with your username and password.');
    } else if (status === 'rate_limited') {
      error = 'Too many attempts. Try again later.';
    } else if (status === 'invalid' || status === 'unavailable') {
      error = recovering ? 'Check your username and saved recovery code.'
        : status === 'unavailable' ? 'That username is unavailable. Choose another username or return to sign in.'
        : 'Check your username and password.';
    } else {
      onReturn(login, recovering
        ? 'Could not confirm the password change. Keep both recovery codes and try signing in with your new password before trying recovery again.'
        : 'Could not confirm account creation. Keep your recovery code and try signing in before creating the account again.');
    }
  }
</script>

<h2 tabindex="-1" bind:this={heading}>{title}</h2>
{#if recovering}
  <p>Enter the one-use recovery code you saved for this account. Accounts without a saved code cannot use this recovery method.</p>
{/if}
<form onsubmit={submit} autocomplete="off">
  <label for="account-username">Username</label>
  <input id="account-username" bind:value={username} autocapitalize="none" spellcheck="false" required disabled={submitting} />
  {#if recovering}
    <label for="saved-code">Saved recovery code</label>
    <input id="saved-code" type="password" bind:value={savedCode} autocapitalize="none" spellcheck="false" required disabled={submitting} />
  {/if}
  <label for="new-password">New password</label>
  <input id="new-password" type="password" bind:value={password} aria-describedby="password-hint" required disabled={submitting} />
  <small id="password-hint">Use 10–100 characters.</small>
  <label for="new-code">New recovery code</label>
  <textarea id="new-code" readonly rows="3" spellcheck="false" value={newRecoveryCode} aria-describedby="code-hint"></textarea>
  <small id="code-hint">Save this code somewhere private, such as your password manager. You’ll need it to reset your password.</small>
  <label class="code-saved"><input type="checkbox" bind:checked={confirmed} disabled={submitting} required /> I saved my new recovery code.</label>
  {#if !available}<p class="notice" role="status">Offline. Reconnect to continue.</p>{/if}
  {#if error}<p class="notice error" role="alert">{error}</p>{/if}
  <button class="primary" disabled={submitting || !available || !confirmed}>{submitting ? 'Submitting…' : title}</button>
  <button type="button" disabled={submitting} onclick={() => onReturn(username.trim())}>Back to sign in</button>
</form>

<style>
  textarea {
    box-sizing: border-box;
    width: 100%;
    padding: 0.6rem;
    border: 1px solid var(--line);
    border-radius: 0.35rem;
    color: var(--text);
    background: var(--surface);
    font: 1rem/1.4 monospace;
    overflow-wrap: anywhere;
    resize: vertical;
  }
  .code-saved { display: flex; align-items: center; gap: 0.6rem; min-height: 2.75rem; }
  .code-saved input { min-height: 0; width: 1.2rem; height: 1.2rem; }
</style>
