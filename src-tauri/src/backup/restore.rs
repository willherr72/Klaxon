//! Restore staging. Import never touches live files: the decrypted
//! payload lands in `restore-staging/` with a marker, and the swap runs
//! on the next boot before the database opens. The displaced files go to
//! `restore-undo/` for one level of recovery.

use std::{fs, path::Path};

use rusqlite::{Connection, DatabaseName, OpenFlags};

use crate::backup::container::BackupPayload;
use crate::error::{AppError, AppResult};

const STAGING: &str = "restore-staging";
const UNDO: &str = "restore-undo";
const DB: &str = "klaxon.db";
const IDENTITY: &str = "klaxon-iroh-secret.bin";
const READY: &str = "READY";
const INSTALLING: &str = "INSTALLING";
const PREPARED: &str = "prepared.db";

// The Settings import commands and Android cold entry points share the
// application process. A cold operation keeps its pair for its whole use.
static RESTORE_LOCK: parking_lot::RwLock<()> = parking_lot::RwLock::new(());

fn pending(staging: &Path) -> std::io::Result<bool> {
    Ok(staging.join(READY).try_exists()? || staging.join(INSTALLING).try_exists()?)
}

pub fn staged_pending(app_dir: &Path) -> bool {
    pending(&app_dir.join(STAGING)).unwrap_or(true)
}

pub(crate) fn cold_access(app_dir: &Path) -> AppResult<parking_lot::RwLockReadGuard<'static, ()>> {
    let guard = RESTORE_LOCK.read();
    if pending(&app_dir.join(STAGING))? {
        return Err(AppError::Invalid(
            "open Klaxon to finish the pending restore".into(),
        ));
    }
    Ok(guard)
}

fn staged_source(staging: &Path) -> AppResult<Connection> {
    let identity = fs::metadata(staging.join(IDENTITY))?;
    if !identity.is_file() || identity.len() != 32 {
        return Err(AppError::Invalid(
            "restore requires a 32-byte device identity".into(),
        ));
    }
    // db::open creates and migrates empty databases. A legacy READY can
    // survive either staged file having already been moved to live.
    open_supported_database(&staging.join(DB))
}

fn check_schema(version: i64) -> AppResult<()> {
    if version > crate::db::migrations::LATEST_SCHEMA_VERSION {
        return Err(AppError::Invalid(
            "this backup came from a newer Klaxon — update the app first".into(),
        ));
    }
    Ok(())
}

fn open_supported_database(path: &Path) -> AppResult<Connection> {
    let source = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let version = source.query_row(
        "SELECT version FROM schema_version ORDER BY version DESC LIMIT 1",
        [],
        |row| row.get::<_, i64>(0),
    )?;
    check_schema(version)?;
    Ok(source)
}

/// Publish READY only after a complete pair has been written and checked.
pub fn stage(app_dir: &Path, payload: &BackupPayload) -> AppResult<()> {
    let _guard = RESTORE_LOCK.write();
    let staging = app_dir.join(STAGING);
    if pending(&staging)? {
        return Err(AppError::Invalid("a restore is already pending".into()));
    }
    check_schema(payload.manifest.schema_version)?;
    if staging.try_exists()? {
        // Unpublished legacy debris can include SQLite sidecars.
        fs::remove_dir_all(&staging)?;
    }
    fs::create_dir_all(&staging)?;
    let result = write_pair(&staging, payload);
    if result.is_err() {
        if let Err(e) = fs::remove_dir_all(&staging) {
            log::warn!("unpublished restore cleanup deferred: {e}");
        }
    }
    result
}

fn write_pair(staging: &Path, payload: &BackupPayload) -> AppResult<()> {
    fs::write(staging.join(DB), &payload.db)?;
    fs::write(staging.join(IDENTITY), &payload.iroh_secret)?;
    drop(staged_source(staging)?);
    fs::write(staging.join("marker.tmp"), b"2")?;
    fs::rename(staging.join("marker.tmp"), staging.join(READY))?;
    Ok(())
}

fn remove_if_present(path: &Path) -> std::io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn clear_db_sidecars(dir: &Path) -> AppResult<()> {
    for name in ["klaxon.db-shm", "klaxon.db-wal", "klaxon.db-journal"] {
        remove_if_present(&dir.join(name))?;
    }
    Ok(())
}

