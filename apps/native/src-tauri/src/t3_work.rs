//! Read opted-in sessions and send owner-enabled assignments. Identifying information for resumed
//! work stays on this desktop. Never forward raw CLI output or errors.
mod captain;
mod reply;
#[cfg(target_os = "linux")]
use crate::linux::trusted;
#[cfg(windows)]
use crate::windows_owner_session::is_trusted_owner_window as trusted;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    time::timeout,
};

const UNAVAILABLE: &str = "unavailable";
const PREFIX: &str = "https://app.t3.codes/threads/";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Status {
    state: &'static str,
    updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    question: Option<reply::Question>,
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
        _ if pending > 0
            || thread["pendingBackgroundTasks"]
                .as_array()
                .is_some_and(|tasks| tasks.iter().any(|task| task["needsUserAction"] == true)) =>
        {
            "needs_input"
        }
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
        question: None,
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
    cli_with_input(home, args, max, None).await
}

async fn cli_with_input(
    home: PathBuf,
    args: &[&str],
    max: u64,
    input: Option<&str>,
) -> Result<Vec<u8>, &'static str> {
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
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| UNAVAILABLE)?;
    if let Some(message) = input {
        let mut stdin = child.stdin.take().ok_or(UNAVAILABLE)?;
        stdin
            .write_all(message.as_bytes())
            .await
            .map_err(|_| UNAVAILABLE)?;
    }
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

async fn read_local(
    url: &str,
    run_key: Option<&str>,
    questions: bool,
) -> Result<Status, &'static str> {
    let (home, local) = environment()?;
    let id = thread_id(url, &local)?;
    let bytes = run_cli(
        home.clone(),
        &["thread", "show", &id, "--messages", "0", "--json"],
        128 * 1024,
    )
    .await?;
    let mut status = observation(&bytes, url, &id)?;
    if let Some(key) = run_key {
        let data: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| UNAVAILABLE)?;
        let thread = &data["thread"];
        if run_digest(&thread["latestRunId"])? != key {
            status.state = captain::progress(
                &home,
                &id,
                thread,
                key,
                status.state,
                questions.then_some(&mut status.question),
            )?;
            status.project_id = None;
            status.run_id = None;
        }
    }
    Ok(status)
}

#[tauri::command]
pub(super) async fn t3_thread_status(
    window: tauri::WebviewWindow,
    url: String,
    run_key: Option<String>,
    captain_questions: Option<bool>,
) -> Result<Status, &'static str> {
    if !trusted(&window) || url.len() > 4096 {
        return Err(UNAVAILABLE);
    }
    timeout(
        Duration::from_secs(15),
        read_local(&url, run_key.as_deref(), captain_questions == Some(true)),
    )
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(super) async fn t3_answer_captain(
    window: tauri::WebviewWindow,
    url: String,
    run_key: String,
    question_id: String,
    choice: String,
) -> Result<(), &'static str> {
    if !trusted(&window)
        || url.len() > 4096
        || run_key.len() != 64
        || question_id.len() != 64
        || choice.len() > 480
    {
        return Err(UNAVAILABLE);
    }
    let (home, local) = environment()?;
    let id = thread_id(&url, &local)?;
    let status = timeout(
        Duration::from_secs(15),
        read_local(&url, Some(&run_key), true),
    )
    .await
    .map_err(|_| UNAVAILABLE)??;
    let question = status.question.ok_or(UNAVAILABLE)?;
    reply::send(home, id, question, question_id, choice).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Target {
    title: String,
    runtime_mode: String,
    binding: String,
    captain: bool,
}

fn run_digest(value: &serde_json::Value) -> Result<String, &'static str> {
    let id = value
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(UNAVAILABLE)?;
    Ok(format!("{:x}", Sha256::digest(id.as_bytes())))
}

fn target(
    bytes: &[u8],
    url: &str,
    id: &str,
    home: &std::path::Path,
) -> Result<Target, &'static str> {
    let status = observation(bytes, url, id)?;
    let data: serde_json::Value = serde_json::from_slice(bytes).map_err(|_| UNAVAILABLE)?;
    let thread = &data["thread"];
    if !matches!(status.state, "idle" | "completed")
        || !thread["activeRunId"].is_null()
        || !thread["parentThreadId"].is_null()
        || thread["archived"] != false
        || thread["snoozed"] == true
        || thread["settled"] == true
        || thread["readOnly"] == true
        || thread["pendingBackgroundTasks"]
            .as_array()
            .is_some_and(|a| !a.is_empty())
        || thread["pullRequests"]
            .as_array()
            .is_some_and(|prs| prs.iter().any(|pr| pr["watching"] == true))
    {
        return Err("busy");
    }
    let project = thread["projectId"]
        .as_str()
        .filter(|s| project_id_safe(s))
        .ok_or(UNAVAILABLE)?;
    let promotion = captain::role(home, id, project)?;
    Target::from_thread(thread, promotion.as_deref())
}

