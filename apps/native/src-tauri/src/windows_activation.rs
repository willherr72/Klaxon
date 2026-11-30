use std::ffi::OsString;
#[cfg(not(test))]
use std::{
    env,
    hash::{DefaultHasher, Hash, Hasher},
};
use tauri::{AppHandle, WebviewUrl};
#[cfg(not(test))]
use tauri::{Builder, Context, Wry};

#[cfg(all(not(test), not(feature = "p0-hosted-provider")))]
const IDENTIFIER: &str = "dev.klaxon.v2.development";
#[cfg(all(not(test), feature = "p0-hosted-provider"))]
const IDENTIFIER: &str = env!("KLAXON_WINDOWS_DEVELOPMENT_IDENTIFIER");

pub(super) enum Activation {
    TaskLink(String),
    QuickCapture,
}

fn activation_argument(mut args: impl Iterator<Item = OsString>) -> Option<Activation> {
    let arg = args.next()?.into_string().ok()?;
    if args.next().is_some() {
        return None;
    }
    match arg.as_str() {
        "--quick-capture" => Some(Activation::QuickCapture),
        uri if uri.len() <= 2400 && uri.starts_with("klaxon-dev://task/") => {
            Some(Activation::TaskLink(arg))
        }
        _ => None,
    }
}

pub(super) fn cold_url(args: impl Iterator<Item = OsString>) -> Option<WebviewUrl> {
    let fragment = match activation_argument(args)? {
        Activation::TaskLink(uri) => form_urlencoded::Serializer::new(String::new())
            .append_pair("taskLink", &uri)
            .finish(),
        Activation::QuickCapture => "quickCapture=1".to_owned(),
    };
    Some(WebviewUrl::App(format!("#{fragment}").into()))
}

pub(super) fn activate(app: &AppHandle, activation: Option<Activation>) {
    if matches!(activation, Some(Activation::QuickCapture)) {
        crate::windows_quick_capture::activate(app);
    } else if let (Some(window), Some(Activation::TaskLink(uri))) =
        (crate::tray::show_main(app), activation)
    {
        if crate::development::is_fixture_window(&window) {
            let detail = serde_json::Value::String(uri);
            let _ = window.eval(format!("window.dispatchEvent(new CustomEvent('klaxon-windows-task-link', {{detail:{detail}}}))"));
        }
    }
}

#[cfg(not(test))]
pub(super) fn install(
    builder: Builder<Wry>,
    mut context: Context<Wry>,
) -> (Builder<Wry>, Context<Wry>) {
    assert_eq!(
        context.config().identifier,
        IDENTIFIER,
        "Expected Windows Development configuration"
    );
    // The Windows plugin names its mutex and message window from the app identifier.
    // Separate fixture runs must never redirect launches to another profile or session slot.
    let profile = env::var_os("WEBVIEW2_USER_DATA_FOLDER");
    let run = env::var_os("KLAXON_P0_SESSION_RUN");
    if profile.is_some() || run.is_some() {
        let mut scope = DefaultHasher::new();
        (
            env::temp_dir(),
            env::var_os("LOCALAPPDATA"),
            profile,
            run,
            env::var_os("KLAXON_P0_LOCAL_OWNER_ID"),
        )
            .hash(&mut scope);
        context.config_mut().identifier = format!("{IDENTIFIER}.{:016x}", scope.finish());
    }

    let plugin = tauri_plugin_single_instance::init(|app, args, _cwd| {
        activate(
            app,
            activation_argument(args.into_iter().skip(1).map(OsString::from)),
        );
    });
    (
        builder
            .manage(crate::windows_quick_capture::CaptureStartup::default())
            .plugin(plugin),
        context,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_the_standalone_quick_capture_switch() {
        let url = |args: Vec<&str>| match cold_url(args.into_iter().map(OsString::from)) {
            Some(WebviewUrl::App(path)) => Some(path),
            None => None,
            _ => panic!("expected a packaged URL"),
        };
        assert_eq!(
            url(vec!["--quick-capture"]).unwrap().to_str(),
            Some("#quickCapture=1")
        );
        assert_eq!(
            url(vec!["klaxon-dev://task/a?b=c"]).unwrap().to_str(),
            Some("#taskLink=klaxon-dev%3A%2F%2Ftask%2Fa%3Fb%3Dc")
        );
        for args in [
            vec![],
            vec!["--quick-capture=some text"],
            vec!["--QUICK-CAPTURE"],
            vec!["--quick-capture", "text"],
            vec!["klaxon-dev://task/abc", "--quick-capture"],
        ] {
            assert!(url(args).is_none());
        }
    }
}
