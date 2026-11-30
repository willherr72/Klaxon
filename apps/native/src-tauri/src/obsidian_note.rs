use regex::Regex;
use std::sync::OnceLock;

fn safe_name(value: &str) -> bool {
    static INVALID: OnceLock<Regex> = OnceLock::new();
    let invalid = INVALID.get_or_init(|| {
        Regex::new(r#"[\p{Cc}\p{Cf}<>:"/\\|?*]|^(?i:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)"#)
            .expect("static filename rules")
    });
    !value.is_empty() && !value.ends_with(['.', ' ']) && !invalid.is_match(value)
}

fn append_component(uri: &mut String, value: &str) {
    const HEX: &[u8] = b"0123456789ABCDEF";
    for &byte in value.as_bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            uri.push(char::from(byte));
        } else {
            uri.push('%');
            uri.push(char::from(HEX[(byte >> 4) as usize]));
            uri.push(char::from(HEX[(byte & 15) as usize]));
        }
    }
}

/// Construct the existing-note plugin action from validated local components.
pub(crate) fn obsidian_note_uri(vault: &str, note_path: &str) -> Result<String, &'static str> {
    if vault.encode_utf16().count() > 128
        || vault.trim() != vault
        || !safe_name(vault)
        || note_path.encode_utf16().count() > 1024
        || !note_path
            .rsplit_once('.')
            .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("md"))
        || !note_path.split('/').all(safe_name)
    {
        return Err("invalid-note");
    }
    let mut uri = String::from("obsidian://klaxon-open?vault=");
    append_component(&mut uri, vault);
    uri.push_str("&file=");
    append_component(&mut uri, note_path);
    // The shared portable limit is checked before "open" becomes "klaxon-open".
    if uri.len() > 4096 + "klaxon-".len() {
        return Err("invalid-note");
    }
    Ok(uri)
}

#[cfg(test)]
mod tests {
    use super::obsidian_note_uri;

    #[test]
    fn encodes_unicode_and_delimiters_in_two_components() {
        assert_eq!(obsidian_note_uri("Wörk & 25%", "A !'()~/日本語#📝.MD"), Ok(
            "obsidian://klaxon-open?vault=W%C3%B6rk%20%26%2025%25&file=A%20!'()~%2F%E6%97%A5%E6%9C%AC%E8%AA%9E%23%F0%9F%93%9D.MD".into()
        ));
    }

    #[test]
    fn rejects_invalid_local_components_and_excessive_lengths() {
        for path in [
            "/x.md",
            "../x.md",
            "C:\\x.md",
            "A//x.md",
            "com2.md",
            "one\u{200f}.md",
            "bad?.md",
            "A. /x.md",
            "x.html",
        ] {
            assert!(obsidian_note_uri("Fixture", path).is_err(), "{path}");
        }
        for vault in ["", " A", "A ", "NUL", "COM1.log", "a/b", "x\u{2067}"] {
            assert!(obsidian_note_uri(vault, "x.md").is_err());
        }
        assert!(obsidian_note_uri(&"📝".repeat(65), "x.md").is_err());
        assert!(obsidian_note_uri("A", &("日".repeat(600) + ".md")).is_err());
        assert!(obsidian_note_uri("A", &("a".repeat(1022) + ".md")).is_err());
    }

    #[test]
    fn checks_the_portable_length_before_substituting_the_local_action() {
        let prefix = "obsidian://open?vault=A&file=";
        let path = "日".repeat(450) + &"a".repeat(4096 - prefix.len() - 450 * 9 - 3) + ".md";
        assert_eq!(obsidian_note_uri("A", &path).unwrap().len(), 4103);
        assert!(obsidian_note_uri("A", &format!("a{path}")).is_err());
    }
}
