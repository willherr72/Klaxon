"""Build synthetic Klaxon 1 databases and export them with the Python migration tool.

The Rust parity test runs this script, seals each database image into a `.klaxonbak` with
Klaxon 1's own container code, converts it with this crate and compares the three files
byte for byte with what the Python exporter wrote here.

Every export below goes through the exporter's `--archive` path. Its decryption helper is a
Rust program that needs the Klaxon 1 desktop build, so `archive_reader.read_archive_database`
is replaced with a function that hands over the same database image the test seals, as the
repository's own exporter tests do. Each case with database files is then exported again
through `--source` and `--source-v16`, and the two exports must be identical.

Usage: oracle.py OUTPUT_DIR [--large MEBIBYTES]
"""

import contextlib
import io
import random
import sqlite3
import struct
import sys
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[4]
sys.path[:0] = [str(ROOT / "tools" / "migration"), str(ROOT / "spikes" / "migration")]

import export_legacy  # noqa: E402
from probe import schema_scripts, seed_fixture  # noqa: E402

DEFAULT_LANE = "00000000-0000-4000-8000-000000000001"
ARTIFACTS = ("manifest.json", "projection.json", "report.json")
OPEN = []  # Writers kept open so an uncommitted edit stays uncommitted while a case is exported.


class Fixtures:
    def __init__(self, out):
        self.out = out
        self.images = {}   # name -> (schema, image path, sqlite path or None)
        self.lines = []

    def path(self, name):
        return self.out / f"{name}.sqlite"

    def seed(self, name):
        path = self.path(name)
        seed_fixture(path)
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("UPDATE task_lanes SET created_at=1, updated_at=2 WHERE id=?", (DEFAULT_LANE,))
        return path

    def seed_v16(self, name, wal=False):
        path = self.path(name)
        db = sqlite3.connect(path)
        db.execute("CREATE TABLE schema_version(version INTEGER PRIMARY KEY)")
        for version, script in enumerate(schema_scripts()[:16], start=1):
            db.executescript(f"BEGIN;{script}; INSERT INTO schema_version VALUES({version}); COMMIT;")
        if wal:
            db.execute("PRAGMA journal_mode=WAL")
        return path, db

    def image(self, name, schema, path=None, data=None):
        """Record the image Klaxon 1 would put in a backup: an online backup of the committed pages."""
        if data is None:
            with closing(sqlite3.connect(path)) as reader, closing(sqlite3.connect(":memory:")) as copy:
                reader.backup(copy)
                data = copy.serialize()
        file = self.out / f"{name}.image"
        file.write_bytes(data)
        self.images[name] = (schema, file, path)
        self.lines.append(f"image\t{name}\t{len(data)}")

    def case(self, name, sources, expect_error=None):
        """Export `sources` ({label: image name or (image name, declared schema)}) as archives."""
        declared = {}
        for label, image in sources.items():
            image, schema = image if isinstance(image, tuple) else (image, self.images[image][0])
            declared[label] = (image, schema)
        target = self.out / name
        arguments = ["export", "--output", str(target)]
        files = {}
        for label, (image, _) in declared.items():
            # The exporter refuses one file under two labels, so each label gets its own copy.
            files[label] = self.out / f"{name}.{label}.archive"
            files[label].write_bytes(self.images[image][1].read_bytes())
            arguments += ["--archive", f"{label}={files[label]}"]

        def decrypted(path, origin):
            assert Path(path) == files[origin].resolve()
            return declared[origin][1], files[origin].read_bytes()

        error = io.StringIO()
        with patch("archive_reader.read_archive_database", side_effect=decrypted), \
                contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(error):
            status = export_legacy.main(arguments)
        if expect_error is not None:
            message = error.getvalue().strip()
            assert status == 1 and expect_error in message and message.startswith("Migration error: "), (name, status, message)
            assert not target.exists(), name
            assert "\t" not in message and "\n" not in message
            self.lines.append(f"case\t{name}\terror\t{message.removeprefix('Migration error: ')}")
        else:
            assert status == 0, (name, error.getvalue())
            self.lines.append(f"case\t{name}\tok\t")
            self.check_sqlite_path(name, declared, target)
        for label, (image, schema) in declared.items():
            self.lines.append(f"source\t{label}\t{image}\t{schema}")

    def check_sqlite_path(self, name, declared, target):
        """The same sources given as SQLite files must produce the same three files."""
        arguments = ["export", "--output", str(self.out / f"{name}.from-sqlite")]
        if len({image for image, _ in declared.values()}) != len(declared):
            return
        for label, (image, schema) in declared.items():
            actual, _, path = self.images[image]
            if path is None or actual != schema:
                return
            arguments += ["--source-v16" if schema == 16 else "--source", f"{label}={path}"]
        with contextlib.redirect_stdout(io.StringIO()):
            assert export_legacy.main(arguments) == 0, name
        for artifact in ARTIFACTS:
            assert (target / artifact).read_bytes() == (self.out / f"{name}.from-sqlite" / artifact).read_bytes(), (name, artifact)
        self.sqlite_checked = getattr(self, "sqlite_checked", 0) + 1


