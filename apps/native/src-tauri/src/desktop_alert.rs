//! Presentation and input shared by the two desktop schedulers.
use crate::alert_plan::{Item, Kind, Level, MAX_SNOOZE_MINUTES};
use serde_json::{json, Value};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const UNAVAILABLE: &str = "unavailable";
/// Shows one synthetic alert a few seconds after starting, so a build can be checked on a machine that cannot sign in.
/// It is read from this process's own command line only, names no reminder and records no answer.
const SELF_TEST_FLAG: &str = "--alert-self-test=";
/// A quiet alert leaves by itself. Its page does that after 12 seconds; this is the limit if the page never loads.
pub(crate) const QUIET_LIMIT: Duration = Duration::from_secs(90);
/// The corner cards, in logical pixels, and their distance from the edges of the work area.
pub(crate) const QUIET_SIZE: (f64, f64) = (400.0, 150.0);
pub(crate) const NORMAL_SIZE: (f64, f64) = (480.0, 260.0);
pub(crate) const MARGIN: f64 = 24.0;

/// One alert that has rung and waits for its answer.
pub(crate) struct Showing {
    pub(crate) item: Item,
    pub(crate) level: Level,
    /// The account and workspace it belongs to. `None` for a test alert, whose answers go nowhere.
    pub(crate) scope: Option<String>,
    pub(crate) since: Instant,
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

pub(crate) fn is_alert_label(label: &str) -> bool {
    label
        .strip_prefix("alert-")
        .is_some_and(|number| !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit()))
}

pub(crate) fn sort_queue(queue: &mut [Showing]) {
    // Most urgent first; among equals the one that came due first.
    queue.sort_by(|a, b| b.level.cmp(&a.level).then_with(|| a.item.at.cmp(&b.item.at)));
}

pub(crate) fn shown(queue: &[Showing]) -> Value {
    match queue.first() {
        Some(head) => json!({
            "id": head.item.id, "title": head.item.title, "description": head.item.description, "level": head.level,
            "at": head.item.at, "repeats": head.item.repeats, "waiting": queue.len() - 1,
        }),
        None => Value::Null,
    }
}

pub(crate) fn test_item(level: Level) -> Item {
    let (priority, text) = match level {
        Level::Quiet => (
            "low",
            "A low priority reminder shows this card, which leaves by itself.",
        ),
        Level::Normal => (
            "normal",
            "A normal priority reminder shows this card until it is answered.",
        ),
        Level::Urgent => (
            "high",
            "A high or urgent reminder fills the screen until it is answered.",
        ),
    };
    Item {
        id: format!("test-{}", now_ms()),
        reminder: "test".to_owned(),
        revision: 1,
        title: "Test alert".to_owned(),
        description: Some(text.to_owned()),
        priority: priority.to_owned(),
        at: now_ms(),
        repeats: false,
    }
}

/// `--alert-self-test=<quiet|normal|urgent>,<seconds>` as this process's only argument.
pub(crate) fn self_test(args: impl IntoIterator<Item = std::ffi::OsString>) -> Option<(Level, u64)> {
    let mut args = args.into_iter();
    let first = args.next()?;
    if args.next().is_some() {
        return None;
    }
    let (level, seconds) = first.to_str()?.strip_prefix(SELF_TEST_FLAG)?.split_once(',')?;
    let seconds: u64 = seconds.parse().ok().filter(|seconds| (1..=120).contains(seconds))?;
    Some((Level::parse(level)?, seconds))
}

pub(crate) fn parse_answer(kind: &str, minutes: Option<u32>) -> Result<(Option<Kind>, Option<i64>), &'static str> {
    let answer = match kind {
        "snooze" => Some(Kind::Snooze),
        "done" => Some(Kind::Done),
        "dismiss" => Some(Kind::Dismiss),
        "open" => Some(Kind::Open),
        // Put aside unanswered: a quiet alert that timed out or was closed.
        "leave" => None,
        _ => return Err(UNAVAILABLE),
    };
    let until = match (answer, minutes) {
        (Some(Kind::Snooze), Some(minutes)) if (1..=MAX_SNOOZE_MINUTES).contains(&minutes) => {
            Some(now_ms() + i64::from(minutes) * 60_000)
        }
        (Some(Kind::Snooze), _) => return Err(UNAVAILABLE),
        _ => None,
    };
    Ok((answer, until))
}
