"""CLI for exporting and verifying a local Klaxon v1 migration projection."""

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

import archive_reader
from legacy_capacity import MAX_REHEARSAL_BYTES, report_capacity
from legacy_reconcile import FORMAT_VERSION, envelope, reconcile
from legacy_source import SCHEMA_VERSION, MigrationError, canonical, read_archive_snapshot, read_snapshot, sha256, strict_json

MANIFEST_NAME = "manifest.json"
MAX_PORTABLE_BYTES = 1280 * 1024
ARTIFACTS = ("projection.json", "report.json")
ORIGIN = re.compile(r"[a-z0-9][a-z0-9_-]{0,31}\Z")
DIGEST = re.compile(r"[0-9a-f]{64}\Z")


def digest_file(path):
    with path.open("rb") as stream:
        digest = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def atomic_write(path, data):
    temp_path = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=f".{path.name}.", delete=False) as temp:
            temp_path = Path(temp.name)
            temp.write(data)
            temp.flush()
            os.fsync(temp.fileno())
        os.replace(temp_path, path)
    finally:
        if temp_path is not None:
            temp_path.unlink(missing_ok=True)


def checked_file(path):
    if path.is_symlink() or (path.exists() and not path.is_file()):
        raise MigrationError("output files must be regular files")
    return path


@contextmanager
def output_lock(output):
    path = checked_file(output / ".export.lock")
    with path.open("a+b") as lock:
        try:
            if os.name == "nt":
                from msvcrt import LK_NBLCK, locking
                lock.seek(0)
                locking(lock.fileno(), LK_NBLCK, 1)
            else:
                from fcntl import LOCK_EX, LOCK_NB, flock
                flock(lock, LOCK_EX | LOCK_NB)
        except OSError:
            raise MigrationError("output is locked by another export") from None
        # Closing the descriptor releases the lock, including after interruption.
        yield


def is_digest(value):
    return isinstance(value, str) and DIGEST.fullmatch(value) is not None


def parse_manifest(data):
    try:
        manifest = strict_json(data.decode("utf-8"))
    except UnicodeError:
        manifest = None
    if not isinstance(manifest, dict) or (
        manifest.get("format") != "klaxon-legacy-manifest"
        or type(manifest.get("version")) is not int
        or manifest["version"] != FORMAT_VERSION
        or type(manifest.get("sourceSchemaVersion")) is not int
        or manifest["sourceSchemaVersion"] != SCHEMA_VERSION
        or manifest.get("status") not in ("writing", "complete")
    ):
        raise MigrationError("invalid or unsupported migration manifest")
    artifacts = manifest.get("artifacts")
    sources = manifest.get("sources")
    if (not isinstance(artifacts, dict) or set(artifacts) != set(ARTIFACTS)
            or not all(is_digest(value) for value in artifacts.values())
            or not isinstance(sources, dict) or not sources
            or not all(ORIGIN.fullmatch(origin) and isinstance(summary, dict) and is_digest(summary.get("sha256"))
                       for origin, summary in sources.items())):
        raise MigrationError("invalid migration manifest checksums")
    return manifest


def load_manifest(path):
    return parse_manifest(path.read_bytes())


def check_artifact(path, expected):
    if digest_file(path) != expected:
        raise MigrationError(f"checksum mismatch for {path.name}")


def read_bounded(path, limit):
    with checked_file(path).open("rb") as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise MigrationError("input exceeds the rehearsal size limit")
    return data


