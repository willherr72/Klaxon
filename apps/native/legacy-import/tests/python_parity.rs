//! Byte equality with the Python migration exporter, on archives sealed by Klaxon 1's own code.
//!
//! `tests/oracle.py` builds synthetic Klaxon 1 databases with the real v1 migrations and exports
//! them with `tools/migration/export_legacy.py`. Each database image is sealed here with the
//! `seal` function compiled from `src-tauri/src/backup/container.rs`, converted with this crate,
//! and compared with the exporter's three files. Needs `python3` (3.11 or newer, SQLite with FTS5).

use klaxon_legacy_import::{convert, BackupSource, ErrorKind, Export, ImportError, Zeroizing};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::time::Instant;

/// The two names Klaxon 1's container code expects from its crate.
mod error {
    #[derive(Debug)]
    pub enum AppError {
        Invalid(String),
    }
    pub type AppResult<T> = Result<T, AppError>;
}

/// Klaxon 1's container, unchanged. Its own tests, including the known-answer archive, run with this file.
/// The file belongs to Klaxon 1, so formatting this test leaves it alone.
#[allow(dead_code)]
#[rustfmt::skip]
#[path = "../../../../src-tauri/src/backup/container.rs"]
mod container;

use container::{seal, BackupManifest, BackupPayload};

const DEVICE_NAME: &str = "private synthetic device";
const IDENTITY: [u8; 32] = [43; 32];

struct Source {
    label: String,
    image: String,
    declared_schema: i64,
}

struct Case {
    name: String,
    /// The exporter's message when it refused the sources.
    refused: Option<String>,
    sources: Vec<Source>,
}

fn python() -> String {
    if let Ok(chosen) = std::env::var("KLAXON_PYTHON") {
        return chosen;
    }
    for candidate in ["python3", "python"] {
        if Command::new(candidate)
            .arg("--version")
            .output()
            .is_ok_and(|result| result.status.success())
        {
            return candidate.to_owned();
        }
    }
    panic!("The parity tests need Python 3.11 or newer. Install python3 or set KLAXON_PYTHON.");
}

fn run_oracle(directory: &Path, extra: &[&str]) -> Vec<Case> {
    let _ = fs::remove_dir_all(directory);
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/oracle.py");
    let result = Command::new(python())
        .arg("-B")
        .arg(script)
        .arg(directory)
        .args(extra)
        .output()
        .expect("run the Python oracle");
    assert!(
        result.status.success(),
        "The Python oracle failed.\n{}\n{}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
    println!("{}", String::from_utf8_lossy(&result.stdout).trim());
    let mut cases: Vec<Case> = Vec::new();
    for line in fs::read_to_string(directory.join("cases.tsv"))
        .unwrap()
        .lines()
    {
        let fields: Vec<&str> = line.split('\t').collect();
        match fields[..] {
            ["image", _, _] => {}
            ["case", name, "ok", ""] => cases.push(Case {
                name: name.into(),
                refused: None,
                sources: Vec::new(),
            }),
            ["case", name, "error", message] => cases.push(Case {
                name: name.into(),
                refused: Some(message.into()),
                sources: Vec::new(),
            }),
            ["source", label, image, schema] => cases.last_mut().unwrap().sources.push(Source {
                label: label.into(),
                image: image.into(),
                declared_schema: schema.parse().unwrap(),
            }),
            _ => panic!("unexpected oracle line: {line}"),
        }
    }
    cases
}

fn oracle() -> &'static (PathBuf, Vec<Case>) {
    static ORACLE: OnceLock<(PathBuf, Vec<Case>)> = OnceLock::new();
    ORACLE.get_or_init(|| {
        let directory = Path::new(env!("CARGO_TARGET_TMPDIR")).join("oracle");
        let cases = run_oracle(&directory, &[]);
        (directory, cases)
    })
}

fn passphrase(label: &str) -> String {
    format!("  synthetic café 🚀 for {label}  ")
}

fn payload(db: Vec<u8>, schema_version: i64) -> BackupPayload {
    BackupPayload {
        manifest: BackupManifest {
            schema_version,
            app_version: "0.10.3".into(),
            device_name: DEVICE_NAME.into(),
            created_ms: 1_795_449_600_000,
        },
        db,
        iroh_secret: IDENTITY.to_vec(),
    }
}

fn sealed(directory: &Path, source: &Source) -> Vec<u8> {
    let image = fs::read(directory.join(format!("{}.image", source.image))).unwrap();
    seal(
        &payload(image, source.declared_schema),
        &passphrase(&source.label),
    )
    .unwrap()
}

