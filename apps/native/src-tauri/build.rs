#[cfg(any(feature = "p0-hosted-provider", feature = "android-pinned-provider", feature = "linux-owner-session", feature = "windows-owner-session", feature = "android-owner-session"))]
#[path = "../../../spikes/p0/native/src-tauri/src/hosted_origin.rs"]
mod hosted_origin;

fn main() {
    #[cfg(any(feature = "linux-owner-session", feature = "windows-owner-session", feature = "android-owner-session"))]
    {
        let platforms = [
            (cfg!(feature = "android-owner-session"), "android"),
            (cfg!(feature = "windows-owner-session"), "windows"),
            (cfg!(feature = "linux-owner-session"), "linux"),
        ];
        let mut selected = platforms.iter().filter(|(enabled, _)| *enabled);
        let target = selected.next().unwrap().1;
        assert!(selected.next().is_none(), "Select one owner-session platform.");
        assert_eq!(std::env::var("CARGO_CFG_TARGET_OS").as_deref(), Ok(target), "Owner session feature must match its platform");
        assert!(!cfg!(any(feature = "p0-local-provider", feature = "android-development")), "Owner session cannot be combined with Development features");
        println!("cargo:rerun-if-env-changed=KLAXON_PLANNER_ORIGIN");
        let origin = std::env::var("KLAXON_PLANNER_ORIGIN").unwrap_or_default();
        let slug = hosted_origin::deployment_slug(&origin)
            .filter(|value| value.len() <= 63)
            .expect("KLAXON_PLANNER_ORIGIN requires a canonical HTTPS Convex deployment origin");
        println!("cargo:rustc-env=KLAXON_PLANNER_ORIGIN={origin}");
        println!("cargo:rerun-if-env-changed=KLAXON_PLANNER_SIDE_BY_SIDE");
        let side_by_side = match std::env::var("KLAXON_PLANNER_SIDE_BY_SIDE").as_deref() {
            Ok("1") => true,
            Ok("0") | Err(std::env::VarError::NotPresent) => false,
            _ => panic!("KLAXON_PLANNER_SIDE_BY_SIDE must be 0 or 1"),
        };
        println!("cargo:rustc-env=KLAXON_PLANNER_SIDE_BY_SIDE={side_by_side}");
        if target == "linux" {
            assert!(side_by_side, "Linux requires the Planner application identity");
            println!("cargo:rustc-env=KLAXON_LINUX_LINK_PREFIX=klaxon-planner-{slug}://task/");
        }
        if target == "windows" {
            let (identifier, scheme, session_dir) = if side_by_side {
                ("com.klaxon.planner".to_owned(), "klaxon-planner", format!("owner-session-for-{slug}"))
            } else {
                (format!("dev.klaxon.v2.candidate.{slug}"), "klaxon-v2", "owner-session".to_owned())
            };
            println!("cargo:rustc-env=KLAXON_WINDOWS_OWNER_IDENTIFIER={identifier}");
            println!("cargo:rustc-env=KLAXON_WINDOWS_OWNER_LINK_PREFIX={scheme}-{slug}://task/");
            println!("cargo:rustc-env=KLAXON_WINDOWS_OWNER_SESSION_DIR={session_dir}");
        }
    }
    #[cfg(any(feature = "p0-hosted-provider", feature = "android-pinned-provider"))]
    {
        let android = cfg!(feature = "android-pinned-provider");
        assert_eq!(
            std::env::var("CARGO_CFG_TARGET_OS").as_deref(),
            Ok(if android { "android" } else { "windows" }),
            "Pinned planner feature must match its platform"
        );
        let input = if android { "KLAXON_ANDROID_DEVELOPMENT_ORIGIN" } else { "KLAXON_WINDOWS_DEVELOPMENT_ORIGIN" };
        if android {
            println!("cargo:rerun-if-env-changed=KLAXON_ANDROID_FIXTURE_OWNER");
            assert!(std::env::var_os("KLAXON_ANDROID_FIXTURE_OWNER").is_none(), "Pinned Android requires interactive sign-in");
        }
        println!("cargo:rerun-if-env-changed={input}");
        let origin = std::env::var(input).unwrap_or_default();
        let slug = hosted_origin::deployment_slug(&origin)
            .filter(|value| value.len() <= 63)
            .expect("Expected a canonical Development HTTPS Convex deployment origin");
        // Both the shared P0 provider and the v2 shell consume the validated build input.
        println!("cargo:rustc-env=KLAXON_P0_HOSTED_ORIGIN={origin}");
        if !android {
            println!("cargo:rustc-env=KLAXON_WINDOWS_DEVELOPMENT_IDENTIFIER=dev.klaxon.v2.development.{slug}");
        }
    }
    println!("cargo:rerun-if-changed=../../web/dist");
    println!("cargo:rerun-if-changed=icons");
    tauri_build::build();
    if std::env::var("TARGET").as_deref() == Ok("aarch64-linux-android") {
        // NDK r27 defaults to 4 KiB alignment. Support Android's 16 KiB pages too.
        println!("cargo:rustc-link-arg-cdylib=-Wl,-z,max-page-size=16384");
        println!("cargo:rustc-link-arg-cdylib=-Wl,-z,common-page-size=16384");
    }
    if std::env::var("TARGET").is_ok_and(|target| target.ends_with("-windows-msvc")) {
        // Native test windows need the same Common Controls version as the Tauri executable.
        for kind in ["tests", "examples"] {
            println!("cargo:rustc-link-arg-{kind}=/MANIFEST:EMBED");
            println!("cargo:rustc-link-arg-{kind}=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'");
        }
    }
}
