use super::*;
use std::{
    env, fs,
    os::unix::fs::{symlink, DirBuilderExt, PermissionsExt},
    process::Command,
    time::{Duration, Instant},
};

const OP: &str = "ba677105-ec52-41ed-9f40-74cdcb03af4b";
const ID: &str = "c7ad13a6-53fe-4aa3-a426-e651160ab2e9";

pub(super) struct Temp(pub(super) PathBuf);

impl Temp {
    pub(super) fn new() -> Self {
        let path = env::temp_dir().join(format!(
            "klaxon-linux-{}",
            URL_SAFE_NO_PAD.encode(keyring::random::<16>().unwrap()),
        ));
        fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
        Self(path)
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn empty_resume_is_read_only_and_rejects_symlinked_directories() {
    let home = Temp::new();
    let data = home.0.join("data");
    assert_eq!(session_path(&data, false), Err(SIGNED_OUT));
    assert!(!data.exists());
    symlink(&home.0, &data).unwrap();
    assert_eq!(session_path(&data, true), Err(UNAVAILABLE));
    fs::remove_file(&data).unwrap();
    fs::create_dir(&data).unwrap();
    fs::set_permissions(&data, fs::Permissions::from_mode(0o775)).unwrap();
    assert_eq!(session_path(&data, false), Err(SIGNED_OUT));
    let path = session_path(&data, true).unwrap();
    assert_eq!(data.metadata().unwrap().permissions().mode() & 0o777, 0o700);
    let dir = path.parent().unwrap();
    assert_eq!(dir.metadata().unwrap().permissions().mode() & 0o777, 0o700);
    fs::remove_dir(dir).unwrap();
    symlink(&home.0, dir).unwrap();
    assert_eq!(session_path(&data, true), Err(UNAVAILABLE));
    assert!(matches_issuer(&format!("{ORIGIN}/components/auth")));
    assert!(!matches_issuer("https://other.invalid/components/auth"));
}

fn scope() -> Value {
    json!({"userId":"synthetic-owner","workspaceId":"workspace","workspacePublicId":"public-workspace"})
}

fn entry(body: &str) -> Value {
    json!({"operationId":OP, "publicId":ID, "body":body})
}

fn reply(mut value: Value, refresh: &str) -> Reply {
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"RS256"}"#);
    let claims = URL_SAFE_NO_PAD.encode(json!({
        "sub":"synthetic-subject", "aud":"convex-auth", "iss":format!("{ORIGIN}/components/auth"),
        "iat":1, "exp":20
    }).to_string());
    value["tokens"] = json!({
        "userId":"synthetic-owner", "accessToken":format!("{header}.{claims}.YQ"),
        "refreshToken":refresh, "refreshTokenExpiresAt":4102444800000_i64
    });
    Ok((
        200,
        json!({"status":"success","value":value})
            .to_string()
            .into_bytes(),
    ))
}

fn sign_in(provider: &mut Provider, path: &Path) {
    assert_eq!(
        entered_sign_in(
            provider,
            "who".into(),
            "synthetic-password".into(),
            || Ok(path.to_owned()),
            |req| {
                assert_eq!(
                    req["args"],
                    json!([{"username":"who","password":"synthetic-password"}])
                );
                reply(json!({"status":"complete"}), "synthetic-refresh")
            }
        ),
        Ok("authenticated")
    );
}

fn read(provider: &Provider, path: &Path, scope: Value) -> Result<Value, &'static str> {
    capture::with_scope(provider, path, scope, Ok(Value::Null), |pending| {
        Ok(json!(pending.read()?))
    })
}

