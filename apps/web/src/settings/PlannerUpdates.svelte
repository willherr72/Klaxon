<script module lang="ts">
  import { nativeInvoke, plannerUpdates } from '../native-development';

  type Release = { version: string; size: number; appImage?: boolean };
  // The native download belongs to the app. Keep its progress and verification across Settings visits.
  let release = $state.raw<Release | null>();
  let verified = $state(false);
  let progress = $state('');
  let notice = $state('');
  let failed = $state(false);
  let nextCheck = 0;
  let retryWhenOnline = false;

  export function updateSummary() {
    return release && `Planner update ${verified ? 'ready to install' : 'available'} · ${release.version}`;
  }

  // Focus, visibility and pageshow can arrive together. All checks share the same
  // lock as the Settings actions. Keep a staged installer until the user acts.
  export function discoverPlannerUpdate(reconnected = false) {
    if (!plannerUpdates || verified || progress || !navigator.onLine) return;
    // Connectivity can return while the window is still in the tray.
    if (reconnected && retryWhenOnline) nextCheck = 0;
    if (document.visibilityState === 'hidden' || Date.now() < nextCheck) return;
    void check(true);
  }

  function downloadSize(bytes: number) {
    if (bytes < 1000) return `${bytes} B`;
    if (bytes < 1_000_000) return `${Math.ceil(bytes / 1000)} kB`;
    return `${(bytes / 1_000_000).toFixed(1)} MB`;
  }

  function failure(reason: unknown) {
    switch (reason) {
      case 'permission': return 'In Android settings, allow installs from this source. Then return here and tap Install update again.';
      case 'open-folder': return 'Could not open the download folder. Check your file manager and try again.';
      case 'install': return 'Could not open the installer. Try installing again.';
      case 'network': return 'Check your internet connection and try again.';
      case 'storage': return 'Free up space on this device and try again.';
      case 'busy': return 'Another update is in progress. Try again in a moment.';
      case 'changed':
        release = undefined;
        verified = false;
        return 'The release changed. Check for updates again.';
      case 'verify':
        verified = false;
        return release ? 'Could not verify the update. Download it again.' : 'Could not verify the release. Check again later.';
      default: return 'Could not complete this step. Try again.';
    }
  }

  async function run(label: string, action: () => Promise<void>) {
    if (progress) return;
    progress = label;
    failed = false;
    notice = '';
    try {
      await action();
    } catch (reason) {
      failed = true;
      notice = failure(reason);
    } finally {
      progress = '';
    }
  }

  async function check(quiet = false) {
    if (progress || verified) return;
    progress = 'Checking for updates…';
    try {
      release = await nativeInvoke<Release | null>('planner_check_update');
      nextCheck = Date.now() + 4 * 60 * 60_000;
      retryWhenOnline = false;
      failed = false;
      notice = release ? '' : 'Klaxon Planner is up to date.';
    } catch (reason) {
      nextCheck = Date.now() + 5 * 60_000;
      retryWhenOnline = reason === 'network';
      // An unsuccessful background refresh says nothing about an earlier offer.
      if (quiet) {
        if (!failed) notice = '';
      } else {
        failed = true;
        notice = failure(reason);
      }
    } finally {
      progress = '';
    }
  }

  function download() {
    if (!release || verified) return;
    const { version } = release;
    return run('Downloading and verifying…', async () => {
      await nativeInvoke('planner_download_update', { version });
      verified = true;
    });
  }
</script>

<script lang="ts">
  import Icon from '../ui/Icon.svelte';
  import WhatsNew, { hasReleaseNotes, recordVersion } from './WhatsNew.svelte';

  let { version, platform, blocked }: { version: string; platform: 'windows' | 'android' | 'linux'; blocked: boolean } = $props();
  let showChanges = $state(false);

  function install() {
    if (!release || !verified) return;
    const target = release.version;
    if (platform === 'linux') {
      return run('Opening download folder…', async () => {
        await nativeInvoke('linux_show_download', { version: target });
      });
    }
    if (blocked) return;
    return run('Opening installer…', async () => {
      await nativeInvoke('planner_install_update', { version: target });
      notice = 'Installer opened. If you canceled, you can install again.';
    });
  }
</script>

<section class="ks-stack" aria-labelledby="updates-heading" tabindex="-1" id="app-updates">
  <h2 class="ks-group" id="updates-heading">App updates</h2>
  {#if showChanges}
    <WhatsNew {version} onClose={() => { showChanges = false; }} />
  {/if}
  <div class="ks-list">
    <div class="ks-row ks-row-wrap">
      <div class="ks-txt" id="update-status" role="status" aria-atomic="true">
        Current version {version}
        {#if release}
          <span class="ks-sub">{verified ? 'Verified' : 'Available'} {release.version} · {downloadSize(release.size)}</span>
        {/if}
        {#if progress}
          <span class="ks-sub">{progress}</span>
          <progress aria-label={progress}></progress>
        {:else if notice}
          <span class="ks-sub" data-tone={failed ? 'warning' : undefined}>{notice}</span>
        {/if}
        {#if verified && release && platform === 'linux'}
          <span class="ks-sub">{release.appImage
            ? 'Quit Planner, replace your AppImage with the verified download and mark it executable.'
            : 'Quit Planner and install the downloaded package with pacman -U.'}</span>
        {:else if verified && blocked}
          <span class="ks-sub" data-tone="warning">Save or discard edits and wait for pending changes before installing.</span>
        {/if}
      </div>
      {#if verified}
        <button class="ks-btn ks-btn-primary" aria-describedby="update-status" disabled={Boolean(progress) || (platform !== 'linux' && blocked)} onclick={install}>
          {platform === 'linux' ? 'Show download' : platform === 'windows' ? 'Install and restart' : 'Install update'}
        </button>
      {:else if release}
        <button class="ks-btn ks-btn-primary" aria-describedby="update-status" disabled={Boolean(progress)} onclick={download}>Download update</button>
      {:else}
        <button class="ks-btn" aria-describedby="update-status" disabled={Boolean(progress)} onclick={() => check()}>Check for updates</button>
      {/if}
    </div>
    {#if hasReleaseNotes}
      <button class="ks-row ks-row-slim" aria-haspopup="dialog" onclick={() => {
        recordVersion(version);
        showChanges = true;
      }}>
        <span class="ks-txt">What’s new in {version}</span>
        <Icon name="right" class="ks-chev" />
      </button>
    {/if}
  </div>
</section>

<style>
  progress { display: block; inline-size: 100%; block-size: 6px; margin-block-start: 4px; accent-color: var(--planner-accent); }
</style>
