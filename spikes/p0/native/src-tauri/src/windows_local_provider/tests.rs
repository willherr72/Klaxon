use super::*;
use std::{
    fs,
    sync::atomic::{AtomicU64, Ordering},
    time::SystemTime,
};

const OWNER: &str = "test-owner";
const SUBJECT: &str = "test-session";
const INITIAL: &str = "inert-refresh-initial";
const SUCCESSOR: &str = "inert-refresh-next";
const NULL_ACK: &[u8] = br#"{"status":"success","value":null}"#;
const NO_SESSION: &[u8] = br#"{"status":"success","value":{"kind":"noSession"}}"#;

struct TestDirectory(PathBuf);

impl TestDirectory {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let index = NEXT.fetch_add(1, Ordering::Relaxed);
        let nonce = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = env::temp_dir().join(format!(
            "klaxon-p0-local-test-{}-{nonce}-{index}",
            std::process::id()
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn path(&self) -> PathBuf {
        self.0.join("packaged.bin")
    }
}

#[test]
fn requires_the_packaged_main_window_origin() {
    let allows = |label, url| crate::is_fixture_origin(label, &tauri::Url::parse(url).unwrap());
    assert!(allows("main", "http://tauri.localhost/index.html"));
    assert!(!allows("peer", "http://tauri.localhost/index.html"));
    for url in [
        "http://127.0.0.1:3210",
        "http://tauri.localhost:3210",
        "https://tauri.localhost",
        "http://tauri.localhost.example",
    ] {
        assert!(!allows("main", url));
    }
}

impl Drop for TestDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn bearer(subject: Value) -> String {
    bearer_with_issuer(subject, &format!("{}/components/auth", expected_origin()))
}

fn expected_origin() -> &'static str {
    #[cfg(feature = "p0-hosted-provider")]
    return env!("KLAXON_P0_HOSTED_ORIGIN");
    #[cfg(not(feature = "p0-hosted-provider"))]
    return "http://127.0.0.1:3210";
}

fn bearer_with_issuer(subject: Value, issuer: &str) -> String {
    bearer_at(subject, issuer, 4102444800)
}

fn bearer_at(subject: Value, issuer: &str, expiry: u64) -> String {
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"RS256","typ":"JWT"}"#);
    let claims = URL_SAFE_NO_PAD.encode(
        json!({"sub": subject, "aud": "convex-auth", "iat": 1700000000, "exp": expiry,
            "iss": issuer})
        .to_string(),
    );
    let signature = URL_SAFE_NO_PAD.encode(b"inert signature");
    format!("{header}.{claims}.{signature}")
}

#[test]
fn jwt_subject_requires_the_selected_provider_issuer() {
    let origin = expected_origin();
    let issuer = format!("{origin}/components/auth");
    assert_eq!(
        claims(&bearer_with_issuer(json!(SUBJECT), &issuer)).map(|claims| claims.sub),
        Ok(SUBJECT.to_owned())
    );
    for alternate in [
        format!("{issuer}/"),
        format!("{origin}/components/auth?other"),
        "https://other-fixture.convex.cloud/components/auth".to_owned(),
        "https://different-fixture.convex.cloud/components/auth".to_owned(),
        "http://127.0.0.1:3210/components/auth".to_owned(),
    ] {
        if alternate != issuer {
            assert_eq!(
                claims(&bearer_with_issuer(json!(SUBJECT), &alternate)).map(|claims| claims.sub),
                Err(UNAVAILABLE)
            );
        }
    }
}

fn response(status: Value, owner: &str, subject: Value, refresh: &str) -> Reply {
    token_response(status, owner, bearer(subject), refresh)
}

fn token_response(status: Value, owner: &str, access: String, refresh: &str) -> Reply {
    let mut value = status;
    value["tokens"] = json!({"accessToken": access, "userId": owner,
        "refreshToken": refresh, "refreshTokenExpiresAt": 4102444800000_i64});
    Ok((
        200,
        json!({"status": "success", "value": value, "logLines": []})
            .to_string()
            .into_bytes(),
    ))
}

#[test]
fn future_issued_bearer_is_never_persisted() {
    let dir = TestDirectory::new();
    let mut provider = Provider {
        now: || Ok(1699999999),
        ..Default::default()
    };
    assert_eq!(sign_in(&mut provider, &dir.path()), Err("clock-behind"));
    assert!(!dir.path().exists());
}

