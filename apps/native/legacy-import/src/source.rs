//! Read and validate the portable fields of one Klaxon 1 database image.
//!
//! This is `tools/migration/legacy_source.py` in Rust. The order of every check is the order in
//! that file, because the review entries are written in the order they are found.

use rusqlite::types::ValueRef;
use rusqlite::{ffi, Connection, OpenFlags};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

use crate::container::OpenedBackup;
use crate::json::{self, counts, object, Json, Object, Parsed};
use crate::ErrorKind;

pub(crate) const SCHEMA_VERSION: i64 = 17;
pub(crate) const DEFAULT_LANE_ID: &str = "00000000-0000-4000-8000-000000000001";
/// 524cd2e5-2d3e-45a0-ada3-acd15f5c24b8
const PUBLIC_ID_NAMESPACE: [u8; 16] = [
    0x52, 0x4c, 0xd2, 0xe5, 0x2d, 0x3e, 0x45, 0xa0, 0xad, 0xa3, 0xac, 0xd1, 0x5f, 0x5c, 0x24, 0xb8,
];
pub(crate) const KINDS: [&str; 6] = [
    "lanes",
    "tasks",
    "steps",
    "reminders",
    "captures",
    "dayNotes",
];
const STATES: [&str; 5] = ["pending", "fired", "snoozed", "dismissed", "completed"];
const PRIORITIES: [&str; 3] = ["low", "normal", "high"];
const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;
const MAX_INSTANT: i64 = 8_640_000_000_000_000;
/// The only preference the importer knows, with the values it accepts.
const SETTINGS: [(&str, [&str; 2]); 1] = [("list_sort_order", ["date_asc", "date_desc"])];

pub(crate) fn sha256_hex(data: &[u8]) -> String {
    hex(&Sha256::digest(data))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// UUIDv5 of `<kind>:<legacy id>` in the migration namespace.
pub(crate) fn public_id(kind: &str, legacy_id: &str) -> String {
    let mut hash = Sha1::new();
    hash.update(PUBLIC_ID_NAMESPACE);
    hash.update(kind.as_bytes());
    hash.update(b":");
    hash.update(legacy_id.as_bytes());
    let digest = hash.finalize();
    let mut id = [0u8; 16];
    id.copy_from_slice(&digest[..16]);
    id[6] = id[6] & 0x0f | 0x50;
    id[8] = id[8] & 0x3f | 0x80;
    let text = hex(&id);
    format!(
        "{}-{}-{}-{}-{}",
        &text[..8],
        &text[8..12],
        &text[12..16],
        &text[16..20],
        &text[20..]
    )
}

/// One review entry: `{"code", "severity", ...details}`.
pub(crate) fn issue(code: &str, severity: &str, mut details: Object) -> Json {
    details.insert("code".to_owned(), Json::str(code));
    details.insert("severity".to_owned(), Json::str(severity));
    Json::Object(details)
}

/// A value as SQLite stored it. Text that is not UTF-8 stays bytes, as Python's reader leaves it.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Sql {
    Null,
    Int(i64),
    Real(f64),
    Text(String),
    Bytes(Vec<u8>),
}

impl Sql {
    fn read(value: ValueRef<'_>) -> Sql {
        match value {
            ValueRef::Null => Sql::Null,
            ValueRef::Integer(value) => Sql::Int(value),
            ValueRef::Real(value) => Sql::Real(value),
            ValueRef::Text(bytes) => match std::str::from_utf8(bytes) {
                Ok(text) => Sql::Text(text.to_owned()),
                Err(_) => Sql::Bytes(bytes.to_vec()),
            },
            ValueRef::Blob(bytes) => Sql::Bytes(bytes.to_vec()),
        }
    }

    /// Preserve distinctions in fingerprints without exporting arbitrary BLOBs.
    fn safe(&self) -> Json {
        match self {
            Sql::Null => Json::Null,
            Sql::Int(value) => Json::Int(*value),
            Sql::Real(value) if value.is_finite() => Json::Float(*value),
            // SQLite cannot store NaN, so only the infinities reach this.
            Sql::Real(value) => Json::Object(object([(
                "nonfinite",
                Json::str(if value.is_nan() {
                    "nan"
                } else if *value > 0.0 {
                    "inf"
                } else {
                    "-inf"
                }),
            )])),
            Sql::Text(value) => Json::str(value),
            Sql::Bytes(value) => {
                Json::Object(object([("blobSha256", Json::Str(sha256_hex(value)))]))
            }
        }
    }

    fn is_null(&self) -> bool {
        matches!(self, Sql::Null)
    }

    fn text(&self) -> Option<&str> {
        match self {
            Sql::Text(value) => Some(value),
            _ => None,
        }
    }

    /// Python's `value == number`, where an integer and a float holding the same number are equal.
    fn equals(&self, number: i64) -> bool {
        match self {
            Sql::Int(value) => *value == number,
            Sql::Real(value) => *value == number as f64,
            _ => false,
        }
    }

    fn truthy(&self) -> bool {
        match self {
            Sql::Null => false,
            Sql::Int(value) => *value != 0,
            Sql::Real(value) => *value != 0.0,
            Sql::Text(value) => !value.is_empty(),
            Sql::Bytes(value) => !value.is_empty(),
        }
    }
}

