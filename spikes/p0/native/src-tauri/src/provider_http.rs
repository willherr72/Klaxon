use serde_json::Value;
use std::time::Duration;

pub(super) fn post_mutation(
    url: &str,
    request: &Value,
    https_only: bool,
    configure: impl FnOnce(reqwest::ClientBuilder) -> Result<reqwest::ClientBuilder, &'static str>,
) -> Result<(u16, Vec<u8>), &'static str> {
    const RETRY: &str = "retry-required";
    const MAX_BODY_BYTES: usize = 16 * 1024;
    tauri::async_runtime::handle().block_on(async {
        let builder = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(Duration::from_secs(5))
            .https_only(https_only);
        let client = configure(builder)?.build().map_err(|_| RETRY)?;
        let mut response = client
            .post(url)
            .json(request)
            .send()
            .await
            .map_err(|_| RETRY)?;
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
