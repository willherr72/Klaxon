use crate::{
    packaged_window::{is_trusted_origin, open_owner_window},
    refresh_response::{self, Grant},
    windows_store::{Record, SessionId, SignOutState, Slot},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs, io,
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{Builder, Manager, WebviewWindow, Wry};
use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;

#[path = "../../../../spikes/p0/native/src-tauri/src/provider_http.rs"]
mod provider_http;
#[path = "../../../../spikes/p0/native/src-tauri/src/provider_tls.rs"]
mod provider_tls;

const ORIGIN: &str = env!("KLAXON_PLANNER_ORIGIN");
const IDENTIFIER: &str = env!("KLAXON_WINDOWS_OWNER_IDENTIFIER");
const ENTROPY: &[u8] = concat!(
    env!("KLAXON_WINDOWS_OWNER_IDENTIFIER"),
    "/owner-session-v1/",
    env!("KLAXON_PLANNER_ORIGIN")
)
.as_bytes();
const SIGN_IN_SUCCESS: &str = "authenticated";
const UNAVAILABLE: &str = "unavailable";
const RETRY: &str = "retry-required";
const SIGNED_OUT: &str = "signed-out";

include!("../../../../spikes/p0/native/src-tauri/src/windows_local_provider/session.rs");

fn matches_issuer(issuer: &str) -> bool {
    issuer == concat!(env!("KLAXON_PLANNER_ORIGIN"), "/components/auth")
}

fn post(request: &Value) -> Reply {
    provider_http::post_mutation(
        concat!(env!("KLAXON_PLANNER_ORIGIN"), "/api/mutation"),
        request,
        true,
        provider_tls::configure,
    )
}

fn lock_slot<'a>(path: &'a Path, selected_owner: Option<&str>) -> Result<Slot<'a>, &'static str> {
    if selected_owner.is_some() {
        return Err(UNAVAILABLE);
    }
    checked_slot(path, ENTROPY)
}

fn session_path(app_data: &Path, create: bool) -> Result<PathBuf, &'static str> {
    let directory = app_data.join(env!("KLAXON_WINDOWS_OWNER_SESSION_DIR"));
    for dir in [app_data, &directory] {
        if create {
            match fs::create_dir(dir) {
                Ok(()) => (),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
                Err(_) => return Err(UNAVAILABLE),
            }
        }
        match dir.symlink_metadata() {
            Ok(metadata) if metadata.is_dir() && !is_reparse_point(&metadata) => (),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Err(SIGNED_OUT),
            _ => return Err(UNAVAILABLE),
        }
    }
    Ok(directory.join("session.bin"))
}

fn storage_path(window: &WebviewWindow, create: bool) -> Result<PathBuf, &'static str> {
    let data = window
        .path()
        .app_local_data_dir()
        .map_err(|_| UNAVAILABLE)?;
    session_path(&data, create)
}

pub(super) fn is_trusted_owner_window(window: &WebviewWindow) -> bool {
    window.config().identifier == IDENTIFIER
        && window
            .url()
            .is_ok_and(|url| is_trusted_origin(window.label(), &url))
}

async fn with_provider<T: Send + 'static>(
    window: WebviewWindow,
    operation: impl FnOnce(&mut Provider, &WebviewWindow) -> Result<T, &'static str> + Send + 'static,
) -> Result<T, &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        if !is_trusted_owner_window(&window) {
            return Err(UNAVAILABLE);
        }
        let state = window.state::<Mutex<Provider>>();
        let mut provider = state.lock().map_err(|_| UNAVAILABLE)?;
        operation(&mut provider, &window)
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

fn entered_sign_in(
    provider: &mut Provider,
    username: &str,
    password: &str,
    path: impl FnOnce() -> Result<PathBuf, &'static str>,
    send: impl FnOnce(&Value) -> Reply,
) -> Result<&'static str, &'static str> {
    // An explicit account choice ends this process's former binding. Resume
    // remains a separate, deliberate operation against the protected grant.
    provider.active = None;
    if !nonempty(username) || !nonempty(password) {
        return Err(UNAVAILABLE);
    }
    provider.sign_in(
        &path()?,
        None,
        json!({"username": username, "password": password}),
        send,
    )
}

fn confirmed_owner(
    provider: &mut Provider,
    path: &Path,
    send: impl FnOnce(&Value) -> Reply,
) -> Result<String, &'static str> {
    provider.access(path, None, false, send)?;
    provider.with_confirmed_grant(path, None, |owner| Ok(owner.to_owned()))
}

