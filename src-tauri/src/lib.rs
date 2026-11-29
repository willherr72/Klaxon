pub mod alarm_plan;
mod alerts;
mod audio;
pub mod backup;
#[cfg(desktop)]
mod capture;
mod commands;
mod domain;
#[cfg(desktop)]
pub mod agent;
mod mobile_bg;
pub mod db;
pub mod error;
/// Desktop file logging. Android routes `log::` to logcat instead.
#[cfg(not(target_os = "android"))]
mod logging;
pub mod models;
mod nl;
pub mod os_alarms;
#[cfg(windows)]
mod net_watch;
mod power;
mod profile;
mod recurrence;
mod scheduler;
pub mod search;
pub mod share;
pub mod sync;
#[cfg(desktop)]
mod tray;
mod updates;

use std::collections::HashMap;
#[cfg(desktop)]
use std::str::FromStr;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use parking_lot::Mutex;
#[cfg(desktop)]
use tauri::AppHandle;
use tauri::{Emitter, Manager};
#[cfg(desktop)]
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use crate::db::settings as cfg;
#[cfg(desktop)]
use crate::error::AppResult;

pub struct AppState {
    pub db: Arc<Mutex<rusqlite::Connection>>,
    pub scheduler_tx: tokio::sync::mpsc::UnboundedSender<scheduler::SchedulerMsg>,
    /// Desktop only — `rodio`/`cpal` panic on Android when initialized
    /// without a JNI context. Mobile alert sound goes through the
    /// notification plugin's native channel instead of our synth.
    #[cfg(desktop)]
    pub audio_tx: std::sync::mpsc::Sender<audio::AudioCmd>,
    pub active_alerts: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    #[cfg(desktop)]
    pub current_hotkey: Arc<Mutex<Option<Shortcut>>>,
    /// Separate slot from `current_hotkey` so the two global hotkeys can
    /// be re-registered independently.
    #[cfg(desktop)]
    pub capture_hotkey: Arc<Mutex<Option<Shortcut>>>,
    /// Pokes the sync loop. Send on every local mutation (push-on-write),
    /// at launch, and on Windows resume. Cheap, unbounded, coalesced by
    /// the receiver.
    pub sync_nudge: tokio::sync::mpsc::UnboundedSender<sync::trigger::Nudge>,
    pub discovery: Arc<Mutex<Option<sync::discovery::DiscoveryHandle>>>,
    pub pending_pairs: sync::PendingPairs,
    /// v0.3 iroh transport. `None` until setup completes or if sync is
    /// disabled. Holds a cloneable `Endpoint` plus the device's stable
    /// EndpointId string.
    pub iroh_node: Arc<Mutex<Option<sync::iroh_node::IrohNode>>>,
    /// The iroh `Router` dispatching `klaxon/sync/0` (RPC) and
    /// `klaxon/pair/0` (pair handshake) to their handlers. Held here so
    /// it doesn't drop — Router aborts its accept loop when the last
    /// handle is gone.
    pub iroh_router: Arc<Mutex<Option<sync::iroh_node::Router>>>,
}

#[cfg(desktop)]
const DEFAULT_GLOBAL_HOTKEY: &str = "Ctrl+Alt+KeyN";