fn valid_id(value: &Sql) -> Option<&str> {
    let text = value.text()?;
    let length = text.chars().count();
    (0 < length && length <= 256 && text.chars().all(|c| c >= ' ')).then_some(text)
}

fn valid_integer(value: &Sql, minimum: i64, maximum: i64) -> Option<i64> {
    match value {
        Sql::Int(value) if minimum <= *value && *value <= maximum => Some(*value),
        _ => None,
    }
}

fn parsed_integer(value: &Parsed, minimum: i64, maximum: i64) -> Option<i64> {
    match value {
        Parsed::Int(Some(value)) if minimum <= *value && *value <= maximum => Some(*value),
        _ => None,
    }
}

/// The value of `key` when the object has exactly the keys in `keys`.
fn exact_keys<'a>(fields: &'a [(json::Text, Parsed)], keys: &[&str]) -> Option<Vec<&'a Parsed>> {
    if fields.len() != keys.len() {
        return None;
    }
    keys.iter()
        .map(|key| {
            fields
                .iter()
                .find(|(name, _)| !name.lone_surrogate && name.value == *key)
                .map(|(_, value)| value)
        })
        .collect()
}

fn recurrence(value: &Sql) -> Option<Json> {
    let Parsed::Object(fields) = json::parse(value.text()?)? else {
        return None;
    };
    let kind = fields
        .iter()
        .find(|(name, _)| !name.lone_surrogate && name.value == "kind")
        .map(|(_, value)| value)?;
    let Parsed::Str(json::Text {
        value: kind,
        lone_surrogate: false,
    }) = kind
    else {
        return None;
    };
    match kind.as_str() {
        "daily" if fields.len() == 1 => Some(Json::Object(object([("kind", Json::str("daily"))]))),
        "weekly" => {
            let Parsed::Array(days) = exact_keys(&fields, &["kind", "weekdays"])?[1] else {
                return None;
            };
            let weekdays: Vec<Json> = days
                .iter()
                .map(|day| parsed_integer(day, 0, 6).map(Json::Int))
                .collect::<Option<_>>()?;
            (!weekdays.is_empty()).then(|| {
                Json::Object(object([
                    ("kind", Json::str("weekly")),
                    ("weekdays", Json::Array(weekdays)),
                ]))
            })
        }
        "monthly" => {
            let day = parsed_integer(exact_keys(&fields, &["kind", "day"])?[1], 1, 31)?;
            Some(Json::Object(object([
                ("kind", Json::str("monthly")),
                ("day", Json::Int(day)),
            ])))
        }
        // The v1 scheduler accepts any positive interval, including older values below 60.
        "interval" => {
            let seconds = parsed_integer(
                exact_keys(&fields, &["kind", "every_seconds"])?[1],
                1,
                MAX_SAFE_INTEGER,
            )?;
            Some(Json::Object(object([
                ("kind", Json::str("interval")),
                ("everySeconds", Json::Int(seconds)),
            ])))
        }
        _ => None,
    }
}

/// A task rank, compared as Python compares an `int` with a `float`: by exact numeric value.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Rank {
    Int(i64),
    Float(f64),
}

impl Rank {
    /// A task without a rank sorts after every ranked task in its lane.
    pub(crate) const MISSING: Rank = Rank::Float(f64::MAX);

    pub(crate) fn of(record: &Object) -> Rank {
        match record.get("rank") {
            Some(Json::Int(value)) => Rank::Int(*value),
            Some(Json::Float(value)) => Rank::Float(*value),
            _ => Rank::MISSING,
        }
    }
}

fn compare_int_float(int: i64, float: f64) -> Ordering {
    // Both bounds are exact powers of two. Outside them the float is beyond every 64-bit integer.
    if float >= 9_223_372_036_854_775_808.0 {
        return Ordering::Less;
    }
    if float < -9_223_372_036_854_775_808.0 {
        return Ordering::Greater;
    }
    let whole = float.trunc();
    int.cmp(&(whole as i64))
        .then_with(|| 0.0f64.partial_cmp(&(float - whole)).expect("finite rank"))
}

impl Ord for Rank {
    fn cmp(&self, other: &Rank) -> Ordering {
        match (*self, *other) {
            (Rank::Int(a), Rank::Int(b)) => a.cmp(&b),
            (Rank::Float(a), Rank::Float(b)) => a.partial_cmp(&b).expect("finite rank"),
            (Rank::Int(a), Rank::Float(b)) => compare_int_float(a, b),
            (Rank::Float(a), Rank::Int(b)) => compare_int_float(b, a).reverse(),
        }
    }
}

impl PartialOrd for Rank {
    fn partial_cmp(&self, other: &Rank) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl PartialEq for Rank {
    fn eq(&self, other: &Rank) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}

impl Eq for Rank {}

pub(crate) fn integer_field(record: &Object, field: &str) -> i64 {
    match record.get(field) {
        Some(Json::Int(value)) => *value,
        _ => unreachable!("a valid record has an integer {field}"),
    }
}

pub(crate) fn text_field<'a>(record: &'a Object, field: &str) -> &'a str {
    match record.get(field) {
        Some(Json::Str(value)) => value,
        _ => unreachable!("a valid record has a text {field}"),
    }
}

