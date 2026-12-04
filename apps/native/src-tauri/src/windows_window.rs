use tauri::WebviewWindow;

/// The Planner window has no title bar, so the planner draws minimize, maximize and close itself and asks for them
/// here. Every action answers with whether the window is maximized afterwards, which picks the middle button's icon.
#[tauri::command]
pub(super) fn windows_window(window: WebviewWindow, action: String) -> Result<bool, &'static str> {
    if !crate::windows_quick_capture::is_activation_window(&window) {
        return Err("unavailable");
    }
    let maximized = window.is_maximized().map_err(|_| "unavailable")?;
    let done = match action.as_str() {
        "state" => return Ok(maximized),
        "minimize" => window.minimize().map(|()| maximized),
        "maximize" if maximized => window.unmaximize().map(|()| false),
        "maximize" => window.maximize().map(|()| true),
        // The tray answers a close request by hiding the window, as it did for the title bar's own button.
        "close" => window.close().map(|()| maximized),
        _ => return Err("unavailable"),
    };
    done.map_err(|_| "unavailable")
}
