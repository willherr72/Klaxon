use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::models::now_ms;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Tombstone {
    pub id: String,
    pub deleted_at: i64,
}

/// Delete the row and publish its last-write-wins marker as one change.
/// A savepoint also keeps the operation atomic inside a caller's transaction.
pub(super) fn delete_local(
    conn: &Connection,
    id: &str,
    kind: &str,
    delete_returning_updated_at: &str,
) -> AppResult<()> {
    conn.execute_batch("SAVEPOINT klaxon_local_delete")?;
    let result = (|| -> AppResult<()> {
        let updated_at = conn
            .query_row(delete_returning_updated_at, [id], |row| {
                row.get::<_, i64>(0)
            })
            .optional()?
            .ok_or_else(|| AppError::NotFound(format!("{kind} {id}")))?;
        create(conn, id, now_ms().max(updated_at))?;
        conn.execute_batch("RELEASE klaxon_local_delete")?;
        Ok(())
    })();
    if result.is_err() && !conn.is_autocommit() {
        conn.execute_batch("ROLLBACK TO klaxon_local_delete; RELEASE klaxon_local_delete")?;
    }
    result
}

pub fn create(conn: &Connection, id: &str, deleted_at: i64) -> AppResult<()> {
    conn.execute(
        "INSERT INTO tombstones (id, deleted_at) VALUES (?1, ?2)
         ON CONFLICT(id) DO UPDATE SET deleted_at = MAX(tombstones.deleted_at, excluded.deleted_at)
         WHERE excluded.deleted_at > tombstones.deleted_at",
        params![id, deleted_at],
    )?;
    Ok(())
}

/// Tombstones to push to a peer, by the per-peer high-water mark.
///
/// Selection is by watermark alone (issues #1/#2): a delete
/// learned from one peer never forwarded to a second — at three devices,
/// a row deleted on the phone stayed alive on the desktop forever. The
/// cost is one idempotent echo back to the sender, same as reminders
/// and thoughts.
pub fn deleted_since(conn: &Connection, since_ms: i64) -> AppResult<Vec<Tombstone>> {
    let mut stmt = conn.prepare(
        "SELECT id, deleted_at FROM tombstones
         WHERE deleted_at > ?1
         ORDER BY deleted_at ASC",
    )?;
    let rows = stmt.query_map(params![since_ms], |r| {
        Ok(Tombstone {
            id: r.get(0)?,
            deleted_at: r.get(1)?,
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

/// Idempotently retain the newest deletion and remove only rows it wins over.
pub fn apply_remote(conn: &Connection, id: &str, deleted_at: i64) -> AppResult<bool> {
    let written = conn.execute(
        "INSERT INTO tombstones (id, deleted_at) VALUES (?1, ?2)
         ON CONFLICT(id) DO UPDATE SET deleted_at=excluded.deleted_at
         WHERE excluded.deleted_at > tombstones.deleted_at",
        params![id, deleted_at],
    )?;
    let effective: i64 =
        conn.query_row("SELECT deleted_at FROM tombstones WHERE id=?1", [id], |r| {
            r.get(0)
        })?;
    let mut removed = 0;
    for table in ["reminders", "thoughts", "task_lanes"] {
        removed += conn.execute(
            &format!("DELETE FROM {table} WHERE id=?1 AND updated_at<=?2"),
            params![id, effective],
        )?;
    }
    // Step IDs are never reused: deletion beats a concurrent child edit.
    removed += conn.execute("DELETE FROM task_steps WHERE id=?1", [id])?;
    Ok(written + removed > 0)
}

#[cfg(test)]
mod tests {
    use super::{apply_remote, deleted_since};

    fn test_conn() -> rusqlite::Connection {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::migrations::run(&conn).unwrap();
        conn
    }

    #[test]
    fn rejected_local_tombstone_preserves_rows_and_steps_for_retry() {
        use crate::db::{reminders, task_steps, thoughts};
        let conn = test_conn();
        let task = reminders::create(
            &conn,
            serde_json::from_value(serde_json::json!({
                "title": "Keep until confirmed", "silent": true, "due_at": 0, "priority": "normal"
            }))
            .unwrap(),
        )
        .unwrap();
        let step = task_steps::add(&conn, &task.id, "Reviewed work").unwrap();
        let thought = thoughts::create(
            &conn,
            crate::models::ThoughtCreate {
                body: "Retain".into(),
                tags: vec![],
            },
        )
        .unwrap();
        conn.execute_batch("CREATE TEMP TRIGGER reject_marker BEFORE INSERT ON tombstones BEGIN SELECT RAISE(ABORT,'fixture'); END;").unwrap();
        assert!(reminders::delete(&conn, &task.id).is_err());
        assert!(thoughts::delete(&conn, &thought.id).is_err());
        assert!(reminders::get_by_id(&conn, &task.id).is_ok());
        assert_eq!(task_steps::get(&conn, &step.id).unwrap().task_id, task.id);
        assert!(thoughts::get_by_id(&conn, &thought.id).is_ok());
        assert!(conn.is_autocommit());
        conn.execute_batch("DROP TRIGGER reject_marker").unwrap();
        let reviewed_at = crate::models::now_ms() + 3_600_000;
        conn.execute(
            "UPDATE thoughts SET updated_at=?1 WHERE id=?2",
            rusqlite::params![reviewed_at, thought.id],
        )
        .unwrap();
        conn.execute_batch("BEGIN").unwrap();
        thoughts::delete(&conn, &thought.id).unwrap();
        assert_eq!(deleted_since(&conn, 0).unwrap()[0].deleted_at, reviewed_at);
        assert!(matches!(
            thoughts::delete(&conn, &thought.id),
            Err(crate::error::AppError::NotFound(_))
        ));
        assert!(!conn.is_autocommit());
        conn.execute_batch("ROLLBACK").unwrap();
        assert!(deleted_since(&conn, 0).unwrap().is_empty());
        assert_eq!(
            thoughts::get_by_id(&conn, &thought.id).unwrap().updated_at,
            reviewed_at
        );
        reminders::delete(&conn, &task.id).unwrap();
        thoughts::delete(&conn, &thought.id).unwrap();
        assert_eq!(deleted_since(&conn, 0).unwrap().len(), 2);
        assert!(task_steps::list(&conn, &task.id).unwrap().is_empty());
    }

    /// Issue #1 regression: a tombstone received from peer A lands clean
    /// but must still be pushed onward to peer B — otherwise a
    /// row deleted on the phone stays alive on a third device forever.
    #[test]
    fn received_tombstones_still_forward_to_other_peers() {
        let conn = test_conn();
        apply_remote(&conn, "gone-1", 100).unwrap();

        let pending = deleted_since(&conn, 50).unwrap();
        assert_eq!(pending.len(), 1, "clean tombstones must still forward");

        assert!(
            deleted_since(&conn, 100).unwrap().is_empty(),
            "high-water mark is exclusive"
        );
    }
}