/// The order of tasks inside one lane: rank, newest update, due instant, legacy ID.
pub(crate) fn task_order_key(record: &Object) -> (Rank, i64, i64, &str) {
    let due_at = match record.get("dueAt") {
        Some(Json::Int(value)) => *value,
        _ => 0,
    };
    (
        Rank::of(record),
        -integer_field(record, "updatedAt"),
        due_at,
        text_field(record, "legacyId"),
    )
}

#[derive(Clone, Debug)]
pub(crate) struct MissingParent {
    pub(crate) code: &'static str,
    pub(crate) raw: String,
}

#[derive(Clone, Debug)]
pub(crate) struct Candidate {
    pub(crate) origin: String,
    pub(crate) kind: &'static str,
    pub(crate) legacy_id: String,
    pub(crate) updated_at: Option<i64>,
    pub(crate) row_sha256: String,
    pub(crate) record: Option<Object>,
    pub(crate) missing_parent: Option<MissingParent>,
}

#[derive(Clone, Debug)]
pub(crate) struct Snapshot {
    pub(crate) origin: String,
    pub(crate) sha256: String,
    pub(crate) counts: BTreeMap<String, i64>,
    pub(crate) states: BTreeMap<String, BTreeMap<String, i64>>,
    pub(crate) candidates: Vec<Candidate>,
    /// Legacy ID and deletion time in table order. A repeated ID keeps its place and its last time.
    pub(crate) tombstones: Vec<(String, Option<i64>)>,
    pub(crate) preferences: BTreeMap<String, String>,
    pub(crate) issues: Vec<Json>,
}

impl Snapshot {
    pub(crate) fn summary(&self) -> Json {
        Json::Object(object([
            ("sha256", Json::str(&self.sha256)),
            ("counts", counts(&self.counts)),
            (
                "states",
                Json::Object(
                    self.states
                        .iter()
                        .map(|(kind, states)| (kind.clone(), counts(states)))
                        .collect(),
                ),
            ),
        ]))
    }
}

/// The lane, task and step sequences this device showed.
#[derive(Clone, Debug, Default)]
pub(crate) struct ObservedOrder {
    pub(crate) lanes: Vec<String>,
    pub(crate) tasks_by_lane: BTreeMap<String, Vec<String>>,
    pub(crate) steps_by_task: BTreeMap<String, Vec<String>>,
}

impl ObservedOrder {
    pub(crate) fn of(candidates: &[Candidate]) -> ObservedOrder {
        let mut order = ObservedOrder::default();
        let mut tasks: BTreeMap<&str, Vec<&Object>> = BTreeMap::new();
        for candidate in candidates {
            let Some(record) = &candidate.record else {
                continue;
            };
            match candidate.kind {
                "lanes" => order.lanes.push(text_field(record, "publicId").to_owned()),
                "tasks" => tasks
                    .entry(text_field(record, "lanePublicId"))
                    .or_default()
                    .push(record),
                "steps" => order
                    .steps_by_task
                    .entry(text_field(record, "taskPublicId").to_owned())
                    .or_default()
                    .push(text_field(record, "publicId").to_owned()),
                _ => {}
            }
        }
        for (lane, mut records) in tasks {
            records.sort_by(|a, b| task_order_key(a).cmp(&task_order_key(b)));
            let ids = records
                .into_iter()
                .map(|record| text_field(record, "publicId").to_owned())
                .collect();
            order.tasks_by_lane.insert(lane.to_owned(), ids);
        }
        order
    }

    pub(crate) fn json(&self) -> Json {
        let lists = |map: &BTreeMap<String, Vec<String>>| {
            Json::Object(
                map.iter()
                    .map(|(key, ids)| (key.clone(), Json::strings(ids.iter().map(String::as_str))))
                    .collect(),
            )
        };
        Json::Object(object([
            (
                "lanes",
                Json::strings(self.lanes.iter().map(String::as_str)),
            ),
            ("tasksByLane", lists(&self.tasks_by_lane)),
            ("stepsByTask", lists(&self.steps_by_task)),
        ]))
    }
}

type RawRow = Vec<(String, Sql)>;

/// Every name passed here is a column of the fixed query that produced the row.
fn column<'a>(row: &'a RawRow, name: &str) -> &'a Sql {
    &row.iter()
        .find(|(column, _)| column == name)
        .expect("queried column")
        .1
}

struct Row<'a> {
    raw: &'a RawRow,
    kind: &'static str,
    legacy_id: &'a str,
    origin: &'a str,
    issues: &'a mut Vec<Json>,
    valid: bool,
    missing_parent: Option<MissingParent>,
}

