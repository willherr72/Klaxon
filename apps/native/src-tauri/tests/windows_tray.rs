#![cfg(all(windows, target_env = "msvc", feature = "custom-protocol"))]

#[cfg(all(debug_assertions, feature = "p0-local-provider"))]
#[path = "../src/development.rs"]
mod development;
#[cfg(any(feature = "windows-owner-session", feature = "p0-local-provider"))]
#[path = "../src/windows_quick_capture.rs"]
mod windows_quick_capture;
#[cfg(any(feature = "windows-owner-session", feature = "p0-local-provider"))]
#[path = "../src/packaged_window.rs"]
mod packaged_window;
#[path = "../src/tray.rs"]
mod tray;
#[cfg(all(debug_assertions, feature = "p0-local-provider"))]
#[path = "../src/windows_activation.rs"]
mod windows_activation;
#[cfg(any(feature = "windows-owner-session", all(debug_assertions, feature = "p0-local-provider")))]
#[path = "../src/windows_capture_shortcut.rs"]
mod windows_capture_shortcut;

use std::{
    thread,
    time::{Duration, Instant},
};
use tauri::Manager;
use tray::{handle_menu, MAIN_WINDOW, QUIT, SHOW, TRAY_ID};

#[cfg(feature = "windows-owner-session")]
fn send_synthetic_shortcut(handle: &tauri::AppHandle) {
    use std::{cell::Cell, ptr};
    use windows_capture_shortcut::{quick_capture, toggle_with, ShortcutStatus};
    use windows_sys::Win32::{
        Foundation::ERROR_HOTKEY_ALREADY_REGISTERED,
        UI::{
            Input::KeyboardAndMouse::{MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, VK_T},
            WindowsAndMessaging::{IsWindow, SendMessageW, WM_HOTKEY},
        },
    };

    let app = handle.clone();
    let (sent, received) = std::sync::mpsc::channel();
    handle
        .run_on_main_thread(move || {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                // Exercise the real message window, callback and WebView. Only the OS
                // chord reservation is simulated, so the desktop's shortcut stays free.
                assert_eq!(
                    toggle_with(
                        quick_capture(app.clone()),
                        |_, _, _| Err(ERROR_HOTKEY_ALREADY_REGISTERED),
                        |_| panic!("not owned")
                    ),
                    ShortcutStatus::Conflict
                );
                let hwnd = Cell::new(ptr::null_mut());
                let modifiers = MOD_CONTROL | MOD_ALT;
                assert_eq!(
                    toggle_with(
                        quick_capture(app.clone()),
                        |window, actual, vk| {
                            assert_eq!(actual, modifiers | MOD_NOREPEAT);
                            assert_eq!(vk, u32::from(VK_T));
                            hwnd.set(window);
                            Ok(())
                        },
                        |_| panic!("not owned")
                    ),
                    ShortcutStatus::Enabled
                );
                let window = hwnd.get();
                assert!(!window.is_null());
                let chord = (u32::from(VK_T) << 16) | modifiers;
                unsafe {
                    SendMessageW(window, WM_HOTKEY, 2, chord as isize);
                    SendMessageW(window, WM_HOTKEY, 1, (chord ^ MOD_ALT) as isize);
                }
                assert!(!app.get_webview_window(MAIN_WINDOW).unwrap().is_visible().unwrap());
                unsafe { SendMessageW(window, WM_HOTKEY, 1, chord as isize) };
                assert_eq!(
                    toggle_with(
                        quick_capture(app),
                        |_, _, _| panic!("already owned"),
                        |owned| owned == window
                    ),
                    ShortcutStatus::Disabled
                );
                assert_eq!(unsafe { IsWindow(window) }, 0);
            }));
            sent.send(result).unwrap();
        })
        .unwrap();
    received
        .recv_timeout(Duration::from_secs(10))
        .unwrap()
        .unwrap();
}