#[cfg(desktop)]
const DEFAULT_CAPTURE_HOTKEY: &str = "Ctrl+Alt+KeyT";

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // iroh's per-packet `poll_send` and tracing-span events flood the
    // log at INFO — hundreds of lines per minute under steady state.
    // Knock them down to warn-or-higher while keeping our own crate
    // and other deps at the default info level.
    #[cfg(not(target_os = "android"))]
    env_logger::Builder::from_env(
        env_logger::Env::default().default_filter_or(
            // A `loglevel.txt` beside the log file overrides this, so
            // verbosity can be raised for an autostart launch that has no
            // console to set RUST_LOG on. RUST_LOG still wins over both.
            logging::filter_override().unwrap_or_else(|| {
                "info,iroh=warn,iroh_quinn=warn,iroh_relay=warn,iroh_dns=warn,\
                 iroh_base=warn,iroh_metrics=warn,n0_future=warn,n0_watcher=warn,\
                 tracing::span=error,\
                 iroh::net_report=error,iroh::net_report::reportgen=error"
                    .to_string()
            }),
        ),
    )
    // Tee to <app data>/logs/klaxon.log. A GUI app launched from Explorer
    // or autostart has no console, so stderr alone meant 42 hours of the
    // v0.8.x sync outage went unrecorded on the desktop while the phone's
    // half was readable from logcat in ninety seconds. `RUST_LOG` and the
    // filter above are untouched — this only adds a second destination.
    .target(env_logger::Target::Pipe(logging::tee_target()))
    .init();
    // Android: env_logger writes to stderr, which the OS discards.
    // android_logger routes log:: to logcat (tag "KlaxonRust"); the same
    // guarded init also runs at every cold JNI entry, so background
    // workers and the share activity are observable too.
    #[cfg(target_os = "android")]
    crate::mobile_bg::ensure_android_logging();

    // iroh's QUIC stack uses rustls under the hood and rustls 0.23
    // requires an explicit crypto provider before any TLS context spins
    // up. `let _ = ...` because the second call returns Err — fine.
    let _ = rustls::crypto::ring::default_provider().install_default();

    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_notification::init());

    // Desktop-only plugins. Autostart/single-instance/global-shortcut all
    // assume a windowed desktop OS; on Android they wouldn't even compile.
    #[cfg(desktop)]
    {
        builder = builder
            .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.unminimize();
                    let _ = w.set_focus();
                }
            }))
            .plugin(tauri_plugin_global_shortcut::Builder::new().build())
            .plugin(tauri_plugin_autostart::init(
                tauri_plugin_autostart::MacosLauncher::LaunchAgent,
                None,
            ));
    }

    builder
        .on_window_event(|window, event| {
            // Desktop close-to-tray. On mobile the close path is owned
            // by the platform (back button / system-shelf swipe).
            #[cfg(desktop)]
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
            // The capture box dismisses when it loses focus, the way
            // Spotlight-style launchers do. This lives in Rust on purpose:
            // it is the escape hatch that still works when the webview
            // can't close itself. The window is frameless and hidden from
            // the taskbar, so without a hatch outside the webview a failed
            // close leaves an always-on-top window only Task Manager can
            // kill — which is exactly what a missing capability caused
            // once already.
            #[cfg(desktop)]
            if let tauri::WindowEvent::Focused(false) = event {
                if window.label() == capture::LABEL {
                    let _ = window.close();
                }
            }
            #[cfg(not(desktop))]
            {
                let _ = (window, event);
            }
        })
        .setup(|app| {
            let app_dir = app
                .path()
                .app_data_dir()
                .expect("failed to resolve app data dir");
            std::fs::create_dir_all(&app_dir)?;

            // A staged restore (from Settings → Restore backup…) swaps in
            // here. A failed install can leave the database and identity
            // from different devices until the next successful retry.
            backup::restore::apply_staged_if_any(&app_dir).map_err(|e| {
                let message = format!(
                    "Startup stopped for backup recovery in {}: {e}",
                    app_dir.display()
                );
                log::error!("{message}");
                std::io::Error::other(message)
            })?;

            let db_path = app_dir.join("klaxon.db");
            log::info!("opening db at {}", db_path.display());

            let conn = profile::open_database(&db_path)?;
            let db = Arc::new(Mutex::new(conn));

            // Daily local snapshot — zero-discipline insurance against
            // corruption and accidental deletes. Never blocks startup.
            {
                let conn = db.lock();
                if let Err(e) = backup::snapshot::snapshot_if_due(
                    &conn,
                    &app_dir.join("backups"),
                    crate::models::now_ms(),
                ) {
                    log::warn!("snapshot failed: {e}");
                }
            }

            let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
            #[cfg(desktop)]
            let audio_tx = audio::spawn_engine();
            #[cfg(desktop)]
            let current_hotkey: Arc<Mutex<Option<Shortcut>>> = Arc::new(Mutex::new(None));
            #[cfg(desktop)]
            let capture_hotkey: Arc<Mutex<Option<Shortcut>>> = Arc::new(Mutex::new(None));

            let scheduler_db = db.clone();
            let scheduler_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                scheduler::run(scheduler_db, scheduler_handle, rx).await;
            });

            // Sync server + task: started unconditionally; sync task no-ops while
            // sync_enabled is false. Server respects the same flag at startup.
            //
            // The nudge channel makes the loop event-driven: local writes,
            // launch, and Windows resume poke it instead of waiting for the
            // 20s tick. The task also gets a sender clone so it can schedule
            // its own bounded retries.
            let (nudge_tx, nudge_rx) =
                tokio::sync::mpsc::unbounded_channel::<sync::trigger::Nudge>();
            let sync_db = db.clone();
            let sync_app = app.handle().clone();
            let sync_retry_tx = nudge_tx.clone();
            tauri::async_runtime::spawn(async move {
                sync::task::run(sync_db, sync_app, nudge_rx, sync_retry_tx).await;
            });

            // Windows suspend/resume → nudges. Losing these events just
            // degrades to tick-driven catch-up, so failure is non-fatal.
            #[cfg(windows)]
            power::spawn_power_watcher(nudge_tx.clone());
            // v0.7.2 (issue #3): interface changes → NetworkChange nudges,
            // so a network migration no longer strands the endpoint.
            #[cfg(windows)]
            net_watch::spawn_net_watcher(nudge_tx.clone());

            let discovery_handle: Arc<Mutex<Option<sync::discovery::DiscoveryHandle>>> =
                Arc::new(Mutex::new(None));
            let pending_pairs: sync::PendingPairs =
                Arc::new(Mutex::new(HashMap::new()));
            let iroh_node_state: Arc<Mutex<Option<sync::iroh_node::IrohNode>>> =
                Arc::new(Mutex::new(None));
            let iroh_router_state: Arc<Mutex<Option<sync::iroh_node::Router>>> =
                Arc::new(Mutex::new(None));
            if sync::read_enabled(&db) {
                let identity = sync::read_identity(&db);

                // v0.7.3: the whole sync bring-up happens OFF the main
                // thread. `bind()` initializes iroh's Windows network
                // monitor, which makes WMI/COM calls on the calling
                // thread — and Tauri's main thread is COM-STA. Blocked
                // in `block_on` it pumps no messages, so a slow WMI
                // query deadlocked the entire app at launch (field
                // incident 2026-08-04: AppHang at CoSetProxyBlanket,
                // window never appeared — network-dependent, so it shipped
                // through several releases before biting). The state arcs
                // were always `Option` "until setup completes"; now they
                // genuinely fill in late, and every consumer already
                // handles None as "endpoint not ready".
                let db_for_iroh = db.clone();
                let app_handle = app.handle().clone();
                let iroh_app_dir = app_dir.clone();
                let node_state = iroh_node_state.clone();
                let router_state = iroh_router_state.clone();
                let discovery_state = discovery_handle.clone();
                let pairs = pending_pairs.clone();
                let launch_tx = nudge_tx.clone();
                tauri::async_runtime::spawn(async move {
                    // A cold worker may already own this identity. Wait for
                    // its endpoint to close before starting the resident one.
                    let _pass = sync::coordinator::acquire_pass().await;
                    // Same path the endpoint watchdog uses to rebuild after
                    // the transport dies — see sync::iroh_node::BringUp.
                    let cfg = sync::iroh_node::BringUp {
                        db: db_for_iroh,
                        app: app_handle,
                        app_dir: iroh_app_dir,
                        identity,
                        pending_pairs: pairs,
                        node_state,
                        router_state,
                        discovery_state,
                    };
                    match tokio::time::timeout(
                        std::time::Duration::from_secs(30),
                        sync::iroh_node::bring_up(&cfg),
                    ).await {
                        Ok(Ok(_)) => {}
                        Ok(Err(e)) => {
                            log::error!("iroh endpoint failed to start: {e}");
                            return;
                        }
                        Err(_) => {
                            log::error!("iroh startup exceeded 30s; watchdog will retry");
                            return;
                        }
                    }

                    // Eager launch pass — boot → synced in seconds.
                    let _ = launch_tx.send(sync::trigger::Nudge::Launch);
                });
            }

            // Desktop-only: global hotkey + system tray. On mobile the OS
            // owns the equivalents (lockscreen widgets, quick settings
            // tiles) and we don't try to recreate them inside the app.
            #[cfg(desktop)]
            {
                let stored = {
                    let conn = db.lock();
                    cfg::get(&conn, "global_hotkey_new")
                        .ok()
                        .flatten()
                        .unwrap_or_else(|| DEFAULT_GLOBAL_HOTKEY.to_string())
                };
                if let Err(e) = install_global_hotkey(
                    &app.handle().clone(),
                    &current_hotkey,
                    &stored,
                    HotkeyAction::NewReminder,
                ) {
                    log::warn!("could not register global hotkey {stored:?}: {e}");
                }

                let stored_capture = {
                    let conn = db.lock();
                    cfg::get(&conn, "global_hotkey_capture")
                        .ok()
                        .flatten()
                        .unwrap_or_else(|| DEFAULT_CAPTURE_HOTKEY.to_string())
                };
                if let Err(e) = install_global_hotkey(
                    &app.handle().clone(),
                    &capture_hotkey,
                    &stored_capture,
                    HotkeyAction::CaptureThought,
                ) {
                    log::warn!("could not register capture hotkey {stored_capture:?}: {e}");
                }
            }

            app.manage(AppState {
                db,
                scheduler_tx: tx,
                #[cfg(desktop)]
                audio_tx,
                active_alerts: Arc::new(Mutex::new(HashMap::new())),
                #[cfg(desktop)]
                current_hotkey,
                #[cfg(desktop)]
                capture_hotkey,
                sync_nudge: nudge_tx.clone(),
                discovery: discovery_handle,
                pending_pairs,
                iroh_node: iroh_node_state,
                iroh_router: iroh_router_state,
            });

            #[cfg(desktop)]
            if let Err(error) = agent::start(app.handle()) {
                log::error!("Agent access unavailable: {error}");
            }

            // Mobile: stash the app handle so the WorkManager background-sync
            // worker can reach AppState via JNI. No-op / absent on desktop.
            #[cfg(mobile)]
            mobile_bg::register(app.handle().clone());

            #[cfg(desktop)]
            tray::setup(app)?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            #[cfg(desktop)]
            agent::agent_clients,
            #[cfg(desktop)]
            agent::agent_add_client,
            #[cfg(desktop)]
            agent::agent_client_config,
            #[cfg(desktop)]
            agent::agent_revoke_client,
            #[cfg(desktop)]
            agent::agent_activity,
            commands::list_steps,
            commands::add_step,
            commands::update_step,
            commands::move_step,
            commands::delete_step,
            commands::list_reminders,
            commands::get_reminder,
            commands::create_reminder,
            commands::update_reminder,
            commands::delete_reminder,
            commands::snooze_reminder,
            commands::dismiss_reminder,
            commands::complete_reminder,
            commands::next_reminder,
            commands::get_setting,
            commands::set_setting,
            commands::list_settings,
            commands::data_dir,
            #[cfg(desktop)]
            commands::set_global_hotkey,
            #[cfg(desktop)]
            commands::set_capture_hotkey,
            #[cfg(desktop)]
            commands::preview_tone,
            commands::nl_parse,
            commands::list_peers,
            commands::add_peer,
            commands::remove_peer,
            commands::ping_peer,
            commands::device_identity,
            commands::generate_secret,
            commands::set_sync_enabled,
            commands::sync_now,
            commands::list_discovered_peers,
            commands::start_pair_with,
            updates::check_for_update,
            updates::download_and_install_update,
            commands::approve_pair_request,
            commands::decline_pair_request,
            commands::list_lanes,
            commands::create_lane,
            commands::rename_lane,
            commands::delete_lane,
            commands::reorder_lanes,
            commands::place_task,
            commands::sort_lane_by_stars,
            commands::list_thoughts,
            commands::search_thoughts,
            commands::create_thought,
            commands::update_thought,
            commands::delete_thought,
            commands::thought_tag_counts,
            commands::set_day_note,
            commands::get_day_note,
            commands::day_summaries,
            commands::thoughts_between,
            backup::commands::export_backup,
            backup::commands::stage_restore,
            backup::commands::restore_inbox_status,
            backup::commands::stage_restore_inbox,
            backup::commands::snapshot_status,
            #[cfg(mobile)]
            commands::reconcile_notifications,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

