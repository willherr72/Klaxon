"""Independent examples of the schema-17 mapping visible in a portable backup."""

import unittest
from copy import deepcopy

from legacy_source import public_id
from rehearsal_fields import compare_records


def originals():
    def row(kind, key, **fields):
        return dict(legacyId=key, publicId=public_id(kind, key), createdAt=7, updatedAt=9, **fields)

    lane = row("lanes", "lane", name="Work", orderIndex=19, isDefault=True)
    common = dict(title="Private title", description="", tags=["A", "B"], priority="high",
                  attribution={"source": "desktop", "externalId": "private-reference"})
    task = row("tasks", "task", **common, state="completed", lanePublicId=lane["publicId"], rank=2.25, dueAt=30)
    last = row("tasks", "last", **common, state="pending", lanePublicId=lane["publicId"])
    step = row("steps", "step", taskPublicId=task["publicId"], title="Check", completed=False, rank=100)
    reminder = row("reminders", "alarm", **common, state="snoozed", dueAt=21, snoozeUntil=27,
                   recurrence={"kind": "weekly", "weekdays": [5, 0, 5]}, recurrenceBasis="legacy_utc")
    note = row("dayNotes", "2026-11-27", localDate="2026-11-27", body="")
    capture = row("captures", "capture", body="Private body", tags=["A"])
    records = dict(lanes=[lane], tasks=[task, last], steps=[step], reminders=[reminder], dayNotes=[note], captures=[capture])

    def portable(row, **fields):
        return dict(publicId=row["publicId"], createdAt=7, updatedAt=9, revision=1, **fields)

    imported = dict(title="Private title", tags=["A", "B"], description="", priority="high",
                    source={"kind": "legacy", "source": "desktop", "externalId": "private-reference"})
    payload = dict(workspaceName="Legacy import rehearsal", projects=[], preferences=[], dayPlans=[],
                   externalLinks=[], timeBlocks=[], lanes=[portable(lane, name="Work", isDefault=True, rank=0)],
                   tasks=[portable(task, **imported, laneId=lane["publicId"], status="done", rank=2.25, rankTieBreak=0,
                                   deadline={"kind": "instant", "at": 30}),
                          portable(last, **imported, laneId=lane["publicId"], status="ready", rank=2.25, rankTieBreak=1)],
                   taskSteps=[portable(step, title="Check", taskId=task["publicId"], completed=False, rank=0)],
                   reminders=[portable(reminder, **imported, state="snoozed", dueAt=21, snoozeUntil=27, timezone="UTC",
                                       recurrence={"kind": "weekly", "weekdays": [5, 0]}, recurrenceBasis="legacy_utc")],
                   dayNotes=[portable(note, body="", localDate="2026-11-27")],
                   captures=[portable(capture, body="Private body", tags=["A"], source={"kind": "legacy", "source": "thoughts"})])
    return records, payload


class RehearsalFieldsTests(unittest.TestCase):
    def test_correct_normalization_and_destination_order(self):
        records, payload = originals()
        self.assertEqual(compare_records(records, payload, "UTC"), [])

    def test_changes_to_each_field_fail_without_disclosing_contents(self):
        records, payload = originals()
        for collection in ("lanes", "tasks", "taskSteps", "reminders", "captures", "dayNotes"):
            for field in payload[collection][-1]:
                with self.subTest(collection=collection, field=field):
                    changed = deepcopy(payload)
                    changed[collection][-1][field] = "private-edited-value"
                    errors = compare_records(records, changed, "UTC")
                    self.assertTrue(errors)
                    self.assertNotIn("private", " ".join(errors).lower())

    def test_activation_unexpected_rows_and_extra_fields_are_reported(self):
        records, payload = originals()
        del payload["captures"][0]
        payload["reminders"][0]["nextTriggerAt"] = 30
        payload["tasks"][0]["private field name"] = ""
        payload["tasks"].append(dict(payload["tasks"][0], publicId=public_id("tasks", "extra")))
        payload["timeBlocks"].append({"title": "Private block"})
        errors = "\n".join(compare_records(records, payload, "UTC"))
        for name in ("reminders", "tasks", "captures", "timeBlocks", records["captures"][0]["publicId"]):
            self.assertIn(name, errors)
        self.assertNotIn("private", errors.lower())

    def test_absent_parent_and_destination_duplicate_do_not_match(self):
        records, payload = originals()
        records["lanes"].clear()
        payload["lanes"].clear()
        payload["reminders"].append(payload["reminders"][0])
        errors = "\n".join(compare_records(records, payload, "UTC"))
        for name in ("tasks", "reminders"):
            self.assertIn(name, errors)

    def test_json_types_and_unrecognized_shapes_fail_closed(self):
        records, payload = originals()
        payload["taskSteps"][0]["completed"] = 0
        self.assertTrue(compare_records(records, payload, "UTC"))
        for invalid in (None, [], {}, {"private field": 1}):
            self.assertTrue(compare_records(invalid, payload, "UTC"))
            self.assertTrue(compare_records(records, invalid, "UTC"))

    def test_unsupported_projected_schedule_cannot_match_a_ready_task(self):
        records, payload = originals()
        records["tasks"][1]["snoozeUntil"] = 80
        self.assertTrue(compare_records(records, payload, "UTC"))
        payload["tasks"].pop()
        self.assertIn(records["tasks"][1]["publicId"], "\n".join(compare_records(records, payload, "UTC")))

    def test_held_task_does_not_increase_other_tasks_fallback_rank(self):
        records, payload = originals()
        records["tasks"][0]["tags"] = ["tag"] * 501
        payload["tasks"].pop(0)
        payload["tasks"][0]["rank"] = 0
        errors = "\n".join(compare_records(records, payload, "UTC"))
        self.assertIn(records["tasks"][0]["publicId"], errors)
        self.assertNotIn(records["tasks"][1]["publicId"], errors)

    def test_held_recurrence_cannot_appear_as_an_accepted_one(self):
        records, payload = originals()
        records["reminders"][0]["recurrence"]["weekdays"] = [5, 0] * 251
        errors = "\n".join(compare_records(records, payload, "UTC"))
        self.assertIn(records["reminders"][0]["publicId"], errors)

    def test_rank_compares_binary64_value_across_python_and_ecmascript_rendering(self):
        records, payload = originals()
        records["tasks"][0]["rank"] = 1.2345678901234566e17
        # The shortest JS rendering is an integer token; both restore the same REAL.
        for task in payload["tasks"]:
            task["rank"] = 123456789012345660
        self.assertEqual(compare_records(records, payload, "UTC"), [])
        payload["tasks"][0]["rank"] = 123456789012345690
        self.assertTrue(compare_records(records, payload, "UTC"))