#[test]
fn expired_initial_bearer_is_never_accepted_or_persisted() {
    let dir = TestDirectory::new();
    let path = dir.path();
    let mut provider = Provider::default();
    let expired = bearer_at(
        json!(SUBJECT),
        &format!("{}/components/auth", expected_origin()),
        1700000100,
    );
    let result = provider.sign_in(
        &path,
        Some(OWNER),
        json!({"username":"inert-user", "password":"inert-password"}),
        |_| token_response(json!({"status":"complete"}), OWNER, expired, INITIAL),
    );
    assert!(result.is_err());
    assert!(!path.exists());
}

#[test]
fn cached_access_rotates_at_expiry_and_validates_the_successor_before_commit() {
    let dir = TestDirectory::new();
    let path = dir.path();
    let issuer = format!("{}/components/auth", expected_origin());
    let mut provider = Provider {
        now: || Ok(4102444799),
        ..Default::default()
    };
    sign_in(&mut provider, &path).unwrap();
    assert!(provider
        .access(&path, Some(OWNER), false, |_| panic!(
            "unexpired access made a request"
        ))
        .is_ok());

    provider.now = || Ok(4102444800);
    let fresh = bearer_at(json!(SUBJECT), &issuer, 4102444860);
    let rotated = provider
        .access(&path, Some(OWNER), false, |request| {
            assert_eq!(request, &refresh_request("auth:refreshSession", INITIAL));
            token_response(json!({"kind": "rotated"}), OWNER, fresh.clone(), SUCCESSOR)
        })
        .unwrap();
    assert!(rotated == fresh);
    let protected = fs::read(&path).unwrap();

    provider.now = || Ok(4102444860);
    let rejected = provider.access(&path, Some(OWNER), false, |request| {
        assert_eq!(request, &refresh_request("auth:refreshSession", SUCCESSOR));
        token_response(
            json!({"kind": "rotated"}),
            OWNER,
            fresh,
            "inert-expired-successor",
        )
    });
    assert!(matches!(rejected, Err(UNAVAILABLE)));
    assert!(provider.active.is_none());
    assert!(fs::read(&path).unwrap() == protected);
}

fn sign_in(provider: &mut Provider, path: &Path) -> Result<&'static str, &'static str> {
    provider.sign_in(path, Some(OWNER), json!({"username":"inert-test-input-a", "password":"inert-test-input-b"}), |request| {
        assert!(request == &json!({"path":"auth:signInWithUsernamePassword", "format":"convex_encoded_json",
            "args":[{"username":"inert-test-input-a", "password":"inert-test-input-b"}]}));
        response(json!({"status": "complete"}), OWNER, json!(SUBJECT), INITIAL)
    })
}

#[test]
fn local_data_requires_a_live_confirmed_binding_and_holds_the_session_lock() {
    let dir = TestDirectory::new();
    let path = dir.path();
    let mut provider = Provider::default();
    let checked = |provider: &Provider, owner: &str| {
        provider.with_confirmed_grant(&path, Some(owner), |_| {
            assert!(lock_slot(&path, Some(OWNER)).is_err());
            Ok(())
        })
    };
    assert!(checked(&provider, OWNER).is_err());
    sign_in(&mut provider, &path).unwrap();
    provider.now = || Ok(4102444801); // Access expiry doesn't invalidate the protected local grant.
    assert!(checked(&provider, OWNER).is_ok());
    assert!(checked(&Provider::default(), OWNER).is_err());
    assert!(checked(&provider, "different-owner").is_err());
    let slot = lock_slot(&path, Some(OWNER)).unwrap();
    slot.set_sign_out_state(SignOutState::Pending).unwrap();
    drop(slot);
    assert!(checked(&provider, OWNER).is_err());
    lock_slot(&path, Some(OWNER))
        .unwrap()
        .finish_sign_out()
        .unwrap();
    sign_in(&mut Provider::default(), &path).unwrap();
    assert!(checked(&provider, OWNER).is_err());
}

