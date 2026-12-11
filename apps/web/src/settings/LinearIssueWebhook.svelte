<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onDestroy, tick } from 'svelte';
  import { errorCode } from '../contracts';
  import { watchQuery } from '../watch-query';

  type Target = { workspaceId: string; publicId: string };
  type Status = { callbackUrl: string; enabled: boolean; revision: number; webhookId?: string; organizationId?: string };
  type Change = Target & { expectedRevision: number; expectedHookRevision: number; operationId: string };
  type Registration = Change & { webhookId: string; organizationId: string; signingSecret: string };
  const read = makeFunctionReference<'query', Target, Status>('linearWebhooks:status');
  const register = makeFunctionReference<'action', Registration, { revision: number }>('linearWebhooks:register');
  const remove = makeFunctionReference<'mutation', Change, { revision: number }>('linearWebhooks:remove');
  const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  let { client, workspaceId, publicId, revision, onDirtyChange, onUnauthenticated }: Target & {
    client: ConvexClient; revision: number; onDirtyChange: (dirty: boolean) => void; onUnauthenticated: () => void;
  } = $props();
  let opened = $state(false), confirming = $state(false), busy = $state(false);
  let webhookId = $state(''), organizationId = $state(''), signingSecret = $state('');
  let status = $state.raw<Status>(), awaitingRevision = $state<number>();
  let error = $state('');
  let opener = $state<HTMLButtonElement>(), heading = $state<HTMLHeadingElement>();
  let unsubscribe: (() => void) | undefined;
  let generation = 0;
  const pending = $derived(busy || (awaitingRevision !== undefined && status?.revision === awaitingRevision));
  const edited = $derived(!!(webhookId || organizationId || signingSecret));
  const validIds = $derived(uuid.test(webhookId.trim()) && uuid.test(organizationId.trim()));
  const validSecret = $derived(/^[!-~]{16,512}$/.test(signingSecret));
  $effect(() => onDirtyChange(edited || confirming || pending));

  function resetForm() {
    webhookId = organizationId = signingSecret = '';
    confirming = false;
  }
  function stop() {
    generation++;
    unsubscribe?.();
    unsubscribe = undefined;
    status = awaitingRevision = undefined;
    busy = false;
    resetForm();
  }
  onDestroy(() => { stop(); onDirtyChange(false); });

  function failure(code: string | undefined) {
    if (code === 'FORBIDDEN' || code === 'WORKSPACE_UNAVAILABLE') return 'Only the workspace owner can manage this webhook.';
    if (code === 'LINEAR_WEBHOOK_UNAVAILABLE' || code === 'CONNECTION_UNAVAILABLE') return 'This Linear connection is unavailable. Check its sign-in and selected teams.';
    if (code === 'UNAUTHENTICATED') return 'Sign in again to manage this webhook.';
    return undefined;
  }
  function unavailable(message: string, code: string | undefined = undefined) {
    stop();
    error = message;
    if (code === 'UNAUTHENTICATED') onUnauthenticated();
  }
  function open() {
    stop();
    opened = true;
    error = '';
    const subscription = generation;
    const source = client;
    const target = { workspaceId, publicId };
    const current = () => subscription === generation && source === client && workspaceId === target.workspaceId && publicId === target.publicId;
    unsubscribe = watchQuery(source, read, target, value => {
      if (!current()) return;
      if (status && value.revision < status.revision) return;
      if (status && value.revision !== status.revision) {
        if (!pending && (edited || confirming)) error = 'The webhook changed. Review its current registration.';
        resetForm();
      }
      status = value;
    }, reason => {
      if (!current()) return;
      const code = errorCode(reason);
      unavailable(failure(code) ?? 'Webhook status unavailable. Reload to check the registration.', code);
    });
    void tick().then(() => heading?.focus());
  }
  function close() {
    stop();
    opened = false;
    void tick().then(() => opener?.focus());
  }
  async function change() {
    if (!status || pending || (status.enabled ? !confirming : !status.callbackUrl || !validIds || !validSecret)) return;
    const source = client, scope = generation;
    const args = { workspaceId, publicId, operationId: crypto.randomUUID(), expectedRevision: revision, expectedHookRevision: status.revision };
    const current = () => scope === generation && source === client && workspaceId === args.workspaceId && publicId === args.publicId;
    busy = true;
    error = '';
    try {
      if (status.enabled) {
        await source.mutation(remove, args);
      } else {
        const request = source.action(register, { ...args, webhookId: webhookId.trim(), organizationId: organizationId.trim(), signingSecret });
        signingSecret = '';
        await request;
      }
      if (!current()) return;
      resetForm();
      awaitingRevision = args.expectedHookRevision;
    } catch (reason) {
      if (!current()) return;
      signingSecret = '';
      confirming = false;
      const code = errorCode(reason);
      const denied = failure(code);
      if (denied) unavailable(denied, code);
      else if (code === 'LINEAR_WEBHOOK_INVALID') error = 'Check both IDs and enter the signing secret from the Linear webhook again.';
      else if (code === 'LINEAR_WEBHOOK_ID_IN_USE') error = 'This webhook ID already belongs to another connection.';
      else unavailable(code === 'REVISION_CONFLICT' ? 'The registration changed. Reload its status before trying again.' :
        'Webhook change unconfirmed. Reload its status before trying again.');
    } finally {
      if (current()) busy = false;
    }
  }
