use serde_json::Value;
use std::time::Duration;

const RETRY: &str = "retry-required";
/// The request never left this device, so it presented no token. Waiting and sending it again is safe.
const OFFLINE: &str = "offline";

/// Classify a failed send. Only a failed connection (no network, DNS, refused, TLS handshake or
/// connect timeout) proves the server never received the request. A failure after the request
/// was written may have reached it, so the caller must count it as a spent attempt.
fn send_failure(error: &reqwest::Error) -> &'static str {
    if error.is_connect() {
        OFFLINE
    } else {
        RETRY
    }
}

pub(super) fn post_mutation(
    url: &str,
    request: &Value,
    https_only: bool,
    configure: impl FnOnce(reqwest::ClientBuilder) -> Result<reqwest::ClientBuilder, &'static str>,
) -> Result<(u16, Vec<u8>), &'static str> {
    const MAX_BODY_BYTES: usize = 16 * 1024;
    tauri::async_runtime::handle().block_on(async {
        let builder = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            // A connection that stalls, as on a phone still rejoining its network, fails as a
            // connect error before the overall timeout, so it is reported as never sent.
            .connect_timeout(Duration::from_secs(4))
            .timeout(Duration::from_secs(5))
            .https_only(https_only);
        let client = configure(builder)?.build().map_err(|_| RETRY)?;
        let mut response = client
            .post(url)
            .json(request)
            .send()
            .await
            .map_err(|error| send_failure(&error))?;
        let status = response.status().as_u16();
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| RETRY)? {
            if chunk.len() > MAX_BODY_BYTES - body.len() {
                return Err(RETRY);
            }
            body.extend_from_slice(&chunk);
        }
        Ok((status, body))
    })
}

#[cfg(test)]
mod send_failure_tests {
    use super::{post_mutation, OFFLINE, RETRY};
    use std::{io::Read, net::TcpListener, thread};

    fn post(url: &str) -> Result<(u16, Vec<u8>), &'static str> {
        // Owner builds opt out of reqwest's global crypto provider. Use the
        // same explicit TLS configuration even for these loopback probes.
        #[cfg(any(feature = "linux-owner-session", feature = "windows-owner-session", feature = "android-owner-session"))]
        let configure = super::super::provider_tls::configure;
        #[cfg(not(any(feature = "linux-owner-session", feature = "windows-owner-session", feature = "android-owner-session")))]
        let configure = Ok;
        post_mutation(url, &serde_json::json!({"path": "auth:refreshSession"}), false, configure)
    }

    #[test]
    fn a_refused_connection_never_sent_the_request() {
        // A port that was just released has nothing listening.
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        assert_eq!(post(&format!("http://127.0.0.1:{port}/api/mutation")), Err(OFFLINE));
    }

    #[test]
    fn an_unresolvable_host_never_sent_the_request() {
        assert_eq!(post("http://klaxon-offline-probe.invalid/api/mutation"), Err(OFFLINE));
    }

    #[test]
    fn a_request_the_server_received_without_a_reply_may_have_been_spent() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            // Read the request, then close without answering: the reply is lost.
            let _ = stream.read(&mut [0; 4096]);
        });
        assert_eq!(post(&format!("http://127.0.0.1:{port}/api/mutation")), Err(RETRY));
        server.join().unwrap();
    }
}
