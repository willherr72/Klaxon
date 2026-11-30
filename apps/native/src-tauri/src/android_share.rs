use crate::android_local_provider::{self, LocalProviderPlugin};
#[path = "android_pending_capture.rs"]
mod capture;
#[path = "android_note.rs"]
mod note;
use serde_json::json;
use tauri::{plugin::PluginHandle, Builder, Manager, State, WebviewWindow, Wry};

const FIXTURE_OWNER: Option<&str> = option_env!("KLAXON_ANDROID_FIXTURE_OWNER");

#[no_mangle]
pub extern "system" fn Java_dev_klaxon_v2_androiddevelopment_DevelopmentProviderPlugin_standaloneBuild(
    _env: jni::JNIEnv<'_>,
    _plugin: jni::objects::JObject<'_>,
) -> jni::sys::jboolean {
    FIXTURE_OWNER.is_none().into()
}

struct AndroidShare {
    plugin: PluginHandle<Wry>,
    // Serialize reminder control with account transitions across the two Android plugins.
    session: tauri::async_runtime::Mutex<()>,
}

#[tauri::command]
async fn android_save_workspace_document(
    window: WebviewWindow,
    share: State<'_, AndroidShare>,
    filename: String,
    contents: String,
) -> Result<bool, &'static str> {
    if !crate::is_fixture_window(&window) {
        return Err("unavailable");
    }
    crate::android_document::save(&share.plugin, &filename, &contents).await
}

#[tauri::command]
async fn android_open_obsidian_note(
    window: WebviewWindow,
    share: State<'_, AndroidShare>,
    vault: String,
    note_path: String,
) -> Result<(), &'static str> {
    if !crate::is_fixture_window(&window) {
        return Err("unavailable");
    }
    note::open(&share.plugin, &vault, &note_path).await
}

async fn end_reminders(window: &WebviewWindow, share: &AndroidShare) -> Result<(), &'static str> {
    if !crate::is_fixture_window(window) {
        return Err("unavailable");
    }
    if cfg!(feature = "android-pinned-provider") {
        return Ok(());
    }
    let _: Vec<String> = share
        .plugin
        .run_mobile_plugin_async("endReminderSession", ())
        .await
        .map_err(|_| "unavailable")?;
    Ok(())
}

#[tauri::command]
async fn local_resume(
    window: WebviewWindow,
    share: State<'_, AndroidShare>,
    provider: State<'_, LocalProviderPlugin>,
) -> Result<&'static str, &'static str> {
    let _guard = share.session.lock().await;
    end_reminders(&window, &share).await?;
    android_local_provider::local_resume(window, provider).await
}

#[tauri::command]
async fn local_sign_in(
    window: WebviewWindow,
    share: State<'_, AndroidShare>,
    provider: State<'_, LocalProviderPlugin>,
) -> Result<&'static str, &'static str> {
    if FIXTURE_OWNER.is_none() {
        return Err("unavailable");
    }
    let _guard = share.session.lock().await;
    end_reminders(&window, &share).await?;
    android_local_provider::local_sign_in(window, provider).await
}

#[tauri::command]
async fn android_sign_in(
    window: WebviewWindow,
    share: State<'_, AndroidShare>,
    provider: State<'_, LocalProviderPlugin>,
    username: String,
    password: String,
) -> Result<&'static str, &'static str> {
    if FIXTURE_OWNER.is_some()
        || username.trim().is_empty()
        || password.trim().is_empty()
        || username.len().saturating_add(password.len()) > 4096
    {
        return Err("unavailable");
    }
    let _guard = share.session.lock().await;
    end_reminders(&window, &share).await?;
    let args = json!({"username": username, "password": password});
    match android_local_provider::call(window, provider, "signInEntered", args)
        .await?
        .as_slice()
    {
        [status] if status == "fixture-ready" => Ok("fixture-ready"),
        _ => Err("unavailable"),
    }
}

async fn confirmed_owner(
    window: WebviewWindow,
    provider: State<'_, LocalProviderPlugin>,
) -> Result<String, &'static str> {
    match android_local_provider::call(window, provider, "sessionOwner", ())
        .await?
        .as_mut_slice()
    {
        [status, owner] if status == "owner" && !owner.is_empty() => Ok(std::mem::take(owner)),
        [status] if status == "signed-out" => Err("signed-out"),
        _ => Err("unavailable"),
    }
}

