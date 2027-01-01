//! Read opted-in sessions locally. Identifying information for resumed
//! work stays on this desktop. Never forward raw CLI output or errors.
#[cfg(target_os = "linux")]
use crate::linux::trusted;
#[cfg(windows)]
use crate::windows_owner_session::is_trusted_owner_window as trusted;
use serde::{Deserialize, Serialize};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

const UNAVAILABLE: &str = "unavailable";
const PREFIX: &str = "https://app.t3.codes/threads/";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Status {
    state: &'static str,
    updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    run_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CompletedThread {
    url: String,
    run_id: Option<String>,
}

fn thread_id(url: &str, local: &str) -> Result<String, &'static str> {
    let (environment, encoded) = url
        .strip_prefix(PREFIX)
        .and_then(|s| s.split_once('/'))
        .ok_or(UNAVAILABLE)?;
    if local.is_empty() || environment != local {
        return Err("remote");
    }
    let id = percent_encoding::percent_decode_str(encoded)
        .decode_utf8()
        .map_err(|_| UNAVAILABLE)?;
    // In particular, never interpret a copied ID as a CLI option. Windows
    // installations can use a .cmd launcher, so disallow percent expansion.
    if id.is_empty()
        || id.len() > 4096
        || id.starts_with('-')
        || matches!(id.as_ref(), "." | "..")
        || !id.bytes().all(|b| {
            b.is_ascii_alphanumeric() || b"._:-".contains(&b) || (!cfg!(windows) && b == b'%')
        })
    {
        return Err(UNAVAILABLE);
    }
    Ok(id.into_owned())
}

fn observation(bytes: &[u8], url: &str, id: &str) -> Result<Status, &'static str> {
    let data: serde_json::Value = serde_json::from_slice(bytes).map_err(|_| UNAVAILABLE)?;
    let thread = &data["thread"];
    if thread["threadId"] != id || thread["link"] != url {
        return Err(UNAVAILABLE);
    }
    let status = thread["status"].as_str().ok_or(UNAVAILABLE)?;
    let pending = thread["pendingRequestCount"].as_u64().ok_or(UNAVAILABLE)?;
    let state = match status {
        _ if pending > 0 => "needs_input",
        "preparing" | "queued" | "starting" | "running" => "running",
        "waiting" => "waiting",
        "completed"
            if thread["pendingBackgroundTasks"]
                .as_array()
                .is_some_and(|a| !a.is_empty()) =>
        {
            "running"
        }
        "completed"
            if thread["pullRequests"]
                .as_array()
                .is_some_and(|prs| prs.iter().any(|pr| pr["watching"] == true)) =>
        {
            "waiting"
        }
        "completed" => "completed",
        "failed" => "failed",
        "cancelled" | "interrupted" | "rolled_back" => "stopped",
        "idle" => "idle",
        _ => return Err(UNAVAILABLE),
    };
    let updated_at = thread["updatedAt"].as_str().ok_or(UNAVAILABLE)?.to_owned();
    let project_id = thread["projectId"]
        .as_str()
        .filter(|id| state == "completed" && project_id_safe(id))
        .map(str::to_owned);
    Ok(Status {
        state,
        updated_at,
        project_id,
        run_id: thread["latestRunId"]
            .as_str()
            .filter(|_| state == "completed")
            .map(str::to_owned),
    })
}

// The CLI also accepts paths in --project. Only pass an opaque project ID.
fn project_id_safe(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 256
        && !id.starts_with('-')
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

fn environment() -> Result<(PathBuf, String), &'static str> {
    let home = std::env::var_os("T3CODE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::home_dir().map(|p| p.join(".t3")))
        .filter(|p| p.is_absolute())
        .ok_or(UNAVAILABLE)?;
    // A desktop without a local T3 environment must never mark a session
    // checked by a different computer as unavailable.
    let local =
        std::fs::read_to_string(home.join("userdata/environment-id")).map_err(|_| "remote")?;
    Ok((home, local.trim().to_string()))
}

async fn run_cli(home: PathBuf, args: &[&str], max: u64) -> Result<Vec<u8>, &'static str> {
    let bin = home.join("bin");
    #[cfg(windows)]
    let cli = if bin.join("t3.exe").is_file() {
        bin.join("t3.exe")
    } else {
        bin.join("t3.cmd")
    };
    #[cfg(target_os = "linux")]
    let cli = bin.join("t3");
    let mut command = Command::new(cli);
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    #[cfg(target_os = "linux")]
    if crate::linux::is_appimage() {
        for key in [
            "APPIMAGE",
            "APPDIR",
            "LD_LIBRARY_PATH",
            "GTK_PATH",
            "GIO_MODULE_DIR",
            "GSETTINGS_SCHEMA_DIR",
        ] {
            command.env_remove(key);
        }
    }
    let mut child = command
        .current_dir(home)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| UNAVAILABLE)?;
    let mut bytes = Vec::new();
    child
        .stdout
        .take()
        .ok_or(UNAVAILABLE)?
        .take(max)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| UNAVAILABLE)?;
    if bytes.len() >= max as usize || !child.wait().await.is_ok_and(|status| status.success()) {
        return Err(UNAVAILABLE);
    }
    Ok(bytes)
}