impl Target {
    fn from_thread(
        thread: &serde_json::Value,
        promotion: Option<&str>,
    ) -> Result<Self, &'static str> {
        let url = thread["link"].as_str().ok_or(UNAVAILABLE)?;
        let project = thread["projectId"].as_str().ok_or(UNAVAILABLE)?;
        let mode = thread["runtimeMode"].as_str().ok_or(UNAVAILABLE)?;
        // Never follow a thread into a different checkout, provider or permission
        // mode without the owner previewing and enabling the route again.
        let binding = serde_json::to_vec(&(
            url,
            project,
            mode,
            &thread["worktreePath"],
            &thread["providerInstanceId"],
            &thread["interactionMode"],
        ))
        .map_err(|_| UNAVAILABLE)?;
        let mut digest = Sha256::new();
        digest.update(binding);
        // Preserve existing bindings for ordinary threads.
        if let Some(at) = promotion {
            digest.update(
                serde_json::to_vec(&("captain", at, &thread["model"])).map_err(|_| UNAVAILABLE)?,
            );
        }
        Ok(Target {
            captain: promotion.is_some(),
            title: thread["title"]
                .as_str()
                .unwrap_or("T3 thread")
                .chars()
                .take(160)
                .collect(),
            runtime_mode: mode.to_owned(),
            binding: format!("{:x}", digest.finalize()),
        })
    }
}

async fn inspect_target(
    home: &std::path::Path,
    url: &str,
    id: &str,
) -> Result<Target, &'static str> {
    let bytes = run_cli(
        home.to_owned(),
        &["thread", "show", id, "--messages", "0", "--json"],
        128 * 1024,
    )
    .await?;
    target(&bytes, url, id, home)
}

#[derive(Serialize)]
pub(super) struct CaptainLink {
    title: String,
    url: String,
}

#[tauri::command]
pub(super) async fn t3_captains(
    window: tauri::WebviewWindow,
) -> Result<Vec<CaptainLink>, &'static str> {
    if !trusted(&window) {
        return Err(UNAVAILABLE);
    }
    let (home, local) = environment()?;
    tauri::async_runtime::spawn_blocking(move || captain::list(&home, &local))
        .await
        .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(super) async fn t3_assignment_target(
    window: tauri::WebviewWindow,
    url: String,
) -> Result<Target, &'static str> {
    if !trusted(&window) || url.len() > 4096 {
        return Err(UNAVAILABLE);
    }
    let (home, local) = environment()?;
    let id = thread_id(&url, &local)?;
    timeout(Duration::from_secs(15), inspect_target(&home, &url, &id))
        .await
        .map_err(|_| UNAVAILABLE)?
}

fn receipt(bytes: &[u8], id: &str, captain_binding: Option<&str>) -> Result<String, &'static str> {
    let result: serde_json::Value = serde_json::from_slice(bytes).map_err(|_| UNAVAILABLE)?;
    if result["threadId"] != id || result["delivery"] != "started" {
        return Err(UNAVAILABLE);
    }
    let digest = run_digest(&result["runId"])?;
    Ok(match captain_binding {
        Some(binding) => captain::key(binding, result["runId"].as_str().ok_or(UNAVAILABLE)?),
        None => digest,
    })
}

async fn assign(
    home: PathBuf,
    url: &str,
    id: &str,
    binding: &str,
    message: &str,
) -> Result<String, &'static str> {
    let target = inspect_target(&home, url, id).await?;
    if target.binding != binding {
        return Err("changed");
    }
    // A new provider session never answers a pending question. Keep all
    // owner guidance and untrusted task content out of the command line.
    let mut args = vec!["thread", "send", id, "-", "--fresh", "--json"];
    let schema;
    if target.captain {
        schema = captain::schema_file(&home)?;
        let name = schema
            .path()
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or(UNAVAILABLE)?;
        args.extend(["--output-schema", name]);
    }
    let response = cli_with_input(home, &args, 64 * 1024, Some(message)).await?;
    receipt(&response, id, target.captain.then_some(binding))
}

