use crate::{
    android_owner_contract::{renderer_reply, Credentials, UNAVAILABLE},
    packaged_window::{is_trusted_origin, open_owner_window},
};
use tauri::{plugin::PluginHandle, Builder, Manager, State, WebviewWindow, Wry};

#[path = "android_alerts.rs"]
mod alerts;
#[path = "android_pending_capture.rs"]
mod capture;
#[path = "android_note.rs"]
mod note;
mod transport;

const IDENTIFIER: &str = "dev.klaxon.v2.ownercandidate";
const ORIGIN: &str = env!("KLAXON_PLANNER_ORIGIN");

struct OwnerPlugin(PluginHandle<Wry>);
struct OwnerIntents(PluginHandle<Wry>);
struct OwnerNote(PluginHandle<Wry>);

pub(super) fn trusted_window(window: &WebviewWindow) -> bool {
    window.config().identifier == IDENTIFIER
        && window
            .url()
            .is_ok_and(|url| is_trusted_origin(window.label(), &url))
}

async fn mobile_call(
    window: WebviewWindow,
    plugin: State<'_, OwnerPlugin>,
    command: &'static str,
    args: impl serde::Serialize,
) -> Result<Vec<String>, &'static str> {
    if !trusted_window(&window) {
        return Err(UNAVAILABLE);
    }
    plugin
        .0
        .run_mobile_plugin_async(command, args)
        .await
        .map_err(|_| UNAVAILABLE)
}

async fn call(
    window: WebviewWindow,
    plugin: State<'_, OwnerPlugin>,
    command: &'static str,
    args: impl serde::Serialize,
) -> Result<String, &'static str> {
    renderer_reply(command, mobile_call(window, plugin, command, args).await?)
}

#[tauri::command]
async fn android_sign_in(
    window: WebviewWindow,
    plugin: State<'_, OwnerPlugin>,
    username: String,
    password: String,
) -> Result<String, &'static str> {
    // The Android session clears its previous binding before validating an attempted account switch.
    call(
        window,
        plugin,
        "signInEntered",
        Credentials { username, password },
    )
    .await
}

#[tauri::command]
async fn android_session_owner(
    window: WebviewWindow,
    plugin: State<'_, OwnerPlugin>,
) -> Result<String, &'static str> {
    call(window, plugin, "sessionOwner", ()).await
}

#[tauri::command]
async fn local_resume(
    window: WebviewWindow,
    plugin: State<'_, OwnerPlugin>,
) -> Result<String, &'static str> {
    call(window, plugin, "resume", ()).await
}

#[tauri::command]
async fn local_access(
    window: WebviewWindow,
    plugin: State<'_, OwnerPlugin>,
    force_refresh: bool,
) -> Result<String, &'static str> {
    let command = if force_refresh {
        "refreshAccess"
    } else {
        "access"
    };
    call(window, plugin, command, ()).await
}

#[tauri::command]
async fn local_revoke(
    window: WebviewWindow,
    plugin: State<'_, OwnerPlugin>,
) -> Result<String, &'static str> {
    call(window, plugin, "revoke", ()).await
}

#[tauri::command]
async fn android_save_workspace_document(
    window: WebviewWindow,
    intents: State<'_, OwnerIntents>,
    filename: String,
    contents: String,
) -> Result<bool, &'static str> {
    if !trusted_window(&window) {
        return Err(UNAVAILABLE);
    }
    crate::android_document::save(&intents.0, &filename, &contents).await
}

// Only the native downloader can request installation. Kotlin reconstructs the
// path from its own cache directory and verifies the archive with Android.
pub(super) async fn install_update(
    window: &WebviewWindow,
    path: &std::path::Path,
) -> Result<(), &'static str> {
    if !trusted_window(window) {
        return Err("install");
    }
    let cache = window.path().app_cache_dir().map_err(|_| "install")?;
    let filename = path.file_name().and_then(|s| s.to_str()).ok_or("install")?;
    if path != cache.join("planner-updates").join(filename) {
        return Err("install");
    }
    let reply: Vec<String> = window
        .try_state::<OwnerIntents>()
        .ok_or("install")?
        .0
        .run_mobile_plugin_async("installUpdate", serde_json::json!({ "filename": filename }))
        .await
        .map_err(|_| "install")?;
    match reply.as_slice() {
        [] => Ok(()),
        [reason] if reason == "permission" => Err("permission"),
        _ => Err("install"),
    }
}

#[tauri::command]
async fn android_open_obsidian_note(
    window: WebviewWindow,
    plugin: State<'_, OwnerNote>,
    vault: String,
    note_path: String,
) -> Result<(), &'static str> {
    if !trusted_window(&window) {
        return Err(UNAVAILABLE);
    }
    note::open(&plugin.0, &vault, &note_path).await
}

