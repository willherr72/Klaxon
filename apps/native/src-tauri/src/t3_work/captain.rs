//! Nightly 7157 omits the Captain role and structured results from 'thread show'.
//! Read only the local projection fields needed to verify them. Assignments use
//! the CLI and answers target the exact T3 request. An incompatible snapshot never grants a new assignment.
use super::{Target, UNAVAILABLE};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{io::Write, path::Path};

const SCHEMA: &str = include_str!("captain-result.json");

pub(super) fn schema_file(home: &Path) -> Result<tempfile::NamedTempFile, &'static str> {
    // Use a generated relative filename, including when the launcher is a .cmd.
    let mut file = tempfile::Builder::new()
        .prefix("klaxon-")
        .suffix(".json")
        .tempfile_in(home)
        .map_err(|_| UNAVAILABLE)?;
    file.write_all(SCHEMA.as_bytes()).map_err(|_| UNAVAILABLE)?;
    Ok(file)
}

fn open(home: &Path) -> rusqlite::Result<Connection> {
    let db = Connection::open_with_flags(
        home.join("userdata/statev2.sqlite"),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.busy_timeout(std::time::Duration::from_millis(250))?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")?;
    Ok(db)
}

// Discovery is explicit. Only active Captain titles and links reach the owner window.
pub(super) fn list(home: &Path, local: &str) -> Result<Vec<super::CaptainLink>, &'static str> {
    if !super::project_id_safe(local) {
        return Err(UNAVAILABLE);
    }
    let db = open(home).map_err(|_| UNAVAILABLE)?;
    let mut query = db.prepare(
        "SELECT thread_id, title FROM orchestration_v2_projection_threads
         WHERE deleted_at IS NULL AND archived_at IS NULL AND json_type(payload_json,'$.captain')='object'
         ORDER BY updated_at DESC LIMIT 50"
    ).map_err(|_| UNAVAILABLE)?;
    let mut rows = query.query([]).map_err(|_| UNAVAILABLE)?;
    let mut items = Vec::new();
    while let Some(row) = rows.next().map_err(|_| UNAVAILABLE)? {
        let id: String = row.get(0).map_err(|_| UNAVAILABLE)?;
        let title: String = row.get(1).map_err(|_| UNAVAILABLE)?;
        let encoded = id
            .replace('%', "%25")
            .replace(':', "%3A")
            .replace('.', "%2E");
        let url = format!("{}{local}/{encoded}", super::PREFIX);
        if super::thread_id(&url, local).as_deref() == Ok(id.as_str()) {
            items.push(super::CaptainLink {
                title: title.chars().take(160).collect(),
                url,
            });
        }
    }
    Ok(items)
}

fn promotion(db: &Connection, id: &str, project: &str) -> rusqlite::Result<Option<String>> {
    db.query_row(
        "SELECT CASE WHEN json_type(payload_json,'$.captain') = 'object'
            THEN coalesce(json_extract(payload_json,'$.captain.promotedAt'), '') END
         FROM orchestration_v2_projection_threads
         WHERE thread_id=?1 AND project_id=?2 AND deleted_at IS NULL AND archived_at IS NULL",
        [id, project],
        |row| row.get(0),
    )
}

pub(super) fn role(home: &Path, id: &str, project: &str) -> Result<Option<String>, &'static str> {
    let value = open(home)
        .and_then(|db| promotion(&db, id, project))
        .map_err(|_| "role")?;
    if let Some(at) = &value {
        if at.is_empty() {
            return Err("role");
        }
        let settings = std::fs::read(home.join("userdata/settings.json")).map_err(|_| "role")?;
        let config: Value = serde_json::from_slice(&settings).map_err(|_| "role")?;
        if config["captainsEnabled"] != true {
            return Err("disabled");
        }
    }
    Ok(value)
}

