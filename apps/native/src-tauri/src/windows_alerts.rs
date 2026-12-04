//! Reminder alerts on Windows.
//!
//! The planner's page tells this module what is coming up (`windows_alerts`, from the main window only). One thread
//! here watches the wall clock, so a reminder rings on time while the page is hidden and its timers are slowed, after
//! the computer wakes from sleep, and when the clock is changed. At a reminder's time it opens the alert window, sized
//! for the reminder's priority, and plays the tone. The alert window answers with its own command (`windows_alert`):
//! it has no session and none of the planner's commands. Answers wait here, protected for the Windows account, until
//! the planner's page has passed them to the server.
//!
//! Titles and descriptions never reach a log or an error message: every failure is the fixed word "unavailable".

use crate::{
    alert_plan::{Book, Item, Kind, Level, Plan, Sound, MAX_SNOOZE_MINUTES},
    alert_tone::{self, Tone},
    packaged_window::APP_ORIGIN,
    windows_store::{Record, Slot},
};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    fs, io,
    os::windows::ffi::OsStrExt,
    path::PathBuf,
    ptr,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Condvar, Mutex, MutexGuard, OnceLock,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{
    plugin::TauriPlugin, AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent, Wry,
};
use windows_sys::Win32::{
    Foundation::ERROR_SUCCESS,
    Media::Audio::{PlaySoundW, SND_ASYNC, SND_MEMORY, SND_NODEFAULT},
    Security::Cryptography::{BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG},
    System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegGetValueW, RegSetValueExW, HKEY, HKEY_CURRENT_USER,
        KEY_QUERY_VALUE, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE, REG_SZ, RRF_RT_REG_SZ,
    },
};

const UNAVAILABLE: &str = "unavailable";
const IDENTIFIER: &str = env!("KLAXON_WINDOWS_OWNER_IDENTIFIER");
const CONTEXT: &[u8] =
    concat!(env!("KLAXON_WINDOWS_OWNER_IDENTIFIER"), "/alerts-v1/", env!("KLAXON_PLANNER_ORIGIN")).as_bytes();
/// The planner's plan with its titles, the answers and the ring record, protected, never grow past this.
const MAX_BOOK_BYTES: u64 = 4 * 1024 * 1024;
/// Started with Windows: the window stays hidden and Klaxon waits in the tray.
const AUTOSTART_FLAG: &str = "--autostart";
/// Shows one synthetic alert a few seconds after starting, so a build can be checked on a machine that cannot sign in.
/// It is read from this process's own command line only, names no reminder and records no answer.
const SELF_TEST_FLAG: &str = "--alert-self-test=";
const RUN_KEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
/// After starting, a reminder that is already overdue waits this long for the planner's current plan before it rings
/// from the saved one, so one answered elsewhere while this computer was off stays quiet.
const STARTUP_GRACE: Duration = Duration::from_secs(20);
/// The clock is read at least this often, which bounds how late an alert can be after sleep or a clock change.
const LONGEST_WAIT: Duration = Duration::from_secs(5);
/// A quiet alert leaves by itself. Its page does that after 12 seconds; this is the limit if the page never loads.
const QUIET_LIMIT: Duration = Duration::from_secs(90);
/// The corner cards, in logical pixels, and their distance from the edges of the work area.
const QUIET_SIZE: (f64, f64) = (400.0, 150.0);
const NORMAL_SIZE: (f64, f64) = (480.0, 260.0);
const MARGIN: f64 = 24.0;

/// One alert that has rung and waits for its answer.
struct Showing {
    item: Item,
    level: Level,
    /// The account and workspace it belongs to. `None` for a test alert, whose answers go nowhere.
    scope: Option<String>,
    since: Instant,
}

