//! Reminder alerts on Android, as far as Rust is concerned: one command that carries the planner's request to the
//! Kotlin plugin and its JSON answer back. The plugin and its receiver do the work (android-owner-session/alerts),
//! since Android must be able to ring from a saved plan while this library is not loaded at all.

use crate::android_owner_contract::UNAVAILABLE;
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{plugin::PluginHandle, State, WebviewWindow, Wry};

pub(super) struct OwnerAlerts(pub(super) PluginHandle<Wry>);

/// A plan holds at most a few hundred reminders. Anything larger is not a plan.
const MAX_PAYLOAD_BYTES: usize = 2 * 1024 * 1024;

#[derive(Deserialize)]
struct Reply {
    reply: String,
}

fn known(action: &str) -> bool {
    matches!(action, "sync" | "take" | "settle" | "state" | "set" | "test" | "fix")
}

/// The planner hands over what should ring, takes the answers given on notifications, and reads or changes what
/// this phone does with alerts. Only the planner's own window may ask. Errors say nothing of the request.
#[tauri::command]
pub(super) async fn android_alerts(
    window: WebviewWindow,
    plugin: State<'_, OwnerAlerts>,
    action: String,
    payload: Option<String>,
) -> Result<Value, &'static str> {
    if !super::trusted_window(&window)
        || !known(&action)
        || payload.as_ref().is_some_and(|text| text.len() > MAX_PAYLOAD_BYTES)
    {
        return Err(UNAVAILABLE);
    }
    let reply: Reply = plugin
        .0
        .run_mobile_plugin_async("alerts", json!({ "action": action, "payload": payload }))
        .await
        .map_err(|_| UNAVAILABLE)?;
    serde_json::from_str(&reply.reply).map_err(|_| UNAVAILABLE)
}
