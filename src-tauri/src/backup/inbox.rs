use std::{fs, io::ErrorKind, path::Path};

use crate::error::{AppError, AppResult};

const INBOX: &str = "restore-inbox.klaxonbak";
const CLAIMED: &str = "restore-inbox.claimed";
// Only Rust importers use CLAIMED. Android may publish INBOX at any time.
static IMPORT_LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

pub(super) fn status(dir: &Path) -> AppResult<Option<u64>> {
    for name in [INBOX, CLAIMED] {
        match fs::metadata(dir.join(name)) {
            Ok(file) => return Ok(Some(file.len())),
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(None)
}

pub(super) fn consume<T>(dir: &Path, stage: impl FnOnce(fs::File) -> AppResult<T>) -> AppResult<T> {
    let _guard = IMPORT_LOCK.lock();
    let claimed = dir.join(CLAIMED);
    // A new delivery supersedes any failed attempt. If there is no new
    // delivery, retry the claim left by a wrong passphrase or process exit.
    match fs::rename(dir.join(INBOX), &claimed) {
        Ok(()) => {}
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    let file =
        fs::File::open(&claimed).map_err(|e| AppError::Invalid(format!("read inbox: {e}")))?;
    let staged = stage(file)?;
    if let Err(e) = fs::remove_file(claimed) {
        // Staging has already succeeded. Preserve the UI's restart flow.
        log::warn!("could not remove the staged restore inbox claim: {e}");
    }
    Ok(staged)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn contents(mut file: fs::File) -> AppResult<Vec<u8>> {
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        Ok(bytes)
    }

    fn directory() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("klx-inbox-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        dir
    }

    #[test]
    fn successful_stage_keeps_a_replacement_received_after_read() {
        let dir = directory();
        let inbox = dir.join(INBOX);
        fs::write(&inbox, b"old archive").unwrap();
        consume(&dir, |file| {
            assert_eq!(contents(file)?, b"old archive");
            let delivery = dir.join("delivery.tmp");
            fs::write(&delivery, b"next").unwrap();
            fs::rename(delivery, &inbox).unwrap();
            Ok(())
        })
        .unwrap();
        assert_eq!(status(&dir).unwrap(), Some(4));
        consume(&dir, |file| {
            assert_eq!(contents(file)?, b"next");
            Ok(())
        })
        .unwrap();
        assert_eq!(status(&dir).unwrap(), None);
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn wrong_passphrase_leaves_a_complete_archive_for_retry() {
        use crate::backup::{container, restore};
        let dir = directory();
        let fixture = dir.join("fixture.db");
        drop(crate::db::open(&fixture).unwrap());
        let payload = container::BackupPayload {
            manifest: container::BackupManifest {
                schema_version: 1,
                app_version: "test".into(),
                device_name: "fixture".into(),
                created_ms: 0,
            },
            db: fs::read(fixture).unwrap(),
            iroh_secret: vec![1; 32],
        };
        let sealed = container::seal(&payload, "fixture passphrase").unwrap();
        fs::write(dir.join(INBOX), &sealed).unwrap();
        let stage = |passphrase: &str| {
            consume(&dir, |file| {
                let bytes = container::read_archive(file, "inbox")?;
                let payload = container::unseal(&bytes, passphrase)?;
                restore::stage(&dir, &payload)
            })
        };
        assert!(stage("wrong").is_err());
        assert!(!restore::staged_pending(&dir));
        assert_eq!(status(&dir).unwrap(), Some(sealed.len() as u64));
        stage("fixture passphrase").unwrap();
        assert!(restore::staged_pending(&dir));
        assert_eq!(status(&dir).unwrap(), None);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn repeated_imports_of_one_delivery_only_stage_it_once() {
        let dir = directory();
        fs::write(dir.join(INBOX), b"one").unwrap();
        let start = std::sync::Barrier::new(2);
        let import = || {
            start.wait();
            consume(&dir, contents)
        };
        std::thread::scope(|scope| {
            let other = scope.spawn(import);
            let results = [import(), other.join().unwrap()];
            let archives: Vec<_> = results.into_iter().flatten().collect();
            assert_eq!(archives, [b"one".to_vec()]);
        });
        assert_eq!(status(&dir).unwrap(), None);
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn new_delivery_supersedes_a_claim_left_by_an_interrupted_import() {
        let dir = directory();
        fs::write(dir.join(CLAIMED), b"interrupted").unwrap();
        assert_eq!(status(&dir).unwrap(), Some(11));
        fs::write(dir.join(INBOX), b"new").unwrap();
        assert_eq!(status(&dir).unwrap(), Some(3));
        consume(&dir, |file| {
            assert_eq!(contents(file)?, b"new");
            Ok(())
        })
        .unwrap();
        assert_eq!(status(&dir).unwrap(), None);
        fs::remove_dir(dir).unwrap();
    }
}
