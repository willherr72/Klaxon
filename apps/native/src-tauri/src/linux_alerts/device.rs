//! Device preferences are independent of the current login. These files contain no account or reminder data.

use crate::alert_plan::Sound;
use std::{
    env,
    fs::{self, DirBuilder, OpenOptions},
    io::{self, ErrorKind, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};

const DESKTOP: &str = "com.klaxon.planner.desktop";
const HEADER: &str =
    "[Desktop Entry]\nType=Application\nName=Klaxon Planner\nIcon=com.klaxon.planner\nX-Klaxon-Autostart=true\nExec=";

pub(super) struct Device {
    pub config: PathBuf,
    pub app_config: PathBuf,
}

impl Device {
    pub fn sound(&self) -> Sound {
        let Ok(file) = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(self.app_config.join("alert-sound"))
        else {
            return Sound::default();
        };
        serde_json::from_reader(file.take(32)).unwrap_or_default()
    }

    pub fn set_sound(&self, sound: Sound) -> io::Result<()> {
        directory(&self.app_config)?;
        let tmp = self.app_config.join(format!(".sound-{}", uuid::Uuid::new_v4()));
        let mut file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp)?;
        let result = serde_json::to_writer(&mut file, &sound)
            .map_err(io::Error::other)
            .and_then(|()| fs::rename(&tmp, self.app_config.join("alert-sound")));
        if result.is_err() {
            let _ = fs::remove_file(tmp);
        }
        result
    }

    pub fn enabled(&self) -> bool {
        matches!(self.app_config.join("alerts-disabled").try_exists(), Ok(false))
    }

    pub fn set_enabled(&self, enabled: bool) -> io::Result<()> {
        let path = self.app_config.join("alerts-disabled");
        if enabled {
            if !self.app_config.try_exists()? {
                return Ok(());
            }
            check_directory(&self.app_config)?;
            return remove(&path);
        }
        directory(&self.app_config)?;
        if !path.try_exists()? {
            OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)?;
        }
        Ok(())
    }

    pub fn autostart(&self) -> bool {
        self.entry().ok().flatten().is_some()
    }

    pub fn set_autostart(&self, enabled: bool) -> io::Result<()> {
        let existing = self.entry()?;
        let dir = self.config.join("autostart");
        let path = dir.join(DESKTOP);
        if !enabled {
            return if existing.is_some() { remove(&path) } else { Ok(()) };
        }
        let executable = executable()?;
        let waybar = crate::linux::waybar_enabled();
        let contents = entry(&executable, waybar)?;
        if existing.as_ref() == Some(&contents) {
            return Ok(());
        }
        directory(&dir)?;
        // Publish a complete file. Never follow or overwrite a symlink or someone else's startup entry.
        let tmp = dir.join(format!(".{DESKTOP}.{}", std::process::id()));
        let mut file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp)?;
        let result = file.write_all(contents.as_bytes()).and_then(|()| {
            if existing.is_some() {
                fs::rename(&tmp, path)
            } else {
                fs::hard_link(&tmp, path)
            }
        });
        let _ = fs::remove_file(tmp);
        result
    }

    /// Recognize only the two forms we write, including when the original AppImage has since moved.
    fn entry(&self) -> io::Result<Option<String>> {
        let dir = self.config.join("autostart");
        if !dir.try_exists()? {
            return Ok(None);
        }
        check_directory(&dir)?;
        let file = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(dir.join(DESKTOP))
        {
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            result => result?,
        };
        let meta = file.metadata()?;
        if !meta.is_file() || meta.len() > 8192 || meta.nlink() != 1 {
            return Err(ErrorKind::InvalidData.into());
        }
        let mut contents = String::new();
        file.take(8193).read_to_string(&mut contents)?;
        let exec = contents
            .strip_prefix(HEADER)
            .and_then(|s| s.strip_prefix('"'))
            .ok_or(ErrorKind::InvalidData)?;
        let (path, _) = exec.split_once('"').ok_or(ErrorKind::InvalidData)?;
        if contents != entry(Path::new(path), contents.ends_with(" --waybar\n"))? {
            return Err(ErrorKind::InvalidData.into());
        }
        Ok(Some(contents))
    }
}

fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn directory(path: &Path) -> io::Result<()> {
    DirBuilder::new().recursive(true).mode(0o700).create(path)?;
    check_directory(path)
}

