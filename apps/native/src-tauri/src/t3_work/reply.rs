//! Answers must never fall through to "thread send". If a human already
//! replied in T3 that command could start unrelated work in the same thread.
use super::{run_cli, UNAVAILABLE};
use rusqlite::Connection;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    net::{Ipv4Addr, SocketAddr, TcpStream},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::time::timeout;
use tungstenite::{
    client::{client_with_config, IntoClientRequest},
    protocol::WebSocketConfig,
    Message,
};

#[derive(Serialize)]
pub(super) struct Question {
    id: String,
    text: String,
    choices: Vec<String>,
    #[serde(skip)]
    request_id: String,
}

fn line(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.trim() == value
        && value.encode_utf16().count() <= max
        && !value.chars().any(|c| {
            c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
}

// Called within the transaction that verified the original assignment,
// Captain promotion, configuration, latest run and absence of child inputs.
pub(super) fn pending(db: &Connection, thread: &str, ordinal: i64, key: &str) -> Option<Question> {
    let (request_id, raw): (String, String) = db.query_row(
        "SELECT q.runtime_request_id, json_extract(i.payload_json, '$.questions')
         FROM orchestration_v2_projection_runtime_requests q
         JOIN orchestration_v2_projection_turn_items i ON i.thread_id=q.thread_id AND i.node_id=q.node_id
         JOIN orchestration_v2_projection_runs r ON r.thread_id=i.thread_id AND r.run_id=i.run_id
         WHERE q.thread_id=?1 AND r.ordinal>=?2 AND q.status='pending' AND q.kind='user_input'
           AND (SELECT count(*) FROM orchestration_v2_projection_runtime_requests
                WHERE thread_id=?1 AND status='pending')=1
           AND q.node_id GLOB 'node:captain-question:?*'
           AND q.runtime_request_id='runtime-request:captain:' || substr(q.node_id,length('node:captain-question:')+1)
           AND json_extract(q.payload_json,'$.responseCapability.type')='message'
           AND i.type='user_input_request' AND i.status='waiting'
           AND json_extract(i.payload_json,'$.requestId')=q.runtime_request_id
           AND json_extract(i.payload_json,'$.responseMode')='message'
           AND json_array_length(i.payload_json,'$.questions')=1",
        rusqlite::params![thread, ordinal], |row| Ok((row.get(0)?,row.get(1)?))).ok()?;
    let questions: Value = serde_json::from_str(&raw).ok()?;
    let question = &questions[0];
    if question["id"] != "question" || question["multiSelect"] == true {
        return None;
    }
    let text = question["question"].as_str()?.strip_prefix("[Klaxon] ")?;
    let options = question["options"].as_array()?;
    if !line(text, 500) || !(2..=6).contains(&options.len()) {
        return None;
    }
    let mut choices = Vec::new();
    for option in options {
        let label = option["label"].as_str()?.to_owned();
        if !line(&label, 120) || choices.contains(&label) || option["description"] != label {
            return None;
        }
        choices.push(label);
    }
    let content =
        serde_json::to_vec(&("klaxon-question-v1", key, &request_id, text, &choices)).ok()?;
    Some(Question {
        id: format!("{:x}", Sha256::digest(content)),
        text: text.to_owned(),
        choices,
        request_id,
    })
}

fn command(
    thread: &str,
    question: &Question,
    id: &str,
    choice: &str,
) -> Result<Value, &'static str> {
    if question.id != id || !question.choices.iter().any(|label| label == choice) {
        return Err(UNAVAILABLE);
    }
    Ok(json!({
        "type":"runtime-request.respond", "commandId":format!("klaxon-answer-{id}"),
        "threadId":thread,"requestId":question.request_id,"answers":{"question":choice}
    }))
}

fn local_port(home: &Path) -> Result<u16, &'static str> {
    let bytes =
        std::fs::read(home.join("userdata/server-runtime.json")).map_err(|_| UNAVAILABLE)?;
    let runtime: Value = serde_json::from_slice(&bytes).map_err(|_| UNAVAILABLE)?;
    let port =
        u16::try_from(runtime["port"].as_u64().ok_or(UNAVAILABLE)?).map_err(|_| UNAVAILABLE)?;
    // Never use a route, query parameter, proxy, DNS or redirect for a credential.
    if port == 0 || runtime["origin"] != format!("http://127.0.0.1:{port}") {
        return Err(UNAVAILABLE);
    }
    Ok(port)
}

