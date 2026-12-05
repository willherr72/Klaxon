use tauri::Url;

const MAX_URL_BYTES: usize = 4096;

/// The only addresses the planner may hand to the system browser: an absolute https:// URL on
/// a named host, without credentials and never the app's own origin. Returns the normalized URL.
pub(crate) fn external_https_url(address: &str) -> Result<String, &'static str> {
    const INVALID: &str = "invalid-link";
    // The URL parser drops surrounding spaces and embedded tabs or newlines. Decline them instead.
    if address.len() > MAX_URL_BYTES
        || !address
            .get(..8)
            .is_some_and(|scheme| scheme.eq_ignore_ascii_case("https://"))
        || address[8..].starts_with(['/', '\\'])
        || address.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(INVALID);
    }
    let url = Url::parse(address).map_err(|_| INVALID)?;
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    if url.scheme() != "https"
        || host.is_empty()
        || host == "localhost"
        || host.ends_with(".localhost")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.as_str().len() > MAX_URL_BYTES
    {
        return Err(INVALID);
    }
    Ok(url.into())
}

#[cfg(test)]
mod tests {
    use super::external_https_url;

    #[test]
    fn accepts_https_addresses_on_named_hosts() {
        for (address, expected) in [
            (
                "https://github.com/willherr72/Klaxon/pull/43",
                "https://github.com/willherr72/Klaxon/pull/43",
            ),
            ("HTTPS://Linear.app", "https://linear.app/"),
            (
                "https://example.com/é?q=ü#frag",
                "https://example.com/%C3%A9?q=%C3%BC#frag",
            ),
            ("https://192.0.2.1:8443/x", "https://192.0.2.1:8443/x"),
        ] {
            assert_eq!(external_https_url(address).as_deref(), Ok(expected));
        }
    }

    #[test]
    fn declines_everything_else() {
        let long = format!("https://example.com/{}", "a".repeat(4096));
        for address in [
            "",
            "http://example.com/",
            "http://tauri.localhost/",
            "https://tauri.localhost/#/inbox",
            "https://localhost:3000/",
            "https://LOCALHOST/",
            "javascript:alert(1)",
            "intent://scan/#Intent;scheme=zxing;package=com.example;end",
            "file:///etc/passwd",
            "data:text/html,<p>x",
            "obsidian://open?vault=A&file=B.md",
            "mailto:owner@example.com",
            "https:example.com",
            "https:/example.com",
            "//example.com/",
            "/inbox",
            " https://example.com/",
            "https://example.com/\n",
            "https://exa\tmple.com/",
            "https://example.com/a b",
            "https://user:secret@example.com/",
            "https://user@example.com/",
            "https://",
            "https:///path",
            r"https://\example.com/",
            long.as_str(),
        ] {
            assert!(external_https_url(address).is_err(), "{address:?}");
        }
    }
}