impl Row<'_> {
    fn column(&self, name: &str) -> &Sql {
        column(self.raw, name)
    }

    fn details(&self) -> Object {
        object([
            ("kind", Json::str(self.kind)),
            ("legacyId", Json::str(self.legacy_id)),
            ("origin", Json::str(self.origin)),
        ])
    }

    fn parent_id(
        &mut self,
        field: &str,
        parent_kind: &str,
        local_ids: &BTreeSet<&str>,
        code: &'static str,
    ) -> Json {
        let value = self.column(field).clone();
        let Some(parent) = valid_id(&value) else {
            self.reject(code, field, true);
            return Json::Null;
        };
        if !local_ids.contains(parent) {
            // Keep the original diagnostic in place unless another frozen source supplies the parent.
            let mut details = self.details();
            details.insert("field".to_owned(), Json::str(field));
            details.insert("raw".to_owned(), Json::str(parent));
            self.issues.push(issue(code, "quarantine", details));
            self.missing_parent = Some(MissingParent {
                code,
                raw: parent.to_owned(),
            });
        }
        Json::Str(public_id(parent_kind, parent))
    }

    fn reject(&mut self, code: &str, column: &str, include_raw: bool) {
        self.valid = false;
        let mut details = self.details();
        details.insert("field".to_owned(), Json::str(column));
        if include_raw {
            match self.column(column) {
                Sql::Text(value) => {
                    // Python slices and measures text by code point.
                    let mut characters = value.chars();
                    let head: String = characters.by_ref().take(256).collect();
                    details.insert("raw".to_owned(), Json::Str(head));
                    if characters.next().is_some() {
                        details.insert("rawTruncated".to_owned(), Json::Bool(true));
                        details.insert(
                            "rawSha256".to_owned(),
                            Json::Str(sha256_hex(value.as_bytes())),
                        );
                    }
                }
                other => {
                    details.insert("raw".to_owned(), other.safe());
                }
            }
        }
        self.issues.push(issue(code, "quarantine", details));
    }

    fn review<const N: usize>(&mut self, code: &str, extra: [(&str, Json); N]) {
        let mut details = self.details();
        details.extend(object(extra));
        self.issues.push(issue(code, "review", details));
    }

    fn integer_between(&mut self, column: &str, minimum: i64, maximum: i64) -> Option<i64> {
        let value = valid_integer(self.column(column), minimum, maximum);
        if value.is_none() {
            self.reject("invalid_integer", column, false);
        }
        value
    }

    fn integer(&mut self, column: &str) -> Option<i64> {
        self.integer_between(column, -MAX_SAFE_INTEGER, MAX_SAFE_INTEGER)
    }

    fn instant(&mut self, column: &str) -> Option<i64> {
        self.integer_between(column, -MAX_INSTANT, MAX_INSTANT)
    }

    fn flag(&mut self, column: &str) -> bool {
        self.integer_between(column, 0, 1) == Some(1)
    }

    fn text(&mut self, column: &str) -> Json {
        match self.column(column) {
            Sql::Text(value) => Json::str(value),
            _ => {
                self.reject("invalid_text", column, false);
                Json::Null
            }
        }
    }

    fn tags(&mut self) -> Json {
        let parsed = self.column("tags").text().and_then(json::parse);
        if let Some(Parsed::Array(items)) = parsed {
            let tags: Option<Vec<Json>> = items
                .into_iter()
                .map(|item| match item {
                    Parsed::Str(json::Text {
                        value,
                        lone_surrogate: false,
                    }) => Some(Json::Str(value)),
                    _ => None,
                })
                .collect();
            if let Some(tags) = tags {
                return Json::Array(tags);
            }
        }
        self.reject("invalid_tags", "tags", true);
        Json::Null
    }
}

fn instant_json(value: Option<i64>) -> Json {
    value.map_or(Json::Null, Json::Int)
}

fn project_reminder(row: &mut Row<'_>, record: &mut Object, lane_ids: &BTreeSet<&str>) {
    let raw = row.raw;
    let column = |name: &str| column(raw, name);
    let state = column("state").text();
    record.insert("title".to_owned(), row.text("title"));
    record.insert("tags".to_owned(), row.tags());
    if !column("description").is_null() {
        record.insert("description".to_owned(), row.text("description"));
    }
    match valid_integer(column("priority"), 0, 2) {
        Some(priority) => {
            record.insert(
                "priority".to_owned(),
                Json::str(PRIORITIES[priority as usize]),
            );
        }
        None => row.reject("invalid_priority", "priority", true),
    }
    match state {
        Some(state) if STATES.contains(&state) => {
            record.insert("state".to_owned(), Json::str(state));
        }
        _ => row.reject("invalid_state", "state", true),
    }
    let due_at = row.instant("due_at");
    let mut attribution = object([("source", row.text("source"))]);
    if !column("external_id").is_null() {
        attribution.insert("externalId".to_owned(), row.text("external_id"));
    }
    record.insert("attribution".to_owned(), Json::Object(attribution));
    if !column("repeat_rule").is_null() {
        match recurrence(column("repeat_rule")) {
            Some(rule) => {
                record.insert("recurrence".to_owned(), rule);
                record.insert("recurrenceBasis".to_owned(), Json::str("legacy_utc"));
            }
            None => row.reject("invalid_recurrence", "repeat_rule", true),
        }
    }
    let snooze_until = column("snooze_until");
    if let Some(until) = valid_integer(snooze_until, -MAX_INSTANT, MAX_INSTANT) {
        record.insert("snoozeUntil".to_owned(), Json::Int(until));
        if state != Some("snoozed") {
            row.review("snooze_state_mismatch", []);
        }
    } else if !snooze_until.is_null() || state == Some("snoozed") {
        row.reject("invalid_snooze", "snooze_until", true);
    }
    if column("has_sound").truthy() {
        row.review("device_local_sound", []);
    }

    if row.kind == "reminders" {
        record.insert("dueAt".to_owned(), instant_json(due_at));
        return;
    }

    if let Some(due_at) = due_at.filter(|due_at| *due_at != 0) {
        record.insert("dueAt".to_owned(), Json::Int(due_at));
        row.review("task_date_intent_unknown", [("dueAt", Json::Int(due_at))]);
    }
    if !column("repeat_rule").is_null()
        || !snooze_until.is_null()
        || matches!(state, Some("fired" | "snoozed" | "dismissed"))
    {
        row.review("silent_task_schedule_metadata", []);
    }
    let lane = row.parent_id("task_lane_id", "lanes", lane_ids, "missing_lane");
    record.insert("lanePublicId".to_owned(), lane);
    match column("task_sort_key") {
        Sql::Null => row.review("missing_task_rank", []),
        Sql::Int(rank) => {
            record.insert("rank".to_owned(), Json::Int(*rank));
        }
        Sql::Real(rank) if rank.is_finite() => {
            record.insert("rank".to_owned(), Json::Float(*rank));
        }
        _ => row.reject("invalid_rank", "task_sort_key", true),
    }
}

