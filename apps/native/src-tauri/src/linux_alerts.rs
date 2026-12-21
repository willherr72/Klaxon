//! The native scheduler keeps running while the WebView is hidden. The session store binds the
//! encrypted plan, answers and ring history to this profile and deployment. One worker owns all
//! changes to the book and the active window. No GTK callback waits for this worker.

mod device;
mod notify;
mod sound;
mod window;

use crate::{
    alert_plan::{Book, Item, Kind, Level, Plan, Sound},
    desktop_alert::{
        is_alert_label, now_ms, parse_answer, self_test, shown, sort_queue, test_item, Showing, QUIET_LIMIT,
    },
    linux::{trusted, IDENTIFIER, ORIGIN},
    linux_session::with_alert_book,
};
use device::Device;
use serde_json::{json, Value};
use std::{
    sync::mpsc::{self, RecvTimeoutError},
    thread,
    time::{Duration, Instant},
};
use tauri::{async_runtime, AppHandle, Manager, WebviewWindow, Wry};

const UNAVAILABLE: &str = "unavailable";
const STARTUP_GRACE: Duration = Duration::from_secs(20);
const CHECK_CLOCK: Duration = Duration::from_secs(5);

type Reply = Result<Value, &'static str>;

enum Request {
    Planner {
        action: String,
        payload: Option<String>,
        answer: async_runtime::Sender<Reply>,
    },
    Alert {
        label: String,
        action: String,
        id: Option<String>,
        kind: Option<String>,
        minutes: Option<u32>,
        answer: async_runtime::Sender<Reply>,
    },
    Test(Level),
    Closed(String),
}

pub(crate) struct Shared(mpsc::Sender<Request>);

pub(crate) fn install(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    builder.plugin(
        tauri::plugin::Builder::<Wry>::new("linux-alerts")
            .setup(|app, _| {
                let deployment = ORIGIN.trim_start_matches("https://").trim_end_matches(".convex.cloud");
                let device = Device {
                    config: app.path().config_dir()?,
                    app_config: app.path().app_config_dir()?.join(format!("alerts-for-{deployment}")),
                };
                let (tx, rx) = mpsc::channel();
                if let Some((level, seconds)) = self_test(std::env::args_os().skip(1)) {
                    let test = tx.clone();
                    thread::spawn(move || {
                        thread::sleep(Duration::from_secs(seconds));
                        let _ = test.send(Request::Test(level));
                    });
                }
                app.manage(Shared(tx));
                let app = app.clone();
                thread::Builder::new()
                    .name("klaxon-alerts".into())
                    .spawn(move || run(app, device, rx))?;
                Ok(())
            })
            .build(),
    )
}

#[tauri::command]
pub(crate) async fn linux_alerts(
    window: WebviewWindow,
    shared: tauri::State<'_, Shared>,
    action: String,
    payload: Option<String>,
) -> Reply {
    if !trusted(&window) {
        return Err(UNAVAILABLE);
    }
    // One worker serializes sync, disable, and delivery. Neither Secret Service nor the notification daemon
    // blocks the UI or the async runtime.
    let (answer, mut response) = async_runtime::channel(1);
    shared
        .inner()
        .0
        .send(Request::Planner {
            action,
            payload,
            answer,
        })
        .map_err(|_| UNAVAILABLE)?;
    response.recv().await.ok_or(UNAVAILABLE)?
}

/// Only the numbered, packaged alert window may ask about the reminder it is showing.
#[tauri::command]
pub(crate) async fn linux_alert(
    window: WebviewWindow,
    shared: tauri::State<'_, Shared>,
    action: String,
    id: Option<String>,
    kind: Option<String>,
    minutes: Option<u32>,
) -> Reply {
    if window.config().identifier != IDENTIFIER
        || !is_alert_label(window.label())
        || !window
            .url()
            .is_ok_and(|url| crate::packaged_window::is_packaged_document(&url))
    {
        return Err(UNAVAILABLE);
    }
    let (answer, mut response) = async_runtime::channel(1);
    shared
        .0
        .send(Request::Alert {
            label: window.label().to_owned(),
            action,
            id,
            kind,
            minutes,
            answer,
        })
        .map_err(|_| UNAVAILABLE)?;
    response.recv().await.ok_or(UNAVAILABLE)?
}

fn belongs_to(plan: &Plan, owner: &str) -> bool {
    plan.scope
        .split_once('/')
        .is_some_and(|(id, workspace)| id == owner && !workspace.is_empty())
}