fn dispatch(port: u16, token: &str, command: Value) -> Result<(), &'static str> {
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let wait = Duration::from_secs(5);
    let stream = TcpStream::connect_timeout(&address, wait).map_err(|_| UNAVAILABLE)?;
    stream
        .set_read_timeout(Some(wait))
        .map_err(|_| UNAVAILABLE)?;
    stream
        .set_write_timeout(Some(wait))
        .map_err(|_| UNAVAILABLE)?;
    let mut request = format!("ws://{address}/ws?orchestrationProtocol=2")
        .into_client_request()
        .map_err(|_| UNAVAILABLE)?;
    request.headers_mut().insert(
        "Authorization",
        format!("Bearer {token}").parse().map_err(|_| UNAVAILABLE)?,
    );
    let config = WebSocketConfig::default()
        .max_message_size(Some(65536))
        .max_frame_size(Some(65536));
    let (mut socket, _) =
        client_with_config(request, stream, Some(config)).map_err(|_| UNAVAILABLE)?;
    let rpc = json!({"_tag":"Request","id":"1","tag":"orchestration.dispatchCommand","headers":[],"payload":command});
    socket
        .send(Message::text(rpc.to_string()))
        .map_err(|_| UNAVAILABLE)?;
    let response = socket.read().map_err(|_| UNAVAILABLE)?;
    let _ = socket.close(None);
    let packet: Value = serde_json::from_slice(&response.into_data()).map_err(|_| UNAVAILABLE)?;
    if packet["_tag"] == "Exit"
        && packet["requestId"] == "1"
        && packet["exit"]["_tag"] == "Success"
        && packet["exit"]["value"]["sequence"].is_u64()
    {
        Ok(())
    } else {
        Err(UNAVAILABLE)
    }
}

pub(super) async fn send(
    home: PathBuf,
    thread: String,
    question: Question,
    id: String,
    choice: String,
) -> Result<(), &'static str> {
    let payload = command(&thread, &question, &id, &choice)?;
    let port = local_port(&home)?;
    let bytes = timeout(
        Duration::from_secs(12),
        run_cli(
            home.clone(),
            &[
                "auth",
                "session",
                "issue",
                "--scope",
                "orchestration:operate",
                "--ttl",
                "1m",
                "--label",
                "Klaxon-reply",
                "--json",
            ],
            16384,
        ),
    )
    .await
    .map_err(|_| UNAVAILABLE)??;
    let session: Value = serde_json::from_slice(&bytes).map_err(|_| UNAVAILABLE)?;
    let session_id = session["sessionId"]
        .as_str()
        .filter(|s| super::project_id_safe(s))
        .ok_or(UNAVAILABLE)?;
    let sent = async {
        if session["scopes"] != json!(["orchestration:operate"]) || local_port(&home)? != port {
            return Err(UNAVAILABLE);
        }
        let token = session["token"].as_str().ok_or(UNAVAILABLE)?.to_owned();
        tauri::async_runtime::spawn_blocking(move || dispatch(port, &token, payload))
            .await
            .map_err(|_| UNAVAILABLE)?
    }
    .await;
    // Revoke even on a refused/ambiguous response. The one-minute expiry
    // also bounds the session in the event of a desktop crash.
    let _ = timeout(
        Duration::from_secs(12),
        run_cli(home, &["auth", "session", "revoke", session_id], 16384),
    )
    .await;
    sent
}

#[cfg(test)]
mod tests {
    use super::super::{captain, Target};
    use super::*;