#[test]
fn standalone_requires_a_development_launch_with_every_fixture_input_absent() {
    let root = TestDirectory::new();
    let local = || Some(root.0.clone().into_os_string());
    let launch = |development: bool, values: [Option<&str>; 4]| {
        Launch::from_fields(
            development.then_some(DEVELOPMENT_LOOPBACK),
            values.map(|value| value.map(Into::into)),
            local(),
        )
    };
    let empty = [None; 4];
    assert!(launch(false, empty).is_err());
    let standalone = launch(true, empty).unwrap();
    assert!(standalone.profile.owner().is_none());
    assert!(standalone.credentials.is_none());
    let path = root.0.join("dev.klaxon.v2.development").join("session.bin");
    let local_origin = "http://127.0.0.1:3230";
    assert_eq!(standalone.profile.path(local_origin).unwrap(), path);
    assert_eq!(
        launch(true, empty)
            .unwrap()
            .profile
            .path(local_origin)
            .unwrap(),
        path
    );
    let all = [
        "klaxon-p0-session-aB12xZ",
        OWNER,
        "test-user",
        "test-password",
    ];
    for mask in 1..16 {
        let fields = std::array::from_fn(|i| (mask & (1 << i) != 0).then_some(all[i]));
        let selected = launch(true, fields);
        if mask == 3 || mask == 15 {
            let selected = selected.unwrap();
            assert_eq!(selected.profile.owner(), Some(OWNER));
            assert_eq!(selected.credentials.is_some(), mask == 15);
        } else {
            assert!(selected.is_err());
        }
    }
    for index in 0..4 {
        let mut fields = all.map(Some);
        fields[index] = Some(" ");
        assert!(launch(true, fields).is_err());
    }
    assert!(Launch::from_fields(
        Some(DEVELOPMENT_LOOPBACK),
        [None, None, None, None],
        Some("relative".into())
    )
    .is_err());
}

#[test]
fn pinned_standalone_rejects_every_launcher_selected_fixture_profile() {
    let root = TestDirectory::new();
    let fields = ["klaxon-p0-session-AbC123", OWNER, "synthetic", "synthetic"];
    for origin in [
        "https://first-synthetic.convex.cloud",
        "https://second-synthetic.convex.cloud",
    ] {
        for mask in 0..16 {
            let values = std::array::from_fn(|i| (mask & (1 << i) != 0).then(|| fields[i].into()));
            let launch = Launch::from_fields(Some(origin), values, Some(root.0.clone().into()));
            assert_eq!(launch.is_ok(), mask == 0, "fixture mask {mask}");
        }
    }
}

#[test]
fn standalone_origin_isolates_resume_and_pending_revocation() {
    let root = TestDirectory::new();
    let profile = Profile::Development {
        local_app_data: root.0.clone(),
    };
    let a = "https://first-synthetic.convex.cloud";
    let b = "https://second-synthetic.convex.cloud";
    let first = profile.path(a).unwrap();
    let second = profile.path(b).unwrap();
    assert_ne!(first.parent(), second.parent());
    assert_eq!(first, profile.path(a).unwrap());
    assert!(profile.path("https://../other").is_err());
    assert!(profile
        .path("https://First-synthetic.convex.cloud")
        .is_err());
    assert_eq!(
        standalone_entropy(DEVELOPMENT_LOOPBACK),
        b"dev.klaxon.v2.development/session-v1"
    );
    let copy = root.0.join("copied.bin");
    {
        let store = Slot::lock_with_context(&copy, standalone_entropy(a)).unwrap();
        store.seed(b"synthetic grant").unwrap();
    }
    assert!(Slot::lock_with_context(&copy, standalone_entropy(b))
        .unwrap()
        .read()
        .is_err());
    assert_eq!(
        Slot::lock_with_context(&copy, standalone_entropy(a))
            .unwrap()
            .read()
            .unwrap()
            .marker,
        b"synthetic grant"
    );
    let mut provider = Provider::default();
    provider
        .sign_in(&first, None, json!({}), |_| {
            response(json!({"status":"complete"}), OWNER, json!(SUBJECT), INITIAL)
        })
        .unwrap();
    provider.revoke(&first, None, |_| Err(RETRY)).unwrap_err();
    let mut fresh = Provider::default();
    assert_eq!(
        fresh.resume(&second, None, |_| panic!(
            "other origin refreshed or revoked"
        )),
        Err(SIGNED_OUT)
    );
    assert_eq!(
        fresh.revoke(&second, None, |_| panic!("other origin revoked")),
        Err(SIGNED_OUT)
    );
    assert!(first.with_extension("signout-pending").is_file());
    let mut retried = false;
    assert_eq!(
        fresh.resume(&profile.path(a).unwrap(), None, |request| {
            retried = true;
            assert_eq!(request, &refresh_request("auth:signOut", INITIAL));
            Err(RETRY)
        }),
        Err(RETRY)
    );
    assert!(retried);
}

