<script lang="ts">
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

  let { client, workspaceId, workspacePublicId, workspaceName, legacyImport, disabled, onDirtyChange, onWorkspaceCreationUncertain, onStartupWritePending, onWorkspaceLink, onUnauthenticated }: {
    client: ConvexClient;
    workspaceId: string;
    workspacePublicId: string;
    workspaceName: string;
    legacyImport: boolean;
    disabled: boolean;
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

<h1>Settings</h1>
<StartupWorkspace {client} {workspaceId} {disabled} {onUnauthenticated} onDirtyChange={dirty => startupDirty = dirty} />
<IntegrationSettings {client} {workspaceId} {workspacePublicId} {workspaceName} {disabled} {onUnauthenticated} onDirtyChange={dirty => integrationDirty = dirty} />
<AgentCredentials {client} {workspaceId} {workspacePublicId} {disabled} {onUnauthenticated}
  onDirtyChange={dirty => credentialDirty = dirty} />
<AgentPlanReview {client} {workspaceId} {disabled} {onUnauthenticated} onDirtyChange={dirty => reviewDirty = dirty} />
<AutonomyPolicy {client} {workspaceId} {disabled} {onUnauthenticated} onDirtyChange={dirty => policyDirty = dirty} />
<WorkspaceExport {client} {workspaceId} {workspacePublicId} {disabled} {onUnauthenticated} {onWorkspaceLink}
  onStateChange={(dirty, uncertain) => { backupDirty = dirty; restoreUncertain = uncertain; }} />
{#if legacyImport}
  <LegacyImportReview {client} {workspaceId} {disabled} {onUnauthenticated} />
{:else}
  <LegacyRehearsal {client} {workspaceId} {disabled} {onUnauthenticated} {onWorkspaceLink}
    onDirtyChange={(dirty, uncertain) => { rehearsalDirty = dirty; rehearsalUncertain = uncertain; }} />
{/if}
<OwnedWorkspaces {client} {workspaceId} {disabled} {onUnauthenticated} {onWorkspaceLink} />
