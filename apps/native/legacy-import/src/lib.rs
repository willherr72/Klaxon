//! Convert encrypted Klaxon 1 backups into the three files the Planner's legacy importer accepts.
//!
//! [`convert`] takes each `.klaxonbak` with its passphrase and a source label, and returns
//! `manifest.json`, `projection.json` and `report.json` as text. For the same backups and labels
//! the text is byte for byte what `tools/migration/export_legacy.py export --archive LABEL=FILE`
//! writes, which the importer requires because it checks SHA-256 hashes of the files.
//!
//! Everything happens in memory. The passphrase, the derived key and the device identity stored in
//! the backup are never returned, logged or written anywhere, and the memory that held them is
//! wiped before `convert` returns.

mod container;
mod json;
mod reconcile;
mod source;

use std::fmt;

pub use container::{check_header, MIN_ARCHIVE_LEN};
/// Wipes its contents when dropped. Passphrases are passed in this wrapper.
pub use zeroize::Zeroizing;

/// One backup to import.
pub struct BackupSource {
    /// A short name for the device, such as `phone`. It appears in the import's review entries.
    pub label: String,
    /// The whole `.klaxonbak` file. It is decrypted in this buffer.
    pub archive: Vec<u8>,
    pub passphrase: Zeroizing<String>,
}

/// The three import files as UTF-8 text without a final newline.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Export {
    pub manifest: String,
    pub projection: String,
    pub report: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorKind {
    /// No backup was given, or a label is repeated or is not 1 to 32 of `a-z 0-9 _ -` starting with a letter or digit.
    InvalidSources,
    /// The file is too short or does not start with the Klaxon backup marker.
    NotABackup,
    /// The backup container is a version this reader does not know.
    UnsupportedContainer,
    /// The header asks for Argon2 costs no Klaxon 1 release used.
    UnsupportedKeyDerivation,
    /// The key could not be derived, for example because 64 MiB of memory was not available.
    KeyDerivationFailed,
    /// Authentication failed: the passphrase is wrong or the file has changed since it was written.
    WrongPassphraseOrDamaged,
    /// The backup decrypted but its contents are not a complete Klaxon 1 backup.
    DamagedPayload,
    /// The backup does not hold a SQLite database.
    NotSqlite,
    /// The backup or its database is from a Klaxon version other than schema 16 or 17.
    UnsupportedSchema,
    /// A schema-17 database without the record of all seventeen migrations.
    IncompleteSchemaHistory,
    /// The database image is incomplete, fails SQLite's integrity check or cannot be read.
    DamagedDatabase,
}

impl ErrorKind {
    /// A stable name for this error, for callers that show their own message.
    pub fn code(self) -> &'static str {
        match self {
            ErrorKind::InvalidSources => "invalid_sources",
            ErrorKind::NotABackup => "not_a_backup",
            ErrorKind::UnsupportedContainer => "unsupported_container",
            ErrorKind::UnsupportedKeyDerivation => "unsupported_key_derivation",
            ErrorKind::KeyDerivationFailed => "key_derivation_failed",
            ErrorKind::WrongPassphraseOrDamaged => "wrong_passphrase",
            ErrorKind::DamagedPayload => "damaged_payload",
            ErrorKind::NotSqlite => "not_sqlite",
            ErrorKind::UnsupportedSchema => "unsupported_schema",
            ErrorKind::IncompleteSchemaHistory => "incomplete_schema_history",
            ErrorKind::DamagedDatabase => "damaged_database",
        }
    }
}

/// Why the conversion stopped. The message names the source by label and nothing from inside it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImportError {
    pub kind: ErrorKind,
    /// The label of the backup that failed, when one did.
    pub label: Option<String>,
}

impl fmt::Display for ImportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if let Some(label) = &self.label {
            write!(f, "{label}: ")?;
        }
        f.write_str(match self.kind {
            ErrorKind::InvalidSources => "give each backup its own short label",
            ErrorKind::NotABackup => "not a Klaxon backup",
            ErrorKind::UnsupportedContainer => "unsupported backup container version",
            ErrorKind::UnsupportedKeyDerivation => "unsupported backup Argon2 parameters",
            ErrorKind::KeyDerivationFailed => "could not derive the backup key",
            ErrorKind::WrongPassphraseOrDamaged => "wrong passphrase, or the file is damaged",
            ErrorKind::DamagedPayload => "the backup contents are incomplete",
            ErrorKind::NotSqlite => "the backup does not contain a SQLite image",
            ErrorKind::UnsupportedSchema => "expected a schema-16 or schema-17 backup",
            ErrorKind::IncompleteSchemaHistory => {
                "expected complete schema migration history from 1 through 17"
            }
            ErrorKind::DamagedDatabase => "unreadable or damaged SQLite image",
        })
    }
}

