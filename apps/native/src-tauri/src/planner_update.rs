//! The renderer can name only the version it was offered. URLs, hashes and
//! installer paths stay native. Nothing runs until a separate install request.
#[cfg(target_os = "linux")]
mod arch;
mod cache;
mod channel;

use channel::Update;
use tauri::{async_runtime::Mutex, Manager, State, WebviewWindow};

#[derive(Default)]
pub(super) struct Updates(Mutex<Option<Update>>);

fn trusted(window: &WebviewWindow) -> Result<(), &'static str> {
    #[cfg(windows)]
    let owner = crate::windows_owner_session::is_trusted_owner_window(window);
    #[cfg(target_os = "android")]
    let owner = crate::android_owner_session::trusted_window(window);
    #[cfg(target_os = "linux")]
    let owner = crate::linux::trusted(window);
    if owner && env!("KLAXON_PLANNER_SIDE_BY_SIDE") == "true" {
        Ok(())
    } else {
        Err("unavailable")
    }
}

fn directory(window: &WebviewWindow) -> Result<std::path::PathBuf, &'static str> {
    Ok(window
        .path()
        .app_cache_dir()
        .map_err(|_| "storage")?
        .join("planner-updates"))
}

async fn check(client: &reqwest::Client) -> Result<Option<Update>, &'static str> {
    #[cfg(target_os = "linux")]
    let platform = if crate::linux::is_appimage() {
        "linux-appimage"
    } else {
        "linux-arch"
    };
    #[cfg(not(target_os = "linux"))]
    let platform = std::env::consts::OS;
    channel::check(
        client,
        env!("CARGO_PKG_VERSION"),
        env!("KLAXON_PLANNER_ORIGIN"),
        platform,
    )
    .await
}

#[tauri::command]
pub(super) async fn planner_check_update(
    window: WebviewWindow,
    updates: State<'_, Updates>,
) -> Result<Option<Update>, &'static str> {
    trusted(&window)?;
    let _guard = updates.0.try_lock().map_err(|_| "busy")?;
    check(&channel::client()?).await
}

#[tauri::command]
pub(super) async fn planner_download_update(
    window: WebviewWindow,
    updates: State<'_, Updates>,
    version: String,
) -> Result<(), &'static str> {
    trusted(&window)?;
    let mut staged = updates.0.try_lock().map_err(|_| "busy")?;
    let client = channel::client()?;
    let update = check(&client)
        .await?
        .filter(|u| u.version == version)
        .ok_or("changed")?;
    let dir = directory(&window)?;
    let response = update.request(&client).await?;
    *staged = None;
    cache::save(&dir, &update, response).await?;
    *staged = Some(update);
    Ok(())
}

#[cfg(target_os = "linux")]
#[tauri::command]
pub(super) async fn linux_show_download(
    window: WebviewWindow,
    updates: State<'_, Updates>,
    version: String,
) -> Result<(), &'static str> {
    trusted(&window)?;
    let staged = updates.0.try_lock().map_err(|_| "busy")?;
    let update = staged
        .as_ref()
        .filter(|u| u.version == version)
        .ok_or("changed")?;
    let dir = directory(&window)?;
    cache::verify(&dir.join(&update.file), update)?;
    // Installation belongs to pacman or the user who owns the AppImage.
    crate::linux::open(dir.into_os_string())
        .await
        .map_err(|_| "open-folder")
}

#[tauri::command]
pub(super) async fn planner_install_update(
    window: WebviewWindow,
    updates: State<'_, Updates>,
    version: String,
) -> Result<(), &'static str> {
    trusted(&window)?;
    let staged = updates.0.try_lock().map_err(|_| "busy")?;
    let update = staged
        .as_ref()
        .filter(|u| u.version == version)
        .ok_or("changed")?;
    let path = directory(&window)?.join(&update.file);
    #[cfg(target_os = "linux")]
    return arch::install(window.app_handle(), &path, update).await;
    // Recheck the actual file, including when returning from Android Settings.
    #[cfg(not(target_os = "linux"))]
    let _verified = cache::verify(&path, update)?;
    #[cfg(target_os = "android")]
    return crate::android_owner_session::install_update(&window, &path).await;
    #[cfg(windows)]
    {
        // Tauri NSIS update mode preserves shortcuts and the startup preference.
        // Passive mode displays progress, then /R relaunches after success.
        std::process::Command::new(&path)
            .args(["/UPDATE", "/P", "/R"])
            .spawn()
            .map_err(|_| "install")?;
        window.app_handle().exit(0);
        Ok(())
    }
}