def fields(fx):
    """Committed WAL edits, an uncommitted edit, every recurrence shape and device-only columns."""
    path = fx.seed("fields")
    db = sqlite3.connect(path)
    OPEN.append(db)
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("PRAGMA wal_autocheckpoint=0")
    db.executescript("""
        UPDATE reminders SET task_sort_key=100.0000000001, due_at=1795449600000 WHERE id='t';
        UPDATE reminders SET task_sort_key=100.0 WHERE id='u';
        UPDATE task_steps SET title='committed' WHERE id='s';
        UPDATE reminders SET state='snoozed', snooze_until=200,
          repeat_rule='{"kind":"monthly","day":31}', sound_path='device-only-path',
          source='provider', external_id='external-attribution' WHERE id='r';
        INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,repeat_rule)
        VALUES ('weekly','weekly',0,0,'fired',1,2,'{"kind":"weekly","weekdays":[0,6]}'),
          ('interval','interval',100,1,'dismissed',1,2,'{"kind":"interval","every_seconds":60}'),
          ('daily','daily',100,2,'completed',1,2,' { "kind" : "daily" } '),
          ('weekdays','weekdays',-5,2,'pending',1,2,'{"weekdays":[6,-0,3,3,0],"kind":"weekly"}'),
          ('old-interval','old interval',7,1,'pending',1,2,'{"every_seconds":1,"kind":"interval"}'),
          ('long-interval','long interval',7,1,'pending',1,2,'{"kind":"interval","every_seconds":9007199254740991}'),
          ('first-day','first day',8640000000000000,1,'pending',-8640000000000000,2,'{"kind":"monthly","day":1}'),
          ('snoozed-pending','snooze kept',9,1,'pending',1,2,NULL),
          ('described','described',9,0,'pending',1,2,NULL);
        UPDATE reminders SET snooze_until=-1 WHERE id='snoozed-pending';
        UPDATE reminders SET description='' WHERE id='described';
        INSERT INTO reminders(id,title,description,due_at,priority,state,created_at,updated_at,silent,task_lane_id,
                              task_sort_key,repeat_rule,snooze_until,tags,sound_path)
        VALUES ('scheduled-task','task with a schedule','details',55,0,'snoozed',3,4,1,'work',-2.5,'{"kind":"daily"}',
                77,'["home","a b"]','sound.wav'),
               ('fired-task','fired task',NULL,0,1,'fired',3,4,1,'work',3,NULL,NULL,'[]',NULL),
               ('unranked','unranked task',NULL,0,1,'pending',3,9,1,'work',NULL,NULL,NULL,'[]',NULL);
        INSERT INTO task_steps VALUES ('s3','scheduled-task','a',1,-7,5,6), ('s4','scheduled-task','b',0,-7,5,6),
                                      ('s5','unranked','c',0,9007199254740991,5,6);
        INSERT INTO day_notes VALUES ('2024-02-29','',1,2);
        UPDATE day_notes SET body='mañana 日本語' WHERE day='2026-11-23';
        INSERT INTO settings VALUES ('list_sort_order','date_asc'), ('secret-key','secret-value');
        INSERT INTO peers(id,name,shared_secret,created_at) VALUES ('peer-id','peer-name','pair-secret',1);
        INSERT INTO tombstones(id,deleted_at) VALUES ('gone',5), ('weekly',1), ('interval',2);
    """)
    db.execute("BEGIN")
    db.execute("UPDATE task_steps SET title='uncommitted' WHERE id='s'")
    fx.image("fields", 17, path)
    image = fx.images["fields"][1].read_bytes()
    assert image[18:20] == b"\x02\x02", "the fixture must keep the WAL format bytes"