def verified_export(output, include_contents=False, size_limit=MAX_REHEARSAL_BYTES):
    path = checked_file(output / MANIFEST_NAME)
    if not path.exists():
        raise MigrationError("migration manifest is missing")
    contents = {}
    remaining = size_limit

    def read_contents(file):
        nonlocal remaining
        if remaining is None:
            return file.read_bytes()
        data = read_bounded(file, remaining)
        remaining -= len(data)
        return data

    contents[MANIFEST_NAME] = read_contents(path) if include_contents else path.read_bytes()
    manifest = parse_manifest(contents[MANIFEST_NAME])
    if manifest["status"] != "complete":
        raise MigrationError("migration export is incomplete")
    for name, digest in manifest["artifacts"].items():
        artifact = checked_file(output / name)
        if not artifact.exists():
            raise MigrationError(f"missing migration artifact {name}")
        if include_contents:
            data = read_contents(artifact)
            if sha256(data) != digest:
                raise MigrationError(f"checksum mismatch for {name}")
            contents[name] = data
        else:
            check_artifact(artifact, digest)
    return manifest, contents


def verify_export(output):
    return verified_export(output)[0]


def preflight(output):
    # Assess the exact bytes whose checksums we verified, including oversized exports.
    manifest, artifacts = verified_export(output, include_contents=True, size_limit=None)
    sizes = {name: len(data) for name, data in artifacts.items()}
    documents = {}
    for name in ARTIFACTS:
        try:
            document = strict_json(artifacts.pop(name).decode("utf-8"))
        except UnicodeError:
            document = None
        if not isinstance(document, dict):
            raise MigrationError(f"invalid UTF-8 or JSON in {name}, or duplicate key")
        documents[name] = document
    return report_capacity(manifest, documents["projection.json"], documents["report.json"], sizes)


def parse_documents(artifacts):
    strings, parsed = {}, {}
    for filename, data in artifacts.items():
        try:
            value = data.decode("utf-8")
        except UnicodeError:
            raise MigrationError("invalid UTF-8 input") from None
        name = filename.removesuffix(".json")
        strings[name] = value
        parsed[name] = strict_json(value)
        if not isinstance(parsed[name], dict):
            raise MigrationError("invalid JSON document or duplicate key")
    return strings, parsed


def validated_result(documents, mode):
    # The backend uses ECMAScript number rendering, IANA aliases and the
    # registered import format. Use its pure validators on the same bytes.
    helper = Path(__file__).resolve().with_name("validate_rehearsal.mjs")
    try:
        check = subprocess.run(["node", str(helper), mode], input=json.dumps(documents),
                               capture_output=True, encoding="utf-8", timeout=30)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        raise MigrationError("offline validation needs the repository's Node runtime and backend dependencies") from None
    if check.returncode == 3:
        raise MigrationError("offline validation needs the repository's Node runtime and backend dependencies")
    if check.returncode:
        raise MigrationError("invalid export, workspace backup or rehearsal timezone")
    return json.loads(check.stdout)


