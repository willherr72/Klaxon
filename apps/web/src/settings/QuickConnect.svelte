<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onDestroy, onMount } from 'svelte';
  import { blockInstallWhile } from './install-guard';
  import { errorCode } from '../contracts';
  import BottomComposer from '../ui/BottomComposer.svelte';
  import Icon from '../ui/Icon.svelte';

  /**
   * Connect Linear or GitHub by pasting one key. The backend asks the provider who the key belongs to and which teams
   * or repositories it covers, records that as the connection's consent, and stores the key. Nothing else is typed.
   * Google and Outlook calendars connect the same way from a private calendar link.
   */
  type Provider = 'linear' | 'github' | 'google' | 'outlook';
  const feed = makeFunctionReference<'action', { workspaceId: string; operationId: string; url: string }, { publicId: string; name?: string }>('calendarFeed:connect');
  type LinearResult = { publicId: string; teams: number; moreTeams: boolean; created: boolean };
  type GithubResult = { publicId: string; repositories: number; moreRepositories: boolean; checks: boolean; created: boolean };
  const setup = {
    linear: makeFunctionReference<'action', { workspaceId: string; operationId: string; apiKey: string }, LinearResult>('linearApiKey:setup'),
    github: makeFunctionReference<'action', { workspaceId: string; operationId: string; token: string }, GithubResult>('githubToken:setup'),
  };
  const patterns = {
    linear: /^lin_api_[A-Za-z0-9]{20,128}$/u,
    github: /^(?:ghp_[A-Za-z0-9]{36,251}|github_pat_[A-Za-z0-9_]{22,245})$/u,
    google: /^(?:https|webcal):\/\/calendar\.google\.com\/calendar\/ical\/[^/\s]+\/private-[0-9a-f]{16,64}\/basic\.ics$/iu,
    outlook: /^(?:https|webcal):\/\/outlook\.(?:office365|office|live)\.com\/owa\/calendar\/(?:[A-Za-z0-9@._-]+\/){2,3}(?:reach)?calendar\.ics$/iu,
  };
  const copy = {
    linear: {
      name: 'Linear', field: 'Linear API key', checking: 'Checking the key with Linear…',
      malformed: 'Paste a Linear personal API key. It starts with lin_api_.',
      lede: 'Paste one key. Klaxon only reads issues assigned to you.',
      steps: ['In Linear, open Settings → Security & access', 'Under Personal API keys, create a key', 'Copy the key and paste it here'],
      note: 'Klaxon finds your Linear account and teams, and stores the key encrypted.',
      link: 'https://linear.app/settings/account/security', linkLabel: 'Open Linear’s key settings',
    },
    github: {
      name: 'GitHub', field: 'GitHub personal access token', checking: 'Checking the token with GitHub…',
      malformed: 'Paste a GitHub personal access token. It starts with github_pat_ or ghp_.',
      lede: 'Paste one token. Klaxon only reads pull requests and their checks.',
      steps: ['In GitHub’s token settings, create a fine-grained token', 'Set Pull requests to Read-only', 'Set Commit statuses to Read-only to show checks, then copy the token'],
      note: 'Klaxon finds your GitHub username and the repositories the token can read, and stores the token encrypted. A classic token also works, but its repo scope can write to your repositories.',
      link: 'https://github.com/settings/personal-access-tokens', linkLabel: 'Open GitHub’s token settings',
    },
    google: {
      name: 'Google Calendar', field: 'Secret address in iCal format', checking: 'Checking the address with Google…',
      malformed: 'Paste the secret address in iCal format. It starts with https://calendar.google.com/calendar/ical/ and ends with /basic.ics.',
      lede: 'Paste one link. Klaxon only reads it.',
      steps: ['On a computer, open Google Calendar settings', 'Pick your calendar under “Settings for my calendars”', 'Under Integrate calendar, copy “Secret address in iCal format”'],
      note: 'Anyone with this address can see your calendar, so keep it private. Klaxon stores it encrypted, reads your events every 15 minutes, and never changes your calendar.',
      link: 'https://calendar.google.com/calendar/r/settings', linkLabel: 'Open Google Calendar settings',
    },
    outlook: {
      name: 'Outlook calendar', field: 'Published calendar ICS link', checking: 'Checking the link with Outlook…',
      malformed: 'Paste the ICS link of a published Outlook calendar. It starts with https://outlook.office365.com/owa/calendar/ and ends with calendar.ics.',
      lede: 'Paste one link. Klaxon only reads it.',
      steps: ['In Outlook on the web, open Settings → Calendar → Shared calendars', 'Under Publish a calendar, pick your calendar and “Can view all details”', 'Choose Publish, then copy the ICS link'],
      note: 'Anyone with this link can see your calendar, so keep it private. Klaxon stores it encrypted, reads your events every 15 minutes, and never changes your calendar.',
      link: 'https://outlook.office.com/mail/options/calendar/SharedCalendars', linkLabel: 'Open Outlook’s calendar sharing settings',
    },
  } as const;

  let { client, workspaceId, provider, disabled, onBusyChange, onConnected, onUnauthenticated }: {
    client: ConvexClient; workspaceId: string; provider: Provider; disabled: boolean;
    /** True while a key is being checked: the page stays open until that ends. */
    onBusyChange?: (busy: boolean) => void;
    /** Called with a sentence that says what was connected. */
    onConnected: (message: string) => void;
    onUnauthenticated: () => void;
  } = $props();
  const uid = $props.id();
  const text = $derived(copy[provider]);
  let secret = $state(''), busy = $state(false), error = $state('');
  blockInstallWhile(() => busy || Boolean(secret));
  let input = $state<HTMLInputElement>();
  /** One operation per attempt, kept while its outcome is unknown so a retry cannot record a second consent. */
  let operationId: string | undefined;
  let alive = true;
  onMount(() => { if (!matchMedia('(max-width: 50rem)').matches) input?.focus(); });
  onDestroy(() => { alive = false; secret = ''; onBusyChange?.(false); });
  $effect(() => onBusyChange?.(busy));

  function count(value: number, one: string, many: string) { return value + ' ' + (value === 1 ? one : many); }

  function message(code: string | undefined) {
    // Refusals from storing the key, after the provider has accepted it.
    if (code === 'PROVIDER_SECRET_UNAVAILABLE') return 'This server is not set up to store provider keys yet. Its operator must set the storage key first.';
    if (code === 'INTEGRATION_REVISION_CONFLICT' || code === 'INTEGRATION_UNAVAILABLE' || code === 'OPERATION_ID_CONFLICT') {
      return 'The saved connection changed while connecting. Review it below, then try again.';
    }
    if (provider === 'google' || provider === 'outlook') {
      const outlook = provider === 'outlook';
      switch (code) {
        case 'CALENDAR_FEED_ADDRESS_INVALID': return text.malformed;
        case 'CALENDAR_FEED_NOT_FOUND': return outlook
          ? 'Outlook did not find a published calendar at this link. If you stopped or reset publishing, publish it again and copy the new ICS link.'
          : 'Google did not find a calendar at this address. If you reset the secret address, copy the new one.';
        case 'CALENDAR_FEED_NOT_CALENDAR': return outlook
          ? 'This link did not return a calendar. Copy the ICS link, not the HTML one.'
          : 'This address did not return a calendar. Copy the secret address in iCal format again.';
        case 'CALENDAR_FEED_PAUSED': return 'This calendar is already connected but paused. Resume or disconnect it below.';
        case 'FORBIDDEN': case 'WORKSPACE_UNAVAILABLE': return 'The workspace owner must connect ' + text.name + '.';
        default: return 'Klaxon could not reach ' + (outlook ? 'Outlook' : 'Google Calendar') + '. Try again.';
      }
    }
    if (provider === 'linear') {
      switch (code) {
        case 'LINEAR_API_KEY_REJECTED': return 'Linear did not accept this key. Check that it is active and try again.';
        case 'LINEAR_API_KEY_INVALID': return text.malformed;
        case 'LINEAR_API_KEY_NO_TEAMS': return 'This Linear account is not a member of any team, so there is nothing to import.';
        case 'LINEAR_API_KEY_PAUSED': return 'This Linear account is already connected but paused. Resume or disconnect it below.';
        case 'FORBIDDEN': case 'WORKSPACE_UNAVAILABLE': return 'The workspace owner must connect Linear.';
        case 'REVISION_CONFLICT': case 'LINEAR_API_KEY_UNAVAILABLE': return 'The saved connection changed. Review it below, then try again.';
        default: return 'Klaxon could not check this key with Linear. Try again.';
      }
    }
    switch (code) {
      case 'GITHUB_TOKEN_REJECTED': return 'GitHub did not accept this token. Check that it is active and has not expired.';
      case 'GITHUB_TOKEN_INVALID': return text.malformed;
      case 'GITHUB_TOKEN_SSO': return 'Your organization uses single sign-on. In GitHub token settings, choose Configure SSO and authorize the token for the organization, then try again.';
      case 'GITHUB_TOKEN_NO_REPOSITORIES': return 'This token cannot read pull requests in any repository. Give it read-only Pull requests access to the repositories you work in.';
      case 'GITHUB_TOKEN_REPOSITORY': case 'GITHUB_TOKEN_PERMISSION': case 'GITHUB_TOKEN_ACCOUNT_MISMATCH':
        return 'This token no longer covers the repositories saved for this GitHub account. Disconnect that connection below, then connect again.';
      case 'GITHUB_TOKEN_PAUSED': return 'This GitHub account is already connected but paused. Resume or disconnect it below.';
      case 'FORBIDDEN': case 'WORKSPACE_UNAVAILABLE': return 'The workspace owner must connect GitHub.';
      case 'REVISION_CONFLICT': case 'GITHUB_TOKEN_UNAVAILABLE': return 'The saved connection changed. Review it below, then try again.';
      default: return 'Klaxon could not check this token with GitHub. Try again.';
    }
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (disabled || busy) return;
    const value = secret.trim();
    if (!patterns[provider].test(value)) { error = text.malformed; return; }
    busy = true; error = '';
    operationId ??= crypto.randomUUID();
    try {
      let connected: string;
      if (provider === 'google' || provider === 'outlook') {
        const result = await client.action(feed, { workspaceId, operationId, url: value });
        connected = (result.name ? '“' + result.name + '”' : text.name) + ' connected. Its events appear on Calendar within a minute.';
      } else if (provider === 'linear') {
        const result = await client.action(setup.linear, { workspaceId, operationId, apiKey: value });
        connected = result.created
          ? 'Linear connected with ' + count(result.teams, 'team', 'teams') + (result.moreTeams ? ', the most a connection holds' : '') + '.'
          : 'Linear key replaced. The connection keeps its ' + count(result.teams, 'team', 'teams') + '.';
      } else {
        const result = await client.action(setup.github, { workspaceId, operationId, token: value });
        connected = result.created
          ? 'GitHub connected with ' + count(result.repositories, 'repository', 'repositories') +
            (result.moreRepositories ? ', the most recently pushed' : '') + (result.checks ? '.' : ', without check status.')
          : 'GitHub token replaced. The connection keeps its ' + count(result.repositories, 'repository', 'repositories') + '.';
      }
      if (!alive) return;
      // Never keep the key around once it is stored.
      secret = ''; operationId = undefined;
      onConnected(connected);
    } catch (reason) {
      if (!alive) return;
      const code = errorCode(reason);
      if (code === 'UNAUTHENTICATED') { onUnauthenticated(); return; }
      // A coded refusal is final for this attempt; an unconfirmed one is retried as the same operation.
      if (code) operationId = undefined;
      error = message(code);
    } finally {
      if (alive) busy = false;
    }
  }
