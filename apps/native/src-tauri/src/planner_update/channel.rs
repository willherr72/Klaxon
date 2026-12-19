//! Only the public, side-by-side Planner channel participates. GitHub's /latest
//! is deliberately reserved for the legacy app.
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::time::Duration;

const RELEASES: &str = "https://api.github.com/repos/willherr72/Klaxon/releases?per_page=30";
const DOWNLOAD: &str = "https://github.com/willherr72/Klaxon/releases/download";
const MANIFEST: &str = "release-manifest.json";
const PACKAGE: &str = "com.klaxon.planner";
const CERTIFICATE: &str = "d2464b90aecb56ac935fb44bad67a8388c618f8ef906996a20cde0f57ebc0fe5";

#[path = "../../../../../spikes/p0/native/src-tauri/src/provider_tls.rs"]
mod provider_tls;

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    state: String,
    size: u64,
    digest: Option<String>,
}

#[derive(Serialize, PartialEq, Debug)]
pub(crate) struct Update {
    pub version: String,
    pub size: u64,
    #[serde(rename = "appImage", skip_serializing_if = "Option::is_none")]
    pub(super) app_image: Option<bool>,
    #[serde(skip)]
    pub file: String,
    #[serde(skip)]
    pub sha256: String,
    #[serde(skip)]
    tag: String,
}

fn planner_version(tag: &str) -> Option<(Version, u64)> {
    let (version, sequence) = tag.strip_prefix('v')?.split_once("-planner.")?;
    let version = Version::parse(version).ok()?;
    let n = sequence.parse::<u64>().ok()?;
    (version.pre.is_empty() && version.build.is_empty() && n > 0 && n.to_string() == sequence)
        .then_some((version, n))
}

fn latest<'a>(
    releases: &'a [Release],
    current: &str,
) -> Result<Option<(&'a Release, String)>, &'static str> {
    let current = Version::parse(current).map_err(|_| "verify")?;
    let (release, (version, _)) = releases
        .iter()
        .filter(|r| !r.draft && r.prerelease)
        .filter_map(|r| Some((r, planner_version(&r.tag_name)?)))
        .max_by(|a, b| a.1.cmp(&b.1))
        .ok_or("verify")?;
    Ok((version > current).then(|| (release, version.to_string())))
}

impl Release {
    fn asset(&self, name: &str, limit: u64) -> Result<(u64, &str), &'static str> {
        let mut matches = self.assets.iter().filter(|a| a.name == name);
        let asset = matches.next().ok_or("verify")?;
        let hash = asset
            .digest
            .as_deref()
            .and_then(|s| s.strip_prefix("sha256:"))
            .ok_or("verify")?;
        if matches.next().is_some()
            || asset.state != "uploaded"
            || !(1..=limit).contains(&asset.size)
            || hash.len() != 64
            || !hash.bytes().all(|c| c.is_ascii_hexdigit())
        {
            return Err("verify");
        }
        Ok((asset.size, hash))
    }

    fn validate(
        &self,
        version: String,
        origin: &str,
        platform: &str,
        bytes: &[u8],
    ) -> Result<Update, &'static str> {
        let (length, digest) = self.asset(MANIFEST, 64 * 1024)?;
        if length != bytes.len() as u64 || digest != format!("{:x}", Sha256::digest(bytes)) {
            return Err("verify");
        }
        let manifest: Value = serde_json::from_slice(bytes).map_err(|_| "verify")?;
        if manifest["schemaVersion"] != 1
            || manifest["distribution"] != "side-by-side"
            || manifest["origin"] != origin
            || manifest["tag"] != self.tag_name
            || manifest["version"] != version
        {
            return Err("verify");
        }
        let mut matches = manifest["assets"]
            .as_array()
            .ok_or("verify")?
            .iter()
            .filter(|a| a["platform"] == platform);
        let entry = matches.next().ok_or("verify")?;
        let file = match platform {
            "windows" if entry["identifier"] == PACKAGE => {
                format!("Klaxon_{version}_x64-setup.exe")
            }
            "android"
                if entry["applicationId"] == PACKAGE
                    && entry["abi"] == "arm64-v8a"
                    && entry["certificateSha256"] == CERTIFICATE =>
            {
                format!("klaxon-{version}-arm64.apk")
            }
            "linux-arch" | "linux-appimage"
                if entry["identifier"] == PACKAGE && entry["arch"] == "x86_64" =>
            {
                if platform == "linux-appimage" {
                    format!("Klaxon_Planner_{version}_amd64.AppImage")
                } else {
                    format!("klaxon-planner-{version}-1-x86_64.pkg.tar.zst")
                }
            }
            _ => return Err("verify"),
        };
        let limit_mb = if platform == "linux-appimage" {
            384
        } else {
            128
        };
        let (size, sha256) = self.asset(&file, limit_mb * 1024 * 1024)?;
        if matches.next().is_some()
            || entry["file"] != file
            || entry["size"] != size
            || entry["sha256"] != sha256
        {
            return Err("verify");
        }
        Ok(Update {
            version,
            size,
            file,
            app_image: platform
                .starts_with("linux-")
                .then_some(platform == "linux-appimage"),
            sha256: sha256.into(),
            tag: self.tag_name.clone(),
        })
    }
}

