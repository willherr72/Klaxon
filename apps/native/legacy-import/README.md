# Klaxon 1 backup import

This crate turns encrypted Klaxon 1 backups (`.klaxonbak`) into the three files the Planner's legacy importer accepts: `manifest.json`, `projection.json` and `report.json`. The Windows and Android Planner apps call it from **Settings → Legacy import rehearsal**. It has no Tauri dependency.

```rust
let export = klaxon_legacy_import::convert(vec![BackupSource {
    label: "backup-1".into(),
    archive: bytes_of_the_klaxonbak_file,
    passphrase: Zeroizing::new(passphrase),
}])?;
// export.manifest, export.projection, export.report
```

For the same backups and labels the text is byte for byte what `tools/migration/export_legacy.py export --archive LABEL=FILE` writes. The importer checks SHA-256 hashes of the files, so anything else would be refused. One to eight backups can be converted together, and they are reconciled as the exporter reconciles several sources.

| File | Ported from |
| --- | --- |
| `src/container.rs` | `src-tauri/src/backup/container.rs` and the checks in `src-tauri/examples/migration_archive_db.rs` |
| `src/source.rs` | `tools/migration/legacy_source.py` |
| `src/reconcile.rs` | `tools/migration/legacy_reconcile.py` |
| `src/json.rs` | Python's `json.dumps`, `json.loads` and `repr(float)` as the exporter uses them |

A backup is decrypted in the buffer it arrived in, and SQLite reads the database image from that buffer. The passphrase, the derived key and the device identity inside the backup are never returned, logged or written anywhere, and the buffers that held them are wiped. Every refusal has its own `ErrorKind`: not a backup, unsupported container version, unsupported Argon2 costs, wrong passphrase or damaged file, incomplete payload, no SQLite image, unsupported schema, incomplete migration history and damaged database.

## Tests

```sh
cargo test --manifest-path apps/native/legacy-import/Cargo.toml
```

The parity tests need Python 3.11 or newer with SQLite FTS5 (`python3`, or the program named in `KLAXON_PYTHON`). `tests/oracle.py` builds synthetic databases with the real v1 migrations and exports them with the Python exporter. The Rust test seals each database image with Klaxon 1's own `seal`, compiled straight from `src-tauri/src/backup/container.rs`, converts it and compares all three files. The fixtures cover schema 17 and schema 16, write-ahead-log images, tombstones, steps, repeating reminders, captures, day notes, text that is easy to escape differently, values of the wrong SQLite type, fractional ranks across the range of doubles, and one to eight sources that disagree. Images the exporter refuses must be refused with the matching error. Klaxon 1's container tests, including its known-answer archive, run in the same test binary.

A larger backup is built and timed on request:

```sh
KLAXON_LARGE_MIB=64 cargo test --release --manifest-path apps/native/legacy-import/Cargo.toml --test python_parity large -- --ignored --nocapture
```
