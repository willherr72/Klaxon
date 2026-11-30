use crate::{
    provider_endpoint::{matches_issuer, post},
    refresh_response::{self, Grant},
    windows_store::{Record, SessionId, SignOutState, Slot},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    env,
    ffi::OsString,
    fs, io,
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{Builder, Manager, WebviewWindow, Wry};
use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;

#[cfg(not(feature = "p0-hosted-provider"))]
const ENTROPY: &[u8] = b"dev.klaxon.p0localprovider/session-v1/packaged";
#[cfg(feature = "p0-hosted-provider")]
const ENTROPY: &[u8] = concat!(
    "dev.klaxon.p0hostedprovider/session-v1/packaged/",
    env!("KLAXON_P0_HOSTED_ORIGIN")
)
.as_bytes();
const SIGN_IN_SUCCESS: &str = "fixture-ready";
const UNAVAILABLE: &str = "unavailable";
const RETRY: &str = "retry-required";
const SIGNED_OUT: &str = "signed-out";
const DEVELOPMENT_ENTROPY: &[u8] = b"dev.klaxon.v2.development/session-v1";
const DEVELOPMENT_LOOPBACK: &str = "http://127.0.0.1:3230";

// Session lifecycle shared by the Development shell and the Windows owner bridge.
include!("windows_local_provider/session.rs");

fn checked_dir(directory: &Path) -> Option<()> {
    let metadata = directory.symlink_metadata().ok()?;
    if !metadata.is_dir() || is_reparse_point(&metadata) {
        return None;
    }
    Some(())
}

fn valid_run(run: &str) -> bool {
    run.strip_prefix("klaxon-p0-session-")
        .is_some_and(|suffix| {
            suffix.len() == 6 && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())
        })
}

fn slot_path(root: &Path, run: &str) -> Option<PathBuf> {
    if !valid_run(run) {
        return None;
    }
    let directory = root.join(run);
    checked_dir(&directory)?;
    Some(directory.join("packaged.bin"))
}

fn standalone_entropy(origin: &'static str) -> &'static [u8] {
    if origin == DEVELOPMENT_LOOPBACK {
        DEVELOPMENT_ENTROPY
    } else {
        origin.as_bytes()
    }
}

fn lock_slot<'a>(path: &'a Path, selected_owner: Option<&str>) -> Result<Slot<'a>, &'static str> {
    let entropy = if selected_owner.is_some() {
        ENTROPY
    } else {
        standalone_entropy(crate::provider_endpoint::ORIGIN)
    };
    checked_slot(path, entropy)
}

struct Credentials {
    username: String,
    password: String,
}

enum Profile {
    Selected { run: String, owner: String },
    Development { local_app_data: PathBuf },
}

impl Profile {
    fn owner(&self) -> Option<&str> {
        match self {
            Self::Selected { owner, .. } => Some(owner),
            Self::Development { .. } => None,
        }
    }

    fn path(&self, origin: &str) -> Result<PathBuf, &'static str> {
        match self {
            Self::Selected { run, .. } => slot_path(&env::temp_dir(), run).ok_or(UNAVAILABLE),
            Self::Development { local_app_data } => {
                checked_dir(local_app_data).ok_or(UNAVAILABLE)?;
                let mut directory = local_app_data.join("dev.klaxon.v2.development");
                if origin != DEVELOPMENT_LOOPBACK {
                    let slug = crate::hosted_origin::deployment_slug(origin)
                        .filter(|slug| slug.len() <= 63)
                        .ok_or(UNAVAILABLE)?;
                    directory = local_app_data.join(format!("dev.klaxon.v2.development-{slug}"));
                }
                match fs::create_dir(&directory) {
                    Ok(()) => (),
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
                    Err(_) => return Err(UNAVAILABLE),
                }
                checked_dir(&directory).ok_or(UNAVAILABLE)?;
                Ok(directory.join("session.bin"))
            }
        }
    }
}

struct Launch {
    profile: Profile,
    credentials: Option<Credentials>,
}

impl Launch {
    fn capture(development: bool) -> Result<Self, &'static str> {
        let fields = [
            "KLAXON_P0_SESSION_RUN",
            "KLAXON_P0_LOCAL_OWNER_ID",
            "KLAXON_P0_LOCAL_USER",
            "KLAXON_P0_LOCAL_PASSWORD",
        ]
        .map(env::var_os);
        // Capture before starting the WebView so its subprocesses don't inherit the inputs.
        env::remove_var("KLAXON_P0_LOCAL_USER");
        env::remove_var("KLAXON_P0_LOCAL_PASSWORD");
        Self::from_fields(
            development.then_some(crate::provider_endpoint::ORIGIN),
            fields,
            env::var_os("LOCALAPPDATA"),
        )
    }

    fn from_fields(
        development_origin: Option<&str>,
        fields: [Option<OsString>; 4],
        local_app_data: Option<OsString>,
    ) -> Result<Self, &'static str> {
        if development_origin.is_some() && fields.iter().all(Option::is_none) {
            let local_app_data = PathBuf::from(local_app_data.ok_or(UNAVAILABLE)?);
            if !local_app_data.is_absolute() {
                return Err(UNAVAILABLE);
            }
            return Ok(Self {
                profile: Profile::Development { local_app_data },
                credentials: None,
            });
        }
        // Environment-selected fixture slots are shared across builds.
        if development_origin.is_some_and(|origin| origin != DEVELOPMENT_LOOPBACK) {
            return Err(UNAVAILABLE);
        }
        let field = |value: OsString| {
            value
                .into_string()
                .ok()
                .filter(|value| nonempty(value))
                .ok_or(UNAVAILABLE)
        };
        let [Some(run), Some(owner), username, password] = fields else {
            return Err(UNAVAILABLE);
        };
        let run = field(run)?;
        let owner = field(owner)?;
        if !valid_run(&run) {
            return Err(UNAVAILABLE);
        }
        let credentials = match (username, password) {
            (None, None) => None,
            (Some(username), Some(password)) => Some(Credentials {
                username: field(username)?,
                password: field(password)?,
            }),
            _ => return Err(UNAVAILABLE),
        };
        Ok(Self {
            profile: Profile::Selected { run, owner },
            credentials,
        })
    }
}