pub(super) fn client() -> Result<reqwest::Client, &'static str> {
    let redirects = reqwest::redirect::Policy::custom(|attempt| {
        let url = attempt.url();
        if attempt.previous().len() < 4
            && url.scheme() == "https"
            && url.port().is_none()
            && matches!(
                url.host_str(),
                Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com")
            )
        {
            attempt.follow()
        } else {
            attempt.stop()
        }
    });
    provider_tls::configure(reqwest::Client::builder())
        .map_err(|_| "network")?
        .https_only(true)
        .redirect(redirects)
        .user_agent(concat!("Klaxon-Planner/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|_| "network")
}

async fn metadata(request: reqwest::RequestBuilder, limit: usize) -> Result<Vec<u8>, &'static str> {
    let mut response = request.send().await.map_err(|_| "network")?;
    if response.status() != 200 {
        return Err("network");
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "network")? {
        if chunk.len() > limit - data.len() {
            return Err("verify");
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

pub(super) async fn check(
    client: &reqwest::Client,
    current: &str,
    origin: &str,
    platform: &str,
) -> Result<Option<Update>, &'static str> {
    let data = metadata(client.get(RELEASES), 4 * 1024 * 1024).await?;
    let releases: Vec<Release> = serde_json::from_slice(&data).map_err(|_| "verify")?;
    let Some((release, version)) = latest(&releases, current)? else {
        return Ok(None);
    };
    let url = format!("{DOWNLOAD}/{}/{MANIFEST}", release.tag_name);
    let bytes = metadata(client.get(url), 64 * 1024).await?;
    release
        .validate(version, origin, platform, &bytes)
        .map(Some)
}

impl Update {
    pub(super) async fn request(
        &self,
        client: &reqwest::Client,
    ) -> Result<reqwest::Response, &'static str> {
        let url = format!("{DOWNLOAD}/{}/{}", self.tag, self.file);
        let response = client
            .get(url)
            .timeout(Duration::from_secs(300))
            .send()
            .await
            .map_err(|_| "network")?;
        if response.status() != 200 {
            return Err("network");
        }
        if response.content_length().is_some_and(|n| n != self.size) {
            return Err("verify");
        }
        Ok(response)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ORIGIN: &str = "https://example.convex.cloud";

    fn release(tag: &str) -> Release {
        Release {
            tag_name: tag.into(),
            prerelease: true,
            draft: false,
            assets: Vec::new(),
        }
    }

    #[test]
    fn only_newer_published_planner_versions_in_numeric_order() {
        let releases = [
            Release {
                draft: true,
                ..release("v4.0.0-planner.1")
            },
            Release {
                prerelease: false,
                ..release("v3.0.0-planner.1")
            },
            release("v2.0.10-planner.2"),
            release("v2.0.10-planner.11"),
            release("v2.0.9-planner.1"),
            release("v9.0.0"),
        ];
        let (chosen, version) = latest(&releases, "2.0.9").unwrap().unwrap();
        assert_eq!(chosen.tag_name, "v2.0.10-planner.11");
        assert_eq!(version, "2.0.10");
        assert!(latest(&releases, "2.0.10").unwrap().is_none());
        assert!(latest(&releases, "2.1.0").unwrap().is_none());
        for malformed in [
            "v2.1.0-planner.0",
            "v2.1.0-planner.01",
            "v2.1.0-planner.1/other",
            "2.1.0-planner.1",
            "v2.1.0-beta-planner.1",
            "v2.1.0+build-planner.1",
        ] {
            assert!(planner_version(malformed).is_none());
        }
    }

    fn manifest() -> Value {
        let hash = format!("{:x}", Sha256::digest(b"test"));
        json!({"schemaVersion":1, "distribution":"side-by-side", "tag":"v2.0.10-planner.1",
        "version":"2.0.10", "origin":ORIGIN, "assets":[
            {"platform":"windows","identifier":PACKAGE,"file":"Klaxon_2.0.10_x64-setup.exe","sha256":hash,"size":4},
            {"platform":"android","applicationId":PACKAGE,"abi":"arm64-v8a","certificateSha256":CERTIFICATE,
            "file":"klaxon-2.0.10-arm64.apk","sha256":hash,"size":4}
        ]})
    }

    fn source(bytes: &[u8]) -> Release {
        let mut release = release("v2.0.10-planner.1");
        for (name, data) in [
            (MANIFEST, bytes),
            ("Klaxon_2.0.10_x64-setup.exe", b"test"),
            ("klaxon-2.0.10-arm64.apk", b"test"),
        ] {
            release.assets.push(Asset {
                name: name.into(),
                state: "uploaded".into(),
                size: data.len() as u64,
                digest: Some(format!("sha256:{:x}", Sha256::digest(data))),
            });
        }
        release
    }

    #[test]
    fn verified_metadata_exposes_only_version_and_size() {
        let bytes = serde_json::to_vec(&manifest()).unwrap();
        let release = source(&bytes);
        for platform in ["windows", "android"] {
            let update = release
                .validate("2.0.10".into(), ORIGIN, platform, &bytes)
                .unwrap();
            assert_eq!(
                serde_json::to_value(update).unwrap(),
                json!({"version":"2.0.10","size":4})
            );
        }
    }

    #[test]
    fn linux_download_must_match_the_install_format_and_architecture() {
        for (platform, file) in [
            ("linux-arch", "klaxon-planner-2.0.10-1-x86_64.pkg.tar.zst"),
            ("linux-appimage", "Klaxon_Planner_2.0.10_amd64.AppImage"),
        ] {
            let hash = format!("{:x}", Sha256::digest(b"test"));
            for (arch, candidate, accepted) in [
                ("x86_64", file, true),
                ("arm64", file, false),
                ("x86_64", "../other", false),
            ] {
                let mut m = manifest();
                m["assets"][0] = json!({"platform":platform,"identifier":PACKAGE,"arch":arch,
                    "file":candidate,"sha256":hash,"size":4});
                let bytes = serde_json::to_vec(&m).unwrap();
                let mut r = source(&bytes);
                r.assets.push(Asset {
                    name: file.into(),
                    state: "uploaded".into(),
                    size: 4,
                    digest: Some(format!("sha256:{hash}")),
                });
                let result = r.validate("2.0.10".into(), ORIGIN, platform, &bytes);
                assert_eq!(result.is_ok(), accepted);
                if let Ok(update) = result {
                    assert_eq!(
                        serde_json::to_value(update).unwrap(),
                        json!({"version":"2.0.10","size":4,"appImage":platform=="linux-appimage"})
                    );
                }
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn pacman_receives_only_the_sealed_verified_arch_package() {
        use super::super::arch;
        use std::io::{Read, Write};
        let mut update = Update {
            version: "2.0.10".into(),
            size: 4,
            app_image: Some(false),
            file: "klaxon-planner-2.0.10-1-x86_64.pkg.tar.zst".into(),
            sha256: format!("{:x}", Sha256::digest(b"test")),
            tag: "v2.0.10-planner.1".into(),
        };
        for invalid in ["tes", "test!", "fake"] {
            assert_eq!(
                arch::snapshot(invalid.as_bytes(), &update).unwrap_err(),
                "verify"
            );
        }
        let mut package = arch::snapshot("test".as_bytes(), &update).unwrap();
        assert!(package.write_all(b"x").is_err());
        assert!(package.set_len(0).is_err());
        let mut data = String::new();
        package.read_to_string(&mut data).unwrap();
        assert_eq!(data, "test");
        update.app_image = Some(true);
        assert_eq!(
            arch::snapshot("test".as_bytes(), &update).unwrap_err(),
            "unavailable"
        );
    }

    #[test]
    fn rejects_wrong_origin_package_certificate_or_asset() {
        for (path, replacement) in [
            ("/origin", json!("https://other.convex.cloud")),
            ("/distribution", json!("candidate")),
            ("/version", json!("2.0.9")),
            ("/tag", json!("v2.0.10-planner.2")),
            ("/assets/1/applicationId", json!("com.klaxon.app")),
            ("/assets/1/abi", json!("x86_64")),
            ("/assets/1/certificateSha256", json!("0".repeat(64))),
            ("/assets/1/file", json!("../other.apk")),
            ("/assets/1/sha256", json!("1".repeat(64))),
            ("/assets/1/size", json!(5)),
        ] {
            let mut manifest = manifest();
            *manifest.pointer_mut(path).unwrap() = replacement;
            let bytes = serde_json::to_vec(&manifest).unwrap();
            assert!(
                source(&bytes)
                    .validate("2.0.10".into(), ORIGIN, "android", &bytes)
                    .is_err(),
                "{path}"
            );
        }
    }

    #[test]
    fn rejects_incomplete_or_changed_github_assets() {
        let bytes = serde_json::to_vec(&manifest()).unwrap();
        for index in [0, 1] {
            let mut release = source(&bytes);
            let invalid = |r: &Release| {
                r.validate("2.0.10".into(), ORIGIN, "windows", &bytes)
                    .is_err()
            };
            release.assets[index].state = "open".into();
            assert!(invalid(&release));
            release.assets[index].state = "uploaded".into();
            release.assets[index].digest = Some(format!("sha256:{}", "0".repeat(64)));
            assert!(invalid(&release));
            release.assets[index].digest = None;
            assert!(invalid(&release));
        }
    }

    #[test]
    fn only_complete_verified_downloads_survive_and_tampering_blocks_install() {
        use super::super::cache;
        use std::fs;
        let bytes = serde_json::to_vec(&manifest()).unwrap();
        let update = source(&bytes)
            .validate("2.0.10".into(), ORIGIN, "windows", &bytes)
            .unwrap();
        let dir = std::env::temp_dir().join(format!(
            "planner-updater-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        let path = dir.join(&update.file);
        fs::write(dir.join("other"), b"unrelated").unwrap();
        for body in ["tes", "test!", "fake", "test"] {
            let response = tauri::http::Response::new(body).into();
            let result = tauri::async_runtime::block_on(cache::save(&dir, &update, response));
            assert_eq!(result.is_ok(), body == "test");
            assert_eq!(path.exists(), body == "test");
            assert!(!dir.join("download.part").exists());
        }
        assert!(cache::verify(&path, &update).is_ok());
        fs::write(&path, b"fake").unwrap();
        assert_eq!(cache::verify(&path, &update).unwrap_err(), "verify");
        assert!(dir.join("other").exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
