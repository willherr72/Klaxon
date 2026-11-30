<script lang="ts">
  import { api } from "../api";
  import { onDestroy, onMount } from "svelte";
  import { getVersion } from "@tauri-apps/api/app";
  import {
    enable as enableAutostart,
    disable as disableAutostart,
    isEnabled as autostartIsEnabled,
  } from "@tauri-apps/plugin-autostart";
  import { openPath } from "@tauri-apps/plugin-opener";
  import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
  import { relativeTime } from "../time";
  import SignalLight from "./SignalLight.svelte";
  import AgentAccess from "./AgentAccess.svelte";
  import SyncSection from "./SyncSection.svelte";
  import type { Priority } from "../types";
  import type { UpdateCheck } from "../api";
  import { renderMdLite } from "../mdlite";
  import { keyEventToCombo, prettyShortcut } from "../shortcut";
  import { isMobilePlatform } from "../platform";
  import { listen } from "@tauri-apps/api/event";

  const isMobile = isMobilePlatform();

  let {
    open,
    onClose,
    availableUpdate = null,
    onUpdateChecked = () => {},
  }: {
    open: boolean;
    onClose: () => void;
    availableUpdate?: UpdateCheck | null;
    onUpdateChecked?: (r: UpdateCheck) => void;
  } = $props();

  // Updates (v0.7)
  let updBusy = $state(false);
  let updPct = $state(0);
  let updError = $state("");
  let checkMsg = $state("");
  let unlistenUpdProgress: (() => void) | null = null;

  async function manualUpdateCheck() {
    checkMsg = "";
    updError = "";
    try {
      const r = await api.checkForUpdate();
      onUpdateChecked(r);
      checkMsg = r.update_available ? "" : "You're up to date.";
    } catch {
      checkMsg = "Couldn't reach GitHub.";
    }
  }

  async function startUpdate() {
    updError = "";
    updBusy = true;
    updPct = 0;
    try {
      await api.downloadAndInstallUpdate();
    } catch {
      updError = "Download failed.";
    } finally {
      updBusy = false;
    }
  }

  type ToneKey = "klaxon" | "chime" | "siren" | "pulse";
  type PrioConfig = { count: number; intervalSecs: number; tone: ToneKey };

  const TONE_LABELS: Record<ToneKey, string> = {
    klaxon: "Klaxon",
    chime: "Chime",
    siren: "Siren",
    pulse: "Pulse",
  };
  const TONE_OPTIONS: ToneKey[] = ["klaxon", "chime", "siren", "pulse"];
  function parseTone(v: string | undefined, fallback: ToneKey): ToneKey {
    const s = (v ?? "").toLowerCase();
    return (TONE_OPTIONS as readonly string[]).includes(s)
      ? (s as ToneKey)
      : fallback;
  }

  let lowCfg = $state<PrioConfig>({ count: 1, intervalSecs: 0, tone: "chime" });
  let normalCfg = $state<PrioConfig>({ count: 5, intervalSecs: 8, tone: "klaxon" });
  let highCfg = $state<PrioConfig>({ count: 30, intervalSecs: 4, tone: "siren" });
  let autostart = $state(false);
  let startupRead = $state<"loading" | "ready" | "unavailable">("loading");
  let startupEdited = $state(false);
  let dataDirPath = $state("");
  let globalHotkey = $state("Ctrl+Alt+KeyN");
  let quickAddHotkey = $state("Ctrl+KeyK");
  // Trailing underscore deliberately: `captureHotkey` is already the name
  // of the combo-recording function below, and shadowing it would break
  // every hotkey field in this modal without an error.
  let captureHotkey_ = $state("Ctrl+Alt+KeyT");
  type HotkeySlot = "global" | "quickadd" | "capture" | null;

  // ── Backups (v0.5.2) ────────────────────────────────────────────────
  let snapshotMs = $state<number | null>(null);
  type BackupFlow = null | "export" | "restore-confirm";
  let backupFlow = $state<BackupFlow>(null);
  let exportPw1 = $state("");
  let exportPw2 = $state("");
  let backupBusy = $state(false);
  let backupMsg = $state<string | null>(null);
  let backupErr = $state<string | null>(null);
  let restorePath = $state<string | null>(null);
  let restorePw = $state("");

  let exportReady = $derived(
    exportPw1.length >= 8 && exportPw1 === exportPw2 && !backupBusy,
  );

  function resetBackupFlow() {
    backupFlow = null;
    exportPw1 = "";
    exportPw2 = "";
    restorePath = null;
    restorePw = "";
    backupErr = null;
  }

  async function doExport() {
    backupBusy = true;
    backupErr = null;
    try {
      const out = await api.exportBackup(exportPw1);
      backupMsg =
        out === "shared" ? "Handed to the share sheet." : `Saved: ${out}`;
      resetBackupFlow();
    } catch (e) {
      backupErr = String(e);
    } finally {
      backupBusy = false;
    }
  }

  async function pickRestoreFile() {
    backupErr = null;
    backupMsg = null;
    if (isMobile) {
      // No picker on Android: the dialog plugin resolves null without
      // showing UI on some devices (activity-result plumbing vs the
      // singleTask activity). RestoreActivity parks the file in an inbox
      // instead — opening a .klaxonbak "with Klaxon" from Files/Drive.
      try {
        const size = await api.restoreInboxStatus();
        if (size != null) {
          restorePath = "inbox";
          backupFlow = "restore-confirm";
        } else {
          backupMsg =
            "Open your .klaxonbak file in Files or Drive and choose " +
            "“Open with Klaxon” — then come back here.";
        }
      } catch (e) {
        backupErr = String(e);
      }
      return;
    }
    try {
      const picked = await openFileDialog({
        multiple: false,
        filters: [{ name: "Klaxon backup", extensions: ["klaxonbak"] }],
      });
      if (typeof picked === "string") {
        restorePath = picked;
        backupFlow = "restore-confirm";
      }
    } catch (e) {
      // Without this catch, a dialog failure is an unhandled rejection —
      // i.e. a button that visibly does nothing.
      backupErr = String(e);
    }
  }

  async function doRestore() {
    if (!restorePath) return;
    backupBusy = true;
    backupErr = null;
    try {
      const from =
        restorePath === "inbox"
          ? await api.stageRestoreInbox(restorePw)
          : await api.stageRestore(restorePath, restorePw);
      backupMsg = `Backup from ${from} staged. Restart Klaxon to finish restoring.`;
      resetBackupFlow();
    } catch (e) {
      backupErr = String(e);
    } finally {
      backupBusy = false;
    }
  }
  let recordingSlot = $state<HotkeySlot>(null);
  let sortOrder = $state<"date_asc" | "date_desc">("date_asc");
  let busy = $state(false);
  let error = $state<string | null>(null);
  let savedFlash = $state(false);
  // Pulled from tauri.conf.json at runtime so the System Config "Version"
  // row stays in sync with what was actually built — no hardcoded string
  // that drifts after every release bump.
  let appVersion = $state("");
  onMount(async () => {
    try {
      appVersion = await getVersion();
    } catch (e) {
      console.error("getVersion failed", e);
    }
    unlistenUpdProgress = await listen<number>(
      "update-download-progress",
      (e) => (updPct = e.payload),
    );
  });

  onDestroy(() => unlistenUpdProgress?.());

  // Each panel section starts collapsed so the modal stays compact. Click a
  // section header to expand the one you want to edit.
  type SectionKey = "alerts" | "display" | "agent" | "sync" | "hotkeys" | "startup" | "system";
  let sectionOpen = $state<Record<SectionKey, boolean>>({
    alerts: false,
    display: false,
    agent: false,
    sync: false,
    hotkeys: false,
    startup: false,
    system: false,
  });
  function toggleSection(key: SectionKey) {
    sectionOpen[key] = !sectionOpen[key];
  }

  $effect(() => {
    if (open) loadAll();
  });

  $effect(() => {
    if (!open || isMobile) return;
    let current = true;
    startupRead = "loading";
    startupEdited = false;
    autostartIsEnabled().then(
      enabled => {
        if (!current) return;
        autostart = enabled;
        startupRead = "ready";
      },
      () => { if (current) startupRead = "unavailable"; },
    );
    return () => { current = false; };
  });

  async function loadAll() {
    error = null;
    try {
      const settings = await api.listSettings();
      const num = (k: string, fallback: number) => {
        const v = settings[k];
        const n = v != null ? Number.parseInt(v, 10) : NaN;
        return Number.isFinite(n) ? n : fallback;
      };
      lowCfg = {
        count: num("repeat_count_low", 1),
        intervalSecs: num("repeat_interval_secs_low", 0),
        tone: parseTone(settings["tone_low"], "chime"),
      };
      normalCfg = {
        count: num("repeat_count_normal", 5),
        intervalSecs: num("repeat_interval_secs_normal", 8),
        tone: parseTone(settings["tone_normal"], "klaxon"),
      };
      highCfg = {
        count: num("repeat_count_high", 30),
        intervalSecs: num("repeat_interval_secs_high", 4),
        tone: parseTone(settings["tone_high"], "siren"),
      };
      globalHotkey = settings["global_hotkey_new"] ?? "Ctrl+Alt+KeyN";
      quickAddHotkey = settings["inapp_hotkey_quickadd"] ?? "Ctrl+KeyK";
      captureHotkey_ = settings["global_hotkey_capture"] ?? "Ctrl+Alt+KeyT";
      api.snapshotStatus().then((ms) => (snapshotMs = ms)).catch(() => {});
      recordingSlot = null;
      sortOrder = settings["list_sort_order"] === "date_desc" ? "date_desc" : "date_asc";
      try {
        dataDirPath = await api.dataDir();
      } catch (e) {
        dataDirPath = "—";
      }
    } catch (e) {
      console.error("load settings failed", e);
      error = String(e);
    }
  }

  async function save() {
    if (busy) return;
    busy = true;
    error = null;
    savedFlash = false;
    try {
      await Promise.all([
        api.setSetting("repeat_count_low", String(lowCfg.count)),
        api.setSetting("repeat_interval_secs_low", String(lowCfg.intervalSecs)),
        api.setSetting("tone_low", lowCfg.tone),
        api.setSetting("repeat_count_normal", String(normalCfg.count)),
        api.setSetting("repeat_interval_secs_normal", String(normalCfg.intervalSecs)),
        api.setSetting("tone_normal", normalCfg.tone),
        api.setSetting("repeat_count_high", String(highCfg.count)),
        api.setSetting("repeat_interval_secs_high", String(highCfg.intervalSecs)),
        api.setSetting("tone_high", highCfg.tone),
        api.setSetting("list_sort_order", sortOrder),
        api.setSetting("inapp_hotkey_quickadd", quickAddHotkey),
      ]);
      // Desktop-only plugin commands. The autostart plugin and the
      // global-shortcut command don't exist on Android/iOS — invoking
      // them surfaces a "command not found" banner in the modal.
      if (!isMobile) {
        try {
          await api.setGlobalHotkey(globalHotkey ?? "");
        } catch (e) {
          console.error("hotkey save failed", e);
          error = `Could not register hotkey: ${e}`;
        }
        try {
          await api.setCaptureHotkey(captureHotkey_ ?? "");
        } catch (e) {
          console.error("capture hotkey save failed", e);
          error = `Could not register capture hotkey: ${e}`;
        }
        if (startupEdited) {
          try {
            if (autostart) await enableAutostart();
            else await disableAutostart();
            if ((await autostartIsEnabled()) === autostart) startupEdited = false;
          } catch (e) {
            console.warn("startup registration could not be confirmed", e);
          }
          if (startupEdited) {
            const message = "Could not confirm the startup change. Select Apply to retry.";
            error = error ? `${error} ${message}` : message;
          }
        }
      }
      if (error) return;
      savedFlash = true;
      setTimeout(() => (savedFlash = false), 1200);
    } catch (e) {
      console.error("save settings failed", e);
      error = String(e);
    } finally {
      busy = false;
    }
  }

  async function openDataDir() {
    if (!dataDirPath || dataDirPath === "—") return;
    try {
      await openPath(dataDirPath);
    } catch (e) {
      console.error("open data dir failed", e);
    }
  }

  function reset() {
    lowCfg = { count: 1, intervalSecs: 0, tone: "chime" };
    normalCfg = { count: 5, intervalSecs: 8, tone: "klaxon" };
    highCfg = { count: 30, intervalSecs: 4, tone: "siren" };
    globalHotkey = "Ctrl+Alt+KeyN";
    quickAddHotkey = "Ctrl+KeyK";
    captureHotkey_ = "Ctrl+Alt+KeyT";
    recordingSlot = null;
    sortOrder = "date_asc";
  }

  async function previewTone(tone: ToneKey) {
    try {
      await api.previewTone(tone);
    } catch (e) {
      console.warn("preview tone failed", e);
    }
  }

  function captureHotkey(e: KeyboardEvent) {
    if (!recordingSlot) return;
    const slot = recordingSlot;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      recordingSlot = null;
      return;
    }
    if (e.key === "Backspace" || e.key === "Delete") {
      e.preventDefault();
      e.stopPropagation();
      if (slot === "global") globalHotkey = "";
      else if (slot === "quickadd") quickAddHotkey = "";
      else if (slot === "capture") captureHotkey_ = "";
      recordingSlot = null;
      return;
    }
    const combo = keyEventToCombo(e);
    if (combo) {
      e.preventDefault();
      e.stopPropagation();
      if (slot === "global") globalHotkey = combo;
      else if (slot === "quickadd") quickAddHotkey = combo;
      else if (slot === "capture") captureHotkey_ = combo;
      recordingSlot = null;
    }
  }

  function clamp(n: number, min: number, max: number) {
    return Math.max(min, Math.min(max, Math.floor(n)));
  }