pub(super) async fn with_confirmed_session<T: Send + 'static>(
    window: WebviewWindow,
    operation: impl FnOnce(&Path, &str) -> Result<T, &'static str> + Send + 'static,
) -> Result<T, &'static str> {
    with_provider(window, move |provider, window| {
        let path = storage_path(window, false)?;
        provider.with_confirmed_grant(&path, None, |owner| operation(&path, owner))
    })
    .await
}

#[tauri::command]
async fn windows_sign_in(
    window: WebviewWindow,
    username: String,
    password: String,
) -> Result<&'static str, &'static str> {
    with_provider(window, move |provider, window| {
        entered_sign_in(
            provider,
            &username,
            &password,
            || storage_path(window, true),
            post,
        )
    })
    .await
}

#[tauri::command]
async fn windows_session_owner(window: WebviewWindow) -> Result<String, &'static str> {
    with_provider(window, |provider, window| {
        confirmed_owner(provider, &storage_path(window, false)?, post)
    })
    .await
}

#[tauri::command]
async fn local_resume(window: WebviewWindow) -> Result<&'static str, &'static str> {
    with_provider(window, |provider, window| {
        provider.resume(&storage_path(window, false)?, None, post)
    })
    .await
}

#[tauri::command]
async fn local_access(window: WebviewWindow, force_refresh: bool) -> Result<String, &'static str> {
    with_provider(window, move |provider, window| {
        provider.access(&storage_path(window, false)?, None, force_refresh, post)
    })
    .await
}

#[tauri::command]
async fn local_revoke(window: WebviewWindow) -> Result<&'static str, &'static str> {
    with_provider(window, |provider, window| {
        provider.revoke(&storage_path(window, false)?, None, post)
    })
    .await
}

