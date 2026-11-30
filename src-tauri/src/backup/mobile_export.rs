use crate::error::AppResult;
use std::{
    fs,
    io::Write,
    path::Path,
    time::{Duration, SystemTime},
};
use uuid::Uuid;

const RETENTION: Duration = Duration::from_secs(7 * 24 * 60 * 60);

pub(super) fn publish(
    cache: &Path,
    filename: &str,
    sealed: &[u8],
    share: impl FnOnce(&Path) -> AppResult<()>,
) -> AppResult<()> {
    let shares = cache.join("backup-shares");
    fs::create_dir_all(&shares)?;
    prune_expired(&shares, SystemTime::now());

    // FileProvider opens the path when the recipient reads its URI. Reserve a
    // fresh directory so even overlapping exports can use the dated basename.
    let dir = shares.join(Uuid::new_v4().to_string());
    fs::create_dir(&dir)?;
    let path = dir.join(filename);
    let result = write_archive(&path, sealed).and_then(|()| share(&path));
    if result.is_err() {
        remove_share(&dir);
    }
    result
}

fn write_archive(path: &Path, sealed: &[u8]) -> AppResult<()> {
    let mut file = fs::File::create_new(path)?;
    file.write_all(sealed)?;
    file.sync_all()?;
    Ok(())
}

fn remove_share(dir: &Path) {
    if let Err(err) = fs::remove_dir_all(dir) {
        log::warn!("could not remove cached backup share: {err}");
    }
}

// A later export reclaims expired directories, including abandoned writes.
// Skip unreadable or future timestamps to protect recently issued URIs.
fn prune_expired(shares: &Path, now: SystemTime) {
    let Ok(entries) = fs::read_dir(shares) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry.file_type().is_ok_and(|kind| kind.is_dir())
            || Uuid::try_parse_ascii(entry.file_name().as_encoded_bytes()).is_err()
        {
            continue;
        }
        let modified = entry.metadata().and_then(|meta| meta.modified()).ok();
        let age = modified.and_then(|time| now.duration_since(time).ok());
        if age.is_some_and(|age| age >= RETENTION) {
            remove_share(&entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backup::container::{seal, unseal, BackupManifest, BackupPayload};

    const NAME: &str = "Klaxon-backup-2026-11-27.klaxonbak";
    const PASS: &str = "fixture passphrase";

    fn archive(marker: u8) -> Vec<u8> {
        let payload = BackupPayload {
            manifest: BackupManifest {
                schema_version: 1,
                app_version: "fixture".into(),
                device_name: "fixture".into(),
                created_ms: 1,
            },
            db: vec![marker],
            iroh_secret: vec![marker; 32],
        };
        seal(&payload, PASS).unwrap()
    }

    #[test]
    fn delayed_reads_get_the_archive_from_each_same_day_share() {
        let cache = tempfile::tempdir().unwrap();
        let mut issued = Vec::new();
        for marker in [1, 2] {
            let sealed = archive(marker);
            publish(cache.path(), NAME, &sealed, |path| {
                assert_eq!(fs::read(path)?, sealed);
                issued.push(path.to_owned());
                Ok(())
            })
            .unwrap();
        }
        for (path, marker) in issued.iter().zip([1, 2]) {
            let payload = unseal(&fs::read(path).unwrap(), PASS).unwrap();
            assert_eq!(payload.db, vec![marker]);
            assert_eq!(payload.iroh_secret, vec![marker; 32]);
            assert_eq!(path.file_name().unwrap(), NAME);
        }
        assert_ne!(issued[0], issued[1]);
    }

    #[test]
    fn failed_handoff_discards_only_the_unpublished_archive() {
        let cache = tempfile::tempdir().unwrap();
        let mut previous = None;
        publish(cache.path(), NAME, b"first", |path| {
            previous = Some(path.to_owned());
            Ok(())
        })
        .unwrap();
        let mut failed = None;
        let result = publish(cache.path(), NAME, b"second", |path| {
            failed = Some(path.to_owned());
            Err(crate::error::AppError::Invalid("chooser failed".into()))
        });
        assert!(result.is_err());
        assert!(!failed.unwrap().parent().unwrap().exists());
        assert_eq!(fs::read(previous.unwrap()).unwrap(), b"first");
    }

    #[test]
    fn failed_file_creation_cleans_the_reserved_directory_without_sharing() {
        let cache = tempfile::tempdir().unwrap();
        // One component exceeding the filesystem limit fails after reservation.
        let result = publish(cache.path(), &"x".repeat(300), b"backup", |_| {
            panic!("attempted to share after file creation failed");
        });
        assert!(result.is_err());
        assert_eq!(
            fs::read_dir(cache.path().join("backup-shares"))
                .unwrap()
                .count(),
            0
        );
    }

    #[test]
    fn pruning_preserves_recent_grants_and_unrelated_cache_entries() {
        let cache = tempfile::tempdir().unwrap();
        let mut published = None;
        publish(cache.path(), NAME, b"backup", |path| {
            published = Some(path.to_owned());
            Ok(())
        })
        .unwrap();
        let path = published.unwrap();
        let dir = path.parent().unwrap();
        let shares = dir.parent().unwrap();
        let unrelated = shares.join("unrelated");
        fs::create_dir(&unrelated).unwrap();
        let legacy = cache.path().join(NAME);
        fs::write(&legacy, b"legacy grant").unwrap();
        let modified = fs::metadata(dir).unwrap().modified().unwrap();
        prune_expired(shares, modified + RETENTION - Duration::from_secs(1));
        assert_eq!(fs::read(&path).unwrap(), b"backup");
        prune_expired(shares, modified + RETENTION);
        assert!(!dir.exists());
        assert!(unrelated.is_dir());
        assert_eq!(fs::read(&legacy).unwrap(), b"legacy grant");
    }
}
