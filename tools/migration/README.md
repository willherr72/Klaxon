# Klaxon v1 migration export

Run from the repository root with Python 3.10 or newer and SQLite with FTS5. Name each source with a pseudonym and keep the output directory local. The `export` command opens each explicitly named SQLite file in read-only mode and takes an in-memory SQLite online backup. SQLite reads committed WAL pages and excludes pending transactions.

For a schema-17 source, export and verification against source files require all 17 migration records, including when reading a database from an encrypted backup. If a record is missing, keep the original file and check an independently saved snapshot from the same device.

```powershell
python tools/migration/export_legacy.py export --source 'device-a=C:/fixtures/device-a.sqlite' --source 'device-b=C:/fixtures/device-b.sqlite' --output C:/fixtures/export
python tools/migration/export_legacy.py verify --output C:/fixtures/export
python tools/migration/export_legacy.py verify --output C:/fixtures/export --source 'device-a=C:/fixtures/device-a.sqlite' --source 'device-b=C:/fixtures/device-b.sqlite'
python tools/migration/export_legacy.py preflight --output C:/fixtures/export
python tools/migration/export_legacy.py compare --output C:/fixtures/export --backup C:/fixtures/rehearsal.json --timezone America/Chicago
python -B -m unittest discover -s tools/migration -v
```