/// The plan can contain multiple revisions of the same reminder at the same time.
/// Book sorts by time and reminder, so adjacent duplicates are one delivery.
fn due_items(book: &mut Book, now: i64) -> Vec<Item> {
    let mut due = book.take_due(now);
    due.dedup_by(|a, b| a.reminder == b.reminder && a.at == b.at);
    book.rung.dedup();
    due
}

enum Change {
    Restore,
    Sync(Option<Plan>),
    Save,
}

struct Schedule {
    book: Option<Book>,
    pending: Option<Change>,
    wake: Instant,
    queue: Vec<Showing>,
    window: Option<ActiveWindow>,
    sequence: u64,
}

struct ActiveWindow {
    label: String,
    id: String,
    count: usize,
    ready: bool,
    opened: Instant,
    playback: Option<mpsc::Sender<()>>,
}

impl Schedule {
    fn new() -> Self {
        // Give the planner time to replace a stale plan before showing overdue reminders.
        Self {
            queue: vec![],
            window: None,
            sequence: 0,
            book: None,
            pending: Some(Change::Restore),
            wake: Instant::now() + STARTUP_GRACE,
        }
    }

    fn wait(&self, enabled: bool) -> Duration {
        if self.pending.is_some() || self.wake > Instant::now() {
            let wait = self.wake.saturating_duration_since(Instant::now());
            return if self.window.is_some() {
                wait.min(CHECK_CLOCK)
            } else {
                wait
            };
        }
        let next = self
            .book
            .as_ref()
            .filter(|_| enabled)
            .and_then(|book| book.next_at(i64::MIN));
        match next {
            Some(at) => CHECK_CLOCK.min(Duration::from_millis((at - now_ms()).max(0) as u64)),
            None => CHECK_CLOCK,
        }
    }

