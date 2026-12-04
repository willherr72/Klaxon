//! Reconcile the named sources and keep the review evidence.
//!
//! This is `tools/migration/legacy_reconcile.py` in Rust. Review entries are appended in the
//! same order as there, and every list keeps the order that file gives it.

use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap};

use crate::json::{counts, object, Json, Object};
use crate::source::{
    integer_field, issue, sha256_hex, task_order_key, text_field, Candidate, ObservedOrder, Rank,
    Snapshot, DEFAULT_LANE_ID, KINDS, SCHEMA_VERSION,
};

const FORMAT_VERSION: i64 = 1;

pub(crate) fn envelope<const N: usize>(name: &str, fields: [(&str, Json); N]) -> Json {
    let mut document = object(fields);
    document.insert(
        "format".to_owned(),
        Json::Str(format!("klaxon-legacy-{name}")),
    );
    document.insert("version".to_owned(), Json::Int(FORMAT_VERSION));
    document.insert("sourceSchemaVersion".to_owned(), Json::Int(SCHEMA_VERSION));
    Json::Object(document)
}

fn record_sha256(record: &Object) -> String {
    sha256_hex(&Json::Object(record.clone()).canonical())
}

fn describe_candidates(candidates: &[&Candidate]) -> Vec<Json> {
    let mut versions: BTreeMap<String, Object> = BTreeMap::new();
    for candidate in candidates {
        let (key, variant) = match &candidate.record {
            None => (
                candidate.row_sha256.clone(),
                object([
                    ("rowSha256", Json::str(&candidate.row_sha256)),
                    (
                        "updatedAt",
                        candidate.updated_at.map_or(Json::Null, Json::Int),
                    ),
                ]),
            ),
            Some(record) => {
                let key = record_sha256(record);
                (
                    key.clone(),
                    object([
                        ("sha256", Json::Str(key)),
                        ("record", Json::Object(record.clone())),
                    ]),
                )
            }
        };
        let version = versions.entry(key).or_insert_with(|| {
            let mut variant = variant;
            variant.insert("origins".to_owned(), Json::Array(Vec::new()));
            variant
        });
        if let Some(Json::Array(origins)) = version.get_mut("origins") {
            origins.push(Json::str(&candidate.origin));
        }
    }
    versions.into_values().map(Json::Object).collect()
}

struct Tombstone {
    legacy_id: String,
    deleted_at: Option<i64>,
    /// Source label and the deletion time it recorded, in label order.
    observations: Vec<(String, Option<i64>)>,
    invalid_origins: Vec<String>,
    observed_kinds: Vec<&'static str>,
    outcome: &'static str,
}

impl Tombstone {
    fn json(&self) -> Json {
        let instant = |value: &Option<i64>| value.map_or(Json::Null, Json::Int);
        Json::Object(object([
            ("legacyId", Json::str(&self.legacy_id)),
            ("deletedAt", instant(&self.deleted_at)),
            (
                "observations",
                Json::Object(
                    self.observations
                        .iter()
                        .map(|(origin, at)| (origin.clone(), instant(at)))
                        .collect(),
                ),
            ),
            (
                "invalidOrigins",
                Json::strings(self.invalid_origins.iter().map(String::as_str)),
            ),
            (
                "observedKinds",
                Json::strings(self.observed_kinds.iter().copied()),
            ),
            ("outcome", Json::str(self.outcome)),
        ]))
    }
}

fn identity(kind: &str, legacy_id: &str) -> Object {
    object([
        ("kind", Json::str(kind)),
        ("legacyId", Json::str(legacy_id)),
    ])
}