fn exercise_private_profile(home: &Path) {
    let data = home.join("planner");
    let path = session_path(&data, true).unwrap();
    let capture = path.with_file_name(store::CAPTURE);
    let mut provider = Provider {
        now: || Ok(10),
        ..Default::default()
    };
    sign_in(&mut provider, &path);
    assert!(provider
        .access(&path, None, false, |_| unreachable!())
        .is_ok());
    let initial = fs::read(&path).unwrap();
    assert!(!initial
        .windows(b"synthetic".len())
        .any(|s| s == b"synthetic"));
    assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(
        entered_sign_in(
            &mut provider,
            "other".into(),
            "pw".into(),
            || Ok(path.clone()),
            |_| unreachable!()
        ),
        Err(UNAVAILABLE)
    );
    assert_eq!(
        provider.access(&path, None, false, |_| unreachable!()),
        Err(SIGNED_OUT)
    );
    assert_eq!(
        provider.resume(&path, None, |req| {
            assert_eq!(
                req,
                &refresh_request("auth:refreshSession", "synthetic-refresh")
            );
            reply(json!({"kind":"rotated"}), "successor")
        }),
        Ok("authenticated")
    );
    assert_ne!(initial, fs::read(&path).unwrap());

    // Capture after bearer expiry still works without any provider traffic.
    provider.now = || Ok(25);
    let saved = entry("synthetic secret note");
    let save = |scope, entry| {
        capture::with_scope(&provider, &path, scope, Err(UNAVAILABLE), |pending| {
            pending.save(entry)
        })
    };
    let clear = |scope, op| {
        capture::with_scope(&provider, &path, scope, Ok(()), |pending| pending.clear(op))
    };
    for bad in [
        entry(" \n\u{feff}"),
        entry(&"📝".repeat(16_385)),
        json!([OP, ID, "body"]),
    ] {
        assert_eq!(save(scope(), bad), Err(UNAVAILABLE));
    }
    assert_eq!(save(scope(), saved.clone()), Ok(()));
    assert_eq!(save(scope(), saved.clone()), Ok(()));
    assert_eq!(
        save(scope(), entry("different")),
        Err("pending-capture-exists")
    );
    let encrypted = fs::read(&capture).unwrap();
    for field in ["synthetic", "workspace", OP] {
        assert!(!encrypted
            .windows(field.len())
            .any(|s| s == field.as_bytes()));
    }
    for field in ["userId", "workspaceId", "workspacePublicId"] {
        let mut other = scope();
        other[field] = json!("other");
        assert_eq!(read(&provider, &path, other.clone()), Ok(Value::Null));
        assert!(save(other.clone(), saved.clone()).is_err());
        clear(other, json!(OP)).unwrap();
    }
    clear(scope(), json!(ID)).unwrap();
    assert_eq!(read(&provider, &path, scope()), Ok(saved.clone()));
    fs::write(&capture, b"corrupt").unwrap();
    assert_eq!(read(&provider, &path, scope()), Err(UNAVAILABLE));
    assert!(save(scope(), saved.clone()).is_err());
    assert!(clear(scope(), json!(OP)).is_err());
    fs::copy(&path, &capture).unwrap();
    assert_eq!(read(&provider, &path, scope()), Err(UNAVAILABLE));
    fs::write(&capture, &encrypted).unwrap();

    {
        let book = AlertBook::open(&path).unwrap();
        assert_eq!(book.owner(), "synthetic-owner");
        assert!(lock_slot(&path, None).is_err());
        book.write(b"secret reminder").unwrap();
    }
    assert_eq!(
        AlertBook::open(&path).unwrap().read().unwrap().unwrap(),
        b"secret reminder"
    );
    assert_eq!(provider.revoke(&path, None, |_| Err(RETRY)), Err(RETRY));
    assert!(matches!(AlertBook::open(&path), Err(SIGNED_OUT)));
    let mut restarted = Provider {
        now: || Ok(10),
        ..Default::default()
    };
    assert_eq!(
        restarted.resume(&path, None, |req| {
            assert_eq!(req["args"], json!([{"refreshToken":"successor"}]));
            match req["path"].as_str().unwrap() {
                "auth:signOut" => Ok((200, br#"{"status":"success","value":null}"#.to_vec())),
                "auth:refreshSession" => Ok((
                    200,
                    br#"{"status":"success","value":{"kind":"noSession"}}"#.to_vec(),
                )),
                _ => unreachable!(),
            }
        }),
        Err(SIGNED_OUT)
    );
    assert!(!path.exists());
    assert!(!path.with_file_name(ALERTS).exists());
    sign_in(&mut restarted, &path);
    assert_eq!(read(&restarted, &path, scope()), Ok(saved));
    capture::with_scope(&restarted, &path, scope(), Ok(()), |pending| {
        pending.clear(json!(OP))
    })
    .unwrap();
    assert!(!capture.exists());

    // Only the newly signed-in binding may access local data, even for the same owner.
    fs::write(&path, initial).unwrap();
    assert_eq!(read(&restarted, &path, scope()), Err(UNAVAILABLE));
    let reference = path.with_file_name("profile.ref");
    fs::write(&reference, [0_u8; 16]).unwrap();
    assert!(lock_slot(&path, None).is_err());
    assert_eq!(fs::read(&reference).unwrap(), [0; 16]);
}

// Run with: cargo test --features linux-owner-session --lib private_keyring -- --ignored
#[test]
#[ignore = "requires dbus-run-session and gnome-keyring-daemon"]
fn private_keyring() {
    const CHILD: &str = "KLAXON_PRIVATE_TEST_HOME";
    if let Some(home) = env::var_os(CHILD) {
        let home = PathBuf::from(home);
        assert_eq!(env::var_os("HOME").as_deref(), Some(home.as_os_str()));
        assert_eq!(
            env::var_os("XDG_RUNTIME_DIR").as_deref(),
            Some(home.as_os_str())
        );
        // The daemon can fork and return before it creates the login keyring.
        let keyring = home.join(".local/share/keyrings/login.keyring");
        let deadline = Instant::now() + Duration::from_secs(5);
        while !keyring.is_file() {
            assert!(
                Instant::now() < deadline,
                "private login keyring did not appear"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        exercise_private_profile(&home);
        return;
    }
    let home = Temp::new();
    let status = Command::new("dbus-run-session")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", &home.0)
        .env("XDG_RUNTIME_DIR", &home.0)
        .env(CHILD, &home.0)
        .args([
            "--",
            "sh",
            "-ec",
            r#"
            printf synthetic | gnome-keyring-daemon --unlock --components=secrets >/dev/null
            exec "$1" --ignored --exact linux_session::tests::private_keyring
        "#,
            "private-keyring",
        ])
        .arg(env::current_exe().unwrap())
        .status()
        .unwrap();
    assert!(status.success());
}
