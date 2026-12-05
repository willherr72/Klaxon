#[cfg(not(feature = "windows-owner-session"))]
use crate::development::is_fixture_window as is_note_window;
#[cfg(feature = "windows-owner-session")]
use crate::windows_owner_session::is_trusted_owner_window as is_note_window;
use std::ptr::null;
use tauri::{State, WebviewWindow};
use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};

pub(super) struct NoteOpener(pub(super) fn(&str) -> Result<(), &'static str>);

impl NoteOpener {
    fn open(&self, trusted_window: bool, vault: &str, note_path: &str) -> Result<(), &'static str> {
        if !trusted_window {
            return Err("unavailable");
        }
        let uri = crate::obsidian_note::obsidian_note_uri(vault, note_path)?;
        (self.0)(&uri)
    }

    #[cfg(feature = "windows-owner-session")]
    fn open_external(&self, trusted_window: bool, url: &str) -> Result<(), &'static str> {
        if !trusted_window {
            return Err("unavailable");
        }
        (self.0)(&crate::external_link::external_https_url(url)?)
    }
}

pub(super) fn shell_open(uri: &str) -> Result<(), &'static str> {
    let uri: Vec<u16> = uri.encode_utf16().chain([0]).collect();
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            windows_sys::w!("open"),
            uri.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    if result as isize <= 32 {
        return Err("unavailable");
    }
    Ok(())
}

#[tauri::command]
pub(super) fn windows_open_obsidian_note(
    window: WebviewWindow,
    opener: State<'_, NoteOpener>,
    vault: String,
    note_path: String,
) -> Result<(), &'static str> {
    opener.open(is_note_window(&window), &vault, &note_path)
}

/// An outside https:// link from the planner, opened in the default browser.
#[cfg(feature = "windows-owner-session")]
#[tauri::command]
pub(super) fn open_external(
    window: WebviewWindow,
    opener: State<'_, NoteOpener>,
    url: String,
) -> Result<(), &'static str> {
    opener.open_external(is_note_window(&window), &url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "windows-owner-session")]
    #[test]
    fn outside_links_reach_the_shell_only_as_validated_https() {
        const LINK: &str = "https://github.com/willherr72/Klaxon/pull/43";
        let opened = NoteOpener(|uri| {
            assert_eq!(uri, LINK);
            Ok(())
        });
        let unused = NoteOpener(|_| panic!("an invalid or untrusted link reached the shell"));
        assert_eq!(unused.open_external(false, LINK), Err("unavailable"));
        for url in [
            "http://example.com/",
            "file:///C:/Windows/System32/calc.exe",
            r"C:\Windows\System32\calc.exe",
            "javascript:alert(1)",
            "https://tauri.localhost/",
        ] {
            assert_eq!(unused.open_external(true, url), Err("invalid-link"));
        }
        assert_eq!(opened.open_external(true, LINK), Ok(()));
    }

    #[test]
    fn mapped_note_handoff_validates_before_opening_and_reports_shell_failure() {
        const URI: &str = "obsidian://klaxon-open?vault=W%C3%B6rk%20%26%20Home&file=Projet%2F%C3%89tat%20%2325%25.md";
        let failed = NoteOpener(|uri| {
            assert_eq!(uri, URI);
            Err("unavailable")
        });
        let success = NoteOpener(|uri| {
            assert_eq!(uri, URI);
            Ok(())
        });
        let unused = NoteOpener(|_| panic!("invalid or untrusted note reached the shell"));
        assert_eq!(unused.open(false, "Vault", "Topic.md"), Err("unavailable"));
        assert_eq!(
            unused.open(true, "Vault", "../Other.md"),
            Err("invalid-note")
        );
        assert_eq!(
            unused.open(true, "obsidian://open", "Topic.md"),
            Err("invalid-note")
        );
        assert_eq!(
            failed.open(true, "Wörk & Home", "Projet/État #25%.md"),
            Err("unavailable")
        );
        assert_eq!(
            success.open(true, "Wörk & Home", "Projet/État #25%.md"),
            Ok(())
        );
    }
}
