#[cfg(all(not(test), not(feature = "windows-owner-session")))]
use crate::windows_local_provider::with_confirmed_session;
#[cfg(feature = "windows-owner-session")]
use crate::windows_owner_session::with_confirmed_session;
use crate::windows_store::Slot;
use regex::Regex;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
#[cfg(any(test, not(feature = "windows-owner-session")))]
use std::borrow::Cow;
use std::{io, path::Path, sync::OnceLock};

const UNAVAILABLE: &str = "unavailable";
#[cfg(any(test, not(feature = "windows-owner-session")))]
const CONTEXT: &[u8] = b"dev.klaxon.v2.development/pending-capture-v1";

#[cfg(any(test, not(feature = "windows-owner-session")))]
fn capture_context(origin: &str) -> Cow<'static, [u8]> {
    if origin == "http://127.0.0.1:3230" {
        Cow::Borrowed(CONTEXT)
    } else {
        Cow::Owned([CONTEXT, b"/", origin.as_bytes()].concat())
    }
}

#[cfg(feature = "windows-owner-session")]
const OWNER_CONTEXT: &[u8] = concat!(
    env!("KLAXON_WINDOWS_OWNER_IDENTIFIER"),
    "/pending-capture-v1/",
    env!("KLAXON_PLANNER_ORIGIN")
)
.as_bytes();

// A maximally escaped 32,768-code-unit JSON body fits with IDs, framing and DPAPI overhead.
const MAX_PROTECTED_BYTES: u64 = 256 * 1024;

fn uuid(id: &str) -> bool {
    static UUID: OnceLock<Regex> = OnceLock::new();
    UUID.get_or_init(|| {
        Regex::new(
            r"(?i-u)\A[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z",
        )
        .expect("static UUID pattern")
    })
    .is_match(id)
}

// Accept JSON objects only and keep serde diagnostics, including submitted fields, out of IPC errors.
fn decode<T: DeserializeOwned>(value: Value) -> Result<T, &'static str> {
    if !value.is_object() {
        return Err(UNAVAILABLE);
    }
    serde_json::from_value(value).map_err(|_| UNAVAILABLE)
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Scope {
    user_id: String,
    workspace_id: String,
    workspace_public_id: String,
}

impl Scope {
    fn valid(&self) -> bool {
        [&self.user_id, &self.workspace_id, &self.workspace_public_id]
            .iter()
            .all(|id| {
                !id.is_empty()
                    && id.encode_utf16().count() <= 128
                    && !id
                        .chars()
                        .any(|c| c.is_whitespace() || c.is_control() || c == '\u{feff}')
            })
    }
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Entry {
    operation_id: String,
    public_id: String,
    body: String,
}

impl Entry {
    fn valid(&self) -> bool {
        // Match JavaScript trim() for the blank check, preserving the submitted body verbatim.
        let js_whitespace = |ch: char| ch == '\u{feff}' || (ch.is_whitespace() && ch != '\u{85}');
        uuid(&self.operation_id)
            && uuid(&self.public_id)
            && self.body.encode_utf16().count() <= 32_768
            && !self.body.trim_matches(js_whitespace).is_empty()
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Stored {
    scope: Scope,
    entry: Entry,
}

struct Pending<'a>(Slot<'a>);

impl<'a> Pending<'a> {
    fn open(path: &'a Path, context: &'a [u8]) -> Result<Self, &'static str> {
        Slot::lock_with_context(path, context)
            .map(Self)
            .map_err(|_| UNAVAILABLE)
    }

    fn load(&self) -> Result<Option<Stored>, &'static str> {
        let record = match self.0.read_bounded(MAX_PROTECTED_BYTES) {
            Ok(record) => record,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(UNAVAILABLE),
        };
        let pending: Stored = serde_json::from_slice(&record.marker).map_err(|_| UNAVAILABLE)?;
        if record.id.is_none() || !pending.scope.valid() || !pending.entry.valid() {
            return Err(UNAVAILABLE);
        }
        Ok(Some(pending))
    }

    fn read(&self, scope: &Scope) -> Result<Option<Entry>, &'static str> {
        Ok(self.load()?.filter(|p| p.scope == *scope).map(|p| p.entry))
    }

    fn save(&self, scope: &Scope, entry: &Entry) -> Result<(), &'static str> {
        if !entry.valid() {
            return Err(UNAVAILABLE);
        }
        if let Some(pending) = self.load()? {
            return if pending.scope == *scope && pending.entry == *entry {
                Ok(())
            } else {
                Err("pending-capture-exists")
            };
        }
        let pending = Stored {
            scope: scope.clone(),
            entry: entry.clone(),
        };
        let bytes = serde_json::to_vec(&pending).map_err(|_| UNAVAILABLE)?;
        self.0.seed(&bytes).map(|_| ()).map_err(|_| UNAVAILABLE)
    }

    fn clear(&self, scope: &Scope, operation_id: &str) -> Result<(), &'static str> {
        if !uuid(operation_id) {
            return Err(UNAVAILABLE);
        }
        if self
            .read(scope)?
            .is_some_and(|entry| entry.operation_id == operation_id)
        {
            self.0.remove().map_err(|_| UNAVAILABLE)?;
        }
        Ok(())
    }
}

#[cfg(any(not(test), feature = "windows-owner-session"))]
async fn with_scope<T: Send + 'static>(
    window: tauri::WebviewWindow,
    scope: Value,
    other_owner: Result<T, &'static str>,
    action: impl FnOnce(&Pending<'_>, &Scope) -> Result<T, &'static str> + Send + 'static,
) -> Result<T, &'static str> {
    with_confirmed_session(window, move |session_path, owner| {
        let scope: Scope = decode(scope)?;
        if !scope.valid() {
            return Err(UNAVAILABLE);
        }
        if scope.user_id != owner {
            return other_owner;
        }
        let path = session_path.with_file_name("pending-capture.bin");
        #[cfg(not(feature = "windows-owner-session"))]
        let context = capture_context(crate::provider_endpoint::ORIGIN);
        #[cfg(feature = "windows-owner-session")]
        let context = OWNER_CONTEXT;
        let slot = Pending::open(&path, context.as_ref())?;
        action(&slot, &scope)
    })
    .await
}

#[cfg(any(not(test), feature = "windows-owner-session"))]
#[tauri::command]
pub(super) async fn windows_pending_capture_read(
    window: tauri::WebviewWindow,
    scope: Value,
) -> Result<Option<Entry>, &'static str> {
    with_scope(window, scope, Ok(None), |slot, scope| slot.read(scope)).await
}

#[cfg(any(not(test), feature = "windows-owner-session"))]
#[tauri::command]
pub(super) async fn windows_pending_capture_save(
    window: tauri::WebviewWindow,
    scope: Value,
    entry: Value,
) -> Result<(), &'static str> {
    with_scope(window, scope, Err(UNAVAILABLE), move |slot, scope| {
        slot.save(scope, &decode(entry)?)
    })
    .await
}

#[cfg(any(not(test), feature = "windows-owner-session"))]
#[tauri::command]
pub(super) async fn windows_pending_capture_clear(
    window: tauri::WebviewWindow,
    scope: Value,
    operation_id: Value,
) -> Result<(), &'static str> {
    with_scope(window, scope, Ok(()), move |slot, scope| {
        slot.clear(scope, operation_id.as_str().ok_or(UNAVAILABLE)?)
    })
    .await
}

#[cfg(test)]
mod tests;
