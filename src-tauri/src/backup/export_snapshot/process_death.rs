use std::cell::Cell;
use std::collections::BTreeSet;
use std::ffi::OsString;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use rusqlite::{Connection, OpenFlags};

const CHILD: &str = "KLAXON_EXPORT_PROCESS_TEST_CHILD";
const READY: &str = "test-export-copy-complete";
const IDENTITY: &str = "klaxon-iroh-secret.bin";
const FIXTURE_KEY: [u8; 32] = [0x5a; 32];
thread_local! { static INTERRUPT: Cell<bool> = const { Cell::new(false) }; }

pub(super) fn after_copy() {
    if INTERRUPT.get() {
        fs::write(Path::new("app").join(READY), []).unwrap();
        // Keep the snapshot open until killed. EOF releases an orphaned helper.
        let _ = std::io::stdin().read_exact(&mut [0]);
        panic!("parent closed the export checkpoint pipe");
    }
}

fn entries(dir: &Path) -> BTreeSet<OsString> {
    fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect()
}

fn interrupt_export(root: &Path) {
    let module = module_path!().split_once("::").unwrap().1;
    let temp = root.join("temp");
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            &format!("{module}::killed_export_leaves_no_plaintext_snapshot"),
        ])
        .current_dir(root)
        .env(CHILD, root.file_name().unwrap())
        .env("TMP", &temp)
        .env("TEMP", &temp)
        .env("TMPDIR", &temp)
        .env("SQLITE_TMPDIR", &temp)
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let ready = root.join("app").join(READY);
    let deadline = Instant::now() + Duration::from_secs(30);
    while !ready.try_exists().unwrap() {
        if let Some(status) = child.try_wait().unwrap() {
            panic!("exporter exited before copying the database ({status})");
        }
        if Instant::now() >= deadline {
            child.kill().unwrap();
            child.wait().unwrap();
            panic!("exporter timed out before copying the database");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    child.kill().unwrap();
    assert!(!child.wait().unwrap().success());
    fs::remove_file(ready).unwrap();
}

#[test]
fn killed_export_leaves_no_plaintext_snapshot() {
    if let Some(fixture_name) = std::env::var_os(CHILD) {
        let root = std::env::current_dir().unwrap();
        assert!(root.file_name() == Some(fixture_name.as_os_str()));
        assert!(fixture_name
            .to_string_lossy()
            .starts_with("klaxon-export-kill-"));
        let app = root.join("app");
        let source =
            Connection::open_with_flags(app.join("klaxon.db"), OpenFlags::SQLITE_OPEN_READ_WRITE)
                .unwrap();
        INTERRUPT.set(true);
        let _ = super::build(&app, &Mutex::new(source)).unwrap();
        panic!("exporter ran past its checkpoint");
    }

    let root = tempfile::Builder::new()
        .prefix("klaxon-export-kill-")
        .tempdir()
        .unwrap();
    let app = root.path().join("app");
    let temp = root.path().join("temp");
    fs::create_dir(&app).unwrap();
    fs::create_dir(&temp).unwrap();
    fs::write(app.join(IDENTITY), FIXTURE_KEY).unwrap();
    let db_path = app.join("klaxon.db");
    let wal_path = app.join("klaxon.db-wal");
    let writer = Connection::open(&db_path).unwrap();
    writer
        .execute_batch(
            "PRAGMA page_size=4096;
         PRAGMA journal_mode=WAL;
         PRAGMA wal_autocheckpoint=0;
         CREATE TABLE schema_version(version INTEGER);
         INSERT INTO schema_version VALUES(5);
         CREATE TABLE settings(key TEXT, value TEXT);
         CREATE TABLE fixture(data BLOB);
         INSERT INTO fixture VALUES(zeroblob(1048576));
         PRAGMA wal_checkpoint(TRUNCATE);
         INSERT INTO settings VALUES('device_name','committed-in-wal');",
        )
        .unwrap();
    let original_db = fs::read(&db_path).unwrap();
    let original_wal = fs::read(&wal_path).unwrap();
    assert!(original_db.len() > 64 * 4096 && original_wal.len() > 32);
    let initial_app = entries(&app);
    let initial_root = entries(root.path());

    interrupt_export(root.path());

    assert!(
        entries(&app) == initial_app,
        "killed export left an artifact in app data"
    );
    assert!(
        entries(&temp).is_empty(),
        "killed export left a temporary artifact"
    );
    assert!(
        entries(root.path()) == initial_root,
        "killed export left a working-directory artifact"
    );
    assert!(
        fs::read(&db_path).unwrap() == original_db,
        "source database changed"
    );
    assert!(
        fs::read(&wal_path).unwrap() == original_wal,
        "source WAL changed"
    );
    assert!(
        fs::read(app.join(IDENTITY)).unwrap() == FIXTURE_KEY,
        "source identity changed"
    );

    let reopened = Connection::open(&db_path).unwrap();
    let retry = super::build(&app, &Mutex::new(reopened)).unwrap();
    let phrase = "offline fixture passphrase";
    let archive = crate::backup::container::seal(&retry, phrase).unwrap();
    let payload = crate::backup::container::unseal(&archive, phrase).unwrap();
    assert!(
        payload.iroh_secret == FIXTURE_KEY,
        "retry used a different identity"
    );
    assert!(payload.manifest.device_name == "committed-in-wal");
    assert_eq!(payload.manifest.schema_version, 5);
    let retried = root.path().join("retry-check.db");
    fs::write(&retried, payload.db).unwrap();
    let archived = Connection::open(&retried).unwrap();
    let correct: bool = archived
        .query_row(
            "SELECT value='committed-in-wal' AND length(data)=1048576
         FROM settings CROSS JOIN fixture WHERE key='device_name'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(correct, "retry lost committed fixture data");
}