    fn fixture(home: &Path) -> Connection {
        let db = captain::fixture(home);
        let run = json!({"freshContext":true,"outputSchema":serde_json::from_str::<Value>(include_str!("captain-result.json")).unwrap()});
        db.execute("INSERT INTO orchestration_v2_projection_runs VALUES ('mcp:launch:abc','original',1,?1)",[run.to_string()]).unwrap();
        db.execute_batch(r#"
            UPDATE orchestration_v2_projection_threads SET payload_json='{"captain":{"promotedAt":"start"}}' WHERE thread_id='mcp:launch:abc';
            INSERT INTO orchestration_v2_projection_runs VALUES ('mcp:launch:abc','wake',2,'{}');
            INSERT INTO orchestration_v2_projection_runtime_requests VALUES (
              'mcp:launch:abc','pending','runtime-request:captain:private','node:captain-question:private',
              'user_input','{"responseCapability":{"type":"message"}}');
            INSERT INTO orchestration_v2_projection_turn_items VALUES (
              'mcp:launch:abc','wake','node:captain-question:private','user_input_request','waiting',
              '{"requestId":"runtime-request:captain:private","responseMode":"message","questions":[{"id":"question",
                "question":"[Klaxon] Which revision?","options":[{"label":"A","description":"A"},{"label":"B","description":"B"}]}]}');
        "#).unwrap();
        db
    }

    #[test]
    fn shares_only_a_marked_choice_for_the_verified_assignment() {
        let dir = tempfile::tempdir().unwrap();
        let db = fixture(dir.path());
        let thread = json!({"projectId":"project-1","link":"url","latestRunId":"wake","runtimeMode":"auto",
            "archived":false,"pendingRequestCount":1});
        let binding = Target::from_thread(&thread, Some("start")).unwrap().binding;
        let run_key = captain::key(&binding, "original");
        let check = |key: &str| {
            let mut value = None;
            let result = captain::progress(
                dir.path(),
                "mcp:launch:abc",
                &thread,
                key,
                "needs_input",
                Some(&mut value),
            );
            if result.is_err() {
                assert!(value.is_none());
            }
            value
        };
        let q = check(&run_key).unwrap();
        assert_eq!(
            serde_json::to_value(&q).unwrap(),
            json!({"id":q.id,"text":"Which revision?","choices":["A","B"]})
        );
        assert_eq!(q.id.len(), 64);
        assert!(command("t", &q, "wrong", "A").is_err());
        assert!(command("t", &q, &q.id, "run something else").is_err());
        assert!(check("different").is_none());
        db.execute_batch("UPDATE orchestration_v2_projection_turn_items SET payload_json=replace(payload_json,'revision','version')").unwrap();
        let next = check(&run_key).unwrap();
        assert_ne!(next.id, q.id);
        assert!(command("t", &next, &q.id, "A").is_err());
        db.execute_batch("UPDATE orchestration_v2_projection_threads SET payload_json='{}'")
            .unwrap();
        assert!(check(&run_key).is_none());
    }

    #[test]
    fn leaves_unmarked_closed_ambiguous_or_non_captain_input_in_t3() {
        let dir = tempfile::tempdir().unwrap();
        let db = fixture(dir.path());
        let check = || pending(&db, "mcp:launch:abc", 1, "key");
        assert!(check().is_some());
        assert!(pending(&db, "mcp:launch:abc", 3, "key").is_none());
        for sql in [
            "UPDATE orchestration_v2_projection_runtime_requests SET kind='approval'",
            "UPDATE orchestration_v2_projection_runtime_requests SET status='resolved'",
            "UPDATE orchestration_v2_projection_runtime_requests SET payload_json='{}'",
            "UPDATE orchestration_v2_projection_turn_items SET payload_json=replace(payload_json,'[Klaxon] ','')",
            "UPDATE orchestration_v2_projection_turn_items SET payload_json=replace(payload_json,'\"B\"','\"A\"')",
            "UPDATE orchestration_v2_projection_turn_items SET payload_json=json_remove(payload_json,'$.questions[0].options[1]')",
            "INSERT INTO orchestration_v2_projection_runtime_requests(thread_id,status) VALUES ('mcp:launch:abc','pending')",
        ] {
            db.execute_batch("SAVEPOINT trial").unwrap();
            db.execute_batch(sql).unwrap();
            assert!(check().is_none(),"{sql}");
            db.execute_batch("ROLLBACK TO trial; RELEASE trial;").unwrap();
        }
    }

    #[test]
    fn sends_only_one_request_bound_choice_and_requires_the_matching_receipt() {
        use tungstenite::handshake::server::{Request, Response};
        let dir = tempfile::tempdir().unwrap();
        let db = fixture(dir.path());
        let q = pending(&db, "mcp:launch:abc", 1, "key").unwrap();
        let payload = command("mcp:launch:abc", &q, &q.id, "A").unwrap();
        for (packet, success) in [
            (
                json!({"_tag":"Exit","requestId":"1","exit":{"_tag":"Success","value":{"sequence":5}}}),
                true,
            ),
            (
                json!({"_tag":"Exit","requestId":"2","exit":{"_tag":"Success","value":{"sequence":5}}}),
                false,
            ),
            (
                json!({"_tag":"Exit","requestId":"1","exit":{"_tag":"Failure"}}),
                false,
            ),
        ] {
            let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = std::thread::spawn(move || {
                let (tcp, _) = listener.accept().unwrap();
                let mut socket =
                    tungstenite::accept_hdr(tcp, |req: &Request, response: Response| {
                        assert_eq!(req.uri().to_string(), "/ws?orchestrationProtocol=2");
                        assert_eq!(req.headers()["authorization"], "Bearer test-only");
                        Ok(response)
                    })
                    .unwrap();
                let rpc: Value =
                    serde_json::from_str(socket.read().unwrap().to_text().unwrap()).unwrap();
                assert_eq!(rpc["tag"], "orchestration.dispatchCommand");
                assert_eq!(rpc["payload"]["type"], "runtime-request.respond");
                assert_eq!(rpc["payload"]["threadId"], "mcp:launch:abc");
                assert_eq!(
                    rpc["payload"]["requestId"],
                    "runtime-request:captain:private"
                );
                assert_eq!(rpc["payload"]["answers"], json!({"question":"A"}));
                assert!(rpc["payload"].get("decision").is_none());
                socket.send(Message::text(packet.to_string())).unwrap();
                assert!(socket.read().unwrap().is_close());
            });
            assert_eq!(
                dispatch(port, "test-only", payload.clone()).is_ok(),
                success
            );
            server.join().unwrap();
        }
        let path = dir.path().join("userdata/server-runtime.json");
        for origin in [
            "https://example.invalid",
            "http://127.0.0.1:2457",
            "http://localhost:1234",
        ] {
            std::fs::write(&path, json!({"port":1234,"origin":origin}).to_string()).unwrap();
            assert!(local_port(dir.path()).is_err());
        }
    }
}