    /// All reads and writes, including recording a delivery, require the same signed-in account.
    /// Keep a failed change ahead of any deliveries so lock contention never revives a stale plan.
    fn flush(&mut self, app: &AppHandle) -> Result<(), &'static str> {
        let Some(change) = &self.pending else { return Ok(()) };
        let result = with_alert_book(app, |store| {
            if matches!(change, Change::Sync(None)) {
                return store.clear();
            }
            if self.book.is_none() {
                self.book = Some(match store.read()? {
                    Some(bytes) => serde_json::from_slice(&bytes).map_err(|_| UNAVAILABLE)?,
                    None => Book::default(),
                });
            }
            let book = self.book.as_mut().ok_or(UNAVAILABLE)?;
            if let Change::Sync(plan) = change {
                book.sync(plan.clone());
            }
            if book.plan.as_ref().is_some_and(|plan| !belongs_to(plan, store.owner())) {
                return Err("signed-out");
            }
            if !matches!(change, Change::Restore) {
                store.write(&serde_json::to_vec(book).map_err(|_| UNAVAILABLE)?)?;
            }
            Ok(())
        });
        match result {
            Err("signed-out") => {
                self.book = None;
                self.queue.clear();
            }
            Err(_) => {
                self.wake = Instant::now() + CHECK_CLOCK;
                return Err(UNAVAILABLE);
            }
            Ok(()) => {}
        }
        self.pending = None;
        self.wake = Instant::now();
        Ok(())
    }

    fn tick(&mut self, app: &AppHandle, enabled: bool) {
        if self.pending.is_some() {
            // Re-check queued planner changes after a potentially slow keyring unlock.
            let _ = self.flush(app);
            return;
        }
        if !enabled {
            return;
        }
        let Some(book) = &mut self.book else { return };
        let Some(scope) = book.plan.as_ref().map(|plan| plan.scope.clone()) else {
            return;
        };
        let previous = book.rung.len();
        let due = due_items(book, now_ms());
        if due.is_empty() {
            return;
        }
        self.pending = Some(Change::Save);
        if self.flush(app).is_err() {
            if let Some(book) = &mut self.book {
                book.rung.truncate(previous);
            }
        } else if self.book.is_some() {
            self.queue.extend(due.into_iter().map(|item| Showing {
                level: Level::of(&item.priority),
                item,
                scope: Some(scope.clone()),
                since: Instant::now(),
            }));
            sort_queue(&mut self.queue);
        }
    }

    fn test(&mut self, level: Level) {
        self.queue.retain(|entry| entry.scope.is_some());
        self.queue.push(Showing {
            item: test_item(level),
            level,
            scope: None,
            since: Instant::now(),
        });
        sort_queue(&mut self.queue);
    }

    fn discard_stale(&mut self) {
        self.queue.retain(|entry| {
            entry.scope.as_ref().is_none_or(|scope| {
                self.book
                    .as_ref()
                    .is_some_and(|book| book.still_rings(scope, &entry.item.reminder, entry.item.at))
            })
        });
    }

    fn close(&mut self, app: &AppHandle) {
        if let Some(active) = self.window.take() {
            if let Some(window) = app.get_webview_window(&active.label) {
                let _ = window.destroy();
            }
        }
    }

    fn present(&mut self, app: &AppHandle, device: &Device) {
        if !device.enabled() {
            self.queue.clear();
        }
        self.discard_stale();
        loop {
            let Some(head) = self.queue.first() else {
                self.close(app);
                return;
            };
            if let Some(active) = &mut self.window {
                if active.id == head.item.id {
                    if active.ready {
                        if head.level == Level::Quiet && head.since.elapsed() >= QUIET_LIMIT {
                            self.queue.remove(0);
                            continue;
                        }
                        if active.count != self.queue.len() {
                            active.count = self.queue.len();
                            if let Some(window) = app.get_webview_window(&active.label) {
                                let _ = window.eval("window.dispatchEvent(new Event('klaxon-alert'))");
                            }
                        }
                        return;
                    }
                    if active.opened.elapsed() < Duration::from_secs(15) {
                        return;
                    }
                    self.fallback(app);
                    continue;
                }
            }
            self.close(app);
            self.sequence += 1;
            let label = format!("alert-{}", self.sequence);
            let head = &mut self.queue[0];
            head.since = Instant::now();
            if window::create(app, &label, head.level).is_ok() {
                self.window = Some(ActiveWindow {
                    label,
                    id: head.item.id.clone(),
                    count: self.queue.len(),
                    ready: false,
                    opened: Instant::now(),
                    playback: None,
                });
                return;
            }
            self.fallback(app);
        }
    }

    fn fallback(&mut self, app: &AppHandle) {
        self.close(app);
        let head = self.queue.remove(0);
        if notify::send(head.level, &head.item.title, head.item.description.as_deref()).is_err() && head.scope.is_some()
        {
            if let Some(book) = &mut self.book {
                book.rung
                    .retain(|r| r.reminder != head.item.reminder || r.at != head.item.at);
                self.pending = Some(Change::Save);
                let _ = self.flush(app);
                self.wake = Instant::now() + CHECK_CLOCK;
            }
        }
    }

    fn alert(
        &mut self,
        app: &AppHandle,
        device: &Device,
        label: &str,
        action: &str,
        id: Option<String>,
        kind: Option<String>,
        minutes: Option<u32>,
    ) -> Reply {
        let active = self
            .window
            .as_mut()
            .filter(|active| active.label == label)
            .ok_or(UNAVAILABLE)?;
        let head = self
            .queue
            .first()
            .filter(|head| head.item.id == active.id)
            .ok_or(UNAVAILABLE)?;
        if action == "current" {
            if !active.ready {
                let window = app.get_webview_window(label).ok_or(UNAVAILABLE)?;
                if window::show(window, head.level).is_err() {
                    self.fallback(app);
                    return Err(UNAVAILABLE);
                }
                active.ready = true;
                active.playback = sound::play(device.sound(), head.level);
            }
            return Ok(shown(&self.queue));
        }
        if action != "act" || !active.ready || id.as_ref() != Some(&active.id) {
            return Err(UNAVAILABLE);
        }
        let (kind, until) = parse_answer(&kind.ok_or(UNAVAILABLE)?, minutes)?;
        if let Some(kind) = self.answer(kind, until, |book| save(app, book))? {
            if kind == Kind::Open {
                crate::tray::show_main(app);
            }
            if let Some(main) = app.get_webview_window(crate::tray::MAIN_WINDOW).filter(trusted) {
                let _ = main.eval("window.dispatchEvent(new Event('klaxon-native-alerts'))");
            }
        }
        Ok(Value::Null)
    }

    /// Commit an answer before removing the card. A failed write can be retried safely.
    fn answer(
        &mut self,
        kind: Option<Kind>,
        until: Option<i64>,
        persist: impl FnOnce(&Book) -> Result<(), &'static str>,
    ) -> Result<Option<Kind>, &'static str> {
        let head = self.queue.first().ok_or(UNAVAILABLE)?;
        let mut recorded = None;
        if let (Some(scope), Some(kind)) = (&head.scope, kind) {
            let mut book = self.book.clone().ok_or(UNAVAILABLE)?;
            if !book.still_rings(scope, &head.item.reminder, head.item.at) {
                return Err(UNAVAILABLE);
            }
            book.answer(scope, &head.item, kind, until, uuid::Uuid::new_v4().to_string());
            persist(&book)?;
            self.book = Some(book);
            recorded = Some(kind);
        }
        self.queue.remove(0);
        Ok(recorded)
    }
}