pub(super) fn install(builder: Builder<Wry>) -> Builder<Wry> {
    builder
        .manage(Mutex::new(Provider::default()))
        .manage(crate::planner_update::Updates::default())
        .manage(crate::legacy_backup::StagedBackups::default())
        .invoke_handler(tauri::generate_handler![
            crate::desktop_quick_capture::windows_capture_ready,
            crate::desktop_owner_activation::windows_take_task_link,
            crate::desktop_window::desktop_window,
            crate::windows_alerts::windows_alerts,
            crate::windows_alerts::windows_alert,
            crate::windows_note::windows_open_obsidian_note,
            crate::t3_work::t3_thread_status,
            crate::t3_work::t3_captains,
            crate::t3_work::t3_assignment_target,
            crate::t3_work::t3_assign,
            crate::t3_work::t3_answer_captain,
            crate::t3_work::t3_resumed,
            crate::windows_note::open_external,
            crate::windows_pending_capture::windows_pending_capture_read,
            crate::windows_pending_capture::windows_pending_capture_save,
            crate::windows_pending_capture::windows_pending_capture_clear,
            windows_sign_in,
            windows_session_owner,
            local_resume,
            local_access,
            local_revoke,
            crate::planner_update::planner_check_update,
            crate::planner_update::planner_download_update,
            crate::planner_update::planner_install_update,
            crate::legacy_backup::legacy_backup_begin,
            crate::legacy_backup::legacy_backup_chunk,
            crate::legacy_backup::legacy_backup_convert
        ])
        .setup(|app| open_owner_window(app, IDENTIFIER, "windows", ORIGIN))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestProfile(PathBuf);

    impl TestProfile {
        fn new() -> Self {
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let data = std::env::temp_dir().join(format!(
                "klaxon-candidate-binding-{}-{nonce}",
                std::process::id()
            ));
            fs::create_dir(&data).unwrap();
            Self(data)
        }
    }

    impl Drop for TestProfile {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    fn provider_reply(status: Value, expiry: u64, refresh: &str) -> Reply {
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"RS256"}"#);
        let claims = URL_SAFE_NO_PAD.encode(json!({
            "sub":"synthetic-session", "aud":"convex-auth", "iss":format!("{ORIGIN}/components/auth"), "iat":1, "exp":expiry
        }).to_string());
        let mut value = status;
        value["tokens"] = json!({"userId":"owner-one", "accessToken":format!("{header}.{claims}.YQ"),
            "refreshToken":refresh, "refreshTokenExpiresAt":4102444800000_i64});
        Ok((
            200,
            json!({"status":"success", "value":value})
                .to_string()
                .into_bytes(),
        ))
    }

    fn signed_in() -> (TestProfile, PathBuf, Provider) {
        let profile = TestProfile::new();
        let path = session_path(&profile.0, true).unwrap();
        let mut provider = Provider {
            now: || Ok(10),
            ..Default::default()
        };
        assert_eq!(
            entered_sign_in(
                &mut provider,
                "first",
                "synthetic-password",
                || Ok(path.clone()),
                |request| {
                    assert_eq!(
                        request["args"],
                        json!([{"username":"first","password":"synthetic-password"}])
                    );
                    provider_reply(json!({"status":"complete"}), 20, "initial-refresh")
                }
            ),
            Ok("authenticated")
        );
        (profile, path, provider)
    }

    fn check_rejected_switch(username: &str) {
        let (_profile, path, mut provider) = signed_in();
        let saved = fs::read(&path).unwrap();
        assert_eq!(
            entered_sign_in(
                &mut provider,
                username,
                "another-password",
                || Ok(path.clone()),
                |_| panic!("account switch contacted provider")
            ),
            Err(UNAVAILABLE)
        );
        assert_eq!(fs::read(&path).unwrap(), saved);
        assert_eq!(
            confirmed_owner(&mut provider, &path, |_| panic!("queried old owner")),
            Err(SIGNED_OUT)
        );
        assert_eq!(
            provider.access(&path, None, false, |_| panic!("requested old access")),
            Err(SIGNED_OUT)
        );
    }

    #[test]
    fn local_capture_keeps_the_confirmed_session_locked_after_bearer_expiry() {
        let (_profile, path, mut provider) = signed_in();
        provider.now = || Ok(21);
        provider
            .with_confirmed_grant(&path, None, |owner| {
                assert_eq!(owner, "owner-one");
                assert!(lock_slot(&path, None).is_err());
                Ok(())
            })
            .unwrap();

        let original = fs::read(&path).unwrap();
        let (_other_profile, other_path, _) = signed_in();
        fs::copy(other_path, &path).unwrap();
        assert!(provider
            .with_confirmed_grant(&path, None, |_| -> Result<(), _> {
                panic!("accepted a replacement session for the same account")
            })
            .is_err());
        fs::write(&path, original).unwrap();
        lock_slot(&path, None)
            .unwrap()
            .set_sign_out_state(SignOutState::Pending)
            .unwrap();
        assert_eq!(
            provider.with_confirmed_grant(&path, None, |_| -> Result<(), _> {
                panic!("accepted a session with an unfinished revocation")
            }),
            Err(RETRY)
        );
    }

    #[test]
    fn blank_sign_in_clears_cached_identity() {
        check_rejected_switch(" ");
    }

    #[test]
    fn occupied_sign_in_clears_cached_identity() {
        check_rejected_switch("second");
    }

    #[test]
    fn sign_in_preserves_interrupted_revocation() {
        let (_profile, path, mut provider) = signed_in();
        assert_eq!(provider.revoke(&path, None, |_| Err(RETRY)), Err(RETRY));
        let saved = fs::read(&path).unwrap();
        let marker = fs::read(path.with_extension("signout-pending")).unwrap();
        assert_eq!(
            entered_sign_in(
                &mut provider,
                "second",
                "another-password",
                || Ok(path.clone()),
                |_| panic!("sign-in displaced pending revocation")
            ),
            Err(RETRY)
        );
        assert_eq!(fs::read(&path).unwrap(), saved);
        assert_eq!(
            fs::read(path.with_extension("signout-pending")).unwrap(),
            marker
        );
        assert_eq!(
            confirmed_owner(&mut provider, &path, |_| panic!("queried old owner")),
            Err(SIGNED_OUT)
        );
    }

    #[test]
    fn expired_owner_lookup_requires_successful_rotation() {
        let (_profile, path, mut provider) = signed_in();
        assert_eq!(
            confirmed_owner(&mut provider, &path, |_| panic!(
                "unexpired access refreshed"
            ))
            .unwrap(),
            "owner-one"
        );
        provider.now = || Ok(20);
        let saved = fs::read(&path).unwrap();
        assert_eq!(
            confirmed_owner(&mut provider, &path, |request| {
                assert_eq!(
                    request,
                    &refresh_request("auth:refreshSession", "initial-refresh")
                );
                Err(RETRY)
            }),
            Err(RETRY)
        );
        assert_eq!(fs::read(&path).unwrap(), saved);
        assert_eq!(
            provider.resume(&path, None, |_| provider_reply(
                json!({"kind":"rotated"}),
                21,
                "second-refresh"
            )),
            Ok("authenticated")
        );
        provider.now = || Ok(21);
        assert_eq!(
            confirmed_owner(&mut provider, &path, |request| {
                assert_eq!(
                    request,
                    &refresh_request("auth:refreshSession", "second-refresh")
                );
                provider_reply(json!({"kind":"rotated"}), 22, "third-refresh")
            })
            .unwrap(),
            "owner-one"
        );
    }

    #[test]
    fn rotation_keeps_its_successor_when_the_device_clock_trails_the_issuer() {
        let (_profile, path, mut provider) = signed_in();
        // The issuer stamps `iat` one second after this device's clock.
        provider.now = || Ok(0);
        assert_eq!(
            provider.resume(&path, None, |request| {
                assert_eq!(
                    request,
                    &refresh_request("auth:refreshSession", "initial-refresh")
                );
                provider_reply(json!({"kind":"rotated"}), 21, "second-refresh")
            }),
            Ok("authenticated")
        );
        // The issuer redeemed the first token. Only the saved successor can continue the session.
        assert!(provider
            .access(&path, None, true, |request| {
                assert_eq!(
                    request,
                    &refresh_request("auth:refreshSession", "second-refresh")
                );
                provider_reply(json!({"kind":"rotated"}), 22, "third-refresh")
            })
            .is_ok());
    }

    #[test]
    fn binds_the_owner_to_the_packaged_window_and_pinned_issuer() {
        let packaged = tauri::Url::parse("http://tauri.localhost/index.html").unwrap();
        assert!(is_trusted_origin("main", &packaged));
        assert!(!is_trusted_origin("other", &packaged));
        assert!(!is_trusted_origin(
            "main",
            &tauri::Url::parse(ORIGIN).unwrap()
        ));
        assert!(!is_trusted_origin(
            "main",
            &tauri::Url::parse("http://tauri.localhost:3230").unwrap()
        ));
        assert!(matches_issuer(&format!("{ORIGIN}/components/auth")));
        assert!(!matches_issuer("http://127.0.0.1:3230/components/auth"));
        assert!(!matches_issuer(&format!("{ORIGIN}/components/auth/")));
    }

    #[test]
    fn empty_resume_preserves_the_profile_and_development_cannot_read_the_candidate_grant() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let app_data =
            std::env::temp_dir().join(format!("klaxon-owner-check-{}-{nonce}", std::process::id()));
        assert_eq!(session_path(&app_data, false), Err(SIGNED_OUT));
        assert!(!app_data.exists());
        let path = session_path(&app_data, true).unwrap();
        let slug = ORIGIN.strip_prefix("https://").unwrap().strip_suffix(".convex.cloud").unwrap();
        let directory = if IDENTIFIER == "com.klaxon.planner" {
            format!("owner-session-for-{slug}")
        } else {
            "owner-session".to_owned()
        };
        assert_eq!(path, app_data.join(directory).join("session.bin"));
        let slot = lock_slot(&path, None).unwrap();
        slot.seed(b"synthetic-refresh").unwrap();
        drop(slot);
        assert!(lock_slot(&path, Some("fixture-owner")).is_err());
        // The pinned Development build uses the origin bytes as DPAPI entropy.
        let other_id = if IDENTIFIER == "com.klaxon.planner" {
            format!("dev.klaxon.v2.candidate.{slug}")
        } else {
            "com.klaxon.planner".to_owned()
        };
        let other_pin = if slug == "synthetic-east" { "synthetic-west" } else { "synthetic-east" };
        for foreign in [
            ORIGIN.to_owned(),
            format!("{other_id}/owner-session-v1/{ORIGIN}"),
            format!("{IDENTIFIER}/owner-session-v1/https://{other_pin}.convex.cloud"),
        ] {
            let slot = Slot::lock_with_context(&path, foreign.as_bytes()).unwrap();
            assert!(slot.read().is_err());
        }
        assert_eq!(
            lock_slot(&path, None).unwrap().read().unwrap().marker,
            b"synthetic-refresh"
        );
        fs::remove_dir_all(app_data).unwrap();
    }
}
