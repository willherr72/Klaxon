use tauri::Url;

#[cfg(not(target_os = "linux"))]
pub(super) const APP_ORIGIN: &str = "http://tauri.localhost";

pub(super) fn is_trusted_origin(label: &str, url: &Url) -> bool {
    #[cfg(target_os = "linux")]
    {
        // Custom schemes can have opaque origins. Match the complete packaged document.
        label == "main" && is_packaged_document(url)
    }
    #[cfg(not(target_os = "linux"))]
    {
        label == "main" && url.origin().ascii_serialization() == APP_ORIGIN
    }
}

#[cfg(target_os = "linux")]
pub(super) fn is_packaged_document(url: &Url) -> bool {
    url.scheme() == "tauri"
        && url.host_str() == Some("localhost")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(url.path(), "/" | "/index.html")
}

#[cfg(any(
    feature = "linux-owner-session",
    feature = "windows-owner-session",
    feature = "android-owner-session"
))]
pub(super) fn open_owner_window(
    app: &mut tauri::App,
    identifier: &str,
    platform: &str,
    origin: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    use tauri::{WebviewUrl, WebviewWindowBuilder};
    let [config] = app.config().app.windows.as_slice() else {
        return Err("Expected one owner window".into());
    };
    if app.config().identifier != identifier
        || config.label != "main"
        || config.create
        || config.use_https_scheme
        || !matches!(config.url, WebviewUrl::App(_))
    {
        return Err("Owner session requires the matching packaged candidate window".into());
    }
    let settings = serde_json::json!({"origin": origin, "platform": platform});
    #[cfg(target_os = "linux")]
    let packaged = "location.protocol === 'tauri:' && location.host === 'localhost' && !new URL(location.href).username && !new URL(location.href).password && ['/', '/index.html'].includes(location.pathname)".to_owned();
    #[cfg(not(target_os = "linux"))]
    let packaged = format!("location.origin === '{APP_ORIGIN}'");
    let window = WebviewWindowBuilder::from_config(app, config)?
        .initialization_script(format!(
            "if (window.top === window && {packaged}) Object.defineProperty(window, '__KLAXON_NATIVE_OWNER_SESSION__', {{value: Object.freeze({settings})}});"
        ))
        .on_navigation(|url| is_trusted_origin("main", url));
    #[cfg(windows)]
    let window = {
        use tauri::Manager;
        // Started by Windows at sign-in, the planner waits in the tray: its page still runs and keeps alerts current.
        let window = window
            .general_autofill_enabled(false)
            .visible(!crate::windows_alerts::started_hidden());
        // WindowConfig's relative WebView directory is based on the window label.
        // Keep the deployment's WebView data under this application's own data root.
        if let Some(directory) = &config.data_directory {
            window.data_directory(app.path().app_local_data_dir()?.join(directory))
        } else {
            window
        }
    };
    #[cfg(target_os = "linux")]
    let window = {
        let window = window.visible(!std::env::args_os().any(|arg| arg == "--background"));
        if crate::linux::waybar_enabled() {
            window.initialization_script(
                "Object.defineProperty(window, '__KLAXON_WAYBAR__', {value:true});",
            )
        } else {
            window
        }
    };
    window.build()?;
    Ok(())
}
