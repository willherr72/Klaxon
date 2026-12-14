<script module lang="ts">
  import { nativeInvoke } from '../native-development';

  type Release = { version: string; size: number };
  // The native download belongs to the app. Keep its progress and verification across Settings visits.
  let release = $state.raw<Release | null>();
  let verified = $state(false);
  let progress = $state('');
  let notice = $state('');
  let failed = $state(false);

  function downloadSize(bytes: number) {
    if (bytes < 1000) return `${bytes} B`;
    if (bytes < 1_000_000) return `${Math.ceil(bytes / 1000)} kB`;
    return `${(bytes / 1_000_000).toFixed(1)} MB`;
  }

  function failure(reason: unknown) {
    switch (reason) {
      case 'permission': return 'In Android settings, allow installs from this source. Then return here and tap Install update again.';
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

  function check() {
    return run('Checking for updates…', async () => {
      release = await nativeInvoke<Release | null>('planner_check_update');
      verified = false;
      if (!release) notice = 'Klaxon Planner is up to date.';
    });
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
  let { version, platform, blocked }: { version: string; platform: 'windows' | 'android'; blocked: boolean } = $props();

  function install() {
    if (!release || !verified || blocked) return;
    const target = release.version;
    return run('Opening installer…', async () => {
      await nativeInvoke('planner_install_update', { version: target });
      notice = 'Installer opened. If you canceled, you can install again.';
    });
  }
</script>

<section class="ks-stack" aria-labelledby="updates-heading">
  <h2 class="ks-group" id="updates-heading">App updates</h2>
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
        {#if verified && blocked}
          <span class="ks-sub" data-tone="warning">Save or discard edits and wait for pending changes before installing.</span>
        {/if}
      </div>
      {#if verified}
        <button class="ks-btn ks-btn-primary" aria-describedby="update-status" disabled={Boolean(progress) || blocked} onclick={install}>
          {platform === 'windows' ? 'Install and restart' : 'Install update'}
        </button>
      {:else if release}
        <button class="ks-btn ks-btn-primary" aria-describedby="update-status" disabled={Boolean(progress)} onclick={download}>Download update</button>
      {:else}
        <button class="ks-btn" aria-describedby="update-status" disabled={Boolean(progress)} onclick={check}>Check for updates</button>
      {/if}
    </div>
  </div>
</section>

<style>
  progress { display: block; inline-size: 100%; block-size: 6px; margin-block-start: 4px; accent-color: var(--planner-accent); }
</style>
