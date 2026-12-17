//! Turns Klaxon 1 backups chosen in Settings into the three files of a legacy import.
//!
//! The planner reads each `.klaxonbak` in the page and hands it over in pieces: a backup can be
//! tens of megabytes, and on Android every command argument travels as JSON text, where a byte
//! array would cost many times its size. `legacy_backup_begin` reserves the space,
//! `legacy_backup_chunk` appends base64 pieces, and `legacy_backup_convert` decrypts and converts
//! on a blocking thread. Only encrypted bytes are held between the calls. The passphrases are
//! wiped after use, and nothing is written to disk or logged.

use base64::{engine::general_purpose::STANDARD, Engine};
use klaxon_legacy_import::{convert, BackupSource, Zeroizing, MIN_ARCHIVE_LEN};
use serde::Serialize;
use std::sync::Mutex;
use tauri::{State, WebviewWindow};

const UNAVAILABLE: &str = "unavailable";
/// The importer accepts up to eight sources in one rehearsal.
const MAX_BACKUPS: usize = 8;
const MAX_BACKUP_BYTES: u64 = 256 * 1024 * 1024;
const MAX_STAGED_BYTES: u64 = 384 * 1024 * 1024;
/// Base64 text of one piece. The planner sends pieces of 768 KiB of file data, about 1 MiB of text.
const MAX_CHUNK_TEXT: usize = 2 * 1024 * 1024;
/// The importer's limit on the three files together. A larger result is reported, not returned.
const MAX_IMPORT_BYTES: usize = 1024 * 1024;

struct Staged {
    expected: usize,
    bytes: Vec<u8>,
}

#[derive(Default)]
pub(super) struct StagedBackups(Mutex<Vec<Staged>>);

impl StagedBackups {
    /// Drop whatever was staged and reserve room for files of these sizes. No sizes only discards.
    fn begin(&self, sizes: &[u64]) -> Result<(), &'static str> {
        let mut staged = self.0.lock().map_err(|_| UNAVAILABLE)?;
        staged.clear();
        let total = sizes
            .iter()
            .try_fold(0u64, |total, size| total.checked_add(*size));
        if sizes.len() > MAX_BACKUPS
            || sizes
                .iter()
                .any(|size| *size < MIN_ARCHIVE_LEN as u64 || *size > MAX_BACKUP_BYTES)
            || total.is_none_or(|total| total > MAX_STAGED_BYTES)
        {
            return Err(UNAVAILABLE);
        }
        let mut reserved = Vec::with_capacity(sizes.len());
        for size in sizes {
            let expected = usize::try_from(*size).map_err(|_| UNAVAILABLE)?;
            let mut bytes = Vec::new();
            bytes.try_reserve_exact(expected).map_err(|_| UNAVAILABLE)?;
            reserved.push(Staged { expected, bytes });
        }
        *staged = reserved;
        Ok(())
    }

    /// Append one base64 piece to a backup. A piece that does not fit discards everything staged.
    fn append(&self, index: usize, chunk: &str) -> Result<(), &'static str> {
        let mut staged = self.0.lock().map_err(|_| UNAVAILABLE)?;
        let piece = (chunk.len() <= MAX_CHUNK_TEXT)
            .then(|| STANDARD.decode(chunk).ok())
            .flatten();
        let fits = staged
            .get_mut(index)
            .zip(piece)
            .and_then(|(backup, piece)| {
                (!piece.is_empty() && piece.len() <= backup.expected - backup.bytes.len())
                    .then(|| backup.bytes.extend_from_slice(&piece))
            });
        if fits.is_none() {
            staged.clear();
            return Err(UNAVAILABLE);
        }
        Ok(())
    }

    /// Take the staged backups, which must be complete and as many as `count`. Nothing stays staged.
    fn take(&self, count: usize) -> Result<Vec<Vec<u8>>, &'static str> {
        let staged = std::mem::take(&mut *self.0.lock().map_err(|_| UNAVAILABLE)?);
        if staged.is_empty()
            || staged.len() != count
            || staged
                .iter()
                .any(|backup| backup.bytes.len() != backup.expected)
        {
            return Err(UNAVAILABLE);
        }
        Ok(staged.into_iter().map(|backup| backup.bytes).collect())
    }
}

#[derive(Debug, PartialEq, Serialize)]
pub(super) struct Converted {
    manifest: String,
    projection: String,
    report: String,
}

/// Why a conversion gave no files. `backup` is the position of the backup that failed, from zero.
#[derive(Debug, PartialEq, Serialize)]
pub(super) struct Failure {
    code: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    backup: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bytes: Option<usize>,
}

impl Failure {
    fn unavailable() -> Failure {
        Failure {
            code: UNAVAILABLE,
            backup: None,
            bytes: None,
        }
    }
}

