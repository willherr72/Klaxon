use super::*;
use serde_json::json;
use std::{env, fs};

const OP: &str = "ba677105-ec52-41ed-9f40-74cdcb03af4b";
const ID: &str = "c7ad13a6-53fe-4aa3-a426-e651160ab2e9";

fn scope() -> Scope {
    decode(
        json!({"userId":"user1","workspaceId":"workspace1","workspacePublicId":"workspace-alpha"}),
    )
    .unwrap()
}

fn entry(body: &str) -> Entry {
    decode(json!({"operationId":OP,"publicId":ID,"body":body})).unwrap()
}

struct Directory(std::path::PathBuf);

impl Directory {
    fn new() -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = env::temp_dir().join(format!(
            "klaxon-pending-test-{}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl Drop for Directory {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn protected_slot_survives_reopen_and_only_clears_the_matching_scope_and_operation() {
    let dir = Directory::new();
    let path = dir.0.join("pending-capture.bin");
    let original = entry("private test body");
    let scope = scope();
    #[cfg(feature = "windows-owner-session")]
    let context = OWNER_CONTEXT;
    #[cfg(not(feature = "windows-owner-session"))]
    let context = CONTEXT;
    let open = || Pending::open(&path, context).unwrap();

    assert!(open().read(&scope).unwrap().is_none());
    open().save(&scope, &original).unwrap();
    let protected = fs::read(&path).unwrap();
    for field in [
        &original.body,
        &scope.workspace_public_id,
        &original.operation_id,
    ] {
        assert!(!protected
            .windows(field.len())
            .any(|part| part == field.as_bytes()));
    }
    assert!(crate::windows_store::Slot::lock(&path)
        .unwrap()
        .read()
        .is_err());
    open().save(&scope, &original).unwrap();
    assert!(open().save(&scope, &entry("changed")).is_err());
    let mut other_entry = original.clone();
    other_entry.operation_id = ID.into();
    assert!(open().save(&scope, &other_entry).is_err());
    for other in [
        Scope {
            user_id: "user2".into(),
            ..scope.clone()
        },
        Scope {
            workspace_id: "workspace2".into(),
            ..scope.clone()
        },
        Scope {
            workspace_public_id: "workspace-beta".into(),
            ..scope.clone()
        },
    ] {
        assert!(open().save(&other, &original).is_err());
        assert!(open().read(&other).unwrap().is_none());
        open().clear(&other, OP).unwrap();
    }
    open().clear(&scope, ID).unwrap();
    assert!(fs::read(&path).unwrap() == protected);
    assert!(open().read(&scope).unwrap().unwrap() == original);

    let locked = open();
    assert!(Pending::open(&path, context).is_err());
    locked.clear(&scope, OP).unwrap();
    drop(locked);
    open().clear(&scope, OP).unwrap();
    assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 0);
}

#[cfg(feature = "windows-owner-session")]
#[test]
fn only_the_pinned_owner_capture_context_can_decrypt_the_pending_entry() {
    let dir = Directory::new();
    let path = dir.0.join("pending-capture.bin");
    let scope = scope();
    let saved = entry("Synthetic owner capture");
    Pending::open(&path, OWNER_CONTEXT)
        .unwrap()
        .save(&scope, &saved)
        .unwrap();
    let ciphertext = fs::read(&path).unwrap();
    let dev = capture_context(env!("KLAXON_PLANNER_ORIGIN"));
    let other_origin = if env!("KLAXON_PLANNER_ORIGIN") == "https://first-synthetic.convex.cloud" {
        "https://second-synthetic.convex.cloud"
    } else {
        "https://first-synthetic.convex.cloud"
    };
    let other_pin = format!(
        "{}/pending-capture-v1/{other_origin}",
        env!("KLAXON_WINDOWS_OWNER_IDENTIFIER")
    );
    for context in [
        dev.as_ref(),
        concat!(
            env!("KLAXON_WINDOWS_OWNER_IDENTIFIER"),
            "/owner-session-v1/",
            env!("KLAXON_PLANNER_ORIGIN")
        )
        .as_bytes(),
        other_pin.as_bytes(),
    ] {
        let other = Pending::open(&path, context).unwrap();
        assert!(other.read(&scope).is_err());
        assert!(other.clear(&scope, OP).is_err());
    }
    assert_eq!(fs::read(&path).unwrap(), ciphertext);
    assert!(
        Pending::open(&path, OWNER_CONTEXT)
            .unwrap()
            .read(&scope)
            .unwrap()
            == Some(saved)
    );
}

#[test]
fn corrupt_or_oversized_file_cannot_be_replaced_or_treated_as_empty() {
    let dir = Directory::new();
    let path = dir.0.join("pending-capture.bin");
    for corrupt in [vec![7; 5], vec![7; 300_000]] {
        fs::write(&path, &corrupt).unwrap();
        let slot = || Pending::open(&path, CONTEXT);
        assert!(slot().and_then(|slot| slot.read(&scope())).is_err());
        assert!(slot()
            .and_then(|slot| slot.save(&scope(), &entry("private body")))
            .is_err());
        assert!(slot().and_then(|slot| slot.clear(&scope(), OP)).is_err());
        assert!(fs::read(&path).unwrap() == corrupt);
    }
}

#[test]
fn copied_capture_requires_the_origin_that_saved_it() {
    let dir = Directory::new();
    let source = dir.0.join("source.bin");
    let copy = dir.0.join("copy.bin");
    let first = capture_context("https://first-synthetic.convex.cloud");
    let second = capture_context("https://second-synthetic.convex.cloud");
    assert_eq!(capture_context("http://127.0.0.1:3230").as_ref(), CONTEXT);
    let saved = entry("synthetic capture");
    Pending::open(&source, &first)
        .unwrap()
        .save(&scope(), &saved)
        .unwrap();
    fs::copy(&source, &copy).unwrap();
    assert!(Pending::open(&copy, &second)
        .unwrap()
        .read(&scope())
        .is_err());
    assert!(
        Pending::open(&copy, &first)
            .unwrap()
            .read(&scope())
            .unwrap()
            .unwrap()
            == saved
    );
}

#[test]
fn checks_capture_only_shape_rfc_ids_and_javascript_text_length() {
    for bad in [
        json!({"operationId":OP,"publicId":ID,"body":"text","source":"agent"}),
        json!([OP, ID, "text"]),
        json!({"operationId":OP,"publicId":ID,"body":false}),
    ] {
        assert!(decode::<Entry>(bad).is_err());
    }
    assert!(entry(&"📝".repeat(16_384)).valid());
    assert!(!entry(&("📝".repeat(16_384) + "x")).valid());
    assert!(!entry(" \t\n\u{feff}").valid());
    for bad in [
        "00000000-0000-0000-0000-000000000000",
        "not-an-id",
        "ba677105-ec52-41ed-1f40-74cdcb03af4b",
    ] {
        let mut e = entry("text");
        e.public_id = bad.into();
        assert!(!e.valid());
        e.public_id = ID.into();
        e.operation_id = bad.into();
        assert!(!e.valid());
    }
}
