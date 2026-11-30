//! Update checking against GitHub releases. Pure core up top —
//! host-testable, no network; the network fetch, streaming download, and
//! platform hand-off live below behind the two tauri commands.

use serde::Serialize;

use crate::error::{AppError, AppResult};

const RELEASES_URL: &str = "https://api.github.com/repos/willherr72/Klaxon/releases/latest";

#[derive(Debug, Clone, PartialEq)]
pub struct ReleaseAsset {
    pub name: String,
    pub url: String,
    pub size: u64,
    pub sha256: Option<[u8; 32]>,
}

#[derive(Debug, Clone)]
pub struct ReleaseInfo {
    pub tag: String,
    pub name: String,
    pub body: String,
    pub assets: Vec<ReleaseAsset>,
}

#[derive(Debug, Clone, Copy)]
// Each platform's build constructs only its own variant; the other is
// exercised by tests. Silence the per-target never-constructed lint.
#[allow(dead_code)]
pub enum Platform {
    WindowsX64,
    AndroidArm64,
}

fn parse_semver(s: &str) -> Option<(u64, u64, u64)> {
    let mut parts = s.strip_prefix('v').unwrap_or(s).split('.');
    let mut component = || {
        let raw = parts.next()?;
        if raw.is_empty()
            || (raw.len() > 1 && raw.starts_with('0'))
            || !raw.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        raw.parse::<u64>().ok()
    };
    let version = (component()?, component()?, component()?);
    parts.next().is_none().then_some(version)
}

/// True only when `latest_tag` is strictly newer than `current`.
/// Anything unparsable is "not newer" — never nag on garbage.
pub fn compare_versions(current: &str, latest_tag: &str) -> bool {
    match (parse_semver(current), parse_semver(latest_tag)) {
        (Some(c), Some(l)) => l > c,
        _ => false,
    }
}

pub fn parse_release(json: &str) -> Option<ReleaseInfo> {
    let v: serde_json::Value = serde_json::from_str(json).ok()?;
    let tag = v.get("tag_name")?.as_str()?.to_string();
    let name = v.get("name").and_then(|x| x.as_str()).unwrap_or(&tag).to_string();
    let body = v.get("body").and_then(|x| x.as_str()).unwrap_or_default().to_string();
    let mut assets = Vec::new();
    if let Some(list) = v.get("assets") {
        for asset in list.as_array()? {
            let sha256 = match asset.get("digest") {
                None | Some(serde_json::Value::Null) => None,
                Some(value) => {
                    let mut bytes = [0u8; 32];
                    hex::decode_to_slice(value.as_str()?.strip_prefix("sha256:")?, &mut bytes).ok()?;
                    Some(bytes)
                }
            };
            assets.push(ReleaseAsset {
                name: asset.get("name")?.as_str()?.to_owned(),
                url: asset.get("browser_download_url")?.as_str()?.to_owned(),
                size: asset.get("size")?.as_u64()?,
                sha256,
            });
        }
    }
    Some(ReleaseInfo { tag, name, body, assets })
}

/// Match the canonical artifact for the stable release being offered.
pub fn pick_asset(release: &ReleaseInfo, platform: Platform) -> Option<&ReleaseAsset> {
    let (major, minor, patch) = parse_semver(&release.tag)?;
    let version = format!("{major}.{minor}.{patch}");
    let name = match platform {
        Platform::WindowsX64 => format!("Klaxon_{version}_x64-setup.exe"),
        Platform::AndroidArm64 => format!("klaxon-{version}-arm64.apk"),
    };
    let mut matches = release.assets.iter().filter(|asset| asset.name == name);
    let asset = matches.next()?;
    (asset.size > 0 && matches.next().is_none()).then_some(asset)
}

mod download;

#[derive(Debug, Clone, Serialize)]
pub struct UpdateCheck {
    pub current: String,
    pub latest: String,
    pub release_name: String,
    pub notes_snippet: String,
    pub update_available: bool,
    pub asset_found: bool,
}

fn current_platform() -> Platform {
    #[cfg(target_os = "android")]
    {
        Platform::AndroidArm64
    }
    #[cfg(not(target_os = "android"))]
    {
        Platform::WindowsX64
    }
}