def verify_download_details(path, role, workspace_public_id, digest):
    try:
        details = strict_json(read_bounded(path, 8192).decode("utf-8"))
    except UnicodeError:
        details = None
    if (not isinstance(details, dict)
            or details.get("format") != "klaxon-workspace-download"
            or type(details.get("version")) is not int or details["version"] != 1
            or not isinstance(details.get("filename"), str) or not details["filename"]
            or not isinstance(details.get("requestedAt"), str)
            or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", details["requestedAt"])):
        raise MigrationError(f"invalid {role} download details")
    try:
        requested_at = datetime.fromisoformat(details["requestedAt"][:-1])
    except ValueError:
        raise MigrationError(f"invalid {role} download time") from None
    if details.get("workspacePublicId") != workspace_public_id:
        raise MigrationError(f"{role} download details do not match the selected workspace")
    if details.get("sha256") != digest:
        raise MigrationError(f"{role} file does not match its download details")
    return requested_at


def rollback_diff(baseline, frozen, baseline_sha256=None, frozen_sha256=None, *,
                  workspace_public_id=None, baseline_details=None, frozen_details=None):
    recorded = {"baseline": baseline_sha256, "frozen": frozen_sha256}
    details = {"baseline": baseline_details, "frozen": frozen_details}
    check_details = workspace_public_id is not None or any(path is not None for path in details.values())
    if check_details and (not workspace_public_id or not workspace_public_id.strip() or not all(details.values())):
        raise MigrationError("supply the workspace public ID and both download details files together")
    if (baseline_sha256 is None) != (frozen_sha256 is None):
        raise MigrationError("supply both the baseline and frozen SHA-256 or omit both")
    for name, expected in recorded.items():
        if expected is not None and not DIGEST.fullmatch(expected.lower()):
            raise MigrationError(f"{name} SHA-256 must contain 64 hexadecimal digits")
    if baseline.samefile(frozen):
        raise MigrationError("select separate cutover and frozen rollback exports")
    files = {name: read_bounded(path, MAX_PORTABLE_BYTES)
             for name, path in (("baseline.json", baseline), ("frozen.json", frozen))}
    hashes = {name: sha256(files[name + ".json"]) for name in recorded}
    for name, expected in recorded.items():
        if expected is not None and hashes[name] != expected.lower():
            raise MigrationError(f"{name} file does not match its recorded SHA-256")
    if check_details:
        times = {name: verify_download_details(path, name, workspace_public_id, hashes[name])
                 for name, path in details.items()}
        if times["baseline"] >= times["frozen"]:
            raise MigrationError("the frozen download time must be later than the baseline; check the file pairs and clocks")
    strings, _ = parse_documents(files)
    report = validated_result(strings, "rollback")
    for name, digest in hashes.items():
        print(f"{name.capitalize()} file SHA-256: {digest}")
    differences = report["differences"]
    print(f"Portable differences: {len(differences)}")
    for difference in differences:
        print(difference)
    return 2 if differences else 0


def compare_rehearsal(output, backup_file, timezone, *, workspace_public_id=None, backup_details=None,
                      source_manifest_sha256=None):
    from rehearsal_fields import compare_records, source_conflict_details

    _, artifacts = verified_export(output, include_contents=True)
    manifest_hash = sha256(artifacts[MANIFEST_NAME])
    if source_manifest_sha256 is not None:
        if not DIGEST.fullmatch(source_manifest_sha256.lower()):
            raise MigrationError("recorded source manifest SHA-256 must contain 64 hexadecimal digits")
        if manifest_hash != source_manifest_sha256.lower():
            raise MigrationError("source manifest SHA-256 does not match the recorded import")
    artifacts["backup.json"] = read_bounded(backup_file, MAX_PORTABLE_BYTES)
    backup_hash = sha256(artifacts["backup.json"])
    if workspace_public_id is not None or backup_details is not None:
        if not workspace_public_id or not workspace_public_id.strip() or backup_details is None:
            raise MigrationError("supply the rehearsal workspace public ID and its download details file together")
        verify_download_details(backup_details, "rehearsal", workspace_public_id, backup_hash)
    strings, parsed = parse_documents(artifacts)
    validated = validated_result({**strings, "timezone": timezone}, "rehearsal")
    differences = compare_records(parsed["projection"]["records"], parsed["backup"]["payload"], validated["timezone"])
    issues = parsed["report"]["issues"]
    requires_review = sum(issue["severity"] == "quarantine" or issue.get("unresolved") is True for issue in issues)
    unresolved_tombstones = sum(row["outcome"] not in ("deleted", "surviving_version")
                                for row in parsed["projection"]["tombstones"])
    print(f"Source manifest SHA-256: {manifest_hash}")
    print(f"Destination file SHA-256: {backup_hash}")
    print(f"Destination differences: {len(differences)}")
    for difference in differences:
        print(difference)
    print(f"Source issues requiring review: {requires_review}")
    for conflict in source_conflict_details(parsed["report"]):
        print(conflict)
    print(f"Other source observations in report.json: {len(issues) - requires_review}")
    print(f"Unresolved source tombstones: {unresolved_tombstones}")
    return 2 if differences or validated["needsReview"] else 0


@dataclass(frozen=True)
class Source:
    path: Path
    kind: str

    def snapshot(self, origin):
        if self.kind == "archive":
            version, image = archive_reader.read_archive_database(self.path, origin)
            return read_archive_snapshot(image, origin, frozen_v16=version == 16)
        return read_snapshot(self.path, origin, frozen_v16=self.kind == "source-v16")


def source_paths(entries, archives, frozen_v16=()):
    sources = {}

    def add(entry, kind):
        origin, _, filename = entry.partition("=")
        if not ORIGIN.fullmatch(origin) or not filename:
            raise MigrationError("source must be a pseudonymous label and path (LABEL=PATH)")
        if origin in sources:
            raise MigrationError("source labels must be unique")
        try:
            path = Path(filename).resolve(strict=True)
            if not path.is_file():
                raise OSError
        except (OSError, ValueError):
            raise MigrationError(f"{origin}: source must be an existing file") from None
        if any(path.samefile(other.path) for other in sources.values()):
            raise MigrationError("give each source file a single label")
        sources[origin] = Source(path, kind)

    for entry in entries:
        add(entry, "source")
    for entry in archives:
        add(entry, "archive")
    for entry in frozen_v16:
        add(entry, "source-v16")
    if not sources:
        raise MigrationError("supply at least one --source, --source-v16 or --archive")
    return sources


def prepare_export(sources):
    snapshots = [source.snapshot(origin) for origin, source in sorted(sources.items())]
    projection, report = reconcile(snapshots)
    artifacts = {name: canonical(data) for name, data in zip(ARTIFACTS, (projection, report))}
    manifest = envelope("manifest", status="complete", sources={
        snapshot.origin: {"sha256": snapshot.sha256, "counts": snapshot.counts, "states": snapshot.states}
        for snapshot in snapshots
    }, artifacts={name: sha256(data) for name, data in artifacts.items()})
    return manifest, artifacts


def verify_sources(manifest, sources):
    if sources.keys() != manifest["sources"].keys():
        raise MigrationError("source labels must match the complete export")
    regenerated, _ = prepare_export(sources)
    for label, summary in regenerated["sources"].items():
        if json.dumps(summary, sort_keys=True) != json.dumps(manifest["sources"][label], sort_keys=True):
            raise MigrationError(f"{label}: SQLite source evidence differs from the manifest")
    for name in ARTIFACTS:
        if regenerated["artifacts"][name] != manifest["artifacts"][name]:
            raise MigrationError(f"{name} differs from the named SQLite sources")
    if regenerated.keys() != manifest.keys():
        raise MigrationError("unexpected fields in migration manifest")


def export(sources, output):
    manifest, artifacts = prepare_export(sources)

    output.mkdir(parents=True, exist_ok=True)
    with output_lock(output):
        path = checked_file(output / MANIFEST_NAME)
        paths = {name: checked_file(output / name) for name in ARTIFACTS}
        if path.exists():
            current = load_manifest(path)
            if current["sources"] != manifest["sources"]:
                raise MigrationError("source projections differ from the manifest; use a new output directory")
            if current["artifacts"] != manifest["artifacts"]:
                raise MigrationError("artifact hashes differ from the manifest; use a new output directory")
            if current["status"] == "complete":
                verify_export(output)
                return "already complete"
            for name, artifact in paths.items():
                if artifact.exists():
                    check_artifact(artifact, manifest["artifacts"][name])
        else:
            if any(artifact.exists() for artifact in paths.values()):
                raise MigrationError("output contains migration artifacts without a manifest")
            atomic_write(path, canonical({**manifest, "status": "writing"}))

        for name, artifact in paths.items():
            if not artifact.exists():
                atomic_write(artifact, artifacts[name])
        atomic_write(path, canonical(manifest))
        verify_export(output)
        return "complete"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    subcommands = parser.add_subparsers(dest="command", required=True)
    export_parser = subcommands.add_parser("export", help="extract and reconcile named SQLite sources and encrypted backups")
    verify_parser = subcommands.add_parser("verify", help="verify a completed export's checksums")
    for command in (export_parser, verify_parser):
        command.add_argument("--source", action="append", default=[], metavar="LABEL=PATH", help="a schema-17 v1 SQLite database")
        command.add_argument("--source-v16", action="append", default=[], metavar="LABEL=PATH",
                             help="a frozen schema-16 v1 SQLite database, including its adjacent committed WAL")
        command.add_argument("--archive", action="append", default=[], metavar="LABEL=PATH",
                             help="an encrypted v1 .klaxonbak; enter its passphrase at the hidden terminal prompt")
    preflight_parser = subcommands.add_parser("preflight", help="measure a completed export against v2 importer limits")
    compare_parser = subcommands.add_parser("compare", help="compare a rehearsal workspace backup with the source export")
    compare_parser.add_argument("--backup", type=Path, required=True, metavar="FILE")
    compare_parser.add_argument("--timezone", required=True, metavar="ZONE")
    compare_parser.add_argument("--source-manifest-sha256", metavar="HEX",
                                help="recorded Archive hash from the rehearsal's import results")
    compare_parser.add_argument("--workspace-public-id", metavar="ID", help="rehearsal workspace recorded at cutover")
    compare_parser.add_argument("--backup-details", type=Path, metavar="FILE",
                                help="download details saved with the rehearsal backup; use with --workspace-public-id")
    rollback_parser = subcommands.add_parser("rollback-diff", help="inventory portable changes since cutover")
    rollback_parser.add_argument("--baseline", type=Path, required=True, metavar="FILE")
    rollback_parser.add_argument("--frozen", type=Path, required=True, metavar="FILE")
    rollback_parser.add_argument("--workspace-public-id", metavar="ID",
                                 help="workspace recorded at cutover; use with both download details files")
    for role in ("baseline", "frozen"):
        rollback_parser.add_argument(f"--{role}-details", type=Path, metavar="FILE",
                                     help=f"download details JSON saved alongside the {role} archive")
        rollback_parser.add_argument(f"--{role}-sha256", nargs="?", const="", metavar="HEX",
                                     help=f"recorded SHA-256 of the {role} file; supply both file hashes together")
    for command in (export_parser, verify_parser, preflight_parser, compare_parser):
        command.add_argument("--output", type=Path, required=True, metavar="DIR")
    args = parser.parse_args(argv)
    try:
        if args.command == "rollback-diff":
            return rollback_diff(args.baseline, args.frozen, args.baseline_sha256, args.frozen_sha256,
                                 workspace_public_id=args.workspace_public_id,
                                 baseline_details=args.baseline_details, frozen_details=args.frozen_details)
        output = args.output.resolve()
        if args.command == "preflight":
            return preflight(output)
        if args.command == "compare":
            return compare_rehearsal(output, args.backup, args.timezone, workspace_public_id=args.workspace_public_id,
                                     backup_details=args.backup_details, source_manifest_sha256=args.source_manifest_sha256)
        if args.command == "verify":
            manifest, contents = verified_export(output)
            if args.source or args.archive or args.source_v16:
                sources = source_paths(args.source, args.archive, args.source_v16)
                verify_sources(manifest, sources)
                summary = "Matching planning snapshots" if args.archive else "Matching SQLite sources"
                print(f"Migration export verified. {summary}: {len(sources)}.")
            else:
                print("Migration export checksums verified.")
            print(f"Source manifest SHA-256: {sha256(contents[MANIFEST_NAME])}")
        else:
            sources = source_paths(args.source, args.archive, args.source_v16)
            # Reject using an input under a reserved output name. A source can
            # otherwise live in the same directory as the portable artifacts.
            reserved = {output / name for name in (MANIFEST_NAME, *ARTIFACTS, ".export.lock")}
            if reserved.intersection(source.path for source in sources.values()):
                raise MigrationError("source conflicts with a reserved output filename")
            status = export(sources, output)
            print(f"Migration export {status}.")
    except MigrationError as error:
        print(f"Migration error: {error}", file=sys.stderr)
        return 1
    except OSError as error:
        print(f"Migration error: local file operation failed (errno {error.errno})", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