fn select_candidate<'a>(
    kind: &str,
    legacy_id: &str,
    candidates: &[&'a Candidate],
    tombstone: Option<&Tombstone>,
    blocked: bool,
    issues: &mut Vec<Json>,
) -> (Option<&'a Object>, &'static str) {
    if blocked || kind == "unknownReminder" {
        return (None, "ambiguous_identity");
    }
    let mut candidates = candidates.to_vec();
    if let Some(tombstone) = tombstone {
        if kind == "steps" && tombstone.deleted_at.is_some() {
            // v1 step IDs are never reused. A deletion beats even a newer edit.
            return (None, "deleted");
        }
        if !tombstone.invalid_origins.is_empty() {
            issues.push(issue(
                "invalid_competing_tombstone",
                "quarantine",
                identity(kind, legacy_id),
            ));
            return (None, "unresolved_tombstone");
        }
        // Without an invalid origin, at least one source recorded a deletion time.
        let deleted_at = tombstone
            .deleted_at
            .expect("a tombstone with only valid origins has a time");
        candidates.retain(|candidate| {
            candidate
                .updated_at
                .is_none_or(|updated_at| updated_at > deleted_at)
        });
        if candidates.is_empty() {
            return (None, "deleted");
        }
    }

    let unresolved = |issues: &mut Vec<Json>| {
        issues.push(issue(
            "invalid_competing_version",
            "quarantine",
            identity(kind, legacy_id),
        ));
        (None, "unresolved_version")
    };
    if candidates
        .iter()
        .any(|candidate| candidate.updated_at.is_none())
    {
        return unresolved(issues);
    }
    let latest = candidates
        .iter()
        .filter_map(|candidate| candidate.updated_at)
        .max()
        .expect("at least one candidate");
    let contenders: Vec<&Candidate> = candidates
        .into_iter()
        .filter(|candidate| candidate.updated_at == Some(latest))
        .collect();
    let records: Option<Vec<&Object>> = contenders
        .iter()
        .map(|candidate| candidate.record.as_ref())
        .collect();
    let Some(records) = records else {
        return unresolved(issues);
    };
    let distinct: BTreeSet<Vec<u8>> = records
        .iter()
        .map(|record| Json::Object((*record).clone()).canonical())
        .collect();
    if distinct.len() > 1 {
        let mut details = identity(kind, legacy_id);
        details.insert("updatedAt".to_owned(), Json::Int(latest));
        details.insert(
            "origins".to_owned(),
            Json::strings(contenders.iter().map(|candidate| candidate.origin.as_str())),
        );
        issues.push(issue("equal_timestamp_conflict", "quarantine", details));
        return (None, "unresolved_version");
    }
    (Some(records[0]), "surviving_version")
}

type Records = BTreeMap<&'static str, Vec<Object>>;