async fn read_local(url: &str) -> Result<Status, &'static str> {
    let (home, local) = environment()?;
    let id = thread_id(url, &local)?;
    let bytes = run_cli(
        home,
        &["thread", "show", &id, "--messages", "0", "--json"],
        128 * 1024,
    )
    .await?;
    observation(&bytes, url, &id)
}

#[tauri::command]
pub(super) async fn t3_thread_status(
    window: tauri::WebviewWindow,
    url: String,
) -> Result<Status, &'static str> {
    if !trusted(&window) || url.len() > 4096 {
        return Err(UNAVAILABLE);
    }
    timeout(Duration::from_secs(15), read_local(&url))
        .await
        .map_err(|_| UNAVAILABLE)?
}

// Check the project's summary list once for all sleeping assignments. Return
// only previously supplied URLs that need an authoritative individual read.
fn resumed_urls(
    bytes: &[u8],
    project: &str,
    local: &str,
    sessions: &[CompletedThread],
) -> Result<Vec<String>, &'static str> {
    let rows: Vec<serde_json::Value> = serde_json::from_slice(bytes).map_err(|_| UNAVAILABLE)?;
    let mut resumed = Vec::new();
    for CompletedThread { url, run_id } in sessions {
        let id = thread_id(url, local)?;
        let Some(row) = rows.iter().find(|row| {
            row["threadId"] == id && row["link"] == *url && row["projectId"] == project
        }) else {
            continue;
        };
        let another_run = run_id
            .as_deref()
            .zip(row["latestRunId"].as_str())
            .is_some_and(|(old, current)| old != current);
        if another_run
            || row["status"] != "completed"
            || row["waitingForInput"] == true
            || row["pendingBackgroundTasks"]
                .as_array()
                .is_some_and(|a| !a.is_empty())
            || row["pullRequests"]
                .as_array()
                .is_some_and(|prs| prs.iter().any(|pr| pr["watching"] == true))
        {
            resumed.push(url.clone());
        }
    }
    Ok(resumed)
}