#[test]
fn standalone_binds_the_returned_owner_across_resume_and_sign_out() {
    let dir = TestDirectory::new();
    let path = dir.path();
    let mut provider = Provider::default();
    let sign_in_as = |provider: &mut Provider, owner: &str| {
        provider.sign_in(
            &path,
            None,
            json!({"username":"test", "password":"test"}),
            |_| response(json!({"status":"complete"}), owner, json!(SUBJECT), INITIAL),
        )
    };
    let confirmed = |provider: &Provider| {
        provider.with_confirmed_grant(&path, None, |owner| Ok(owner.to_owned()))
    };
    assert!(confirmed(&provider).is_err());
    sign_in_as(&mut provider, OWNER).unwrap();
    assert_eq!(confirmed(&provider).unwrap(), OWNER);
    assert!(sign_in_as(&mut provider, "second-owner").is_err());
    assert!(Slot::lock_with_context(&path, ENTROPY)
        .unwrap()
        .read()
        .is_err());
    let mut restarted = Provider::default();
    assert!(confirmed(&restarted).is_err());
    for (owner, subject) in [("second-owner", SUBJECT), (OWNER, "wrong-session")] {
        assert!(restarted
            .resume(&path, None, |_| {
                response(json!({"kind":"rotated"}), owner, json!(subject), SUCCESSOR)
            })
            .is_err());
        assert!(confirmed(&restarted).is_err());
    }
    restarted
        .resume(&path, None, |_| {
            response(json!({"kind":"rotated"}), OWNER, json!(SUBJECT), SUCCESSOR)
        })
        .unwrap();
    assert_eq!(confirmed(&restarted).unwrap(), OWNER);
    let mut replies = [NULL_ACK, NO_SESSION].into_iter();
    restarted
        .revoke(&path, None, |_| Ok((200, replies.next().unwrap().to_vec())))
        .unwrap();
    assert!(confirmed(&restarted).is_err());
    sign_in_as(&mut restarted, "second-owner").unwrap();
    assert_eq!(confirmed(&restarted).unwrap(), "second-owner");
    assert!(confirmed(&provider).is_err());
    assert!(provider
        .revoke(&path, None, |_| panic!("revoked a replacement session"))
        .is_err());
    assert!(Provider::default()
        .revoke(&path, None, |_| panic!("revoked an unconfirmed session"))
        .is_err());
    assert!(provider
        .access(&path, None, false, |_| panic!("used replaced session"))
        .is_err());
}

#[test]
fn standalone_restart_retries_interrupted_sign_out_before_accepting_another_account() {
    let dir = TestDirectory::new();
    let path = dir.path();
    let sign_in = |provider: &mut Provider, owner: &str, refresh: &str| {
        provider.sign_in(&path, None, json!({}), |_| {
            response(json!({"status":"complete"}), owner, json!(SUBJECT), refresh)
        })
    };
    let mut first = Provider::default();
    sign_in(&mut first, OWNER, INITIAL).unwrap();
    assert_eq!(first.revoke(&path, None, |_| Err(RETRY)), Err(RETRY));
    drop(first);

    let saved = fs::read(&path).unwrap();
    let mut restarted = Provider::default();
    let mut attempted = false;
    assert_eq!(
        restarted.resume(&path, None, |request| {
            attempted = true;
            assert_eq!(request, &refresh_request("auth:signOut", INITIAL));
            assert!(lock_slot(&path, None).is_err());
            Err(RETRY)
        }),
        Err(RETRY)
    );
    assert!(attempted, "restart did not retry the pending sign-out");
    assert_eq!(fs::read(&path).unwrap(), saved);
    assert!(restarted
        .with_confirmed_grant(&path, None, |_| Ok(()))
        .is_err());
    assert!(restarted
        .sign_in(&path, None, json!({}), |_| panic!("replaced pending slot"))
        .is_err());

    let mut replies = [
        ("auth:signOut", NULL_ACK),
        ("auth:refreshSession", NO_SESSION),
    ]
    .into_iter();
    assert_eq!(
        restarted.resume(&path, None, |request| {
            let (method, reply) = replies.next().unwrap();
            assert_eq!(request, &refresh_request(method, INITIAL));
            assert!(lock_slot(&path, None).is_err());
            Ok((200, reply.to_vec()))
        }),
        Err(SIGNED_OUT)
    );
    assert!(replies.next().is_none());
    assert!(!path.exists());
    assert!(!path.with_extension("signout-pending").exists());
    assert!(restarted
        .with_confirmed_grant(&path, None, |_| Ok(()))
        .is_err());
    sign_in(&mut restarted, "new-owner", "new-refresh").unwrap();
    assert_eq!(
        restarted
            .with_confirmed_grant(&path, None, |owner| Ok(owner.to_owned()))
            .unwrap(),
        "new-owner"
    );
}

