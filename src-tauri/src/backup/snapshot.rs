//! Automatic local snapshots.
//!
//! On launch, if the newest snapshot is older than 24 h, copy the live
//! database via SQLite's online-backup API — safe under WAL, where a
//! plain file copy is not — and keep the newest 7. Snapshots are plain
//! SQLite files on purpose: restorable with nothing but a file manager.

use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::backup::Backup;
use rusqlite::Connection;

use crate::error::{AppError, AppResult};

pub const SNAPSHOT_INTERVAL_MS: i64 = 24 * 60 * 60 * 1000;
pub const SNAPSHOT_KEEP: usize = 7;

/// Millis timestamp of the newest snapshot, parsed from the filename
/// (`klaxon-<ms>.db`). Filename-carried so it survives copy tools that
/// rewrite file mtimes.
pub fn latest_snapshot_ms(backups_dir: &Path) -> Option<i64> {
    fs::read_dir(backups_dir)
        .ok()?
        .flatten()
        .filter_map(snapshot_ms)
        .max()
}

fn snapshot_ms(entry: fs::DirEntry) -> Option<i64> {
    let name = entry.file_name();
    let stamp = name
        .to_str()?
        .strip_prefix("klaxon-")?
        .strip_suffix(".db")?
        .parse()
        .ok()?;
    let metadata = entry.metadata().ok()?;
    // Older versions could leave an empty final file after a failed backup.
    (metadata.is_file() && metadata.len() > 0).then_some(stamp)
}

