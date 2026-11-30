use std::{fs, path::Path, time::Duration};

use parking_lot::Mutex;
use rusqlite::{backup::Backup, ffi, Connection, OptionalExtension, Transaction};

use crate::backup::container::{BackupManifest, BackupPayload};
use crate::error::{AppError, AppResult};

pub(super) fn build(app_dir: &Path, db: &Mutex<Connection>) -> AppResult<BackupPayload> {
    let (schema_version, device_name, db_bytes) = {
        let mut source = db.lock();
        let snapshot = source.transaction()?;
        // The first main-schema read pins the same committed pages for the
        // metadata, image size and online backup, even with another WAL writer.
        let schema_version = snapshot.query_row(
            "SELECT COALESCE(MAX(version),0) FROM main.schema_version",
            [],
            |row| row.get(0),
        )?;
        let device_name = snapshot
            .query_row(
                "SELECT value FROM main.settings WHERE key = 'device_name'",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| "Klaxon".into());
        let (page_size, size) = image_size(&snapshot)?;
        let mut bytes = Vec::new();
        bytes.try_reserve_exact(size).map_err(|_| {
            AppError::Invalid(format!(
                "not enough memory for the {size}-byte backup image"
            ))
        })?;
        bytes.resize(size, 0);
        copy_into(&snapshot, page_size, &mut bytes)?;
        snapshot.commit()?;
        (schema_version, device_name, bytes)
    };
    let iroh_secret = fs::read(app_dir.join("klaxon-iroh-secret.bin"))
        .map_err(|e| AppError::Invalid(format!("read iroh secret: {e}")))?;

    Ok(BackupPayload {
        manifest: BackupManifest {
            schema_version,
            app_version: env!("CARGO_PKG_VERSION").into(),
            device_name,
            created_ms: crate::models::now_ms(),
        },
        db: db_bytes,
        iroh_secret,
    })
}

fn image_size(snapshot: &Transaction<'_>) -> AppResult<(i64, usize)> {
    let count: i64 = snapshot.query_row("PRAGMA main.page_count", [], |row| row.get(0))?;
    let page_size: i64 = snapshot.query_row("PRAGMA main.page_size", [], |row| row.get(0))?;
    let size = count
        .checked_mul(page_size)
        .and_then(|n| usize::try_from(n).ok())
        .filter(|n| *n > 0)
        .ok_or_else(|| AppError::Invalid("unsupported backup image size".into()))?;
    Ok((page_size, size))
}

fn copy_into(snapshot: &Transaction<'_>, page_size: i64, image: &mut [u8]) -> AppResult<()> {
    let mut destination = Connection::open_in_memory()?;
    let capacity = i64::try_from(image.len())
        .map_err(|_| AppError::Invalid("unsupported backup image size".into()))?;
    // SAFETY: this private connection gets an empty SQLite file backed by the
    // initialized slice. Flags 0 prohibit SQLite from resizing or freeing it.
    // Only SQLite accesses the slice until destination is closed or dropped,
    // including early returns. The caller owns the allocation throughout.
    let rc = unsafe {
        ffi::sqlite3_deserialize(
            destination.handle(),
            std::ptr::null(),
            image.as_mut_ptr(),
            0,
            capacity,
            0,
        )
    };
    if rc != ffi::SQLITE_OK {
        return Err(rusqlite::Error::SqliteFailure(ffi::Error::new(rc), None).into());
    }
    destination.pragma_update(None, "page_size", page_size)?;
    Backup::new(snapshot, &mut destination)?.run_to_completion(
        64,
        Duration::from_millis(5),
        None,
    )?;
    #[cfg(test)]
    process_death::after_copy();
    destination.close().map_err(|(_, e)| e)?;
    Ok(())
}

#[cfg(test)]
#[path = "export_snapshot/process_death.rs"]
mod process_death;