#[tauri::command]
pub(super) async fn t3_assign(
    window: tauri::WebviewWindow,
    url: String,
    binding: String,
    message: String,
) -> Result<String, &'static str> {
    if !trusted(&window)
        || url.len() > 4096
        || message.trim().is_empty()
        || message.len() > 128 * 1024
    {
        return Err(UNAVAILABLE);
    }
    let (home, local) = environment()?;
    let id = thread_id(&url, &local)?;
    timeout(
        Duration::from_secs(45),
        assign(home, &url, &id, &binding, &message),
    )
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

    fn available() -> serde_json::Value {
        json!({"thread": {"threadId":"mcp:launch:abc", "link":LINK, "status":"completed",
            "updatedAt":"2026-12-31T12:00:00Z", "pendingRequestCount":0,
            "projectId":"project-1", "runtimeMode":"approval-required", "archived":false}})
    }

    #[test]
    fn assignments_require_an_idle_local_top_level_thread() {
        let dir = tempfile::tempdir().unwrap();
        captain::fixture(dir.path());
        let check = |value: &serde_json::Value| {
            target(
                value.to_string().as_bytes(),
                LINK,
                "mcp:launch:abc",
                dir.path(),
            )
        };
        let initial = check(&available()).unwrap();
        for (field, value) in [
            ("status", json!("running")),
            ("pendingRequestCount", json!(1)),
            ("activeRunId", json!("other")),
            ("parentThreadId", json!("parent")),
            ("archived", json!(true)),
            ("status", json!("failed")),
            ("pendingBackgroundTasks", json!([{}])),
            ("pullRequests", json!([{"watching":true}])),
            ("link", json!("other")),
            ("projectId", json!(null)),
        ] {
            let mut data = available();
            data["thread"][field] = value;
            assert!(check(&data).is_err(), "{field}");
        }
        for field in [
            "projectId",
            "runtimeMode",
            "worktreePath",
            "providerInstanceId",
        ] {
            let mut data = available();
            data["thread"][field] = json!("modified");
            assert_ne!(
                check(&data).ok().map(|t| t.binding).as_ref(),
                Some(&initial.binding)
            );
        }
    }

    #[test]
    fn ambiguous_delivery_does_not_unlock_the_next_task() {
        for delivery in ["queued", "steered", "restarted"] {
            let data = json!({"delivery": delivery, "threadId":"a", "runId":"x"});
            assert!(receipt(data.to_string().as_bytes(), "a", None).is_err());
        }
        let data = json!({"delivery":"started","threadId":"a","runId":"x"}).to_string();
        assert!(receipt(data.as_bytes(), "b", None).is_err());
        assert_eq!(
            receipt(data.as_bytes(), "a", None).unwrap(),
            run_digest(&json!("x")).unwrap()
        );
        assert_ne!(
            receipt(data.as_bytes(), "a", None).unwrap(),
            run_digest(&json!("y")).unwrap()
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn local_cli_uses_fresh_context_and_literal_stdin() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("klaxon-assign-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        let database = captain::fixture(&dir);
        let file = dir.join("bin/t3");
        let script = format!(
            r#"#!/bin/sh
set -eu
case "$*" in
  'thread show mcp:launch:abc --messages 0 --json') cat target ;;
  'thread send mcp:launch:abc - --fresh --json') cat > received
     echo '{{"threadId":"mcp:launch:abc","runId":"private","delivery":"started"}}' ;;
  'thread send mcp:launch:abc - --fresh --json --output-schema klaxon-'*.json)
     cat "$8" > contract
     cat > received
     echo '{{"threadId":"mcp:launch:abc","runId":"private","delivery":"started"}}' ;;
  *) exit 1 ;;
esac
"#
        );
        std::fs::write(&file, script).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::write(dir.join("target"), available().to_string()).unwrap();
        let message = "Check the board\n$(exit 1) --help";
        tauri::async_runtime::block_on(async {
            let id = "mcp:launch:abc";
            let original = inspect_target(&dir, LINK, id).await.unwrap();
            assert_eq!(
                assign(dir.clone(), LINK, id, "wrong", message).await,
                Err("changed")
            );
            assert!(!dir.join("received").exists());
            let result = assign(dir.clone(), LINK, id, &original.binding, message)
                .await
                .unwrap();
            assert_eq!(result, run_digest(&json!("private")).unwrap());
            assert_eq!(
                std::fs::read_to_string(dir.join("received")).unwrap(),
                message
            );
            assert!(!dir.join("contract").exists());
            database.execute_batch(r#"UPDATE orchestration_v2_projection_threads SET payload_json='{"captain":{"promotedAt":"start"}}' WHERE thread_id='mcp:launch:abc';"#).unwrap();
            assert_eq!(
                assign(dir.clone(), LINK, id, &original.binding, message).await,
                Err("changed")
            );
            let captain = inspect_target(&dir, LINK, id).await.unwrap();
            assert!(captain.captain);
            let key = assign(dir.clone(), LINK, id, &captain.binding, message)
                .await
                .unwrap();
            assert_eq!(key, captain::key(&captain.binding, "private"));
            assert_ne!(key, result);
            assert_eq!(
                std::fs::read_to_string(dir.join("contract")).unwrap(),
                include_str!("t3_work/captain-result.json")
            );
            assert!(std::fs::read_dir(&dir).unwrap().all(|entry| !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with("klaxon-")));
            std::fs::write(dir.join("userdata/settings.json"), "{}").unwrap();
            assert_eq!(
                assign(dir.clone(), LINK, id, &captain.binding, message).await,
                Err("disabled")
            );
        });
        drop(database);
        std::fs::remove_dir_all(dir).unwrap();
    }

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