</script>

<h2 class="ks-group">Instant updates</h2>
{#if !opened}
  <div class="ks-list">
    <div class="ks-row">
      <span class="ks-txt">Linear webhook
        <span class="ks-sub">Linear tells Klaxon about a change right away, without waiting for the next refresh</span></span>
      <button class="ks-btn" bind:this={opener} aria-label="Manage issue webhook" onclick={open}>Set up</button>
    </div>
  </div>
{:else}
  <div class="k-settings ks-legacy"><div class="ks-card">
  <section aria-labelledby="linear-webhook-heading">
    <h4 bind:this={heading} id="linear-webhook-heading" tabindex="-1">Linear issue webhook</h4>
    {#if error}<p role="alert">{error}</p>{/if}
    {#if !status}
      {#if error}<button onclick={open}>Reload webhook status</button>
      {:else}<p role="status">Loading webhook status…</p>{/if}
    {:else if status.enabled}
      <p role="status">Webhook registered.</p>
      <dl>
        <dt>Webhook ID</dt><dd>{status.webhookId}</dd>
        <dt>Organization ID</dt><dd>{status.organizationId}</dd>
      </dl>
      {#if confirming}
        <p>Stop accepting this webhook in Klaxon? Delete the webhook in Linear to stop sending events.</p>
        <button disabled={pending} onclick={change}>Confirm removal</button>
        <button disabled={pending} onclick={() => confirming = false}>Cancel removal</button>
      {:else}<button disabled={pending} onclick={() => confirming = true}>Remove webhook</button>{/if}
    {:else}
      <p>In Linear, create a webhook for a selected team. Use the callback URL below and select Issue events for create, update, and remove. Enter the webhook ID, organization ID, and signing secret from Linear.</p>
      <label>Callback URL<input type="url" readonly value={status.callbackUrl} /></label>
      <form autocomplete="off" onsubmit={event => { event.preventDefault(); void change(); }}>
        <label>Webhook ID<input required bind:value={webhookId} disabled={pending} spellcheck="false" aria-describedby="linear-webhook-ids" /></label>
        <label>Organization ID<input required bind:value={organizationId} disabled={pending} spellcheck="false" aria-describedby="linear-webhook-ids" /></label>
        <small id="linear-webhook-ids">Both IDs use the 36-character UUID format with hyphens.</small>
        <label>Signing secret<input type="password" required bind:value={signingSecret} disabled={pending} autocomplete="new-password"
          aria-describedby={signingSecret && !validSecret ? 'linear-webhook-secret-format' : undefined} /></label>
        {#if signingSecret && !validSecret}<small id="linear-webhook-secret-format">Use 16–512 printable ASCII characters without spaces.</small>{/if}
        <button disabled={pending || !status.callbackUrl || !validIds || !validSecret}>Register webhook</button>
      </form>
    {/if}
    {#if pending}<p role="status">Waiting for webhook confirmation…</p>{/if}
    <button disabled={pending} onclick={close}>{edited ? 'Discard webhook changes' : 'Close webhook settings'}</button>
  </section>
  </div></div>
{/if}

<style>
  section, form, label { display: grid; gap: .45rem; }
  h4, p, dl, dd { margin: 0; }
  dd { overflow-wrap: anywhere; }
  input { min-width: 0; }
  section button { min-height: var(--planner-target, 44px); width: fit-content; }
</style>