impl std::error::Error for ImportError {}

/// The exporter's source label: `[a-z0-9][a-z0-9_-]{0,31}`.
pub fn is_valid_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    let plain = |byte: &u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    (1..=32).contains(&bytes.len())
        && plain(&bytes[0])
        && bytes
            .iter()
            .all(|byte| plain(byte) || matches!(byte, b'_' | b'-'))
}

/// Decrypt, read and reconcile the backups, and return the import files.
///
/// The sources are read in label order, one at a time, so only one decrypted database is in
/// memory at once. The first source that fails stops the conversion.
pub fn convert(mut sources: Vec<BackupSource>) -> Result<Export, ImportError> {
    sources.sort_by(|a, b| a.label.cmp(&b.label));
    if sources.is_empty()
        || !sources.iter().all(|source| is_valid_label(&source.label))
        || sources
            .windows(2)
            .any(|pair| pair[0].label == pair[1].label)
    {
        return Err(ImportError {
            kind: ErrorKind::InvalidSources,
            label: None,
        });
    }
    let mut snapshots = Vec::with_capacity(sources.len());
    for BackupSource {
        label,
        archive,
        passphrase,
    } in sources
    {
        let snapshot = container::open(archive, &passphrase)
            .and_then(|backup| source::read_backup(backup, &label))
            .map_err(|kind| ImportError {
                kind,
                label: Some(label),
            })?;
        snapshots.push(snapshot);
    }

    let summaries = snapshots
        .iter()
        .map(|snapshot| (snapshot.origin.clone(), snapshot.summary()))
        .collect();
    let (projection, report) = reconcile::reconcile(snapshots);
    let (projection, report) = (projection.canonical(), report.canonical());
    let manifest = reconcile::envelope(
        "manifest",
        [
            ("status", json::Json::str("complete")),
            ("sources", json::Json::Object(summaries)),
            (
                "artifacts",
                json::Json::Object(json::object([
                    (
                        "projection.json",
                        json::Json::Str(source::sha256_hex(&projection)),
                    ),
                    ("report.json", json::Json::Str(source::sha256_hex(&report))),
                ])),
            ),
        ],
    )
    .canonical();
    // The writer copies text from `String`s and adds ASCII, so its output is UTF-8.
    let text = |bytes: Vec<u8>| String::from_utf8(bytes).expect("canonical JSON is UTF-8");
    Ok(Export {
        manifest: text(manifest),
        projection: text(projection),
        report: text(report),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_follow_the_exporter_pattern() {
        for valid in [
            "a",
            "0",
            "phone",
            "backup-1",
            "desk_top",
            "a".repeat(32).as_str(),
        ] {
            assert!(is_valid_label(valid), "{valid}");
        }
        for invalid in [
            "",
            "-a",
            "_a",
            "Phone",
            "a b",
            "é",
            "a".repeat(33).as_str(),
            "a\n",
            "a=b",
        ] {
            assert!(!is_valid_label(invalid), "{invalid:?}");
        }
    }

    #[test]
    fn sources_need_distinct_valid_labels() {
        let source = |label: &str| BackupSource {
            label: label.into(),
            archive: Vec::new(),
            passphrase: Zeroizing::new(String::new()),
        };
        let refused = Err(ImportError {
            kind: ErrorKind::InvalidSources,
            label: None,
        });
        assert_eq!(convert(Vec::new()), refused);
        assert_eq!(convert(vec![source("Phone")]), refused);
        assert_eq!(
            convert(vec![source("phone"), source("desktop"), source("phone")]),
            refused
        );
        // Label order decides which backup is read first, and so which failure is reported.
        assert_eq!(
            convert(vec![source("phone"), source("desktop")]),
            Err(ImportError {
                kind: ErrorKind::NotABackup,
                label: Some("desktop".into())
            })
        );
        assert_eq!(
            ErrorKind::WrongPassphraseOrDamaged.code(),
            "wrong_passphrase"
        );
        assert_eq!(
            ImportError {
                kind: ErrorKind::UnsupportedSchema,
                label: Some("phone".into())
            }
            .to_string(),
            "phone: expected a schema-16 or schema-17 backup"
        );
    }
}
