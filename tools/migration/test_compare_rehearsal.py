"""Compare a local CLI export against a portable workspace download."""

import hashlib
import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CLI = Path(__file__).with_name("export_legacy.py")
sys.path.insert(0, str(ROOT / "spikes" / "migration"))
from probe import seed_fixture


class CompareTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.source = self.root / "desktop.sqlite"
        self.output = self.root / "export"
        self.backup = self.root / "private-filename.json"
        seed_fixture(self.source)
        with closing(sqlite3.connect(self.source)) as db, db:
            db.executescript("""
                DELETE FROM reminders;
                DELETE FROM task_steps;
                DELETE FROM thoughts;
                DELETE FROM day_notes;
                DELETE FROM task_lanes WHERE is_default=0;
                UPDATE task_lanes SET created_at=1,updated_at=2,name='Révision 🧭';
                DELETE FROM settings;
                INSERT INTO settings VALUES('private-key','private-value');
            """)
        self.export()
        lane = json.loads((self.output / "projection.json").read_bytes())["records"]["lanes"][0]
        self.payload = dict(workspaceName="Legacy import rehearsal", projects=[], tasks=[], taskSteps=[],
                            reminders=[], captures=[], dayNotes=[], preferences=[], dayPlans=[], timeBlocks=[],
                            externalLinks=[], lanes=[dict(publicId=lane["publicId"], createdAt=1, updatedAt=2,
                                                        revision=1, rank=0, isDefault=True, name=lane["name"])])
        self.download()

    def run_cli(self, *args):
        return subprocess.run([sys.executable, "-B", str(CLI), *map(str, args)], cwd=self.root,
                              text=True, capture_output=True, encoding="utf8", timeout=25)

    def export(self):
        result = self.run_cli("export", "--source", "a=" + str(self.source), "--output", self.output)
        self.assertEqual(result.returncode, 0, result.stderr)

    def download(self, payload=None):
        canonical = payload or json.dumps(self.payload, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
        checksum = hashlib.sha256(canonical.encode()).hexdigest()
        self.backup.write_bytes(('{"format":"klaxon.workspace","version":1,"checksum":"' + checksum +
                                 '","payload":' + canonical + '}').encode())

    def compare(self, status, timezone="US/Central"):
        result = self.run_cli("compare", "--output", self.output, "--backup", self.backup, "--timezone", timezone)
        self.assertNotIn("private-", result.stdout + result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        self.assertEqual(result.returncode, status, result.stderr + result.stdout)
        return result.stdout

    def test_field_match_and_changed_valid_download(self):
        out = self.compare(0)
        fingerprint = hashlib.sha256((self.output / "manifest.json").read_bytes()).hexdigest()
        self.assertIn("Source manifest SHA-256: " + fingerprint, out)
        self.assertIn("Destination differences: 0", out)
        self.assertIn("Source issues requiring review: 0", out)
        self.assertIn("Other source observations in report.json: 1", out)
        self.payload["lanes"][0]["name"] = "private-name"
        self.download()
        self.assertIn("Destination differences: 1", self.compare(2))
        # ECMAScript serializes this number as 1e-7 rather than Python's 1e-07.
        self.download(json.dumps(self.payload, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
                      .replace('"rank":0', '"rank":1e-7'))
        self.compare(2)

    def test_changed_rehearsal_workspace_name_is_reported_without_its_value(self):
        self.payload["workspaceName"] = "Private renamed workspace"
        self.download()
        out = self.compare(2)
        self.assertIn("Destination differences: 1", out)
        self.assertIn("workspaceName differs.", out)
        self.assertNotIn(self.payload["workspaceName"], out)

    def test_two_devices_jointly_determine_the_board_lane_order(self):
        phone = self.root / "phone.sqlite"
        phone.write_bytes(self.source.read_bytes())
        for device, lanes in ((self.source, ["B", "C"]), (phone, ["A", "B"])):
            with closing(sqlite3.connect(device)) as db, db:
                db.executemany("INSERT INTO task_lanes VALUES(?, ?, 4, 0, 1, 2)",
                               [(name, name) for name in lanes])
        self.output = self.root / "combined"
        sources = ("--source", f"desktop={self.source}", "--source", f"phone={phone}")
        for command in ("export", "verify"):
            result = self.run_cli(command, "--output", self.output, *sources)
            self.assertEqual(result.returncode, 0, result.stderr)
        rows = json.loads((self.output / "projection.json").read_bytes())["records"]["lanes"]
        tied = [row for row in rows if not row["isDefault"]]
        self.assertEqual([row["name"] for row in tied], ["A", "B", "C"])
        for rank, row in enumerate(tied, start=1):
            self.payload["lanes"].append(dict(publicId=row["publicId"], createdAt=1, updatedAt=2,
                                              revision=1, rank=rank, isDefault=False, name=row["name"]))
        self.download()
        self.assertIn("Destination differences: 0", self.compare(0))
        self.payload["lanes"][1]["rank"], self.payload["lanes"][2]["rank"] = 2, 1
        self.download()
        self.assertIn("Destination differences: 2", self.compare(2))

    def test_unobserved_tombstone_requires_review(self):
        with closing(sqlite3.connect(self.source)) as db, db:
            db.execute("INSERT INTO tombstones(id,deleted_at) VALUES('private-removed',12)")
        self.output = self.root / "second"
        self.export()
        out = self.compare(2)
        self.assertIn("Destination differences: 0", out)
        self.assertIn("Unresolved source tombstones: 1", out)

    def test_conflicting_snoozes_identify_the_report_entry_and_only_the_tied_fields(self):
        phone = self.root / "phone.db"
        previous = self.root / "previous.db"
        for path, title, until, edited in ((phone, "private-alarm", 773222, 12),
                                            (previous, "private-old-title", 773111, 11),
                                            (self.source, "private-alarm", 773333, 12)):
            if path != self.source:
                path.write_bytes(self.source.read_bytes())
            with closing(sqlite3.connect(path)) as db, db:
                db.execute("""INSERT INTO reminders(id,title,due_at,priority,state,snooze_until,created_at,updated_at)
                              VALUES('private-id',?,100,1,'snoozed',?,1,?)""", (title, until, edited))
        self.output = self.root / "combined"
        result = self.run_cli("export", "--source", f"desktop={self.source}", "--source", f"phone={phone}",
                              "--source", f"previous={previous}", "--output", self.output)
        self.assertEqual(result.returncode, 0, result.stderr)
        decisions = json.loads((self.output / "report.json").read_bytes())["divergences"]
        index = next(i for i, row in enumerate(decisions) if row["legacyId"] == "private-id")
        self.assertEqual(decisions[index]["outcome"], "unresolved_version")
        out = self.compare(2)
        self.assertIn("Destination differences: 0", out)
        self.assertIn(f"Source conflict in report.json divergences[{index}] (reminders) fields=snoozeUntil", out.splitlines())
        for value in ("773111", "773222", "773333"):
            self.assertNotIn(value, "\n".join(line for line in out.splitlines() if line.startswith("Source conflict ")))

    def test_cutover_checks_download_workspace_and_exact_archive_before_reporting(self):
        args = ("compare", "--output", self.output, "--backup", self.backup, "--timezone", "America/Chicago")
        workspace = "private-intended-workspace"
        path = self.root / "details.json"
        digest = hashlib.sha256(self.backup.read_bytes()).hexdigest()
        details = dict(format="klaxon-workspace-download", version=1, filename="download.json",
                       requestedAt="2026-11-28T12:00:00.000Z", workspacePublicId=workspace, sha256=digest)
        path.write_text(json.dumps(details))
        flags = ("--workspace-public-id", workspace, "--backup-details", path)
        matched = self.run_cli(*args, *flags)
        self.assertEqual(matched.returncode, 0, matched.stderr)
        self.assertIn("Destination file SHA-256: " + digest, matched.stdout)
        self.assertIn("Destination differences: 0", matched.stdout)
        for invalid in (flags[:2], flags[2:], ("--workspace-public-id", "private-copy", *flags[2:])):
            rejected = self.run_cli(*args, *invalid)
            self.assertEqual(rejected.returncode, 1, rejected.stderr)
            self.assertEqual(rejected.stdout, "")
            self.assertNotIn("private-", rejected.stderr)
        # The portable payload and its internal checksum still match.
        with self.backup.open("ab") as archive:
            archive.write(b"\n")
        self.compare(0)
        changed = self.run_cli(*args, *flags)
        self.assertEqual(changed.returncode, 1, changed.stderr)
        self.assertIn("does not match its download details", changed.stderr)
        self.assertEqual(changed.stdout, "")

    def test_cutover_rejects_a_different_manifest_with_matching_planner_rows(self):
        manifest_hash = hashlib.sha256((self.output / "manifest.json").read_bytes()).hexdigest()
        def compare_with_hash(value):
            return self.run_cli("compare", "--output", self.output, "--backup", self.backup,
                                "--timezone", "UTC", "--source-manifest-sha256", value)

        correct = compare_with_hash(manifest_hash.upper())
        self.assertEqual(correct.returncode, 0, correct.stderr)
        self.assertIn("Destination differences: 0", correct.stdout)
        with closing(sqlite3.connect(self.source)) as db, db:
            db.execute("INSERT INTO settings VALUES('list_sort_order','date_desc')")
        self.output = self.root / "later-export"
        self.export()
        self.compare(0)  # The portable planner rows are identical across both exports.
        for value in (manifest_hash, "", "private-invalid-hash"):
            with self.subTest(value=value):
                rejected = compare_with_hash(value)
                self.assertEqual(rejected.returncode, 1, rejected.stderr)
                self.assertEqual(rejected.stdout, "")
                self.assertIn("manifest SHA-256", rejected.stderr)
                self.assertNotIn("private-", rejected.stderr)

    def test_compare_detects_a_truncated_full_length_unicode_capture(self):
        # The last character uses two UTF-16 units. The whole note fits the v2 editor.
        body = "private-" + "界" * 32_758 + "🧭"
        with closing(sqlite3.connect(self.source)) as db, db:
            db.execute("INSERT INTO thoughts(id,body,tags,created_at,updated_at) VALUES(?,?,'[]',1,2)",
                       ("unicode-capture", body))
        self.output = self.root / "unicode"
        self.export()
        row, = json.loads((self.output / "projection.json").read_bytes())["records"]["captures"]
        self.assertTrue(row["body"] == body)
        capture = dict(publicId=row["publicId"], createdAt=1, updatedAt=2, revision=1, tags=[],
                       body=body, source={"kind": "legacy", "source": "thoughts"})
        self.payload["captures"].append(capture)
        self.download()
        self.assertIn("Destination differences: 0", self.compare(0))
        capture["body"] = body[:-1]
        self.download()
        self.assertIn("Destination differences: 1", self.compare(2))

    def test_rehearsal_preserves_day_note_search_order_without_printing_note_text(self):
        with closing(sqlite3.connect(self.source)) as db, db:
            db.executemany("INSERT INTO day_notes VALUES (?, 'private common search term', 1, 2)",
                           [(f"2028-03-{day:02}",) for day in range(1, 14)])
        self.output = self.root / "note-order"
        self.export()
        notes = json.loads((self.output / "projection.json").read_bytes())["records"]["dayNotes"]
        self.payload["dayNotes"] = [dict(revision=1, **{key: note[key] for key in
            ("publicId", "localDate", "body", "createdAt", "updatedAt")}) for note in notes]
        self.download()
        self.compare(0)
        self.payload["dayNotes"].reverse()
        self.download()
        report = self.compare(2)
        self.assertIn("dayNotes: relative archive order differs for search tie-breaking.", report)
        self.assertNotIn("private common search term", report)

    def test_rehearsal_preserves_planner_order_of_tied_captures_and_reminders(self):
        with closing(sqlite3.connect(self.source)) as db, db:
            for suffix, instant in (("a", 10), ("b", 20), ("c", 10)):
                db.execute("INSERT INTO thoughts(id,body,tags,created_at,updated_at) VALUES(?,?,'[]',?,30)",
                           ("capture-" + suffix, "private-body", instant))
                db.execute("INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at) "
                           "VALUES(?,?,?,1,'pending',1,30)", ("alarm-" + suffix, "private-title", instant))
        self.output = self.root / "tied"
        self.export()
        records = json.loads((self.output / "projection.json").read_bytes())["records"]
        for kind in ("captures", "reminders"):
            for row in records[kind]:
                portable = {key: row[key] for key in ("publicId", "createdAt", "updatedAt", "tags")}
                if kind == "captures":
                    portable.update(body="private-body", source={"kind": "legacy", "source": "thoughts"})
                else:
                    portable.update(title="private-title", priority="normal", state="pending", dueAt=row["dueAt"],
                                    timezone="UTC", source={"kind": "legacy", "source": "local"})
                self.payload[kind].append(dict(portable, revision=1))
            # The ordinary time lists still agree. Capture search can expose this move.
            items = self.payload[kind]
            items.insert(0, items.pop(1))
        self.download()
        report = self.compare(2, "UTC")
        self.assertIn("Destination differences: 1", report)
        self.assertIn("captures: relative archive order differs for search tie-breaking.", report)
        for kind in ("captures", "reminders"):
            items = self.payload[kind]
            items[1], items[2] = items[2], items[1]
        self.download()
        report = self.compare(2, "UTC")
        self.assertIn("Destination differences: 3", report)
        for kind in ("captures", "reminders"):
            self.assertIn(f"{kind}: relative order", report)

    def test_rehearsal_compares_task_status_and_deadline_list_order(self):
        with closing(sqlite3.connect(self.source)) as db, db:
            for rank, (state, due) in enumerate((("pending", 0), ("completed", 90), ("pending", 90))):
                db.execute("""INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,
                              silent,task_lane_id,task_sort_key)
                              SELECT ?, 'private-task', ?, 1, ?, 1, 30, 1, id, ?
                              FROM task_lanes WHERE is_default=1""", (f"task-{rank}", due, state, rank))
        self.output = self.root / "task-order"
        self.export()
        records = json.loads((self.output / "projection.json").read_bytes())["records"]["tasks"]
        for i, row in enumerate(records):
            task = {key: row[key] for key in ("publicId", "createdAt", "updatedAt", "title", "tags", "priority")}
            task.update(revision=1, rank=int(row["rank"]), status="done" if row["state"] == "completed" else "ready",
                        laneId=row["lanePublicId"], rankTieBreak=i, source={"kind": "legacy", "source": "local"})
            if "dueAt" in row:
                task["deadline"] = {"kind": "instant", "at": row["dueAt"]}
            self.payload["tasks"].append(task)
        first, second, third = self.payload["tasks"]
        self.download()
        self.compare(0, "UTC")
        for tasks, tied_fields in (([second, first, third], ()), ([second, third, first], ("status",)),
                                   ([first, third, second], ("deadline.at",)), ([third, second, first], ("status", "deadline.at"))):
            with self.subTest(order=[t["rank"] for t in tasks]):
                self.payload["tasks"] = tasks
                self.download()
                result = self.run_cli("compare", "--output", self.output, "--backup", self.backup, "--timezone", "UTC")
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn("tasks: relative archive order differs for search tie-breaking.", result.stdout)
                self.assertIn(f"Destination differences: {len(tied_fields) + 1}", result.stdout)
                for field in tied_fields:
                    self.assertIn(f"tasks: relative order differs among records with equal {field}.", result.stdout)
                self.assertNotIn("private-", result.stdout + result.stderr)

    def test_rollback_inventory_matches_by_collection_and_id_without_printing_content(self):
        baseline = self.root / "accepted.json"
        project = dict(publicId="private-project", createdAt=1, updatedAt=1, revision=1, name="private-name", rank=0)
        self.payload["projects"].append(project)
        self.download()
        baseline.write_bytes(self.backup.read_bytes())

        def review(status):
            result = self.run_cli("rollback-diff", "--baseline", baseline, "--frozen", self.backup)
            self.assertEqual(result.returncode, status, result.stdout + result.stderr)
            self.assertNotIn("private-", result.stdout + result.stderr)
            return result.stdout

        self.assertIn("Portable differences: 0", review(0))
        # Reuse the removed project's ID in another collection.
        self.payload["projects"].clear()
        self.payload["lanes"][0]["name"] = "private-new-name"
        self.payload["captures"].append(dict(publicId=project["publicId"], createdAt=2, updatedAt=2,
                                             revision=1, body="private-body", tags=[]))
        self.download()
        result = review(2)
        for line in ("removed projects baseline[0]", "added captures frozen[0]",
                     "changed lanes baseline[0] frozen[0] fields=name", "Portable differences: 3"):
            self.assertIn(line, result)
        self.backup.write_bytes(self.backup.read_bytes().replace(b"private-new-name", b"private-old-name"))
        self.assertNotIn("Portable differences:", review(1))
        self.backup.write_bytes(baseline.read_bytes().replace(b'"version":1', b'"version":2,"version":1'))
        review(1)

    def test_rollback_reports_relative_task_order_and_nested_field_changes(self):
        def task(key):
            return dict(publicId=key, createdAt=1, updatedAt=2, revision=1, title="Private task",
                        rank=0, priority="normal", status="ready", tags=["a", "b"])

        self.payload["tasks"] = [task("private-a"), task("private-b")]
        self.download()
        baseline = self.root / "cutover.json"
        original = self.backup.read_bytes()
        baseline.write_bytes(original)
        self.payload["tasks"].insert(0, task("private-new"))
        self.download()
        args = ("rollback-diff", "--baseline", baseline, "--frozen", self.backup)
        inserted = self.run_cli(*args)
        self.assertEqual(inserted.returncode, 2)
        self.assertIn("Portable differences: 1", inserted.stdout)
        self.assertNotIn("relative archive order", inserted.stdout)
        self.payload["workspaceName"] = "private-renamed"
        self.payload["tasks"][1]["tags"].reverse()
        self.payload["tasks"].reverse()
        self.download()
        final = self.backup.read_bytes()
        changed = self.run_cli(*args)
        self.assertEqual(changed.returncode, 2)
        for line in ("Portable differences: 4", "changed workspaceName", "changed tasks relative archive order",
                     "added tasks frozen[2]", "changed tasks baseline[0] frozen[1] fields=tags"):
            self.assertIn(line, changed.stdout)
        self.assertNotIn("private-", changed.stdout + changed.stderr)
        for name, data in (("Baseline", original), ("Frozen", final)):
            self.assertIn(f"{name} file SHA-256: {hashlib.sha256(data).hexdigest()}", changed.stdout)
        self.assertEqual(baseline.read_bytes(), original)
        self.assertEqual(self.backup.read_bytes(), final)
        same_file = self.run_cli("rollback-diff", "--baseline", baseline, "--frozen", baseline)
        self.assertEqual(same_file.returncode, 1)
        self.assertNotIn("Portable differences:", same_file.stdout)

    def test_rollback_identifies_relative_order_used_to_restore_tied_lists(self):
        base = dict(revision=1, createdAt=1, updatedAt=1)
        self.payload["tasks"] = [dict(base, publicId="private-task", title="Task", rank=0,
                                      status="ready", priority="normal")]
        ordered = ("projects", "lanes", "captures", "dayNotes", "reminders", "externalLinks")
        for key, date in (("z", "2026-11-27"), ("a", "2026-11-28")):
            record = dict(base, publicId="private-" + key)
            self.payload["projects"].append(dict(record, name=key, rank=0))
            self.payload["lanes"].append(dict(record, name=key, rank=0, isDefault=False))
            self.payload["captures"].append(dict(record, body=key, tags=[]))
            self.payload["dayNotes"].append(dict(record, localDate=date, body="note"))
            self.payload["reminders"].append(dict(record, title=key, priority="normal", dueAt=100,
                                                  state="pending", timezone="UTC"))
            self.payload["externalLinks"].append(dict(record, taskId="private-task", provider="url",
                                                       relationship="reference", canonicalUrl="https://example.invalid/" + key))
            self.payload["taskSteps"].append(dict(record, taskId="private-task", title=key, completed=False, rank=0))
        self.download()
        baseline = self.root / "cutover.json"
        baseline.write_bytes(self.backup.read_bytes())
        for table in (*ordered, "taskSteps"):
            self.payload[table].reverse()
        self.download()
        changed = self.run_cli("rollback-diff", "--baseline", baseline, "--frozen", self.backup)
        self.assertEqual(changed.returncode, 2, changed.stdout + changed.stderr)
        self.assertIn(f"Portable differences: {len(ordered)}", changed.stdout)
        for table in ordered:
            self.assertIn(f"changed {table} relative archive order", changed.stdout)
        self.assertNotIn("changed taskSteps", changed.stdout)
        self.assertNotIn("private-", changed.stdout + changed.stderr)

    def test_rollback_binds_both_download_details_to_the_selected_workspace_and_files(self):
        baseline = self.root / "accepted.json"
        baseline.write_bytes(self.backup.read_bytes())
        first, second = (self.root / f"{role}.details.json" for role in ("baseline", "freeze"))
        workspace = "private-original"

        def details(archive, day):
            stamp = f"2026-10-{day:02d}T12:30:00.000Z"
            return dict(format="klaxon-workspace-download", version=1, workspacePublicId=workspace,
                        requestedAt=stamp, filename=f"klaxon-workspace-{stamp.replace(':', '-')}.json",
                        sha256=hashlib.sha256(archive.read_bytes()).hexdigest())

        cutover, freeze = details(baseline, 1), details(self.backup, 2)
        first.write_text(json.dumps(cutover))
        second.write_text(json.dumps(freeze))
        args = ("rollback-diff", "--baseline", baseline, "--frozen", self.backup)
        flags = ("--baseline-details", first, "--frozen-details", second, "--workspace-public-id", workspace)
        result = self.run_cli(*args, *flags)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Portable differences: 0", result.stdout)
        for wrong in [dict(freeze, workspacePublicId="private-copy"), dict(freeze, sha256="0" * 64),
                      dict(freeze, version=True), dict(freeze, requestedAt=""), cutover]:
            second.write_text(json.dumps(wrong))
            result = self.run_cli(*args, *flags)
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertEqual(result.stdout, "")
            self.assertNotIn("private-", result.stderr)
        second.write_text(json.dumps(freeze))
        for incomplete in [flags[:2], flags[:4], flags[4:], (*flags[:5], "private-copy")]:
            result = self.run_cli(*args, *incomplete)
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertEqual(result.stdout, "")

        self.payload["lanes"][0]["name"] = "private-revised"
        self.download()
        self.assertEqual(self.run_cli(*args, *flags).returncode, 1)
        second.write_text(json.dumps(details(self.backup, 2)))
        changed = self.run_cli(*args, *flags)
        self.assertEqual(changed.returncode, 2, changed.stderr)
        self.assertIn("changed lanes baseline[0] frozen[0] fields=name", changed.stdout)

        # Each archive still matches its own details and workspace when the
        # operator accidentally gives the two complete pairs in reverse order.
        reversed_pairs = self.run_cli("rollback-diff", "--baseline", self.backup, "--frozen", baseline,
                                      "--baseline-details", second, "--frozen-details", first,
                                      "--workspace-public-id", workspace)
        self.assertEqual(reversed_pairs.returncode, 1, reversed_pairs.stdout)
        self.assertEqual(reversed_pairs.stdout, "")
        self.assertNotIn("private-", reversed_pairs.stderr)

        second.write_text(json.dumps(details(self.backup, 1)))
        ambiguous = self.run_cli(*args, *flags)
        self.assertEqual(ambiguous.returncode, 1, ambiguous.stdout)
        self.assertEqual(ambiguous.stdout, "")

    def test_rollback_verifies_recorded_file_hashes_before_reporting(self):
        baseline = self.root / "cutover.json"
        baseline.write_bytes(self.backup.read_bytes())
        self.payload["lanes"][0]["name"] = "private-new-name"
        self.download()
        args = ("rollback-diff", "--baseline", baseline, "--frozen", self.backup)
        cutover_hash = hashlib.sha256(baseline.read_bytes()).hexdigest().upper()
        freeze_hash = hashlib.sha256(self.backup.read_bytes()).hexdigest()
        pins = ("--baseline-sha256", cutover_hash, "--frozen-sha256", freeze_hash)
        changed = self.run_cli(*args, *pins)
        self.assertEqual(changed.returncode, 2, changed.stderr)
        self.assertIn("changed lanes baseline[0] frozen[0] fields=name", changed.stdout)

        for options in [
            ("--baseline-sha256", cutover_hash), ("--frozen-sha256", freeze_hash),
            ("--baseline-sha256", "private-invalid-hash", "--frozen-sha256", freeze_hash),
            ("--baseline-sha256", cutover_hash, "--frozen-sha256"),
            ("--baseline-sha256", freeze_hash, "--frozen-sha256", cutover_hash),
        ]:
            with self.subTest(options=options):
                result = self.run_cli(*args, *options)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual(result.stdout, "")
                self.assertNotIn("private-", result.stderr)

        # JSON whitespace leaves the portable payload and its checksum unchanged.
        self.backup.write_bytes(self.backup.read_bytes() + b"\n")
        replaced = self.run_cli(*args, *pins)
        self.assertEqual(replaced.returncode, 1, replaced.stderr)
        self.assertIn("frozen", replaced.stderr.lower())
        self.assertEqual(replaced.stdout, "")
        self.backup.write_bytes(baseline.read_bytes())
        matched = self.run_cli(*args, "--baseline-sha256", cutover_hash, "--frozen-sha256", cutover_hash)
        self.assertEqual(matched.returncode, 0, matched.stderr)
        self.assertIn("Portable differences: 0", matched.stdout)

    def test_invalid_inputs_fail_without_private_details(self):
        self.compare(1, "invalid/private-zone")
        original = self.backup.read_bytes()
        for raw in [original.replace(b'"version":1', b'"version":1,"version":1'),
                    original.replace(b'"rank":0', b'"rank":8'), b"x" * (1280 * 1024 + 1)]:
            self.backup.write_bytes(raw)
            self.compare(1)
        self.backup.write_bytes(original)
        report_file = self.output / "report.json"
        report = report_file.read_bytes()
        report_file.write_bytes(report + b" ")
        self.compare(1)
        # Refresh the file hash after falsifying the reported lane count.
        parsed = json.loads(report)
        parsed["outputCounts"]["lanes"] += 1
        reported = json.dumps(parsed).encode()
        report_file.write_bytes(reported)
        manifest_file = self.output / "manifest.json"
        manifest = json.loads(manifest_file.read_bytes())
        manifest["artifacts"]["report.json"] = hashlib.sha256(reported).hexdigest()
        manifest_file.write_text(json.dumps(manifest))
        self.compare(1)


if __name__ == "__main__":
    unittest.main()
