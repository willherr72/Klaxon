# Legacy import rehearsal

The Convex importer accepts three files: `manifest.json`, `projection.json` and `report.json`. Klaxon Planner for Windows and Android produces them from a Klaxon 1 backup, inside the app. The local [v1 migration exporter](../tools/migration/export_legacy.py) produces the same files from a terminal. The import creates a separate workspace owned by the authenticated caller and preserves the caller’s existing workspace and v1 snapshots.

## Import a Klaxon 1 backup in the app

Use this in Klaxon Planner on Windows or Android. It needs no Python and no terminal.

1. In Klaxon 1, choose **Settings → System → Export backup**, enter a passphrase and save the `.klaxonbak` file. On Android, save it where the system file picker can reach it. Do this on each device that ran Klaxon 1. Keep using Klaxon 1 afterwards: the backup is only read.
2. In an owned Planner workspace, open **Settings → Backup and restore → Legacy import rehearsal**. Under **Klaxon 1 backup**, choose the file and enter its passphrase. If you used Klaxon 1 on more than one device, choose **Add another backup** for each of them, up to eight, so the import reconciles them the way the exporter does for several sources. Check **Rehearsal timezone**.
3. Choose **Review rehearsal**. The app decrypts each backup, reads its database and prepares the import data on the device. This takes a moment per backup. **Review legacy import** then lists the backup files, the size of the import data, **Source manifest SHA-256**, the destination and the time zone. Nothing has been sent at this point.
4. Choose **Create rehearsal**. The rest is the same as for exported files: step 3 onwards under [Run a rehearsal from exported files](#run-a-rehearsal-from-exported-files).

The backup file, the passphrase and the device identity stored in the backup stay on the device. Only the tasks, lanes, steps, reminders, thoughts and day notes go to your Klaxon service, in the same three files the exporter writes. The app labels the backups `backup-1`, `backup-2` and so on in the order you chose them, and those labels appear in the review entries.

| Message | What to do |
| --- | --- |
| The backup did not open with that passphrase. | Enter the passphrase again. Klaxon 1 has no passphrase recovery. If the passphrase is right, the file changed after it was saved, so export a new backup. |
| The backup is not a Klaxon 1 backup. | Choose the `.klaxonbak` file that **Export backup** saved. |
| The backup comes from a version of Klaxon 1 that this import cannot read. | The app reads backups from Klaxon 0.10.3 (schema 16) and from schema 17. Update Klaxon 1, export a new backup and choose that one. |
| The backup is damaged or incomplete. | Export a new backup in Klaxon 1 and choose that one. |
| The backup holds more import data, or more rows and review entries, than the rehearsal limit. | The limits are in the table under [Run a rehearsal from exported files](#run-a-rehearsal-from-exported-files). A backup above them cannot be imported yet. Keep the backup and keep using Klaxon 1. |

The app opens backups of up to 256 MiB each and 384 MiB together. A browser has no native side, so the planner in a browser offers only the exported files. In the apps, **Use exported files instead** switches to them.

### How the app produces the files

The conversion is the Rust crate [`apps/native/legacy-import`](../apps/native/legacy-import). It is a port of the exporter's `legacy_source.py` and `legacy_reconcile.py` and of the Klaxon 1 backup container. For the same backups and labels it returns the bytes that `export_legacy.py export --archive LABEL=FILE` writes, which the importer requires because it checks the SHA-256 of the projection and the report. The crate reads the database image in memory and writes nothing to disk.

Its tests build synthetic databases with the real v1 migrations, export them with the Python exporter, seal the same database images with Klaxon 1's own container code and compare the three files byte for byte. They cover schema 17 and schema 16 backups, write-ahead-log images, every review code the exporter can write, and one to eight sources. Run them from the repository root with Python 3.11 or newer on the path:

```sh
cargo test --manifest-path apps/native/legacy-import/Cargo.toml
```

The Python exporter's `--archive` option decrypts with a helper built from the Klaxon 1 desktop crate. The tests replace that helper with a function that returns the same database image, as the exporter's own tests do, and then check that `--source` and `--source-v16` on the database files give the same three files. Both paths write the same manifest: it records the source label, a fingerprint, counts and states, and nothing about whether the source was an archive or a database file. Exports depend on the row order SQLite returns for equal sort keys, so the comparison holds for the SQLite versions that were compared: 3.46.0 compiled into the app, against the exporter on SQLite 3.46.1 (Linux, Python 3.14) and 3.53.4 (Windows, Python 3.15).

On Windows, [a smoke test](../apps/native/smoke/windows-legacy-backup.mjs) starts the built Planner, sends the sealed fixture backups through its three backup commands and compares the returned files with the exporter's. It runs by hand, as its header describes.

## Run a rehearsal from exported files

Rehearse with disposable SQLite fixtures and a local v2 deployment.

1. Export a synthetic snapshot. Give each source a pseudonymous label. Reconcile all intended sources in the same export.

   ```sh
   python -B tools/migration/export_legacy.py export --source alpha=path/to/synthetic.sqlite --output path/to/export
   python -B tools/migration/export_legacy.py verify --output path/to/export
   python -B tools/migration/export_legacy.py preflight --output path/to/export
   ```

   For a frozen Klaxon 0.10.3 SQLite database, use `--source-v16` and keep its WAL alongside it. You can combine this option with a schema-17 `--source` in the same export. For an encrypted backup from either version, use `--archive alpha=path/to/synthetic.klaxonbak` and enter the passphrase at the local terminal. Settings receives the same three migration files. [Migration source options](../tools/migration/README.md#use-an-encrypted-backup-as-a-migration-source)

2. In an owned planner workspace, open **Settings → Backup and restore → Legacy import rehearsal**. In the Windows and Android apps, choose **Use exported files instead** first. Select the three files from the same export and enter the destination time zone. Settings checks that the manifest is marked complete and that the projection and report match its SHA-256 hashes on the device. Choose **Review rehearsal** to see the transfer size, destination, and time zone. Compare **Source manifest SHA-256** with the value printed by `verify`. If it differs, cancel and select the files from the verified directory.
3. Choose **Create rehearsal** to import the files into a new workspace. A rejected archive leaves the workspace list and source planner data unchanged. If the response is lost, **Retry rehearsal** in the same tab reuses the files and operation ID. If the tab has closed, return to Settings in the source workspace and choose **Browse workspaces**. Match **Source manifest SHA-256**, reminder time zone and UTC creation time. Use **Next** to inspect additional pages. Select **Review import results** on the matching workspace to open its Settings. Browsing and reviewing a saved run require no upload.
4. Choose **Open rehearsal → Review import results** to see the run outcome, archive hash, issue codes and table counts. Select **Quarantined**, **Divergent** or **Deleted**, then **Show held records** to inspect the corresponding legacy IDs and issue codes. Keep the local evidence files for comparing the original candidate values.

For API clients, `imports:rehearse` takes the source `workspaceId`, a UUID `operationId`, an IANA `timezone` and the exact UTF-8 file contents as `manifest`, `projection` and `report`. The response identifies the new workspace and run by public ID. The server checks artifact hashes, report totals, reconciliation decisions, tombstone observations and version hashes in the same transaction that creates the destination. The existing two-step `imports:createWorkspace` and `imports:apply` calls remain available for a separately created empty rehearsal. In the rehearsal, `imports:reviewSummary` retrieves the latest run summary, `imports:get` retrieves a specific run and `imports:listHolds` pages through a selected mapping state.

Settings chooses the import method from the total UTF-8 file size and the number of projected rows and review entries, including candidate variants. Both methods accept up to eight source labels. The same limits apply to a backup opened in the app, measured on the import data it produces.

| Method | Maximum combined bytes | Maximum entries | When the workspace opens |
| --- | ---: | ---: | --- |
| Single transaction | 524,288 | 1,000 | All records, mappings and activity commit together. |
| Resumable batches | 1,048,576 | 2,000 | The final batch commits and grants the owner access. |

For a larger rehearsal, **Create rehearsal** uploads and validates the complete export once, then saves up to 200 reconciled identities per transaction. Closing the tab stops it from requesting further batches. A request already sent can still commit. Back in the source workspace, select **Settings → Find unfinished rehearsals**, match the manifest digest and reminder time zone, then choose **Resume rehearsal**. The server returns the saved checkpoint. You can resume from another signed-in session without selecting the files again. A completed run appears under **Browse workspaces**. To abandon an unfinished run, choose **Discard rehearsal**, verify the manifest and workspace ID, then choose **Confirm discard**. **Keep rehearsal** closes the confirmation without changing the saved run. Cleanup removes the private destination, its partially imported records and the remaining staged export data. Once cleanup starts, the import cannot resume. If the tab closes or loses its connection, return to **Find unfinished rehearsals** and choose **Continue discard**. The source workspace and completed rehearsals remain available.

API clients call `imports:beginRehearsal` with the same source arguments as `imports:rehearse`. To advance, call `imports:continueRehearsal` with the source `workspaceId`, original `operationId` and `expectedBatch` set to the returned `completedBatches`. An earlier checkpoint returns current progress without repeating its writes. Stop when `complete` is true. To recover an unfinished run, page through `imports:pendingRehearsals` in its source workspace. For discard, call `imports:discardRehearsal` with the same source workspace and operation ID, the reviewed `expectedBatch`, and `expectedCleanupStep` initially set to zero. Use the returned `cleanupStep` for the next request until `discarded` is true. Pending rows include the cleanup checkpoint after discard begins. Each request deletes up to 64 mappings and their imported records, and up to four staged parts. The source workspace keeps audit events for staging and discard. The original operation receipt stores the final checkpoints so a repeated request can confirm completion.

Run `preflight` before selecting exported files in Settings. It checks the completed export locally and prints counts for each limit. Exit `0` means the export fits the archive limits. The server still validates its contents and reports held records. Exit `2` means it exceeds a limit. Keep the complete export and its reconciliation evidence together. Exports above the current limits need a larger-import path before cutover. Exit `1` indicates an unreadable, incomplete or invalid input. Settings also checks the selected files against the archive limits before offering to create a rehearsal.

The [registered capacity test](../apps/backend/test/migration-capacity.session.mjs) covers two schema-17 SQLite archives at exactly 1,000 entries and 524,288 UTF-8 bytes each. The capture-heavy archive produced a 566,539-byte portable backup. The mixed archive included 249 tasks and 498 linked steps and produced a 492,872-byte backup. Replaying each import returned the same rehearsal, restoring it reproduced the archive byte for byte, and the CLI comparison found zero differences against its source projection. Both 1,001-entry controls were rejected by the single-transaction endpoint before a workspace was created.

The [batched planner test](../apps/web/test/large-rehearsal.loopback.mjs) used 2,000 entries and 1,048,576 source bytes, including 330 tasks and 660 steps. It withheld the first committed batch response and closed the browser context. A fresh session resumed the same run. The tenth batch published it, the CLI found zero field differences, and restoring the 1,036,173-byte portable backup reproduced the same bytes. [Portable backup limits](backup-restore.md)

A separate Settings test withheld the first committed discard response after two import batches. A fresh browser session finished cleanup. Database inspection confirmed removal of the private workspace, import run, mappings, staged parts and partially imported records. The source workspace and a completed rehearsal each exported byte for byte as before. [Discard regression](../apps/web/test/discard-rehearsal.loopback.mjs)

Replaying the same archive and timezone returns the same run and keeps destination rows and mappings unique. A different archive or timezone in the same rehearsal workspace returns `LEGACY_IMPORT_ARCHIVE_CONFLICT`. An operation ID already used for different inputs in the same workspace returns `OPERATION_ID_CONFLICT`. Import an independently reconciled archive into its own rehearsal workspace.

## Verify what arrived

A phone can contain a task whose lane and steps appear only in the desktop backup. Supply both frozen sources in the same export. Open the task in the rehearsal and check its lane, step order and completion flags. The exporter matches typed legacy IDs across devices and holds a child for review if its parent is missing, deleted or unresolved.

If two devices show different parts of the same board, compare the lane ranks in the rehearsal with both originals. For example, a phone showing Draft before Review and a desktop showing Review before File together establish Draft, Review, File. If an earlier export placed File before Draft, regenerate from the frozen sources into a new directory and review the new rehearsal before switching. The original export remains available for comparison.

| Source | Destination behavior |
| --- | --- |
| Lanes and steps | Use the reconciled array order as the destination rank, including tied legacy ranks. Steps link to their imported parent and retain their completion flag. |
| Silent tasks | Pending maps to `ready` and completed maps to `done`. A genuine nonzero legacy due instant becomes an instant deadline, with the source date-intent warning retained. Fractional ranks are preserved, ties use the reconciled order, and an absent rank sorts after the ranked tasks in its lane. Completion timestamps remain absent when v1 supplied only a completion flag. Unsupported states or scheduling metadata are held for review. |
| Reminders | Retain state, due instant, snooze and recurrence. Rules retain `legacy_utc` semantics, and the supplied timezone is stored on the reminder. Imported reminders have no next trigger, occurrence, scheduled job or delivery registration. |
| Captures and day notes | Preserve capture bodies and tags, note bodies including empty notes, and exact local-date keys. |
| Attribution and preferences | Keep legacy attribution as text. The allowlisted legacy sort preference is recorded as unapplied in the run diagnostics. |

Compare imported rows and relationship order to the local projection. Each destination keeps the source projector’s public UUID. The import ledger maps the original SQLite table and legacy ID in the rehearsal workspace. Silent tasks and ordinary reminders share the original `reminders` identity namespace. Counts use projected rows and held source identities rather than the sum of physical rows across device snapshots. Tombstone counts describe reconciliation evidence. Source manifests retain per-device counts.

`needs_reconciliation` means the run contains rejected or divergent evidence, or an unresolved source issue. A valid selected version can still be imported while an older malformed candidate keeps its own hash, timestamp, and issue codes on the mapping. The run reports the candidate issue even when the destination row was imported. The hold query lists mappings by their identity-level state. Use the local report to inspect malformed candidates for imported identities.

`verified` indicates that the supplied artifacts passed checksum and internal consistency checks and the accepted projection was materialized. The hashes are supplied by the exporter, and Convex receives only the artifacts. An internally consistent archive can still omit or alter information from the original SQLite snapshot. Keep the original snapshot and compare an independently regenerated export when source provenance or completeness matters. Source versions, order observations, and report payloads remain in the local artifacts while the destination keeps bounded diagnostics, hashes, and timestamps. Malformed row identities can only be counted.

## Compare the downloaded rehearsal

When comparing a monthly reminder, check its rule and its next due date separately. V1 stores a selected day from 1 through 31 but schedules repeats for days 29–31 on day 28 UTC every month. The rehearsal preserves the saved number in the editor and shows the effective UTC day in reminder details. The due date is displayed in the reminder’s time zone and can fall on the preceding local date.

Before editing the rehearsal, find its entry in **Your workspaces**, check its **Import outcome**, match its source manifest and time zone, and record the displayed workspace public ID. Two rehearsals with the same name can have different outcomes. Open **Review import results** for the matching entry and confirm the ID in the planner URL. Choose **Export workspace**, then **Download details → Save download details**. Use both downloaded files, the recorded ID, the rehearsal time zone and the directory containing the three original exporter files. The command runs locally using Python 3.10+, the Node version pinned in `.node-version`, and the installed `apps/backend` dependencies.

```sh
python -B tools/migration/export_legacy.py compare --output path/to/export --backup path/to/klaxon-workspace.json --timezone America/Chicago --workspace-public-id REHEARSAL_PUBLIC_ID --backup-details path/to/download-details.json --source-manifest-sha256 IMPORT_ARCHIVE_HASH
```

Copy `REHEARSAL_PUBLIC_ID` from **Your workspaces** and `IMPORT_ARCHIVE_HASH` from **Review import results → Archive hash** in that workspace. The command checks the local source manifest against the recorded import, then checks the workspace ID and the downloaded backup against its details. A mismatch exits before the comparison report. Retain **Destination file SHA-256** with the accepted cutover baseline. The download details are an unsigned local record. For a contents-only comparison, omit the source hash, workspace ID and download details options.

**Destination differences** identify records, fields or ordering that differ from the expected import. A fresh import names its workspace **Legacy import rehearsal**. If the exported workspace name differs, the command reports `workspaceName differs.` and exits with code 2. It checks task order within each status and among tasks with the same deadline instant. It also checks captures with the same creation time and reminders with the same due time.

For tasks, captures and day notes, the comparison checks the relative order of the records in the archive. Restore uses that order when search results tie. Two different notes can match a search equally well, so a change in archive order can affect which note fits on the first page even when every date and body is unchanged. An owner edit after import can also produce a difference.

**Source issues requiring review** can remain even when every projected record matches. When devices disagree at the latest edit timestamp, the comparison prints the entry's zero-based position in the local `report.json` and the differing field names. For example, `(reminders) fields=snoozeUntil` directs you to the two proposed snooze times in that entry. Older versions are retained in the report and excluded from this field comparison.

Two devices can likewise disagree on a Thought at the same timestamp. The importer holds both versions, so the capture is absent from the rehearsal. To resolve that case before cutover:

1. In **Review import results**, choose **Divergent → Show held records** and find the `thoughts` row. In the original export’s local `report.json`, match its legacy ID to a `divergences` entry with `kind: "captures"`. Compare the candidates’ `record.body`, tags, and `origins` to decide which text and tags to keep.
2. Retain the original snapshots, export directory and rehearsal. While v1 is still authoritative, save the reviewed content on the **existing Thought** in v1. Creating another Thought gives it a different identity and leaves the original conflict in place. If v1 writes are already frozen, agree on a new edit and freeze window before making this change.
3. Freeze and back up the devices again. Export and verify all sources with their original labels in a **new directory**. In Settings, create a new rehearsal from those files and check its new archive hash. Confirm that the reviewed capture appears in Inbox and compare the downloaded workspace with the new export. Other unresolved records still require their own review.

Exit code `0` means the projected records match and the source has no unresolved issues under the importer’s rules. Code `2` means the comparison ran and found a difference or an unresolved source issue. Code `1` means the inputs could not be validated or compared. Keep the original SQLite snapshots for source provenance and review the exporter’s observations before approving a cutover.

## Verification

The [backup import tests](../apps/web/test/legacy-backup.test.mjs) run the Windows and Android builds of the Settings section in a browser with a stand-in for the native side. They check that the page sends each chosen backup byte for byte with its own passphrase, that nothing reaches the service before **Create rehearsal**, that the passphrase is not kept in a recovered draft, and the message for each refusal. The conversion itself is covered by the crate's tests described above.

The registered endpoint tests use byte-for-byte CLI artifacts from synthetic exports. They check owner authorization, scope and replay, checksums, rejection of inconsistent reports with refreshed checksums, retention of malformed candidates alongside selected versions, source and destination holds, ordered joins, absent delivery data, and rollback after a forced failure following the writes. Transaction rollback covers an interrupted attempt. An already committed rehearsal stays in its separate workspace and replays its existing run. To recheck a historical import with the current importer, use a new rehearsal workspace. The v1 device restore and cutover procedure is covered in [Legacy migration](migration.md).

The Windows loopback test reconciles two synthetic schema-17 devices, imports their records, and restores the portable backup into a second workspace. A capture present on just one device survives. An explicit deletion removes a capture edited at the deletion time, while a later edit survives. A deleted step stays deleted even when the other device edited it later. Both workspaces export the same archive. In each workspace the snoozed reminder appears in Due, a worker claim returns `dormant`, and occurrence history stays empty. Run `node --test apps/backend/test/migration.session.mjs` with the cached local Convex backend. [Round-trip regression](../apps/backend/test/migration.session.mjs)

The [Settings rehearsal test](../apps/web/test/legacy-rehearsal.loopback.mjs) combines a frozen schema-16 phone database with a schema-17 desktop database. In the rehearsal Inbox, the owner can read the phone-only capture and open the completed desktop task to check both steps, their order and completion. Settings holds a separate capture whose bodies differ at the same timestamp. The run shows `equal_timestamp_conflict`, and the held record shows `unresolved_version`. The reminder stays dormant and both source databases remain byte-identical.

That test also exercised the download comparison end to end. With matching details it reported zero destination differences and retained the unresolved source hold. It rejected an edited download paired with stale details. Restoring the baseline into another workspace produced an identical archive, and its new download details caused the comparison to reject it for the original workspace.

A second loopback case modeled a later owner save on the same Thought in a fresh desktop snapshot. Settings created a new rehearsal and showed **Verified**. Inbox displayed the reviewed text and the phone-only capture. The downloaded workspace matched the new source export with zero unresolved source issues. The first rehearsal kept its original conflict and portable backup. The personal workspace and both original SQLite snapshots stayed unchanged.

```sh
cd apps/backend
npm test -- legacyImport
```