// Separate the receipt from ordinary run digests. Older clients must hold
// the assignment even when the Captain's first turn ends immediately.
pub(super) fn key(binding: &str, run: &str) -> String {
    format!(
        "{:x}",
        Sha256::digest(format!("klaxon-captain-v1/{binding}/{run}"))
    )
}

pub(super) fn progress(
    home: &Path,
    id: &str,
    thread: &Value,
    expected: &str,
    state: &'static str,
    question: Option<&mut Option<super::reply::Question>>,
) -> Result<&'static str, &'static str> {
    let mut db = open(home).map_err(|_| UNAVAILABLE)?;
    let tx = db.transaction().map_err(|_| UNAVAILABLE)?;
    let project = thread["projectId"].as_str().ok_or(UNAVAILABLE)?;
    let at = promotion(&tx, id, project)
        .map_err(|_| UNAVAILABLE)?
        .ok_or(UNAVAILABLE)?;
    let binding = Target::from_thread(thread, Some(&at))?.binding;

    // A completion wake or a user answer is a new turn. T3 attaches the
    // submitted output to the original run, even across app restarts.
    let latest: String = tx.query_row(
        "SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id=?1 ORDER BY ordinal DESC LIMIT 1",
        [id], |row| row.get(0)).map_err(|_| UNAVAILABLE)?;
    if thread["latestRunId"] != latest {
        return Err(UNAVAILABLE);
    }
    let (run, ordinal, schema, output): (String, i64, Option<String>, Option<String>) = tx.query_row(
        "SELECT run_id, ordinal, json_extract(payload_json,'$.outputSchema'), json_extract(payload_json,'$.output.value')
         FROM orchestration_v2_projection_runs WHERE thread_id=?1 AND
             (json_extract(payload_json,'$.freshContext')=1 OR json_type(payload_json,'$.outputSchema')='object')
         ORDER BY ordinal DESC LIMIT 1", [id],
        |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?))).map_err(|_| UNAVAILABLE)?;
    if key(&binding, &run) != expected
        || schema
            .as_deref()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            != Some(serde_json::from_str(SCHEMA).map_err(|_| UNAVAILABLE)?)
    {
        return Err(UNAVAILABLE);
    }
    // The CLI can say "waiting" with zero requests on the Captain while
    // its reviewer has an approval card. Check the current children first.
    let pending: bool = tx.query_row(
        "SELECT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs r
            JOIN orchestration_v2_projection_subagents s ON s.run_id=r.run_id AND s.thread_id=r.thread_id
            JOIN orchestration_v2_projection_runtime_requests q ON q.thread_id=s.child_thread_id
            WHERE r.thread_id=?1 AND r.ordinal >= ?2 AND s.origin='app_owned' AND q.status='pending'
        )", rusqlite::params![id,ordinal], |row| row.get(0)).map_err(|_| UNAVAILABLE)?;
    if pending {
        return Ok("needs_input");
    }
    if let Some(slot) = question {
        if state == "needs_input"
            && output.is_none()
            && thread["pendingRequestCount"] == 1
            && thread["archived"] == false
            && thread["readOnly"] != true
            && thread["parentThreadId"].is_null()
            && thread["settled"] != true
            && thread["snoozed"] != true
            && role(home, id, project)?.as_ref() == Some(&at)
        {
            *slot = super::reply::pending(&tx, id, ordinal, expected);
        }
    }
    if state != "completed" {
        return Ok(state);
    }
    let Some(output) = output else {
        return Ok("needs_input");
    };
    let result: Value = serde_json::from_str(&output).map_err(|_| UNAVAILABLE)?;
    match result["outcome"].as_str() {
        Some("blocked") => return Ok("needs_input"),
        Some("failed") => return Ok("failed"),
        Some("reviewed") => (),
        _ => return Err(UNAVAILABLE),
    }
    let worker = result["workerThreadId"].as_str().ok_or(UNAVAILABLE)?;
    let reviewer = result["reviewerThreadId"].as_str().ok_or(UNAVAILABLE)?;
    if worker == reviewer || worker.is_empty() || reviewer.is_empty() {
        return Ok("needs_input");
    }
    // A verbal claim of review cannot release the queue. Require distinct,
    // successful local delegations from this assignment, reviewed in order.
    let mut statement = tx
        .prepare(
            "SELECT s.child_thread_id, s.status, s.started_at, s.completed_at, t.project_id
         FROM orchestration_v2_projection_subagents s
         JOIN orchestration_v2_projection_runs r ON r.run_id=s.run_id AND r.thread_id=s.thread_id
         LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id=s.child_thread_id
         WHERE s.thread_id=?1 AND s.origin='app_owned' AND r.ordinal >= ?2
         ORDER BY s.started_at, s.subagent_id",
        )
        .map_err(|_| UNAVAILABLE)?;
    let mut rows = statement
        .query(rusqlite::params![id, ordinal])
        .map_err(|_| UNAVAILABLE)?;
    let mut worked = None;
    let mut reviewed = false;
    while let Some(row) = rows.next().map_err(|_| UNAVAILABLE)? {
        let status: String = row.get(1).map_err(|_| UNAVAILABLE)?;
        match status.as_str() {
            "completed" => (),
            "pending" | "running" | "waiting" => return Ok("running"),
            _ => return Ok("needs_input"),
        }
        if row
            .get::<_, Option<String>>(4)
            .map_err(|_| UNAVAILABLE)?
            .as_deref()
            != Some(project)
        {
            return Ok("needs_input");
        }
        let child: String = row.get(0).map_err(|_| UNAVAILABLE)?;
        if child == worker {
            worked = Some(row.get::<_, String>(3).map_err(|_| UNAVAILABLE)?);
            reviewed = false;
        } else if child == reviewer {
            let started: String = row.get(2).map_err(|_| UNAVAILABLE)?;
            reviewed = worked.as_ref().is_some_and(|finished| *finished <= started);
        }
    }
    Ok(if reviewed { "completed" } else { "needs_input" })
}