fn backup(label: &str, archive: Vec<u8>, passphrase: &str) -> BackupSource {
    BackupSource {
        label: label.into(),
        archive,
        passphrase: Zeroizing::new(passphrase.into()),
    }
}

fn convert_case(directory: &Path, case: &Case) -> Result<Export, ImportError> {
    convert(
        case.sources
            .iter()
            .map(|source| {
                backup(
                    &source.label,
                    sealed(directory, source),
                    &passphrase(&source.label),
                )
            })
            .collect(),
    )
}

fn assert_same(case: &str, file: &str, actual: &str, expected: &[u8], keep: &Path) {
    if actual.as_bytes() == expected {
        return;
    }
    let at = actual
        .bytes()
        .zip(expected)
        .position(|(a, b)| a != *b)
        .unwrap_or(actual.len().min(expected.len()));
    let window = |bytes: &[u8]| {
        String::from_utf8_lossy(&bytes[at.saturating_sub(120)..bytes.len().min(at + 120)])
            .into_owned()
    };
    let saved = keep.join(format!("{case}.rust.{file}"));
    fs::write(&saved, actual).unwrap();
    panic!(
        "{case}/{file} differs from the Python exporter at byte {at} (lengths {} and {}).\nRust:   {}\nPython: {}\nRust output saved to {}",
        actual.len(),
        expected.len(),
        window(actual.as_bytes()),
        window(expected),
        saved.display()
    );
}

fn compare(directory: &Path, case: &Case) -> (usize, std::time::Duration) {
    let archives: Vec<BackupSource> = case
        .sources
        .iter()
        .map(|source| {
            backup(
                &source.label,
                sealed(directory, source),
                &passphrase(&source.label),
            )
        })
        .collect();
    let started = Instant::now();
    let export = convert(archives).unwrap_or_else(|error| panic!("{}: {error}", case.name));
    let elapsed = started.elapsed();
    let mut bytes = 0;
    for (file, actual) in [
        ("projection.json", &export.projection),
        ("report.json", &export.report),
        ("manifest.json", &export.manifest),
    ] {
        let expected = fs::read(directory.join(&case.name).join(file)).unwrap();
        assert_same(&case.name, file, actual, &expected, directory);
        bytes += actual.len();
        // Nothing from the backup's envelope may reach the import files.
        assert!(
            !actual.contains(DEVICE_NAME) && !actual.contains("synthetic café"),
            "{}/{file} leaks backup metadata",
            case.name
        );
    }
    (bytes, elapsed)
}

/// Keep the sealed backups of the cases labelled as the Planner apps label them, with their passphrases and
/// the exporter's files, so a smoke test can put the same backups through a built app. Nothing here is
/// committed: `KLAXON_SEALED_DIR` names a scratch directory.
fn keep_sealed(directory: &Path, case: &Case, kept: &Path) {
    let app_labels = case
        .sources
        .iter()
        .enumerate()
        .all(|(index, source)| source.label == format!("backup-{}", index + 1));
    if !app_labels {
        return;
    }
    let target = kept.join(&case.name);
    fs::create_dir_all(&target).unwrap();
    for (index, source) in case.sources.iter().enumerate() {
        fs::write(
            target.join(format!("{}.klaxonbak", index + 1)),
            sealed(directory, source),
        )
        .unwrap();
        fs::write(
            target.join(format!("{}.passphrase", index + 1)),
            passphrase(&source.label),
        )
        .unwrap();
    }
    for file in ["manifest.json", "projection.json", "report.json"] {
        fs::copy(directory.join(&case.name).join(file), target.join(file)).unwrap();
    }
}

#[test]
fn matches_the_python_exporter_byte_for_byte() {
    let (directory, cases) = oracle();
    let kept = std::env::var_os("KLAXON_SEALED_DIR").map(PathBuf::from);
    let mut compared = 0;
    for case in cases.iter().filter(|case| case.refused.is_none()) {
        if let Some(kept) = &kept {
            keep_sealed(directory, case, kept);
        }
        let (bytes, elapsed) = compare(directory, case);
        println!(
            "{}: {} sources, {bytes} bytes of import files, converted in {elapsed:.2?}",
            case.name,
            case.sources.len()
        );
        compared += 1;
    }
    assert!(
        compared >= 25,
        "expected the full fixture set, compared {compared}"
    );
    for needed in [
        "single-fields",
        "single-v16-wal",
        "single-awkward",
        "single-invalid",
        "single-floats",
        "eight-sources",
    ] {
        assert!(
            cases
                .iter()
                .any(|case| case.name == needed && case.refused.is_none()),
            "missing case {needed}"
        );
    }
}

