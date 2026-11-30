use super::*;
use crate::backup::container::BackupManifest;
use std::cell::Cell;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const CHILD: &str = "KLAXON_RESTORE_PROCESS_TEST_CHILD";
const CHECKPOINT: &str = "test-database-installed";
thread_local! { static INTERRUPT: Cell<bool> = const { Cell::new(false) }; }

pub(super) fn after_database_install(app_dir: &Path) {
    if INTERRUPT.get() {
        fs::write(app_dir.join(CHECKPOINT), []).unwrap();
        // Hold the restore lock inside apply until the parent kills this child.
        // EOF also releases the child if the parent itself disappears.
        let _ = std::io::stdin().read_exact(&mut [0]);
        panic!("parent closed the checkpoint pipe without terminating the installer");
    }
}

fn fixture_root(id: uuid::Uuid) -> PathBuf {
    std::env::temp_dir().join(format!("klaxon-process-restore-{id}"))
}

fn installer(id: uuid::Uuid, mode: &str) -> Command {
    let mut command = Command::new(std::env::current_exe().unwrap());
    let module = module_path!().split_once("::").unwrap().1;
    command
        .args([
            "--exact",
            &format!("{module}::killed_installer_recovers_the_original_undo_and_incoming_pair"),
        ])
        .env(CHILD, format!("{mode}/{id}"));
    command
}

fn interrupt_install(id: uuid::Uuid, checkpoint: &Path) {
    assert!(!checkpoint.exists());
    let mut child = installer(id, "interrupt")
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    while !checkpoint.try_exists().unwrap() {
        if let Some(status) = child.try_wait().unwrap() {
            panic!("installer exited before its checkpoint: {status}");
        }
        if Instant::now() >= deadline {
            child.kill().unwrap();
            child.wait().unwrap();
            panic!("installer timed out before its checkpoint");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    child.kill().unwrap();
    assert!(!child.wait().unwrap().success());
    fs::remove_file(checkpoint).unwrap();
}

fn seed(path: &Path, body: &str) {
    let db = crate::db::open(path).unwrap();
    db.execute(
        "INSERT INTO thoughts(id,body,tags,created_at,updated_at) VALUES ('capture',?1,'[]',1,1)",
        [body],
    )
    .unwrap();
}

fn state(path: &Path) -> (String, String) {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let integrity: String = db
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .unwrap();
    assert_eq!(integrity, "ok");
    db.query_row(
        "SELECT body, epoch FROM thoughts CROSS JOIN sync_epoch WHERE thoughts.id='capture'",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .unwrap()
}

#[test]
fn killed_installer_recovers_the_original_undo_and_incoming_pair() {
    if let Ok(request) = std::env::var(CHILD) {
        let (mode, id) = request.split_once('/').unwrap();
        let root = fixture_root(uuid::Uuid::parse_str(id).unwrap());
        let live = root.join("live");
        match mode {
            "interrupt" | "recover" => {
                assert!(staged_pending(&live));
                assert!(cold_access(&live).is_err());
                INTERRUPT.set(mode == "interrupt");
                assert!(apply_staged_if_any(&live).unwrap());
                assert_eq!(mode, "recover", "installer ran past its checkpoint");
            }
            "reopen" => assert!(!apply_staged_if_any(&live).unwrap()),
            _ => panic!("unknown helper mode"),
        }
        assert!(cold_access(&live).is_ok());
        return;
    }

    let id = uuid::Uuid::new_v4();
    let root = fixture_root(id);
    fs::create_dir(&root).unwrap();
    let result = std::panic::catch_unwind(|| exercise(&root, id));
    fs::remove_dir_all(&root).unwrap();
    assert!(!root.exists());
    if let Err(failure) = result {
        std::panic::resume_unwind(failure);
    }
}

fn exercise(root: &Path, id: uuid::Uuid) {
    let live = root.join("live");
    fs::create_dir(&live).unwrap();
    let live_db = live.join(DB);
    let source_db = root.join("incoming.db");
    seed(&live_db, "original");
    seed(&source_db, "incoming");
    fs::write(live.join(IDENTITY), [1; 32]).unwrap();
    let source = state(&source_db);
    let incoming = BackupPayload {
        manifest: BackupManifest {
            schema_version: 17,
            app_version: env!("CARGO_PKG_VERSION").into(),
            device_name: "fixture".into(),
            created_ms: 0,
        },
        db: fs::read(&source_db).unwrap(),
        iroh_secret: vec![2; 32],
    };
    stage(&live, &incoming).unwrap();
    let staging = live.join(STAGING);
    assert!(staging.join(READY).is_file());
    assert!(!staging.join(INSTALLING).exists());
    // This edit landed after the incoming archive was staged.
    let writer = Connection::open(&live_db).unwrap();
    assert_eq!(
        writer
            .execute(
                "UPDATE thoughts SET body='late commit' WHERE id='capture'",
                []
            )
            .unwrap(),
        1
    );
    drop(writer);
    let original = state(&live_db);
    assert_eq!(original.0, "late commit");
    assert_eq!(fs::read(live.join(IDENTITY)).unwrap(), [1; 32]);

    let undo = live.join(UNDO);
    let checkpoint = live.join(CHECKPOINT);
    let interrupt_and_inspect = || {
        interrupt_install(id, &checkpoint);
        assert!(staging.join(INSTALLING).is_file());
        assert!(!staging.join(READY).exists());
        assert!(cold_access(&live).is_err());
        let prepared = state(&staging.join("work").join(PREPARED));
        assert_eq!(prepared.0, "incoming");
        assert_ne!(prepared.1, source.1);
        assert_eq!(state(&live_db), prepared);
        assert_eq!(fs::read(live.join(IDENTITY)).unwrap(), [1; 32]);
        assert!(fs::read(staging.join(DB)).unwrap() == incoming.db);
        assert_eq!(fs::read(staging.join(IDENTITY)).unwrap(), [2; 32]);
        assert_eq!(state(&undo.join(DB)), original);
        assert_eq!(fs::read(undo.join(IDENTITY)).unwrap(), [1; 32]);
        (prepared, fs::read(undo.join(DB)).unwrap())
    };
    let (prepared, undo_bytes) = interrupt_and_inspect();
    let (retried, retried_undo) = interrupt_and_inspect();
    assert_eq!(retried, prepared, "retry must retain the prepared epoch");
    assert!(
        retried_undo == undo_bytes,
        "retry replaced the undo database"
    );

    for mode in ["recover", "reopen"] {
        assert!(installer(id, mode).status().unwrap().success());
        assert!(!staging.exists());
        assert_eq!(state(&live_db), prepared);
        assert_eq!(fs::read(live.join(IDENTITY)).unwrap(), [2; 32]);
        assert_eq!(state(&undo.join(DB)), original);
        assert!(fs::read(undo.join(DB)).unwrap() == undo_bytes);
        assert_eq!(fs::read(undo.join(IDENTITY)).unwrap(), [1; 32]);
    }
}
