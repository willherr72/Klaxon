#![allow(dead_code)]

#[path = "../src/backup/container.rs"]
pub mod backup_container;
#[path = "../src/backup/restore.rs"]
pub mod backup_restore;
#[path = "../src/db/mod.rs"]
mod db;
#[path = "../src/error.rs"]
mod error;
#[path = "../src/models.rs"]
mod models;
#[path = "../src/search.rs"]
mod search;
#[path = "../src/sync/types.rs"]
pub mod sync_types;

mod sync {
    pub use crate::sync_types as types;
}

mod backup {
    pub use crate::backup_container as container;
}

use backup_container::{seal, unseal, BackupManifest, BackupPayload};
use backup_restore::{apply_staged_if_any, stage, staged_pending};
use rusqlite::{Connection, OpenFlags};
use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

const DB: &str = "klaxon.db";
const IDENTITY: &str = "klaxon-iroh-secret.bin";
const PASSPHRASE: &str = "synthetic recovery rehearsal";

fn scalar(db: &Connection, sql: &str) -> String {
    db.query_row(sql, [], |row| row.get(0)).unwrap()
}

fn read_only(path: &Path) -> Connection {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap()
}

fn domain(path: &Path) -> Vec<String> {
    let db = read_only(path);
    assert_eq!(scalar(&db, "PRAGMA integrity_check"), "ok");
    assert_eq!(
        scalar(&db, "SELECT CAST(count(*) AS TEXT) FROM reminders r
                     WHERE silent=1 AND NOT EXISTS (SELECT 1 FROM task_lanes l WHERE l.id=r.task_lane_id)"),
        "0",
    );
    assert_eq!(
        scalar(&db, "SELECT CAST(count(*) AS TEXT) FROM task_steps s
                     WHERE NOT EXISTS (SELECT 1 FROM reminders r WHERE r.id=s.task_id AND r.silent=1)"),
        "0",
    );
    [
        "SELECT CAST(max(version) AS TEXT) FROM schema_version",
        "SELECT json_group_array(json(row)) FROM (
            SELECT json_array(id,name,order_index,is_default) AS row
            FROM task_lanes ORDER BY order_index,created_at)",
        "SELECT json_group_array(json(row)) FROM (
            SELECT json_array(r.id,r.title,r.task_lane_id,r.task_sort_key,r.state) AS row
            FROM reminders r JOIN task_lanes l ON l.id=r.task_lane_id
            WHERE r.silent=1 ORDER BY l.order_index,l.created_at,r.task_sort_key,r.updated_at DESC)",
        "SELECT json_group_array(json(row)) FROM (
            SELECT json_array(s.id,s.task_id,s.title,s.completed,s.sort_key) AS row
            FROM task_steps s JOIN reminders r ON r.id=s.task_id AND r.silent=1
            ORDER BY s.task_id,s.sort_key,s.id)",
        "SELECT json_group_array(json(row)) FROM (
            SELECT json_array(id,title,state,due_at,snooze_until,json(repeat_rule)) AS row
            FROM reminders WHERE silent=0 ORDER BY due_at,id)",
        "SELECT json_group_array(json(row)) FROM (
            SELECT json_array(id,body) AS row FROM thoughts ORDER BY id)",
        "SELECT json_group_array(json(row)) FROM (
            SELECT json_array(day,body) AS row FROM day_notes ORDER BY day)",
        "SELECT CAST(count(*) AS TEXT) FROM armed_alarms",
    ]
    .map(|sql| scalar(&db, sql))
    .into()
}

fn seed(dir: &Path) {
    fs::create_dir(dir).unwrap();
    let conn = db::open(&dir.join(DB)).unwrap();
    conn.execute_batch(
        "INSERT INTO task_lanes(id,name,order_index,is_default,created_at,updated_at) VALUES ('work','Work',2,0,1,2);
         INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,silent,task_lane_id,task_sort_key)
         VALUES ('t','task',0,2,'completed',1,2,1,'work',1.5),
                ('u','task without steps',0,1,'pending',1,2,1,'work',2.5);
         INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,repeat_rule)
         VALUES ('r','alarm',100,1,'pending',1,2,'{\"kind\":\"daily\"}');
         INSERT INTO task_steps VALUES ('s','t','step',1,10,1,2);
         INSERT INTO task_steps VALUES ('s2','t','earlier step',0,5,1,2);
         INSERT INTO thoughts(id,body,tags,created_at,updated_at) VALUES ('c','capture','[]',1,2);
         INSERT INTO day_notes VALUES ('2026-11-23','note',1,2);"
    ).unwrap();
    fs::write(dir.join(IDENTITY), [1; 32]).unwrap();
}

