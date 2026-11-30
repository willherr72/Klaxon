use tauri::{plugin::PluginHandle, Wry};

pub(super) async fn open(
    plugin: &PluginHandle<Wry>,
    vault: &str,
    note_path: &str,
) -> Result<(), &'static str> {
    let address = crate::obsidian_note::obsidian_note_uri(vault, note_path)?;
    let reply: Vec<String> = plugin
        .run_mobile_plugin_async(
            "openObsidianNote",
            serde_json::json!({ "address": address }),
        )
        .await
        .map_err(|_| "unavailable")?;
    if !reply.is_empty() {
        return Err("unavailable");
    }
    Ok(())
}
