//! What rings and when, apart from any window, sound or clock.
//!
//! The planner hands over the open reminders of the signed-in workspace. This book keeps them, remembers what has
//! already rung on this device, and holds the answers given on an alert until the planner has passed them to the
//! server. Until then an answer is applied here as well, so a snoozed alert rings again at its new time and an
//! answered one stays quiet even when the server cannot be reached.

use serde::{Deserialize, Serialize};

/// The most reminders one plan may hold. The planner asks the server for a hundred.
const MAX_ITEMS: usize = 200;
/// The most answers kept for the planner. Older ones are dropped first: the reminder they answered stays open on the
/// server and shows as due in the planner.
#[cfg(any(windows, test))]
const MAX_ACTIONS: usize = 200;
const MAX_ID: usize = 128;
const MAX_TITLE: usize = 2048;
const MAX_DESCRIPTION: usize = 4096;
/// The longest snooze an alert offers, a week.
#[cfg(windows)]
pub(crate) const MAX_SNOOZE_MINUTES: u32 = 10_080;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Level {
    Quiet,
    Normal,
    Urgent,
}

impl Level {
    pub(crate) fn of(priority: &str) -> Self {
        match priority {
            "high" | "urgent" => Self::Urgent,
            "normal" => Self::Normal,
            _ => Self::Quiet,
        }
    }