fn save(app: &AppHandle, book: &Book) -> Result<(), &'static str> {
    with_alert_book(app, |store| {
        if !book.plan.as_ref().is_some_and(|plan| belongs_to(plan, store.owner())) {
            return Err(UNAVAILABLE);
        }
        store.write(&serde_json::to_vec(book).map_err(|_| UNAVAILABLE)?)
    })
}

fn state(device: &Device) -> Value {
    json!({ "enabled": device.enabled(), "sound": device.sound(), "autostart": device.autostart() })
}

fn handle(app: &AppHandle, device: &Device, schedule: &mut Schedule, action: &str, payload: Option<&str>) -> Reply {
    let data = || payload.ok_or(UNAVAILABLE);
    match action {
        "sync" => {
            let plan = Plan::parse(data()?)?;
            if plan.is_none() {
                schedule.book = None;
                schedule.queue.clear();
            }
            schedule.pending = Some(Change::Sync(plan));
            schedule.flush(app)?;
            Ok(Value::Null)
        }
        "take" => {
            // Startup can ask for answers before the first subscription has returned.
            if matches!(schedule.pending, Some(Change::Restore)) {
                let wake = schedule.wake;
                schedule.flush(app)?;
                schedule.wake = wake;
            }
            Ok(json!({ "actions": schedule.book.as_ref().map(|book| book.actions.as_slice()).unwrap_or_default() }))
        }
        "settle" => {
            let keys = serde_json::from_str::<Vec<String>>(data()?).map_err(|_| UNAVAILABLE)?;
            if let Some(mut book) = schedule.book.clone() {
                book.settle(&keys);
                save(app, &book)?;
                schedule.book = Some(book);
            }
            Ok(Value::Null)
        }
        "state" => Ok(state(device)),
        "set" => {
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Patch {
                enabled: Option<bool>,
                autostart: Option<bool>,
                sound: Option<Sound>,
            }
            let fields: Patch = serde_json::from_str(data()?).map_err(|_| UNAVAILABLE)?;
            if let Some(enabled) = fields.autostart {
                device.set_autostart(enabled).map_err(|_| UNAVAILABLE)?;
            }
            if let Some(enabled) = fields.enabled {
                device.set_enabled(enabled).map_err(|_| UNAVAILABLE)?;
            }
            if let Some(sound) = fields.sound {
                device.set_sound(sound).map_err(|_| UNAVAILABLE)?;
                if let Some(active) = &mut schedule.window {
                    active.playback = None;
                }
            }
            Ok(state(device))
        }
        "test" if device.enabled() => {
            let name: String = serde_json::from_str(data()?).map_err(|_| UNAVAILABLE)?;
            let level = Level::parse(&name).ok_or(UNAVAILABLE)?;
            schedule.test(level);
            Ok(Value::Null)
        }
        _ => Err(UNAVAILABLE),
    }
}

