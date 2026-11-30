use std::fs::{self, File};
use std::io::{ErrorKind, Read, Write};
use std::path::Path;

use iroh::SecretKey;
use rusqlite::Connection;

use crate::error::{AppError, AppResult};

const SECRET_FILE: &str = "klaxon-iroh-secret.bin";

/// The first writer can be the app, an Android share or a background worker.
/// Initialize the local backup identity before creating the live database.
/// Opening an existing database leaves identity recovery to the owner.
pub(crate) fn open_database(path: &Path) -> AppResult<Connection> {
    if !path.try_exists()? {
        let app_dir = path.parent().unwrap_or_else(|| Path::new("."));
        load_or_generate_secret(app_dir)?;
    }
    crate::db::open(path)
}

fn read_secret(path: &Path) -> AppResult<SecretKey> {
    let mut bytes = Vec::with_capacity(33);
    File::open(path)?.take(33).read_to_end(&mut bytes)?;
    let key = bytes
        .as_slice()
        .try_into()
        .map_err(|_| AppError::Invalid("the saved device identity must contain 32 bytes".into()))?;
    Ok(SecretKey::from_bytes(key))
}

/// Publish a complete key once. Concurrent creators read the same winner.
pub(crate) fn load_or_generate_secret(app_dir: &Path) -> AppResult<SecretKey> {
    let path = app_dir.join(SECRET_FILE);
    match read_secret(&path) {
        Err(AppError::Io(err)) if err.kind() == ErrorKind::NotFound => {}
        existing => return existing,
    }
    fs::create_dir_all(app_dir)?;
    let key = SecretKey::generate();
    let mut staging = tempfile::NamedTempFile::new_in(app_dir)?;
    staging.write_all(&key.to_bytes())?;
    staging.as_file().sync_all()?;
    match staging.persist_noclobber(&path) {
        Ok(_) => Ok(key),
        Err(err) if err.error.kind() == ErrorKind::AlreadyExists => read_secret(&path),
        Err(err) => Err(err.error.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_initializers_keep_one_identity() {
        let dir = tempfile::tempdir().unwrap();
        let barrier = std::sync::Barrier::new(8);
        std::thread::scope(|scope| {
            let mut workers = Vec::new();
            for _ in 0..8 {
                workers.push(scope.spawn(|| {
                    barrier.wait();
                    load_or_generate_secret(dir.path()).unwrap().public()
                }));
            }
            let ids: Vec<_> = workers
                .into_iter()
                .map(|worker| worker.join().unwrap())
                .collect();
            let stored = read_secret(&dir.path().join(SECRET_FILE)).unwrap();
            assert!(ids.iter().all(|id| id == &stored.public()));
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        });
    }

    #[test]
    fn reopening_existing_data_does_not_recreate_a_missing_identity() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("klaxon.db");
        drop(crate::db::open(&db).unwrap());
        drop(open_database(&db).unwrap());
        assert!(!dir.path().join(SECRET_FILE).exists());
    }

    #[test]
    fn new_database_preserves_an_existing_identity_and_rejects_a_damaged_one() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("klaxon.db");
        let identity = dir.path().join(SECRET_FILE);
        fs::write(&identity, [7; 3]).unwrap();
        assert!(open_database(&db).is_err());
        assert!(fs::read(&identity).unwrap() == [7; 3]);
        assert!(!db.exists());
        fs::write(&identity, [9; 32]).unwrap();
        drop(open_database(&db).unwrap());
        assert!(fs::read(identity).unwrap() == [9; 32]);
    }
}