struct Runtime {
    provider: Mutex<Provider>,
    launch: Result<Launch, &'static str>,
}

async fn run_command<T: Send + 'static>(
    window: WebviewWindow,
    operation: impl FnOnce(&mut Provider, &Path, Option<&str>, Option<&Credentials>) -> Result<T, &'static str>
        + Send
        + 'static,
) -> Result<T, &'static str> {
    // Hold the state and slot locks across provider calls on a blocking worker.
    tauri::async_runtime::spawn_blocking(move || {
        if !crate::is_fixture_window(&window) {
            return Err(UNAVAILABLE);
        }
        let runtime = window.state::<Runtime>();
        let launch = runtime.launch.as_ref().map_err(|_| UNAVAILABLE)?;
        let path = launch.profile.path(crate::provider_endpoint::ORIGIN)?;
        let mut provider = runtime.provider.lock().map_err(|_| UNAVAILABLE)?;
        operation(
            &mut provider,
            &path,
            launch.profile.owner(),
            launch.credentials.as_ref(),
        )
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
async fn local_sign_in(window: WebviewWindow) -> Result<&'static str, &'static str> {
    run_command(window, |provider, path, owner, credentials| {
        let credentials = credentials.ok_or(UNAVAILABLE)?;
        provider.sign_in(
            path,
            owner,
            json!({"username": credentials.username, "password": credentials.password}),
            post,
        )
    })
    .await
}

// Available only to the packaged Windows Development shell's explicit sign-in command.
#[allow(dead_code)]
pub(super) async fn sign_in_with_entered_credentials(
    window: WebviewWindow,
    username: String,
    password: String,
) -> Result<&'static str, &'static str> {
    run_command(window, move |provider, path, owner, credentials| {
        if credentials.is_some() || !nonempty(&username) || !nonempty(&password) {
            return Err(UNAVAILABLE);
        }
        let mut args = json!({"username": username, "password": password});
        if let Some(owner) = owner {
            args["expectedOwner"] = json!(owner);
        }
        provider.sign_in(path, owner, args, post)
    })
    .await
}

#[allow(dead_code)]
pub(super) fn development_settings(
    app: &tauri::AppHandle,
) -> Result<(Option<String>, bool), &'static str> {
    let runtime = app.state::<Runtime>();
    let launch = runtime.launch.as_ref().map_err(|_| UNAVAILABLE)?;
    launch.profile.path(crate::provider_endpoint::ORIGIN)?;
    Ok((
        launch.profile.owner().map(str::to_owned),
        launch.credentials.is_none(),
    ))
}

#[tauri::command]
async fn local_resume(window: WebviewWindow) -> Result<&'static str, &'static str> {
    run_command(window, |provider, path, owner, _| {
        provider.resume(path, owner, post)
    })
    .await
}

#[tauri::command]
async fn local_access(window: WebviewWindow, force_refresh: bool) -> Result<String, &'static str> {
    run_command(window, move |provider, path, owner, _| {
        provider.access(path, owner, force_refresh, post)
    })
    .await
}

#[tauri::command]
async fn local_revoke(window: WebviewWindow) -> Result<&'static str, &'static str> {
    run_command(window, |provider, path, owner, _| {
        provider.revoke(path, owner, post)
    })
    .await
}

// Used by the packaged Windows Development shell that shares this provider.
#[allow(dead_code)]
pub(super) async fn with_confirmed_session<T: Send + 'static>(
    window: WebviewWindow,
    operation: impl FnOnce(&Path, &str) -> Result<T, &'static str> + Send + 'static,
) -> Result<T, &'static str> {
    run_command(window, move |provider, path, owner, _| {
        provider.with_confirmed_grant(path, owner, |confirmed| operation(path, confirmed))
    })
    .await
}

#[allow(dead_code)]
pub(super) fn with_provider_state(builder: Builder<Wry>) -> Builder<Wry> {
    manage_provider(builder, false)
}

#[allow(dead_code)]
pub(super) fn with_development_provider_state(builder: Builder<Wry>) -> Builder<Wry> {
    manage_provider(builder, true)
}

fn manage_provider(builder: Builder<Wry>, development: bool) -> Builder<Wry> {
    builder.manage(Runtime {
        provider: Mutex::new(Provider::default()),
        launch: Launch::capture(development),
    })
}

pub(super) fn handle_invoke(invoke: tauri::ipc::Invoke<Wry>) -> bool {
    let handler: fn(tauri::ipc::Invoke<Wry>) -> bool = tauri::generate_handler![
        local_sign_in,
        local_resume,
        local_access,
        local_revoke,
        #[cfg(feature = "p0-hosted-provider")]
        crate::provider_endpoint::local_provider_origin,
    ];
    handler(invoke)
}

#[cfg(test)]
mod tests;
