use std::{cell::RefCell, ptr, rc::Rc};
use tauri::AppHandle;
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{
            GetLastError, ERROR_HOTKEY_ALREADY_REGISTERED, ERROR_HOTKEY_NOT_REGISTERED, HWND,
            LPARAM, LRESULT, WPARAM,
        },
        UI::{
            Input::KeyboardAndMouse::{
                RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, VK_T,
            },
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{
                CreateWindowExW, DestroyWindow, HWND_MESSAGE, WM_HOTKEY, WM_NCDESTROY,
            },
        },
    },
};

const HOTKEY_ID: i32 = 1;
const MODIFIERS: u32 = MOD_CONTROL | MOD_ALT;
#[cfg(feature = "windows-owner-session")]
const WINDOW_NAME: windows_sys::core::PCWSTR = w!("Klaxon Planner Quick Capture");
#[cfg(not(feature = "windows-owner-session"))]
const WINDOW_NAME: windows_sys::core::PCWSTR = w!("Klaxon Development Quick Capture");

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ShortcutStatus {
    Enabled,
    Disabled,
    Conflict,
    EnableFailed,
    DisableFailed,
}

fn toggle_registration<T>(
    active: &mut Option<T>,
    register: impl FnOnce() -> Result<T, ShortcutStatus>,
    unregister: impl FnOnce(&T) -> bool,
) -> ShortcutStatus {
    if let Some(registration) = active {
        if !unregister(registration) {
            return ShortcutStatus::DisableFailed;
        }
        *active = None;
        return ShortcutStatus::Disabled;
    }
    match register() {
        Ok(registration) => {
            *active = Some(registration);
            ShortcutStatus::Enabled
        }
        Err(status) => status,
    }
}

// Win32 registers and delivers the shortcut on the thread that owns this window.
// Each enable gets a new message-only HWND so queued messages from a retired
// registration cannot activate a newly enabled shortcut.
struct ShortcutWindow {
    hwnd: HWND,
    activate: Rc<dyn Fn()>,
}

thread_local! {
    static ACTIVE: RefCell<Option<ShortcutWindow>> = const { RefCell::new(None) };
}

impl ShortcutWindow {
    fn register(
        activate: impl Fn() + 'static,
        register: impl FnOnce(HWND, u32, u32) -> Result<(), u32>,
    ) -> Result<Self, ShortcutStatus> {
        unsafe {
            let hwnd = CreateWindowExW(
                0,
                w!("STATIC"),
                WINDOW_NAME,
                0,
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null(),
            );
            if hwnd.is_null() {
                return Err(ShortcutStatus::EnableFailed);
            }
            let window = Self {
                hwnd,
                activate: Rc::new(activate),
            };
            if SetWindowSubclass(hwnd, Some(shortcut_proc), 1, 0) == 0 {
                return Err(ShortcutStatus::EnableFailed);
            }
            if let Err(code) = register(hwnd, MODIFIERS | MOD_NOREPEAT, VK_T.into()) {
                return Err(if code == ERROR_HOTKEY_ALREADY_REGISTERED {
                    ShortcutStatus::Conflict
                } else {
                    ShortcutStatus::EnableFailed
                });
            }
            Ok(window)
        }
    }
}

impl Drop for ShortcutWindow {
    fn drop(&mut self) {
        unsafe { DestroyWindow(self.hwnd) };
    }
}

unsafe extern "system" fn shortcut_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    subclass: usize,
    _data: usize,
) -> LRESULT {
    if message == WM_NCDESTROY {
        RemoveWindowSubclass(hwnd, Some(shortcut_proc), subclass);
    }
    if message == WM_HOTKEY
        && wparam == HOTKEY_ID as usize
        && (lparam as u32 & !MOD_NOREPEAT) == (u32::from(VK_T) << 16 | MODIFIERS)
    {
        let activate = ACTIVE.with(|slot| {
            let slot = slot.try_borrow().ok()?;
            let window = slot.as_ref().filter(|window| window.hwnd == hwnd)?;
            Some(Rc::clone(&window.activate))
        });
        if let Some(activate) = activate {
            activate();
        }
        return 0;
    }
    DefSubclassProc(hwnd, message, wparam, lparam)
}

pub(super) fn toggle_with(
    activate: impl Fn() + 'static,
    register: impl FnOnce(HWND, u32, u32) -> Result<(), u32>,
    unregister: impl FnOnce(HWND) -> bool,
) -> ShortcutStatus {
    ACTIVE.with(|slot| {
        toggle_registration(
            &mut slot.borrow_mut(),
            || ShortcutWindow::register(activate, register),
            |window| unregister(window.hwnd),
        )
    })
}

fn unregister(hwnd: HWND) -> bool {
    unsafe {
        UnregisterHotKey(hwnd, HOTKEY_ID) != 0 || GetLastError() == ERROR_HOTKEY_NOT_REGISTERED
    }
}

pub(super) fn toggle_on_main_thread(activate: impl Fn() + 'static) -> ShortcutStatus {
    toggle_with(
        activate,
        |hwnd, modifiers, vk| unsafe {
            if RegisterHotKey(hwnd, HOTKEY_ID, modifiers, vk) == 0 {
                Err(GetLastError())
            } else {
                Ok(())
            }
        },
        unregister,
    )
}

pub(super) fn shutdown_on_main_thread() {
    ACTIVE.with(|slot| {
        if let Some(window) = slot.borrow_mut().take() {
            unregister(window.hwnd);
        }
    });
}

pub(super) fn quick_capture(app: AppHandle) -> impl Fn() {
    move || crate::windows_quick_capture::activate(&app)
}

pub(super) fn toggle(
    app: &AppHandle,
    report: impl FnOnce(ShortcutStatus) + Send + 'static,
) -> tauri::Result<()> {
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let status = toggle_on_main_thread(quick_capture(handle));
        report(status);
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn conflict_and_enable_failure_leave_capture_off_and_allow_retry() {
        let mut active = None;
        for failure in [ShortcutStatus::Conflict, ShortcutStatus::EnableFailed] {
            assert_eq!(
                toggle_registration(&mut active, || Err(failure), |_| panic!("not owned")),
                failure
            );
            assert!(active.is_none());
        }
        assert_eq!(
            toggle_registration(&mut active, || Ok(7), |_| panic!("not owned")),
            ShortcutStatus::Enabled
        );
        assert_eq!(active, Some(7));
    }

    #[test]
    fn failed_disable_retains_ownership_until_release_succeeds() {
        let mut active = Some(7);
        assert_eq!(
            toggle_registration(&mut active, || panic!("already owned"), |_| false),
            ShortcutStatus::DisableFailed
        );
        assert_eq!(active, Some(7));
        assert_eq!(
            toggle_registration(&mut active, || panic!("already owned"), |id| *id == 7),
            ShortcutStatus::Disabled
        );
        assert!(active.is_none());
    }
}