fn snapshot_for_undo(live_db: &Path, snapshot: &Path) -> AppResult<()> {
    let source = Connection::open_with_flags(live_db, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    source.backup(DatabaseName::Main, snapshot, None)?;
    drop(source);
    // Retain committed WAL edits in a standalone undo. Checkpoint live
    // too, so an error before installation leaves usable live data.
    Connection::open_with_flags(snapshot, OpenFlags::SQLITE_OPEN_READ_WRITE)?.pragma_update(
        None,
        "journal_mode",
        "DELETE",
    )?;
    Connection::open_with_flags(live_db, OpenFlags::SQLITE_OPEN_READ_WRITE)?.pragma_update(
        None,
        "journal_mode",
        "DELETE",
    )?;
    Ok(())
}

fn prepare_install(app_dir: &Path, staging: &Path) -> AppResult<()> {
    let source = staged_source(staging)?;
    let live_db = app_dir.join(DB);
    if fs::read(staging.join(READY))? != b"2"
        && !live_db.try_exists()?
        && app_dir.join(UNDO).join(DB).try_exists()?
    {
        return Err(AppError::Invalid(
            "legacy restore may have already displaced the live database; preserve undo for recovery".into(),
        ));
    }

    // Work on a separate copy. This also includes any committed pages
    // left in a staged WAL by a legacy attempt. Discard partial preparation.
    let work = staging.join("work");
    if work.try_exists()? {
        fs::remove_dir_all(&work)?;
    }
    fs::create_dir(&work)?;
    let prepared = work.join(PREPARED);
    source.backup(DatabaseName::Main, &prepared, None)?;
    drop(source);
    let conn = crate::db::open(&prepared)?;
    crate::db::sync_log::reset_after_restore(&conn)?;
    conn.pragma_update(None, "journal_mode", "DELETE")?;
    drop(conn);

    let displaced = staging.join(UNDO);
    if displaced.try_exists()? {
        fs::remove_dir_all(&displaced)?;
    }
    fs::create_dir(&displaced)?;
    if app_dir.join(IDENTITY).try_exists()? {
        fs::copy(app_dir.join(IDENTITY), displaced.join(IDENTITY))?;
    }
    if live_db.try_exists()? {
        if app_dir.join("klaxon.db-wal").try_exists()?
            || app_dir.join("klaxon.db-journal").try_exists()?
        {
            snapshot_for_undo(&live_db, &displaced.join(DB))?;
        } else {
            // Preserve even a damaged standalone main file for recovery.
            fs::copy(live_db, displaced.join(DB))?;
        }
    }
    // From this point forward live may be mixed. Never snapshot it again.
    fs::rename(staging.join(READY), staging.join(INSTALLING))?;
    Ok(())
}

fn publish_undo(app_dir: &Path, staging: &Path) -> AppResult<()> {
    let displaced = staging.join(UNDO);
    let undo = app_dir.join(UNDO);
    if displaced.try_exists()? {
        if undo.try_exists()? {
            fs::rename(&undo, staging.join("previous-undo"))?;
        }
        // Directory rename publishes the displaced DB and identity together.
        fs::rename(displaced, &undo)?;
    }
    if !fs::metadata(&undo)?.is_dir() {
        return Err(AppError::Invalid("missing restore undo directory".into()));
    }
    Ok(())
}

fn install_copy(source: &Path, temporary: &Path, live: &Path) -> AppResult<()> {
    fs::copy(source, temporary)?;
    fs::rename(temporary, live)?;
    Ok(())
}

/// Must finish successfully before opening the live database or identity.
pub fn apply_staged_if_any(app_dir: &Path) -> AppResult<bool> {
    let staging = app_dir.join(STAGING);
    if !pending(&staging)? {
        return Ok(false);
    }
    let _guard = RESTORE_LOCK.write();
    let installing = staging.join(INSTALLING);
    if !installing.try_exists()? {
        if !staging.join(READY).try_exists()? {
            return Ok(false);
        }
        prepare_install(app_dir, &staging)?;
    } else {
        // A different app version may have prepared this restore before restart.
        open_supported_database(&staging.join("work").join(PREPARED))?;
    }

    publish_undo(app_dir, &staging)?;
    clear_db_sidecars(app_dir)?;
    let work = staging.join("work");
    let temporary = work.join("install.tmp");
    install_copy(&work.join(PREPARED), &temporary, &app_dir.join(DB))?;
    #[cfg(test)]
    process_interruption::after_database_install(app_dir);
    install_copy(&staging.join(IDENTITY), &temporary, &app_dir.join(IDENTITY))?;
    // The application can start only after both installs and marker removal.
    fs::remove_file(installing)?;
    if let Err(e) = fs::remove_dir_all(&staging) {
        log::warn!("restore applied; staging cleanup deferred: {e}");
    }
    log::info!(
        "restore applied; previous files in {}",
        app_dir.join(UNDO).display()
    );
    Ok(true)
}

#[cfg(test)]
#[path = "restore/process_interruption.rs"]
mod process_interruption;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backup::container::{BackupManifest, BackupPayload};

    fn tmp() -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!("klx-restore-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    fn payload() -> BackupPayload {
        let source = tmp();
        let path = source.join("payload.db");
        drop(crate::db::open(&path).unwrap());
        let db = std::fs::read(path).unwrap();
        std::fs::remove_dir_all(source).unwrap();
        BackupPayload {
            manifest: BackupManifest {
                schema_version: 1,
                app_version: "0.5.1".into(),
                device_name: "old-laptop".into(),
                created_ms: 1,
            },
            db,
            iroh_secret: b"NEW-SECRET-32-BYTES-PADDED......".to_vec(),
        }
    }

    #[test]
    fn newer_archive_manifest_or_sqlite_schema_cannot_publish_ready() {
        let dir = tempfile::tempdir().unwrap();
        let mut backup = payload();
        backup.manifest.schema_version = crate::db::migrations::LATEST_SCHEMA_VERSION + 1;
        assert!(stage(dir.path(), &backup)
            .unwrap_err()
            .to_string()
            .contains("newer Klaxon"));
        assert!(!dir.path().join(STAGING).exists());

        backup.manifest.schema_version = crate::db::migrations::LATEST_SCHEMA_VERSION;
        let newer = dir.path().join("newer.db");
        fs::write(&newer, &backup.db).unwrap();
        record_next_schema(&newer);
        backup.db = fs::read(newer).unwrap();
        assert!(stage(dir.path(), &backup)
            .unwrap_err()
            .to_string()
            .contains("newer Klaxon"));
        assert!(!dir.path().join(STAGING).exists());
        assert!(!staged_pending(dir.path()));
        assert!(!dir.path().join(DB).exists());
    }

    fn record_next_schema(database: &Path) {
        let db = Connection::open(database).unwrap();
        db.pragma_update(None, "journal_mode", "DELETE").unwrap();
        db.execute(
            "INSERT INTO schema_version SELECT MAX(version) + 1 FROM schema_version",
            [],
        )
        .unwrap();
    }

    #[test]
    fn restoring_schema_16_migrates_only_the_copy() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("older.db");
        let db = Connection::open(&source).unwrap();
        crate::db::migrations::run_through_version(&db, 16).unwrap();
        db.execute("INSERT INTO thoughts(id,body,tags,created_at,updated_at) VALUES ('prior','Before upgrade','[]',0,0)", []).unwrap();
        drop(db);
        let mut backup = payload();
        backup.manifest.schema_version = 16;
        backup.db = fs::read(&source).unwrap();
        let app = dir.path().join("app");
        stage(&app, &backup).unwrap();
        assert!(apply_staged_if_any(&app).unwrap());
        let restored = open_supported_database(&app.join(DB)).unwrap();
        let (version, body): (i64, String) = restored.query_row(
            "SELECT (SELECT MAX(version) FROM schema_version), body FROM thoughts WHERE id='prior'",
            [], |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!(version, crate::db::migrations::LATEST_SCHEMA_VERSION);
        assert_eq!(body, "Before upgrade");
        assert_eq!(fs::read(app.join(IDENTITY)).unwrap(), backup.iroh_secret);
        assert!(fs::read(source).unwrap() == backup.db);
    }

    #[test]
    fn older_binary_refuses_newer_ready_and_prepared_databases() {
        for prepared in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let app = dir.path();
            let incoming = payload();
            fs::write(app.join(DB), &incoming.db).unwrap();
            fs::write(app.join(IDENTITY), [1; 32]).unwrap();
            fs::create_dir(app.join(UNDO)).unwrap();
            fs::write(app.join(UNDO).join(IDENTITY), [2; 32]).unwrap();
            stage(app, &incoming).unwrap();
            let staging = app.join(STAGING);
            if prepared {
                prepare_install(app, &staging).unwrap();
                record_next_schema(&staging.join("work").join(PREPARED));
            } else {
                record_next_schema(&staging.join(DB));
            }
            assert!(apply_staged_if_any(app)
                .unwrap_err()
                .to_string()
                .contains("newer Klaxon"));
            assert!(staged_pending(app));
            assert!(staging
                .join(if prepared { INSTALLING } else { READY })
                .exists());
            assert_eq!(fs::read(app.join(DB)).unwrap(), incoming.db);
            assert_eq!(fs::read(app.join(IDENTITY)).unwrap(), [1; 32]);
            assert_eq!(fs::read(app.join(UNDO).join(IDENTITY)).unwrap(), [2; 32]);
        }
    }

    #[test]
    fn legacy_retry_after_database_install_stops_and_keeps_recovery_evidence() {
        let dir = tmp();
        let staged = dir.join(STAGING);
        let undo = dir.join(UNDO);
        fs::create_dir(&staged).unwrap();
        fs::create_dir(&undo).unwrap();
        let db = payload().db;
        fs::write(dir.join(DB), &db).unwrap();
        fs::write(dir.join(IDENTITY), [1; 32]).unwrap();
        fs::write(undo.join(DB), b"displaced database").unwrap();
        fs::write(staged.join(IDENTITY), [2; 32]).unwrap();
        fs::write(staged.join(READY), b"1").unwrap();

        assert!(apply_staged_if_any(&dir).is_err());
        assert!(staged_pending(&dir));
        assert!(!staged.join(DB).exists());
        assert!(fs::read(dir.join(DB)).unwrap() == db);
        assert_eq!(fs::read(undo.join(DB)).unwrap(), b"displaced database");
        assert_eq!(fs::read(dir.join(IDENTITY)).unwrap(), [1; 32]);
        assert_eq!(fs::read(staged.join(IDENTITY)).unwrap(), [2; 32]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn complete_legacy_ready_applies_and_unpublished_debris_can_be_restaged() {
        let dir = tmp();
        let staged = dir.join(STAGING);
        fs::create_dir(&staged).unwrap();
        fs::write(staged.join("klaxon.db-wal"), b"stale WAL").unwrap();
        fs::write(staged.join(DB), b"partial payload").unwrap();
        assert!(!apply_staged_if_any(&dir).unwrap());

        let mut backup = payload();
        backup.iroh_secret.pop();
        assert!(stage(&dir, &backup).is_err());
        assert!(!apply_staged_if_any(&dir).unwrap());
        backup.iroh_secret.push(2);
        stage(&dir, &backup).unwrap();
        fs::write(staged.join(READY), b"1").unwrap();
        assert!(apply_staged_if_any(&dir).unwrap());
        assert_eq!(fs::read(dir.join(IDENTITY)).unwrap(), backup.iroh_secret);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn incomplete_legacy_pair_stops_before_displacing_live_or_undo() {
        let dir = tmp();
        let staged = dir.join(STAGING);
        let undo = dir.join(UNDO);
        let backup = payload();
        fs::create_dir(&staged).unwrap();
        fs::create_dir(&undo).unwrap();
        fs::write(staged.join(READY), b"1").unwrap();
        fs::write(staged.join(DB), &backup.db).unwrap();
        fs::write(dir.join(DB), b"live db").unwrap();
        fs::write(undo.join(DB), b"previous undo").unwrap();
        for id in [None, Some(vec![]), Some(vec![2; 31])] {
            if let Some(id) = id {
                fs::write(staged.join(IDENTITY), id).unwrap();
            }
            assert!(apply_staged_if_any(&dir).is_err());
            assert_eq!(fs::read(dir.join(DB)).unwrap(), b"live db");
            assert!(fs::read(staged.join(DB)).unwrap() == backup.db);
        }
        fs::write(staged.join(IDENTITY), &backup.iroh_secret).unwrap();
        fs::write(staged.join(DB), []).unwrap();
        assert!(apply_staged_if_any(&dir).is_err());
        assert_eq!(fs::metadata(staged.join(DB)).unwrap().len(), 0);
        // Legacy could also have moved just the original standalone main
        // file into undo before installing the replacement.
        fs::write(staged.join(DB), &backup.db).unwrap();
        fs::remove_file(dir.join(DB)).unwrap();
        assert!(apply_staged_if_any(&dir).is_err());
        assert!(!dir.join(DB).exists());
        assert_eq!(fs::read(undo.join(DB)).unwrap(), b"previous undo");
        assert!(staged_pending(&dir));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn restart_between_undo_directory_renames_finishes_install() {
        let dir = tmp();
        let staged = dir.join(STAGING);
        let undo = dir.join(UNDO);
        let backup = payload();
        fs::write(dir.join(DB), b"live database").unwrap();
        fs::write(dir.join(IDENTITY), [1; 32]).unwrap();
        fs::create_dir(&undo).unwrap();
        fs::write(undo.join(DB), b"stale undo").unwrap();
        stage(&dir, &backup).unwrap();
        prepare_install(&dir, &staged).unwrap();
        fs::rename(&undo, staged.join("previous-undo")).unwrap();
        assert!(apply_staged_if_any(&dir).unwrap());
        assert_eq!(fs::read(undo.join(DB)).unwrap(), b"live database");
        assert_eq!(fs::read(undo.join(IDENTITY)).unwrap(), [1; 32]);
        assert_eq!(fs::read(dir.join(IDENTITY)).unwrap(), backup.iroh_secret);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn second_stage_preserves_the_entire_pending_pair() {
        let dir = tmp();
        let first = payload();
        stage(&dir, &first).unwrap();
        let mut second = first.clone();
        second.iroh_secret = vec![3; 32];
        second.db = payload().db;
        let result = stage(&dir, &second);
        let staged = dir.join(STAGING);
        let db = fs::read(staged.join(DB)).unwrap();
        let identity = fs::read(staged.join(IDENTITY)).unwrap();
        fs::remove_dir_all(dir).unwrap();
        assert!(result.is_err() && db == first.db && identity == first.iroh_secret);
    }

    #[test]
    #[cfg(windows)]
    fn failed_second_stage_cannot_publish_a_mixed_pair() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tmp();
        let first = payload();
        stage(&dir, &first).unwrap();
        let staged = dir.join(STAGING);
        let identity = fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(staged.join(IDENTITY))
            .unwrap();
        let mut second = payload();
        second.iroh_secret = vec![3; 32];
        assert_ne!(first.db, second.db);
        assert!(stage(&dir, &second).is_err());
        drop(identity);
        let mixed = staged_pending(&dir)
            && fs::read(staged.join(DB)).unwrap() == second.db
            && fs::read(staged.join(IDENTITY)).unwrap() == first.iroh_secret;
        fs::remove_dir_all(dir).unwrap();
        assert!(
            !mixed,
            "READY published the second database with the first identity"
        );
    }

    #[test]
    #[cfg(windows)]
    fn locked_live_identity_retries_without_replacing_the_original_undo() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tmp();
        let first = payload();
        let incoming = payload();
        fs::write(dir.join(DB), &first.db).unwrap();
        fs::write(dir.join(IDENTITY), [1; 32]).unwrap();
        stage(&dir, &incoming).unwrap();
        let locked = fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(dir.join(IDENTITY))
            .unwrap();
        for _ in 0..2 {
            assert!(apply_staged_if_any(&dir).is_err());
            assert!(staged_pending(&dir));
            assert!(fs::read(dir.join(DB)).unwrap() != first.db);
            assert!(fs::read(dir.join(UNDO).join(DB)).unwrap() == first.db);
            assert_eq!(fs::read(dir.join(UNDO).join(IDENTITY)).unwrap(), [1; 32]);
            assert!(fs::read(dir.join(STAGING).join(DB)).unwrap() == incoming.db);
            assert_eq!(
                fs::read(dir.join(STAGING).join(IDENTITY)).unwrap(),
                incoming.iroh_secret
            );
            assert!(stage(&dir, &first).is_err());
        }
        drop(locked);
        assert!(apply_staged_if_any(&dir).unwrap());
        assert_eq!(fs::read(dir.join(IDENTITY)).unwrap(), incoming.iroh_secret);
        assert!(fs::read(dir.join(UNDO).join(DB)).unwrap() == first.db);
        assert_eq!(fs::read(dir.join(UNDO).join(IDENTITY)).unwrap(), [1; 32]);
        assert!(!apply_staged_if_any(&dir).unwrap());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn restoring_a_database_starts_a_new_delivery_history() {
        let source = tmp();
        let db_path = source.join("klaxon.db");
        let conn = crate::db::open(&db_path).unwrap();
        let before = crate::db::sync_log::snapshot(&conn, None).unwrap().cursor;
        conn.execute("INSERT INTO peers(id,name,shared_secret,created_at) VALUES ('p','phone','preserved',1)", []).unwrap();
        drop(conn);
        let mut backup = payload();
        backup.db = std::fs::read(&db_path).unwrap();
        let dest = tmp();
        stage(&dest, &backup).unwrap();
        apply_staged_if_any(&dest).unwrap();
        let restored = crate::db::open(&dest.join("klaxon.db")).unwrap();
        let after = crate::db::sync_log::snapshot(&restored, None)
            .unwrap()
            .cursor;
        assert_ne!(
            before.epoch, after.epoch,
            "restored revision numbers must not reuse the prior delivery history"
        );
        let secret: String = restored
            .query_row("SELECT shared_secret FROM peers WHERE id='p'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(secret, "preserved");
        drop(restored);
        std::fs::remove_dir_all(source).unwrap();
        std::fs::remove_dir_all(dest).unwrap();
    }

    #[test]
    fn swap_replaces_live_files_and_keeps_undo() {
        let dir = tmp();
        std::fs::write(dir.join("klaxon.db"), b"OLD-DB").unwrap();
        std::fs::write(dir.join("klaxon-iroh-secret.bin"), b"OLD-SECRET").unwrap();

        stage(&dir, &payload()).unwrap();
        assert!(staged_pending(&dir));
        assert!(apply_staged_if_any(&dir).unwrap(), "swap should run");

        let restored = crate::db::open(&dir.join("klaxon.db")).unwrap();
        assert!(
            crate::db::sync_log::snapshot(&restored, None)
                .unwrap()
                .changes
                .lanes
                .len()
                > 0
        );
        drop(restored);
        assert_eq!(
            std::fs::read(dir.join("restore-undo").join("klaxon.db")).unwrap(),
            b"OLD-DB",
            "previous db must survive in undo"
        );
        assert!(!staged_pending(&dir), "marker cleared");
        assert!(
            !apply_staged_if_any(&dir).unwrap(),
            "second boot is a no-op"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn failed_wal_snapshot_preserves_live_files_pending_restore_and_previous_undo() {
        let dir = tmp();
        let undo = dir.join(UNDO);
        std::fs::create_dir(&undo).unwrap();
        std::fs::write(undo.join("klaxon.db"), b"older undo").unwrap();
        std::fs::write(undo.join("klaxon-iroh-secret.bin"), b"older secret").unwrap();
        // An unreadable SQLite source must not fall back to a main-file copy.
        std::fs::write(dir.join("klaxon.db"), b"damaged database").unwrap();
        std::fs::write(dir.join("klaxon.db-wal"), b"displaced WAL").unwrap();
        std::fs::write(dir.join("klaxon-iroh-secret.bin"), b"live secret").unwrap();
        stage(&dir, &payload()).unwrap();

        assert!(apply_staged_if_any(&dir).is_err());
        assert!(staged_pending(&dir));
        assert_eq!(
            std::fs::read(dir.join("klaxon.db")).unwrap(),
            b"damaged database"
        );
        assert_eq!(
            std::fs::read(dir.join("klaxon.db-wal")).unwrap(),
            b"displaced WAL"
        );
        assert_eq!(
            std::fs::read(dir.join("klaxon-iroh-secret.bin")).unwrap(),
            b"live secret"
        );
        assert_eq!(
            std::fs::read(undo.join("klaxon.db")).unwrap(),
            b"older undo"
        );
        assert_eq!(
            std::fs::read(undo.join("klaxon-iroh-secret.bin")).unwrap(),
            b"older secret"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn missing_marker_means_no_swap() {
        let dir = tmp();
        std::fs::write(dir.join("klaxon.db"), b"OLD-DB").unwrap();
        assert!(!apply_staged_if_any(&dir).unwrap());
        assert_eq!(std::fs::read(dir.join("klaxon.db")).unwrap(), b"OLD-DB");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn fresh_install_swap_works_without_existing_files() {
        // Restoring onto a brand-new device: nothing to move to undo.
        let dir = tmp();
        stage(&dir, &payload()).unwrap();
        assert!(apply_staged_if_any(&dir).unwrap());
        let restored = crate::db::open(&dir.join("klaxon.db")).unwrap();
        assert!(
            crate::db::sync_log::snapshot(&restored, None)
                .unwrap()
                .changes
                .lanes
                .len()
                > 0
        );
        drop(restored);
        std::fs::remove_dir_all(&dir).ok();
    }
}