#[derive(Default)]
struct Alerts {
    book: Book,
    /// What has rung and is not answered, most urgent first. The head is the one on screen.
    queue: Vec<Showing>,
    /// The alert window now open: its label, its level and the alert it was opened for.
    window: Option<(String, Level, String)>,
    /// Windows this module closed itself. Any other closing of the alert window is the owner's.
    closed: HashSet<String>,
    sequence: u64,
    /// The planner has sent its plan since this process started.
    synced: bool,
    path: Option<PathBuf>,
    /// Counts every change made outside the scheduler thread, which re-reads the state before it waits.
    changes: u64,
}

pub(super) struct Shared {
    state: Mutex<Alerts>,
    wake: Condvar,
    started: Instant,
    /// Raised to stop the tone that is playing or waiting to repeat.
    sound: AtomicU64,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, Alerts> {
        // A panic while holding the lock leaves the book intact; keep ringing.
        self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as i64)
}

fn wide(text: &str) -> Vec<u16> {
    std::ffi::OsStr::new(text).encode_wide().chain(Some(0)).collect()
}

fn uuid() -> Result<String, &'static str> {
    let mut bytes = [0u8; 16];
    // The system generator takes a null algorithm handle and writes only to this buffer.
    if unsafe { BCryptGenRandom(ptr::null_mut(), bytes.as_mut_ptr(), 16, BCRYPT_USE_SYSTEM_PREFERRED_RNG) } != 0 {
        return Err(UNAVAILABLE);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..]))
}

// ---- The saved book ----

fn load(path: &PathBuf) -> Book {
    let Ok(slot) = Slot::lock_with_context(path, CONTEXT) else { return Book::default() };
    slot.read_bounded(MAX_BOOK_BYTES)
        .ok()
        .and_then(|record| serde_json::from_slice(&record.marker).ok())
        .unwrap_or_default()
}

/// Saves the book, or removes its file when there is nothing to keep, so a signed-out profile holds no alert file.
fn save(state: &Alerts) {
    let Some(path) = &state.path else { return };
    let empty = state.book == Book::default();
    if empty && !path.exists() {
        return;
    }
    let Some(directory) = path.parent() else { return };
    let written = (|| -> io::Result<()> {
        fs::create_dir_all(directory)?;
        let slot = Slot::lock_with_context(path, CONTEXT)?;
        if empty {
            return slot.remove();
        }
        let bytes = serde_json::to_vec(&state.book).map_err(io::Error::other)?;
        slot.commit(&Record { id: None, marker: Vec::new() }, &bytes).map(|_| ())
    })();
    // A book that could not be saved still rings from memory; the next change saves it again.
    let _ = written;
}

// ---- Starting with Windows ----

fn run_key() -> Option<HKEY> {
    let mut key: HKEY = ptr::null_mut();
    // The key and its name are NUL-terminated and the handle is written before the call returns.
    let status = unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            wide(RUN_KEY).as_ptr(),
            0,
            ptr::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_QUERY_VALUE | KEY_SET_VALUE,
            ptr::null(),
            &mut key,
            ptr::null_mut(),
        )
    };
    (status == ERROR_SUCCESS).then_some(key)
}

/// The command Windows runs at sign-in: this executable, asked to stay in the tray.
fn autostart_command() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    Some(format!("\"{}\" {AUTOSTART_FLAG}", exe.to_str()?))
}

fn autostart_value() -> Option<String> {
    let mut buffer = [0u16; 1024];
    let mut size = std::mem::size_of_val(&buffer) as u32;
    // The buffer's size is passed in bytes, and only text values are accepted.
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            wide(RUN_KEY).as_ptr(),
            wide(IDENTIFIER).as_ptr(),
            RRF_RT_REG_SZ,
            ptr::null_mut(),
            buffer.as_mut_ptr().cast(),
            &mut size,
        )
    };
    if status != ERROR_SUCCESS {
        return None;
    }
    let length = buffer.iter().position(|unit| *unit == 0).unwrap_or(buffer.len());
    Some(String::from_utf16_lossy(&buffer[..length]))
}

