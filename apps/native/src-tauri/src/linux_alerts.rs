//! The native scheduler keeps running while the WebView is hidden. The session store binds the
//! encrypted plan and ring history to this profile and deployment. No notification actions or
//! application-controlled sounds are advertised on Linux.

mod device;
mod notify;

use crate::{
    alert_plan::{Book, Item, Level, Plan},
    linux::{trusted, ORIGIN},
    linux_session::with_alert_book,
};
use device::Device;
use serde_json::{json, Value};
use std::{
    sync::mpsc::{self, RecvTimeoutError},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{async_runtime, AppHandle, Manager, WebviewWindow, Wry};

const UNAVAILABLE: &str = "unavailable";
const STARTUP_GRACE: Duration = Duration::from_secs(20);
const CHECK_CLOCK: Duration = Duration::from_secs(5);

type Reply = Result<Value, &'static str>;

struct Request {
    action: String,
    payload: Option<String>,
    answer: async_runtime::Sender<Reply>,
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
                app.manage(Shared(tx));
                let app = app.clone();
                thread::Builder::new().name("klaxon-alerts".into()).spawn(move || run(app, device, rx))?;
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
    shared.inner().0.send(Request { action, payload, answer }).map_err(|_| UNAVAILABLE)?;
    response.recv().await.ok_or(UNAVAILABLE)?
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as i64)
}

fn belongs_to(plan: &Plan, owner: &str) -> bool {
    plan.scope.split_once('/').is_some_and(|(id, workspace)| id == owner && !workspace.is_empty())
}

/// Take just one so a queued sign-out or disable is handled before the next notification.
/// Keep the remaining items eligible even when a plan contains duplicate occurrences.
fn take_one(book: &mut Book, now: i64) -> Option<Item> {
    let count = book.rung.len();
    let item = book.take_due(now).into_iter().next()?;
    book.rung.truncate(count + 1);
    Some(item)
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
}

impl Schedule {
    fn new() -> Self {
        // Give the planner time to replace a stale plan before showing overdue reminders.
        Self { book: None, pending: Some(Change::Restore), wake: Instant::now() + STARTUP_GRACE }
    }

    fn wait(&self, enabled: bool) -> Duration {
        if self.pending.is_some() || self.wake > Instant::now() {
            return self.wake.saturating_duration_since(Instant::now());
        }
        let next = self.book.as_ref().filter(|_| enabled).and_then(|book| book.next_at(i64::MIN));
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
            Err("signed-out") => self.book = None,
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
        let Some(item) = take_one(book, now_ms()) else { return };
        // Commit before handing the notification to the desktop. If delivery fails, undo just
        // this ring and retry later (e.g. Mako hasn't started yet at login).
        self.pending = Some(Change::Save);
        let recorded = self.flush(app).is_ok();
        if self.book.is_none() {
            return;
        }
        if !recorded || notify::send(Level::of(&item.priority), &item.title, item.description.as_deref()).is_err() {
            if let Some(book) = &mut self.book {
                book.rung.pop();
            }
            self.pending = Some(Change::Save);
            let _ = self.flush(app);
            self.wake = Instant::now() + CHECK_CLOCK;
        }
    }
}

fn state(device: &Device) -> Value {
    json!({ "enabled": device.enabled(), "autostart": device.autostart() })
}

fn handle(app: &AppHandle, device: &Device, schedule: &mut Schedule, action: &str, payload: Option<&str>) -> Reply {
    let data = || payload.ok_or(UNAVAILABLE);
    match action {
        "sync" => {
            let plan = Plan::parse(data()?)?;
            if plan.is_none() {
                schedule.book = None;
            }
            schedule.pending = Some(Change::Sync(plan));
            schedule.flush(app)?;
            Ok(Value::Null)
        }
        "take" => Ok(json!({ "actions": [] })),
        "settle" => {
            serde_json::from_str::<Vec<String>>(data()?).map_err(|_| UNAVAILABLE)?;
            Ok(Value::Null)
        }
        "state" => Ok(state(device)),
        "set" => {
            let fields: std::collections::BTreeMap<String, bool> =
                serde_json::from_str(data()?).map_err(|_| UNAVAILABLE)?;
            if fields.is_empty() || fields.keys().any(|name| !matches!(name.as_str(), "enabled" | "autostart")) {
                return Err(UNAVAILABLE);
            }
            if let Some(enabled) = fields.get("autostart") {
                device.set_autostart(*enabled).map_err(|_| UNAVAILABLE)?;
            }
            if let Some(enabled) = fields.get("enabled") {
                device.set_enabled(*enabled).map_err(|_| UNAVAILABLE)?;
            }
            Ok(state(device))
        }
        "test" if device.enabled() => {
            let name: String = serde_json::from_str(data()?).map_err(|_| UNAVAILABLE)?;
            let level = Level::parse(&name).ok_or(UNAVAILABLE)?;
            notify::send(level, "Test alert", Some("Klaxon Planner reminder notifications"))?;
            Ok(Value::Null)
        }
        _ => Err(UNAVAILABLE),
    }
}

fn run(app: AppHandle, device: Device, rx: mpsc::Receiver<Request>) {
    let mut schedule = Schedule::new();
    loop {
        match rx.recv_timeout(schedule.wait(device.enabled())) {
            Ok(request) => {
                let reply = handle(&app, &device, &mut schedule, &request.action, request.payload.as_deref());
                let _ = request.answer.blocking_send(reply);
            }
            Err(RecvTimeoutError::Timeout) => schedule.tick(&app, device.enabled()),
            Err(RecvTimeoutError::Disconnected) => break,
        }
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
        assert_eq!(take_one(&mut book, 5).unwrap().reminder, "a");
        let mut book: Book = serde_json::from_slice(&serde_json::to_vec(&book).unwrap()).unwrap();
        book.sync(Some(plan()));
        assert_eq!(take_one(&mut book, 5).unwrap().reminder, "b");
        assert!(take_one(&mut book, 5).is_none());
        book.sync(None);
        assert!(book.rung.is_empty());
        assert!(take_one(&mut book, 5).is_none());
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
}
