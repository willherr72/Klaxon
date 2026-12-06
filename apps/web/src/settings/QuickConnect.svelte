<script lang="ts">
  import type { ConvexClient } from 'convex/browser';
  import { makeFunctionReference } from 'convex/server';
  import { onDestroy, tick } from 'svelte';
  import { errorCode } from '../contracts';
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
      help: 'Paste a personal API key. Klaxon finds your Linear account and teams, stores the key encrypted, and only reads issues assigned to you.',
      where: 'Create one in Linear under Settings → Security & access → Personal API keys.',
      link: 'https://linear.app/settings/account/security', linkLabel: 'Open Linear’s key settings',
    },
    github: {
      name: 'GitHub', field: 'GitHub personal access token', checking: 'Checking the token with GitHub…',
      malformed: 'Paste a GitHub personal access token. It starts with github_pat_ or ghp_.',
      help: 'Paste a personal access token. Klaxon finds your GitHub username and the repositories the token can read, stores the token encrypted, and only reads pull requests and their checks.',
      where: 'Use a fine-grained token: set Pull requests to Read-only, and Commit statuses to Read-only to show checks. A classic token also works, but its repo scope can write to your repositories.',
      link: 'https://github.com/settings/personal-access-tokens', linkLabel: 'Open GitHub’s token settings',
    },
    google: {
      name: 'Google Calendar', field: 'Secret address in iCal format', checking: 'Checking the address with Google…',
      malformed: 'Paste the secret address in iCal format. It starts with https://calendar.google.com/calendar/ical/ and ends with /basic.ics.',
      help: 'Paste your calendar’s secret iCal address. Klaxon stores it encrypted, reads your events every 15 minutes, and shows them on Calendar and the Board. It never changes your Google Calendar.',
      where: 'On a computer, open Google Calendar → Settings → your calendar under “Settings for my calendars” → Integrate calendar → Secret address in iCal format. Anyone with this address can see your calendar, so keep it private.',
      link: 'https://calendar.google.com/calendar/r/settings', linkLabel: 'Open Google Calendar settings',
    },
    outlook: {
      name: 'Outlook calendar', field: 'Published calendar ICS link', checking: 'Checking the link with Outlook…',
      malformed: 'Paste the ICS link of a published Outlook calendar. It starts with https://outlook.office365.com/owa/calendar/ and ends with calendar.ics.',
      help: 'Paste your calendar’s published ICS link. Klaxon stores it encrypted, reads your events every 15 minutes, and shows them on Calendar and the Board. It never changes your Outlook calendar.',
      where: 'In Outlook on the web, open Settings → Calendar → Shared calendars → Publish a calendar. Choose your calendar and “Can view all details”, choose Publish, then copy the ICS link. Anyone with this link can see your calendar, so keep it private.',
      link: 'https://outlook.office.com/mail/options/calendar/SharedCalendars', linkLabel: 'Open Outlook’s calendar sharing settings',
    },
  } as const;

  let { client, workspaceId, provider, disabled, primary = false, onOpenChange, onConnected, onUnauthenticated }: {
    client: ConvexClient; workspaceId: string; provider: Provider; disabled: boolean;
    /** Draw the opening button as the section's main action. */
    primary?: boolean;
    onOpenChange?: (open: boolean) => void;
    /** Called with a sentence that says what was connected. */
    onConnected: (message: string) => void;
    onUnauthenticated: () => void;
  } = $props();
  const uid = $props.id();
  const text = $derived(copy[provider]);
  let open = $state(false), secret = $state(''), busy = $state(false), error = $state('');
  let input = $state<HTMLInputElement>();
  let opener = $state<HTMLButtonElement>();
  /** One operation per attempt, kept while its outcome is unknown so a retry cannot record a second consent. */
  let operationId: string | undefined;
  let alive = true;
  onDestroy(() => { alive = false; secret = ''; });

  async function show() {
    open = true; error = '';
    onOpenChange?.(true);
    await tick();
    input?.focus();
  }
  async function hide() {
    open = false; secret = ''; error = ''; operationId = undefined;
    onOpenChange?.(false);
    await tick();
    opener?.focus();
  }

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
      secret = ''; open = false; operationId = undefined;
      onOpenChange?.(false);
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

{#if !open}
  <button type="button" class:k-primary={primary} bind:this={opener} {disabled} onclick={show}><Icon name="plus" />Connect {text.name}</button>
{:else}
  <form class="quick" onsubmit={submit} oninput={() => error = ''} aria-labelledby={uid + '-title'}>
    <h3 id={uid + '-title'}>Connect {text.name}</h3>
    <p id={uid + '-help'}>{text.help}</p>
    <p class="where">{text.where} <a href={text.link} target="_blank" rel="noopener noreferrer">{text.linkLabel}</a></p>
    <label for={uid + '-key'}>{text.field}</label>
    <input id={uid + '-key'} bind:this={input} bind:value={secret} type="password" autocomplete="off" autocapitalize="none" spellcheck="false"
      aria-describedby={uid + '-help'} disabled={disabled || busy} />
    {#if error}<p role="alert">{error}</p>{/if}
    {#if busy}<p role="status">{text.checking}</p>{/if}
    <div class="controls">
      <button type="submit" class="k-primary" disabled={disabled || busy}>Connect</button>
      <button type="button" disabled={busy} onclick={hide}>Cancel</button>
    </div>
  </form>
{/if}

<style>
  .quick { display: grid; gap: .5rem; flex-basis: 100%; min-width: 0; }
  .quick :is(h3, p) { margin: 0; }
  .where { color: var(--planner-text-muted, #666979); font-size: 12.5px; }
  input { display: block; box-sizing: border-box; width: min(100%, 35rem); }
  button, input { min-height: var(--planner-target, 44px); }
  .controls { display: flex; gap: .5rem; flex-wrap: wrap; }
</style>