fn set_autostart(enabled: bool) -> Result<(), &'static str> {
    let key = run_key().ok_or(UNAVAILABLE)?;
    let name = wide(IDENTIFIER);
    // The value is written as NUL-terminated UTF-16 with its length in bytes.
    let status = unsafe {
        let status = if enabled {
            match autostart_command() {
                Some(command) => {
                    let data = wide(&command);
                    RegSetValueExW(key, name.as_ptr(), 0, REG_SZ, data.as_ptr().cast(), (data.len() * 2) as u32)
                }
                None => 1,
            }
        } else {
            match RegDeleteValueW(key, name.as_ptr()) {
                // ERROR_FILE_NOT_FOUND: it was already off.
                2 => ERROR_SUCCESS,
                status => status,
            }
        };
        RegCloseKey(key);
        status
    };
    if status == ERROR_SUCCESS {
        Ok(())
    } else {
        Err(UNAVAILABLE)
    }
}

/// An install moved to another folder keeps starting with Windows.
fn repair_autostart() {
    if let (Some(current), Some(command)) = (autostart_value(), autostart_command()) {
        if current != command {
            let _ = set_autostart(true);
        }
    }
}

/// Whether Windows started this process at sign-in. The main window then stays hidden until it is asked for.
pub(super) fn started_hidden() -> bool {
    static HIDDEN: OnceLock<bool> = OnceLock::new();
    *HIDDEN.get_or_init(|| {
        let mut args = std::env::args_os().skip(1);
        args.next().is_some_and(|arg| arg == AUTOSTART_FLAG) && args.next().is_none()
    })
}

// ---- Sound ----

fn tone_bytes(tone: Tone) -> &'static [u8] {
    static CHIME: OnceLock<Vec<u8>> = OnceLock::new();
    static KLAXON: OnceLock<Vec<u8>> = OnceLock::new();
    static SIREN: OnceLock<Vec<u8>> = OnceLock::new();
    match tone {
        Tone::Chime => CHIME.get_or_init(|| tone.wav()),
        Tone::Klaxon => KLAXON.get_or_init(|| tone.wav()),
        Tone::Siren => SIREN.get_or_init(|| tone.wav()),
    }
}

fn stop_sound(shared: &Shared) {
    shared.sound.fetch_add(1, Ordering::SeqCst);
    // A null sound stops whatever this process is playing.
    unsafe { PlaySoundW(ptr::null(), ptr::null_mut(), 0) };
}

/// Plays the alert's tone and repeats it as Klaxon 1 does, until the alert is answered or another takes its place.
fn start_sound(shared: &Arc<Shared>, sound: Sound, level: Level) {
    stop_sound(shared);
    let Some(tone) = Tone::pick(sound, level) else { return };
    let (count, interval) = alert_tone::repeats(level);
    let turn = shared.sound.load(Ordering::SeqCst);
    let shared = Arc::clone(shared);
    thread::spawn(move || {
        let wave = tone_bytes(tone);
        for round in 0..count {
            if shared.sound.load(Ordering::SeqCst) != turn {
                return;
            }
            // The waveform is static, so it outlives the asynchronous playback that reads it.
            unsafe { PlaySoundW(wave.as_ptr().cast(), ptr::null_mut(), SND_MEMORY | SND_ASYNC | SND_NODEFAULT) };
            if round + 1 == count {
                return;
            }
            let until = Instant::now() + Duration::from_millis(interval);
            while Instant::now() < until {
                if shared.sound.load(Ordering::SeqCst) != turn {
                    return;
                }
                thread::sleep(Duration::from_millis(100));
            }
        }
    });
}

// ---- The alert window ----

fn is_alert_label(label: &str) -> bool {
    label.strip_prefix("alert-").is_some_and(|number| !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit()))
}

/// An alert window of this app, loaded from the packaged page. Nothing else may use the alert window's command.
/// Asked before the lock is taken: reading the address waits on the main thread, whose window events take the lock.
fn is_alert_window(window: &WebviewWindow) -> bool {
    window.config().identifier == IDENTIFIER
        && is_alert_label(window.label())
        && window.url().is_ok_and(|url| url.origin().ascii_serialization() == APP_ORIGIN)
}