    pub(crate) fn parse(name: &str) -> Option<Self> {
        match name {
            "quiet" => Some(Self::Quiet),
            "normal" => Some(Self::Normal),
            "urgent" => Some(Self::Urgent),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Item {
    pub(crate) id: String,
    pub(crate) reminder: String,
    pub(crate) revision: i64,
    pub(crate) title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) description: Option<String>,
    pub(crate) priority: String,
    pub(crate) at: i64,
    pub(crate) repeats: bool,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Plan {
    pub(crate) scope: String,
    pub(crate) workspace: String,
    pub(crate) items: Vec<Item>,
}

fn id(value: &str) -> bool {
    !value.is_empty() && value.len() <= MAX_ID && !value.chars().any(char::is_control)
}

fn instant(value: i64) -> bool {
    value.unsigned_abs() <= 8_640_000_000_000_000
}

impl Plan {
    /// Reads what the planner sent: a plan, or `{"scope":null}` once the owner is known to be signed out.
    pub(crate) fn parse(payload: &str) -> Result<Option<Self>, &'static str> {
        let value: serde_json::Value = serde_json::from_str(payload).map_err(|_| "unavailable")?;
        if value.get("scope").is_some_and(serde_json::Value::is_null)
            && value.as_object().is_some_and(|fields| fields.len() == 1)
        {
            return Ok(None);
        }
        let plan: Self = serde_json::from_value(value).map_err(|_| "unavailable")?;
        let valid = id(&plan.scope)
            && id(&plan.workspace)
            && plan.items.len() <= MAX_ITEMS
            && plan.items.iter().all(|item| {
                id(&item.id)
                    && id(&item.reminder)
                    && item.revision >= 1
                    && instant(item.at)
                    && !item.title.is_empty()
                    && item.title.len() <= MAX_TITLE
                    && item.description.as_ref().is_none_or(|text| text.len() <= MAX_DESCRIPTION)
                    && ["none", "low", "normal", "high", "urgent"].contains(&item.priority.as_str())
            });
        if valid {
            Ok(Some(plan))
        } else {
            Err("unavailable")
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    Snooze,
    Done,
    Dismiss,
    Open,
}

/// An answer given on an alert. The planner sends it to the server under `key`, so one answer applies once.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Action {
    pub(crate) key: String,
    pub(crate) scope: String,
    pub(crate) reminder: String,
    pub(crate) occurrence: String,
    pub(crate) revision: i64,
    pub(crate) at: i64,
    pub(crate) repeats: bool,
    pub(crate) kind: Kind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) until: Option<i64>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Sound {
    #[default]
    Default,
    Chime,
    Klaxon,
    Siren,
    Mute,
}

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
pub(crate) struct Settings {
    pub(crate) enabled: bool,
    #[serde(default)]
    pub(crate) sound: Sound,
}

impl Default for Settings {
    fn default() -> Self {
        Self { enabled: true, sound: Sound::Default }
    }
}

/// One reminder and one ring time. A reminder rings once for each time it comes due on this device.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub(crate) struct Rung {
    pub(crate) reminder: String,
    pub(crate) at: i64,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
pub(crate) struct Book {
    #[serde(default)]
    pub(crate) plan: Option<Plan>,
    #[serde(default)]
    pub(crate) rung: Vec<Rung>,
    #[serde(default)]
    pub(crate) actions: Vec<Action>,
    #[serde(default)]
    pub(crate) settings: Settings,
}

impl Book {
    /// Takes the planner's current plan. `None` is a known sign-out: nothing of that account may ring any more.
    /// Answers still waiting stay, each under its own scope, for the planner to apply or drop when it next signs in.
    pub(crate) fn sync(&mut self, plan: Option<Plan>) {
        let same_scope = match (&self.plan, &plan) {
            (Some(old), Some(new)) => old.scope == new.scope,
            _ => false,
        };
        self.plan = plan;
        if !same_scope {
            self.rung.clear();
            return;
        }
        // A reminder that was answered or moved no longer needs its ring remembered.
        let live = self.ringing();
        self.rung.retain(|rung| live.iter().any(|item| item.reminder == rung.reminder && item.at == rung.at));
    }

    /// The plan as this device rings it: the server's reminders with the answers it has not yet received applied.
    pub(crate) fn ringing(&self) -> Vec<Item> {
        let Some(plan) = &self.plan else { return Vec::new() };
        let mut items = plan.items.clone();
        for action in self.actions.iter().filter(|action| action.scope == plan.scope) {
            // An answer belongs to the ring it was given on. Once the server has moved the reminder, it no longer applies.
            let Some(index) = items.iter().position(|item| item.reminder == action.reminder && item.at == action.at) else {
                continue;
            };
            match (action.kind, action.until) {
                (Kind::Snooze, Some(until)) => items[index].at = until,
                (Kind::Done | Kind::Dismiss, _) => {
                    items.remove(index);
                }
                _ => {}
            }
        }
        items
    }

    fn has_rung(&self, item: &Item) -> bool {
        self.rung.iter().any(|rung| rung.reminder == item.reminder && rung.at == item.at)
    }

    /// Everything that should ring now and has not: due reminders, earliest first. Each is recorded as rung, so it
    /// rings once however often the app starts.
    pub(crate) fn take_due(&mut self, now: i64) -> Vec<Item> {
        if !self.settings.enabled {
            return Vec::new();
        }
        let mut due: Vec<Item> =
            self.ringing().into_iter().filter(|item| item.at <= now && !self.has_rung(item)).collect();
        due.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.reminder.cmp(&b.reminder)));
        for item in &due {
            self.rung.push(Rung { reminder: item.reminder.clone(), at: item.at });
        }
        due
    }

    /// When the next reminder rings, if any is still to come.
    pub(crate) fn next_at(&self, now: i64) -> Option<i64> {
        if !self.settings.enabled {
            return None;
        }
        self.ringing().into_iter().filter(|item| item.at > now && !self.has_rung(item)).map(|item| item.at).min()
    }

    /// Whether this reminder still rings at this time: false once it was answered or moved, here or elsewhere.
    #[cfg(any(windows, test))]
    pub(crate) fn still_rings(&self, scope: &str, reminder: &str, at: i64) -> bool {
        self.plan.as_ref().is_some_and(|plan| plan.scope == scope)
            && self.ringing().iter().any(|item| item.reminder == reminder && item.at == at)
    }

    /// Records an answer for the planner to send. `key` is a fresh UUID.
    #[cfg(any(windows, test))]
    pub(crate) fn answer(&mut self, scope: &str, item: &Item, kind: Kind, until: Option<i64>, key: String) {
        if self.actions.len() >= MAX_ACTIONS {
            self.actions.remove(0);
        }
        self.actions.push(Action {
            key,
            scope: scope.to_owned(),
            reminder: item.reminder.clone(),
            occurrence: item.id.clone(),
            revision: item.revision,
            at: item.at,
            repeats: item.repeats,
            kind,
            until,
        });
    }

    /// The planner has finished with these answers: sent, or found no longer to apply.
    #[cfg(any(windows, test))]
    pub(crate) fn settle(&mut self, keys: &[String]) {
        self.actions.retain(|action| !keys.contains(&action.key));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(reminder: &str, at: i64) -> Item {
        Item {
            id: format!("o-{reminder}-{at}"),
            reminder: reminder.to_owned(),
            revision: 3,
            title: format!("Title of {reminder}"),
            description: None,
            priority: "normal".to_owned(),
            at,
            repeats: false,
        }
    }

    fn plan(scope: &str, items: Vec<Item>) -> Option<Plan> {
        Some(Plan { scope: scope.to_owned(), workspace: "public".to_owned(), items })
    }

    fn reminders(items: &[Item]) -> Vec<(&str, i64)> {
        items.iter().map(|item| (item.reminder.as_str(), item.at)).collect()
    }

    #[test]
    fn a_due_reminder_rings_once_and_an_overdue_one_does_not_ring_again_after_a_restart() {
        let mut book = Book::default();
        book.sync(plan("u/w", vec![item("late", 100), item("soon", 500), item("later", 900)]));
        assert_eq!(book.next_at(200), Some(500));
        assert_eq!(reminders(&book.take_due(200)), [("late", 100)]);
        assert_eq!(book.take_due(200), []);
        // The app restarts: the book comes back from disk and the planner sends the same plan.
        let mut restarted: Book = serde_json::from_str(&serde_json::to_string(&book).unwrap()).unwrap();
        restarted.sync(plan("u/w", vec![item("late", 100), item("soon", 500), item("later", 900)]));
        assert_eq!(restarted.take_due(300), []);
        // Two that came due while the computer slept ring together, earliest first.
        assert_eq!(reminders(&restarted.take_due(1000)), [("soon", 500), ("later", 900)]);
        assert_eq!(restarted.next_at(1000), None);
    }

    #[test]
    fn a_changed_time_rings_again_and_an_edit_that_keeps_the_time_does_not() {
        let mut book = Book::default();
        book.sync(plan("u/w", vec![item("a", 100)]));
        assert_eq!(book.take_due(100).len(), 1);
        let mut renamed = item("a", 100);
        renamed.id = "o-a-renamed".into();
        renamed.revision = 4;
        renamed.title = "Renamed".into();
        book.sync(plan("u/w", vec![renamed]));
        assert_eq!(book.take_due(150), []);
        // Snoozed on another device: it rings at the new time.
        book.sync(plan("u/w", vec![item("a", 400)]));
        assert_eq!(book.rung, []);
        assert_eq!(book.next_at(150), Some(400));
        assert_eq!(reminders(&book.take_due(400)), [("a", 400)]);
        // A repeating reminder that moved on and later came round to a new time rings then too.
        book.sync(plan("u/w", vec![item("a", 800)]));
        assert_eq!(reminders(&book.take_due(800)), [("a", 800)]);
    }

    #[test]
    fn a_snooze_rings_again_here_before_the_server_hears_of_it() {
        let mut book = Book::default();
        book.sync(plan("u/w", vec![item("a", 100), item("b", 100)]));
        let due = book.take_due(100);
        assert_eq!(due.len(), 2);
        book.answer("u/w", &due[0], Kind::Snooze, Some(400), "key-1".into());
        book.answer("u/w", &due[1], Kind::Done, None, "key-2".into());
        assert_eq!(reminders(&book.ringing()), [("a", 400)]);
        assert_eq!(book.next_at(100), Some(400));
        // The planner repeats the server's unchanged plan while it is offline: the answers still hold.
        book.sync(plan("u/w", vec![item("a", 100), item("b", 100)]));
        assert_eq!(book.take_due(399), []);
        let again = book.take_due(400);
        assert_eq!(reminders(&again), [("a", 400)]);
        // Snoozed a second time while still offline: the second answer follows from the first.
        book.answer("u/w", &again[0], Kind::Snooze, Some(700), "key-3".into());
        assert_eq!(reminders(&book.ringing()), [("a", 700)]);
        assert_eq!(book.actions.iter().map(|action| (action.at, action.until)).collect::<Vec<_>>(),
            [(100, Some(400)), (100, None), (400, Some(700))]);
        // The server takes the first two answers. The third still applies to what the server now has.
        book.sync(plan("u/w", vec![item("a", 400)]));
        book.settle(&["key-1".into(), "key-2".into()]);
        assert_eq!(reminders(&book.ringing()), [("a", 700)]);
        assert_eq!(book.take_due(650), []);
        assert_eq!(reminders(&book.take_due(700)), [("a", 700)]);
    }

    #[test]
    fn an_answer_stops_applying_once_the_reminder_has_moved_on() {
        let mut book = Book::default();
        let mut weekly = item("w", 100);
        weekly.repeats = true;
        book.sync(plan("u/w", vec![weekly.clone()]));
        let due = book.take_due(100);
        book.answer("u/w", &due[0], Kind::Done, None, "key-1".into());
        assert_eq!(book.ringing(), []);
        // The server moved it to next week before the planner settled the answer: next week still rings.
        let mut next = weekly.clone();
        next.at = 7000;
        book.sync(plan("u/w", vec![next]));
        assert_eq!(reminders(&book.ringing()), [("w", 7000)]);
        assert!(book.still_rings("u/w", "w", 7000));
        assert!(!book.still_rings("u/w", "w", 100));
        assert!(!book.still_rings("other", "w", 7000));
    }

    #[test]
    fn signing_out_silences_the_device_and_keeps_answers_for_their_own_account() {
        let mut book = Book::default();
        book.sync(plan("u/w", vec![item("a", 100), item("b", 900)]));
        let due = book.take_due(100);
        book.answer("u/w", &due[0], Kind::Dismiss, None, "key-1".into());
        book.sync(None);
        assert_eq!(book.take_due(1000), []);
        assert_eq!(book.next_at(0), None);
        assert_eq!(book.rung, []);
        assert_eq!(book.actions.len(), 1);
        // Another account signs in: the first account's answer does not hide this account's reminder.
        book.sync(plan("other/w2", vec![item("a", 100)]));
        assert_eq!(reminders(&book.take_due(1000)), [("a", 100)]);
        // The first account again: its waiting answer still applies, so only the other reminder rings.
        book.sync(plan("u/w", vec![item("a", 100), item("b", 900)]));
        assert_eq!(reminders(&book.take_due(1000)), [("b", 900)]);
    }

    #[test]
    fn alerts_turned_off_ring_nothing_and_catch_up_once_when_turned_on() {
        let mut book = Book::default();
        book.settings.enabled = false;
        book.sync(plan("u/w", vec![item("a", 100), item("b", 900)]));
        assert_eq!(book.take_due(500), []);
        assert_eq!(book.next_at(500), None);
        book.settings.enabled = true;
        assert_eq!(reminders(&book.take_due(500)), [("a", 100)]);
        assert_eq!(book.next_at(500), Some(900));
    }

    #[test]
    fn the_planner_plan_is_read_strictly() {
        assert_eq!(Plan::parse(r#"{"scope":null}"#), Ok(None));
        let text = r#"{"scope":"u/w","workspace":"public","items":[{"id":"o","reminder":"r","revision":2,"title":"Call",
            "description":"Bring notes","priority":"urgent","at":1700000000000,"repeats":true}]}"#;
        let plan = Plan::parse(text).unwrap().unwrap();
        assert_eq!(plan.items[0].description.as_deref(), Some("Bring notes"));
        assert_eq!(Level::of(&plan.items[0].priority), Level::Urgent);
        assert_eq!(Level::of("none"), Level::Quiet);
        assert_eq!(Level::of("low"), Level::Quiet);
        assert_eq!(Level::of("normal"), Level::Normal);
        for invalid in [
            "null",
            "[]",
            r#"{"scope":null,"items":[]}"#,
            r#"{"scope":"","workspace":"p","items":[]}"#,
            r#"{"scope":"u/w","workspace":"p","items":[],"extra":1}"#,
            r#"{"scope":"u/w","workspace":"p","items":[{"id":"o","reminder":"r","revision":0,"title":"T","priority":"low","at":1,"repeats":false}]}"#,
            r#"{"scope":"u/w","workspace":"p","items":[{"id":"o","reminder":"r","revision":1,"title":"","priority":"low","at":1,"repeats":false}]}"#,
            r#"{"scope":"u/w","workspace":"p","items":[{"id":"o","reminder":"r","revision":1,"title":"T","priority":"loud","at":1,"repeats":false}]}"#,
            r#"{"scope":"u/w","workspace":"p","items":[{"id":"o","reminder":"r","revision":1,"title":"T","priority":"low","at":9000000000000000,"repeats":false}]}"#,
        ] {
            assert_eq!(Plan::parse(invalid), Err("unavailable"), "{invalid}");
        }
        assert!(Plan::parse(&format!(r#"{{"scope":"u/w","workspace":"p","items":[{}]}}"#,
            vec![r#"{"id":"o","reminder":"r","revision":1,"title":"T","priority":"low","at":1,"repeats":false}"#; 201].join(","))).is_err());
    }

    #[test]
    fn answers_are_bounded_and_settled_by_key() {
        let mut book = Book::default();
        book.sync(plan("u/w", vec![item("a", 100)]));
        for index in 0..=MAX_ACTIONS {
            book.answer("u/w", &item("a", 100), Kind::Open, None, format!("key-{index}"));
        }
        assert_eq!(book.actions.len(), MAX_ACTIONS);
        assert_eq!(book.actions[0].key, "key-1");
        book.settle(&["key-1".into(), "key-200".into(), "absent".into()]);
        assert_eq!(book.actions.len(), MAX_ACTIONS - 2);
        // An Open changes nothing about what rings.
        assert_eq!(reminders(&book.ringing()), [("a", 100)]);
        let stored = serde_json::to_string(&book.actions[0]).unwrap();
        assert_eq!(stored, r#"{"key":"key-2","scope":"u/w","reminder":"a","occurrence":"o-a-100","revision":3,"at":100,"repeats":false,"kind":"open"}"#);
    }
}
