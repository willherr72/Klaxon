//! Linux owner commands share the Windows provider state machine. Only the
//! protected slot, window authorization and platform integration differ.
use crate::{
    linux::{trusted, ORIGIN},
    refresh_response::{self, Grant},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    io,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use store::{session_path, Record, SessionId, SignOutState, Slot, ALERTS};
use tauri::{AppHandle, Builder, Manager, WebviewWindow, Wry};

mod capture;
mod keyring;
#[path = "../../../../spikes/p0/native/src-tauri/src/provider_http.rs"]
mod provider_http;
#[path = "../../../../spikes/p0/native/src-tauri/src/provider_tls.rs"]
mod provider_tls;
mod store;

const SIGN_IN_SUCCESS: &str = "authenticated";
const UNAVAILABLE: &str = "unavailable";
const RETRY: &str = "retry-required";
const SIGNED_OUT: &str = "signed-out";

include!("../../../../spikes/p0/native/src-tauri/src/windows_local_provider/session.rs");

fn matches_issuer(issuer: &str) -> bool {
    issuer.strip_suffix("/components/auth") == Some(ORIGIN)
}

fn post(request: &Value) -> Reply {
    provider_http::post_mutation(
        &format!("{ORIGIN}/api/mutation"),
        request,
        true,
        provider_tls::configure,
    )
}

fn lock_slot<'a>(path: &'a Path, selected_owner: Option<&str>) -> Result<Slot<'a>, &'static str> {
    if selected_owner.is_some() {
        return Err(UNAVAILABLE);
    }
    Slot::open(path).map_err(|_| UNAVAILABLE)
}

fn storage_path(app: &AppHandle, create: bool) -> Result<PathBuf, &'static str> {
    let data = app.path().app_local_data_dir().map_err(|_| UNAVAILABLE)?;
    session_path(&data, create)
}

async fn with_provider<T: Send + 'static>(
    window: WebviewWindow,
    operation: impl FnOnce(&mut Provider, &AppHandle) -> Result<T, &'static str> + Send + 'static,
) -> Result<T, &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        if !trusted(&window) {
            return Err(UNAVAILABLE);
        }
        let state = window.state::<Mutex<Provider>>();
        let mut provider = state.lock().map_err(|_| UNAVAILABLE)?;
        operation(&mut provider, window.app_handle())
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

fn entered_sign_in(
    provider: &mut Provider,
    username: String,
    password: String,
    path: impl FnOnce() -> Result<PathBuf, &'static str>,
    send: impl FnOnce(&Value) -> Reply,
) -> Result<&'static str, &'static str> {
    // Even an invalid account switch ends the former in-process binding.
    provider.active = None;
    if !nonempty(&username) || !nonempty(&password) {
        return Err(UNAVAILABLE);
    }
    provider.sign_in(
        &path()?,
        None,
        json!({"username": username, "password": password}),
        send,
    )
}

#[tauri::command]
pub(crate) async fn linux_sign_in(
    window: WebviewWindow,
    username: String,
    password: String,
) -> Result<&'static str, &'static str> {
    with_provider(window, move |provider, app| {
        entered_sign_in(
            provider,
            username,
            password,
            || storage_path(app, true),
            post,
        )
    })
    .await
}

#[tauri::command]
pub(crate) async fn linux_session_owner(window: WebviewWindow) -> Result<String, &'static str> {
    with_provider(window, |provider, app| {
        let path = storage_path(app, false)?;
        provider.access(&path, None, false, post)?;
        provider.with_confirmed_grant(&path, None, |owner| Ok(owner.to_owned()))
    })
    .await
}

#[tauri::command]
pub(crate) async fn local_resume(window: WebviewWindow) -> Result<&'static str, &'static str> {
    with_provider(window, |provider, app| {
        provider.resume(&storage_path(app, false)?, None, post)
    })
    .await
}

#[tauri::command]
pub(crate) async fn local_access(
    window: WebviewWindow,
    force_refresh: bool,
) -> Result<String, &'static str> {
    with_provider(window, move |provider, app| {
        provider.access(&storage_path(app, false)?, None, force_refresh, post)
    })
    .await
}

#[tauri::command]
pub(crate) async fn local_revoke(window: WebviewWindow) -> Result<&'static str, &'static str> {
    with_provider(window, |provider, app| {
        provider.revoke(&storage_path(app, false)?, None, post)
    })
    .await
}

#[tauri::command]
pub(crate) async fn linux_pending_capture_read(
    window: WebviewWindow,
    scope: Value,
) -> Result<Option<capture::Entry>, &'static str> {
    with_provider(window, move |provider, app| {
        capture::with_scope(
            provider,
            &storage_path(app, false)?,
            scope,
            Ok(None),
            |pending| pending.read(),
        )
    })
    .await
}

#[tauri::command]
pub(crate) async fn linux_pending_capture_save(
    window: WebviewWindow,
    scope: Value,
    entry: Value,
) -> Result<(), &'static str> {
    with_provider(window, move |provider, app| {
        capture::with_scope(
            provider,
            &storage_path(app, false)?,
            scope,
            Err(UNAVAILABLE),
            |pending| pending.save(entry),
        )
    })
    .await
}

#[tauri::command]
pub(crate) async fn linux_pending_capture_clear(
    window: WebviewWindow,
    scope: Value,
    operation_id: Value,
) -> Result<(), &'static str> {
    with_provider(window, move |provider, app| {
        capture::with_scope(
            provider,
            &storage_path(app, false)?,
            scope,
            Ok(()),
            |pending| pending.clear(operation_id),
        )
    })
    .await
}

// Native reminder delivery can restart before the webview resumes. It can
// only open the book bound to the persisted, non-revoking session.
pub(crate) struct AlertBook<'a> {
    slot: Slot<'a>,
    id: SessionId,
    owner: String,
}

impl<'a> AlertBook<'a> {
    fn open(path: &'a Path) -> Result<Self, &'static str> {
        let slot = lock_slot(path, None)?;
        if slot.sign_out_state().map_err(|_| UNAVAILABLE)?.is_some() {
            return Err(SIGNED_OUT);
        }
        let (record, grant) = StoredGrant::read(&slot, None)?;
        Ok(Self {
            slot,
            id: record.id.ok_or(UNAVAILABLE)?,
            owner: grant.owner,
        })
    }

    pub(crate) fn owner(&self) -> &str {
        &self.owner
    }

    pub(crate) fn read(&self) -> Result<Option<Vec<u8>>, &'static str> {
        self.slot.load(ALERTS, &self.id).map_err(|_| UNAVAILABLE)
    }

    pub(crate) fn write(&self, bytes: &[u8]) -> Result<(), &'static str> {
        self.slot
            .save(ALERTS, &self.id, bytes, true)
            .map_err(|_| UNAVAILABLE)
    }

    pub(crate) fn clear(&self) -> Result<(), &'static str> {
        self.slot.delete(ALERTS).map_err(|_| UNAVAILABLE)
    }
}

pub(crate) fn with_alert_book<T>(
    app: &AppHandle,
    action: impl FnOnce(&AlertBook<'_>) -> Result<T, &'static str>,
) -> Result<T, &'static str> {
    let state = app.state::<Mutex<Provider>>();
    let _guard = state.lock().map_err(|_| UNAVAILABLE)?;
    let path = storage_path(app, false)?;
    let book = AlertBook::open(&path)?;
    action(&book)
}

pub(crate) fn install(builder: Builder<Wry>) -> Builder<Wry> {
    builder.manage(Mutex::new(Provider::default()))
}

#[cfg(test)]
mod tests;
