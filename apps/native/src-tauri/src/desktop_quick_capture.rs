use std::sync::atomic::{AtomicU8, Ordering};
use tauri::{AppHandle, Manager, State, WebviewWindow};

pub(super) fn is_activation_window(window: &WebviewWindow) -> bool {
    #[cfg(feature = "windows-owner-session")]
    {
        window.config().identifier == env!("KLAXON_WINDOWS_OWNER_IDENTIFIER")
            && window
                .url()
                .is_ok_and(|url| crate::packaged_window::is_trusted_origin(window.label(), &url))
    }
    #[cfg(feature = "linux-owner-session")]
    {
        crate::linux::trusted(window)
    }
    #[cfg(not(any(feature = "linux-owner-session", feature = "windows-owner-session")))]
    {
        crate::development::is_fixture_window(window)
    }
}

// The state only moves forward: waiting (0), one pending request, listener ready.
#[derive(Default)]
pub(super) struct CaptureStartup(AtomicU8);

impl CaptureStartup {
    const PENDING: u8 = 1;
    const READY: u8 = 2;

    pub(super) fn dispatch_or_remember(&self) -> bool {
        self.0.fetch_max(Self::PENDING, Ordering::SeqCst) == Self::READY
    }

    fn listener_ready(&self) -> bool {
        self.0.swap(Self::READY, Ordering::SeqCst) == Self::PENDING
    }
}

#[cfg_attr(windows, tauri::command)]
#[cfg_attr(target_os = "linux", tauri::command(rename = "linux_capture_ready"))]
pub(super) fn windows_capture_ready(
    window: WebviewWindow,
    startup: State<'_, CaptureStartup>,
) -> Result<bool, &'static str> {
    if !is_activation_window(&window) {
        return Err("unavailable");
    }
    Ok(startup.listener_ready())
}

pub(super) fn activate(app: &AppHandle) {
    let ready = app.state::<CaptureStartup>().dispatch_or_remember();
    if let Some(window) = crate::tray::show_main(app) {
        if ready && is_activation_window(&window) {
            let _ = window.eval("window.dispatchEvent(new Event('klaxon-windows-quick-capture'))");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn startup_coalesces_early_requests_and_hands_off_once() {
        let startup = CaptureStartup::default();
        assert!(!startup.dispatch_or_remember());
        assert!(!startup.dispatch_or_remember());
        assert!(startup.listener_ready());
        assert!(!startup.listener_ready());
        assert!(startup.dispatch_or_remember());
        assert!(startup.dispatch_or_remember());
        assert!(!startup.listener_ready());

        let another_process = CaptureStartup::default();
        assert!(!another_process.listener_ready());
        assert!(another_process.dispatch_or_remember());
    }
}