#[tauri::command]
async fn android_session_owner(
    window: WebviewWindow,
    provider: State<'_, LocalProviderPlugin>,
) -> Result<String, &'static str> {
    if FIXTURE_OWNER.is_some() {
        return Err("unavailable");
    }
    confirmed_owner(window, provider).await
}

#[tauri::command]
async fn local_revoke(
    window: WebviewWindow,
    share: State<'_, AndroidShare>,
    provider: State<'_, LocalProviderPlugin>,
) -> Result<&'static str, &'static str> {
    let _guard = share.session.lock().await;
    end_reminders(&window, &share).await?;
    android_local_provider::local_revoke(window, provider).await
}

#[tauri::command]
async fn android_reminder_session(
    window: WebviewWindow,
    share: State<'_, AndroidShare>,
    provider: State<'_, LocalProviderPlugin>,
    action: String,
    lease: Option<String>,
    workspace: Option<String>,
    challenge: Option<String>,
    observation: Option<String>,
    sequence: Option<u64>,
) -> Result<Vec<String>, &'static str> {
    // Pinned installations have no native alarm pairing. Refuse before acquiring session data.
    if cfg!(feature = "android-pinned-provider") || !crate::is_fixture_window(&window) {
        return Err("unavailable");
    }
    let _guard = share.session.lock().await;
    let (owner, token) = match action.as_str() {
        "enable" | "confirm" => {
            let mut reply =
                android_local_provider::call(window, provider, "reminderAccess", ()).await?;
            match reply.as_mut_slice() {
                [status, owner, access] if status == "access" && !owner.is_empty() => {
                    (std::mem::take(owner), Some(std::mem::take(access)))
                }
                [status] if status == "signed-out" => return Err("signed-out"),
                _ => return Err("unavailable"),
            }
        }
        "inspect" | "changed" | "heartbeat" | "close" => {
            (confirmed_owner(window, provider).await?, None)
        }
        _ => return Err("unavailable"),
    };
    if FIXTURE_OWNER.is_some_and(|selected| selected != owner) {
        return Err("unavailable");
    }
    share
        .plugin
        .run_mobile_plugin_async(
            "reminders",
            serde_json::json!({
                "action": action, "lease": lease, "workspace": workspace,
                "user": owner, "token": token,
                "challenge": challenge, "observation": observation, "sequence": sequence.unwrap_or(0)
            }),
        )
        .await
        .map_err(|_| "unavailable")
}

#[tauri::command]
async fn take_android_share(
    window: WebviewWindow,
    share: State<'_, AndroidShare>,
    accept: bool,
    scope: Option<String>,
) -> Result<Option<String>, &'static str> {
    take_delivery(window, share, accept, scope, "take").await
}

#[tauri::command]
async fn take_android_task_link(
    window: WebviewWindow,
    share: State<'_, AndroidShare>,
    accept: bool,
) -> Result<Option<String>, &'static str> {
    take_delivery(window, share, accept, None, "takeTaskLink").await
}

async fn take_delivery(
    window: WebviewWindow,
    share: State<'_, AndroidShare>,
    accept: bool,
    scope: Option<String>,
    command: &str,
) -> Result<Option<String>, &'static str> {
    if !crate::is_fixture_window(&window) {
        return Err("unavailable");
    }
    let mut result: Vec<String> = share
        .plugin
        .run_mobile_plugin_async(command, serde_json::json!({ "accept": accept, "scope": scope }))
        .await
        .map_err(|_| "unavailable")?;
    match result.len() {
        0 => Ok(None),
        1 => Ok(result.pop()),
        _ => Err("unavailable"),
    }
}

pub(super) fn install(builder: Builder<Wry>) -> Builder<Wry> {
    builder
        .plugin(
            tauri::plugin::Builder::<Wry>::new("android-share-development")
                .invoke_handler(|invoke| {
                    invoke.resolver.reject("unavailable");
                    true
                })
                .setup(|app, api| {
                    app.manage(AndroidShare {
                        plugin: api.register_android_plugin(
                            "dev.klaxon.v2.androiddevelopment",
                            "SharePlugin",
                        )?,
                        session: Default::default(),
                    });
                    Ok(())
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            local_sign_in,
            android_sign_in,
            android_session_owner,
            local_resume,
            crate::android_local_provider::local_access,
            local_revoke,
            crate::android_provider_preflight,
            take_android_share,
            take_android_task_link,
            android_open_obsidian_note,
            android_save_workspace_document,
            android_reminder_session,
            capture::android_pending_capture_read,
            capture::android_pending_capture_save,
            capture::android_pending_capture_clear,
        ])
}