fn fetch_latest_release() -> AppResult<ReleaseInfo> {
    let agent = ureq::AgentBuilder::new()
        .timeout(std::time::Duration::from_secs(10))
        .build();
    let body = agent
        .get(RELEASES_URL)
        .set("User-Agent", concat!("Klaxon/", env!("CARGO_PKG_VERSION")))
        .set("Accept", "application/vnd.github+json")
        .call()
        .map_err(|e| AppError::Invalid(format!("release check: {e}")))?
        .into_string()
        .map_err(|e| AppError::Invalid(format!("release read: {e}")))?;
    parse_release(&body).ok_or_else(|| AppError::Invalid("release parse failed".into()))
}

fn truncate_notes(body: &str) -> String {
    let mut s: String = body.chars().take(400).collect();
    if body.chars().count() > 400 {
        s.push('…');
    }
    s
}

#[tauri::command]
pub async fn check_for_update() -> AppResult<UpdateCheck> {
    tauri::async_runtime::spawn_blocking(|| {
        let current = env!("CARGO_PKG_VERSION").to_string();
        let rel = fetch_latest_release()?;
        let update_available = compare_versions(&current, &rel.tag);
        let asset_found = pick_asset(&rel, current_platform()).is_some();
        Ok(UpdateCheck {
            current,
            latest: rel.tag.trim_start_matches('v').to_string(),
            release_name: rel.name,
            notes_snippet: truncate_notes(&rel.body),
            update_available,
            asset_found,
        })
    })
    .await
    .map_err(|e| AppError::Invalid(format!("check task: {e}")))?
}

#[tauri::command]
pub async fn download_and_install_update(app: tauri::AppHandle) -> AppResult<()> {
    use tauri::{Emitter, Manager};
    tauri::async_runtime::spawn_blocking(move || {
        // Re-resolve: never install from a stale cached URL.
        let rel = fetch_latest_release()?;
        if !compare_versions(env!("CARGO_PKG_VERSION"), &rel.tag) {
            return Err(AppError::Invalid("no newer release".into()));
        }
        let asset = pick_asset(&rel, current_platform())
            .ok_or_else(|| AppError::Invalid("no matching asset".into()))?
            .clone();

        let dir = app
            .path()
            .app_cache_dir()
            .map_err(|e| AppError::Invalid(format!("cache dir: {e}")))?
            .join("updates");
        std::fs::create_dir_all(&dir).map_err(|e| AppError::Invalid(format!("mkdir: {e}")))?;

        let agent = ureq::AgentBuilder::new()
            .timeout(std::time::Duration::from_secs(300))
            .build();
        let resp = agent
            .get(&asset.url)
            .set("User-Agent", concat!("Klaxon/", env!("CARGO_PKG_VERSION")))
            .call()
            .map_err(|e| AppError::Invalid(format!("download: {e}")))?;

        let dest = download::save(&dir, &asset, resp.into_reader(), |pct| {
            let _ = app.emit("update-download-progress", pct);
        })?;
        hand_off(&dest)
    })
    .await
    .map_err(|e| AppError::Invalid(format!("download task: {e}")))?
}

/// NSIS handles close-and-replace; the app keeps running until then.
#[cfg(not(target_os = "android"))]
fn hand_off(installer: &std::path::Path) -> AppResult<()> {
    std::process::Command::new(installer)
        .spawn()
        .map_err(|e| AppError::Invalid(format!("launch installer: {e}")))?;
    Ok(())
}

#[cfg(target_os = "android")]
fn hand_off(apk: &std::path::Path) -> AppResult<()> {
    install_apk(apk)
}