#[test]
fn standalone_restart_finishes_an_acknowledged_sign_out_without_another_provider_call() {
    let dir = TestDirectory::new();
    let path = dir.path();
    for removed in [false, true] {
        let mut first = Provider::default();
        first
            .sign_in(&path, None, json!({}), |_| {
                response(json!({"status":"complete"}), OWNER, json!(SUBJECT), INITIAL)
            })
            .unwrap();
        let slot = lock_slot(&path, None).unwrap();
        slot.set_sign_out_state(SignOutState::Acknowledged).unwrap();
        if removed {
            slot.remove().unwrap();
        }
        drop(slot);
        let mut restarted = Provider::default();
        assert_eq!(
            restarted.resume(&path, None, |_| panic!("repeated acknowledged sign-out")),
            Err(SIGNED_OUT)
        );
        assert!(!path.exists());
        assert!(!path.with_extension("signout-pending").exists());
    }
}

#[test]
fn standalone_preserves_unreadable_and_pending_slots_before_contacting_provider() {
    let dir = TestDirectory::new();
    let path = dir.path();
    let mut provider = Provider::default();
    fs::write(&path, b"unreadable").unwrap();
    for pending in [false, true] {
        if pending {
            lock_slot(&path, None)
                .unwrap()
                .set_sign_out_state(SignOutState::Pending)
                .unwrap();
        }
        assert!(provider
            .resume(&path, None, |_| panic!("refreshed blocked slot"))
            .is_err());
        assert!(provider
            .sign_in(&path, None, json!({}), |_| panic!("replaced blocked slot"))
            .is_err());
        assert!(provider
            .with_confirmed_grant(&path, None, |_| Ok(()))
            .is_err());
        assert_eq!(fs::read(&path).unwrap(), b"unreadable");
    }
}

#[test]
fn confines_the_slot_to_a_disposable_directory() {
    let root = TestDirectory::new();
    let run = "klaxon-p0-session-aB12xZ";
    assert!(slot_path(&root.0, run).is_none());
    fs::create_dir(root.0.join(run)).unwrap();
    assert_eq!(
        slot_path(&root.0, run),
        Some(root.0.join(run).join("packaged.bin"))
    );
    for invalid in [
        "klaxon-p0-session-12345",
        "klaxon-p0-session-1234567",
        "klaxon-p0-session-aB12éZ",
        "klaxon-p0-session-../abc",
        "../klaxon-p0-session-aB12xZ",
    ] {
        assert!(slot_path(&root.0, invalid).is_none());
    }
}

#[cfg(feature = "p0-hosted-provider")]
#[test]
fn hosted_slot_cannot_open_a_loopback_record() {
    let dir = TestDirectory::new();
    let path = dir.path();
    Slot::lock_with_context(&path, b"dev.klaxon.p0localprovider/session-v1/packaged")
        .unwrap()
        .seed(b"inert loopback record")
        .unwrap();
    assert!(lock_slot(&path, Some(OWNER)).unwrap().read().is_err());
}