/// `date.fromisoformat(text).isoformat() == text`: a real calendar day written as YYYY-MM-DD.
fn is_local_date(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return false;
    }
    let number = |range: std::ops::Range<usize>| {
        bytes[range].iter().try_fold(0u32, |value, digit| {
            digit
                .is_ascii_digit()
                .then(|| value * 10 + u32::from(digit - b'0'))
        })
    };
    let (Some(year), Some(month), Some(day)) = (number(0..4), number(5..7), number(8..10)) else {
        return false;
    };
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    year >= 1 && (1..=days).contains(&day)
}

const TABLE_QUERIES: [(&str, &str); 6] = [
    ("lanes", "SELECT id,name,order_index,is_default,created_at,updated_at FROM task_lanes ORDER BY order_index,created_at"),
    (
        "reminders",
        "SELECT id,title,description,due_at,priority,sound_path IS NOT NULL AS has_sound,\
         repeat_rule,state,snooze_until,created_at,updated_at,source,external_id,silent,\
         tags,task_lane_id,task_sort_key FROM reminders ORDER BY due_at,id",
    ),
    ("steps", "SELECT id,task_id,title,completed,sort_key,created_at,updated_at FROM task_steps ORDER BY task_id,sort_key,id"),
    ("captures", "SELECT id,body,tags,created_at,updated_at FROM thoughts ORDER BY id"),
    ("dayNotes", "SELECT day AS id,body,created_at,updated_at FROM day_notes ORDER BY day"),
    ("tombstones", "SELECT id,deleted_at FROM tombstones ORDER BY id"),
];

