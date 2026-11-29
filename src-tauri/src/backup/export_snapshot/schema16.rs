use super::build;
use crate::backup::container::{seal, unseal, BackupManifest, BackupPayload};
use crate::backup::restore::{apply_staged_if_any, stage};
use parking_lot::Mutex;
use rusqlite::Connection;
use std::{fs, path::Path, process::Command};

const IDENTITY: &str = "klaxon-iroh-secret.bin";
const KEY: [u8; 32] = [0x26; 32];
const PHRASE: &str = "schema conversion fixture";
const DEVICE_ID: &str = "b81f58ed-2dac-46d6-a583-c20af1289026";

#[test]
#[ignore = "offline rehearsal also builds the archive reader and runs the Python projector"]
fn encrypted_schema16_to_projector() {
    let scratch = tempfile::tempdir().unwrap();
    let root = scratch.path();
    let source = root.join("v1");
    let profile = root.join("isolated");
    fs::create_dir(&source).unwrap();
    let source_db = source.join("klaxon.db");
    let old = Connection::open(&source_db).unwrap();
    crate::db::migrations::run_through_version(&old, 16).unwrap();
    crate::db::settings::set(&old, "device_id", DEVICE_ID).unwrap();
    crate::db::settings::set(&old, "device_name", "offline fixture").unwrap();
    crate::db::settings::ensure_defaults(&old).unwrap();
    old.execute_batch(
        "UPDATE task_lanes SET created_at=1,updated_at=2 WHERE is_default=1;
         INSERT INTO thoughts (id,body,tags,created_at,updated_at)
             VALUES ('capture','Original capture','[\"kept\"]',1,2);
         INSERT INTO reminders (id,title,due_at,priority,state,created_at,updated_at,silent,task_lane_id,task_sort_key)
             SELECT 'task','Original task',0,2,'completed',1,2,1,id,3.5 FROM task_lanes WHERE is_default=1;
         INSERT INTO reminders (id,title,due_at,priority,state,created_at,updated_at)
             VALUES ('alarm','Original reminder',100,1,'pending',1,2);
         INSERT INTO day_notes VALUES ('2026-11-23','Original note',1,2);",
    )
    .unwrap();
    let version: i64 = old
        .query_row("SELECT max(version) FROM schema_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, 16);
    assert!(old.prepare("SELECT * FROM task_steps").is_err());
    drop(old);
    fs::write(source.join(IDENTITY), KEY).unwrap();
    let original = BackupPayload {
        manifest: BackupManifest {
            schema_version: version,
            app_version: "0.10.3".into(),
            device_name: "offline fixture".into(),
            created_ms: 3,
        },
        db: fs::read(&source_db).unwrap(),
        iroh_secret: fs::read(source.join(IDENTITY)).unwrap(),
    };
    let source_archive = source.join("original.klaxonbak");
    let original_bytes = seal(&original, PHRASE).unwrap();
    fs::write(&source_archive, &original_bytes).unwrap();
    let restore_copy = root.join("restore-copy.klaxonbak");
    fs::copy(&source_archive, &restore_copy).unwrap();
    let incoming = unseal(&fs::read(restore_copy).unwrap(), PHRASE).unwrap();
    assert_eq!(incoming.manifest.schema_version, 16);
    assert_eq!(incoming.manifest.app_version, "0.10.3");
    stage(&profile, &incoming).unwrap();
    assert!(apply_staged_if_any(&profile).unwrap());
    assert_eq!(fs::read(profile.join(IDENTITY)).unwrap(), KEY);

    let restored = Mutex::new(crate::db::open(&profile.join("klaxon.db")).unwrap());
    let device_id = crate::db::settings::get(&restored.lock(), "device_id").unwrap();
    assert_eq!(device_id.as_deref(), Some(DEVICE_ID));
    let outgoing = build(&profile, &restored).unwrap();
    assert_eq!(outgoing.manifest.schema_version, 17);
    assert_eq!(outgoing.manifest.device_name, "offline fixture");
    let upgraded = root.join("upgraded.klaxonbak");
    fs::write(&upgraded, seal(&outgoing, PHRASE).unwrap()).unwrap();
    assert_eq!(
        unseal(&fs::read(&upgraded).unwrap(), PHRASE)
            .unwrap()
            .iroh_secret,
        KEY
    );

    let runner = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src/backup/export_snapshot/schema16_project.py");
    let python = if cfg!(windows) { "python" } else { "python3" };
    let status = Command::new(python)
        .args(["-I", "-B"])
        .arg(runner)
        .arg(root)
        .status()
        .unwrap();
    assert!(
        status.success(),
        "encrypted-source projector rehearsal failed"
    );
    assert!(fs::read(source_archive).unwrap() == original_bytes);
    assert!(fs::read(source_db).unwrap() == original.db);
    assert_eq!(fs::read(source.join(IDENTITY)).unwrap(), KEY);
}