/// An outside https:// link from the planner, opened in the system browser.
#[tauri::command]
async fn open_external(
    window: WebviewWindow,
    plugin: State<'_, OwnerNote>,
    url: String,
) -> Result<(), &'static str> {
    if !trusted_window(&window) {
        return Err(UNAVAILABLE);
    }
    let address = crate::external_link::external_https_url(&url)?;
    let reply: Vec<String> = plugin
        .0
        .run_mobile_plugin_async("openExternal", serde_json::json!({ "address": address }))
        .await
        .map_err(|_| UNAVAILABLE)?;
    if !reply.is_empty() {
        return Err(UNAVAILABLE);
    }
    Ok(())
}

async fn take_intent(
    window: WebviewWindow,
    intents: State<'_, OwnerIntents>,
    accept: bool,
    scope: Option<String>,
    command: &'static str,
) -> Result<Option<String>, &'static str> {
    if !trusted_window(&window) {
        return Err(UNAVAILABLE);
    }
    let reply: Vec<String> = intents
        .0
        .run_mobile_plugin_async(
            command,
            serde_json::json!({ "accept": accept, "scope": scope }),
        )
        .await
        .map_err(|_| UNAVAILABLE)?;
    match reply.len() {
        0 => Ok(None),
        1 if accept => Ok(reply.into_iter().next()),
        _ => Err(UNAVAILABLE),
    }
}

#[tauri::command]
async fn take_android_share(
    window: WebviewWindow,
    intents: State<'_, OwnerIntents>,
    accept: bool,
    scope: Option<String>,
) -> Result<Option<String>, &'static str> {
    if accept
        && scope
            .as_deref()
            .is_none_or(|s| s.trim().is_empty() || s.len() > 4096)
    {
        take_intent(window, intents, false, None, "take").await?;
        return Err(UNAVAILABLE);
    }
    take_intent(window, intents, accept, scope, "take").await
}

#[tauri::command]
async fn take_android_task_link(
    window: WebviewWindow,
    intents: State<'_, OwnerIntents>,
    accept: bool,
) -> Result<Option<String>, &'static str> {
    take_intent(window, intents, accept, None, "takeTaskLink").await
}

pub(super) fn install(builder: Builder<Wry>) -> Builder<Wry> {
    let plugin = tauri::plugin::Builder::<Wry>::new("android-owner-session")
        // Rust-mediated commands use PluginHandle directly. Reject any renderer
        // plugin invocation here before Tauri's mobile fallback dispatch.
        .invoke_handler(|invoke| {
            invoke.resolver.reject(UNAVAILABLE);
            true
        })
        .setup(|app, api| {
            app.manage(OwnerPlugin(api.register_android_plugin(
                "dev.klaxon.v2.ownersession",
                "OwnerSessionPlugin",
            )?));
            Ok(())
        })
        .build();
    let intents = tauri::plugin::Builder::<Wry>::new("android-owner-intents")
        .invoke_handler(|invoke| {
            invoke.resolver.reject(UNAVAILABLE);
            true
        })
        .setup(|app, api| {
            app.manage(OwnerIntents(api.register_android_plugin(
                "dev.klaxon.v2.ownercandidate",
                "OwnerIntentsPlugin",
            )?));
            Ok(())
        })
        .build();
    let notes = tauri::plugin::Builder::<Wry>::new("android-owner-note")
        .invoke_handler(|invoke| {
            invoke.resolver.reject(UNAVAILABLE);
            true
        })
        .setup(|app, api| {
            app.manage(OwnerNote(api.register_android_plugin(
                "dev.klaxon.v2.ownercandidate",
                "OwnerNotePlugin",
            )?));
            Ok(())
        })
        .build();
    let alerts = tauri::plugin::Builder::<Wry>::new("android-owner-alerts")
        .invoke_handler(|invoke| {
            invoke.resolver.reject(UNAVAILABLE);
            true
        })
        .setup(|app, api| {
            app.manage(alerts::OwnerAlerts(api.register_android_plugin(
                "dev.klaxon.v2.alerts",
                "OwnerAlertsPlugin",
            )?));
            Ok(())
        })
        .build();
    builder
        .manage(crate::planner_update::Updates::default())
        .manage(crate::legacy_backup::StagedBackups::default())
        .plugin(notes)
        .plugin(plugin)
        .plugin(intents)
        .plugin(alerts)
        .invoke_handler(tauri::generate_handler![
            capture::android_pending_capture_read,
            capture::android_pending_capture_save,
            capture::android_pending_capture_clear,
            android_open_obsidian_note,
            open_external,
            android_save_workspace_document,
            alerts::android_alerts,
            android_sign_in,
            android_session_owner,
            local_resume,
            local_access,
            local_revoke,
            take_android_share,
            take_android_task_link,
            crate::planner_update::planner_check_update,
            crate::planner_update::planner_download_update,
            crate::planner_update::planner_install_update,
            crate::legacy_backup::legacy_backup_begin,
            crate::legacy_backup::legacy_backup_chunk,
            crate::legacy_backup::legacy_backup_convert
        ])
        .setup(|app| open_owner_window(app, IDENTIFIER, "android", ORIGIN))
}