#[test]
fn seeds_rotates_and_revokes_only_the_persisted_target_grant() {
    let dir = TestDirectory::new();
    let path = dir.path();
    let mut first = Provider::default();
    assert_eq!(sign_in(&mut first, &path), Ok("fixture-ready"));
    let ciphertext = fs::read(&path).unwrap();
    for input in [INITIAL, OWNER, SUBJECT, "inert-test-input-b"] {
        assert!(!ciphertext
            .windows(input.len())
            .any(|bytes| bytes == input.as_bytes()));
    }
    assert!(Slot::lock(&path).unwrap().read().is_err());
    assert_eq!(
        first.access(&path, Some(OWNER), false, |_| panic!(
            "cached access made a request"
        )),
        Ok(bearer(json!(SUBJECT)))
    );

    let mut second = Provider::default();
    assert_eq!(
        second.access(&path, Some(OWNER), false, |_| panic!(
            "cold access made a request"
        )),
        Err("signed-out")
    );
    assert_eq!(
        second.resume(&path, Some(OWNER), |request| {
            assert_eq!(request, &refresh_request("auth:refreshSession", INITIAL));
            response(json!({"kind": "rotated"}), OWNER, json!(SUBJECT), SUCCESSOR)
        }),
        Ok("authenticated")
    );
    assert_ne!(fs::read(&path).unwrap(), ciphertext);
    let latest = "inert-refresh-forced";
    assert_eq!(
        second.access(&path, Some(OWNER), true, |request| {
            assert_eq!(request, &refresh_request("auth:refreshSession", SUCCESSOR));
            response(json!({"kind": "rotated"}), OWNER, json!(SUBJECT), latest)
        }),
        Ok(bearer(json!(SUBJECT)))
    );

    let mut calls = [
        ("auth:signOut", NULL_ACK),
        ("auth:refreshSession", NO_SESSION),
    ]
    .into_iter();
    assert_eq!(
        second.revoke(&path, Some(OWNER), |request| {
            let (mutation, reply) = calls.next().expect("unexpected mutation");
            assert_eq!(request, &refresh_request(mutation, latest));
            Ok((200, reply.to_vec()))
        }),
        Ok("revoked")
    );
    assert!(calls.next().is_none());
    assert!(!path.exists());
    assert!(second.active.is_none());
    assert_eq!(
        first.access(&path, Some(OWNER), false, |_| panic!(
            "revoked access made a request"
        )),
        Err("signed-out")
    );
}

#[test]
fn rejects_owner_subject_and_rotation_mismatches_without_writing() {
    let dir = TestDirectory::new();
    let path = dir.path();
    let mut provider = Provider::default();
    for (owner, subject) in [
        ("other-owner", json!(SUBJECT)),
        (OWNER, json!(42)),
        (OWNER, json!(" ")),
    ] {
        assert!(provider
            .sign_in(
                &path,
                Some(OWNER),
                json!({"username":"inert-test-input-a", "password":"inert-test-input-b"}),
                |_| { response(json!({"status": "complete"}), owner, subject, INITIAL) }
            )
            .is_err());
        assert!(!path.exists());
    }
    assert_eq!(sign_in(&mut provider, &path), Ok("fixture-ready"));
    let ciphertext = fs::read(&path).unwrap();
    for (owner, subject, refresh) in [
        ("other-owner", SUBJECT, SUCCESSOR),
        (OWNER, "other-session", SUCCESSOR),
        (OWNER, SUBJECT, INITIAL),
    ] {
        assert!(provider
            .resume(&path, Some(OWNER), |_| {
                response(json!({"kind": "rotated"}), owner, json!(subject), refresh)
            })
            .is_err());
        assert_eq!(fs::read(&path).unwrap(), ciphertext);
        assert!(provider.active.is_none());
    }
}

#[test]
fn pending_revocation_retries_the_same_grant_until_explicit_null() {
    let dir = TestDirectory::new();
    let path = dir.path();
    let mut provider = Provider::default();
    assert_eq!(sign_in(&mut provider, &path), Ok("fixture-ready"));
    let ciphertext = fs::read(&path).unwrap();
    assert_eq!(
        provider.revoke(&path, Some(OWNER), |_| Ok((
            200,
            br#"{"status":"success"}"#.to_vec()
        ))),
        Err("retry-required")
    );
    assert_eq!(fs::read(&path).unwrap(), ciphertext);
    assert_eq!(
        provider.resume(&path, Some(OWNER), |_| panic!("pending revoke refreshed")),
        Err("retry-required")
    );
    let mut calls = [("auth:signOut", NULL_ACK), ("auth:refreshSession", b"{}")].into_iter();
    assert_eq!(
        provider.revoke(&path, Some(OWNER), |request| {
            let (mutation, reply) = calls.next().expect("unexpected mutation");
            assert_eq!(request, &refresh_request(mutation, INITIAL));
            Ok((200, reply.to_vec()))
        }),
        Err("retry-required")
    );
    assert!(calls.next().is_none());
    assert_eq!(fs::read(&path).unwrap(), ciphertext);
    let mut calls = [
        ("auth:signOut", NULL_ACK),
        ("auth:refreshSession", NO_SESSION),
    ]
    .into_iter();
    assert_eq!(
        provider.revoke(&path, Some(OWNER), |request| {
            let (mutation, reply) = calls.next().expect("unexpected mutation");
            assert_eq!(request, &refresh_request(mutation, INITIAL));
            Ok((200, reply.to_vec()))
        }),
        Ok("revoked")
    );
    assert!(calls.next().is_none());
}