fn check_directory(path: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(path)?;
    // SAFETY: geteuid has no arguments or failure case.
    if !path.is_absolute() || !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o002 != 0 {
        return Err(ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

fn executable() -> io::Result<PathBuf> {
    if crate::linux::is_appimage() {
        let image = PathBuf::from(env::var_os("APPIMAGE").ok_or(ErrorKind::InvalidInput)?);
        let metadata = fs::metadata(&image)?;
        if !metadata.is_file() || metadata.mode() & 0o111 == 0 {
            return Err(ErrorKind::InvalidInput.into());
        }
        return Ok(image);
    }
    env::current_exe()
}

fn entry(exe: &Path, waybar: bool) -> io::Result<String> {
    let path = exe.to_str().ok_or(ErrorKind::InvalidInput)?;
    // XDG Exec has its own quoting and field codes. Allow spaces in the quoted path, reject ambiguous escapes.
    if !exe.is_absolute() || path.contains(['"', '\\', '$', '`', '%', '=']) || path.chars().any(char::is_control) {
        return Err(ErrorKind::InvalidInput.into());
    }
    let flags = if waybar { " --waybar" } else { "" };
    Ok(format!("{HEADER}\"{path}\" --background{flags}\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn test_device(name: &str) -> Device {
        let config = env::temp_dir().join(format!(
            "klaxon-alerts-{name}-{}-{}",
            std::process::id(),
            super::super::now_ms()
        ));
        DirBuilder::new().mode(0o700).create(&config).unwrap();
        Device {
            app_config: config.join("com.klaxon.planner"),
            config,
        }
    }

    #[test]
    fn preferences_are_opt_in_and_independent() {
        let device = test_device("settings");
        let desktop = device.config.join("autostart").join(DESKTOP);
        assert!(!device.autostart());
        assert!(device.enabled());
        assert_eq!(device.sound(), Sound::Default);
        device.set_sound(Sound::Mute).unwrap();
        assert_eq!(device.sound(), Sound::Mute);
        device.set_autostart(false).unwrap();
        assert!(!desktop.parent().unwrap().exists());
        device.set_enabled(false).unwrap();
        device.set_autostart(true).unwrap();
        device.set_autostart(true).unwrap();
        assert!(device.autostart());
        assert!(!device.enabled());
        assert_eq!(desktop.metadata().unwrap().mode() & 0o777, 0o600);
        assert!(fs::read_to_string(&desktop).unwrap().contains(" --background"));
        device.set_autostart(false).unwrap();
        assert!(!desktop.exists());
        assert!(!device.enabled());
        device.set_enabled(true).unwrap();
        assert!(device.enabled());
        fs::remove_dir_all(device.config).unwrap();
    }

    #[test]
    fn only_the_executable_and_requested_flags_are_in_exec() {
        let path = Path::new("/home/test/Apps/Klaxon Planner.AppImage");
        assert!(entry(path, false)
            .unwrap()
            .ends_with("Exec=\"/home/test/Apps/Klaxon Planner.AppImage\" --background\n"));
        assert!(entry(path, true).unwrap().ends_with(" --background --waybar\n"));
        for bad in [
            "bin/klaxon-planner",
            "/a\nExec=/foo",
            "/a%u",
            "/a\" --flag",
            "/a\\",
            "/a`foo`",
            "/$home",
        ] {
            assert!(entry(Path::new(bad), false).is_err());
        }
    }

    #[test]
    fn no_clobber_or_following_symlinks() {
        let device = test_device("links");
        let dir = device.config.join("autostart");
        directory(&dir).unwrap();
        let desktop = dir.join(DESKTOP);
        let other = device.config.join("other");
        fs::write(&other, "unchanged").unwrap();
        symlink(&other, &desktop).unwrap();
        for enabled in [true, false] {
            assert!(device.set_autostart(enabled).is_err());
            assert!(desktop.is_symlink());
            assert_eq!(fs::read_to_string(&other).unwrap(), "unchanged");
        }
        fs::remove_file(&desktop).unwrap();
        fs::write(&desktop, "[Desktop Entry]\nExec=other\n").unwrap();
        for enabled in [true, false] {
            assert!(device.set_autostart(enabled).is_err());
            assert_eq!(fs::read_to_string(&desktop).unwrap(), "[Desktop Entry]\nExec=other\n");
        }
        fs::remove_dir_all(&dir).unwrap();
        symlink(&device.config, &dir).unwrap();
        assert!(device.set_autostart(true).is_err());
        assert!(!device.config.join(DESKTOP).exists());
        fs::remove_dir_all(device.config).unwrap();
    }
}
