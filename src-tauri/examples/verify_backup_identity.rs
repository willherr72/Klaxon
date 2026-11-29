//! Read-only helper for tools/migration/verify_backup_identity.py.
use klaxon_lib::backup::container::{read_archive, unseal};
use std::fs::File;
use std::io::{self, IsTerminal, Read};
use std::path::Path;
use std::process::ExitCode;

fn verify(archive: &Path, identity: &Path, passphrase: &str) -> Result<bool, &'static str> {
    if !identity.is_file() || !archive.is_file() {
        return Err("Select an archive file and a frozen device identity file.");
    }
    let mut expected = Vec::with_capacity(33);
    File::open(identity)
        .and_then(|file| file.take(33).read_to_end(&mut expected))
        .map_err(|_| "Could not read the frozen identity.")?;
    if expected.len() != 32 {
        return Err("Expected a 32-byte frozen device identity.");
    }
    let file = File::open(archive).map_err(|_| "Could not open the encrypted archive.")?;
    let bytes = read_archive(file, "backup").map_err(|_| "Could not read a supported archive.")?;
    let payload =
        unseal(&bytes, passphrase).map_err(|_| "Could not authenticate and decode the backup.")?;
    if payload.iroh_secret.len() != 32 {
        return Err("The backup contains an invalid device identity.");
    }
    Ok(payload.iroh_secret == expected)
}

fn run() -> Result<bool, &'static str> {
    let mut args = std::env::args_os().skip(1);
    let (Some(archive), Some(identity), None) = (args.next(), args.next(), args.next()) else {
        return Err(
            "Use tools/migration/verify_backup_identity.py to select the archive and identity.",
        );
    };
    let input = io::stdin();
    if input.is_terminal() {
        return Err("Use the migration command's private passphrase prompt.");
    }
    let mut passphrase = String::new();
    input
        .lock()
        .read_to_string(&mut passphrase)
        .map_err(|_| "Could not read the passphrase.")?;
    verify(Path::new(&archive), Path::new(&identity), &passphrase)
}

fn main() -> ExitCode {
    match run() {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::from(2),
        Err(reason) => {
            eprintln!("{reason}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use klaxon_lib::backup::container::{seal, BackupManifest, BackupPayload};
    use std::fs;

    #[test]
    fn compares_the_full_identity_only_after_authenticating_the_archive() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("test.klaxonbak");
        let identity = dir.path().join("device.bin");
        let key = [42; 32];
        let phrase = "  synthetic café  ";
        let sealed = seal(
            &BackupPayload {
                manifest: BackupManifest {
                    schema_version: 17,
                    app_version: "fixture".into(),
                    device_name: "synthetic".into(),
                    created_ms: 1,
                },
                db: b"synthetic database payload".to_vec(),
                iroh_secret: key.to_vec(),
            },
            phrase,
        )
        .unwrap();
        fs::write(&archive, &sealed).unwrap();
        fs::write(&identity, key).unwrap();
        assert_eq!(verify(&archive, &identity, phrase), Ok(true));
        let mut other = key;
        other[31] ^= 1;
        fs::write(&identity, other).unwrap();
        assert_eq!(verify(&archive, &identity, phrase), Ok(false));
        assert!(verify(&archive, &identity, phrase.trim()).is_err());
        fs::write(&identity, &key[..31]).unwrap();
        assert!(verify(&archive, &identity, phrase).is_err());
        fs::write(&identity, [42; 33]).unwrap();
        assert!(verify(&archive, &identity, phrase).is_err());
        fs::write(&identity, key).unwrap();
        let mut damaged = sealed;
        *damaged.last_mut().unwrap() ^= 1;
        fs::write(&archive, &damaged).unwrap();
        assert!(verify(&archive, &identity, phrase).is_err());
        assert_eq!(fs::read(&archive).unwrap(), damaged);
        assert_eq!(fs::read(&identity).unwrap(), key);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }
}
