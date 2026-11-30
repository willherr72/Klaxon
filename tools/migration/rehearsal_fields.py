"""Compare reconciled v1 domain records with a freshly imported v2 portable payload."""

import re

from legacy_capacity import MAX_IMPORTED_ARRAY
from legacy_source import KINDS


DESTINATIONS = {kind: "taskSteps" if kind == "steps" else kind for kind in KINDS}
EMPTY_COLLECTIONS = ("projects", "dayPlans", "timeBlocks", "externalLinks", "preferences")
# Full-text results can tie even when their indexed text differs. For these
# collections restore recreates the creation-time tie-break from archive order.
SEARCH_ORDERED_COLLECTIONS = {"tasks", "captures", "dayNotes"}
# Each indexed list below breaks ties by insertion order on a fresh import.
# Materialized task states map one-to-one to status, and dueAt to deadline.at.
PLANNER_ORDER_FIELDS = {
    "tasks": (("state", "status"), ("dueAt", "deadline.at")),
    "captures": (("createdAt", "createdAt"),),
    "reminders": (("dueAt", "dueAt"),),
}
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


def is_uuid(value):
    return isinstance(value, str) and UUID.fullmatch(value) is not None


def materializable(kind, row):
    # The backend decoder accepts legacy evidence that the destination must hold.
    if len(row.get("tags", [])) > MAX_IMPORTED_ARRAY:
        return False
    if kind == "tasks":
        return row["state"] in ("completed", "pending") and row.keys().isdisjoint({"recurrence", "snoozeUntil"})
    return len(row.get("recurrence", {}).get("weekdays", [])) <= MAX_IMPORTED_ARRAY


def expected_record(kind, row, order, max_ranks, timezone):
    expected = {key: row[key] for key in (
        "publicId", "createdAt", "updatedAt", "name", "isDefault", "title", "description", "priority",
        "tags", "body", "localDate", "completed") if key in row}
    expected["revision"] = 1
    if kind == "lanes":
        expected["rank"] = order
    elif kind == "steps":
        expected.update(taskId=row["taskPublicId"], rank=order)
    elif kind == "captures":
        expected["source"] = {"kind": "legacy", "source": "thoughts"}
    elif kind in ("tasks", "reminders"):
        expected["source"] = dict(kind="legacy", **row["attribution"])
        if kind == "tasks":
            lane = row["lanePublicId"]
            expected.update(status="done" if row["state"] == "completed" else "ready",
                            laneId=lane, rank=row.get("rank", max_ranks.get(lane, 0)), rankTieBreak=order)
            if "dueAt" in row:
                expected["deadline"] = {"kind": "instant", "at": row["dueAt"]}
        else:
            expected.update(timezone=timezone, **{key: row[key] for key in (
                "state", "dueAt", "snoozeUntil", "recurrence", "recurrenceBasis") if key in row})
            if row.get("recurrence", {}).get("kind") == "weekly":
                expected["recurrence"] = {"kind": "weekly", "weekdays": list(dict.fromkeys(row["recurrence"]["weekdays"]))}
    return expected


def same_value(expected, actual):
    """JSON numbers can compare equal across int/float, but true and 1 are different."""
    if type(expected) is float:
        # REAL ranks can round-trip as a decimal integer token in the JS backup.
        return type(actual) in (int, float) and expected == float(actual)
    if type(expected) is int:
        return type(actual) in (int, float) and expected == actual
    if type(expected) is not type(actual):
        return False
    if isinstance(expected, dict):
        return expected.keys() == actual.keys() and all(same_value(v, actual[k]) for k, v in expected.items())
    if isinstance(expected, list):
        return len(expected) == len(actual) and all(same_value(x, y) for x, y in zip(expected, actual))
    return expected == actual


def source_conflict_details(report):
    """Locate conflicting current versions in the already validated local report."""
    tied_at = {(item["kind"], item["legacyId"]): item["updatedAt"]
               for item in report["issues"] if item["code"] == "equal_timestamp_conflict"}
    for index, decision in enumerate(report["divergences"]):
        kind = decision["kind"]
        timestamp = tied_at.get((kind, decision["legacyId"]))
        if timestamp is None:
            continue
        contenders = [variant["record"] for variant in decision["candidates"]
                      if "record" in variant and variant["record"]["updatedAt"] == timestamp]
        first = contenders[0]
        fields = set()
        for other in contenders[1:]:
            fields.update(first.keys() ^ other.keys())
            fields.update(key for key in first.keys() & other.keys() if not same_value(first[key], other[key]))
        if fields:
            yield f"Source conflict in report.json divergences[{index}] ({kind}) fields={','.join(sorted(fields))}"