/// The source label of the backup at `index`. The labels sort in the order the backups were chosen.
fn label(index: usize) -> String {
    format!("backup-{}", index + 1)
}

fn run(archives: Vec<Vec<u8>>, passphrases: Vec<Zeroizing<String>>) -> Result<Converted, Failure> {
    let sources = archives
        .into_iter()
        .zip(passphrases)
        .enumerate()
        .map(|(index, (archive, passphrase))| BackupSource {
            label: label(index),
            archive,
            passphrase,
        })
        .collect();
    match convert(sources) {
        Ok(export) => {
            let bytes = export.manifest.len() + export.projection.len() + export.report.len();
            if bytes > MAX_IMPORT_BYTES {
                return Err(Failure {
                    code: "over_limit",
                    backup: None,
                    bytes: Some(bytes),
                });
            }
            Ok(Converted {
                manifest: export.manifest,
                projection: export.projection,
                report: export.report,
            })
        }
        Err(error) => Err(Failure {
            code: error.kind.code(),
            backup: error
                .label
                .and_then(|failed| (0..MAX_BACKUPS).find(|index| label(*index) == failed)),
            bytes: None,
        }),
    }
}

fn trusted(window: &WebviewWindow) -> bool {
    #[cfg(any(windows, target_os = "linux"))]
    {
        crate::desktop_quick_capture::is_activation_window(window)
    }
    #[cfg(target_os = "android")]
    {
        crate::android_owner_session::trusted_window(window)
    }
}

#[tauri::command]
pub(super) async fn legacy_backup_begin(
    window: WebviewWindow,
    staged: State<'_, StagedBackups>,
    sizes: Vec<u64>,
) -> Result<(), &'static str> {
    if !trusted(&window) {
        return Err(UNAVAILABLE);
    }
    staged.begin(&sizes)
}

#[tauri::command]
pub(super) async fn legacy_backup_chunk(
    window: WebviewWindow,
    staged: State<'_, StagedBackups>,
    index: usize,
    chunk: String,
) -> Result<(), &'static str> {
    if !trusted(&window) {
        return Err(UNAVAILABLE);
    }
    staged.append(index, &chunk)
}

#[tauri::command]
pub(super) async fn legacy_backup_convert(
    window: WebviewWindow,
    staged: State<'_, StagedBackups>,
    passphrases: Vec<String>,
) -> Result<Converted, Failure> {
    let passphrases: Vec<Zeroizing<String>> = passphrases.into_iter().map(Zeroizing::new).collect();
    if !trusted(&window) {
        return Err(Failure::unavailable());
    }
    let archives = staged
        .take(passphrases.len())
        .map_err(|_| Failure::unavailable())?;
    // Argon2 with 64 MiB and the SQLite read take a moment. Keep them off the async workers.
    tauri::async_runtime::spawn_blocking(move || run(archives, passphrases))
        .await
        .map_err(|_| Failure::unavailable())?
}

#[cfg(test)]
mod tests {
    use super::*;

