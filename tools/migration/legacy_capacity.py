"""Offline capacity accounting for the registered legacy importer."""

from collections import Counter

from legacy_reconcile import FORMAT_VERSION
from legacy_source import KINDS, SCHEMA_VERSION, STATES, MigrationError


# decodeLegacyArchive and planArchive in apps/backend/convex/model/legacyImport*.ts
SINGLE_TRANSACTION_BYTES = 512 * 1024
SINGLE_TRANSACTION_UNITS = 1000
MAX_REHEARSAL_BYTES = 1024 * 1024
MAX_WORK_UNITS = 2000
MAX_SOURCES = 8
MAX_IMPORTED_ARRAY = 500
SOURCE_KINDS = (*KINDS, "unknownReminder", "tombstones")


def require(condition, description):
    if not condition:
        raise MigrationError(f"invalid or inconsistent {description}")


def has_keys(value, keys):
    return isinstance(value, dict) and value.keys() == set(keys)


def object_array(value):
    return isinstance(value, list) and all(isinstance(item, dict) for item in value)


def count_map(value):
    return isinstance(value, dict) and all(type(n) is int and n >= 0 for n in value.values())


def check_tally(rows, field, totals, description):
    require(count_map(totals) and all(isinstance(row.get(field), str) for row in rows), description)
    require(totals == dict(Counter(row[field] for row in rows)), description)


def check_envelope(data, name, fields):
    require(has_keys(data, ("format", "version", "sourceSchemaVersion", *fields))
            and data["format"] == "klaxon-legacy-" + name
            and type(data["version"]) is int and data["version"] == FORMAT_VERSION
            and type(data["sourceSchemaVersion"]) is int and data["sourceSchemaVersion"] == SCHEMA_VERSION,
            f"{name} envelope or version")


def check_sources(sources, orders):
    require(has_keys(orders, sources), "observed order source labels")
    for source in sources.values():
        require(has_keys(source, ("sha256", "counts", "states"))
                and has_keys(source["counts"], SOURCE_KINDS) and count_map(source["counts"])
                and has_keys(source["states"], ("tasks", "reminders")), "manifest source summary")
        for kind, states in source["states"].items():
            require(count_map(states) and states.keys() <= STATES | {"invalid"}
                    and all(states.values()) and sum(states.values()) == source["counts"][kind],
                    "manifest source state counts")


def row_array_lengths(row, kind):
    tags = row.get("tags", [])
    require(isinstance(tags, list) and (kind not in ("tasks", "reminders", "captures") or "tags" in row),
            "projected tags array")
    recurrence = row.get("recurrence", {})
    require(isinstance(recurrence, dict), "projected recurrence")
    weekdays = recurrence.get("weekdays") if recurrence.get("kind") == "weekly" else []
    require(isinstance(weekdays, list), "projected weekly weekdays array")
    return len(tags), len(weekdays)


def report_capacity(manifest, projection, report, sizes):
    """Validate the accounting inputs. The backend owns full semantic validation."""
    check_envelope(manifest, "manifest", ("status", "sources", "artifacts"))
    check_envelope(projection, "projection", ("records", "preferences", "observedOrder", "tombstones"))
    check_envelope(report, "report",
                   ("issues", "divergences", "outputCounts", "outputStates", "issueCounts", "tombstoneOutcomes"))
    sources = manifest["sources"]
    check_sources(sources, projection["observedOrder"])
    records = projection["records"]
    require(has_keys(records, KINDS) and has_keys(report["outputCounts"], KINDS)
            and count_map(report["outputCounts"]) and has_keys(report["outputStates"], ("tasks", "reminders")),
            "record collections or counts")
    max_tags = max_weekdays = affected = 0
    projected = 0
    for kind, rows in records.items():
        require(object_array(rows) and len(rows) == report["outputCounts"][kind], "projected record count")
        if kind in ("tasks", "reminders"):
            check_tally(rows, "state", report["outputStates"][kind], "projected state counts")
        for row in rows:
            tags, weekdays = row_array_lengths(row, kind)
            max_tags = max(max_tags, tags)
            max_weekdays = max(max_weekdays, weekdays)
            if max(tags, weekdays) > MAX_IMPORTED_ARRAY:
                affected += 1
        projected += len(rows)
    tombstones, issues, decisions = projection["tombstones"], report["issues"], report["divergences"]
    require(all(object_array(items) for items in (tombstones, issues, decisions)), "evidence collections")
    check_tally(tombstones, "outcome", report["tombstoneOutcomes"], "tombstone outcome counts")
    check_tally(issues, "code", report["issueCounts"], "report issue counts")
    require(all(object_array(d.get("candidates")) and d["candidates"] for d in decisions), "divergence candidates")
    candidates = sum(len(d["candidates"]) for d in decisions)
    work = projected + len(tombstones) + len(issues) + len(decisions) + candidates
    total_bytes = sum(sizes.values())
    print(f"Combined UTF-8 bytes: {total_bytes} / {MAX_REHEARSAL_BYTES}")
    for file in ("manifest.json", "projection.json", "report.json"):
        print(f"  {file}: {sizes[file]} bytes")
    print(f"Sources: {len(sources)} / {MAX_SOURCES}")
    print(f"Work units: {work} / {MAX_WORK_UNITS}")
    print(f"  Projected records: {projected}")
    print(f"  Tombstones: {len(tombstones)}")
    print(f"  Report issues: {len(issues)}")
    print(f"  Divergence decisions: {len(decisions)}")
    print(f"  Divergence candidates: {candidates}")
    print(f"Largest tags array: {max_tags} / {MAX_IMPORTED_ARRAY}")
    print(f"Largest weekly weekdays array: {max_weekdays} / {MAX_IMPORTED_ARRAY}")
    print(f"Projected rows exceeding either array limit: {affected}")
    if total_bytes > MAX_REHEARSAL_BYTES or work > MAX_WORK_UNITS or len(sources) > MAX_SOURCES:
        print("Export exceeds v2 archive capacity. Preserve the complete export.")
        return 2
    method = "resumable batches" if total_bytes > SINGLE_TRANSACTION_BYTES or work > SINGLE_TRANSACTION_UNITS else "single transaction"
    print(f"Import method: {method}")
    print("Export fits v2 archive capacity. The importer validates full eligibility and reviews individual records.")
    return 0