/// Classloader-JNI into UpdateInstaller — same pattern as
/// `os_alarms::call_kotlin_reconcile` (FindClass on native threads can't
/// see app classes).
#[cfg(target_os = "android")]
fn install_apk(apk: &std::path::Path) -> AppResult<()> {
    let ctx = ndk_context::android_context();
    let vm = unsafe { jni::JavaVM::from_raw(ctx.vm().cast()) }
        .map_err(|e| AppError::Invalid(format!("jvm: {e}")))?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|e| AppError::Invalid(format!("attach: {e}")))?;
    let context = unsafe { jni::objects::JObject::from_raw(ctx.context().cast()) };

    let loader = env
        .call_method(&context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
        .and_then(|v| v.l())
        .map_err(|e| AppError::Invalid(format!("classloader: {e}")))?;
    let name = env
        .new_string("com.klaxon.app.UpdateInstaller")
        .map_err(|e| AppError::Invalid(format!("jstring: {e}")))?;
    let class = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[(&name).into()],
        )
        .and_then(|v| v.l())
        .map_err(|e| AppError::Invalid(format!("loadClass: {e}")))?;

    let jpath = env
        .new_string(apk.to_string_lossy())
        .map_err(|e| AppError::Invalid(format!("jstring: {e}")))?;
    let ok = env
        .call_static_method(
            jni::objects::JClass::from(class),
            "install",
            "(Landroid/content/Context;Ljava/lang/String;)Z",
            &[(&context).into(), (&jpath).into()],
        )
        .and_then(|v| v.z())
        .map_err(|e| AppError::Invalid(format!("install call: {e}")))?;
    if ok {
        Ok(())
    } else {
        Err(AppError::Invalid("kotlin install reported failure".into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strictly_newer_versions_notify() {
        assert!(compare_versions("0.6.0", "v0.7.0"));
        assert!(compare_versions("0.6.9", "0.7.0"));
        assert!(compare_versions("0.7.0", "1.0.0"));
        assert!(!compare_versions("0.7.0", "v0.7.0"), "equal is not newer");
        assert!(!compare_versions("0.8.0", "v0.7.0"), "older never notifies");
        assert!(!compare_versions("0.7.0", "garbage"), "unparsable never notifies");
        assert!(!compare_versions("dev", "v9.9.9"), "unparsable current never notifies");
    }

    #[test]
    fn parses_real_release_json() {
        let json = r#"{
          "tag_name": "v0.7.0",
          "name": "v0.7.0 — Updates",
          "body": "notes here",
          "assets": [
            {"name": "klaxon-0.7.0-arm64.apk", "browser_download_url": "https://example.com/a.apk", "size": 42569345},
            {"name": "Klaxon_0.7.0_x64-setup.exe", "browser_download_url": "https://example.com/s.exe", "size": 7549360}
          ]
        }"#;
        let r = parse_release(json).unwrap();
        assert_eq!(r.tag, "v0.7.0");
        assert_eq!(r.name, "v0.7.0 — Updates");
        assert_eq!(r.assets.len(), 2);
        assert_eq!(r.assets[0].size, 42569345);
        assert!(parse_release("{}").is_none(), "missing tag_name is not a release");
        assert!(parse_release("not json").is_none());
    }

    #[test]
    fn rejects_ambiguous_or_unversioned_installers() {
        let asset = serde_json::json!({
            "name": "Klaxon_2.0.0_x64-setup.exe", "browser_download_url": "fixture", "size": 3
        });
        for names in [
            vec!["Klaxon-nightly_x64-setup.exe"],
            vec!["Klaxon_1.0.0_x64-setup.exe"],
            vec!["Klaxon_2.0.0_x64-setup.exe", "Klaxon_2.0.0_x64-setup.exe"],
        ] {
            let assets: Vec<_> = names.into_iter().map(|name| {
                let mut entry = asset.clone();
                entry["name"] = name.into();
                entry
            }).collect();
            let release = parse_release(&serde_json::json!({"tag_name":"v2.0.0","assets":assets}).to_string()).unwrap();
            assert!(pick_asset(&release, Platform::WindowsX64).is_none());
        }
        for tag in ["v2.0.0-rc.1", "vv2.0.0", "v2.0.00", "v2.0.0.1"] {
            assert!(!compare_versions("0.11.1", tag));
        }
    }

    #[test]
    fn newer_release_prefers_its_own_artifacts_on_both_platforms() {
        let installed = env!("CARGO_PKG_VERSION");
        let next_major = parse_semver(installed).unwrap().0 + 1;
        let target = format!("{next_major}.0.0");
        let release = parse_release(&serde_json::json!({
            "tag_name": format!("v{target}"),
            "assets": [
                { "name": format!("Klaxon_{installed}_x64-setup.exe"), "browser_download_url": "old-windows", "size": 3 },
                { "name": format!("klaxon-{installed}-arm64.apk"), "browser_download_url": "old-android", "size": 3 },
                { "name": format!("Klaxon_{target}_x64-setup.exe"), "browser_download_url": "new-windows", "size": 3 },
                { "name": format!("klaxon-{target}-arm64.apk"), "browser_download_url": "new-android", "size": 3 }
            ]
        }).to_string()).unwrap();
        for (platform, expected) in [(Platform::WindowsX64, "new-windows"), (Platform::AndroidArm64, "new-android")] {
            assert_eq!(pick_asset(&release, platform).unwrap().url, expected);
        }
    }

    #[test]
    fn notes_truncate_at_400_chars() {
        let long = "x".repeat(500);
        let t = truncate_notes(&long);
        assert_eq!(t.chars().count(), 401, "400 + ellipsis");
        assert!(t.ends_with('…'));
        assert_eq!(truncate_notes("short"), "short");
    }
}