/// The monitor the owner is most likely looking at: the planner's when its window is up, otherwise the pointer's.
fn target_monitor(app: &AppHandle) -> Option<tauri::Monitor> {
    let main = app.get_webview_window(crate::tray::MAIN_WINDOW);
    let visible = main.filter(|window| window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(true));
    visible
        .and_then(|window| window.current_monitor().ok().flatten())
        .or_else(|| {
            let cursor = app.cursor_position().ok()?;
            app.monitor_from_point(cursor.x, cursor.y).ok().flatten()
        })
        .or_else(|| app.primary_monitor().ok().flatten())
}

fn open_window(app: &AppHandle, shared: &Arc<Shared>, label: &str, level: Level) -> tauri::Result<()> {
    let monitor = target_monitor(app);
    let title = if level == Level::Urgent { "Urgent reminder" } else { "Reminder" };
    let (width, height) = if level == Level::Quiet { QUIET_SIZE } else { NORMAL_SIZE };
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title(title)
        .inner_size(width, height)
        .decorations(false)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .always_on_top(true)
        // A corner card must not take the keyboard from what the owner is typing in. The full screen does, as in Klaxon 1.
        .focused(level == Level::Urgent)
        .skip_taskbar(level != Level::Urgent)
        .visible(false)
        .on_navigation(|url| url.origin().ascii_serialization() == APP_ORIGIN);
    // The alert shares the planner's WebView2 profile, so it follows the planner's theme. Its page has no session:
    // the session lives in this process and is handed to the main window alone.
    let profile = app.config().app.windows.first().and_then(|main| main.data_directory.clone());
    let builder = match (profile, app.path().app_local_data_dir()) {
        (Some(directory), Ok(data)) => builder.data_directory(data.join(directory)),
        _ => builder,
    };
    let window = builder.build()?;
    let handle = Arc::clone(shared);
    let closing = label.to_owned();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            window_closed(&handle, &closing);
        }
    });
    if let Some(monitor) = monitor {
        let scale = monitor.scale_factor();
        if level == Level::Urgent {
            // The window fills whichever monitor it is on.
            window.set_position(*monitor.position())?;
            window.set_size(*monitor.size())?;
        } else {
            let area = monitor.work_area();
            let (width, height, margin) = ((width * scale).round(), (height * scale).round(), (MARGIN * scale).round());
            let left = f64::from(area.position.x) + (f64::from(area.size.width) - width - margin).max(0.0);
            let top = f64::from(area.position.y) + margin;
            // Moved to its monitor first: a change of scale on the way resizes the window, and the size set after stands.
            window.set_position(PhysicalPosition::new(left, top))?;
            window.set_size(PhysicalSize::new(width, height))?;
            // Windows keeps invisible borders at the sides of a frameless window. The card is what sits at the margin.
            let side = f64::from(window.outer_size()?.width.saturating_sub(window.inner_size()?.width)) / 2.0;
            window.set_position(PhysicalPosition::new(left - side, top))?;
        }
    }
    if level == Level::Urgent {
        window.set_fullscreen(true)?;
    }
    // The first showing of a window built unfocused does not activate it.
    window.show()?;
    if level == Level::Urgent {
        window.set_focus()?;
    }
    Ok(())
}

/// The alert window went away. When this module closed it, nothing follows. When the owner did (Alt+F4), the alert on
/// show is put aside unanswered: it stays due in the planner.
fn window_closed(shared: &Arc<Shared>, label: &str) {
    let mut state = shared.lock();
    if state.closed.remove(label) {
        return;
    }
    if state.window.as_ref().is_some_and(|(current, _, _)| current == label) {
        state.window = None;
        if !state.queue.is_empty() {
            state.queue.remove(0);
        }
        state.changes += 1;
        drop(state);
        stop_sound(shared);
        shared.wake.notify_all();
    }
}

