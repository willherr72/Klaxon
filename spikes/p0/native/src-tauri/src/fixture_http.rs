use serde_json::Value;
#[cfg(all(
    windows,
    feature = "p0-session",
    any(test, feature = "p0-windows-sign-out-http")
))]
use std::num::NonZeroU16;
#[path = "provider_http.rs"]
mod provider_http;
#[cfg(any(feature = "p0-hosted-provider", feature = "android-pinned-provider"))]
#[path = "provider_tls.rs"]
mod provider_tls;

#[cfg(all(
    windows,
    feature = "p0-session",
    any(test, feature = "p0-windows-sign-out-http")
))]
pub(super) fn post(port: Option<&str>, request: &Value) -> Result<(u16, Vec<u8>), &'static str> {
    let port = port
        .filter(|port| port.len() <= 5 && port.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|port| port.parse::<NonZeroU16>().ok())
        .ok_or("retry-required")?;
    post_mutation(
        &format!("http://127.0.0.1:{port}/api/mutation"),
        request,
        false,
    )
}

pub(super) fn post_mutation(
    url: &str,
    request: &Value,
    https_only: bool,
) -> Result<(u16, Vec<u8>), &'static str> {
    #[cfg(any(feature = "p0-hosted-provider", feature = "android-pinned-provider"))]
    let configure = provider_tls::configure;
    #[cfg(not(any(feature = "p0-hosted-provider", feature = "android-pinned-provider")))]
    let configure = Ok;
    // The P0 fixtures keep their original contract: any failed send requires a retry.
    provider_http::post_mutation(url, request, https_only, configure).map_err(|status| match status {
        "offline" => "retry-required",
        status => status,
    })
}