The `compare` and `rollback-diff` commands also use the Node version in `.node-version` and the installed `apps/backend` dependencies. They validate each downloaded workspace backup locally. Use `compare` for a new import and `rollback-diff --baseline FILE --frozen FILE` for later edits to the same accepted workspace. The latter matches records by collection and public ID, checks field values and the relative order of retained records in collections where creation order can affect the planner, and reports positions in the archives without printing record IDs or contents. [Rehearsal comparison](../../docs/v2-legacy-import.md#compare-the-downloaded-rehearsal) · [Rollback procedure](../../docs/migration.md#owner-approved-cutover-and-rollback)

For cutover, identify the intended rehearsal in Settings and save **Download details** alongside the exported workspace. Add `--source-manifest-sha256 HASH --workspace-public-id ID --backup-details FILE` to `compare`. Copy the hash from **Review import results → Archive hash**. The command checks the local source export against the selected import and checks the download’s workspace and SHA-256 against its details. Keep the destination file SHA-256 printed by the comparison.

For rollback, supply both details files and the workspace public ID recorded at cutover. Each archive must match its recorded SHA-256 and each record must name that workspace. The frozen download must have a later UTC request time than the baseline. Reversed, simultaneous, repeated, or incomplete records exit `1` before any differences are printed. With both files verified and decoded, exit `0` means their portable contents match and `2` lists changes for review.

```powershell
python -B tools/migration/export_legacy.py rollback-diff --baseline backups/cutover.json --frozen backups/rollback.json --workspace-public-id $workspacePublicId --baseline-details backups/cutover-details.json --frozen-details backups/rollback-details.json
```

Plain `verify` checks the completed manifest and the two artifact hashes. With `--source`, supply every original label. The command opens each SQLite database read-only, repeats extraction and reconciliation, and checks the recorded per-source evidence and exact projection and report hashes. Exit `0` means the evidence matches. Compare the printed **Source manifest SHA-256** with the value in Settings before creating the rehearsal. The saved import result identifies that same manifest under **Archive hash**. A mismatch, unreadable source, missing artifact or incomplete export returns `1`. Verification leaves the export directory untouched.

Keep any associated WAL beside its database. Each read sees one committed SQLite snapshot. Freeze writes across devices to compare their final states. The check covers fields used by the exporter, observed order, and reconciliation evidence. Device identities, excluded tables and differences in SQLite file layout require separate verification. Holds in a matching report still require review. The tests use disposable databases created by the v1 migrations in `spikes/migration/probe.py`. Independently retain the v1 rollback archive as described in `docs/migration.md`.

## Use an encrypted backup as a migration source

Klaxon Planner for Windows and Android opens a `.klaxonbak` in **Settings → Legacy import rehearsal** and produces the same three files without this exporter. [Import a Klaxon 1 backup in the app](../../docs/v2-legacy-import.md#import-a-klaxon-1-backup-in-the-app) The steps below are for a terminal, and for verifying an export against frozen databases.

The exporter also accepts the encrypted `.klaxonbak` that v1 creates in Settings on Android or Windows. Use Python 3.11 or newer with SQLite deserialization and FTS5, the local Cargo toolchain and the locked v1 desktop build dependencies. Keep the archive on the local machine. Use a distinct label for each installation and enter each backup passphrase at its hidden terminal prompt.

```sh
python -B tools/migration/export_legacy.py export --archive phone=backups/phone.klaxonbak --source desktop=frozen/desktop.sqlite --output rehearsal-export
python -B tools/migration/export_legacy.py verify --archive phone=backups/phone.klaxonbak --source desktop=frozen/desktop.sqlite --output rehearsal-export
```

The Rust helper authenticates the archive and passes its declared schema and database image to Python in memory. The exporter checks the database against that schema before writing the planning projection, reconciliation report and manifest. Keep those files private because they contain planner data. The embedded device identity stays out of the migration output. Verification against the same archive establishes reproducibility. For cutover, compare the projection with independent final device snapshots, including committed WAL edits, and verify the rollback identity separately.

For Klaxon 0.10.3 (schema 16) and schema-17 backups, pass the original encrypted archive directly to `--archive`. Keep the archive for rollback and leave v1 installed alongside Planner. Schema 16 predates task steps. The migration checks the historical database layout and emits an empty steps collection in the same planning format used for schema 17.

When rehearsing from frozen SQLite copies, use `--source-v16` for a 0.10.3 database and `--source` for a schema-17 database. Keep each committed WAL beside its database. Both options can be used together during export and verification.

```sh
python -B tools/migration/export_legacy.py export --source-v16 phone=frozen/phone.sqlite --source desktop=frozen/desktop.sqlite --output rehearsal-export
```

To compare an encrypted archive export with independently frozen original databases, supply the same labels to `verify` and point each label at the corresponding SQLite copy. The verifier reads a private snapshot and compares the projected planning records. Retain the encrypted archives and their matching device identities for rollback.

## Verify the device identity in an encrypted backup

```sh
python -B tools/migration/verify_backup_identity.py --archive backups/device-a.klaxonbak --identity frozen/device-a/klaxon-iroh-secret.bin
```

Run this from a terminal on the development machine with Cargo on the path, the repository's v1 desktop build prerequisites and its locked dependencies available locally. The command builds the v1 reader offline before prompting for the archive passphrase. It passes the UTF-8 input directly to the helper through a private pipe. The helper opens the two named files read-only and decrypts the archive in memory. The result reports a match (`0`), a mismatch between two valid 32-byte identities (`2`), or an inconclusive check (`1`). Use the source verifier above for SQLite planning data. Keep each device's original identity paired with its snapshot throughout the rehearsal.

## Check rehearsal capacity

Run `preflight` on the completed export directory before selecting its three files in Settings. It reads locally and prints aggregate measurements. It verifies the manifest checkpoint and artifact checksums, UTF-8 and JSON syntax (including duplicate keys), export envelope versions, source summaries and labels, projected collection counts and state tallies, issue and tombstone tallies, and the array shapes used for counting. The registered importer validates the full archive, including record identities, relationships, and reconciliation decisions.

| Archive measurement | Single transaction | Resumable batches |
| --- | ---: | ---: |
| Combined original UTF-8 bytes of `manifest.json`, `projection.json`, and `report.json`, including whitespace | ≤524,288 | ≤1,048,576 |
| Named sources in the manifest | 1–8 | 1–8 |
| Rehearsal work units | ≤1,000 | ≤2,000 |

Every projected record, tombstone, report issue, divergence decision, and candidate within a divergence contributes one work unit. A projection with 1,000 records and one report issue uses 1,001 units. Each projected row may contain up to 500 tags and up to 500 weekday entries in a weekly recurrence. A longer array causes a row hold during import. The command reports both maxima and the number of rows exceeding either limit.

Exit `0` means the complete export fits the archive limits. Exit `2` means its measurements exceed at least one archive limit. Keep all files together with their review evidence for a future importer that supports that capacity. Exit `1` indicates a read, integrity, or structural validation error. Return to the original export directory or generate a fresh export from the same source snapshots.

## Artifacts

All three JSON files have a `format`, `version` of `1`, and `sourceSchemaVersion` of `17`.

| File | Contents |
| --- | --- |
| `projection.json` | `records` buckets for `lanes`, `tasks`, `steps`, `reminders`, `captures`, and `dayNotes`. `observedOrder` retains per-origin public-ID sequences for lanes, tasks by lane, and steps by task. `tombstones` retain deletion timestamps, contributing origins, observed kinds, and the resolution. `preferences` contains agreed values from the allowlist. |
| `report.json` | `issues` with `review` or `quarantine` severity, counts per code, output counts by kind and state, tombstone outcomes, and `divergences` with the competing projected records, origins, hashes, and resolution. Invalid candidates have a row hash and bounded diagnostics. |
| `manifest.json` | Source fingerprints and counts by pseudonym, SHA-256 for each artifact, and a `writing` or `complete` checkpoint. Source fingerprints cover the extraction inputs and observed legacy order. |

Artifacts use compact UTF-8 JSON with sorted object keys, preserved array order, and no terminal newline. Verify the SHA-256 of the file bytes before reading the projection. An interrupted export can resume by running the same `export` command with the same aliases and source fingerprints. It reuses verified artifacts and publishes missing ones. An identical completed export verifies the artifacts and leaves their bytes and timestamps intact. Use a fresh output directory when the source projection changes. The directory also contains an empty `.export.lock` file used to prevent concurrent publication.

## Field and ordering contract

Every record has `legacyId`, `publicId`, `createdAt`, and `updatedAt`. Public IDs are UUIDv5 under namespace `524cd2e5-2d3e-45a0-ada3-acd15f5c24b8` with the name `<bucket>:<legacyId>`. Scope destination identity by workspace, bucket, and legacy ID. Day notes use the exact local `YYYY-MM-DD` as `legacyId` and `localDate`. Their empty bodies are preserved.

| Bucket | Additional fields |
| --- | --- |
| `lanes` | `name`, `orderIndex`, `isDefault` |
| `tasks` | `lanePublicId`, optional fractional `rank`, `title`, optional `description`, `tags`, `priority`, `state`, optional `dueAt`, `attribution` |
| `steps` | `taskPublicId`, `title`, `completed`, integer `rank` |
| `reminders` | `title`, optional `description`, `tags`, `priority`, `state`, `dueAt`, optional `snoozeUntil`, optional `recurrence` and `recurrenceBasis`, `attribution` |
| `captures` | `body`, `tags` |
| `dayNotes` | `localDate`, `body` |

Task and reminder priorities use `low`, `normal`, or `high`. Their states retain v1’s `pending`, `fired`, `snoozed`, `dismissed`, and `completed`. `attribution` holds legacy `source` and optional `externalId` as data. Pending v2 provider links require a verified connection. Recurrence retains `daily`, `weekly` with Monday as `0`, `monthly` with the stored day, or `interval` with `everySeconds`. Rules carry `recurrenceBasis: "legacy_utc"`. Unexpected recurrence or snooze metadata on a silent task is preserved when valid and flagged in the report. A task `due_at` of zero omits `dueAt`. Other task instants keep their millisecond value and receive a date-intent review flag. Sound references receive a presence-only report entry. The preference allowlist currently contains `list_sort_order` with `date_asc` or `date_desc`.

Read lane, task, and step arrays in their published order when importing. Lanes use `orderIndex`, then `createdAt`. For tied lanes, the exporter combines the relative orders observed on all devices. If several orders fit, it keeps the known relationships and flags the choice for review. It gives priority to the fullest device sequence (breaking ties by source label), then legacy ID. If devices contradict each other, the report flags the conflict and the export falls back to that priority order. Tasks use lane order, then their original fractional rank, newest update, due instant, and legacy ID. Steps use task order, then rank and legacy ID. If the reconciled lane set needs a default, it prefers the seeded v1 lane when eligible, then the first eligible lane in published order, with a report entry. A projection without any valid lane requires review before restore.

## Reconciliation and adapter handoff

For a same-kind key, the newest `updatedAt` wins when validated. Distinct valid payloads with equal newest timestamps, malformed competing versions at or above the newest valid timestamp, and IDs observed as both tasks and reminders are quarantined. Tombstones apply to the observed v1 entity kind and beat row updates at or before the deletion time. Step tombstones beat newer edits as in v1. The report flags untyped tombstones matching more than one kind. Day notes are outside the v1 tombstone namespace. Tasks and steps require their referenced parents to survive reconciliation.

Review the report before mapping the projection into a destination archive. The destination adapter owns workspace and user identity, v2 task status and date semantics, timezone policy, and import checkpoints. In particular, v1 persisted a monthly day through `31` while the scheduler clamped days above `28`. The destination recurrence policy needs an explicit decision. Import lanes before tasks and tasks before steps. Keep reminder delivery disabled throughout import and restore verification.
