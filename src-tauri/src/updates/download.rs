use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;

use super::ReleaseAsset;
use crate::error::{AppError, AppResult};

/// Stage in the cache directory so publishing the verified file is an atomic rename.
pub(super) fn save(
    directory: &Path,
    asset: &ReleaseAsset,
    mut reader: impl Read,
    mut progress: impl FnMut(u8),
) -> AppResult<PathBuf> {
    if asset.size == 0 {
        return Err(AppError::Invalid("empty update asset".into()));
    }
    let mut staged = NamedTempFile::new_in(directory)?;
    let mut hash = asset.sha256.map(|_| Sha256::new());
    let mut buffer = [0; 64 * 1024];
    let mut received = 0u64;
    let mut last_percent = 0;
    loop {
        let count = reader.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        if count as u64 > asset.size - received {
            return Err(AppError::Invalid("download exceeds release size".into()));
        }
        staged.write_all(&buffer[..count])?;
        if let Some(hash) = &mut hash {
            hash.update(&buffer[..count]);
        }
        received += count as u64;
        let percent = (u128::from(received) * 100 / u128::from(asset.size)).min(99) as u8;
        if percent != last_percent {
            progress(percent);
            last_percent = percent;
        }
    }
    if received != asset.size {
        return Err(AppError::Invalid("incomplete update download".into()));
    }
    if let (Some(hash), Some(expected)) = (hash, asset.sha256) {
        if <[u8; 32]>::from(hash.finalize()) != expected {
            return Err(AppError::Invalid("update SHA-256 mismatch".into()));
        }
    }
    staged.as_file().sync_all()?;
    let path = directory.join(&asset.name);
    drop(staged.persist(&path).map_err(|e| e.error)?);
    progress(100);
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::updates::{parse_release, pick_asset, Platform};

    struct InterruptedDownload;

    impl Read for InterruptedDownload {
        fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
            Err(std::io::ErrorKind::ConnectionReset.into())
        }
    }

    fn metadata(digest: serde_json::Value) -> String {
        serde_json::json!({
            "tag_name": "v2.0.0", "assets": [{
                "name": "klaxon-2.0.0-arm64.apk", "browser_download_url": "fixture",
                "digest": digest, "size": 4
            }]
        })
        .to_string()
    }

    #[test]
    fn verifies_download_before_replacing_existing_file() {
        let digest = format!("sha256:{}", hex::encode(Sha256::digest(b"good")));
        let release = parse_release(&metadata(digest.into())).unwrap();
        let asset = pick_asset(&release, Platform::AndroidArm64).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(&asset.name);
        std::fs::write(&path, b"previous").unwrap();
        for bytes in [b"goo".as_slice(), b"good!", b"oops"] {
            let mut progress = Vec::new();
            assert!(save(dir.path(), asset, bytes, |p| progress.push(p)).is_err());
            assert!(!progress.contains(&100));
            assert_eq!(std::fs::read(&path).unwrap(), b"previous");
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        }
        let interrupted = b"go".as_slice().chain(InterruptedDownload);
        assert!(save(dir.path(), asset, interrupted, |_| {}).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"previous");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        let mut progress = Vec::new();
        assert_eq!(
            save(dir.path(), asset, b"good".as_slice(), |p| progress.push(p)).unwrap(),
            path
        );
        assert_eq!(progress.last(), Some(&100));
        assert_eq!(std::fs::read(&path).unwrap(), b"good");
    }

    #[test]
    fn accepts_historical_length_only_metadata_and_rejects_malformed_digests() {
        let json = metadata(serde_json::Value::Null);
        let release = parse_release(&json).unwrap();
        let asset = pick_asset(&release, Platform::AndroidArm64).unwrap();
        let dir = tempfile::tempdir().unwrap();
        assert!(save(dir.path(), asset, b"good".as_slice(), |_| {}).is_ok());
        for digest in ["", "sha256:1234", "md5:1234"] {
            assert!(parse_release(&metadata(digest.into())).is_none());
        }
    }
}
