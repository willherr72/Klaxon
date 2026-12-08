<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { ConvexClient } from 'convex/browser';
  import AgentCredentials from './AgentCredentials.svelte';
  import AgentPlanReview from './AgentPlanReview.svelte';
  import AutonomyPolicy from './AutonomyPolicy.svelte';
  import IntegrationSettings from './IntegrationSettings.svelte';
  import WorkspaceExport from './WorkspaceExport.svelte';
  import OwnedWorkspaces from './OwnedWorkspaces.svelte';
  import StartupWorkspace from './StartupWorkspace.svelte';
  import LegacyRehearsal from './LegacyRehearsal.svelte';
  import LegacyImportReview from './LegacyImportReview.svelte';
  import MoveIntoPlanner from './MoveIntoPlanner.svelte';
  import PageHeader from '../ui/PageHeader.svelte';
  import AppearanceSettings from './AppearanceSettings.svelte';
  import KeyboardShortcuts from './KeyboardShortcuts.svelte';
  import TagSettings from '../tags/TagSettings.svelte';
  import AlertSettings from '../alerts/AlertSettings.svelte';
  import { nativeAlerts } from '../alerts/alert-contract';
  import '../ui/phone-pages.css';
  import './settings.css';

  let { client, workspaceId, workspacePublicId, workspaceName, legacyImport, disabled, account, version, onDirtyChange, onWorkspaceCreationUncertain, onStartupWritePending, onWorkspaceLink, onUnauthenticated }: {
    client: ConvexClient;
    workspaceId: string;
    workspacePublicId: string;
    workspaceName: string;
    legacyImport: boolean;
    disabled: boolean;
    /** Sign out and its confirmation. Settings is the only place the desktop offers it. */
    account?: Snippet;
    version?: string;
    onDirtyChange: (dirty: boolean) => void;
    onWorkspaceCreationUncertain: (uncertain: boolean) => void;
    onStartupWritePending?: (pending: boolean) => void;
    onWorkspaceLink: (event: MouseEvent) => void;
    onUnauthenticated: () => void;
  } = $props();
  let credentialDirty = $state(false);
  let reviewDirty = $state(false);
  let policyDirty = $state(false);
  let integrationDirty = $state(false);
  let backupDirty = $state(false);
  let rehearsalDirty = $state(false);
  let startupDirty = $state(false);
  let restoreUncertain = $state(false);
  let rehearsalUncertain = $state(false);
  $effect(() => onWorkspaceCreationUncertain(restoreUncertain || rehearsalUncertain));
  $effect(() => onStartupWritePending?.(startupDirty));
  $effect(() => onDirtyChange(credentialDirty || reviewDirty || policyDirty || integrationDirty || backupDirty || rehearsalDirty || startupDirty));
</script>

<!-- The same card look as the phone's Settings pages, with every section on one page in a centred column. -->
<div class="kp k-settings-phone k-settings-all">
<div class="k-settings">
  <PageHeader title="Settings" subtitle="Appearance, shortcuts, tags, workspace, integrations, Dot automation, your data and your account" />

  <!-- Phones keep More short, so the page it no longer lists is reached from here. Desktop has it in its More menu. -->
  <nav class="k-settings-pages" aria-label="More pages">
    <a href="#/activity">Activity</a>
  </nav>

  <!-- Group labels are visual only; every panel keeps its own heading and landmark. -->
  <div class="k-settings-group" aria-hidden="true">Preferences</div>
  <div class="k-settings-panel">
    <AppearanceSettings />
    <KeyboardShortcuts />
  </div>

  {#if nativeAlerts}
    <div class="k-settings-group" aria-hidden="true">Alerts on this device</div>
    <AlertSettings />
  {/if}

  <div class="k-settings-group" aria-hidden="true">Tasks</div>
  <TagSettings {client} {workspaceId} {disabled} {onUnauthenticated} />

  <div class="k-settings-group" aria-hidden="true">Workspace</div>
  <div class="k-settings-panel">
    <StartupWorkspace {client} {workspaceId} {disabled} {onUnauthenticated} onDirtyChange={dirty => startupDirty = dirty} />
    <OwnedWorkspaces {client} {workspaceId} {disabled} {onUnauthenticated} {onWorkspaceLink} />
  </div>

  <div class="k-settings-group" aria-hidden="true">Integrations</div>
  <IntegrationSettings {client} {workspaceId} {workspacePublicId} {workspaceName} {disabled} {onUnauthenticated} onDirtyChange={dirty => integrationDirty = dirty} />

  <div class="k-settings-group" aria-hidden="true">Dot and automation</div>
  <AutonomyPolicy {client} {workspaceId} {disabled} {onUnauthenticated} onDirtyChange={dirty => policyDirty = dirty} />
  <AgentPlanReview {client} {workspaceId} {disabled} {onUnauthenticated} onDirtyChange={dirty => reviewDirty = dirty} />
  <AgentCredentials {client} {workspaceId} {workspacePublicId} {disabled} {onUnauthenticated}
    onDirtyChange={dirty => credentialDirty = dirty} />

  <div class="k-settings-group" aria-hidden="true">Data</div>
  <WorkspaceExport {client} {workspaceId} {workspacePublicId} {disabled} {onUnauthenticated} {onWorkspaceLink}
    onStateChange={(dirty, uncertain) => { backupDirty = dirty; restoreUncertain = uncertain; }} />
  {#if legacyImport}
    <MoveIntoPlanner {client} {workspacePublicId} {disabled} {onUnauthenticated} {onWorkspaceLink} />
    <LegacyImportReview {client} {workspaceId} {disabled} {onUnauthenticated} />
  {:else}
    <LegacyRehearsal {client} {workspaceId} {disabled} {onUnauthenticated} {onWorkspaceLink}
      onDirtyChange={(dirty, uncertain) => { rehearsalDirty = dirty; rehearsalUncertain = uncertain; }} />
  {/if}

  {#if account}
    <div class="k-settings-group" aria-hidden="true">Account</div>
    <section class="k-settings-section" aria-labelledby="account-heading">
      <div class="k-settings-row">
        <div class="k-settings-row-text">
          <h2 class="k-settings-title" id="account-heading">Account</h2>
          <p class="k-settings-desc">Klaxon Planner{version ? ` ${version}` : ''}. Signing out removes your sign-in from this device; your tasks stay in your workspace.</p>
        </div>
        <div class="k-settings-row-control settings-account">{@render account()}</div>
      </div>
    </section>
  {/if}
</div>
</div>

<style>
  /* The app's own control: the button sits on the row's right, and its confirmation takes the line below it. */
  .settings-account > :global(:not(button)) { flex: 1 1 100%; }
  .settings-account :global(.account-confirm) { text-align: end; }
  .settings-account :global(.account-actions) { justify-content: flex-end; }
</style>
