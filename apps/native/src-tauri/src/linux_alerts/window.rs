//! Use a layer surface on Hyprland so a reminder never takes a tile or moves the user's work.
use super::{Request, Shared, UNAVAILABLE};
use crate::{
    alert_plan::Level,
    desktop_alert::{MARGIN, NORMAL_SIZE, QUIET_SIZE},
    packaged_window::is_packaged_document,
};
use gtk::prelude::*;
use gtk_layer_shell::{Edge, KeyboardMode, Layer, LayerShell};
use tauri::{AppHandle, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

pub(super) fn create(app: &AppHandle, label: &str, level: Level) -> tauri::Result<()> {
    let urgent = level == Level::Urgent;
    let (width, height) = if level == Level::Quiet { QUIET_SIZE } else { NORMAL_SIZE };
    let window = WebviewWindowBuilder::new(app, label, WebviewUrl::App("/index.html".into()))
        .title(if urgent { "Urgent reminder" } else { "Reminder" })
        .inner_size(width, height)
        .decorations(false)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .always_on_top(true)
        .focused(urgent)
        .skip_taskbar(true)
        .visible(false)
        .on_navigation(is_packaged_document)
        .build()?;
    let tx = app.state::<Shared>().0.clone();
    let label = label.to_owned();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            let _ = tx.send(Request::Closed(label.clone()));
        }
    });
    Ok(())
}

// Wait for the packaged page to ask for its contents before showing a full-screen window.
pub(super) fn show(window: WebviewWindow, level: Level) -> Result<(), &'static str> {
    let (tx, rx) = std::sync::mpsc::channel();
    let handle = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = tx.send(position(&handle, level));
        })
        .map_err(|_| UNAVAILABLE)?;
    rx.recv().map_err(|_| UNAVAILABLE)?.map_err(|_| UNAVAILABLE)
}

fn position(window: &WebviewWindow, level: Level) -> tauri::Result<()> {
    let surface = window.gtk_window()?;
    let urgent = level == Level::Urgent;
    surface.set_focus_on_map(urgent);
    if gtk_layer_shell::is_supported() {
        surface.init_layer_shell();
        surface.set_namespace("klaxon-reminder");
        surface.set_layer(Layer::Overlay);
        surface.set_keyboard_mode(if urgent {
            KeyboardMode::Exclusive
        } else {
            KeyboardMode::OnDemand
        });
        for edge in [Edge::Top, Edge::Right, Edge::Bottom, Edge::Left] {
            surface.set_anchor(edge, urgent || matches!(edge, Edge::Top | Edge::Right));
        }
        if urgent {
            surface.set_exclusive_zone(-1);
        } else {
            for edge in [Edge::Top, Edge::Right] {
                surface.set_layer_shell_margin(edge, MARGIN as i32);
            }
            let (w, h) = if level == Level::Quiet { QUIET_SIZE } else { NORMAL_SIZE };
            surface.set_size_request(w as i32, h as i32);
        }
    } else if urgent {
        window.set_fullscreen(true)?;
    } else {
        // X11 (including the AppImage) positions the floating card itself.
        surface.set_type_hint(gtk::gdk::WindowTypeHint::Notification);
        let main = window.app_handle().get_webview_window(crate::tray::MAIN_WINDOW);
        if let Some(screen) = main
            .and_then(|main| main.current_monitor().ok().flatten())
            .or(window.primary_monitor()?)
        {
            let area = screen.work_area();
            let width = if level == Level::Quiet {
                QUIET_SIZE.0
            } else {
                NORMAL_SIZE.0
            };
            let right = f64::from(area.size.width) - (width + MARGIN) * screen.scale_factor();
            window.set_position(PhysicalPosition::new(
                f64::from(area.position.x) + right.max(0.0),
                f64::from(area.position.y) + MARGIN * screen.scale_factor(),
            ))?;
        }
    }
    window.show()?;
    Ok(())
}