fn payload(file: &Path, identity: Vec<u8>) -> BackupPayload {
    BackupPayload {
        manifest: BackupManifest {
            schema_version: 17,
            app_version: env!("CARGO_PKG_VERSION").into(),
            device_name: "synthetic".into(),
            created_ms: 0,
        },
        db: fs::read(file).unwrap(),
        iroh_secret: identity,
    }
}

fn scratch_dir(id: uuid::Uuid) -> std::path::PathBuf {
    std::env::temp_dir().join(format!("klaxon-recovery-{id}"))
}

fn migration_cli(mode: &str, output: &Path, db: Option<&Path>) -> std::process::ExitStatus {
    let cli = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tools/migration/export_legacy.py");
    let python = if cfg!(windows) { "python" } else { "python3" };
    let mut command = Command::new(python);
    command
        .arg("-B")
        .arg(cli)
        .arg(mode)
        .arg("--output")
        .arg(output);
    if let Some(db) = db {
        let mut source = std::ffi::OsString::from("desktop=");
        source.push(db);
        command.arg("--source").arg(source);
    }
    command.status().unwrap()
}

fn migration_export(db: &Path, output: &Path) {
    assert!(
        migration_cli("export", output, Some(db)).success(),
        "migration export failed"
    );
    assert!(
        migration_cli("verify", output, None).success(),
        "migration checksum verification failed"
    );
}

fn main() {
    if let Some(id) = std::env::args().nth(1) {
        let root = scratch_dir(uuid::Uuid::parse_str(&id).unwrap());
        let writer = Connection::open_with_flags(
            root.join("live").join(DB),
            OpenFlags::SQLITE_OPEN_READ_WRITE,
        )
        .unwrap();
        writer.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
        writer
            .execute_batch(
                "BEGIN;
             UPDATE reminders SET task_sort_key=0.5 WHERE id='u';
             UPDATE task_steps SET title='committed step',sort_key=1 WHERE id='s';
             UPDATE reminders SET state='snoozed',snooze_until=200 WHERE id='r';
             UPDATE thoughts SET body='committed capture' WHERE id='c';
             UPDATE day_notes SET body='' WHERE day='2026-11-23';
             COMMIT;
             BEGIN;
             DELETE FROM task_steps;
             UPDATE thoughts SET body='uncommitted' WHERE id='c';",
            )
            .unwrap();
        std::process::exit(0);
    }

    let id = uuid::Uuid::new_v4();
    let root = scratch_dir(id);
    fs::create_dir(&root).unwrap();
    let result = std::panic::catch_unwind(|| rehearse(&root, id));
    fs::remove_dir_all(&root).unwrap();
    if let Err(failure) = result {
        std::panic::resume_unwind(failure);
    }
    println!("Passed automatic undo and encrypted recovery checks for committed data, order, identity, epoch, empty alarm records, source verification, and identical migration exports. Scratch directory removed.");
}