fn sort_queue(queue: &mut [Showing]) {
    // Most urgent first; among equals the one that came due first.
    queue.sort_by(|a, b| b.level.cmp(&a.level).then_with(|| a.item.at.cmp(&b.item.at)));
}

/// Brings the screen in line with the queue: opens, replaces or closes the alert window and starts the head's tone.
/// Only the scheduler thread calls this, and never while holding the lock, since window calls wait on the main thread
/// and the main thread's window events take the lock.
fn present(app: &AppHandle, shared: &Arc<Shared>) {
    let (close, open, refresh, sound) = {
        let mut state = shared.lock();
        let head = state.queue.first().map(|showing| (showing.level, showing.item.id.clone()));
        let current = state.window.clone();
        match (head, current) {
            (None, None) => return,
            (None, Some((label, _, _))) => {
                state.window = None;
                state.closed.insert(label.clone());
                (Some(label), None, None, None)
            }
            (Some((level, id)), Some((label, shown, alert))) if shown == level => {
                if alert == id {
                    return;
                }
                state.window = Some((label.clone(), level, id));
                (None, None, Some(label), Some((state.book.settings.sound, level)))
            }
            (Some((level, id)), current) => {
                state.sequence += 1;
                let label = format!("alert-{}", state.sequence);
                let close = current.map(|(old, _, _)| {
                    state.closed.insert(old.clone());
                    old
                });
                state.window = Some((label.clone(), level, id));
                (close, Some((label, level)), None, Some((state.book.settings.sound, level)))
            }
        }
    };
    if sound.is_none() {
        stop_sound(shared);
    }
    if let Some(window) = close.and_then(|label| app.get_webview_window(&label)) {
        let _ = window.destroy();
    }
    if let Some(window) = refresh.and_then(|label| app.get_webview_window(&label)) {
        let _ = window.eval("window.dispatchEvent(new Event('klaxon-alert'))");
    }
    if let Some((label, level)) = open {
        if open_window(app, shared, &label, level).is_err() {
            // Without a window the alert cannot be answered here; it stays due in the planner.
            let mut state = shared.lock();
            if state.window.as_ref().is_some_and(|(current, _, _)| *current == label) {
                state.window = None;
                if !state.queue.is_empty() {
                    state.queue.remove(0);
                }
            }
            drop(state);
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.destroy();
            }
            shared.wake.notify_all();
            return;
        }
    }
    if let Some((sound, level)) = sound {
        start_sound(shared, sound, level);
    }
}

/// Tells the planner's page that answers wait for it or the device's state changed.
fn notify_planner(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(crate::tray::MAIN_WINDOW) {
        if crate::windows_quick_capture::is_activation_window(&window) {
            let _ = window.eval("window.dispatchEvent(new Event('klaxon-native-alerts'))");
        }
    }
}

fn run(app: AppHandle, shared: Arc<Shared>) {
    loop {
        let seen = {
            let mut state = shared.lock();
            let now = now_ms();
            // Until the planner has sent its plan, what was saved may be out of date: wait a little for it.
            let trusted = state.synced || shared.started.elapsed() >= STARTUP_GRACE;
            if trusted {
                let scope = state.book.plan.as_ref().map(|plan| plan.scope.clone());
                let due = state.book.take_due(now);
                if !due.is_empty() {
                    for item in due {
                        let level = Level::of(&item.priority);
                        state.queue.push(Showing { item, level, scope: scope.clone(), since: Instant::now() });
                    }
                    sort_queue(&mut state.queue);
                    save(&state);
                }
            }
            // A quiet alert whose page never answered must not sit on screen for good.
            if state.queue.first().is_some_and(|head| head.level == Level::Quiet && head.since.elapsed() >= QUIET_LIMIT) {
                state.queue.remove(0);
            }
            state.changes
        };
        present(&app, &shared);
        let state = shared.lock();
        // Something changed while the window was being dealt with: look again before waiting.
        if state.changes != seen {
            continue;
        }
        let now = now_ms();
        let mut wait = LONGEST_WAIT;
        if let Some(next) = state.book.next_at(now) {
            wait = wait.min(Duration::from_millis((next - now).clamp(1, 60_000) as u64));
        }
        if !state.synced {
            wait = wait.min(STARTUP_GRACE.saturating_sub(shared.started.elapsed()).max(Duration::from_millis(50)));
        }
        let _ = shared.wake.wait_timeout(state, wait);
    }
}

