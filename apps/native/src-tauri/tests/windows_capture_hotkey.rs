#![cfg(all(windows, debug_assertions, feature = "p0-local-provider"))]

use std::{
    cell::Cell,
    env, io,
    mem::size_of_val,
    process::{self, Command},
    ptr,
    rc::Rc,
    time::{SystemTime, UNIX_EPOCH},
};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{ERROR_HOTKEY_ALREADY_REGISTERED, GENERIC_ALL, HANDLE, HWND},
        System::{StationsAndDesktops::*, Threading::GetCurrentThreadId},
        UI::{
            Input::KeyboardAndMouse::{
                RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, VK_T,
            },
            WindowsAndMessaging::{
                FindWindowExW, SendMessageW, HWND_MESSAGE, WM_HOTKEY, WSF_VISIBLE,
            },
        },
    },
};

// Compile the same registration, subclass and dispatch code as the Development
// tray. The OS test supplies its own capture callback and doesn't create an app.
#[allow(dead_code)]
#[path = "../src/development.rs"]
mod development;
#[allow(dead_code)]
#[cfg(any(feature = "windows-owner-session", feature = "p0-local-provider"))]
#[path = "../src/windows_quick_capture.rs"]
mod windows_quick_capture;
#[cfg(any(feature = "windows-owner-session", feature = "p0-local-provider"))]
#[path = "../src/packaged_window.rs"]
mod packaged_window;
#[path = "../src/tray.rs"]
mod tray;
#[allow(dead_code)]
#[path = "../src/windows_activation.rs"]
mod windows_activation;
#[path = "../src/windows_capture_shortcut.rs"]
mod windows_capture_shortcut;
use windows_capture_shortcut::{
    shutdown_on_main_thread, toggle_on_main_thread, toggle_with, ShortcutStatus,
};

const CHORD: u32 = (VK_T as u32) << 16 | MOD_CONTROL | MOD_ALT;

// Window station association belongs to the whole process. Run exclusively in
// a fresh test process; Windows closes all its desktop/station handles on exit.
fn in_test_process(name: &str, body: impl FnOnce()) {
    if env::var("KLAXON_HOTKEY_TEST_CHILD").as_deref() == Ok(name) {
        body();
    } else {
        let result = Command::new(env::current_exe().unwrap())
            .args(["--exact", name, "--include-ignored", "--nocapture"])
            .env("KLAXON_HOTKEY_TEST_CHILD", name)
            .output()
            .unwrap();
        assert!(
            result.status.success() && String::from_utf8_lossy(&result.stdout).contains("1 passed"),
            "{}\n{}",
            String::from_utf8_lossy(&result.stdout),
            String::from_utf8_lossy(&result.stderr)
        );
    }
}

fn check(success: bool, operation: &str) {
    assert!(success, "{operation}: {}", io::Error::last_os_error());
}

fn read_info<T>(object: HANDLE, index: i32, value: &mut T) {
    let mut bytes = 0;
    check(
        unsafe {
            GetUserObjectInformationW(
                object,
                index,
                ptr::from_mut(value).cast(),
                size_of_val(value) as u32,
                &mut bytes,
            ) != 0
        },
        "read window station/desktop information",
    );
}

fn object_name(object: HANDLE) -> String {
    let mut name = [0u16; 128];
    read_info(object, UOI_NAME, &mut name);
    String::from_utf16(&name[..name.iter().position(|c| *c == 0).unwrap()]).unwrap()
}

fn attach_private_desktop(noninteractive: bool) {
    unsafe {
        if noninteractive {
            // NULL resolves to this logon's noninteractive station, including
            // on hosts where named CreateWindowStation requires extra rights.
            let station = CreateWindowStationW(ptr::null(), 0, GENERIC_ALL, ptr::null());
            check(!station.is_null(), "open logon's noninteractive station");
            check(
                SetProcessWindowStation(station) != 0,
                "attach window station",
            );
        }
        let station = GetProcessWindowStation();
        let mut flags = USEROBJECTFLAGS::default();
        read_info(station, UOI_FLAGS, &mut flags);
        assert_eq!(flags.dwFlags & WSF_VISIBLE as u32 == 0, noninteractive);
        if noninteractive {
            assert!(!object_name(station).eq_ignore_ascii_case("WinSta0"));
        }

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let name = format!("KlaxonHotkey_{}_{nonce}", process::id());
        let wide: Vec<u16> = name.encode_utf16().chain([0]).collect();
        let desktop = CreateDesktopW(
            wide.as_ptr(),
            ptr::null(),
            ptr::null(),
            0,
            DESKTOP_CREATEWINDOW | DESKTOP_READOBJECTS | DESKTOP_WRITEOBJECTS,
            ptr::null(),
        );
        check(!desktop.is_null(), "create private desktop");
        check(SetThreadDesktop(desktop) != 0, "attach private desktop");
        let attached = GetThreadDesktop(GetCurrentThreadId());
        assert_eq!(object_name(attached), name);
        let mut receives_input = -1i32;
        read_info(attached, UOI_IO, &mut receives_input);
        assert_eq!(receives_input, 0, "private desktop must not receive input");
    }
}