def compare_records(records, payload, timezone):
    """Compare domain fields after the CLI validates both inputs with the backend decoders."""
    if not isinstance(records, dict) or set(records) != set(KINDS):
        return ["Invalid projected collections."]
    if not isinstance(payload, dict) or set(payload) != {*DESTINATIONS.values(), *EMPTY_COLLECTIONS, "workspaceName"}:
        return ["Invalid backup collections."]

    errors = []
    # imports:createWorkspace and the batched importer create this destination.
    if payload["workspaceName"] != "Legacy import rehearsal":
        errors.append("workspaceName differs.")
    expected = {kind: {} for kind in KINDS}
    for kind in KINDS:
        table = DESTINATIONS[kind]
        if not isinstance(records[kind], list) or not isinstance(payload[table], list):
            return [f"{table}: invalid collection."]
        for order, row in enumerate(records[kind]):
            row_id = row.get("publicId") if isinstance(row, dict) else None
            if not is_uuid(row_id):
                errors.append(f"{table}: invalid projected public ID.")
            elif not materializable(kind, row):
                errors.append(f"{table} {row_id}: projection held by destination rules.")
            elif row_id in expected[kind]:
                errors.append(f"{table} {row_id}: duplicate projection.")
            else:
                expected[kind][row_id] = (order, row)

    max_ranks = {}
    for _, row in expected["tasks"].values():
        lane = row["lanePublicId"]
        max_ranks[lane] = max(max_ranks.get(lane, 0), row.get("rank", 0))
    for kind, table in DESTINATIONS.items():
        seen = set()
        order_fields = PLANNER_ORDER_FIELDS.get(kind, ())
        last_order = {}
        changed_order_fields = set()
        previous_order = -1
        search_order_changed = False
        for actual in payload[table]:
            row_id = actual.get("publicId") if isinstance(actual, dict) else None
            if not is_uuid(row_id):
                errors.append(f"{table}: invalid backup public ID.")
                continue
            if row_id in seen:
                errors.append(f"{table} {row_id}: duplicate backup record.")
            seen.add(row_id)
            if row_id not in expected[kind]:
                errors.append(f"{table} {row_id}: unexpected backup record.")
                continue
            order, row = expected[kind][row_id]
            if kind in SEARCH_ORDERED_COLLECTIONS and order < previous_order:
                search_order_changed = True
            previous_order = order
            for source_field, index_field in order_fields:
                if source_field in row:
                    group = (index_field, row[source_field])
                    if order < last_order.get(group, -1):
                        changed_order_fields.add(index_field)
                    last_order[group] = order
            if ((kind == "tasks" and row["lanePublicId"] not in expected["lanes"]) or
                    (kind == "steps" and row["taskPublicId"] not in expected["tasks"])):
                errors.append(f"{table} {row_id}: missing projected parent.")
            fields = expected_record(kind, row, order, max_ranks, timezone)
            for field, value in fields.items():
                if field not in actual or not same_value(value, actual[field]):
                    errors.append(f"{table} {row_id}: {field} differs.")
            if kind == "reminders" and "nextTriggerAt" in actual:
                errors.append(f"{table} {row_id}: unexpected nextTriggerAt.")
            if actual.keys() - fields.keys() - ({"nextTriggerAt"} if kind == "reminders" else set()):
                errors.append(f"{table} {row_id}: unexpected backup fields.")
        if search_order_changed:
            errors.append(f"{table}: relative archive order differs for search tie-breaking.")
        for field in sorted(changed_order_fields):
            errors.append(f"{table}: relative order differs among records with equal {field}.")
        for row_id in sorted(expected[kind].keys() - seen):
            errors.append(f"{table} {row_id}: missing backup record.")
    for table in EMPTY_COLLECTIONS:
        if payload[table] != []:
            errors.append(f"{table}: expected an empty collection.")
    return errors