#[test]
fn refuses_what_the_python_exporter_refuses() {
    let (directory, cases) = oracle();
    let mut refused = 0;
    for case in cases.iter().filter(|case| case.refused.is_some()) {
        let message = case.refused.as_deref().unwrap();
        let (label, reason) = message
            .split_once(": ")
            .expect("the exporter names the source");
        let kind = if reason.contains("unsupported schema version")
            || reason.contains("frozen schema-16")
        {
            ErrorKind::UnsupportedSchema
        } else if reason.contains("schema migration history") {
            ErrorKind::IncompleteSchemaHistory
        } else if reason.contains("invalid SQLite archive header") {
            ErrorKind::NotSqlite
        } else {
            assert!(
                reason.contains("SQLite"),
                "{}: unexpected exporter message {message}",
                case.name
            );
            ErrorKind::DamagedDatabase
        };
        assert_eq!(
            convert_case(directory, case),
            Err(ImportError {
                kind,
                label: Some(label.into())
            }),
            "{}: the exporter said {message}",
            case.name
        );
        refused += 1;
    }
    assert!(
        refused >= 15,
        "expected the refused fixtures, saw {refused}"
    );
}

fn seed(directory: &Path) -> Vec<u8> {
    fs::read(directory.join("seed.image")).unwrap()
}

#[test]
fn a_wrong_passphrase_or_a_damaged_file_gives_no_output() {
    let (directory, _) = oracle();
    let phrase = "  synthetic café 🚀  ";
    let archive = seal(&payload(seed(directory), 17), phrase).unwrap();
    let attempt = |archive: Vec<u8>, phrase: &str| {
        convert(vec![backup("phone", archive, phrase)])
            .map(|_| ())
            .map_err(|error| error.kind)
    };
    assert_eq!(attempt(archive.clone(), phrase), Ok(()));
    // The passphrase is used exactly as typed, like Klaxon 1.
    assert_eq!(
        attempt(archive.clone(), phrase.trim()),
        Err(ErrorKind::WrongPassphraseOrDamaged)
    );
    assert_eq!(
        attempt(archive.clone(), ""),
        Err(ErrorKind::WrongPassphraseOrDamaged)
    );
    assert_eq!(
        attempt(archive.clone(), "  synthetic cafe\u{301} 🚀  "),
        Err(ErrorKind::WrongPassphraseOrDamaged)
    );
    for at in [10, 40, 48, archive.len() / 2, archive.len() - 1] {
        let mut damaged = archive.clone();
        damaged[at] ^= 1;
        assert_eq!(
            attempt(damaged, phrase),
            Err(ErrorKind::WrongPassphraseOrDamaged),
            "byte {at}"
        );
    }
    assert_eq!(
        attempt(archive[..archive.len() - 1].to_vec(), phrase),
        Err(ErrorKind::WrongPassphraseOrDamaged)
    );
    assert_eq!(
        attempt(archive[..63].to_vec(), phrase),
        Err(ErrorKind::NotABackup)
    );
    assert_eq!(
        attempt(b"SQLite format 3\0".repeat(8), phrase),
        Err(ErrorKind::NotABackup)
    );
    assert_eq!(attempt(seed(directory), phrase), Err(ErrorKind::NotABackup));
    let mut newer = archive.clone();
    newer[7] = 2;
    assert_eq!(attempt(newer, phrase), Err(ErrorKind::UnsupportedContainer));
    let mut costly = archive.clone();
    costly[24..28].copy_from_slice(&(1u32 << 30).to_be_bytes());
    assert_eq!(
        attempt(costly, phrase),
        Err(ErrorKind::UnsupportedKeyDerivation)
    );
}

/// Encrypt arbitrary plaintext in the v1 layout, for payloads `seal` itself would refuse to write.
fn seal_plaintext(plaintext: &[u8], phrase: &str) -> Vec<u8> {
    use aes_gcm::aead::{Aead, KeyInit};
    let (salt, nonce) = ([7u8; 16], [9u8; 12]);
    let mut key = [0u8; 32];
    argon2::Argon2::new(
        argon2::Algorithm::Argon2id,
        argon2::Version::V0x13,
        argon2::Params::new(64 * 1024, 3, 4, Some(32)).unwrap(),
    )
    .hash_password_into(phrase.as_bytes(), &salt, &mut key)
    .unwrap();
    let ciphertext = aes_gcm::Aes256Gcm::new((&key).into())
        .encrypt(aes_gcm::Nonce::from_slice(&nonce), plaintext)
        .unwrap();
    let mut archive = b"KLXBAK\0\x01".to_vec();
    archive.extend_from_slice(&salt);
    for cost in [64 * 1024u32, 3, 4] {
        archive.extend_from_slice(&cost.to_be_bytes());
    }
    archive.extend_from_slice(&nonce);
    archive.extend_from_slice(&ciphertext);
    archive
}

