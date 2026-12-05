use serde::{Deserialize, Serialize};

pub(super) const MAX_INPUT_BYTES: usize = 4096;
pub(super) const UNAVAILABLE: &str = "unavailable";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Credentials {
    pub username: String,
    pub password: String,
}

pub(super) fn entered_credentials(bytes: &[u8]) -> Result<Credentials, &'static str> {
    if bytes.len() > MAX_INPUT_BYTES
        || bytes.iter().find(|byte| !byte.is_ascii_whitespace()) != Some(&b'{')
    {
        return Err(UNAVAILABLE);
    }
    let entered: Credentials = serde_json::from_slice(bytes).map_err(|_| UNAVAILABLE)?;
    if entered.username.trim().is_empty() || entered.password.trim().is_empty() {
        return Err(UNAVAILABLE);
    }
    Ok(entered)
}

pub(super) fn renderer_reply(
    command: &str,
    mut fields: Vec<String>,
) -> Result<String, &'static str> {
    match (command, fields.as_mut_slice()) {
        ("resume", [status]) if status == "signed-out" => Ok(std::mem::take(status)),
        (_, [status]) if status == "retry-required" => Err("retry-required"),
        // A refresh or resume that never reached the server spent no token.
        (_, [status]) if status == "offline" => Err("offline"),
        (_, [status]) if status == "signed-out" => Err("signed-out"),
        ("resume" | "signInEntered", [status]) if status == "authenticated" => {
            Ok(std::mem::take(status))
        }
        ("revoke", [status]) if status == "revoked" => Ok(std::mem::take(status)),
        ("sessionOwner", [tag, owner]) if tag == "owner" && !owner.trim().is_empty() => {
            Ok(std::mem::take(owner))
        }
        ("access" | "refreshAccess", [tag, token])
            if tag == "access" && !token.trim().is_empty() =>
        {
            Ok(std::mem::take(token))
        }
        _ => Err(UNAVAILABLE),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_entered_credentials_in_a_bounded_object() {
        let credentials = entered_credentials(br#"{"username":"owner","password":" a "}"#).unwrap();
        assert_eq!(credentials.username, "owner");
        assert_eq!(credentials.password, " a ");
        for invalid in [
            br#"{"username":"owner","password":"p","owner":null}"#.as_slice(),
            br#"["owner","p"]"#,
            br#"{"username":" ","password":"p"}"#,
            br#"{"username":"a","password":"b","username":"c"}"#,
        ] {
            assert!(entered_credentials(invalid).is_err());
        }
        let oversized = format!(r#"{{"username":"a","password":"{}"}}"#, "x".repeat(4096));
        assert!(entered_credentials(oversized.as_bytes()).is_err());
    }

    fn fields(parts: &[&str]) -> Vec<String> {
        parts.iter().map(|part| (*part).to_owned()).collect()
    }

    #[test]
    fn renderer_receives_only_the_success_shape_for_its_command() {
        assert_eq!(
            renderer_reply("resume", fields(&["signed-out"])).as_deref(),
            Ok("signed-out")
        );
        assert_eq!(
            renderer_reply("signInEntered", fields(&["authenticated"])).as_deref(),
            Ok("authenticated")
        );
        assert_eq!(
            renderer_reply("sessionOwner", fields(&["owner", "new-owner"])).as_deref(),
            Ok("new-owner")
        );
        assert_eq!(
            renderer_reply("refreshAccess", fields(&["access", "bearer"])).as_deref(),
            Ok("bearer")
        );
        assert_eq!(
            renderer_reply("revoke", fields(&["revoked"])).as_deref(),
            Ok("revoked")
        );
        for command in [
            "signInEntered",
            "sessionOwner",
            "resume",
            "access",
            "refreshAccess",
            "revoke",
        ] {
            for invalid in [
                &["grant", "bearer", "private", "owner"][..],
                &["provider details"],
                &["retry-required", "private"],
            ] {
                assert_eq!(renderer_reply(command, fields(invalid)), Err("unavailable"));
            }
            assert_eq!(
                renderer_reply(command, fields(&["retry-required"])),
                Err("retry-required")
            );
            assert_eq!(
                renderer_reply(command, fields(&["offline"])),
                Err("offline")
            );
            assert_eq!(
                renderer_reply(command, fields(&["offline", "private"])),
                Err("unavailable")
            );
        }
        assert_eq!(
            renderer_reply("sessionOwner", fields(&["access", "bearer"])),
            Err("unavailable")
        );
        assert_eq!(
            renderer_reply("sessionOwner", fields(&["owner", " "])),
            Err("unavailable")
        );
        assert_eq!(
            renderer_reply("access", fields(&["signed-out"])),
            Err("signed-out")
        );
    }
}
