use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    plugin::{Builder, TauriPlugin},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, WebviewWindow, WindowEvent, Wry,
};

#[cfg(any(feature = "linux-owner-session", feature = "windows-owner-session", all(debug_assertions, feature = "p0-local-provider")))]
const QUICK_CAPTURE: &str = "tray-quick-capture";
#[cfg(any(feature = "windows-owner-session", all(debug_assertions, feature = "p0-local-provider")))]
const TOGGLE_SHORTCUT: &str = "tray-toggle-capture-shortcut";
pub(super) const TRAY_ID: &str = "klaxon-v2-tray";
pub(super) const MAIN_WINDOW: &str = "main";
pub(super) const SHOW: &str = "tray-show";
pub(super) const QUIT: &str = "tray-quit";

pub(super) fn plugin() -> TauriPlugin<Wry> {
    Builder::new("desktop-tray")
        .setup(|app, _| {
            let show = MenuItem::with_id(app, SHOW, "Open Klaxon", true, None::<&str>)?;
            let separator = PredefinedMenuItem::separator(app)?;
            let quit = MenuItem::with_id(app, QUIT, "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &separator, &quit])?;
            #[cfg(any(feature = "linux-owner-session", feature = "windows-owner-session", all(debug_assertions, feature = "p0-local-provider")))]
            menu.insert(
                &MenuItem::with_id(app, QUICK_CAPTURE, "Quick capture", true, None::<&str>)?,
                1,
            )?;
            #[cfg(any(feature = "windows-owner-session", all(debug_assertions, feature = "p0-local-provider")))]
            let shortcut = {
                let item = MenuItem::with_id(
                    app,
                    TOGGLE_SHORTCUT,
                    shortcut_label(crate::windows_capture_shortcut::ShortcutStatus::Disabled),
                    true,
                    None::<&str>,
                )?;
                menu.insert(&item, 2)?;
                item
            };
            let icon = app
                .default_window_icon()
                .ok_or("Missing Klaxon window icon")?;

            TrayIconBuilder::with_id(TRAY_ID)
                .tooltip(app.package_info().name.clone())
                .icon(icon.clone())
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, event| {
                    #[cfg(any(feature = "windows-owner-session", all(debug_assertions, feature = "p0-local-provider")))]
                    if event.id.as_ref() == TOGGLE_SHORTCUT {
                        let item = shortcut.clone();
                        if crate::windows_capture_shortcut::toggle(app, move |status| {
                            let _ = item.set_text(shortcut_label(status));
                        })
                        .is_err()
                        {
                            let _ = shortcut.set_text("Ctrl+Alt+T change failed (retry)");
                        }
                        return;
                    }
                    handle_menu(app, event.id.as_ref());
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main(tray.app_handle());
                    }
                })
                .build(app)?;
            Ok(())
        })
        .on_event(|app, event| {
            #[cfg(any(feature = "windows-owner-session", all(debug_assertions, feature = "p0-local-provider")))]
            if matches!(event, tauri::RunEvent::Exit) {
                crate::windows_capture_shortcut::shutdown_on_main_thread();
            }
            #[cfg(target_os = "linux")]
            if matches!(event, tauri::RunEvent::Exit) {
                crate::linux::clear_waybar();
            }
            if let tauri::RunEvent::WindowEvent {
                label,
                event: WindowEvent::CloseRequested { api, .. },
                ..
            } = event
            {
                if label == MAIN_WINDOW {
                    if let Some(window) = app.get_webview_window(label) {
                        if window.hide().is_ok() {
                            api.prevent_close();
                        }
                    }
                }
            }
        })
        .build()
}

#[cfg(any(feature = "windows-owner-session", all(debug_assertions, feature = "p0-local-provider")))]
fn shortcut_label(status: crate::windows_capture_shortcut::ShortcutStatus) -> &'static str {
    use crate::windows_capture_shortcut::ShortcutStatus::*;
    match status {
        Disabled => "Enable Ctrl+Alt+T for quick capture",
        Enabled => "Disable Ctrl+Alt+T for quick capture",
        Conflict => "Ctrl+Alt+T is already in use (retry)",
        EnableFailed => "Could not enable Ctrl+Alt+T (retry)",
        DisableFailed => "Could not disable Ctrl+Alt+T (retry)",
    }
}

pub(super) fn handle_menu(app: &AppHandle, id: &str) {
    match id {
        SHOW => {
            show_main(app);
        }
        #[cfg(any(feature = "linux-owner-session", feature = "windows-owner-session", all(debug_assertions, feature = "p0-local-provider")))]
        QUICK_CAPTURE => crate::desktop_quick_capture::activate(app),
        QUIT => app.exit(0),
        _ => {}
    }
}

pub(super) fn show_main(app: &AppHandle) -> Option<WebviewWindow> {
    let window = app.get_webview_window(MAIN_WINDOW)?;
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
    Some(window)
}