#[cfg(test)]
#[path = "export_snapshot/schema16.rs"]
mod schema16;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_offline_capture_can_be_backed_up_and_restored_without_enabling_sync() {
        let profile = tempfile::tempdir().unwrap();
        let path = profile.path().join("klaxon.db");
        let id = crate::share::save_shared_thought(&path, None, "first offline capture").unwrap();
        let source = Mutex::new(crate::db::open(&path).unwrap());
        let payload = build(profile.path(), &source).unwrap();
        let secret = fs::read(profile.path().join("klaxon-iroh-secret.bin")).unwrap();
        assert_eq!(secret.len(), 32);
        assert!(secret == payload.iroh_secret);
        let archive = crate::backup::container::seal(&payload, "synthetic passphrase").unwrap();
        let restored = crate::backup::container::unseal(&archive, "synthetic passphrase").unwrap();
        let copy = tempfile::tempdir().unwrap();
        crate::backup::restore::stage(copy.path(), &restored).unwrap();
        assert!(crate::backup::restore::apply_staged_if_any(copy.path()).unwrap());
        assert!(fs::read(copy.path().join("klaxon-iroh-secret.bin")).unwrap() == secret);
        let db = crate::db::open(&copy.path().join("klaxon.db")).unwrap();
        let body: String = db
            .query_row("SELECT body FROM thoughts WHERE id = ?1", [id], |r| r.get(0))
            .unwrap();
        assert_eq!(body, "first offline capture");
        let sync: String = db
            .query_row("SELECT value FROM settings WHERE key = 'sync_enabled'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(sync, "false");
    }

    #[test]
    fn invalid_source_creates_no_export_and_can_be_retried() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.db");
        let exports = dir.path().join("exports");
        fs::create_dir(&exports).unwrap();
        fs::write(&source, b"synthetic invalid database content").unwrap();
        let bad = Mutex::new(Connection::open(&source).unwrap());

        assert!(matches!(build(&exports, &bad), Err(AppError::Db(_))));
        assert_eq!(fs::read_dir(&exports).unwrap().count(), 0);