fn shown(state: &Alerts) -> Value {
    match state.queue.first() {
        Some(head) => json!({
            "id": head.item.id, "title": head.item.title, "description": head.item.description, "level": head.level,
            "at": head.item.at, "repeats": head.item.repeats, "waiting": state.queue.len() - 1,
        }),
        None => Value::Null,
    }
}

fn test_item(level: Level) -> Item {
    let (priority, text) = match level {
        Level::Quiet => ("low", "A low priority reminder shows this card, which leaves by itself."),
        Level::Normal => ("normal", "A normal priority reminder shows this card until it is answered."),
        Level::Urgent => ("high", "A high or urgent reminder fills the screen until it is answered."),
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

fn ring_test(shared: &Shared, level: Level) {
    let mut state = shared.lock();
    // One test at a time: a second press replaces the first.
    state.queue.retain(|showing| showing.scope.is_some());
    state.queue.push(Showing { item: test_item(level), level, scope: None, since: Instant::now() });
    sort_queue(&mut state.queue);
    state.changes += 1;
    drop(state);
    shared.wake.notify_all();
}

fn device_state(state: &Alerts) -> Value {
    json!({ "enabled": state.book.settings.enabled, "sound": state.book.settings.sound, "autostart": autostart_value().is_some() })
}

/// The planner's side: the main window hands over the plan, takes answers, and reads or changes this device's settings.
#[tauri::command]
pub(super) async fn windows_alerts(
    window: WebviewWindow,
    shared: tauri::State<'_, Arc<Shared>>,
    action: String,
    payload: Option<String>,
) -> Result<Value, &'static str> {
    if !crate::windows_quick_capture::is_activation_window(&window) {
        return Err(UNAVAILABLE);
    }
    let payload = payload.as_deref();
    let mut state = shared.lock();
    let reply = match action.as_str() {
        "sync" => {
            let plan = Plan::parse(payload.ok_or(UNAVAILABLE)?)?;
            state.book.sync(plan);
            state.synced = true;
            // An alert on show for a reminder that was answered or moved elsewhere goes away.
            let Alerts { queue, book, .. } = &mut *state;
            queue.retain(|showing| match &showing.scope {
                Some(scope) => book.still_rings(scope, &showing.item.reminder, showing.item.at),
                None => true,
            });
            save(&state);
            Value::Null
        }
        "take" => json!({ "actions": state.book.actions }),
        "settle" => {
            let keys: Vec<String> = serde_json::from_str(payload.ok_or(UNAVAILABLE)?).map_err(|_| UNAVAILABLE)?;
            state.book.settle(&keys);
            save(&state);
            Value::Null
        }
        "state" => device_state(&state),
        "set" => {
            let change: Value = serde_json::from_str(payload.ok_or(UNAVAILABLE)?).map_err(|_| UNAVAILABLE)?;
            let fields = change.as_object().ok_or(UNAVAILABLE)?;
            for (name, value) in fields {
                match name.as_str() {
                    "enabled" => state.book.settings.enabled = value.as_bool().ok_or(UNAVAILABLE)?,
                    "sound" => state.book.settings.sound = serde_json::from_value(value.clone()).map_err(|_| UNAVAILABLE)?,
                    "autostart" => set_autostart(value.as_bool().ok_or(UNAVAILABLE)?)?,
                    _ => return Err(UNAVAILABLE),
                }
            }
            if !state.book.settings.enabled {
                state.queue.clear();
            }
            save(&state);
            device_state(&state)
        }
        "test" => {
            let name: String = serde_json::from_str(payload.ok_or(UNAVAILABLE)?).map_err(|_| UNAVAILABLE)?;
            let level = Level::parse(&name).ok_or(UNAVAILABLE)?;
            if !state.book.settings.enabled {
                return Err(UNAVAILABLE);
            }
            drop(state);
            ring_test(shared.inner(), level);
            return Ok(Value::Null);
        }
        _ => return Err(UNAVAILABLE),
    };
    state.changes += 1;
    drop(state);
    shared.wake.notify_all();
    Ok(reply)
}

/// The alert window's side: what to show, and the owner's answer. An answer to a reminder is kept for the planner;
/// an answer to a test alert only closes it.
#[tauri::command]
pub(super) async fn windows_alert(
    window: WebviewWindow,
    app: AppHandle,
    shared: tauri::State<'_, Arc<Shared>>,
    action: String,
    id: Option<String>,
    kind: Option<String>,
    minutes: Option<u32>,
) -> Result<Value, &'static str> {
    if !is_alert_window(&window) {
        return Err(UNAVAILABLE);
    }
    let mut state = shared.lock();
    // Only the alert window now on show: one that is being replaced has nothing left to answer.
    if !state.window.as_ref().is_some_and(|(label, _, _)| label == window.label()) {
        return Err(UNAVAILABLE);
    }
    match action.as_str() {
        "current" => Ok(shown(&state)),
        "act" => {
            let kind = kind.ok_or(UNAVAILABLE)?;
            let answer = match kind.as_str() {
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
            // Only the alert on show can be answered. An answer to one that has just been replaced changes nothing.
            if state.queue.first().is_some_and(|head| Some(&head.item.id) == id.as_ref()) {
                let key = uuid()?;
                let head = state.queue.remove(0);
                if let (Some(scope), Some(answer)) = (&head.scope, answer) {
                    state.book.answer(scope, &head.item, answer, until, key);
                    save(&state);
                }
                state.changes += 1;
                let reply = shown(&state);
                drop(state);
                stop_sound(shared.inner());
                if answer == Some(Kind::Open) {
                    crate::tray::show_main(&app);
                }
                notify_planner(&app);
                shared.wake.notify_all();
                return Ok(reply);
            }
            Ok(shown(&state))
        }
        _ => Err(UNAVAILABLE),
    }
}

/// `--alert-self-test=<quiet|normal|urgent>,<seconds>` as this process's only argument.
fn self_test(args: impl IntoIterator<Item = std::ffi::OsString>) -> Option<(Level, u64)> {
    let mut args = args.into_iter();
    let first = args.next()?;
    if args.next().is_some() {
        return None;
    }
    let (level, seconds) = first.to_str()?.strip_prefix(SELF_TEST_FLAG)?.split_once(',')?;
    let seconds: u64 = seconds.parse().ok().filter(|seconds| (1..=120).contains(seconds))?;
    Some((Level::parse(level)?, seconds))
}

pub(super) fn plugin() -> TauriPlugin<Wry> {
    let shared = Arc::new(Shared {
        state: Mutex::new(Alerts::default()),
        wake: Condvar::new(),
        started: Instant::now(),
        sound: AtomicU64::new(0),
    });
    let quitting = Arc::clone(&shared);
    tauri::plugin::Builder::new("windows-alerts")
        .setup(move |app, _| {
            if let Ok(data) = app.path().app_local_data_dir() {
                let path = data.join(env!("KLAXON_WINDOWS_OWNER_SESSION_DIR")).join("alerts.bin");
                let mut state = shared.lock();
                state.book = load(&path);
                state.path = Some(path);
            }
            repair_autostart();
            if let Some((level, seconds)) = self_test(std::env::args_os().skip(1)) {
                let tester = Arc::clone(&shared);
                thread::spawn(move || {
                    thread::sleep(Duration::from_secs(seconds));
                    ring_test(&tester, level);
                });
            }
            app.manage(Arc::clone(&shared));
            let handle = app.clone();
            thread::Builder::new().name("klaxon-alerts".into()).spawn(move || run(handle, shared))?;
            Ok(())
        })
        .on_event(move |_, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                stop_sound(&quitting);
            }
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_numbered_alert_windows_are_alert_windows() {
        assert!(is_alert_label("alert-1"));
        assert!(is_alert_label("alert-42"));
        for label in ["main", "alert", "alert-", "alert-x", "alert-1a", "other-1"] {
            assert!(!is_alert_label(label), "{label}");
        }
    }

    #[test]
    fn the_self_test_is_one_exact_argument() {
        let args = |list: &[&str]| list.iter().map(std::ffi::OsString::from).collect::<Vec<_>>();
        assert_eq!(self_test(args(&["--alert-self-test=urgent,8"])), Some((Level::Urgent, 8)));
        assert_eq!(self_test(args(&["--alert-self-test=quiet,1"])), Some((Level::Quiet, 1)));
        for invalid in [&[][..], &["--alert-self-test=loud,8"], &["--alert-self-test=normal"], &["--alert-self-test=normal,0"],
            &["--alert-self-test=normal,121"], &["--alert-self-test=normal,8", "--autostart"], &["--autostart"]] {
            assert_eq!(self_test(args(invalid)), None, "{invalid:?}");
        }
    }

    #[test]
    fn answer_keys_are_distinct_version_four_uuids() {
        let first = uuid().unwrap();
        let second = uuid().unwrap();
        assert_ne!(first, second);
        for key in [first, second] {
            assert_eq!(key.len(), 36);
            let bytes = key.as_bytes();
            assert_eq!((bytes[8], bytes[13], bytes[18], bytes[23]), (b'-', b'-', b'-', b'-'));
            assert_eq!(bytes[14], b'4');
            assert!(b"89ab".contains(&bytes[19]));
            assert!(key.bytes().all(|byte| byte == b'-' || byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)));
        }
    }

    #[test]
    fn the_most_urgent_alert_is_shown_first_and_equals_keep_their_order() {
        let showing = |reminder: &str, priority: &str, at: i64| {
            let mut item = test_item(Level::Normal);
            item.reminder = reminder.to_owned();
            item.priority = priority.to_owned();
            item.at = at;
            Showing { level: Level::of(priority), item, scope: Some("u/w".into()), since: Instant::now() }
        };
        let mut queue = vec![showing("low", "low", 1), showing("late-normal", "normal", 9), showing("urgent", "urgent", 5),
            showing("normal", "normal", 2), showing("high", "high", 3)];
        sort_queue(&mut queue);
        let order: Vec<&str> = queue.iter().map(|showing| showing.item.reminder.as_str()).collect();
        assert_eq!(order, ["high", "urgent", "normal", "late-normal", "low"]);
    }

    #[test]
    fn the_saved_book_is_protected_and_an_empty_one_leaves_no_file() {
        let directory = std::env::temp_dir().join(format!("klaxon-alerts-{}-{}", std::process::id(), now_ms()));
        let path = directory.join("owner").join("alerts.bin");
        let mut state = Alerts { path: Some(path.clone()), ..Default::default() };
        save(&state);
        assert!(!directory.exists());
        state.book.sync(Plan::parse(r#"{"scope":"u/w","workspace":"p","items":[{"id":"o","reminder":"r","revision":1,
            "title":"Private title","priority":"low","at":1,"repeats":false}]}"#).unwrap());
        save(&state);
        let stored = fs::read(&path).unwrap();
        assert!(!stored.windows(13).any(|window| window == b"Private title"));
        assert_eq!(load(&path), state.book);
        // Another build or deployment cannot read it.
        assert!(Slot::lock_with_context(&path, b"other-context").unwrap().read().is_err());
        state.book.sync(None);
        save(&state);
        assert!(!path.exists());
        assert_eq!(load(&path), Book::default());
        fs::remove_dir_all(directory).unwrap();
    }
}
