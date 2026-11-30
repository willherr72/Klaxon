use super::{day_notes, migrations, reminders, task_lanes, task_steps, thoughts};
use crate::models::{now_ms, ReminderState};
use rusqlite::Connection;
use serde_json::json;

#[test]
fn ordinary_edits_advance_the_observed_row_even_when_the_clock_is_behind() {
    let conn = Connection::open_in_memory().unwrap();
    migrations::run(&conn).unwrap();
    let ahead = now_ms() + 3_600_000;
    let task = reminders::create(
        &conn,
        serde_json::from_value(json!({
            "title": "Before", "priority": "normal", "due_at": 0, "silent": true
        }))
        .unwrap(),
    )
    .unwrap();
    let step = task_steps::add(&conn, &task.id, "Step").unwrap();
    let capture = thoughts::create(
        &conn,
        serde_json::from_value(json!({"body": "Before", "tags": []})).unwrap(),
    )
    .unwrap();
    let day = "2026-11-28";
    day_notes::set(&conn, day, "Before").unwrap();
    for table in [
        "reminders",
        "thoughts",
        "day_notes",
        "task_lanes",
        "task_steps",
    ] {
        conn.execute(&format!("UPDATE {table} SET updated_at=?1"), [ahead])
            .unwrap();
    }

    let renamed = reminders::update(
        &conn,
        &task.id,
        serde_json::from_value(json!({"title": "After"})).unwrap(),
    )
    .unwrap();
    assert_eq!(renamed.updated_at, ahead + 1);
    let done = reminders::set_state(&conn, &task.id, ReminderState::Completed, None).unwrap();
    assert_eq!(done.updated_at, ahead + 2);
    reminders::reschedule(&conn, &task.id, ahead).unwrap();
    assert_eq!(
        reminders::get_by_id(&conn, &task.id).unwrap().updated_at,
        ahead + 3
    );
    let lane = task.task_lane_id.unwrap();
    assert_eq!(
        reminders::place(&conn, &task.id, &lane, None, None)
            .unwrap()
            .updated_at,
        ahead + 4
    );
    task_lanes::update(&conn, &lane, "Reviewed lane", 1, now_ms()).unwrap();
    assert_eq!(
        task_lanes::get_by_id(&conn, &lane)
            .unwrap()
            .unwrap()
            .updated_at,
        ahead + 1
    );
    assert_eq!(
        thoughts::update(
            &conn,
            &capture.id,
            serde_json::from_value(json!({"body": "After"})).unwrap()
        )
        .unwrap()
        .updated_at,
        ahead + 1
    );
    assert_eq!(
        day_notes::set(&conn, day, "After").unwrap().updated_at,
        ahead + 1
    );
    assert_eq!(
        task_steps::update(&conn, &step.id, Some("After"), None)
            .unwrap()
            .updated_at,
        ahead + 1
    );

    conn.execute(
        "UPDATE reminders SET updated_at=?1 WHERE id=?2",
        rusqlite::params![i64::MAX, task.id],
    )
    .unwrap();
    assert!(reminders::update(
        &conn,
        &task.id,
        serde_json::from_value(json!({"title": "Unrepresentable"})).unwrap()
    )
    .is_err());
    assert_eq!(
        reminders::get_by_id(&conn, &task.id).unwrap().title,
        "After"
    );
}