/// What a registered global hotkey does when pressed.
#[cfg(desktop)]
#[derive(Debug, Clone, Copy)]
pub enum HotkeyAction {
    /// Raise the main window and open the new-reminder editor.
    NewReminder,
    /// Open the standalone thought-capture box, leaving the main window
    /// alone — the whole point is not to interrupt what's on screen.
    CaptureThought,
}

/// Replace the shortcut registered in `current` with one parsed from
/// `combo`, bound to `action`. Each caller owns its own slot, so the two
/// hotkeys can be re-registered independently.
#[cfg(desktop)]
pub fn install_global_hotkey(
    app: &AppHandle,
    current: &Mutex<Option<Shortcut>>,
    combo: &str,
    action: HotkeyAction,
) -> AppResult<()> {
    let mut guard = current.lock();
    if let Some(old) = guard.take() {
        let _ = app.global_shortcut().unregister(old);
    }

    let combo = combo.trim();
    if combo.is_empty() {
        log::info!("global hotkey cleared");
        return Ok(());
    }

    let shortcut = Shortcut::from_str(combo)
        .map_err(|e| crate::error::AppError::Invalid(format!("hotkey {combo:?}: {e}")))?;

    app.global_shortcut()
        .on_shortcut(shortcut, move |app, _sc, event| {
            if event.state() != ShortcutState::Pressed {
                return;
            }
            match action {
                HotkeyAction::NewReminder => {
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.show();
                        let _ = w.unminimize();
                        let _ = w.set_focus();
                    }
                    let _ = app.emit(tray::EVT_OPEN_NEW, ());
                }
                HotkeyAction::CaptureThought => crate::capture::spawn(app),
            }
        })
        .map_err(|e| crate::error::AppError::Invalid(format!("register {combo:?}: {e}")))?;

    log::info!("global hotkey installed: {combo}");
    *guard = Some(shortcut);
    Ok(())
}
