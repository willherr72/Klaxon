use crate::desktop_quick_capture::{self, CaptureStartup};
use std::{ffi::OsStr, sync::Mutex};
use tauri::{Manager, State, WebviewWindow};

#[derive(Debug, PartialEq)]
enum Activation {
    QuickCapture,
    TaskLink(String),
}

fn link_prefix() -> &'static str {
    #[cfg(target_os = "linux")]
    {
        env!("KLAXON_LINUX_LINK_PREFIX")
    }
    #[cfg(windows)]
    {
        env!("KLAXON_WINDOWS_OWNER_LINK_PREFIX")
    }
}

fn component_literal(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte)
}

fn hex(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

// Match the renderer's encodeURIComponent spelling and its public ID limits.
fn valid_component(encoded: &str) -> bool {
    let mut bytes = encoded.bytes();
    let mut decoded = Vec::with_capacity(encoded.len());
    while let Some(byte) = bytes.next() {
        if component_literal(byte) {
            decoded.push(byte);
        } else if byte == b'%' {
            let (Some(high), Some(low)) = (bytes.next().and_then(hex), bytes.next().and_then(hex))
            else {
                return false;
            };
            let value = (high << 4) | low;
            if component_literal(value) {
                return false;
            }
            decoded.push(value);
        } else {
            return false;
        }
    }
    std::str::from_utf8(&decoded).is_ok_and(|id| {
        (1..=128).contains(&id.encode_utf16().count())
            && !id.chars().any(|c| {
                c.is_ascii_control() || c == '\u{feff}' || (c != '\u{0085}' && c.is_whitespace())
            })
    })
}

fn activation(args: impl IntoIterator<Item = impl AsRef<OsStr>>) -> Option<Activation> {
    let mut args = args.into_iter();
    let first = args.next()?;
    let arg = first.as_ref().to_str()?;
    if args.next().is_some() {
        return None;
    }
    if arg == "--quick-capture" {
        return Some(Activation::QuickCapture);
    }
    if arg.len() > 2400 {
        return None;
    }
    let (workspace, task) = arg.strip_prefix(link_prefix())?.split_once('/')?;
    (valid_component(workspace) && valid_component(task))
        .then(|| Activation::TaskLink(arg.to_owned()))
}

#[derive(Default)]
pub(super) struct TaskLinks {
    ready: bool,
    pending: Option<String>,
}

impl TaskLinks {
    fn receive(&mut self, uri: String) -> Option<String> {
        if self.ready {
            return Some(uri);
        }
        self.pending = Some(uri);
        None
    }

    fn take(&mut self) -> Option<String> {
        self.ready = true;
        self.pending.take()
    }
}

#[cfg_attr(windows, tauri::command)]
#[cfg_attr(target_os = "linux", tauri::command(rename = "linux_take_task_link"))]
pub(super) fn windows_take_task_link(
    window: WebviewWindow,
    links: State<'_, Mutex<TaskLinks>>,
) -> Result<Option<String>, &'static str> {
    if !desktop_quick_capture::is_activation_window(&window) {
        return Err("unavailable");
    }
    Ok(links.lock().map_err(|_| "unavailable")?.take())
}