        let good = Mutex::new(Connection::open_in_memory().unwrap());
        good.lock()
            .execute_batch(
                "CREATE TABLE schema_version(version INTEGER);
             CREATE TABLE settings(key TEXT, value TEXT);",
            )
            .unwrap();
        fs::write(exports.join("klaxon-iroh-secret.bin"), [7; 32]).unwrap();
        let payload = build(&exports, &good).unwrap();
        assert_eq!(payload.manifest.device_name, "Klaxon");
        assert_eq!(payload.manifest.schema_version, 0);
        assert_eq!(payload.iroh_secret, [7; 32]);
        assert_eq!(fs::read_dir(&exports).unwrap().count(), 1);
    }

    #[test]
    fn unreadable_name_fails_without_publishing_an_image() {
        let dir = tempfile::tempdir().unwrap();
        let source = Mutex::new(Connection::open_in_memory().unwrap());
        source
            .lock()
            .execute_batch(
                "CREATE TABLE schema_version(version INTEGER);
             CREATE TABLE settings(key TEXT, value TEXT);
             INSERT INTO settings VALUES('device_name', X'FF');",
            )
            .unwrap();
        fs::write(dir.path().join("klaxon-iroh-secret.bin"), [7; 32]).unwrap();
        assert!(matches!(build(dir.path(), &source), Err(AppError::Db(_))));
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);

        source
            .lock()
            .execute("UPDATE settings SET value = ''", [])
            .unwrap();
        let payload = build(dir.path(), &source).unwrap();
        assert_eq!(payload.manifest.device_name, "Klaxon");
    }

    #[test]
    fn export_preserves_another_open_export_copy_in_the_same_directory() {
        let dir = tempfile::tempdir().unwrap();
        let occupied = dir.path().join("export-tmp.db");
        let other = Connection::open(&occupied).unwrap();
        other
            .execute_batch(
                "CREATE TABLE settings(key TEXT, value TEXT);
             INSERT INTO settings VALUES('device_name', 'other export');",
            )
            .unwrap();
        let existing = fs::read(&occupied).unwrap();

        let source = Connection::open_in_memory().unwrap();
        source
            .execute_batch(
                "CREATE TABLE schema_version(version INTEGER);
             CREATE TABLE settings(key TEXT, value TEXT);
             INSERT INTO settings VALUES('device_name', 'new export');",
            )
            .unwrap();
        let db = Mutex::new(source);
        fs::write(dir.path().join("klaxon-iroh-secret.bin"), [7; 32]).unwrap();
        let payload = build(dir.path(), &db).unwrap();

        assert_eq!(payload.manifest.device_name, "new export");
        assert!(
            fs::read(&occupied).unwrap() == existing,
            "other export changed"
        );
        assert_eq!(
            crate::db::settings::get(&other, "device_name")
                .unwrap()
                .as_deref(),
            Some("other export"),
        );
    }

    #[test]
    fn fixed_buffer_rejects_a_short_copy_and_preserves_the_pinned_wal_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("source.db");
        let mut reader = Connection::open(&path).unwrap();
        reader
            .execute_batch(
                "PRAGMA page_size=8192;
             PRAGMA journal_mode=WAL;
             CREATE TABLE fixture(note TEXT, data BLOB);
             INSERT INTO fixture VALUES('before', zeroblob(30000));",
            )
            .unwrap();
        let snapshot = reader.transaction().unwrap();
        let (page_size, size) = image_size(&snapshot).unwrap();
        assert_eq!(page_size, 8192);
        Connection::open(&path)
            .unwrap()
            .execute("UPDATE fixture SET note='after', data=zeroblob(70000)", [])
            .unwrap();
        let mut image = vec![0; size];
        let error = copy_into(&snapshot, page_size, &mut image[..size - 8192]).unwrap_err();
        assert!(
            matches!(error, AppError::Db(rusqlite::Error::SqliteFailure(e, _)) if e.code == rusqlite::ErrorCode::DiskFull)
        );
        copy_into(&snapshot, page_size, &mut image).unwrap();
        snapshot.commit().unwrap();
        let exported_path = dir.path().join("copy.db");
        fs::write(&exported_path, image).unwrap();
        let exported = Connection::open(exported_path).unwrap();
        for (db, expected) in [(&reader, ("after", 70000)), (&exported, ("before", 30000))] {
            let (note, len): (String, i64) = db
                .query_row("SELECT note, length(data) FROM fixture", [], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
                .unwrap();
            assert_eq!((note.as_str(), len), expected);
            assert_eq!(
                db.query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
                    .unwrap(),
                "ok"
            );
        }
    }

    #[test]
    fn manifest_describes_the_exported_main_database_and_committed_wal() {
        let dir = tempfile::tempdir().unwrap();
        let source = Connection::open(dir.path().join("source.db")).unwrap();
        source
            .execute_batch(
                "PRAGMA journal_mode = WAL;
             PRAGMA wal_autocheckpoint = 0;
             CREATE TABLE schema_version(version INTEGER);
             CREATE TABLE settings(key TEXT, value TEXT);
             INSERT INTO schema_version VALUES(4);
             INSERT INTO settings VALUES('device_name', 'before');
             PRAGMA wal_checkpoint(TRUNCATE);
             UPDATE settings SET value = 'archived';
             INSERT INTO schema_version VALUES(5);
             CREATE TEMP TABLE settings AS SELECT 'device_name' AS key, 'live only' AS value;
             CREATE TEMP TABLE schema_version AS SELECT 6 AS version;",
            )
            .unwrap();
        // Connection-local tables make a separate metadata read from the live
        // connection observably different from the main schema being archived.
        let db = Mutex::new(source);
        fs::write(dir.path().join("klaxon-iroh-secret.bin"), [3; 32]).unwrap();
        let payload = build(dir.path(), &db).unwrap();
        let archived_path = dir.path().join("archived.db");
        fs::write(&archived_path, payload.db).unwrap();
        let archived = Connection::open(archived_path).unwrap();
        let name: String = archived
            .query_row("SELECT value FROM settings", [], |r| r.get(0))
            .unwrap();
        let version: i64 = archived
            .query_row("SELECT MAX(version) FROM schema_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(name, "archived");
        assert_eq!(version, 5);
        assert_eq!(payload.manifest.device_name, name);
        assert_eq!(payload.manifest.schema_version, version);
    }
}