#[test]
fn refuses_backups_that_decrypt_but_are_not_importable() {
    let (directory, _) = oracle();
    let phrase = "fixture passphrase";
    let attempt = |archive: Vec<u8>| {
        convert(vec![backup("phone", archive, phrase)])
            .map(|_| ())
            .map_err(|error| error.kind)
    };
    for (schema, expected) in [
        (0, ErrorKind::UnsupportedSchema),
        (15, ErrorKind::UnsupportedSchema),
        (18, ErrorKind::UnsupportedSchema),
        (-17, ErrorKind::UnsupportedSchema),
    ] {
        assert_eq!(
            attempt(seal(&payload(seed(directory), schema), phrase).unwrap()),
            Err(expected),
            "schema {schema}"
        );
    }
    assert_eq!(
        attempt(seal(&payload(b"not SQLite".to_vec(), 17), phrase).unwrap()),
        Err(ErrorKind::NotSqlite)
    );
    assert_eq!(
        attempt(seal(&payload(Vec::new(), 17), phrase).unwrap()),
        Err(ErrorKind::NotSqlite)
    );

    // The same bytes `seal` writes are accepted from this test's own sealing, so the refusals below are about the payload.
    let whole = postcard::to_allocvec(&payload(seed(directory), 17)).unwrap();
    assert_eq!(attempt(seal_plaintext(&whole, phrase)), Ok(()));
    let mut with_trailing_bytes = whole.clone();
    with_trailing_bytes.extend_from_slice(b"ignored, as postcard ignores it");
    assert_eq!(
        attempt(seal_plaintext(&with_trailing_bytes, phrase)),
        Ok(())
    );
    for length in [0, 31, 33] {
        let mut incomplete = payload(seed(directory), 17);
        incomplete.iroh_secret = vec![0; length];
        let plaintext = postcard::to_allocvec(&incomplete).unwrap();
        assert_eq!(
            attempt(seal_plaintext(&plaintext, phrase)),
            Err(ErrorKind::DamagedPayload),
            "identity of {length} bytes"
        );
    }
    for plaintext in [
        &b""[..],
        &whole[..whole.len() - 1],
        &whole[..40],
        b"\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff",
    ] {
        assert_eq!(
            attempt(seal_plaintext(plaintext, phrase)),
            Err(ErrorKind::DamagedPayload)
        );
    }
}

#[test]
fn each_backup_is_opened_with_its_own_passphrase() {
    let (directory, _) = oracle();
    let phone = seal(&payload(seed(directory), 17), "phone phrase").unwrap();
    let desktop = seal(&payload(seed(directory), 17), "desktop phrase").unwrap();
    let both = |phone_phrase: &str, desktop_phrase: &str| {
        convert(vec![
            backup("phone", phone.clone(), phone_phrase),
            backup("desktop", desktop.clone(), desktop_phrase),
        ])
    };
    assert!(both("phone phrase", "desktop phrase").is_ok());
    assert_eq!(
        both("desktop phrase", "desktop phrase"),
        Err(ImportError {
            kind: ErrorKind::WrongPassphraseOrDamaged,
            label: Some("phone".into())
        })
    );
    assert_eq!(
        both("phone phrase", "phone phrase"),
        Err(ImportError {
            kind: ErrorKind::WrongPassphraseOrDamaged,
            label: Some("desktop".into())
        })
    );
}

/// `cargo test --release -- --ignored --nocapture large` with `KLAXON_LARGE_MIB` (default 64).
#[test]
#[ignore = "builds and converts a backup of tens of megabytes"]
fn a_large_backup_converts_and_matches() {
    let size = std::env::var("KLAXON_LARGE_MIB").unwrap_or_else(|_| "64".into());
    let directory = Path::new(env!("CARGO_TARGET_TMPDIR")).join("oracle-large");
    let cases = run_oracle(&directory, &["--large", &size]);
    let case = &cases[0];
    let archive = sealed(&directory, &case.sources[0]);
    println!("archive: {} bytes", archive.len());
    let (bytes, elapsed) = compare(&directory, case);
    println!("large: {bytes} bytes of import files, converted in {elapsed:.2?}");
    let _ = fs::remove_dir_all(&directory);
}
