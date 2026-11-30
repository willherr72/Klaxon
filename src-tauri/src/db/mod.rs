pub mod armed_alarms;
pub mod day_notes;
pub mod migrations;
pub mod peers;
pub mod reminders;
pub mod settings;
pub mod sync_log;
pub mod task_lanes;
pub mod task_steps;
pub mod thoughts;
pub mod tombstones;

#[cfg(test)]
mod edit_clock_tests;

use std::path::Path;

use rusqlite::Connection;

use crate::error::AppResult;

// Local writes must outrank the row that SQLite actually updates, even if its
// timestamp came from a faster peer. At i64::MAX, NULL makes the NOT NULL
// column reject the write instead of silently storing an equal clock or a REAL.
macro_rules! local_edit_sql {
    ($before:literal, $wall_clock:literal, $after:literal) => {
        concat!($before, "MAX(", $wall_clock, ", NULLIF(updated_at, 9223372036854775807) + 1)", $after)
    };
}
pub(crate) use local_edit_sql;

pub fn open(path: &Path) -> AppResult<Connection> {
    let conn = Connection::open(path)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "synchronous", "FULL")?;
    // Two processes write this file on Android: the app, and the share
    // activity that receives an Android share while the app may be cold.
    // Without a busy timeout the loser of a race fails immediately with
    // SQLITE_BUSY rather than waiting for the other's transaction.
    conn.busy_timeout(std::time::Duration::from_secs(5))?;

    migrations::run(&conn)?;
    settings::ensure_defaults(&conn)?;

    Ok(conn)
}
