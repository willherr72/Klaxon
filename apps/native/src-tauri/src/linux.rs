//! Desktop-only commands for the packaged Linux planner.
use std::{
    ffi::OsString,
    fs::{self, OpenOptions},
    io::Write,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::PathBuf,
    process::{Command, Stdio},
};
use tauri::{Builder, Manager, WebviewWindow, Wry};

pub(crate) const ORIGIN: &str = env!("KLAXON_PLANNER_ORIGIN");
pub(crate) const IDENTIFIER: &str = "com.klaxon.planner";
const UNAVAILABLE: &str = "unavailable";

pub(crate) fn trusted(window: &WebviewWindow) -> bool {
    window.config().identifier == IDENTIFIER
        && window
            .url()
            .is_ok_and(|url| crate::packaged_window::is_trusted_origin(window.label(), &url))
}

// APPIMAGE can also be inherited by an Arch installation started from another app.
pub(crate) fn is_appimage() -> bool {
    let Some(dir) = std::env::var_os("APPDIR").map(PathBuf::from) else {
        return false;
    };
    std::env::var_os("APPIMAGE").is_some()
        && dir.is_absolute()
        && dir.parent().is_some()
        && std::env::current_exe().ok() == Some(dir.join("usr/bin/klaxon-planner"))
}

// Pass a single validated URI or a native-owned directory. Never run a shell.
// Avoid passing AppImage's private dynamic libraries to external applications.
pub(crate) async fn open(target: OsString) -> Result<(), &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = Command::new("/usr/bin/xdg-open");
        if std::env::var_os("APPIMAGE").is_some() {
            for key in [
                "LD_LIBRARY_PATH",
                "GTK_PATH",
                "GIO_MODULE_DIR",
                "GDK_PIXBUF_MODULE_FILE",
                "GSETTINGS_SCHEMA_DIR",
                "WEBKIT_EXEC_PATH",
                "WEBKIT_INJECTED_BUNDLE_PATH",
                "APPIMAGE",
                "APPDIR",
            ] {
                cmd.env_remove(key);
            }
        }
        let status = cmd
            .arg(target)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|_| UNAVAILABLE)?;
        status.success().then_some(()).ok_or(UNAVAILABLE)
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
async fn open_external(window: WebviewWindow, url: String) -> Result<(), &'static str> {
    if !trusted(&window) {
        return Err(UNAVAILABLE);
    }
    open(crate::external_link::external_https_url(&url)?.into()).await
}

#[tauri::command]
async fn linux_open_obsidian_note(
    window: WebviewWindow,
    vault: String,
    note_path: String,
) -> Result<(), &'static str> {
    if !trusted(&window) {
        return Err(UNAVAILABLE);
    }
    open(crate::obsidian_note::obsidian_note_uri(&vault, &note_path)?.into()).await
}

pub(crate) fn waybar_enabled() -> bool {
    std::env::args_os().any(|arg| arg == "--waybar")
}

// Only an opt-in time, never calendar text, in the owner's private login runtime directory.
fn waybar_path() -> Option<PathBuf> {
    let dir = PathBuf::from(std::env::var_os("XDG_RUNTIME_DIR")?);
    let meta = dir.symlink_metadata().ok()?;
    // SAFETY: geteuid has no arguments or failure case.
    if !dir.is_absolute()
        || !meta.is_dir()
        || meta.mode() & 0o077 != 0
        || meta.uid() != unsafe { libc::geteuid() }
    {
        return None;
    }
    Some(dir.join("klaxon-planner-next"))
}

pub(crate) fn clear_waybar() {
    if let Some(path) = waybar_path() {
        let _ = fs::remove_file(path);
    }
}

#[tauri::command]
fn linux_waybar(window: WebviewWindow, next: Option<i64>) -> Result<(), &'static str> {
    if !trusted(&window) || !waybar_enabled() {
        return Err(UNAVAILABLE);
    }
    clear_waybar();
    if let Some(start) = next {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(waybar_path().ok_or(UNAVAILABLE)?)
            .map_err(|_| UNAVAILABLE)?;
        writeln!(file, "{start}").map_err(|_| UNAVAILABLE)?;
    }
    Ok(())
}

pub(super) fn install(builder: Builder<Wry>) -> Builder<Wry> {
    crate::linux_alerts::install(crate::linux_session::install(builder))
        .manage(crate::planner_update::Updates::default())
        .manage(crate::legacy_backup::StagedBackups::default())
        .invoke_handler(tauri::generate_handler![
            crate::desktop_quick_capture::windows_capture_ready,
            crate::desktop_owner_activation::windows_take_task_link,
            crate::desktop_window::desktop_window,
            crate::linux_alerts::linux_alerts,
            crate::linux_alerts::linux_alert,
            linux_waybar,
            linux_open_obsidian_note,
            crate::t3_work::t3_thread_status,
            crate::t3_work::t3_captains,
            crate::t3_work::t3_assignment_target,
            crate::t3_work::t3_assign,
            crate::t3_work::t3_answer_captain,
            crate::t3_work::t3_resumed,
            open_external,
            crate::linux_session::linux_pending_capture_read,
            crate::linux_session::linux_pending_capture_save,
            crate::linux_session::linux_pending_capture_clear,
            crate::linux_session::linux_sign_in,
            crate::linux_session::linux_session_owner,
            crate::linux_session::local_resume,
            crate::linux_session::local_access,
            crate::linux_session::local_revoke,
            crate::planner_update::planner_check_update,
            crate::planner_update::planner_download_update,
            crate::planner_update::planner_install_update,
            crate::planner_update::linux_show_download,
            crate::legacy_backup::legacy_backup_begin,
            crate::legacy_backup::legacy_backup_chunk,
            crate::legacy_backup::legacy_backup_convert
        ])
        .setup(|app| {
            clear_waybar();
            crate::packaged_window::open_owner_window(app, IDENTIFIER, "linux", ORIGIN)
        })
}

#[cfg(test)]
mod tests {
    use crate::packaged_window::is_trusted_origin;
    #[test]
    fn only_the_bundled_planner_can_call_native_commands() {
        let url = |u| tauri::Url::parse(u).unwrap();
        for valid in [
            "tauri://localhost/",
            "tauri://localhost/index.html#/settings",
            "tauri://localhost/?workspace=example",
        ] {
            assert!(is_trusted_origin("main", &url(valid)));
            assert!(!is_trusted_origin("other", &url(valid)));
        }
        for invalid in [
            "https://localhost/",
            "http://tauri.localhost/",
            "tauri://localhost:8000/",
            "tauri://user@localhost/",
            "tauri://localhost.evil/",
            "tauri://localhost/other.html",
            "file:///index.html",
        ] {
            assert!(!is_trusted_origin("main", &url(invalid)));
        }
    }
}