/// Take a snapshot if the newest one is older than the interval.
/// Uses SQLite's online-backup API: consistent even mid-write under WAL.
pub fn snapshot_if_due(
    conn: &Connection,
    backups_dir: &Path,
    now_ms: i64,
) -> AppResult<Option<PathBuf>> {
    if let Some(last) = latest_snapshot_ms(backups_dir) {
        if now_ms - last <= SNAPSHOT_INTERVAL_MS {
            return Ok(None);
        }
    }
    fs::create_dir_all(backups_dir)
        .map_err(|e| AppError::Invalid(format!("create backups dir: {e}")))?;

    let dest_path = backups_dir.join(format!("klaxon-{now_ms}.db"));
    // Keep the database and any SQLite sidecars private until the copy is closed.
    let work = backups_dir.join(format!(".snapshot-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&work)?;
    let staged = work.join("snapshot.db");
    let published = write_snapshot(conn, &staged)
        .and_then(|()| fs::rename(&staged, &dest_path).map_err(AppError::from));
    if let Err(e) = fs::remove_dir_all(&work) {
        log::warn!("snapshot cleanup: {}: {e}", work.display());
    }
    published?;

    rotate(backups_dir);
    log::info!("snapshot written: {}", dest_path.display());
    Ok(Some(dest_path))
}

fn write_snapshot(conn: &Connection, path: &Path) -> AppResult<()> {
    let mut dest = Connection::open(path)?;
    Backup::new(conn, &mut dest)?.run_to_completion(
        64,
        std::time::Duration::from_millis(5),
        None,
    )?;
    dest.close().map_err(|(_, e)| e)?;
    Ok(())
}

/// Delete all but the newest SNAPSHOT_KEEP snapshots. Best-effort: a
/// failed delete is logged, never fatal.
fn rotate(backups_dir: &Path) {
    let mut stamps: Vec<i64> = std::fs::read_dir(backups_dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(snapshot_ms)
        .collect();
    stamps.sort_unstable_by(|a, b| b.cmp(a)); // newest first
    for stale in stamps.into_iter().skip(SNAPSHOT_KEEP) {
        let p = backups_dir.join(format!("klaxon-{stale}.db"));
        if let Err(e) = std::fs::remove_file(&p) {
            log::warn!("snapshot rotation: {}: {e}", p.display());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_db(dir: &std::path::Path) -> rusqlite::Connection {
        let conn = crate::db::open(&dir.join("klaxon.db")).unwrap();
        conn.execute(
            "INSERT INTO thoughts (id, body, tags, created_at, updated_at)
             VALUES ('t1', 'snapshot me', '[]', 1, 1)",
            [],
        )
        .unwrap();
        conn
    }

    fn tmp() -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!("klx-snap-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn first_snapshot_is_always_due_and_openable() {
        let dir = tmp();
        let conn = test_db(&dir);
        conn.execute_batch(
            "PRAGMA wal_autocheckpoint = 0;
             PRAGMA wal_checkpoint(TRUNCATE);
             UPDATE thoughts SET body = 'committed in WAL' WHERE id = 't1';",
        )
        .unwrap();
        // Copy just the main file to confirm the fixture's latest commit is WAL-only.
        let main_only = dir.join("main-only.db");
        std::fs::copy(dir.join("klaxon.db"), &main_only).unwrap();
        let body = |db: &Connection| {
            db.query_row("SELECT body FROM thoughts WHERE id = 't1'", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap()
        };
        assert_eq!(body(&Connection::open(main_only).unwrap()), "snapshot me");
        let out = snapshot_if_due(&conn, &dir.join("backups"), 1_000_000).unwrap();
        let path = out.expect("no prior snapshot → due");

        assert_eq!(path, dir.join("backups/klaxon-1000000.db"));
        assert_eq!(std::fs::read_dir(dir.join("backups")).unwrap().count(), 1);
        let copy = rusqlite::Connection::open(&path).unwrap();
        assert_eq!(body(&copy), "committed in WAL");
        drop(copy);
        drop(conn);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn failed_backup_leaves_the_next_attempt_due() {
        let dir = tmp();
        let backups = dir.join("backups");
        let conn = test_db(&dir);
        let previous = snapshot_if_due(&conn, &backups, 1).unwrap().unwrap();
        let due = SNAPSHOT_INTERVAL_MS + 2;

        let damaged = dir.join("damaged.db");
        std::fs::write(&damaged, b"synthetic unreadable database").unwrap();
        let bad_source = Connection::open(&damaged).unwrap();
        assert!(snapshot_if_due(&bad_source, &backups, due).is_err());
        let latest_after_failure = latest_snapshot_ms(&backups);
        let files_after_failure = std::fs::read_dir(&backups).unwrap().count();
        let retried = snapshot_if_due(&conn, &backups, due).unwrap();

        assert!(previous.is_file());
        drop(bad_source);
        drop(conn);
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(retried, Some(backups.join(format!("klaxon-{due}.db"))));
        assert_eq!(latest_after_failure, Some(1));
        assert_eq!(files_after_failure, 1);
    }

    #[test]
    fn empty_legacy_snapshot_does_not_hide_a_due_backup() {
        let dir = tmp();
        let backups = dir.join("backups");
        let conn = test_db(&dir);
        snapshot_if_due(&conn, &backups, 1).unwrap().unwrap();
        let due = SNAPSHOT_INTERVAL_MS + 2;
        std::fs::write(backups.join(format!("klaxon-{due}.db")), []).unwrap();

        let latest = latest_snapshot_ms(&backups);
        let retry = snapshot_if_due(&conn, &backups, due + 1).unwrap();
        drop(conn);
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(latest, Some(1));
        assert!(retry.is_some());
    }

    #[test]
    fn failed_publication_cleans_only_its_own_files() {
        let dir = tmp();
        let conn = test_db(&dir);
        let backups = dir.join("backups");
        let blocked = backups.join("klaxon-1000000.db");
        std::fs::create_dir_all(&blocked).unwrap();
        let marker = blocked.join("keep");
        std::fs::write(&marker, b"unrelated data").unwrap();

        let result = snapshot_if_due(&conn, &backups, 1_000_000);
        let count = std::fs::read_dir(&backups).unwrap().count();
        assert_eq!(std::fs::read(&marker).unwrap(), b"unrelated data");
        drop(conn);
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(result.is_err());
        assert_eq!(count, 1);
    }

    #[test]
    fn a_fresh_snapshot_suppresses_the_next_for_24h() {
        let dir = tmp();
        let conn = test_db(&dir);
        let backups = dir.join("backups");
        snapshot_if_due(&conn, &backups, 1_000_000)
            .unwrap()
            .unwrap();

        let hour_later = 1_000_000 + 3_600_000;
        assert!(
            snapshot_if_due(&conn, &backups, hour_later)
                .unwrap()
                .is_none(),
            "not due an hour later"
        );

        let day_later = 1_000_000 + SNAPSHOT_INTERVAL_MS + 1;
        assert!(
            snapshot_if_due(&conn, &backups, day_later)
                .unwrap()
                .is_some(),
            "due after the interval"
        );
        drop(conn);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn rotation_keeps_exactly_the_newest_seven() {
        let dir = tmp();
        let conn = test_db(&dir);
        let backups = dir.join("backups");
        std::fs::create_dir(&backups).unwrap();
        // A failed legacy file must not displace one of the seven usable backups.
        std::fs::write(backups.join("klaxon-9999999999.db"), []).unwrap();
        // 10 snapshots, one "day" apart.
        for i in 0..10i64 {
            snapshot_if_due(&conn, &backups, 1_000_000 + i * (SNAPSHOT_INTERVAL_MS + 1))
                .unwrap()
                .unwrap();
        }
        let count = std::fs::read_dir(&backups).unwrap().count();
        assert_eq!(
            count,
            SNAPSHOT_KEEP + 1,
            "retain seven snapshots and the legacy file"
        );
        for i in 3..10 {
            let stamp = 1_000_000 + i * (SNAPSHOT_INTERVAL_MS + 1);
            assert!(backups.join(format!("klaxon-{stamp}.db")).is_file());
        }
        drop(conn);
        std::fs::remove_dir_all(&dir).ok();
    }
}