</script>

<div class="ks-stack quick">
  <p class="ks-lede" id={uid + '-help'}>{text.lede}</p>
  <h2 class="ks-group">Where to find it</h2>
  <ol class="ks-list">
    {#each text.steps as step, index (step)}
      <li><div class="ks-row"><span class="ks-num" aria-hidden="true">{index + 1}</span><span class="ks-txt">{step}</span></div></li>
    {/each}
  </ol>
  <p class="ks-note">{text.note} <a href={text.link} target="_blank" rel="noopener noreferrer">{text.linkLabel}</a></p>
  <BottomComposer label={'Connect ' + text.name}>
    {#if error}<p class="ks-callout" data-tone="error" role="alert"><Icon name="alert" /><span>{error}</span></p>{/if}
    {#if busy}<p class="ks-note" role="status">{text.checking}</p>{/if}
    <form class="quick-form" onsubmit={submit} oninput={() => error = ''}>
      <input class="ks-field" bind:this={input} bind:value={secret} type="password" autocomplete="off" autocapitalize="none" spellcheck="false"
        aria-label={text.field} placeholder={text.field} aria-describedby={uid + '-help'} disabled={disabled || busy} />
      <button type="submit" class="ks-btn ks-btn-primary" disabled={disabled || busy}>Connect</button>
    </form>
  </BottomComposer>
</div>

<style>
  .quick-form { display: flex; align-items: center; gap: 8px; margin: 0; }
  .quick-form input { flex: 1; min-inline-size: 0; }
  .quick.quick .quick-form button { block-size: 44px; min-block-size: 44px; padding-inline: 14px; }
  .quick a { color: var(--planner-accent); }
  .quick :global(.bc) { margin-block-start: 8px; }
</style>