fn run(app: AppHandle, device: Device, rx: mpsc::Receiver<Request>) {
    let mut schedule = Schedule::new();
    loop {
        match rx.recv_timeout(schedule.wait(device.enabled())) {
            Ok(Request::Planner {
                action,
                payload,
                answer,
            }) => {
                let reply = handle(&app, &device, &mut schedule, &action, payload.as_deref());
                let _ = answer.blocking_send(reply);
            }
            Ok(Request::Alert {
                label,
                action,
                id,
                kind,
                minutes,
                answer,
            }) => {
                let reply = schedule.alert(&app, &device, &label, &action, id, kind, minutes);
                let _ = answer.blocking_send(reply);
            }
            Ok(Request::Closed(label)) => {
                if schedule.window.as_ref().is_some_and(|w| w.label == label) {
                    schedule.window = None;
                    schedule.queue.remove(0);
                }
            }
            Ok(Request::Test(level)) => schedule.test(level),
            Err(RecvTimeoutError::Timeout) => schedule.tick(&app, device.enabled()),
            Err(RecvTimeoutError::Disconnected) => break,
        }
        schedule.present(&app, &device);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan() -> Plan {
        Plan::parse(
            r#"{"scope":"user/workspace","workspace":"public","items":[
            {"id":"o1","reminder":"a","revision":1,"title":"A","priority":"normal","at":1,"repeats":false},
            {"id":"o2","reminder":"a","revision":2,"title":"A","priority":"normal","at":1,"repeats":false},
            {"id":"o3","reminder":"b","revision":1,"title":"B","priority":"urgent","at":2,"repeats":false}
        ]}"#,
        )
        .unwrap()
        .unwrap()
    }

    #[test]
    fn only_the_signed_in_owners_plan_may_be_restored() {
        let plan = plan();
        assert!(belongs_to(&plan, "user"));
        assert!(!belongs_to(&plan, "use"));
        assert!(!belongs_to(&plan, "other"));
    }

    #[test]
    fn one_delivery_at_a_time_even_across_restart_and_sync() {
        let mut book = Book::default();
        book.sync(Some(plan()));
        let due = due_items(&mut book, 1);
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].reminder, "a");
        let mut book: Book = serde_json::from_slice(&serde_json::to_vec(&book).unwrap()).unwrap();
        book.sync(Some(plan()));
        assert_eq!(due_items(&mut book, 5)[0].reminder, "b");
        assert!(due_items(&mut book, 5).is_empty());
        book.sync(None);
        assert!(book.rung.is_empty());
        assert!(due_items(&mut book, 5).is_empty());
    }

    #[test]
    fn startup_grace_and_disabled_preferences_delay_overdue_notifications() {
        let mut schedule = Schedule::new();
        let mut book = Book::default();
        book.sync(Some(plan()));
        schedule.book = Some(book);
        assert!(schedule.wait(true) > Duration::ZERO);
        schedule.pending = None;
        schedule.wake = Instant::now();
        assert_eq!(schedule.wait(false), CHECK_CLOCK);
        assert_eq!(schedule.wait(true), Duration::ZERO);
    }

    fn scheduled() -> Schedule {
        let mut schedule = Schedule::new();
        let mut book = Book::default();
        book.sync(Some(plan()));
        for item in due_items(&mut book, 5) {
            schedule.queue.push(Showing {
                level: Level::of(&item.priority),
                item,
                scope: Some("user/workspace".to_owned()),
                since: Instant::now(),
            });
        }
        sort_queue(&mut schedule.queue);
        schedule.book = Some(book);
        schedule
    }

    #[test]
    fn priority_tests_are_isolated_and_rescheduled_cards_leave_the_queue() {
        let mut schedule = scheduled();
        assert_eq!(shown(&schedule.queue)["level"], "urgent");
        schedule.test(Level::Quiet);
        schedule.test(Level::Normal);
        assert_eq!(shown(&schedule.queue)["waiting"], 2);
        schedule.book.as_mut().unwrap().sync(None);
        schedule.discard_stale();
        assert_eq!(schedule.queue.len(), 1);
        assert_eq!(shown(&schedule.queue)["title"], "Test alert");
        assert_eq!(schedule.answer(Some(Kind::Done), None, |_| unreachable!()), Ok(None));
        assert!(schedule.queue.is_empty());
    }

    #[test]
    fn failed_storage_keeps_the_card_and_a_retried_snooze_survives_restart() {
        let mut schedule = scheduled();
        assert!(schedule.answer(Some(Kind::Done), None, |_| Err(UNAVAILABLE)).is_err());
        assert_eq!(schedule.queue.len(), 2);
        assert!(schedule.book.as_ref().unwrap().actions.is_empty());
        let mut saved = Vec::new();
        schedule
            .answer(Some(Kind::Snooze), Some(60000), |book| {
                saved = serde_json::to_vec(book).unwrap();
                Ok(())
            })
            .unwrap();
        let mut book: Book = serde_json::from_slice(&saved).unwrap();
        assert_eq!(book.actions.len(), 1);
        let action = &book.actions[0];
        assert_eq!(action.occurrence, "o3");
        assert_eq!(action.scope, "user/workspace");
        assert_eq!(action.kind, Kind::Snooze);
        assert_eq!(uuid::Uuid::parse_str(&action.key).unwrap().get_version_num(), 4);
        let key = action.key.clone();
        assert!(due_items(&mut book, 59999).is_empty());
        assert_eq!(due_items(&mut book, 60000)[0].reminder, "b");
        book.settle(&[key]);
        assert!(book.actions.is_empty());
    }

    #[test]
    fn only_known_answers_and_bounded_snoozes_are_valid() {
        for value in [None, Some(0), Some(10081)] {
            assert!(parse_answer("snooze", value).is_err());
        }
        assert!(parse_answer("skip", None).is_err());
        assert_eq!(parse_answer("leave", None), Ok((None, None)));
        assert_eq!(parse_answer("open", None), Ok((Some(Kind::Open), None)));
        assert!(parse_answer("snooze", Some(10080)).is_ok());
    }
}