// Run with a disposable WEBVIEW2_USER_DATA_FOLDER and embedded frontend assets.
#[test]
#[ignore = "requires an interactive Windows desktop and a disposable WebView2 profile"]
fn windows_tray_lifecycle() {
    assert!(std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").is_some());
    let builder = tauri::Builder::default();
    #[cfg(any(feature = "windows-owner-session", all(debug_assertions, feature = "p0-local-provider")))]
    let builder = builder
        .manage(windows_quick_capture::CaptureStartup::default())
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("early-capture-test")
                .setup(|app, _| {
                    assert!(app.get_webview_window(MAIN_WINDOW).is_none());
                    handle_menu(app, "tray-quick-capture");
                    handle_menu(app, "tray-quick-capture");
                    Ok(())
                })
                .build(),
        );
    let app = builder
        .any_thread()
        .plugin(tray::plugin())
        .build(tauri::generate_context!())
        .unwrap();
    let handle = app.handle().clone();
    let (ready, wait_ready) = std::sync::mpsc::channel();
    let worker = thread::spawn(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            wait_ready.recv_timeout(Duration::from_secs(15)).unwrap();
            assert!(handle.tray_by_id(TRAY_ID).is_some());
            let window = handle.get_webview_window(MAIN_WINDOW).unwrap();
            #[track_caller]
            fn wait_for(predicate: &dyn Fn() -> bool) {
                let deadline = Instant::now() + Duration::from_secs(5);
                while !predicate() {
                    assert!(Instant::now() < deadline, "window state did not change");
                    thread::sleep(Duration::from_millis(20));
                }
            }

            wait_for(&|| window.is_visible().unwrap());
            window.minimize().unwrap();
            wait_for(&|| window.is_minimized().unwrap());
            assert!(window.is_visible().unwrap());
            handle_menu(&handle, SHOW);
            wait_for(&|| window.is_visible().unwrap() && !window.is_minimized().unwrap());

            window.close().unwrap();
            wait_for(&|| !window.is_visible().unwrap());
            handle_menu(&handle, SHOW);
            wait_for(&|| window.is_visible().unwrap() && !window.is_minimized().unwrap());

            #[cfg(any(feature = "windows-owner-session", all(debug_assertions, feature = "p0-local-provider")))]
            {
                #[cfg(feature = "p0-local-provider")]
                wait_for(&|| development::is_fixture_window(&window));
                #[cfg(feature = "windows-owner-session")]
                {
                    let deadline = Instant::now() + Duration::from_secs(5);
                    loop {
                        let url = window.url().unwrap();
                        if packaged_window::is_trusted_origin(window.label(), &url) { break; }
                        assert!(Instant::now() < deadline, "Fixture did not reach its packaged origin, saw {url}");
                        thread::sleep(Duration::from_millis(20));
                    }
                }
                window
                    .eval(
                        r#"
                    window.addEventListener('klaxon-windows-quick-capture', event => {
                        if (event.detail == null) location.hash = 'capture-received';
                    }, {once: true});
                    location.hash = 'listener-ready';
                "#,
                    )
                    .unwrap();
                wait_for(&|| window.url().unwrap().fragment() == Some("listener-ready"));
                assert!(
                    windows_quick_capture::windows_capture_ready(window.clone(), handle.state())
                        .unwrap()
                );
                assert!(
                    !windows_quick_capture::windows_capture_ready(window.clone(), handle.state())
                        .unwrap()
                );
            }
            window.close().unwrap();
            wait_for(&|| !window.is_visible().unwrap());
            handle_menu(&handle, "tray-quick-capture");
            #[cfg(any(feature = "windows-owner-session", all(debug_assertions, feature = "p0-local-provider")))]
            {
                wait_for(&|| window.is_visible().unwrap() && !window.is_minimized().unwrap());
                wait_for(&|| window.url().unwrap().fragment() == Some("capture-received"));
                window.close().unwrap();
                wait_for(&|| !window.is_visible().unwrap());
            }
            #[cfg(not(any(feature = "windows-owner-session", all(debug_assertions, feature = "p0-local-provider"))))]
            assert!(!window.is_visible().unwrap());
            #[cfg(feature = "windows-owner-session")]
            {
                window.eval(r#"
                    window.shortcutEvents = 0;
                    window.addEventListener('klaxon-windows-quick-capture', event => {
                        if (event.detail == null) window.shortcutEvents++;
                    });
                    location.hash = 'shortcut-ready';
                "#).unwrap();
                wait_for(&|| window.url().unwrap().fragment() == Some("shortcut-ready"));
                send_synthetic_shortcut(&handle);
                wait_for(&|| window.is_visible().unwrap() && !window.is_minimized().unwrap());
                // Evaluation queues after every event sent by the synthetic chord.
                window.eval("location.hash = 'shortcut-total-' + window.shortcutEvents").unwrap();
                wait_for(&|| window.url().unwrap().fragment() == Some("shortcut-total-1"));
            }
            handle_menu(&handle, QUIT);
        }));
        if result.is_err() {
            handle.exit(1);
        }
        result
    });
    let exit_code = app.run_return(move |_, event| {
        if matches!(event, tauri::RunEvent::Ready) {
            let _ = ready.send(());
        }
    });
    assert!(worker.join().unwrap().is_ok());
    assert_eq!(exit_code, 0);
}