fn table<'a>(tables: &'a [(&'static str, Vec<RawRow>)], kind: &str) -> &'a [RawRow] {
    &tables
        .iter()
        .find(|(name, _)| *name == kind)
        .expect("queried table")
        .1
}

fn rows(db: &Connection, sql: &str) -> rusqlite::Result<Vec<RawRow>> {
    let mut statement = db.prepare(sql)?;
    let names: Vec<String> = statement
        .column_names()
        .into_iter()
        .map(str::to_owned)
        .collect();
    let mut found = Vec::new();
    let mut cursor = statement.query([])?;
    while let Some(row) = cursor.next()? {
        let mut values = Vec::with_capacity(names.len());
        for (index, name) in names.iter().enumerate() {
            values.push((name.clone(), Sql::read(row.get_ref(index)?)));
        }
        found.push(values);
    }
    Ok(found)
}

fn first_value(db: &Connection, sql: &str, parameters: &[&str]) -> rusqlite::Result<Option<Sql>> {
    let mut statement = db.prepare(sql)?;
    let mut cursor = statement.query(rusqlite::params_from_iter(parameters))?;
    Ok(match cursor.next()? {
        Some(row) => Some(Sql::read(row.get_ref(0)?)),
        None => None,
    })
}

/// Whether the recorded migrations are exactly 1 through `last`.
fn has_versions(versions: &[Sql], last: i64) -> bool {
    versions.len() as i64 == last
        && versions
            .iter()
            .zip(1..=last)
            .all(|(version, expected)| version.equals(expected))
}

fn unreadable(_: rusqlite::Error) -> ErrorKind {
    ErrorKind::DamagedDatabase
}

fn extract(db: &Connection, origin: &str, frozen_v16: bool) -> Result<Snapshot, ErrorKind> {
    let versions: Vec<Sql> = rows(db, "SELECT version FROM schema_version ORDER BY version")
        .map_err(unreadable)?
        .into_iter()
        .map(|mut row| row.remove(0).1)
        .collect();
    if frozen_v16 {
        // Migration 17 adds empty task_steps and agent_receipts tables. Compare the
        // older planning data with its post-upgrade projection without running DDL.
        if !has_versions(&versions, 16)
            || first_value(
                db,
                "SELECT 1 FROM sqlite_schema WHERE name COLLATE NOCASE IN ('task_steps','agent_receipts') LIMIT 1",
                &[],
            )
            .map_err(unreadable)?
            .is_some()
        {
            return Err(ErrorKind::UnsupportedSchema);
        }
    } else if !versions
        .last()
        .is_some_and(|version| version.equals(SCHEMA_VERSION))
    {
        return Err(ErrorKind::UnsupportedSchema);
    } else if !has_versions(&versions, SCHEMA_VERSION) {
        return Err(ErrorKind::IncompleteSchemaHistory);
    }
    if first_value(db, "PRAGMA integrity_check(1)", &[]).map_err(unreadable)?
        != Some(Sql::Text("ok".to_owned()))
    {
        return Err(ErrorKind::DamagedDatabase);
    }

    let mut tables: Vec<(&'static str, Vec<RawRow>)> = Vec::new();
    for (kind, sql) in TABLE_QUERIES {
        let found = if frozen_v16 && kind == "steps" {
            Vec::new()
        } else {
            rows(db, sql).map_err(unreadable)?
        };
        tables.push((kind, found));
    }
    let lane_ids: BTreeSet<&str> = table(&tables, "lanes")
        .iter()
        .filter_map(|row| valid_id(column(row, "id")))
        .collect();
    let task_ids: BTreeSet<&str> = table(&tables, "reminders")
        .iter()
        .filter(|row| column(row, "silent").equals(1))
        .filter_map(|row| valid_id(column(row, "id")))
        .collect();

    let mut candidates = Vec::new();
    let mut issues: Vec<Json> = Vec::new();
    let mut tombstones: Vec<(String, Option<i64>)> = Vec::new();
    let mut counts: BTreeMap<String, i64> = KINDS
        .iter()
        .chain(&["tombstones", "unknownReminder"])
        .map(|kind| ((*kind).to_owned(), 0))
        .collect();
    let mut states: BTreeMap<String, BTreeMap<String, i64>> = ["tasks", "reminders"]
        .iter()
        .map(|kind| ((*kind).to_owned(), BTreeMap::new()))
        .collect();
    let mut fingerprint = Sha256::new();

    for (table_kind, table_rows) in &tables {
        for raw in table_rows {
            let row_bytes = Json::Object(
                raw.iter()
                    .map(|(column, value)| (column.clone(), value.safe()))
                    .collect(),
            )
            .canonical();
            fingerprint.update(table_kind.as_bytes());
            fingerprint.update(b"\0");
            fingerprint.update(&row_bytes);
            fingerprint.update(b"\n");
            let mut kind: &'static str = table_kind;
            if kind == "reminders" {
                let silent = column(raw, "silent");
                kind = if silent.equals(0) {
                    "reminders"
                } else if silent.equals(1) {
                    "tasks"
                } else {
                    "unknownReminder"
                };
                if let Some(kind_states) = states.get_mut(kind) {
                    let state = column(raw, "state")
                        .text()
                        .filter(|state| STATES.contains(state))
                        .unwrap_or("invalid");
                    *kind_states.entry(state.to_owned()).or_default() += 1;
                }
            }
            *counts.get_mut(kind).expect("counted kind") += 1;
            let row_sha256 = sha256_hex(&row_bytes);
            let Some(legacy_id) = valid_id(column(raw, "id")) else {
                issues.push(issue(
                    "invalid_id",
                    "quarantine",
                    object([
                        ("kind", Json::str(kind)),
                        ("origin", Json::str(origin)),
                        ("rowSha256", Json::Str(row_sha256)),
                    ]),
                ));
                continue;
            };
            let mut row = Row {
                raw,
                kind,
                legacy_id,
                origin,
                issues: &mut issues,
                valid: true,
                missing_parent: None,
            };
            if kind == "tombstones" {
                let deleted_at = row.instant("deleted_at");
                match tombstones.iter_mut().find(|(id, _)| id == legacy_id) {
                    Some(seen) => seen.1 = deleted_at,
                    None => tombstones.push((legacy_id.to_owned(), deleted_at)),
                }
                continue;
            }

            let updated_at = row.instant("updated_at");
            let mut record = object([
                ("legacyId", Json::str(legacy_id)),
                ("publicId", Json::Str(public_id(kind, legacy_id))),
                ("createdAt", instant_json(row.instant("created_at"))),
                ("updatedAt", instant_json(updated_at)),
            ]);
            match kind {
                "unknownReminder" => row.reject("invalid_silent", "silent", true),
                "reminders" | "tasks" => project_reminder(&mut row, &mut record, &lane_ids),
                "lanes" => {
                    record.insert("name".to_owned(), row.text("name"));
                    record.insert(
                        "orderIndex".to_owned(),
                        instant_json(row.integer("order_index")),
                    );
                    record.insert("isDefault".to_owned(), Json::Bool(row.flag("is_default")));
                }
                "steps" => {
                    record.insert("title".to_owned(), row.text("title"));
                    record.insert("completed".to_owned(), Json::Bool(row.flag("completed")));
                    record.insert("rank".to_owned(), instant_json(row.integer("sort_key")));
                    let parent =
                        row.parent_id("task_id", "tasks", &task_ids, "missing_task_parent");
                    record.insert("taskPublicId".to_owned(), parent);
                }
                "captures" => {
                    record.insert("body".to_owned(), row.text("body"));
                    record.insert("tags".to_owned(), row.tags());
                }
                "dayNotes" => {
                    if !is_local_date(legacy_id) {
                        row.reject("invalid_local_date", "id", false);
                    }
                    record.insert("localDate".to_owned(), Json::str(legacy_id));
                    record.insert("body".to_owned(), row.text("body"));
                }
                _ => unreachable!("every table kind is handled"),
            }
            candidates.push(Candidate {
                origin: origin.to_owned(),
                kind,
                legacy_id: legacy_id.to_owned(),
                updated_at,
                row_sha256,
                record: row.valid.then_some(record),
                missing_parent: row.missing_parent,
            });
        }
    }

    let mut preferences = BTreeMap::new();
    let mut settings_issues = Vec::new();
    for (key, accepted) in SETTINGS {
        let Some(value) = first_value(db, "SELECT value FROM settings WHERE key=?", &[key])
            .map_err(unreadable)?
        else {
            continue;
        };
        match value.text().filter(|value| accepted.contains(value)) {
            Some(value) => {
                preferences.insert(key.to_owned(), value.to_owned());
            }
            None => {
                issues.push(issue(
                    "invalid_setting",
                    "quarantine",
                    object([("origin", Json::str(origin)), ("field", Json::str(key))]),
                ));
                settings_issues.push(issue(
                    "invalid_setting",
                    "quarantine",
                    object([("field", Json::str(key))]),
                ));
            }
        }
    }
    let placeholders = vec!["?"; SETTINGS.len()].join(",");
    let keys: Vec<&str> = SETTINGS.iter().map(|(key, _)| *key).collect();
    let unknown = first_value(
        db,
        &format!("SELECT count(*) FROM settings WHERE key IS NULL OR key NOT IN ({placeholders})"),
        &keys,
    )
    .map_err(unreadable)?;
    if let Some(Sql::Int(count)) = unknown.filter(Sql::truthy) {
        issues.push(issue(
            "unknown_settings",
            "review",
            object([("origin", Json::str(origin)), ("count", Json::Int(count))]),
        ));
        settings_issues.push(issue(
            "unknown_settings",
            "review",
            object([("count", Json::Int(count))]),
        ));
    }
    fingerprint.update(
        Json::Object(object([
            ("schemaVersion", Json::Int(SCHEMA_VERSION)),
            (
                "preferences",
                Json::Object(
                    preferences
                        .iter()
                        .map(|(key, value)| (key.clone(), Json::str(value)))
                        .collect(),
                ),
            ),
            ("settingsIssues", Json::Array(settings_issues)),
        ]))
        .canonical(),
    );
    Ok(Snapshot {
        origin: origin.to_owned(),
        sha256: hex(&fingerprint.finalize()),
        counts,
        states,
        candidates,
        tombstones,
        preferences,
        issues,
    })
}

/// Check that the image is one complete SQLite file and make it openable without a WAL sidecar.
fn standalone_image(data: &mut [u8]) -> Result<(), ErrorKind> {
    if data.len() < 100 || &data[..16] != b"SQLite format 3\0" {
        return Err(ErrorKind::NotSqlite);
    }
    let mut page_size = usize::from(u16::from_be_bytes([data[16], data[17]]));
    if page_size == 1 {
        page_size = 65536;
    }
    let pages = u32::from_be_bytes(data[28..32].try_into().expect("four bytes")) as usize;
    if page_size < 512
        || !page_size.is_power_of_two()
        || pages.checked_mul(page_size) != Some(data.len())
        || data[24..28] != data[92..96]
    {
        return Err(ErrorKind::DamagedDatabase);
    }
    match &data[18..20] {
        [1, 1] => Ok(()),
        // The v1 online backup has already copied the committed pages. SQLite's
        // deserialized main DB cannot open WAL sidecars. Change only this private
        // copy's read/write format bytes to ordinary rollback-journal format.
        [2, 2] => {
            data[18..20].copy_from_slice(&[1, 1]);
            Ok(())
        }
        _ => Err(ErrorKind::DamagedDatabase),
    }
}

/// Read the database inside an opened backup. The declared schema must match the database.
pub(crate) fn read_backup(mut backup: OpenedBackup, origin: &str) -> Result<Snapshot, ErrorKind> {
    let frozen_v16 = backup.schema_version == 16;
    let image = backup.database_mut();
    standalone_image(image)?;
    let db = Connection::open_in_memory_with_flags(
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_MEMORY
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(unreadable)?;
    let size = i64::try_from(image.len()).map_err(|_| ErrorKind::DamagedDatabase)?;
    // SAFETY: SQLite reads the main database of this private connection straight from `image`.
    // The read-only flag without the free and resize flags means SQLite neither writes to, frees
    // nor moves the slice. `image` borrows `backup`, which this function owns, and `db` is a local
    // declared after `backup`, so the connection always closes before the buffer is dropped.
    let rc = unsafe {
        ffi::sqlite3_deserialize(
            db.handle(),
            c"main".as_ptr(),
            image.as_mut_ptr(),
            size,
            size,
            ffi::SQLITE_DESERIALIZE_READONLY as _,
        )
    };
    if rc != ffi::SQLITE_OK {
        return Err(ErrorKind::DamagedDatabase);
    }
    db.execute_batch("PRAGMA temp_store=MEMORY; PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;")
        .map_err(unreadable)?;
    extract(&db, origin, frozen_v16)
}

#[cfg(test)]
mod tests {
    use super::*;

    const PUBLIC_ID_VECTORS: [(&str, &str, &str); 4] = [
        (
            "lanes",
            DEFAULT_LANE_ID,
            "c1aecbf5-3280-53db-9348-4385969333ae",
        ),
        ("tasks", "t", "a55df776-7ea4-59d9-b432-57c82a73de27"),
        (
            "dayNotes",
            "2026-11-23",
            "13fa8785-adc8-580e-9352-73a38f475c9e",
        ),
        (
            "captures",
            "日本語 🚀",
            "8d25f83c-66b1-5954-92fa-6dd06ad8613a",
        ),
    ];

    #[test]
    fn public_ids_are_uuid5_in_the_migration_namespace() {
        // uuid.uuid5(uuid.UUID("524cd2e5-2d3e-45a0-ada3-acd15f5c24b8"), "<kind>:<legacy id>")
        for (kind, legacy_id, expected) in PUBLIC_ID_VECTORS {
            assert_eq!(public_id(kind, legacy_id), expected);
        }
    }

    #[test]
    fn ranks_compare_by_exact_value() {
        let big = 9_007_199_254_740_993i64; // 2^53 + 1 has no f64 of its own.
        assert!(Rank::Int(big) > Rank::Float(9_007_199_254_740_992.0));
        assert!(Rank::Int(big) < Rank::Float(9_007_199_254_740_994.0));
        assert_eq!(Rank::Int(100), Rank::Float(100.0));
        assert!(Rank::Int(100) < Rank::Float(100.0000000001));
        assert!(Rank::Int(-1) > Rank::Float(-1.5));
        assert!(Rank::Float(-1.5) < Rank::Int(-1));
        assert!(Rank::Int(i64::MAX) < Rank::Float(9_223_372_036_854_775_808.0));
        assert!(Rank::Int(i64::MIN) > Rank::Float(-1e300));
        assert_eq!(
            Rank::Int(i64::MIN),
            Rank::Float(-9_223_372_036_854_775_808.0)
        );
        assert!(Rank::Int(i64::MAX) < Rank::MISSING);
        assert_eq!(Rank::Float(f64::MAX), Rank::MISSING);
        assert_eq!(Rank::Float(0.0), Rank::Float(-0.0));
    }

    #[test]
    fn local_dates_are_real_calendar_days() {
        for valid in [
            "2026-11-23",
            "2024-02-29",
            "2000-02-29",
            "0001-01-01",
            "9999-12-31",
        ] {
            assert!(is_local_date(valid), "{valid}");
        }
        for invalid in [
            "2023-02-29",
            "1900-02-29",
            "0000-01-01",
            "2026-13-01",
            "2026-00-10",
            "2026-04-31",
            "2026-1-01",
            "20261123",
            "2026-11-23 ",
            "2026-W48-1",
            "2026-11-00",
            "２０２６-11-23",
            "2026/11/23",
            "+026-11-23",
            "",
        ] {
            assert!(!is_local_date(invalid), "{invalid}");
        }
    }

    #[test]
    fn recurrence_accepts_only_the_four_rule_shapes() {
        let read = |text: &str| {
            recurrence(&Sql::Text(text.to_owned()))
                .map(|rule| String::from_utf8(rule.canonical()).unwrap())
        };
        assert_eq!(
            read(r#"{"kind":"daily"}"#).as_deref(),
            Some(r#"{"kind":"daily"}"#)
        );
        assert_eq!(
            read(r#" {"weekdays":[6,0,-0,6],"kind":"weekly"} "#).as_deref(),
            Some(r#"{"kind":"weekly","weekdays":[6,0,0,6]}"#)
        );
        assert_eq!(
            read(r#"{"kind":"monthly","day":31}"#).as_deref(),
            Some(r#"{"day":31,"kind":"monthly"}"#)
        );
        assert_eq!(
            read(r#"{"kind":"interval","every_seconds":1}"#).as_deref(),
            Some(r#"{"everySeconds":1,"kind":"interval"}"#)
        );
        assert_eq!(
            read(r#"{"kind":"interval","every_seconds":9007199254740991}"#).as_deref(),
            Some(r#"{"everySeconds":9007199254740991,"kind":"interval"}"#)
        );
        for invalid in [
            r#"{"kind":"daily","extra":1}"#,
            r#"{"kind":"weekly","weekdays":[]}"#,
            r#"{"kind":"weekly","weekdays":[7]}"#,
            r#"{"kind":"weekly","weekdays":[1.0]}"#,
            r#"{"kind":"weekly","weekdays":[true]}"#,
            r#"{"kind":"weekly"}"#,
            r#"{"kind":"monthly","day":0}"#,
            r#"{"kind":"monthly","day":32}"#,
            r#"{"kind":"monthly","day":"1"}"#,
            r#"{"kind":"interval","every_seconds":0}"#,
            r#"{"kind":"interval","every_seconds":9007199254740992}"#,
            r#"{"kind":"interval","everySeconds":60}"#,
            r#"{"kind":"lunar"}"#,
            r#"{"kind":"daily","kind":"daily"}"#,
            r#"["daily"]"#,
            r#""daily""#,
            "null",
            "",
            r#"{"kind":"daily"} x"#,
            r#"{"kind":"dail\ud800"}"#,
        ] {
            assert_eq!(read(invalid), None, "{invalid}");
        }
        assert_eq!(
            recurrence(&Sql::Bytes(br#"{"kind":"daily"}"#.to_vec())),
            None
        );
    }
}