#[tauri::command]
pub(super) async fn t3_resumed(
    window: tauri::WebviewWindow,
    project_id: String,
    sessions: Vec<CompletedThread>,
) -> Result<Vec<String>, &'static str> {
    if !trusted(&window)
        || !project_id_safe(&project_id)
        || sessions.is_empty()
        || sessions.len() > 100
    {
        return Err(UNAVAILABLE);
    }
    let (home, local) = environment()?;
    for CompletedThread { url, .. } in &sessions {
        if url.len() > 4096 {
            return Err(UNAVAILABLE);
        }
        thread_id(url, &local)?;
    }
    let args = ["thread", "list", "--project", &project_id, "--json"];
    let bytes = timeout(
        Duration::from_secs(15),
        run_cli(home, &args, 8 * 1024 * 1024),
    )
    .await
    .map_err(|_| UNAVAILABLE)??;
    resumed_urls(&bytes, &project_id, &local, &sessions)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const LINK: &str = "https://app.t3.codes/threads/local/mcp%3Alaunch%3Aabc";

    #[test]
    fn thread_arguments_are_local_opaque_ids_and_never_options() {
        assert_eq!(thread_id(LINK, "local").unwrap(), "mcp:launch:abc");
        assert_eq!(thread_id(LINK, "other"), Err("remote"));
        for suffix in [
            "--help",
            "%2D%2Dbase-dir",
            "id%2Fother",
            "x&other",
            "bad id",
            "..",
            "",
        ] {
            let url = format!("https://app.t3.codes/threads/local/{suffix}");
            assert!(thread_id(&url, "local").is_err());
        }
    }

    #[test]
    fn completed_sessions_provide_only_a_safe_local_project_id_for_resume_checks() {
        let mut thread = json!({"threadId":"mcp:launch:abc", "link":LINK, "status":"completed",
            "updatedAt":"2026-12-31T12:00:00Z", "pendingRequestCount":0, "title":"private",
            "projectId":"project-1"});
        for (project, expected) in [
            ("project-1", Some("project-1")),
            ("--help", None),
            ("/tmp", None),
            ("bad%PATH%", None),
            ("x&other", None),
            ("", None),
        ] {
            thread["projectId"] = json!(project);
            let response = json!({"thread":thread});
            let status =
                observation(response.to_string().as_bytes(), LINK, "mcp:launch:abc").unwrap();
            assert_eq!(
                serde_json::to_value(status)
                    .unwrap()
                    .get("projectId")
                    .and_then(|p| p.as_str()),
                expected
            );
        }
    }

    #[test]
    fn resume_scan_filters_by_identity_and_ignores_completed_and_unassigned_threads() {
        let sessions = [CompletedThread {
            url: LINK.to_string(),
            run_id: Some("run-1".into()),
        }];
        let urls = vec![LINK.to_string()];
        let mut row = json!({"projectId":"bench", "threadId":"mcp:launch:abc", "link":LINK, "status":"completed"});
        let scan = |row: &serde_json::Value| {
            let list = json!([row, {"link":"private", "projectId":"bench", "status":"running"}]);
            resumed_urls(list.to_string().as_bytes(), "bench", "local", &sessions).unwrap()
        };
        assert!(scan(&row).is_empty());
        row["latestRunId"] = json!("run-2");
        assert_eq!(scan(&row), urls);
        row["latestRunId"] = json!("run-1");
        row["waitingForInput"] = json!(true);
        assert_eq!(scan(&row), urls);
        row["waitingForInput"] = json!(false);
        row["status"] = json!("running");
        assert_eq!(scan(&row), urls);
        row["projectId"] = json!("other");
        assert!(scan(&row).is_empty());
        row["projectId"] = json!("bench");
        row["threadId"] = json!("other");
        assert!(scan(&row).is_empty());
    }

    #[test]
    fn only_confirmed_metadata_leaves_the_cli() {
        let mut response = json!({
            "thread": { "threadId":"mcp:launch:abc", "link":LINK, "status":"completed",
                "updatedAt":"2026-12-31T12:00:00Z", "pendingRequestCount":0,
                "title":"Private design", "worktreePath":"/private" },
            "messages":[], "error":null
        });
        for (status, requests, expected) in [
            ("completed", 0, "completed"),
            ("running", 0, "running"),
            ("queued", 0, "running"),
            ("waiting", 0, "waiting"),
            ("waiting", 1, "needs_input"),
            ("interrupted", 0, "stopped"),
            ("cancelled", 0, "stopped"),
            ("failed", 0, "failed"),
        ] {
            response["thread"]["status"] = json!(status);
            response["thread"]["pendingRequestCount"] = json!(requests);
            let result =
                observation(response.to_string().as_bytes(), LINK, "mcp:launch:abc").unwrap();
            assert_eq!(
                serde_json::to_value(result).unwrap(),
                json!({"state": expected, "updatedAt":"2026-12-31T12:00:00Z"})
            );
        }
        response["thread"]["status"] = json!("completed");
        response["thread"]["pullRequests"] = json!([{"watching":true}]);
        assert_eq!(
            observation(response.to_string().as_bytes(), LINK, "mcp:launch:abc")
                .unwrap()
                .state,
            "waiting"
        );
        response["thread"]["status"] = json!("future-status");
        assert!(observation(response.to_string().as_bytes(), LINK, "mcp:launch:abc").is_err());
        response["thread"]["status"] = json!("completed");
        response["thread"]["link"] =
            json!("https://app.t3.codes/threads/remote/mcp%3Alaunch%3Aabc");
        assert!(observation(response.to_string().as_bytes(), LINK, "mcp:launch:abc").is_err());
    }
}
