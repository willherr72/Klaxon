use tauri::{plugin::PluginHandle, Wry};

pub(super) async fn save(
    plugin: &PluginHandle<Wry>,
    filename: &str,
    contents: &str,
) -> Result<bool, &'static str> {
    // Match the portable archive bound before serializing the request for Android.
    if filename.len() > 80 || contents.is_empty() || contents.len() > 1280 * 1024 {
        return Err("unavailable");
    }
    plugin
        .run_mobile_plugin_async(
            "saveWorkspaceDocument",
            serde_json::json!({ "filename": filename, "contents": contents }),
        )
        .await
        .map_err(|_| "unavailable")
}