    // Klaxon 1's compatibility archive (src-tauri/src/backup/container.rs). Its passphrase is
    // "compatibility fixture" and its five-byte database is not SQLite.
    fn archive() -> Vec<u8> {
        let text = concat!(
            "4b4c5842414b0001000102030405060708090a0b0c0d0e0f",
            "000100000000000300000004101112131415161718191a1b",
            "1031faba44c97a64d34cc82f5a8b756bce6ed8c2bc9b40c78f95bbbef454070f",
            "2bb32e9a7ae5b0cfc577742b3ccabc4acba693d2ad924a0b3c94c7e034f4a78f",
            "b09bd0cc99555442",
        );
        (0..text.len())
            .step_by(2)
            .map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap())
            .collect()
    }

    fn phrase(text: &str) -> Zeroizing<String> {
        Zeroizing::new(text.to_owned())
    }

    fn failure(code: &'static str, backup: Option<usize>) -> Result<Converted, Failure> {
        Err(Failure {
            code,
            backup,
            bytes: None,
        })
    }

    #[test]
    fn pieces_fill_each_backup_and_convert_takes_them_once() {
        let staged = StagedBackups::default();
        let (first, second) = (archive(), [archive(), vec![0; 7]].concat());
        assert_eq!(staged.take(1), Err(UNAVAILABLE));
        staged
            .begin(&[first.len() as u64, second.len() as u64])
            .unwrap();
        staged.append(1, &STANDARD.encode(&second[..50])).unwrap();
        staged.append(0, &STANDARD.encode(&first)).unwrap();
        staged.append(1, &STANDARD.encode(&second[50..])).unwrap();
        assert_eq!(staged.take(2), Ok(vec![first.clone(), second]));
        assert_eq!(staged.take(2), Err(UNAVAILABLE));

        // An unfinished backup, or a different number of passphrases, converts nothing and is discarded.
        staged.begin(&[first.len() as u64]).unwrap();
        staged.append(0, &STANDARD.encode(&first[..10])).unwrap();
        assert_eq!(staged.take(1), Err(UNAVAILABLE));
        staged.begin(&[first.len() as u64]).unwrap();
        staged.append(0, &STANDARD.encode(&first)).unwrap();
        assert_eq!(staged.take(2), Err(UNAVAILABLE));
        assert_eq!(staged.take(1), Err(UNAVAILABLE));
    }

    #[test]
    fn a_piece_that_does_not_belong_discards_what_was_staged() {
        let staged = StagedBackups::default();
        let size = archive().len() as u64;
        let whole = STANDARD.encode(archive());
        for (index, piece) in [
            (1, whole.clone()),
            (0, STANDARD.encode([archive(), vec![0]].concat())),
            (0, "not base64!".into()),
            (0, String::new()),
        ] {
            staged.begin(&[size]).unwrap();
            assert_eq!(staged.append(index, &piece), Err(UNAVAILABLE));
            assert_eq!(
                staged.append(0, &whole),
                Err(UNAVAILABLE),
                "nothing is staged after a refused piece"
            );
        }
        staged.begin(&[size]).unwrap();
        assert_eq!(
            staged.append(0, &"A".repeat(MAX_CHUNK_TEXT + 4)),
            Err(UNAVAILABLE)
        );
        // Beginning again replaces a half-sent selection, and no sizes only discards.
        staged.begin(&[size]).unwrap();
        staged
            .append(0, &STANDARD.encode(&archive()[..20]))
            .unwrap();
        staged.begin(&[size]).unwrap();
        staged.append(0, &whole).unwrap();
        staged.begin(&[]).unwrap();
        assert_eq!(staged.take(0), Err(UNAVAILABLE));
    }

    #[test]
    fn sizes_are_bounded_before_any_memory_is_reserved() {
        let staged = StagedBackups::default();
        let smallest = MIN_ARCHIVE_LEN as u64;
        assert!(staged.begin(&[smallest; MAX_BACKUPS]).is_ok());
        for sizes in [
            vec![smallest; MAX_BACKUPS + 1],
            vec![smallest - 1],
            vec![0],
            vec![MAX_BACKUP_BYTES + 1],
            vec![MAX_BACKUP_BYTES, MAX_BACKUP_BYTES],
            vec![u64::MAX, u64::MAX],
        ] {
            assert_eq!(staged.begin(&sizes), Err(UNAVAILABLE), "{sizes:?}");
            assert_eq!(staged.take(sizes.len()), Err(UNAVAILABLE));
        }
    }

    #[test]
    fn a_failure_names_the_backup_by_position_and_never_by_content() {
        assert_eq!(
            run(vec![archive()], vec![phrase("compatibility fixture")]),
            failure("not_sqlite", Some(0))
        );
        assert_eq!(
            run(vec![archive()], vec![phrase("compatibility fixtur")]),
            failure("wrong_passphrase", Some(0))
        );
        assert_eq!(
            run(
                vec![archive(), b"not a backup".repeat(8)],
                vec![phrase("compatibility fixtur"), phrase("x")]
            ),
            failure("wrong_passphrase", Some(0))
        );
        let mut unsupported = archive();
        unsupported[7] = 2;
        assert_eq!(
            run(
                vec![archive(), unsupported],
                vec![phrase("compatibility fixture"), phrase("x")]
            ),
            failure("not_sqlite", Some(0))
        );
        let mut other_costs = archive();
        other_costs[31] = 2;
        assert_eq!(
            run(vec![other_costs], vec![phrase("x")]),
            failure("unsupported_key_derivation", Some(0))
        );
        assert_eq!(
            run(vec![b"not a backup".repeat(8)], vec![phrase("x")]),
            failure("not_a_backup", Some(0))
        );
        assert_eq!(
            run(Vec::new(), Vec::new()),
            failure("invalid_sources", None)
        );
        assert_eq!(
            serde_json::to_string(&Failure {
                code: "over_limit",
                backup: None,
                bytes: Some(2_000_000)
            })
            .unwrap(),
            r#"{"code":"over_limit","bytes":2000000}"#
        );
        assert_eq!(
            serde_json::to_string(&failure("wrong_passphrase", Some(1)).unwrap_err()).unwrap(),
            r#"{"code":"wrong_passphrase","backup":1}"#
        );
        assert_eq!(
            (0..MAX_BACKUPS).map(label).collect::<Vec<_>>().join(" "),
            "backup-1 backup-2 backup-3 backup-4 backup-5 backup-6 backup-7 backup-8"
        );
    }
}