fn rehearse(root: &Path, id: uuid::Uuid) {
    let live = root.join("live");
    let other = root.join("replacement");
    seed(&live);
    seed(&other);
    let live_db = live.join(DB);
    let other_db = other.join(DB);
    let initial = domain(&live_db);
    assert_eq!(initial[0], "17");
    assert_eq!(initial[7], "0");
    Connection::open(&other_db)
        .unwrap()
        .execute_batch(
            "UPDATE reminders SET title='replacement' WHERE id='t';
         UPDATE task_steps SET task_id='u' WHERE id='s';
         UPDATE thoughts SET body='replacement capture' WHERE id='c';",
        )
        .unwrap();
    let replacement_domain = domain(&other_db);
    fs::write(other.join(IDENTITY), [2; 32]).unwrap();
    let replacement = payload(&other_db, fs::read(other.join(IDENTITY)).unwrap());
    let live_main = fs::read(&live_db).unwrap();
    stage(&live, &replacement).unwrap();
    assert!(staged_pending(&live));
    assert_eq!(fs::read(&live_db).unwrap(), live_main);
    assert_eq!(fs::read(live.join(IDENTITY)).unwrap(), [1; 32]);

    assert!(Command::new(std::env::current_exe().unwrap())
        .arg(id.to_string())
        .status()
        .unwrap()
        .success());
    let wal = live.join("klaxon.db-wal");
    assert!(fs::metadata(&wal).unwrap().len() > 32);
    assert_eq!(fs::read(&live_db).unwrap(), live_main);
    let mut expected = initial.clone();
    expected[2] = expected[2].replace(
        r#"["t","task","work",1.5,"completed"],["u","task without steps","work",2.5,"pending"]"#,
        r#"["u","task without steps","work",0.5,"pending"],["t","task","work",1.5,"completed"]"#,
    );
    expected[3] = r#"[["s","t","committed step",1,1],["s2","t","earlier step",0,5]]"#.into();
    expected[4] = r#"[["r","alarm","snoozed",100,200,{"kind":"daily"}]]"#.into();
    expected[5] = r#"[["c","committed capture"]]"#.into();
    expected[6] = r#"[["2026-11-23",""]]"#.into();
    assert_ne!(expected[2], initial[2]);
    assert_eq!(domain(&live_db), expected);
    let original_epoch = scalar(&read_only(&live_db), "SELECT epoch FROM sync_epoch");

    let snapshot = root.join("snapshot.sqlite");
    {
        let source = read_only(&live_db);
        let mut dest = Connection::open(&snapshot).unwrap();
        rusqlite::backup::Backup::new(&source, &mut dest)
            .unwrap()
            .run_to_completion(64, Duration::from_millis(5), None)
            .unwrap();
        dest.pragma_update(None, "journal_mode", "DELETE").unwrap();
    }
    assert_eq!(domain(&snapshot), expected);
    let before = root.join("export-before");
    migration_export(&snapshot, &before);
    assert!(
        migration_cli("verify", &before, Some(&snapshot)).success(),
        "pre-restore snapshot must match its export"
    );
    let projection = fs::read(before.join("projection.json")).unwrap();
    let projected: serde_json::Value = serde_json::from_slice(&projection).unwrap();
    let records = &projected["records"];
    assert_eq!(records["tasks"][0]["legacyId"], "u");
    assert_eq!(records["steps"][0]["title"], "committed step");
    assert_eq!(records["reminders"][0]["snoozeUntil"], 200);
    assert_eq!(records["captures"][0]["body"], "committed capture");
    assert_eq!(records["dayNotes"][0]["body"], "");
    let archive = root.join("pre-restore.klaxonbak");
    let independent = payload(&snapshot, fs::read(live.join(IDENTITY)).unwrap());
    let sealed = seal(&independent, PASSPHRASE).unwrap();
    fs::write(&archive, &sealed).unwrap();
    let verified = unseal(&fs::read(&archive).unwrap(), PASSPHRASE).unwrap();
    assert_eq!(verified.db, independent.db);
    assert_eq!(verified.iroh_secret, [1; 32]);

    let undo = live.join("restore-undo");
    fs::create_dir(&undo).unwrap();
    fs::write(undo.join(DB), b"older undo database").unwrap();
    fs::write(undo.join("klaxon.db-wal"), b"stale undo WAL").unwrap();
    fs::write(undo.join("klaxon.db-shm"), b"stale undo SHM").unwrap();
    let scratch = live.join("restore-staging").join("restore-undo");
    fs::write(&scratch, b"block scratch directory creation").unwrap();
    let committed_wal = fs::read(&wal).unwrap();
    assert!(apply_staged_if_any(&live).is_err());
    assert!(staged_pending(&live));
    assert_eq!(fs::read(&live_db).unwrap(), live_main);
    assert_eq!(fs::read(&wal).unwrap(), committed_wal);
    assert_eq!(domain(&live_db), expected);
    assert_eq!(fs::read(live.join(IDENTITY)).unwrap(), [1; 32]);
    assert_eq!(fs::read(undo.join(DB)).unwrap(), b"older undo database");
    fs::remove_file(scratch).unwrap();

    #[cfg(windows)]
    {
        // Allow the original identity to be copied to undo, but deny its
        // replacement after the incoming database has already been installed.
        use std::os::windows::fs::OpenOptionsExt;
        let locked = fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(live.join(IDENTITY))
            .unwrap();
        for _ in 0..2 {
            assert!(apply_staged_if_any(&live).is_err());
            assert!(staged_pending(&live));
            assert_eq!(domain(&live_db), replacement_domain);
            assert_eq!(fs::read(live.join(IDENTITY)).unwrap(), [1; 32]);
            assert_eq!(domain(&undo.join(DB)), expected);
            assert_eq!(fs::read(undo.join(IDENTITY)).unwrap(), [1; 32]);
            assert!(stage(&live, &verified).is_err());
            let staging = live.join("restore-staging");
            assert!(fs::read(staging.join(DB)).unwrap() == replacement.db);
            assert_eq!(fs::read(staging.join(IDENTITY)).unwrap(), [2; 32]);
        }
        drop(locked);
    }
    assert!(apply_staged_if_any(&live).unwrap());
    assert!(!wal.exists());
    assert!(!live.join("klaxon.db-shm").exists());
    assert_eq!(domain(&live_db), replacement_domain);
    assert_eq!(fs::read(live.join(IDENTITY)).unwrap(), [2; 32]);
    assert!(!undo.join("klaxon.db-wal").exists());
    assert!(!undo.join("klaxon.db-shm").exists());
    assert_eq!(
        scalar(&read_only(&undo.join(DB)), "PRAGMA journal_mode"),
        "delete"
    );
    assert_eq!(domain(&undo.join(DB)), expected, "automatic restore undo");
    assert_eq!(fs::read(undo.join(IDENTITY)).unwrap(), [1; 32]);
    let replacement_epoch = scalar(&read_only(&live_db), "SELECT epoch FROM sync_epoch");
    assert_eq!(
        migration_cli("verify", &before, Some(&live_db)).code(),
        Some(1),
        "replacement must fail verification against the pre-restore export"
    );

    let recovery = unseal(&fs::read(&archive).unwrap(), PASSPHRASE).unwrap();
    stage(&live, &recovery).unwrap();
    assert_eq!(domain(&live_db), replacement_domain);
    assert_eq!(fs::read(live.join(IDENTITY)).unwrap(), [2; 32]);
    assert!(apply_staged_if_any(&live).unwrap());
    assert_eq!(domain(&live_db), expected);
    assert_eq!(fs::read(live.join(IDENTITY)).unwrap(), [1; 32]);
    assert_eq!(domain(&undo.join(DB)), replacement_domain);
    assert_eq!(fs::read(undo.join(IDENTITY)).unwrap(), [2; 32]);
    let recovered_epoch = scalar(&read_only(&live_db), "SELECT epoch FROM sync_epoch");
    assert_ne!(recovered_epoch, original_epoch);
    assert_ne!(recovered_epoch, replacement_epoch);
    assert!(!staged_pending(&live));
    assert!(!apply_staged_if_any(&live).unwrap());
    assert_eq!(domain(&other_db), replacement_domain);
    assert_eq!(fs::read(other.join(IDENTITY)).unwrap(), [2; 32]);
    assert_eq!(fs::read(&archive).unwrap(), sealed);
    assert!(
        migration_cli("verify", &before, Some(&live_db)).success(),
        "recovered database must match the pre-restore export"
    );
    let after = root.join("export-recovered");
    migration_export(&live_db, &after);
    for artifact in ["manifest.json", "projection.json", "report.json"] {
        assert!(
            fs::read(before.join(artifact)).unwrap() == fs::read(after.join(artifact)).unwrap(),
            "recovery changed the migration {artifact}"
        );
    }
}
