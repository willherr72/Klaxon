//! Hand pacman an immutable copy, never a path in the user's writable cache.
use super::{cache, Update};
use std::{
    fs::File,
    io::{self, Read, Seek},
    os::fd::{AsRawFd, FromRawFd},
    path::Path,
    process::Command,
};

const PLANNER: &str = "/usr/bin/klaxon-planner";

pub(super) fn snapshot(source: impl Read, update: &Update) -> Result<File, &'static str> {
    if update.app_image != Some(false) {
        return Err("unavailable");
    }
    // SAFETY: the name is NUL-terminated. A successful call returns a new owned fd.
    let fd = unsafe {
        libc::memfd_create(
            c"klaxon-planner".as_ptr(),
            libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING,
        )
    };
    if fd < 0 {
        return Err("storage");
    }
    // SAFETY: this is the only owner of the newly created descriptor.
    let mut package = unsafe { File::from_raw_fd(fd) };
    let length =
        io::copy(&mut source.take(update.size + 1), &mut package).map_err(|_| "storage")?;
    if length != update.size {
        return Err("verify");
    }
    let seals = libc::F_SEAL_WRITE | libc::F_SEAL_GROW | libc::F_SEAL_SHRINK | libc::F_SEAL_SEAL;
    // SAFETY: F_ADD_SEALS takes an integer mask and the descriptor is still open.
    if unsafe { libc::fcntl(package.as_raw_fd(), libc::F_ADD_SEALS, seals) } < 0 {
        return Err("storage");
    }
    package.rewind().map_err(|_| "storage")?;
    cache::verify_contents(&mut package, update)?;
    package.rewind().map_err(|_| "storage")?;
    Ok(package)
}

fn authorize(package: File) -> Command {
    // pkexec uses the desktop agent. Only pacman runs as root. Opening stdin
    // via procfs lets pacman seek and reopen the same sealed package.
    let mut command = Command::new("/usr/bin/pkexec");
    command
        .args([
            "--disable-internal-agent",
            "/usr/bin/pacman",
            "-U",
            "--noconfirm",
            "--",
            "/proc/self/fd/0",
        ])
        .stdin(package);
    command
}

fn outcome(code: Option<i32>) -> Result<(), &'static str> {
    match code {
        Some(0) => Ok(()),
        Some(126) => Err("cancelled"),
        Some(127) => Err("authorization"),
        _ => Err("pacman"),
    }
}

pub(super) async fn install(
    app: &tauri::AppHandle,
    path: &Path,
    update: &Update,
) -> Result<(), &'static str> {
    // Do not replace an Arch installation from a portable image or a local build.
    if crate::linux::is_appimage()
        || std::env::current_exe().ok().as_deref() != Some(Path::new(PLANNER))
    {
        return Err("unavailable");
    }
    let package = snapshot(cache::open(path, update)?, update)?;
    tauri::async_runtime::spawn_blocking(move || {
        let status = authorize(package).status().map_err(|_| "authorization")?;
        outcome(status.code())
    })
    .await
    .map_err(|_| "pacman")??;

    // Release the session bus name first so the replacement opens its own
    // window. Don't replay a login-time --background, quick capture or task URL.
    let mut restart = Command::new(PLANNER);
    if crate::linux::waybar_enabled() {
        restart.arg("--waybar");
    }
    tauri_plugin_single_instance::destroy(app);
    restart.spawn().map_err(|_| "restart")?;
    app.exit(0);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_pacman_success_allows_restart() {
        assert_eq!(outcome(Some(0)), Ok(()));
        assert_eq!(outcome(Some(126)), Err("cancelled"));
        assert_eq!(outcome(Some(127)), Err("authorization"));
        assert_eq!(outcome(Some(1)), Err("pacman"));
        assert_eq!(outcome(None), Err("pacman"));
    }
}