#[cfg(test)]
pub(super) fn fixture(home: &Path) -> Connection {
    std::fs::create_dir_all(home.join("userdata")).unwrap();
    std::fs::write(
        home.join("userdata/settings.json"),
        r#"{"captainsEnabled":true}"#,
    )
    .unwrap();
    let db = Connection::open(home.join("userdata/statev2.sqlite")).unwrap();
    db.execute_batch("
        CREATE TABLE orchestration_v2_projection_threads(thread_id, project_id, deleted_at, archived_at, payload_json, title, updated_at);
        INSERT INTO orchestration_v2_projection_threads VALUES
            ('mcp:launch:abc','project-1',NULL,NULL,'{}','Captain','2027'),
            ('worker','project-1',NULL,NULL,'{}','Captain','2027'),('reviewer','project-1',NULL,NULL,'{}','Other','2027');
        CREATE TABLE orchestration_v2_projection_runs(thread_id, run_id, ordinal, payload_json);
        CREATE TABLE orchestration_v2_projection_subagents(thread_id, run_id, origin, child_thread_id,
            status, started_at, completed_at, subagent_id);
        CREATE TABLE orchestration_v2_projection_runtime_requests(thread_id,status,runtime_request_id,node_id,kind,payload_json);
        CREATE TABLE orchestration_v2_projection_turn_items(thread_id,run_id,node_id,type,status,payload_json);
    ").unwrap();
    db
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn requires_both_delegations_and_a_result_on_the_original_turn() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let db = fixture(home);
        let id = "mcp:launch:abc";
        let thread =
            json!({"projectId":"project-1","link":"url","latestRunId":"wake","runtimeMode":"auto"});
        assert_eq!(role(home, id, "project-1").unwrap(), None);
        db.execute_batch(r#"
            UPDATE orchestration_v2_projection_threads SET payload_json='{"captain":{"promotedAt":"start"}}' WHERE thread_id='mcp:launch:abc';
            INSERT INTO orchestration_v2_projection_runs VALUES ('mcp:launch:abc','wake',2,'{}');
        "#).unwrap();
        let promotion = role(home, id, "project-1").unwrap();
        let target = Target::from_thread(&thread, promotion.as_deref()).unwrap();
        assert!(target.captain);
        let links = list(home, "local").unwrap();
        assert_eq!(links.len(), 1);
        assert_eq!(
            links[0].url,
            "https://app.t3.codes/threads/local/mcp%3Alaunch%3Aabc"
        );
        assert_ne!(
            target.binding,
            Target::from_thread(&thread, None).unwrap().binding
        );
        let expected = key(&target.binding, "original");
        let check = |state| progress(home, id, &thread, &expected, state, None);
        let payload = json!({"freshContext":true,"outputSchema":serde_json::from_str::<Value>(SCHEMA).unwrap()});
        db.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES (?1,'original',1,?2)",
            [id, &payload.to_string()],
        )
        .unwrap();
        assert_eq!(check("running"), Ok("running"));
        assert_eq!(check("completed"), Ok("needs_input"));
        let result = |outcome: &str| {
            let mut run = payload.clone();
            run["output"] = json!({"value":{"workerThreadId":"worker","reviewerThreadId":"reviewer","outcome":outcome}});
            db.execute(
                "UPDATE orchestration_v2_projection_runs SET payload_json=?1 WHERE ordinal=1",
                [run.to_string()],
            )
            .unwrap();
        };
        result("reviewed");
        assert_eq!(check("completed"), Ok("needs_input"));
        db.execute_batch(
            "INSERT INTO orchestration_v2_projection_subagents VALUES
            ('mcp:launch:abc','original','app_owned','worker','completed','01','03',1),
            ('mcp:launch:abc','wake','app_owned','reviewer','running','02',NULL,2);",
        )
        .unwrap();
        assert_eq!(check("completed"), Ok("running"));
        db.execute_batch("UPDATE orchestration_v2_projection_subagents SET status='completed',completed_at='05' WHERE subagent_id=2;").unwrap();
        assert_eq!(
            check("completed"),
            Ok("needs_input"),
            "review started before the work ended"
        );
        db.execute_batch(
            "UPDATE orchestration_v2_projection_subagents SET started_at='04' WHERE subagent_id=2;",
        )
        .unwrap();
        assert_eq!(check("completed"), Ok("completed"));
        assert_eq!(check("waiting"), Ok("waiting"));
        assert!(progress(
            home,
            id,
            &thread,
            &key(&target.binding, "another"),
            "completed",
            None
        )
        .is_err());
        db.execute_batch("INSERT INTO orchestration_v2_projection_runtime_requests(thread_id,status) VALUES ('reviewer','pending')").unwrap();
        assert_eq!(check("completed"), Ok("needs_input"));
        assert_eq!(check("waiting"), Ok("needs_input"));
        assert_eq!(check("running"), Ok("needs_input"));
        db.execute_batch("DELETE FROM orchestration_v2_projection_runtime_requests;")
            .unwrap();
        result("failed");
        assert_eq!(check("completed"), Ok("failed"));
        result("blocked");
        assert_eq!(check("completed"), Ok("needs_input"));
        result("reviewed");
        db.execute_batch("UPDATE orchestration_v2_projection_threads SET project_id='elsewhere' WHERE thread_id='reviewer'").unwrap();
        assert_eq!(check("completed"), Ok("needs_input"));
        db.execute(
            "UPDATE orchestration_v2_projection_runs SET payload_json=?1 WHERE ordinal=2",
            [payload.to_string()],
        )
        .unwrap();
        assert!(check("completed").is_err());
        db.execute_batch("UPDATE orchestration_v2_projection_threads SET payload_json='{}'")
            .unwrap();
        assert!(check("completed").is_err());
    }
}