pub(super) fn install(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    let capture = CaptureStartup::default();
    let mut links = TaskLinks::default();
    let args = std::env::args_os().skip(1);
    #[cfg(target_os = "linux")]
    let args = args.filter(|arg| arg != "--waybar");
    match activation(args) {
        Some(Activation::QuickCapture) => {
            capture.dispatch_or_remember();
        }
        Some(Activation::TaskLink(uri)) => {
            links.receive(uri);
        }
        None => {}
    }
    builder
        .manage(capture)
        .manage(Mutex::new(links))
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            #[cfg(target_os = "linux")]
            if args.get(1).is_some_and(|arg| arg == "--background") {
                return;
            }
            let args = args.iter().skip(1);
            #[cfg(target_os = "linux")]
            let args = args.filter(|arg| arg.as_str() != "--waybar");
            match activation(args) {
                Some(Activation::QuickCapture) => desktop_quick_capture::activate(app),
                Some(Activation::TaskLink(uri)) => {
                    let links = app.state::<Mutex<TaskLinks>>();
                    let deliver = links.lock().ok().and_then(|mut links| links.receive(uri));
                    let window = crate::tray::show_main(app);
                    if let (Some(window), Some(uri)) = (window, deliver) {
                        if desktop_quick_capture::is_activation_window(&window) {
                            let detail = serde_json::Value::String(uri);
                            let _ = window.eval(format!("window.dispatchEvent(new CustomEvent('klaxon-windows-task-link', {{detail:{detail}}}))"));
                        }
                    }
                }
                None => { crate::tray::show_main(app); }
            }
        }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_one_exact_candidate_argument() {
        let uri = format!("{}a/b", link_prefix());
        let slug = env!("KLAXON_PLANNER_ORIGIN")
            .strip_prefix("https://")
            .unwrap()
            .strip_suffix(".convex.cloud")
            .unwrap();
        let other_package = if env!("KLAXON_PLANNER_SIDE_BY_SIDE") == "true" {
            format!("klaxon-v2-{slug}://task/a/b")
        } else {
            format!("klaxon-planner-{slug}://task/a/b")
        };
        assert_eq!(activation([other_package]), None);
        assert_eq!(
            activation(["--quick-capture"]),
            Some(Activation::QuickCapture)
        );
        assert_eq!(activation([&uri]), Some(Activation::TaskLink(uri.clone())));
        for args in [
            vec![],
            vec!["--quick-capture", "text"],
            vec!["--quick-capture=body"],
            vec!["klaxon-dev://task/a/b"],
            vec!["klaxon://task/a/b"],
            vec!["klaxon-v2-wrong-origin://task/a/b"],
            vec![&uri, "--quick-capture"],
        ] {
            assert_eq!(activation(args), None);
        }
    }

    #[test]
    fn matches_canonical_javascript_public_id_encoding() {
        let prefix = link_prefix();
        for path in [
            "a/b",
            "a/.",
            "../b",
            "a-_!~*'()/b%2F%23%3F%25",
            "%C3%A9/%F0%9F%94%94",
            "a/%C2%85",
        ] {
            let uri = format!("{prefix}{path}");
            assert_eq!(activation([&uri]), Some(Activation::TaskLink(uri.clone())));
        }
        for path in [
            "a",
            "/b",
            "a/",
            "a/b/c",
            "a/b?",
            "a/#",
            "a/%",
            "a/%2f",
            "a/%FF",
            "a/%C0%AF",
            "a/%ED%A0%80",
            "a/%27",
            "a/%41",
            "a/%7F",
            "a/%20",
            "a/%00",
            "a/%C2%A0",
            "a/%EF%BB%BF",
            "a/b c",
            "é/b",
            "a/b+c",
        ] {
            assert_eq!(activation([format!("{prefix}{path}")]), None, "{path}");
        }
        let bells = "%F0%9F%94%94".repeat(64);
        assert!(activation([format!("{prefix}{bells}/{bells}")]).is_some());
        assert!(activation([format!("{prefix}a/{bells}x")]).is_none());
        assert!(activation([format!("{prefix}{}/b", "a".repeat(129))]).is_none());
    }

    #[test]
    fn takes_only_the_latest_early_link_then_delivers_without_replay() {
        let mut links = TaskLinks::default();
        assert_eq!(links.receive("cold".into()), None);
        assert_eq!(links.receive("newer".into()), None);
        assert_eq!(links.take().as_deref(), Some("newer"));
        assert_eq!(links.take(), None);
        assert_eq!(links.receive("warm".into()).as_deref(), Some("warm"));
        assert_eq!(links.take(), None);
        let mut empty = TaskLinks::default();
        assert_eq!(empty.take(), None);
        assert_eq!(empty.receive("warm".into()).as_deref(), Some("warm"));
    }
}
