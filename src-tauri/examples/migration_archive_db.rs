//! Pipe one authenticated schema-version byte followed by the SQLite image to the projector.
use klaxon_lib::backup::container::{read_archive, unseal, BackupPayload};
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::Path;
use std::process::ExitCode;

fn database(payload: BackupPayload) -> Result<(u8, Vec<u8>), &'static str> {
    if payload.iroh_secret.len() != 32 {
        return Err("Expected a complete device identity.");
    }
    if !payload.db.starts_with(b"SQLite format 3\0") {
        return Err("The backup does not contain a SQLite image.");
    }
    match payload.manifest.schema_version {
        version @ (16 | 17) => Ok((version as u8, payload.db)),
        _ => Err("Expected a schema-16 or schema-17 backup."),
    }
}

fn read_database(archive: &Path, passphrase: &str) -> Result<(u8, Vec<u8>), &'static str> {
    let file = File::open(archive).map_err(|_| "Could not open the archive.")?;
    if !file.metadata().is_ok_and(|info| info.is_file()) {
        return Err("Expected an archive file.");
    }
    let bytes = read_archive(file, "backup").map_err(|_| "Could not read a supported archive.")?;
    let payload = unseal(&bytes, passphrase).map_err(|_| "Could not authenticate the backup.")?;
    database(payload)
}

#[cfg(windows)]
fn is_pipe(stream: &impl std::os::windows::io::AsRawHandle) -> bool {
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{GetFileType, FILE_TYPE_PIPE};
    // GetFileType only inspects the handle borrowed from the caller.
    unsafe { GetFileType(HANDLE(stream.as_raw_handle())) == FILE_TYPE_PIPE }
}

#[cfg(unix)]
fn is_pipe(stream: &impl std::os::fd::AsFd) -> bool {
    use std::os::unix::fs::FileTypeExt;
    stream
        .as_fd()
        .try_clone_to_owned()
        .and_then(|fd| File::from(fd).metadata())
        .is_ok_and(|info| info.file_type().is_fifo())
}

fn run() -> Result<(), &'static str> {
    let mut args = std::env::args_os().skip(1);
    let (Some(archive), None) = (args.next(), args.next()) else {
        return Err("Use the migration exporter to select an encrypted source.");
    };
    let input = io::stdin();
    let output = io::stdout();
    if !is_pipe(&input) || !is_pipe(&output) {
        return Err("Use the migration exporter's private input and output pipes.");
    }
    let mut phrase = String::new();
    input
        .lock()
        .read_to_string(&mut phrase)
        .map_err(|_| "Could not read the passphrase.")?;
    let (schema, bytes) = read_database(Path::new(&archive), &phrase)?;
    let mut sink = output.lock();
    sink.write_all(&[schema])
        .and_then(|_| sink.write_all(&bytes))
        .and_then(|_| sink.flush())
        .map_err(|_| "Could not send the database.")
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(reason) => {
            eprintln!("{reason}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use klaxon_lib::backup::container::{seal, BackupManifest};
    use rusqlite::Connection;
    use std::fs;

    fn payload(db: Vec<u8>) -> BackupPayload {
        BackupPayload {
            manifest: BackupManifest {
                schema_version: 17,
                app_version: "fixture".into(),
                device_name: "private synthetic device".into(),
                created_ms: 1,
            },
            db,
            iroh_secret: vec![43; 32],
        }
    }

    #[test]
    fn returns_the_exact_authenticated_database_and_leaves_the_archive_intact() {
        let scratch = tempfile::tempdir().unwrap();
        let source = scratch.path().join("db");
        Connection::open(&source).unwrap().execute_batch(
            "CREATE TABLE schema_version(version INTEGER); INSERT INTO schema_version VALUES(17);"
        ).unwrap();
        let db = fs::read(&source).unwrap();
        let phrase = "  synthetic café 🚀  ";
        let archive = scratch.path().join("backup");
        let encrypted = seal(&payload(db.clone()), phrase).unwrap();
        fs::write(&archive, &encrypted).unwrap();
        assert_eq!(read_database(&archive, phrase).unwrap(), (17, db));
        assert!(read_database(&archive, phrase.trim()).is_err());
        assert_eq!(fs::read(&archive).unwrap(), encrypted);
        let mut damaged = encrypted;
        *damaged.last_mut().unwrap() ^= 1;
        fs::write(&archive, damaged).unwrap();
        assert!(read_database(&archive, phrase).is_err());
        assert_eq!(fs::read_dir(scratch.path()).unwrap().count(), 2);
    }

    #[test]
    fn rejects_an_unsupported_manifest_invalid_identity_and_missing_sqlite_header() {
        let mut image = b"SQLite format 3\0".to_vec();
        image.resize(4096, 0);
        let mut sample = payload(image);
        sample.manifest.schema_version = 16;
        assert_eq!(database(sample.clone()).unwrap(), (16, sample.db.clone()));
        sample.manifest.schema_version = 18;
        assert!(database(sample.clone()).is_err());
        sample.manifest.schema_version = 17;
        sample.iroh_secret.pop();
        assert!(database(sample).is_err());
        assert!(database(payload(b"not SQLite".to_vec())).is_err());
    }

    #[test]
    fn requires_pipes_even_when_a_regular_file_is_redirected() {
        let (reader, writer) = std::io::pipe().unwrap();
        assert!(is_pipe(&reader));
        assert!(is_pipe(&writer));
        assert!(!is_pipe(&tempfile::tempfile().unwrap()));
    }
}
