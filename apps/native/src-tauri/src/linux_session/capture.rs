use super::{
    lock_slot, require_no_pending, store::CAPTURE, Provider, Slot, StoredGrant, SIGNED_OUT,
    UNAVAILABLE,
};
use regex::Regex;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use std::{path::Path, sync::OnceLock};

// Keep the wire format and JavaScript text limits in sync with windows_pending_capture.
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
pub(crate) struct Entry {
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

pub(super) struct Pending<'a> {
    slot: Slot<'a>,
    scope: Scope,
}

pub(super) fn with_scope<T>(
    provider: &Provider,
    path: &Path,
    scope: Value,
    other_owner: Result<T, &'static str>,
    action: impl FnOnce(&Pending<'_>) -> Result<T, &'static str>,
) -> Result<T, &'static str> {
    // As in Provider::with_confirmed_grant, hold the slot lock through the local
    // operation. Bearer expiry alone does not prevent offline capture.
    let active = provider.active.as_ref().ok_or(SIGNED_OUT)?;
    let slot = lock_slot(path, None)?;
    require_no_pending(&slot)?;
    let (record, grant) = StoredGrant::read(&slot, None)?;
    active.check_binding(&record, &grant)?;
    let scope: Scope = decode(scope)?;
    if !scope.valid() {
        return Err(UNAVAILABLE);
    }
    if scope.user_id != grant.owner {
        return other_owner;
    }
    action(&Pending { slot, scope })
}

impl Pending<'_> {
    fn load(&self) -> Result<Option<Stored>, &'static str> {
        let Some(bytes) = self.slot.load(CAPTURE, &[]).map_err(|_| UNAVAILABLE)? else {
            return Ok(None);
        };
        let pending: Stored = serde_json::from_slice(&bytes).map_err(|_| UNAVAILABLE)?;
        if !pending.scope.valid() || !pending.entry.valid() {
            return Err(UNAVAILABLE);
        }
        Ok(Some(pending))
    }

    pub(super) fn read(&self) -> Result<Option<Entry>, &'static str> {
        Ok(self
            .load()?
            .filter(|p| p.scope == self.scope)
            .map(|p| p.entry))
    }

    pub(super) fn save(&self, entry: Value) -> Result<(), &'static str> {
        let entry: Entry = decode(entry)?;
        if !entry.valid() {
            return Err(UNAVAILABLE);
        }
        if let Some(pending) = self.load()? {
            return if pending.scope == self.scope && pending.entry == entry {
                Ok(())
            } else {
                Err("pending-capture-exists")
            };
        }
        let pending = Stored {
            scope: self.scope.clone(),
            entry,
        };
        let bytes = serde_json::to_vec(&pending).map_err(|_| UNAVAILABLE)?;
        self.slot
            .save(CAPTURE, &[], &bytes, false)
            .map_err(|_| UNAVAILABLE)
    }

    pub(super) fn clear(&self, operation_id: Value) -> Result<(), &'static str> {
        let operation_id = operation_id
            .as_str()
            .filter(|id| uuid(id))
            .ok_or(UNAVAILABLE)?;
        if self
            .read()?
            .is_some_and(|entry| entry.operation_id == operation_id)
        {
            self.slot.delete(CAPTURE).map_err(|_| UNAVAILABLE)?;
        }
        Ok(())
    }
}