fn capture_window() -> HWND {
    unsafe {
        FindWindowExW(
            HWND_MESSAGE,
            ptr::null_mut(),
            w!("STATIC"),
            w!("Klaxon Development Quick Capture"),
        )
    }
}

fn deliver(hwnd: HWND, id: usize, chord: u32) {
    assert!(!hwnd.is_null());
    unsafe { SendMessageW(hwnd, WM_HOTKEY, id, chord as isize) };
}

#[test]
fn noninteractive_capture_shortcut() {
    in_test_process("noninteractive_capture_shortcut", || {
        attach_private_desktop(true);
        for _ in 0..2 {
            assert_eq!(
                toggle_on_main_thread(|| panic!("unexpected activation")),
                ShortcutStatus::EnableFailed
            );
            assert!(capture_window().is_null());
        }

        // Substitute only the OS reservation. The real HWND, subclass, event
        // filter, callback, ownership transitions and destruction all run here.
        let owner = Cell::new(Some(ptr::null_mut())); // A different owner holds the chord.
        let captures = Rc::new(Cell::new(0));
        let toggle = || {
            let captures = Rc::clone(&captures);
            toggle_with(
                move || captures.set(captures.get() + 1),
                |hwnd, modifiers, vk| {
                    assert_eq!(modifiers, MOD_CONTROL | MOD_ALT | MOD_NOREPEAT);
                    assert_eq!(vk, u32::from(VK_T));
                    if owner.get().is_some() {
                        return Err(ERROR_HOTKEY_ALREADY_REGISTERED);
                    }
                    owner.set(Some(hwnd));
                    Ok(())
                },
                |hwnd| {
                    assert_eq!(owner.get(), Some(hwnd));
                    owner.set(None);
                    true
                },
            )
        };
        assert_eq!(toggle(), ShortcutStatus::Conflict);
        assert_eq!(owner.get(), Some(ptr::null_mut()));
        assert!(capture_window().is_null());
        owner.set(None);
        assert_eq!(toggle(), ShortcutStatus::Enabled);
        let window = capture_window();
        assert_eq!(owner.get(), Some(window));
        deliver(window, 9, CHORD);
        deliver(window, 1, CHORD ^ MOD_ALT);
        assert_eq!(captures.get(), 0);
        deliver(window, 1, CHORD);
        assert_eq!(captures.get(), 1);
        assert_eq!(toggle(), ShortcutStatus::Disabled);
        assert!(owner.get().is_none());
        assert!(capture_window().is_null());
        assert_eq!(toggle(), ShortcutStatus::Enabled);
        deliver(capture_window(), 1, CHORD);
        assert_eq!(captures.get(), 2);
        assert_eq!(toggle(), ShortcutStatus::Disabled);
    });
}

// Run explicitly inside a disposable Windows Sandbox instance. Other desktops
// within WinSta0 share registrations, so a private desktop alone is insufficient.
#[test]
#[ignore = "requires a disposable Windows Sandbox guest running as WDAGUtilityAccount"]
fn windows_sandbox_real_capture_shortcut() {
    in_test_process("windows_sandbox_real_capture_shortcut", || {
        let identity = Command::new("whoami.exe")
            .args(["/user", "/fo", "csv", "/nh"])
            .output()
            .unwrap();
        assert!(identity.status.success());
        let identity = String::from_utf8_lossy(&identity.stdout)
            .trim()
            .to_ascii_lowercase();
        assert!(
            identity.contains("\\wdagutilityaccount\",\"s-1-5-21-") && identity.ends_with("-504\""),
            "run only as the disposable Windows Sandbox utility account"
        );
        attach_private_desktop(false);

        const OTHER_ID: i32 = 2;
        let reserve = || unsafe {
            RegisterHotKey(
                ptr::null_mut(),
                OTHER_ID,
                MOD_CONTROL | MOD_ALT,
                VK_T.into(),
            ) != 0
        };
        let release = || unsafe { UnregisterHotKey(ptr::null_mut(), OTHER_ID) != 0 };
        check(reserve(), "reserve guest fixture chord");
        let captures = Rc::new(Cell::new(0));
        let toggle = || {
            let captures = Rc::clone(&captures);
            toggle_on_main_thread(move || captures.set(captures.get() + 1))
        };
        assert_eq!(toggle(), ShortcutStatus::Conflict);
        check(release(), "original fixture owner retained registration");
        assert_eq!(toggle(), ShortcutStatus::Enabled);
        assert!(!reserve());
        assert_eq!(
            io::Error::last_os_error().raw_os_error(),
            Some(ERROR_HOTKEY_ALREADY_REGISTERED as i32)
        );
        deliver(capture_window(), 1, CHORD);
        assert_eq!(captures.get(), 1);
        assert_eq!(toggle(), ShortcutStatus::Disabled);
        assert!(capture_window().is_null());
        check(reserve(), "disable released registration");
        check(release(), "release fixture chord");
        assert_eq!(toggle(), ShortcutStatus::Enabled);
        shutdown_on_main_thread();
        assert!(capture_window().is_null());
        check(reserve(), "shutdown released registration");
        check(release(), "release final fixture chord");
    });
}