def awkward(fx):
    """Text that is easy to write differently: escapes, controls, astral characters and long values."""
    path = fx.seed("awkward")
    controls = "".join(chr(code) for code in range(1, 32))
    long_text = ("long text with \"quotes\" \\ and é 日本語 🚀 \n" * 400)
    edge_id = "i" * 256
    rows = [
        ("quotes", 'He said "hi" \\ and left / done', '["\\"q\\"","back\\\\slash","a/b"]'),
        ("controls", controls + "\x7f\x80  ﻿", '["tab\\there","\\u0000nul","\\u001f"]'),
        ("astral", "🚀 𝒜 \U0010ffff 👩‍👩‍👧‍👦 é ‮RTL‬", '["\\ud83d\\ude80","😀","é","\\u00e9","\\uD83D\\uDE00"]'),
        ("long", long_text, '["' + "t" * 3000 + '"]'),
        ("whitespace", "  leading and trailing  \r\n\t", ' [ "a" ,\n"b"\t,\r"c" ] '),
        ("empty", "", "[]"),
        ("dupes", "same tag twice", '["a","a","A",""]'),
        (edge_id, "an id of exactly 256 characters", '["edge"]'),
        ("日本語-id 🚀", "unicode id", "[]"),
        ("id with \"quote\" and \\", "awkward id", "[]"),
        ("many-tags", "many tags", "[" + ",".join(f'"tag {n}"' for n in range(600)) + "]"),
    ]
    with closing(sqlite3.connect(path)) as db, db:
        for index, (legacy_id, body, tags) in enumerate(rows):
            db.execute("INSERT INTO thoughts(id,body,tags,created_at,updated_at) VALUES (?,?,?,?,?)",
                       (legacy_id, body, tags, index, index + 1))
            db.execute(
                "INSERT INTO reminders(id,title,description,due_at,priority,state,created_at,updated_at,tags,source,external_id)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                ("r-" + legacy_id[:200], body, body[::-1], index, index % 3, "pending", index, index + 1, tags, body[:40], body[:80]))
            db.execute(
                "INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,tags,silent,task_lane_id,task_sort_key)"
                " VALUES (?,?,0,1,'completed',?,?,?,1,?,?)",
                ("t-" + legacy_id[:200], body, index, index + 1, tags, "work", index / 7))
            db.execute("INSERT INTO task_steps VALUES (?,?,?,?,?,?,?)",
                       ("s-" + legacy_id[:200], "t-" + legacy_id[:200], body, index % 2, 100 - index, index, index + 1))
        # A NUL inside text, which SQLite stores and both readers must keep.
        db.execute("INSERT INTO thoughts(id,body,tags,created_at,updated_at) VALUES ('nul', CAST(x'6100620063' AS TEXT), '[]', 1, 2)")
        db.execute("INSERT INTO task_lanes VALUES ('lane \"quoted\" 🚀', ?, 3, 0, 5, 6)", (long_text[:500],))
        db.execute("INSERT INTO day_notes VALUES ('2025-12-31', ?, 1, 2)", (long_text,))
        db.execute("INSERT INTO day_notes VALUES ('0001-01-01', ?, 1, 2)", (controls,))
        db.execute("INSERT INTO day_notes VALUES ('9999-12-31', 'last day', 1, 2)")
    fx.image("awkward", 17, path)


def invalid(fx):
    """Rows the exporter quarantines or flags, including values of the wrong SQLite type."""
    path = fx.seed("invalid")
    long_raw = "x" * 300 + "é🚀"
    with closing(sqlite3.connect(path)) as db, db:
        db.executescript("""
            UPDATE reminders SET tags='[broken', updated_at=3 WHERE id='t';
            INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,repeat_rule)
            VALUES ('invalid-state','oops',4,3,'other',1,2,'{"kind":"lunar"}'),
                   ('invalid-rule','oops',4,0,'pending',1,2,'{"kind":"lunar"}'),
                   ('invalid-snooze','oops',4,0,'snoozed',1,2,NULL),
                   ('rule-extra','oops',4,0,'pending',1,2,'{"kind":"daily","extra":1}'),
                   ('rule-dupe','oops',4,0,'pending',1,2,'{"kind":"daily","kind":"daily"}'),
                   ('rule-empty-week','oops',4,0,'pending',1,2,'{"kind":"weekly","weekdays":[]}'),
                   ('rule-float-day','oops',4,0,'pending',1,2,'{"kind":"weekly","weekdays":[1.0]}'),
                   ('rule-bool-day','oops',4,0,'pending',1,2,'{"kind":"weekly","weekdays":[true]}'),
                   ('rule-day-32','oops',4,0,'pending',1,2,'{"kind":"monthly","day":32}'),
                   ('rule-zero','oops',4,0,'pending',1,2,'{"kind":"interval","every_seconds":0}'),
                   ('rule-unsafe','oops',4,0,'pending',1,2,'{"kind":"interval","every_seconds":9007199254740992}'),
                   ('rule-huge','oops',4,0,'pending',1,2,'{"kind":"interval","every_seconds":123456789012345678901234567890}'),
                   ('rule-nan','oops',4,0,'pending',1,2,'{"kind":"interval","every_seconds":NaN}'),
                   ('rule-array','oops',4,0,'pending',1,2,'["daily"]'),
                   ('rule-trailing','oops',4,0,'pending',1,2,'{"kind":"daily"} x'),
                   ('rule-comma','oops',4,0,'pending',1,2,'{"kind":"daily",}'),
                   ('rule-surrogate','oops',4,0,'pending',1,2,'{"kind":"dail\\ud800"}'),
                   ('rule-empty','oops',4,0,'pending',1,2,''),
                   ('rule-number','oops',4,0,'pending',1,2,5),
                   ('rule-blob','oops',4,0,'pending',1,2,x'7b7d'),
                   ('priority-text','oops',4,'1','pending',1,2,NULL),
                   ('priority-real','oops',4,1.5,'pending',1,2,NULL),
                   ('priority-negative','oops',4,-1,'pending',1,2,NULL),
                   ('state-blob','oops',4,0,x'70656e64696e67',1,2,NULL),
                   ('state-number','oops',4,0,7,1,2,NULL),
                   ('due-real','oops',4.5,0,'pending',1,2,NULL),
                   ('due-text','oops','soon',0,'pending',1,2,NULL),
                   ('due-huge','oops',8640000000000001,0,'pending',1,2,NULL),
                   ('due-infinite','oops',9e999,0,'pending',1,2,NULL),
                   ('created-low','oops',4,0,'pending',-8640000000000001,2,NULL),
                   ('updated-text','oops',4,0,'pending',1,'later',NULL),
                   ('updated-max','fine',4,0,'pending',1,9223372036854775807,NULL),
                   ('title-blob',x'00ff',4,0,'pending',1,2,NULL),
                   ('title-number',42,4,0,'pending',1,2,NULL),
                   ('title-not-utf8',CAST(x'c328' AS TEXT),4,0,'pending',1,2,NULL),
                   (CAST(x'ff' AS TEXT),'id that is not UTF-8',4,0,'pending',1,2,NULL),
                   ('','empty id',4,0,'pending',1,2,NULL),
                   (x'6964','blob id',4,0,'pending',1,2,NULL),
                   (17,'numeric id',4,0,'pending',1,2,NULL),
                   ('line' || char(10) || 'break','control in id',4,0,'pending',1,2,NULL);
            INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,silent)
            VALUES ('invalid-lane','oops',0,1,'pending',1,2,1),
                   ('dangling-lane','oops',0,1,'pending',1,2,1),
                   ('silent-two','oops',0,1,'pending',1,2,2),
                   ('silent-text','oops',0,1,'weird',1,2,'yes'),
                   ('silent-negative','oops',0,1,'pending',1,2,-1);
            UPDATE reminders SET task_lane_id='absent' WHERE id='dangling-lane';
            INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,silent,task_lane_id,task_sort_key)
            VALUES ('rank-text','oops',0,1,'pending',1,2,1,'work','first'),
                   ('rank-blob','oops',0,1,'pending',1,2,1,'work',x'01'),
                   ('rank-infinite','oops',0,1,'pending',1,2,1,'work',9e999),
                   ('rank-negative-infinite','oops',0,1,'pending',1,2,1,'work',-9e999),
                   ('rank-numeric-text','fine',0,1,'pending',1,2,1,'work','12.5'),
                   ('lane-number','oops',0,1,'pending',1,2,1,5,1.0),
                   ('lane-blob','oops',0,1,'pending',1,2,1,x'776f726b',1.0),
                   ('lane-empty','oops',0,1,'pending',1,2,1,'',1.0),
                   ('snooze-text','oops',0,1,'pending',1,2,1,'work',1.0),
                   ('external-blob','oops',0,1,'pending',1,2,1,'work',1.0),
                   ('description-blob','oops',0,1,'pending',1,2,1,'work',1.0),
                   ('source-number','oops',0,1,'pending',1,2,1,'work',1.0);
            UPDATE reminders SET snooze_until='tomorrow' WHERE id='snooze-text';
            UPDATE reminders SET external_id=x'0102' WHERE id='external-blob';
            UPDATE reminders SET description=x'0102' WHERE id='description-blob';
            UPDATE reminders SET source=3.25 WHERE id='source-number';
            INSERT INTO task_steps VALUES ('orphan','absent','orphan',0,1,1,2),
              ('not-task','r','orphan',0,1,1,2),
              ('flag-two','t','oops',2,1,1,2),
              ('flag-text','t','oops','yes',1,1,2),
              ('rank-real','t','oops',0,1.5,1,2),
              ('rank-unsafe','t','oops',0,9007199254740992,1,2),
              ('parent-blob',x'74','oops',0,1,1,2),
              ('title-blob','t',x'ff',0,1,1,2);
            INSERT INTO day_notes VALUES ('2023-02-29','bad day',1,2), ('2026-1-01','short month',1,2),
              ('20261123','compact',1,2), ('2026-W48-1','week date',1,2), ('0000-01-01','year zero',1,2),
              ('2026-11-23T00:00','date time',1,2), ('not a date','words',1,2), ('2026-12-01',x'ff',1,2);
            INSERT INTO task_lanes VALUES ('lane-order-text','oops','first',0,1,2),
              ('lane-default-two','oops',4,2,1,2), ('lane-name-blob',x'ff',5,0,1,2),
              ('lane-order-unsafe','oops',9007199254740992,0,1,2);
            INSERT INTO thoughts(id,body,tags,created_at,updated_at) VALUES
              ('tags-object','oops','{"a":1}',1,2), ('tags-number','oops','[1]',1,2), ('tags-nested','oops','[["a"]]',1,2),
              ('tags-null','oops','null',1,2), ('tags-lone-high','oops','["\\ud800"]',1,2),
              ('tags-lone-low','oops','["ok","\\udc00x"]',1,2), ('tags-reversed-pair','oops','["\\ude00\\ud83d"]',1,2),
              ('tags-control','oops','["a' || char(9) || 'b"]',1,2), ('tags-single-quote','oops','[''a'']',1,2),
              ('tags-trailing','oops','["a"],',1,2), ('tags-bom','oops',char(65279) || '[]',1,2),
              ('tags-blob','oops',x'5b5d',1,2), ('tags-empty','oops','',1,2), ('tags-bad-escape','oops','["\\x41"]',1,2),
              ('tags-short-escape','oops','["\\u12"]',1,2), ('tags-leading-zero','oops','[01]',1,2),
              ('body-blob',x'ff00',  '[]',1,2), ('body-number',1.5,'[]',1,2);
            INSERT INTO tombstones(id,deleted_at) VALUES ('tomb-text','yesterday'), ('tomb-real',1.5),
              ('tomb-huge',8640000000000001), ('tomb-ok',-8640000000000000), ('',5);
            INSERT INTO settings VALUES ('list_sort_order','newest'), ('other','1');
        """)
        db.execute("INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,repeat_rule) VALUES (?,?,4,0,?,1,2,?)",
                   ("long-raw", "oops", long_raw, long_raw))
        db.execute("INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at) VALUES (?,?,4,0,'pending',1,2)",
                   ("j" * 257, "an id one character too long"))
        db.execute("INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,silent,task_lane_id) VALUES (?,?,0,1,'pending',1,2,1,?)",
                   ("long-lane", "oops", "l" * 257))
        db.execute("INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,silent,task_lane_id) VALUES (?,?,0,1,'pending',1,2,1,?)",
                   ("missing-long-lane", "oops", "m" * 256))
        db.execute("INSERT INTO thoughts(id,body,tags,created_at,updated_at) VALUES ('tags-long','oops',?,1,2)", ("[" + "9" * 5000,))
        db.execute("INSERT INTO thoughts(id,body,tags,created_at,updated_at) VALUES ('tags-deep','oops',?,1,2)", ("[" * 3000 + "]" * 3000,))
    fx.image("invalid", 17, path)


def floats(fx):
    """Fractional ranks across the whole range of doubles, with ties and integer-valued ranks."""
    path = fx.seed("floats")
    rng = random.Random(20261204)
    ranks = [0.0, -0.0, 1.0, -1.0, 0.1, 0.5, 1e15, 1e16, 9999999999999998.0, 1.2345678901234568e17, 1e22, 1e23,
             5e-324, 2.2250738585072014e-308, 1.7976931348623157e308, -1.7976931348623157e308, 0.0001, 0.00001,
             123456.789, 1 / 3, 2 / 3, 100.0, 100.0, 100.0000000001, 99.9999999999, 9007199254740993.0, 4.35, 0.3]
    while len(ranks) < 420:
        value = struct.unpack("<d", struct.pack("<Q", rng.getrandbits(64)))[0]
        if value == value and abs(value) != float("inf"):
            ranks.append(value)
    ranks += [rng.uniform(-1000, 1000) for _ in range(80)] + [round(rng.uniform(0, 100), 3) for _ in range(80)]
    # Values that sit exactly halfway between two equally short decimal forms. Python prints the even one.
    ranks += [562949953421312.25, 562949953421312.75, -659309805582788.25, 70368744177664.03125, 9.5, 0.125, 0.375]
    for shift in range(1, 7):
        ranks += [rng.choice((-1, 1)) * rng.randrange(2**44, 2**53) / 2**shift for _ in range(60)]
    ranks += [(2**power + 1) / 2**(power // 2 + 1) for power in range(1, 60)]
    with closing(sqlite3.connect(path)) as db, db:
        for index, rank in enumerate(ranks):
            db.execute(
                "INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,silent,task_lane_id,task_sort_key)"
                " VALUES (?,?,?,1,'pending',1,?,1,?,?)",
                (f"f{index:04}", f"rank {index}", rng.choice([0, 0, 5, 17]), rng.randrange(2, 6),
                 rng.choice(["work", DEFAULT_LANE]), rank))
        # SQLite keeps an integer written to this REAL column as a float, and text that is not a number as text.
        db.execute("UPDATE reminders SET task_sort_key=9007199254740993 WHERE id='f0005'")
    fx.image("floats", 17, path)


def schema16(fx):
    """Klaxon 0.10.3 databases, which have no task steps, with and without a write-ahead log."""
    for name, wal in (("v16-wal", True), ("v16-plain", False)):
        path, db = fx.seed_v16(name, wal)
        OPEN.append(db)
        db.executescript("""
            INSERT INTO task_lanes(id,name,order_index,is_default,created_at,updated_at) VALUES ('work','Work',2,0,1,2);
            INSERT INTO thoughts VALUES('c','committed','["phone"]',1,1), ('phone-only','seen on the phone 📱','[]',3,4);
            INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,silent,task_lane_id)
            SELECT 't','older task',0,1,'pending',1,1,1,id FROM task_lanes WHERE is_default=1;
            INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,silent,task_lane_id,task_sort_key)
            VALUES ('u','task without steps',0,1,'completed',1,2,1,'work',1024.0);
            INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,repeat_rule,snooze_until)
            VALUES ('r','alarm',100,1,'snoozed',1,2,'{"kind":"weekly","weekdays":[1,3]}',500);
            INSERT INTO day_notes VALUES ('2026-11-23','note',1,2);
            INSERT INTO tombstones(id,deleted_at) VALUES ('gone',9), ('c',0);
            INSERT INTO settings VALUES ('list_sort_order','date_desc');
        """)
        db.commit()
        if wal:
            db.execute("UPDATE thoughts SET body='uncommitted' WHERE id='c'")
        fx.image(name, 16, path)
        if wal:
            assert fx.images[name][1].read_bytes()[18:20] == b"\x02\x02"


def devices(fx):
    """Pairs and triples of devices that disagree, for reconciliation."""
    alpha, beta = fx.seed("alpha"), fx.seed("beta")
    for path in (alpha, beta):
        with closing(sqlite3.connect(path)) as db:
            db.executescript("""
                INSERT INTO task_lanes VALUES ('z','Z',2,0,1,2);
                INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,silent,task_lane_id,task_sort_key)
                VALUES ('ordered','ordered',0,1,'pending',1,2,1,'work',100.0),
                       ('childless','childless',0,1,'pending',1,2,1,'work',99.9999999999);
                UPDATE reminders SET task_sort_key=100.0 WHERE id='u';
            """)
    with closing(sqlite3.connect(alpha)) as db:
        db.executescript("""
            INSERT INTO tombstones(id,deleted_at) VALUES ('r',2), ('s',1), ('untyped',10), ('c',3);
            UPDATE reminders SET title='alpha title' WHERE id='u';
            INSERT INTO settings VALUES ('list_sort_order','date_asc');
        """)
    with closing(sqlite3.connect(beta)) as db:
        db.executescript("""
            UPDATE reminders SET silent=0,task_lane_id=NULL,updated_at=3 WHERE id='t';
            UPDATE reminders SET title='newest',updated_at=4 WHERE id='u';
            UPDATE reminders SET updated_at=4 WHERE id='ordered';
            UPDATE thoughts SET updated_at=4 WHERE id='c';
            UPDATE day_notes SET body='parallel edit' WHERE day='2026-11-23';
            UPDATE task_lanes SET is_default=1,updated_at=3 WHERE id='z';
            INSERT INTO settings VALUES ('list_sort_order','date_desc');
        """)
    fx.image("alpha", 17, alpha)
    fx.image("beta", 17, beta)

    # Lanes with the same rank: each device shows part of the board.
    lanes = {"board-phone": ("draft", "review"), "board-desktop": ("review", "file"), "board-tablet": ("file", "draft"),
             "board-other": ("solo",)}
    for name, shown in lanes.items():
        path = fx.seed(name)
        with closing(sqlite3.connect(path)) as db, db:
            for position, lane in enumerate(shown):
                # Equal order_index and created_at; rowid order is the order the device shows.
                db.execute("INSERT INTO task_lanes VALUES (?,?,7,0,3,?)", (lane, lane.title(), 10 + position))
                db.execute(
                    "INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,silent,task_lane_id,task_sort_key)"
                    " VALUES (?,?,0,1,'pending',1,2,1,?,?)", (f"{name}-{lane}", f"in {lane}", lane, position))
            # A task and a step whose parents live on another device.
            db.execute(
                "INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,silent,task_lane_id,task_sort_key)"
                " VALUES (?,?,0,1,'pending',1,2,1,?,1.5)", (f"{name}-visitor", "task in a lane from elsewhere", "file"))
            db.execute("INSERT INTO task_steps VALUES (?,?,?,0,1,1,2)", (f"{name}-step", "board-desktop-file", "step for a task from elsewhere"))
            db.execute("UPDATE task_lanes SET is_default=0")
        fx.image(name, 17, path)

    # Deletions: a step tombstone beats a newer edit, an invalid tombstone blocks, a later edit survives.
    first, second = fx.seed("deletes-a"), fx.seed("deletes-b")
    with closing(sqlite3.connect(first)) as db:
        db.executescript("""
            INSERT INTO tombstones(id,deleted_at) VALUES ('s',1), ('c',5), ('u',2), ('r','broken'), ('s2',3);
            DELETE FROM task_steps WHERE id='s';
            UPDATE thoughts SET body='edited at the deletion time',updated_at=5 WHERE id='c';
            INSERT INTO thoughts(id,body,tags,created_at,updated_at) VALUES ('same-time','first words','[]',1,7),
              ('one-broken','valid here','[]',1,7), ('older-broken','newer valid','[]',1,9), ('both','same','["x"]',1,2);
            INSERT INTO settings VALUES ('list_sort_order','date_asc');
        """)
    with closing(sqlite3.connect(second)) as db:
        db.executescript("""
            UPDATE task_steps SET title='edited after deletion',updated_at=99 WHERE id='s';
            UPDATE task_steps SET updated_at=3 WHERE id='s2';
            UPDATE reminders SET title='edited after deletion',updated_at=3 WHERE id='u';
            INSERT INTO tombstones(id,deleted_at) VALUES ('r',4), ('c',1), ('2026-11-23',50);
            INSERT INTO thoughts(id,body,tags,created_at,updated_at) VALUES ('same-time','second words','[]',1,7),
              ('one-broken','broken here','[broken',1,7), ('older-broken','older broken','[broken',1,8), ('both','same','["x"]',1,2);
            INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at) VALUES ('c','a reminder sharing a capture id',1,1,'pending',1,2);
        """)
    fx.image("deletes-a", 17, first)
    fx.image("deletes-b", 17, second)


def edges(fx):
    """Unusual but valid databases."""
    path = fx.seed("bigpage")
    with closing(sqlite3.connect(path)) as db:
        db.execute("PRAGMA page_size=65536")
        db.execute("VACUUM")
    data = path.read_bytes()
    assert data[16:18] == b"\0\x01"
    fx.image("bigpage", 17, path, data)

    path = fx.seed("no-lanes")
    with closing(sqlite3.connect(path)) as db, db:
        db.executescript("DELETE FROM task_lanes; DELETE FROM task_steps;")
    fx.image("no-lanes", 17, path)

    path = fx.seed("no-default")
    with closing(sqlite3.connect(path)) as db, db:
        db.executescript("UPDATE task_lanes SET is_default=0; INSERT INTO task_lanes VALUES ('a-first','A',0,0,0,0);")
    fx.image("no-default", 17, path)

    path = fx.seed("two-defaults")
    with closing(sqlite3.connect(path)) as db, db:
        db.executescript("UPDATE task_lanes SET is_default=1;")
    fx.image("two-defaults", 17, path)

    path = fx.seed("empty")
    with closing(sqlite3.connect(path)) as db, db:
        db.executescript("DELETE FROM reminders; DELETE FROM thoughts; DELETE FROM day_notes; DELETE FROM task_steps;")
    fx.image("empty", 17, path)


def errors(fx):
    """Images the exporter refuses, with the reason it prints."""
    seed = fx.seed("refused")
    good = seed.read_bytes()
    page_size = int.from_bytes(good[16:18], "big")

    path = fx.seed("schema18")
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO schema_version VALUES(18)")
    fx.image("schema18", 17, path)

    path = fx.seed("history-gap")
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("DELETE FROM schema_version WHERE version=8")
    fx.image("history-gap", 17, path)

    path, db = fx.seed_v16("v16-with-steps")
    db.execute("CREATE TABLE Task_Steps(id TEXT)")
    db.commit()
    db.close()
    fx.image("v16-with-steps", 16, path)

    path, db = fx.seed_v16("v15")
    db.execute("DELETE FROM schema_version WHERE version=16")
    db.commit()
    db.close()
    fx.image("v15", 16, path)

    path = fx.seed("no-table")
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("DROP TABLE day_notes")
    fx.image("no-table", 17, path)

    fx.image("short-header", 17, None, good[:40])
    fx.image("partial-page", 17, None, good[:-1])
    fx.image("missing-page", 17, None, good[:-page_size])
    fx.image("extra-page", 17, None, good + bytes(page_size))
    fx.image("bad-page-size", 17, None, good[:16] + b"\x03\x00" + good[18:])
    fx.image("unknown-journal", 17, None, good[:18] + b"\x03\x03" + good[20:])
    fx.image("mixed-journal", 17, None, good[:18] + b"\x01\x02" + good[20:])
    fx.image("stale-page-count", 17, None, good[:92] + bytes(4) + good[96:])
    fx.image("no-schema-root", 17, None, good[:100] + bytes(page_size - 100) + good[page_size:])
    # Damage inside a table page: the header is consistent but SQLite's own check fails.
    with closing(sqlite3.connect(seed)) as db:
        root = db.execute("SELECT rootpage FROM sqlite_schema WHERE name='reminders'").fetchone()[0]
    start = (root - 1) * page_size
    fx.image("damaged-page", 17, None, good[:start] + bytes([0x0d]) + b"\xff" * 99 + good[start + 100:])

    for name, expected in (
        ("schema18", "unsupported schema version"),
        ("history-gap", "schema migration history"),
        ("v16-with-steps", "frozen schema-16"),
        ("v15", "frozen schema-16"),
        ("no-table", "unreadable or incompatible SQLite archive"),
        ("short-header", "invalid SQLite archive header"),
        ("partial-page", "page count or size is inconsistent"),
        ("missing-page", "page count or size is inconsistent"),
        ("extra-page", "page count or size is inconsistent"),
        ("bad-page-size", "page count or size is inconsistent"),
        ("unknown-journal", "unsupported SQLite archive journal format"),
        ("mixed-journal", "unsupported SQLite archive journal format"),
        ("stale-page-count", "page count or size is inconsistent"),
        ("no-schema-root", "SQLite archive"),
        ("damaged-page", "SQLite"),
    ):
        fx.case("refused-" + name, {"phone": name}, expect_error=expected)
    # The schema the backup declares must be the schema of its database.
    fx.case("refused-declared-16", {"phone": ("seed", 16)}, expect_error="frozen schema-16")
    fx.case("refused-declared-17", {"phone": ("v16-plain", 17)}, expect_error="unsupported schema version")
    # One bad source stops a whole export, and the first label in order is the one reported.
    fx.case("refused-second-source", {"desktop": "seed", "phone": "schema18"}, expect_error="phone: unsupported schema version")


def large(fx, mebibytes):
    """A backup of a realistic upper size: many planning rows plus bulk in tables the import ignores."""
    path = fx.seed("large")
    rng = random.Random(7)
    with closing(sqlite3.connect(path)) as db, db:
        db.executemany("INSERT INTO thoughts(id,body,tags,created_at,updated_at) VALUES (?,?,?,?,?)",
                       ((f"c{n:05}", "capture body " * rng.randrange(1, 12), '["bulk"]', n, n + 1) for n in range(600)))
        db.executemany(
            "INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,silent,task_lane_id,task_sort_key)"
            " VALUES (?,?,0,1,'pending',1,2,1,'work',?)", ((f"k{n:05}", f"task {n}", n * 1.5) for n in range(300)))
        db.executemany("INSERT INTO task_steps VALUES (?,?,?,0,?,1,2)",
                       ((f"k{n:05}-{m}", f"k{n:05}", f"step {m}", m) for n in range(300) for m in range(2)))
        # Peers hold connection history that no import reads; here they only add size.
        filler = "x" * 1024
        db.executemany("INSERT INTO peers(id,name,shared_secret,created_at,last_sync_error) VALUES (?,?,?,1,?)",
                       ((f"peer{n}", "bulk", "secret", filler * 64) for n in range(mebibytes * 16)))
    fx.image("large", 17, path)
    fx.case("large", {"desktop": "large"})


def main(arguments):
    out = Path(arguments[0])
    out.mkdir(parents=True, exist_ok=True)
    fx = Fixtures(out)
    if arguments[1:2] == ["--large"]:
        large(fx, int(arguments[2]))
    else:
        fx.image("seed", 17, fx.seed("seed"))
        fields(fx)
        awkward(fx)
        invalid(fx)
        floats(fx)
        schema16(fx)
        devices(fx)
        edges(fx)
        for name in ("seed", "fields", "awkward", "invalid", "floats", "v16-wal", "v16-plain", "bigpage", "no-lanes",
                     "no-default", "two-defaults", "empty"):
            fx.case("single-" + name, {"backup-1": name})
        fx.case("label-digits", {"0": "seed"})
        fx.case("label-longest", {"z" + "9_-" * 10 + "a": "fields"})
        fx.case("pair-alpha-beta", {"beta": "beta", "alpha": "alpha"})
        fx.case("pair-phone16-desktop17", {"phone": "v16-wal", "desktop": "fields"})
        fx.case("pair-same-database", {"backup-1": "awkward", "backup-2": "awkward"})
        # The labels the Planner apps give backups, in the order they were chosen.
        fx.case("app-two-backups", {"backup-1": "v16-wal", "backup-2": "fields"})
        fx.case("app-three-backups", {"backup-1": "alpha", "backup-2": "beta", "backup-3": "invalid"})
        fx.case("pair-invalid-and-valid", {"alpha": "invalid", "beta": "seed"})
        fx.case("pair-deletes", {"a": "deletes-a", "b": "deletes-b"})
        fx.case("pair-deletes-reversed", {"b": "deletes-a", "a": "deletes-b"})
        fx.case("boards-two", {"phone": "board-phone", "desktop": "board-desktop"})
        fx.case("boards-cycle", {"phone": "board-phone", "desktop": "board-desktop", "tablet": "board-tablet"})
        fx.case("boards-partial", {"phone": "board-phone", "other": "board-other", "desktop": "board-desktop"})
        fx.case("boards-no-parent", {"phone": "board-phone", "other": "board-other"})
        fx.case("eight-sources", {f"device-{n}": name for n, name in enumerate(
            ("seed", "fields", "awkward", "invalid", "floats", "v16-plain", "alpha", "beta"))})
        errors(fx)
    (out / "cases.tsv").write_text("\n".join(fx.lines) + "\n", encoding="utf-8")
    print(f"python {sys.version.split()[0]}, sqlite {sqlite3.sqlite_version}: {sum(line.startswith('case') for line in fx.lines)} cases, "
          f"{getattr(fx, 'sqlite_checked', 0)} also matched through --source/--source-v16")
    for db in OPEN:
        db.close()


if __name__ == "__main__":
    main(sys.argv[1:])
