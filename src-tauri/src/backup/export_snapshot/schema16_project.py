"""Exercise the migration CLI with the synthetic archives from the Rust rehearsal."""

import json
import sys
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "tools" / "migration"))
import archive_reader
import export_legacy


def rehearse(root):
    original = root / "v1" / "original.klaxonbak"
    upgraded = root / "upgraded.klaxonbak"
    output = root / "projection"
    # Stand in for the operator's hidden terminal input. The actual native
    # reader authenticates both files and streams its database to the projector.
    with (patch.object(archive_reader, "has_interactive_input", return_value=True),
          patch.object(archive_reader, "read_hidden_passphrase", return_value=b"schema conversion fixture")):
        converted = root / "converted-projection"
        assert export_legacy.main(["export", "--archive", f"test={original}", "--output", str(output)]) == 0
        assert export_legacy.main(["export", "--archive", f"test={upgraded}", "--output", str(converted)]) == 0
        for filename in ("manifest.json", "projection.json", "report.json"):
            assert (output / filename).read_bytes() == (converted / filename).read_bytes()

    assert export_legacy.main(["verify", "--source-v16", f"test={root / 'v1' / 'klaxon.db'}",
                               "--output", str(output)]) == 0
    records = json.loads((output / "projection.json").read_bytes())["records"]
    lane, = records["lanes"]
    task, = records["tasks"]
    reminder, = records["reminders"]
    capture, = records["captures"]
    day_note, = records["dayNotes"]
    assert lane["isDefault"] and lane["name"] == "Todo"
    assert (task["title"], task["state"], task["rank"]) == ("Original task", "completed", 3.5)
    assert task["lanePublicId"] == lane["publicId"]
    assert (reminder["title"], reminder["dueAt"], reminder["state"]) == ("Original reminder", 100, "pending")
    assert (capture["body"], capture["tags"]) == ("Original capture", ["kept"])
    assert (day_note["localDate"], day_note["body"]) == ("2026-11-23", "Original note")
    assert records["steps"] == []


if __name__ == "__main__":
    rehearse(Path(sys.argv[1]))
