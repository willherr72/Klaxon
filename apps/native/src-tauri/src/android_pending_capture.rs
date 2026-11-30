use serde_json::{json, Value};
use tauri::{State, WebviewWindow};

#[cfg(feature = "android-owner-session")]
use super::{mobile_call as call, OwnerPlugin as Provider};
#[cfg(not(feature = "android-owner-session"))]
use crate::android_local_provider::{call, LocalProviderPlugin as Provider};

async fn pending_capture(
    window: WebviewWindow,
    provider: State<'_, Provider>,
    action: &'static str,
    scope: Value,
    entry: Option<Value>,
    operation_id: Option<&str>,
) -> Result<Option<Value>, &'static str> {
    let args = json!({
        "action": action,
        "scope": scope.to_string(),
        "entry": entry.map(|v| v.to_string()),
        "operationId": operation_id,
    });
    let result = call(window, provider, "pendingCapture", args).await?;
    match result.as_slice() {
        [reply] if reply == "null" => Ok(None),
        [status] if status == "signed-out" => Err("signed-out"),
        [status] if status == "retry-required" => Err("retry-required"),
        [status] if status == "pending-capture-exists" => Err("pending-capture-exists"),
        [reply] if action == "read" => serde_json::from_str::<Value>(reply)
            .ok()
            .filter(Value::is_object)
            .map(Some)
            .ok_or("unavailable"),
        _ => Err("unavailable"),
    }
}

#[tauri::command]
pub(super) async fn android_pending_capture_read(
    window: WebviewWindow,
    provider: State<'_, Provider>,
    scope: Value,
) -> Result<Option<Value>, &'static str> {
    pending_capture(window, provider, "read", scope, None, None).await
}

#[tauri::command]
pub(super) async fn android_pending_capture_save(
    window: WebviewWindow,
    provider: State<'_, Provider>,
    scope: Value,
    entry: Value,
) -> Result<(), &'static str> {
    pending_capture(window, provider, "save", scope, Some(entry), None)
        .await
        .map(|_| ())
}

#[tauri::command]
pub(super) async fn android_pending_capture_clear(
    window: WebviewWindow,
    provider: State<'_, Provider>,
    scope: Value,
    operation_id: Value,
) -> Result<(), &'static str> {
    let id = operation_id.as_str().ok_or("unavailable")?;
    pending_capture(window, provider, "clear", scope, None, Some(id))
        .await
        .map(|_| ())
}