</script>

<svelte:window onkeydown={(e) => {
  if (!open) return;
  if (recordingSlot) {
    captureHotkey(e);
    return;
  }
  if (e.key === "Escape") onClose();
}} />

{#if open}
  <div
    class="overlay"
    onclick={(e) => {
      if (e.target === e.currentTarget) onClose();
    }}
    onkeydown={(e) => {
      if (e.key === "Escape" && e.target === e.currentTarget) onClose();
    }}
    role="dialog"
    aria-modal="true"
    tabindex="-1"
  >
    <div class="modal">
      <div class="sweep-bar"><div class="sweep"></div></div>

      <header class="head">
        <div class="head-left">
          <span class="lamp"></span>
          <h2 class="display title">SYSTEM CONFIG</h2>
        </div>
        <button class="close" onclick={onClose} aria-label="Close">×</button>
      </header>

      <div class="body">
        {#if error}
          <div class="error mono-caps">⚠ {error}</div>
        {/if}

        <section class="section">
          <button
            class="section-head"
            class:open={sectionOpen.alerts}
            onclick={() => toggleSection("alerts")}
            aria-expanded={sectionOpen.alerts}
            type="button"
          >
            <span class="chevron" class:open={sectionOpen.alerts}>▸</span>
            <span class="section-tick"></span>
            <h3 class="mono-caps section-title">Alert Behavior</h3>
            <span class="section-line"></span>
          </button>
          {#if sectionOpen.alerts}
          <div class="section-help mono-caps-faint">
            How many times each priority replays its tone, and the gap between repeats.
          </div>

          {#each [["low", lowCfg], ["normal", normalCfg], ["high", highCfg]] as entry (entry[0])}
            {@const key = entry[0] as Priority}
            {@const cfg = entry[1] as PrioConfig}
            <div class="prio-row">
              <div class="prio-head">
                <SignalLight priority={key} size={11} pulse={key === "high"} />
                <span class="mono-caps prio-label">{key}</span>
              </div>
              <div class="prio-fields">
                <label class="field">
                  <span class="mono-caps-faint field-label">Count</span>
                  <input
                    type="number"
                    min="1"
                    max="999"
                    value={cfg.count}
                    oninput={(e) => {
                      const n = clamp(Number((e.target as HTMLInputElement).value) || 0, 1, 999);
                      if (key === "low") lowCfg = { ...lowCfg, count: n };
                      else if (key === "normal") normalCfg = { ...normalCfg, count: n };
                      else highCfg = { ...highCfg, count: n };
                    }}
                  />
                </label>
                <label class="field">
                  <span class="mono-caps-faint field-label">Interval</span>
                  <div class="suffix-input">
                    <input
                      type="number"
                      min="0"
                      max="3600"
                      value={cfg.intervalSecs}
                      oninput={(e) => {
                        const n = clamp(Number((e.target as HTMLInputElement).value) || 0, 0, 3600);
                        if (key === "low") lowCfg = { ...lowCfg, intervalSecs: n };
                        else if (key === "normal") normalCfg = { ...normalCfg, intervalSecs: n };
                        else highCfg = { ...highCfg, intervalSecs: n };
                      }}
                    />
                    <span class="suffix mono-caps-faint">SEC</span>
                  </div>
                </label>
              </div>
              <div class="tone-row">
                <span class="mono-caps-faint field-label">Tone</span>
                <select
                  class="tone-select"
                  value={cfg.tone}
                  onchange={(e) => {
                    const v = (e.target as HTMLSelectElement).value as ToneKey;
                    if (key === "low") lowCfg = { ...lowCfg, tone: v };
                    else if (key === "normal") normalCfg = { ...normalCfg, tone: v };
                    else highCfg = { ...highCfg, tone: v };
                  }}
                >
                  {#each TONE_OPTIONS as t (t)}
                    <option value={t}>{TONE_LABELS[t]}</option>
                  {/each}
                </select>
                <button
                  class="tone-preview"
                  type="button"
                  onclick={() => previewTone(cfg.tone)}
                  title="Play this tone now"
                >
                  ▶ Preview
                </button>
              </div>
            </div>
          {/each}
          {/if}
        </section>

        <section class="section">
          <button
            class="section-head"
            class:open={sectionOpen.display}
            onclick={() => toggleSection("display")}
            aria-expanded={sectionOpen.display}
            type="button"
          >
            <span class="chevron" class:open={sectionOpen.display}>▸</span>
            <span class="section-tick"></span>
            <h3 class="mono-caps section-title">Display</h3>
            <span class="section-line"></span>
          </button>
          {#if sectionOpen.display}
          <div class="sort-row">
            <span class="sort-label mono-caps-faint">Sort Order</span>
            <div class="sort-options">
              <button
                class="sort-btn"
                class:active={sortOrder === "date_asc"}
                onclick={() => (sortOrder = "date_asc")}
                type="button"
              >
                Oldest → Newest
              </button>
              <button
                class="sort-btn"
                class:active={sortOrder === "date_desc"}
                onclick={() => (sortOrder = "date_desc")}
                type="button"
              >
                Newest → Oldest
              </button>
            </div>
          </div>
          {/if}
        </section>

        {#if !isMobile}
        <section class="section">
          <button
            class="section-head"
            class:open={sectionOpen.agent}
            onclick={() => toggleSection("agent")}
            aria-expanded={sectionOpen.agent}
            aria-controls="agent-access-content"
            type="button"
          >
            <span class="chevron" class:open={sectionOpen.agent}>▸</span>
            <span class="section-tick"></span>
            <h3 class="mono-caps section-title">Agent access</h3>
            <span class="section-line"></span>
          </button>
          <div id="agent-access-content" hidden={!sectionOpen.agent}>
            <AgentAccess />
          </div>
        </section>
        {/if}

        <SyncSection
          collapsed={!sectionOpen.sync}
          onToggle={() => toggleSection("sync")}
        />

        <section class="section">
          <button
            class="section-head"
            class:open={sectionOpen.hotkeys}
            onclick={() => toggleSection("hotkeys")}
            aria-expanded={sectionOpen.hotkeys}
            type="button"
          >
            <span class="chevron" class:open={sectionOpen.hotkeys}>▸</span>
            <span class="section-tick"></span>
            <h3 class="mono-caps section-title">Hotkeys</h3>
            <span class="section-line"></span>
          </button>
          {#if sectionOpen.hotkeys}
            <div class="section-help mono-caps-faint">
              Global = system-wide. In-app = only when the main window is focused.
            </div>
            {#if !isMobile}
              <div class="hotkey-row">
                <span class="hotkey-label-text">Global · New Reminder</span>
                <button
                  class="hotkey-btn"
                  class:recording={recordingSlot === "global"}
                  onclick={() => (recordingSlot = recordingSlot === "global" ? null : "global")}
                >
                  {#if recordingSlot === "global"}
                    <span class="rec-dot"></span>
                    <span>Press combo… (Esc cancel · Del clear)</span>
                  {:else}
                    <span class="hotkey-value">{prettyShortcut(globalHotkey)}</span>
                  {/if}
                </button>
                <button
                  class="hotkey-clear"
                  onclick={() => { globalHotkey = ""; recordingSlot = null; }}
                  disabled={!globalHotkey}
                >
                  Clear
                </button>
              </div>

              <div class="hotkey-row">
                <span class="hotkey-label-text">Global · Capture Thought</span>
                <button
                  class="hotkey-btn"
                  class:recording={recordingSlot === "capture"}
                  onclick={() => (recordingSlot = recordingSlot === "capture" ? null : "capture")}
                >
                  {#if recordingSlot === "capture"}
                    <span class="rec-dot"></span>
                    <span>Press combo… (Esc cancel · Del clear)</span>
                  {:else}
                    <span class="hotkey-value">{prettyShortcut(captureHotkey_)}</span>
                  {/if}
                </button>
                <button
                  class="hotkey-clear"
                  onclick={() => { captureHotkey_ = ""; recordingSlot = null; }}
                  disabled={!captureHotkey_}
                >
                  Clear
                </button>
              </div>
            {/if}

            <div class="hotkey-row">
              <span class="hotkey-label-text">In-app · Quick Add</span>
              <button
                class="hotkey-btn"
                class:recording={recordingSlot === "quickadd"}
                onclick={() => (recordingSlot = recordingSlot === "quickadd" ? null : "quickadd")}
              >
                {#if recordingSlot === "quickadd"}
                  <span class="rec-dot"></span>
                  <span>Press combo… (Esc cancel · Del clear)</span>
                {:else}
                  <span class="hotkey-value">{prettyShortcut(quickAddHotkey)}</span>
                {/if}
              </button>
              <button
                class="hotkey-clear"
                onclick={() => { quickAddHotkey = ""; recordingSlot = null; }}
                disabled={!quickAddHotkey}
              >
                Clear
              </button>
            </div>
          {/if}
        </section>

        {#if !isMobile}
        <section class="section">
          <button
            class="section-head"
            class:open={sectionOpen.startup}
            onclick={() => toggleSection("startup")}
            aria-expanded={sectionOpen.startup}
            type="button"
          >
            <span class="chevron" class:open={sectionOpen.startup}>▸</span>
            <span class="section-tick"></span>
            <h3 class="mono-caps section-title">Startup</h3>
            <span class="section-line"></span>
          </button>
          {#if sectionOpen.startup}
            {#if startupRead === "ready"}
              <label class="toggle-row">
                <input
                  type="checkbox"
                  checked={autostart}
                  onchange={(event) => {
                    autostart = event.currentTarget.checked;
                    startupEdited = true;
                  }}
                  disabled={busy}
                  class="toggle-input"
                />
                <span class="toggle-knob"></span>
                <span class="toggle-text">
                  <span class="toggle-title">Launch on system startup</span>
                  <span class="mono-caps-faint">Klaxon will run in the tray after login</span>
                </span>
              </label>
            {:else if startupRead === "unavailable"}
              <p role="status">Could not read the startup setting. Reopen Settings to check again.</p>
            {:else}
              <p role="status">Checking the startup setting…</p>
            {/if}
          {/if}
        </section>
        {/if}

        <section class="section">
          <button
            class="section-head"
            class:open={sectionOpen.system}
            onclick={() => toggleSection("system")}
            aria-expanded={sectionOpen.system}
            type="button"
          >
            <span class="chevron" class:open={sectionOpen.system}>▸</span>
            <span class="section-tick"></span>
            <h3 class="mono-caps section-title">System</h3>
            <span class="section-line"></span>
          </button>
          {#if sectionOpen.system}
            <div class="meta-grid">
              <span class="mono-caps-faint">Database</span>
              <div class="path-row">
                <code class="path">{dataDirPath || "—"}</code>
                <button class="open-btn" onclick={openDataDir} disabled={!dataDirPath || dataDirPath === "—"}>
                  Reveal
                </button>
              </div>
              <span class="mono-caps-faint">Version</span>
              <span class="meta-value">v{appVersion || "…"} · industrial</span>
              <span class="mono-caps-faint">Last snapshot</span>
              <span class="meta-value">
                {snapshotMs ? relativeTime(snapshotMs) : "never"}
              </span>
            </div>

            <!-- Updates (v0.7) -->
            {#if availableUpdate}
              <div class="update-panel">
                <div class="mono-caps">Update available: v{availableUpdate.latest}</div>
                <div class="mono-caps-faint">{availableUpdate.release_name}</div>
                {#if availableUpdate.notes_snippet}
                  <div class="update-notes">
                    <!-- eslint-disable-next-line svelte/no-at-html-tags — renderMdLite escapes first -->
                    {@html renderMdLite(availableUpdate.notes_snippet)}
                  </div>
                {/if}
                <div class="mono-caps-faint">
                  Update your other devices too — Klaxon versions must match to sync.
                </div>
                <div class="backup-row">
                  {#if availableUpdate.asset_found}
                    <button class="btn ghost" onclick={startUpdate} disabled={updBusy}>
                      {updBusy ? `Downloading… ${updPct}%` : "Update"}
                    </button>
                  {:else}
                    <a
                      href="https://github.com/willherr72/Klaxon/releases/latest"
                      target="_blank"
                      rel="noreferrer"
                    >
                      Open release page
                    </a>
                  {/if}
                  {#if updError}
                    <span class="backup-msg err mono-caps-faint">{updError}</span>
                    <button class="btn ghost" onclick={startUpdate}>Retry</button>
                  {/if}
                </div>
              </div>
            {/if}
            <div class="backup-row">
              <button class="btn ghost" onclick={manualUpdateCheck} disabled={updBusy}>
                Check for updates
              </button>
              {#if checkMsg}<span class="mono-caps-faint">{checkMsg}</span>{/if}
            </div>

            <!-- Backups (v0.5.2) -->
            <div class="backup-row">
              <button
                class="btn ghost"
                onclick={() => { backupMsg = null; backupErr = null; backupFlow = backupFlow === "export" ? null : "export"; }}
                disabled={backupBusy}
              >
                Export backup…
              </button>
              <button class="btn ghost" onclick={pickRestoreFile} disabled={backupBusy}>
                Restore backup…
              </button>
            </div>

            {#if backupFlow === "export"}
              <div class="backup-panel">
                <div class="backup-warn mono-caps-faint">
                  There is no recovery. If you lose this passphrase, this
                  backup is unreadable.
                </div>
                <input
                  class="backup-input"
                  type="password"
                  placeholder="Passphrase (min 8 characters)"
                  bind:value={exportPw1}
                />
                <input
                  class="backup-input"
                  type="password"
                  placeholder="Repeat passphrase"
                  bind:value={exportPw2}
                />
                <div class="backup-actions">
                  <button class="btn ghost" onclick={resetBackupFlow}>Cancel</button>
                  <button class="btn primary" onclick={doExport} disabled={!exportReady}>
                    {backupBusy ? "Encrypting…" : "Encrypt & Save"}
                  </button>
                </div>
              </div>
            {/if}

            {#if backupFlow === "restore-confirm"}
              <div class="backup-panel">
                <!-- Guardrail wording is verbatim from the design spec. -->
                <div class="backup-warn danger">
                  Restore this only onto a device replacing the old one.
                  Never onto a second device while the original still runs —
                  two devices sharing one identity will corrupt sync.
                </div>
                <input
                  class="backup-input"
                  type="password"
                  placeholder="Backup passphrase"
                  bind:value={restorePw}
                />
                <div class="backup-actions">
                  <button class="btn ghost" onclick={resetBackupFlow}>Cancel</button>
                  <button
                    class="btn primary"
                    onclick={doRestore}
                    disabled={backupBusy || restorePw.length === 0}
                  >
                    {backupBusy ? "Staging…" : "Stage Restore"}
                  </button>
                </div>
              </div>
            {/if}

            {#if backupMsg}
              <div class="backup-msg ok mono-caps-faint">{backupMsg}</div>
            {/if}
            {#if backupErr}
              <div class="backup-msg err mono-caps-faint">{backupErr}</div>
            {/if}
          {/if}
        </section>
      </div>

      <footer class="actions">
        <button class="btn ghost" onclick={reset} disabled={busy}>Reset Defaults</button>
        <div class="spacer"></div>
        {#if savedFlash}
          <span class="saved-flash mono-caps">● Saved</span>
        {/if}
        <button class="btn ghost" onclick={onClose} disabled={busy}>Close</button>
        <button class="btn primary" onclick={save} disabled={busy}>
          {busy ? "Saving…" : "Apply"}
        </button>
      </footer>
    </div>
  </div>
{/if}

<style>
  .overlay {
    position: fixed;
    inset: 0;
    z-index: 100;
    background: rgba(0, 0, 0, 0.62);
    backdrop-filter: blur(2px);
    display: flex;
    align-items: center;
    justify-content: center;
    animation: fadeIn 160ms var(--ease);
  }
  @keyframes fadeIn {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  .modal {
    width: min(640px, 92vw);
    max-height: 90vh;
    background: var(--bg-elev);
    border: 1px solid var(--border-strong);
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.75);
    display: flex;
    flex-direction: column;
    position: relative;
    animation: rise 200ms var(--ease);
  }
  @keyframes rise {
    from { transform: translateY(12px); opacity: 0; }
    to   { transform: translateY(0); opacity: 1; }
  }

  .sweep-bar {
    height: 3px;
    overflow: hidden;
    position: relative;
    background: var(--bg);
  }
  .sweep {
    position: absolute; inset: 0;
    background: linear-gradient(
      90deg,
      transparent 0%,
      var(--klaxon) 50%,
      transparent 100%
    );
    animation: sweep 3s linear infinite;
  }
  @keyframes sweep {
    0%   { transform: translateX(-100%); }
    100% { transform: translateX(100%); }
  }

  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 18px 22px 14px;
    border-bottom: 1px solid var(--border);
  }
  .head-left {
    display: flex;
    align-items: center;
    gap: 14px;
  }
  .lamp {
    width: 10px;
    height: 10px;
    background: var(--klaxon);
    border-radius: 50%;
    box-shadow: 0 0 12px var(--klaxon-glow-strong);
  }
  .title {
    font-size: 24px;
    font-weight: 800;
    letter-spacing: 0.08em;
  }
  .close {
    width: 32px;
    height: 32px;
    color: var(--text-muted);
    font-size: 22px;
    line-height: 1;
    transition: color 120ms var(--ease);
  }
  .close:hover { color: var(--text); }

  .body {
    flex: 1;
    overflow-y: auto;
    padding: 18px 22px;
    display: flex;
    flex-direction: column;
    gap: 22px;
  }

  .error {
    color: var(--signal-high);
    border: 1px solid var(--signal-high);
    padding: 8px 12px;
    background: rgba(255, 59, 48, 0.06);
    font-size: 11px;
    letter-spacing: 0.18em;
  }

  .section { display: flex; flex-direction: column; gap: 10px; }
  .section-head {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .section-tick {
    width: 8px;
    height: 1px;
    background: var(--klaxon);
  }
  .section-title {
    color: var(--text-2);
    letter-spacing: 0.22em;
    font-size: 11px;
  }
  .section-line {
    flex: 1;
    height: 1px;
    background: var(--border);
  }
  .section-help {
    color: var(--text-muted);
    font-size: 10px;
    letter-spacing: 0.14em;
    margin-bottom: 4px;
  }

  .prio-row {
    display: grid;
    grid-template-columns: 130px 1fr;
    align-items: center;
    gap: 18px;
    padding: 8px 0;
  }
  .prio-head {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .prio-label {
    color: var(--text);
    letter-spacing: 0.22em;
    font-weight: 700;
    font-size: 11px;
  }
  .prio-fields {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }
  .prio-row {
    display: grid;
    grid-template-columns: 130px 1fr;
    align-items: start;
    gap: 18px;
    padding: 12px 0;
    border-bottom: 1px solid var(--border);
  }
  .prio-row:last-of-type { border-bottom: none; }
  .prio-row > .tone-row { grid-column: 2 / -1; }

  .field {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .field-label {
    font-size: 9px;
    letter-spacing: 0.22em;
  }
  .field input {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    color: var(--text);
    padding: 8px 10px;
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
    transition: border-color 120ms var(--ease);
  }
  .field input:focus { border-color: var(--klaxon); }

  .suffix-input {
    display: flex;
    align-items: stretch;
    background: var(--bg-surface);
    border: 1px solid var(--border);
    transition: border-color 120ms var(--ease);
  }
  .suffix-input:focus-within { border-color: var(--klaxon); }
  .suffix-input input {
    flex: 1;
    border: none;
    background: transparent;
    padding: 8px 10px;
  }
  .suffix-input input:focus { border: none; }
  .suffix {
    display: flex;
    align-items: center;
    padding: 0 12px;
    border-left: 1px solid var(--border);
    font-size: 9px;
    letter-spacing: 0.22em;
    color: var(--text-muted);
  }

  /* Toggle */
  .toggle-row {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 8px 0;
    cursor: pointer;
  }
  .toggle-input {
    appearance: none;
    width: 0;
    height: 0;
    margin: 0;
    padding: 0;
    border: none;
    pointer-events: none;
  }
  .toggle-knob {
    flex-shrink: 0;
    position: relative;
    width: 44px;
    height: 22px;
    background: var(--bg-surface);
    border: 1px solid var(--border-strong);
    transition: all 140ms var(--ease);
  }
  .toggle-knob::before {
    content: "";
    position: absolute;
    top: 3px;
    left: 3px;
    width: 14px;
    height: 14px;
    background: var(--text-muted);
    transition: all 140ms var(--ease);
  }
  .toggle-input:checked + .toggle-knob {
    border-color: var(--klaxon);
    background: rgba(255, 157, 0, 0.08);
  }
  .toggle-input:checked + .toggle-knob::before {
    left: 25px;
    background: var(--klaxon);
    box-shadow: 0 0 8px var(--klaxon-glow-strong);
  }
  .toggle-text {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .toggle-title {
    font-size: 12px;
    color: var(--text);
    font-weight: 500;
  }

  /* Meta */
  /* Backups (v0.5.2) */
  .backup-row {
    display: flex;
    gap: 8px;
    margin-top: 12px;
  }
  .backup-panel {
    margin-top: 10px;
    padding: 12px;
    border: 1px solid var(--border-strong);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .update-panel {
    margin-top: 10px;
    padding: 12px;
    border: 1px solid var(--border-strong);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .update-notes {
    font-size: 12px;
    color: var(--text-dim, #9a9a9a);
  }
  /* Injected via {@html} — Svelte scoping can't see these. */
  .update-notes :global(h4) {
    margin: 8px 0 4px;
    font-size: 11px;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--text-2);
  }
  .update-notes :global(ul) {
    margin: 4px 0;
    padding-left: 18px;
  }
  .update-notes :global(li) {
    margin: 2px 0;
    line-height: 1.5;
  }
  .update-notes :global(p) {
    margin: 4px 0;
    line-height: 1.5;
  }
  .update-notes :global(code) {
    font-family: var(--font-mono);
    font-size: 11px;
  }
  .backup-warn {
    font-size: 10px;
    letter-spacing: 0.08em;
    line-height: 1.6;
  }
  .backup-warn.danger {
    color: var(--signal-high);
    border: 1px solid var(--signal-high);
    padding: 8px 10px;
    background: rgba(239, 68, 68, 0.06);
  }
  .backup-input {
    border: 1px solid var(--border-strong);
    background: var(--bg);
    color: var(--text);
    font-family: inherit;
    font-size: 12px;
    padding: 7px 10px;
  }
  .backup-input:focus {
    outline: none;
    border-color: var(--klaxon);
  }
  .backup-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
  .backup-msg {
    margin-top: 8px;
    font-size: 10px;
    letter-spacing: 0.08em;
  }
  .backup-msg.ok {
    color: var(--ok);
  }
  .backup-msg.err {
    color: var(--signal-high);
  }

  .meta-grid {
    display: grid;
    grid-template-columns: 110px 1fr;
    align-items: center;
    gap: 10px 16px;
  }
  .path-row {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }
  .path {
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--text-2);
    background: var(--bg-surface);
    border: 1px solid var(--border);
    padding: 6px 10px;
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .open-btn {
    padding: 6px 10px;
    border: 1px solid var(--border-strong);
    color: var(--text-2);
    font-size: 9px;
    text-transform: uppercase;
    letter-spacing: 0.22em;
    transition: all 120ms var(--ease);
  }
  .open-btn:hover {
    color: var(--klaxon);
    border-color: var(--klaxon);
  }
  .open-btn:disabled { opacity: 0.4; cursor: not-allowed; }
  .meta-value {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--text-2);
  }

  /* Actions */
  .actions {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 14px 22px 18px;
    border-top: 1px solid var(--border);
  }
  .spacer { flex: 1; }
  .btn {
    padding: 9px 16px;
    font-family: var(--font-mono);
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.22em;
    border: 1px solid var(--border-strong);
    color: var(--text-2);
    cursor: pointer;
    transition: all 120ms var(--ease);
  }
  .btn:hover { color: var(--text); border-color: var(--border-bright); }
  .btn.ghost { background: transparent; }
  .btn.primary {
    background: var(--klaxon);
    color: var(--bg);
    border-color: var(--klaxon);
  }
  .btn.primary:hover {
    background: transparent;
    color: var(--klaxon);
    box-shadow: 0 0 18px var(--klaxon-glow);
  }
  .btn.primary:disabled,
  .btn.ghost:disabled {
    opacity: 0.4;
    cursor: not-allowed;
    box-shadow: none;
  }
  .saved-flash {
    color: var(--ok);
    font-size: 10px;
    letter-spacing: 0.22em;
    animation: fadeIn 200ms var(--ease);
  }

  /* Collapsible section header */
  button.section-head {
    display: flex;
    align-items: center;
    gap: 12px;
    width: 100%;
    padding: 6px 0;
    background: transparent;
    border: none;
    cursor: pointer;
    text-align: left;
  }
  button.section-head:hover .section-title { color: var(--text); }
  .chevron {
    display: inline-block;
    width: 12px;
    font-size: 10px;
    color: var(--text-muted);
    transition: transform 160ms var(--ease), color 100ms var(--ease);
    text-align: center;
  }
  .chevron.open {
    transform: rotate(90deg);
    color: var(--klaxon);
  }
  button.section-head:hover .chevron { color: var(--text); }

  /* Hotkeys */
  .hotkey-row {
    display: grid;
    grid-template-columns: 180px 1fr auto;
    align-items: center;
    gap: 12px;
  }
  .hotkey-label-text {
    font-size: 11px;
    color: var(--text-2);
    letter-spacing: 0.04em;
  }
  .hotkey-btn {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 9px 14px;
    background: var(--bg-surface);
    border: 1px solid var(--border-strong);
    color: var(--text);
    font-family: var(--font-mono);
    font-size: 11px;
    letter-spacing: 0.12em;
    text-align: left;
    transition: all 120ms var(--ease);
    min-height: 38px;
  }
  .hotkey-btn:hover {
    border-color: var(--border-bright);
  }
  .hotkey-btn.recording {
    border-color: var(--klaxon);
    color: var(--klaxon);
    background: rgba(255, 157, 0, 0.05);
    box-shadow: inset 0 0 18px var(--klaxon-glow);
  }
  .rec-dot {
    width: 8px;
    height: 8px;
    background: var(--klaxon);
    border-radius: 50%;
    box-shadow: 0 0 8px var(--klaxon-glow-strong);
    animation: pulse 1s var(--ease) infinite;
  }
  .hotkey-value {
    font-family: var(--font-mono);
    font-weight: 600;
    color: var(--text);
    letter-spacing: 0.12em;
  }
  .hotkey-clear {
    padding: 8px 12px;
    border: 1px solid var(--border-strong);
    color: var(--text-muted);
    font-size: 9px;
    text-transform: uppercase;
    letter-spacing: 0.22em;
    transition: all 120ms var(--ease);
  }
  .hotkey-clear:hover:not(:disabled) {
    color: var(--signal-high);
    border-color: var(--signal-high);
  }
  .hotkey-clear:disabled { opacity: 0.4; cursor: not-allowed; }

  /* Sort order */
  .sort-row {
    display: grid;
    grid-template-columns: 180px 1fr;
    align-items: center;
    gap: 12px;
  }
  .sort-label {
    font-size: 11px;
    letter-spacing: 0.04em;
    color: var(--text-2);
  }
  .sort-options {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0;
    border: 1px solid var(--border-strong);
    background: var(--bg-surface);
  }
  .sort-btn {
    padding: 10px 12px;
    background: transparent;
    border: none;
    color: var(--text-muted);
    font-family: var(--font-mono);
    font-size: 10px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.18em;
    cursor: pointer;
    transition: all 120ms var(--ease);
  }
  .sort-btn:hover { color: var(--text-2); }
  .sort-btn.active {
    background: var(--bg-active);
    color: var(--klaxon);
    box-shadow: inset 0 0 14px rgba(255, 157, 0, 0.08);
  }
  .sort-btn + .sort-btn { border-left: 1px solid var(--border); }

  /* ── Mobile / narrow viewports ───────────────────────────────────
   * On the Fold's cover display (~904px) the modal's nested grids
   * (sort-row, kv-grid, etc.) stay wider than the viewport because
   * their label columns are fixed and the right column has long
   * content (52-char iroh node id, sort-button copy). Stack labels
   * above values and let the long mono strings ellipsize so nothing
   * triggers horizontal scroll.
   */
  @media (max-width: 1024px) {
    .modal {
      width: 96vw;
      max-height: 92vh;
    }
    .body { overflow-x: hidden; }
    /* Stack each priority's signal+label, count/interval fields, and
     * tone picker vertically. The desktop two-column layout pinches
     * the right column on narrow screens until the interval input
     * spills past the modal edge. */
    .prio-row {
      grid-template-columns: 1fr;
      gap: 10px;
    }
    .prio-fields {
      grid-template-columns: 1fr 1fr;
      gap: 10px;
    }
    .prio-row > .tone-row { grid-column: 1 / -1; }
    .tone-row {
      grid-template-columns: 60px 1fr auto;
      gap: 8px;
    }
    .field input,
    .suffix-input { width: 100%; min-width: 0; box-sizing: border-box; }
    .sort-row {
      grid-template-columns: 1fr;
      gap: 8px;
    }
    .sort-btn {
      padding: 9px 6px;
      font-size: 9px;
      letter-spacing: 0.12em;
    }
    /* Hotkey row: label | combo | clear. The fixed grid template
     * pushes the clear button off the right edge. Wrap to two rows. */
    .hotkey-row {
      grid-template-columns: 1fr auto;
      gap: 6px 8px;
    }
    .hotkey-label-text { grid-column: 1 / -1; }
  }

  /* Tone picker (sits under count/interval inside each priority row) */
  .tone-row {
    grid-column: 1 / -1;
    display: grid;
    grid-template-columns: 80px 1fr auto;
    align-items: center;
    gap: 14px;
    margin-top: 8px;
  }
  .tone-select {
    appearance: none;
    background: var(--bg-surface);
    border: 1px solid var(--border);
    color: var(--text);
    font-family: var(--font-mono);
    font-size: 11px;
    padding: 7px 10px;
    cursor: pointer;
    transition: border-color 120ms var(--ease);
  }
  .tone-select:focus {
    outline: none;
    border-color: var(--klaxon);
  }
  .tone-preview {
    padding: 7px 12px;
    border: 1px solid var(--border-strong);
    background: transparent;
    color: var(--text-2);
    font-family: var(--font-mono);
    font-size: 9px;
    text-transform: uppercase;
    letter-spacing: 0.22em;
    cursor: pointer;
    transition: all 120ms var(--ease);
  }
  .tone-preview:hover {
    color: var(--klaxon);
    border-color: var(--klaxon);
    box-shadow: 0 0 12px var(--klaxon-glow);
  }
</style>
