#[cfg(not(test))]
use tauri::{Builder, WebviewWindowBuilder, Wry};
#[cfg(test)]
use tauri::Url;
use tauri::WebviewWindow;

use crate::packaged_window::is_trusted_origin as is_fixture_origin;
#[cfg(not(test))]
use crate::packaged_window::APP_ORIGIN;

#[cfg(any(feature = "p0-hosted-provider", feature = "android-pinned-provider"))]
pub(super) use crate::provider_endpoint;

#[cfg(not(any(feature = "p0-hosted-provider", feature = "android-pinned-provider")))]
pub(super) mod provider_endpoint {
    pub(crate) const ORIGIN: &str = "http://127.0.0.1:3230";

    #[cfg(not(test))]
    use serde_json::Value;

    #[cfg(any(windows, test))]
    pub(crate) fn matches_issuer(issuer: &str) -> bool {
        issuer == format!("{ORIGIN}/components/auth")
    }

    #[cfg(not(test))]
    pub(crate) fn post(request: &Value) -> Result<(u16, Vec<u8>), &'static str> {
        crate::fixture_http::post_mutation(&format!("{ORIGIN}/api/mutation"), request, false)
    }
}

fn window_settings() -> serde_json::Value {
    serde_json::json!({
        "origin": provider_endpoint::ORIGIN,
        "platform": if cfg!(target_os = "android") { "android" } else { "windows" },
        "androidLoopback": cfg!(all(target_os = "android", not(feature = "android-pinned-provider"))),
    })
}

pub(super) fn is_fixture_window(window: &WebviewWindow) -> bool {
    window
        .url()
        .is_ok_and(|url| is_fixture_origin(window.label(), &url))
}

#[cfg(all(windows, not(test)))]
#[tauri::command]
async fn windows_sign_in(
    window: WebviewWindow,
    username: String,
    password: String,
) -> Result<&'static str, &'static str> {
    crate::windows_local_provider::sign_in_with_entered_credentials(window, username, password)
        .await
}

#[cfg(all(windows, not(test)))]
#[tauri::command]
async fn windows_session_owner(window: WebviewWindow) -> Result<String, &'static str> {
    crate::windows_local_provider::with_confirmed_session(window, |_, owner| Ok(owner.to_owned()))
        .await
}

#[cfg(not(test))]
pub(super) fn install(builder: Builder<Wry>) -> Builder<Wry> {
    #[cfg(windows)]
    let builder = crate::windows_local_provider::with_development_provider_state(builder)
        .invoke_handler(|invoke| {
            if invoke.message.command().starts_with("windows_") {
                let handle: fn(tauri::ipc::Invoke<Wry>) -> bool = tauri::generate_handler![
                    windows_sign_in,
                    windows_session_owner,
                    crate::windows_note::windows_open_obsidian_note,
                    crate::windows_quick_capture::windows_capture_ready,
                    crate::windows_pending_capture::windows_pending_capture_read,
                    crate::windows_pending_capture::windows_pending_capture_save,
                    crate::windows_pending_capture::windows_pending_capture_clear,
                ];
                handle(invoke)
            } else {
                crate::windows_local_provider::handle_invoke(invoke)
            }
        });
    #[cfg(target_os = "android")]
    let builder = crate::android_share::install(crate::android_local_provider::install_plugin(
        builder,
        "dev.klaxon.v2.androiddevelopment",
        "DevelopmentProviderPlugin",
    ));
    builder.setup(|app| {
        let config = app.config().app.windows.iter()
            .find(|window| window.label == "main" && !window.create && !window.use_https_scheme)
            .ok_or("Missing native Development window configuration")?;
        #[cfg(target_os = "android")]
        if app.config().identifier != "dev.klaxon.v2.androiddevelopment" {
            return Err("Missing native Development application identifier".into());
        }
        let mut settings = window_settings();
        #[cfg(target_os = "android")]
        {
            if let Some(owner) = option_env!("KLAXON_ANDROID_FIXTURE_OWNER") {
                settings["userId"] = serde_json::json!(owner);
            } else {
                settings["interactiveSignIn"] = serde_json::Value::Bool(true);
            }
        }
        #[cfg(windows)]
        let interactive_sign_in = {
            let (owner, interactive) = crate::windows_local_provider::development_settings(app.handle())?;
            if let Some(owner) = owner {
                settings["userId"] = serde_json::Value::String(owner);
            }
            settings["interactiveSignIn"] = serde_json::Value::Bool(interactive);
            interactive
        };
        #[cfg(windows)]
        let config = &{
            let mut window = config.clone();
            if let Some(url) = crate::windows_activation::cold_url(std::env::args_os().skip(1)) {
                window.url = url;
            }
            window
        };
        let window = WebviewWindowBuilder::from_config(app, config)?
            .initialization_script(format!(
                "if (location.origin === '{APP_ORIGIN}') Object.defineProperty(window, '__KLAXON_NATIVE_DEVELOPMENT__', {{value: Object.freeze({settings})}});"
            ))
            .on_navigation(|url| is_fixture_origin("main", url));
        #[cfg(windows)]
        let window = if interactive_sign_in { window.general_autofill_enabled(false) } else { window };
        window.build()?;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_the_packaged_main_window_and_exact_build_issuer() {
        let packaged = Url::parse("http://tauri.localhost/index.html").unwrap();
        assert!(is_fixture_origin("main", &packaged));
        assert!(!is_fixture_origin("other", &packaged));
        let origin = provider_endpoint::ORIGIN;
        assert_eq!(window_settings()["origin"], origin);
        assert!(!is_fixture_origin("main", &Url::parse(origin).unwrap()));
        assert!(provider_endpoint::matches_issuer(&format!("{origin}/components/auth")));
        assert!(!provider_endpoint::matches_issuer(&format!("{origin}/components/auth/")));
        assert!(!provider_endpoint::matches_issuer(
            "http://localhost:3230/components/auth"
        ));
    }

    #[cfg(feature = "p0-hosted-provider")]
    #[test]
    fn pinned_native_mutation_issuer_and_webview_use_the_same_build_input() {
        let pin = env!("KLAXON_P0_HOSTED_ORIGIN");
        assert_eq!(window_settings(), serde_json::json!({"origin": pin, "platform": "windows", "androidLoopback": false}));
        assert!(!provider_endpoint::matches_issuer("http://127.0.0.1:3230/components/auth"));
        let other = if pin == "https://a.convex.cloud" {
            "https://b.convex.cloud"
        } else {
            "https://a.convex.cloud"
        };
        assert!(!provider_endpoint::matches_issuer(&format!("{other}/components/auth")));
        // The test transport asserts URL and HTTPS policy without opening a socket.
        assert_eq!(provider_endpoint::post(&serde_json::Value::Null), Ok((204, vec![])));
    }
}