fn reconcile_entities(
    snapshots: &[Snapshot],
    issues: &mut Vec<Json>,
) -> (Records, Vec<Tombstone>, Vec<Json>) {
    // Text sorts by code point, so these maps iterate in the order Python's sorted() gives.
    let mut groups: BTreeMap<(&'static str, &str), Vec<&Candidate>> = BTreeMap::new();
    let mut deletion_origins: BTreeMap<&str, Vec<(String, Option<i64>)>> = BTreeMap::new();
    let mut kinds_by_id: BTreeMap<&str, BTreeSet<&'static str>> = BTreeMap::new();
    for snapshot in snapshots {
        for candidate in &snapshot.candidates {
            groups
                .entry((candidate.kind, &candidate.legacy_id))
                .or_default()
                .push(candidate);
            if candidate.kind != "dayNotes" {
                kinds_by_id
                    .entry(&candidate.legacy_id)
                    .or_default()
                    .insert(candidate.kind);
            }
        }
        for (legacy_id, deleted_at) in &snapshot.tombstones {
            deletion_origins
                .entry(legacy_id)
                .or_default()
                .push((snapshot.origin.clone(), *deleted_at));
        }
    }

    let mut blocked: BTreeSet<(&'static str, &str)> = BTreeSet::new();
    let reminder_kinds = ["tasks", "reminders", "unknownReminder"];
    for (legacy_id, kinds) in &kinds_by_id {
        let different: Vec<&'static str> = kinds
            .iter()
            .copied()
            .filter(|kind| reminder_kinds.contains(kind))
            .collect();
        if different.len() > 1 {
            issues.push(issue(
                "silent_kind_conflict",
                "quarantine",
                object([
                    ("legacyId", Json::str(legacy_id)),
                    ("kinds", Json::strings(different.iter().copied())),
                ]),
            ));
            blocked.extend(different.iter().map(|kind| (*kind, *legacy_id)));
        }
    }
    let mut tombstones: Vec<Tombstone> = Vec::new();
    for (legacy_id, origins) in deletion_origins {
        let kinds: Vec<&'static str> = kinds_by_id
            .get(legacy_id)
            .map(|kinds| kinds.iter().copied().collect())
            .unwrap_or_default();
        let mut outcome = "no_observed_entity";
        if kinds.len() > 1 {
            issues.push(issue(
                "ambiguous_tombstone_kind",
                "quarantine",
                object([
                    ("legacyId", Json::str(legacy_id)),
                    ("kinds", Json::strings(kinds.iter().copied())),
                ]),
            ));
            blocked.extend(kinds.iter().map(|kind| (*kind, legacy_id)));
            outcome = "ambiguous_identity";
        }
        tombstones.push(Tombstone {
            legacy_id: legacy_id.to_owned(),
            deleted_at: origins.iter().filter_map(|(_, at)| *at).max(),
            invalid_origins: origins
                .iter()
                .filter(|(_, at)| at.is_none())
                .map(|(origin, _)| origin.clone())
                .collect(),
            observations: origins,
            observed_kinds: kinds,
            outcome,
        });
    }

    let mut records: Records = KINDS.iter().map(|kind| (*kind, Vec::new())).collect();
    let mut divergences = Vec::new();
    for ((kind, legacy_id), candidates) in &groups {
        // Tombstones were built in legacy ID order, one per ID.
        let mut tombstone = (*kind != "dayNotes")
            .then(|| {
                tombstones
                    .binary_search_by(|tombstone| tombstone.legacy_id.as_str().cmp(legacy_id))
                    .ok()
            })
            .flatten()
            .map(|index| &mut tombstones[index]);
        let identity_blocked = blocked.contains(&(*kind, *legacy_id));
        let (winner, outcome) = select_candidate(
            kind,
            legacy_id,
            candidates,
            tombstone.as_deref(),
            identity_blocked,
            issues,
        );
        if let Some(tombstone) = tombstone.as_deref_mut() {
            if !identity_blocked {
                tombstone.outcome = outcome;
            }
        }
        if let Some(winner) = winner {
            // Normalization after resolution can adjust a default flag without
            // altering the original version kept in the review evidence.
            records
                .get_mut(kind)
                .expect("a record kind")
                .push(winner.clone());
        }
        let keep_evidence = tombstone.is_some() || winner.is_none();
        let variants = if candidates.len() > 1 || keep_evidence {
            describe_candidates(candidates)
        } else {
            Vec::new()
        };
        if variants.len() > 1 || keep_evidence {
            divergences.push(Json::Object(object([
                ("kind", Json::str(kind)),
                ("legacyId", Json::str(legacy_id)),
                ("candidates", Json::Array(variants)),
                ("outcome", Json::str(outcome)),
                (
                    "winnerSha256",
                    winner.map_or(Json::Null, |winner| Json::Str(record_sha256(winner))),
                ),
            ])));
        }
    }
    (records, tombstones, divergences)
}

fn live_children(
    children: Vec<Object>,
    kind: &str,
    parent_field: &str,
    parents: &[Object],
    issues: &mut Vec<Json>,
) -> Vec<Object> {
    let parent_ids: BTreeSet<&str> = parents
        .iter()
        .map(|record| text_field(record, "publicId"))
        .collect();
    let mut live = Vec::new();
    for child in children {
        let parent_id = text_field(&child, parent_field);
        if parent_ids.contains(parent_id) {
            live.push(child);
        } else {
            issues.push(issue(
                "unresolved_parent",
                "quarantine",
                object([
                    ("kind", Json::str(kind)),
                    ("legacyId", Json::str(text_field(&child, "legacyId"))),
                    ("parentPublicId", Json::str(parent_id)),
                ]),
            ));
        }
    }
    live
}

/// Preserve each device's observed order when their constraints agree.
///
/// Returns positions in `fallback` and whether a choice had to be made between lanes.
fn merge_lane_sequences(sequences: &[Vec<usize>], count: usize) -> (Vec<usize>, bool) {
    let fallback: Vec<usize> = (0..count).collect();
    let mut waiting = vec![0usize; count];
    let mut followers: Vec<Vec<usize>> = vec![Vec::new(); count];
    for sequence in sequences {
        for pair in sequence.windows(2) {
            waiting[pair[1]] += 1;
            followers[pair[0]].push(pair[1]);
        }
    }
    let mut ready: BinaryHeap<Reverse<usize>> = (0..count)
        .filter(|lane| waiting[*lane] == 0)
        .map(Reverse)
        .collect();
    let mut ordered = Vec::with_capacity(count);
    let mut unresolved = false;
    while ordered.len() < count {
        if ready.len() > 1 {
            unresolved = true;
        }
        // No lane is free while some remain: two devices contradict each other.
        let Some(Reverse(lane)) = ready.pop() else {
            return (fallback, true);
        };
        ordered.push(lane);
        for follower in &followers[lane] {
            waiting[*follower] -= 1;
            if waiting[*follower] == 0 {
                ready.push(Reverse(*follower));
            }
        }
    }
    (ordered, unresolved)
}

fn order_lanes(
    lanes: Vec<Object>,
    orders: &[(String, ObservedOrder)],
    issues: &mut Vec<Json>,
) -> Vec<Object> {
    let positions: Vec<(&str, BTreeMap<&str, usize>)> = orders
        .iter()
        .map(|(origin, order)| {
            (
                origin.as_str(),
                order
                    .lanes
                    .iter()
                    .enumerate()
                    .map(|(index, public_id)| (public_id.as_str(), index))
                    .collect(),
            )
        })
        .collect();
    let rank = |lane: &Object| {
        (
            integer_field(lane, "orderIndex"),
            integer_field(lane, "createdAt"),
        )
    };

    let mut sorted = lanes;
    sorted.sort_by_key(rank);
    let mut ordered = Vec::with_capacity(sorted.len());
    let mut remaining = sorted.into_iter().peekable();
    while let Some(first) = remaining.next() {
        let key = rank(&first);
        let mut tied = vec![first];
        while let Some(next) = remaining.next_if(|lane| rank(lane) == key) {
            tied.push(next);
        }
        if tied.len() == 1 {
            ordered.extend(tied);
            continue;
        }
        let ids: Vec<&str> = tied
            .iter()
            .map(|lane| text_field(lane, "publicId"))
            .collect();
        // Each device's sequence of the tied lanes, as positions in `tied`.
        let sequences: Vec<(&str, Vec<usize>)> = positions
            .iter()
            .map(|(origin, index)| {
                let mut seen: Vec<usize> = (0..tied.len())
                    .filter(|lane| index.contains_key(ids[*lane]))
                    .collect();
                seen.sort_by_key(|lane| index[ids[*lane]]);
                (*origin, seen)
            })
            .collect();
        // The fullest sequence wins, and the first label among equals. Origins are already in label order.
        let (origin, preferred) = sequences
            .iter()
            .min_by_key(|(_, sequence)| Reverse(sequence.len()))
            .expect("at least one source");
        let mut remainder: Vec<usize> = (0..tied.len())
            .filter(|lane| !preferred.contains(lane))
            .collect();
        remainder.sort_by_key(|lane| text_field(&tied[*lane], "legacyId"));
        let fallback: Vec<usize> = preferred.iter().chain(&remainder).copied().collect();
        // Renumber the lanes by their place in the fallback, which is the priority between free lanes.
        let mut priority = vec![0usize; tied.len()];
        for (place, lane) in fallback.iter().enumerate() {
            priority[*lane] = place;
        }
        let by_priority: Vec<Vec<usize>> = sequences
            .iter()
            .map(|(_, sequence)| sequence.iter().map(|lane| priority[*lane]).collect())
            .collect();
        let (chosen, unresolved) = merge_lane_sequences(&by_priority, tied.len());
        issues.push(issue(
            "lane_order_tie",
            "review",
            object([
                ("kind", Json::str("lanes")),
                ("publicIds", Json::strings(ids.iter().copied())),
                ("preferredOrigin", Json::str(origin)),
                ("unresolved", Json::Bool(unresolved)),
            ]),
        ));
        let mut slots: Vec<Option<Object>> = tied.into_iter().map(Some).collect();
        ordered.extend(chosen.into_iter().map(|place| {
            slots[fallback[place]]
                .take()
                .expect("each lane is chosen once")
        }));
    }
    ordered
}

fn resolve_default(lanes: &mut [Object], issues: &mut Vec<Json>) {
    if lanes.is_empty() {
        issues.push(issue(
            "missing_default_lane",
            "quarantine",
            object([("kind", Json::str("lanes"))]),
        ));
        return;
    }
    let is_default = |lane: &Object| lane.get("isDefault") == Some(&Json::Bool(true));
    let defaults: Vec<usize> = (0..lanes.len())
        .filter(|index| is_default(&lanes[*index]))
        .collect();
    if defaults.len() == 1 {
        return;
    }
    let choices: Vec<usize> = if defaults.is_empty() {
        (0..lanes.len()).collect()
    } else {
        defaults.clone()
    };
    let chosen = choices
        .iter()
        .copied()
        .find(|index| text_field(&lanes[*index], "legacyId") == DEFAULT_LANE_ID)
        .unwrap_or(choices[0]);
    issues.push(issue(
        "default_lane_repaired",
        "review",
        object([
            ("kind", Json::str("lanes")),
            (
                "preferredPublicId",
                Json::str(text_field(&lanes[chosen], "publicId")),
            ),
            (
                "previousDefaults",
                Json::strings(
                    defaults
                        .iter()
                        .map(|index| text_field(&lanes[*index], "publicId")),
                ),
            ),
        ]),
    ));
    for (index, lane) in lanes.iter_mut().enumerate() {
        lane.insert("isDefault".to_owned(), Json::Bool(index == chosen));
    }
}

fn ordered_records(
    mut records: Records,
    orders: &[(String, ObservedOrder)],
    issues: &mut Vec<Json>,
) -> Records {
    let mut take = |kind: &str| std::mem::take(records.get_mut(kind).expect("a record kind"));
    let (lanes, tasks, steps) = (take("lanes"), take("tasks"), take("steps"));
    let mut lanes = order_lanes(lanes, orders, issues);
    resolve_default(&mut lanes, issues);
    let mut tasks = live_children(tasks, "tasks", "lanePublicId", &lanes, issues);
    let mut steps = live_children(steps, "steps", "taskPublicId", &tasks, issues);
    {
        let lane_positions: BTreeMap<&str, usize> = lanes
            .iter()
            .enumerate()
            .map(|(index, lane)| (text_field(lane, "publicId"), index))
            .collect();
        tasks.sort_by(|a, b| {
            let lane = |task: &Object| lane_positions[text_field(task, "lanePublicId")];
            lane(a)
                .cmp(&lane(b))
                .then_with(|| task_order_key(a).cmp(&task_order_key(b)))
        });
    }
    {
        let task_positions: BTreeMap<&str, usize> = tasks
            .iter()
            .enumerate()
            .map(|(index, task)| (text_field(task, "publicId"), index))
            .collect();
        steps.sort_by(|a, b| {
            let place = |step: &Object| {
                (
                    task_positions[text_field(step, "taskPublicId")],
                    integer_field(step, "rank"),
                )
            };
            place(a)
                .cmp(&place(b))
                .then_with(|| text_field(a, "legacyId").cmp(text_field(b, "legacyId")))
        });
    }

    let group = |task: &Object| (text_field(task, "lanePublicId").to_owned(), Rank::of(task));
    let mut start = 0;
    while start < tasks.len() {
        let key = group(&tasks[start]);
        let end = (start + 1..tasks.len())
            .find(|index| group(&tasks[*index]) != key)
            .unwrap_or(tasks.len());
        if end - start > 1 {
            issues.push(issue(
                "task_order_tie",
                "review",
                object([
                    ("kind", Json::str("tasks")),
                    ("lanePublicId", Json::Str(key.0)),
                    (
                        "publicIds",
                        Json::strings(
                            tasks[start..end]
                                .iter()
                                .map(|task| text_field(task, "publicId")),
                        ),
                    ),
                    ("unresolved", Json::Bool(false)),
                ]),
            ));
        }
        start = end;
    }
    records.insert("lanes", lanes);
    records.insert("tasks", tasks);
    records.insert("steps", steps);
    records
}

/// A step or task can arrive on a peer before its parent. Check the typed ID
/// across the frozen inputs first. `live_children` checks the winning parent later.
fn check_source_parents(snapshots: &mut [Snapshot]) {
    let mut ids: BTreeMap<&'static str, BTreeSet<String>> =
        [("tasks", BTreeSet::new()), ("lanes", BTreeSet::new())].into();
    for snapshot in snapshots.iter() {
        for candidate in &snapshot.candidates {
            if let Some(known) = ids.get_mut(candidate.kind) {
                known.insert(candidate.legacy_id.clone());
            }
        }
    }
    for snapshot in snapshots {
        let mut recovered: BTreeSet<(&'static str, String)> = BTreeSet::new();
        for child in &mut snapshot.candidates {
            let Some(missing) = &child.missing_parent else {
                continue;
            };
            let parent_kind = if child.kind == "tasks" {
                "lanes"
            } else {
                "tasks"
            };
            if ids[parent_kind].contains(&missing.raw) {
                recovered.insert((missing.code, child.legacy_id.clone()));
            } else {
                child.record = None;
            }
        }
        snapshot.issues.retain(|item| {
            let Json::Object(item) = item else {
                return true;
            };
            match (item.get("code"), item.get("legacyId")) {
                (Some(Json::Str(code)), Some(Json::Str(legacy_id))) => !recovered
                    .iter()
                    .any(|(seen, id)| seen == code && id == legacy_id),
                _ => true,
            }
        });
    }
}

fn tally<'a>(values: impl IntoIterator<Item = &'a str>) -> Json {
    let mut counter: BTreeMap<String, i64> = BTreeMap::new();
    for value in values {
        *counter.entry(value.to_owned()).or_default() += 1;
    }
    counts(&counter)
}

fn code(item: &Json) -> &str {
    match item {
        Json::Object(item) => text_field(item, "code"),
        _ => unreachable!("every review entry is an object"),
    }
}

/// The projection and the report for these sources, in any order.
pub(crate) fn reconcile(mut snapshots: Vec<Snapshot>) -> (Json, Json) {
    snapshots.sort_by(|a, b| a.origin.cmp(&b.origin));
    check_source_parents(&mut snapshots);
    let orders: Vec<(String, ObservedOrder)> = snapshots
        .iter()
        .map(|snapshot| {
            (
                snapshot.origin.clone(),
                ObservedOrder::of(&snapshot.candidates),
            )
        })
        .collect();
    let mut issues: Vec<Json> = snapshots
        .iter()
        .flat_map(|snapshot| snapshot.issues.iter().cloned())
        .collect();
    let (records, tombstones, divergences) = reconcile_entities(&snapshots, &mut issues);
    let records = ordered_records(records, &orders, &mut issues);

    let mut preferences = Object::new();
    let mut reported: BTreeMap<&str, Vec<(&str, &str)>> = BTreeMap::new();
    for snapshot in &snapshots {
        for (key, value) in &snapshot.preferences {
            reported
                .entry(key)
                .or_default()
                .push((&snapshot.origin, value));
        }
    }
    for (key, origins) in reported {
        if origins.iter().all(|(_, value)| *value == origins[0].1) {
            preferences.insert(key.to_owned(), Json::str(origins[0].1));
        } else {
            let observations = origins
                .iter()
                .map(|(origin, value)| ((*origin).to_owned(), Json::str(value)))
                .collect();
            issues.push(issue(
                "preference_conflict",
                "quarantine",
                object([
                    ("field", Json::str(key)),
                    ("observations", Json::Object(observations)),
                ]),
            ));
        }
    }

    let states = |kind: &str| {
        tally(
            records[kind]
                .iter()
                .map(|record| text_field(record, "state")),
        )
    };
    let report = envelope(
        "report",
        [
            (
                "outputCounts",
                Json::Object(
                    records
                        .iter()
                        .map(|(kind, items)| ((*kind).to_owned(), Json::Int(items.len() as i64)))
                        .collect(),
                ),
            ),
            (
                "outputStates",
                Json::Object(object([
                    ("tasks", states("tasks")),
                    ("reminders", states("reminders")),
                ])),
            ),
            ("issueCounts", tally(issues.iter().map(code))),
            (
                "tombstoneOutcomes",
                tally(tombstones.iter().map(|tombstone| tombstone.outcome)),
            ),
            ("issues", Json::Array(issues)),
            ("divergences", Json::Array(divergences)),
        ],
    );
    let projection = envelope(
        "projection",
        [
            (
                "records",
                Json::Object(
                    records
                        .into_iter()
                        .map(|(kind, items)| {
                            (
                                kind.to_owned(),
                                Json::Array(items.into_iter().map(Json::Object).collect()),
                            )
                        })
                        .collect(),
                ),
            ),
            (
                "tombstones",
                Json::Array(tombstones.iter().map(Tombstone::json).collect()),
            ),
            ("preferences", Json::Object(preferences)),
            (
                "observedOrder",
                Json::Object(
                    orders
                        .iter()
                        .map(|(origin, order)| (origin.clone(), order.json()))
                        .collect(),
                ),
            ),
        ],
    );
    (projection, report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lane_sequences_merge_like_the_python_topological_sort() {
        // Draft before Review on one device, Review before File on the other.
        assert_eq!(
            merge_lane_sequences(&[vec![0, 1], vec![1, 2]], 3),
            (vec![0, 1, 2], false)
        );
        // Only one device saw the third lane, so its place among the others is a choice.
        assert_eq!(
            merge_lane_sequences(&[vec![0, 1], vec![2]], 3),
            (vec![0, 1, 2], true)
        );
        // The devices disagree outright.
        assert_eq!(
            merge_lane_sequences(&[vec![0, 1], vec![1, 0]], 2),
            (vec![0, 1], true)
        );
        // A later lane in the fallback must come first because another device says so.
        assert_eq!(
            merge_lane_sequences(&[vec![0, 1, 2], vec![2, 0]], 3),
            (vec![0, 1, 2], true)
        );
        assert_eq!(
            merge_lane_sequences(&[vec![0, 1], vec![2, 0]], 3),
            (vec![2, 0, 1], false)
        );
        // The same pair seen twice is one constraint counted twice.
        assert_eq!(
            merge_lane_sequences(&[vec![1, 0], vec![1, 0]], 2),
            (vec![1, 0], false)
        );
    }
}
