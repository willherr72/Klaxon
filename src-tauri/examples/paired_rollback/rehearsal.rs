use crate::backup::{container, restore};
use crate::db::{reminders, settings, sync_log, task_lanes, task_steps, thoughts};
use crate::export_snapshot;
use crate::models::ThoughtCreate;
use crate::profile;
use crate::sync::{self, iroh_handler::SyncHandler, proto::ALPN_SYNC, task::run_one_pass_headless};
use iroh::{endpoint::presets, protocol::Router, Endpoint, RelayMode, TransportAddr};
use parking_lot::Mutex;
use rusqlite::Connection;
use std::{net::SocketAddr, path::Path, sync::Arc};

type Database = Arc<Mutex<Connection>>;

async fn endpoint(dir: &Path, addr: SocketAddr) -> Endpoint {
    Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Disabled)
        .clear_ip_transports()
        .bind_addr(addr)
        .unwrap()
        .secret_key(profile::load_or_generate_secret(dir).unwrap())
        .bind()
        .await
        .unwrap()
}

fn serve(db: &Database, server: &Endpoint) -> Router {
    Router::builder(server.clone())
        .accept(
            ALPN_SYNC,
            SyncHandler {
                db: db.clone(),
                identity: sync::read_identity(db),
                app: None,
            },
        )
        .spawn()
}

fn pair(db: &Database, id: &str, remote: &Endpoint, secret: &str) {
    let addr = remote.addr();
    assert!(
        !addr.addrs.is_empty()
            && addr
                .addrs
                .iter()
                .all(|addr| matches!(addr, TransportAddr::Ip(ip) if ip.ip().is_loopback()))
    );
    let conn = db.lock();
    conn.execute(
        "INSERT INTO peers(id,name,shared_secret,created_at,iroh_node_id,endpoint_addrs)
                  VALUES(?1,?1,?2,1,?3,?4)",
        rusqlite::params![
            id,
            secret,
            addr.id.to_string(),
            serde_json::to_string(&addr.addrs).unwrap()
        ],
    )
    .unwrap();
    settings::set(&conn, "sync_enabled", "true").unwrap();
}

async fn sync_from(db: &Database, endpoint: &Endpoint) {
    let pass = run_one_pass_headless(db, endpoint).await;
    assert_eq!((pass.attempted, pass.failed, pass.skipped), (1, 0, 0));
}

fn capture(db: &Database, body: &str) -> String {
    thoughts::create(
        &db.lock(),
        ThoughtCreate {
            body: body.into(),
            tags: vec![],
        },
    )
    .unwrap()
    .id
}

pub(crate) async fn rehearse() {
    let desktop_dir = tempfile::tempdir().unwrap();
    let phone_dir = tempfile::tempdir().unwrap();
    let desktop_path = desktop_dir.path().join("klaxon.db");
    let desktop = Arc::new(Mutex::new(profile::open_database(&desktop_path).unwrap()));
    let phone = Arc::new(Mutex::new(
        profile::open_database(&phone_dir.path().join("klaxon.db")).unwrap(),
    ));
    settings::set(&desktop.lock(), "device_name", "Fixture desktop").unwrap();
    settings::set(&phone.lock(), "device_name", "Fixture phone").unwrap();
    let ephemeral = SocketAddr::from(([127, 0, 0, 1], 0));
    let phone_endpoint = endpoint(phone_dir.path(), ephemeral).await;
    let server = endpoint(desktop_dir.path(), ephemeral).await;
    let server_id = server.id();
    let server_addr = *server.addr().ip_addrs().next().unwrap();
    let secret = sync::generate_secret();
    let desktop_id = sync::read_identity(&desktop).device_id;
    let phone_id = sync::read_identity(&phone).device_id;
    assert_ne!(desktop_id, phone_id);
    pair(&desktop, &phone_id, &phone_endpoint, &secret);
    pair(&phone, &desktop_id, &server, &secret);
    let router = serve(&desktop, &server);

    let original = capture(&desktop, "Before backup");
    let deleted = capture(&desktop, "Deleted on the peer after backup");
    let phone_clock = crate::models::now_ms() + 60 * 60 * 1000;
    let estimate_lane = task_lanes::Lane {
        id: uuid::Uuid::new_v4().to_string(),
        name: "Estimates".into(),
        order_index: 1,
        is_default: false,
        created_at: phone_clock,
        updated_at: phone_clock,
    };
    task_lanes::insert(&phone.lock(), &estimate_lane).unwrap();
    let task = reminders::create(
        &phone.lock(),
        serde_json::from_value(serde_json::json!({
            "title": "Original estimate", "silent": true,
            "due_at": 0, "priority": "normal", "task_lane_id": estimate_lane.id
        }))
        .unwrap(),
    )
    .unwrap();
    let step = task_steps::add(&phone.lock(), &task.id, "Check the estimate").unwrap();
    let reviewed = reminders::create(
        &phone.lock(),
        serde_json::from_value(serde_json::json!({
            "title": "Reminder removed during rollback review",
            "due_at": phone_clock + 60_000, "priority": "normal"
        }))
        .unwrap(),
    )
    .unwrap()
    .id;
    phone
        .lock()
        .execute(
            "UPDATE reminders SET updated_at=?1 WHERE id IN (?2,?3)",
            rusqlite::params![phone_clock, reviewed, task.id],
        )
        .unwrap();
    sync_from(&phone, &phone_endpoint).await;
    assert_eq!(
        reminders::get_by_id(&desktop.lock(), &reviewed)
            .unwrap()
            .updated_at,
        phone_clock
    );
    assert_eq!(
        thoughts::get_by_id(&phone.lock(), &original).unwrap().body,
        "Before backup"
    );
    let archive = container::seal(
        &export_snapshot::build(desktop_dir.path(), &desktop).unwrap(),
        "test rollback",
    )
    .unwrap();
    let later = capture(&phone, "After backup");
    thoughts::delete(&phone.lock(), &deleted).unwrap();
    sync_from(&phone, &phone_endpoint).await;
    assert_eq!(
        thoughts::get_by_id(&desktop.lock(), &later).unwrap().body,
        "After backup"
    );
    assert!(matches!(
        thoughts::get_by_id(&desktop.lock(), &deleted),
        Err(crate::error::AppError::NotFound(_))
    ));
    let (prior_pull, prior_ack) = sync_log::cursors(&phone.lock(), &desktop_id).unwrap();
    assert_eq!(
        prior_ack.unwrap(),
        sync_log::current(&phone.lock()).unwrap()
    );
    let old_epoch = prior_pull.unwrap().epoch;
    router.shutdown().await.unwrap();
    drop(router);
    drop(server);
    drop(desktop);

    let payload = container::unseal(&archive, "test rollback").unwrap();
    restore::stage(desktop_dir.path(), &payload).unwrap();
    assert!(restore::apply_staged_if_any(desktop_dir.path()).unwrap());
    let restored = Arc::new(Mutex::new(profile::open_database(&desktop_path).unwrap()));
    assert_eq!(
        thoughts::get_by_id(&restored.lock(), &deleted)
            .unwrap()
            .body,
        "Deleted on the peer after backup"
    );
    let after_restore = capture(&restored, "From the restored desktop");
    let original_task = reminders::get_by_id(&restored.lock(), &task.id).unwrap();
    assert_eq!(original_task.updated_at, phone_clock);
    assert_eq!(original_task.title, "Original estimate");
    let reviewed_title = "Approved estimate";
    let edited_task = reminders::update(
        &restored.lock(),
        &task.id,
        serde_json::from_value(serde_json::json!({ "title": reviewed_title })).unwrap(),
    )
    .unwrap();
    assert_eq!(edited_task.title, reviewed_title);
    assert_eq!(
        reminders::next_pending(&restored.lock())
            .unwrap()
            .unwrap()
            .id,
        reviewed
    );
    reminders::delete(&restored.lock(), &reviewed).unwrap();
    assert_eq!(
        reminders::next_pending(&phone.lock()).unwrap().unwrap().id,
        reviewed
    );
    let restored_head = sync_log::current(&restored.lock()).unwrap();
    assert_ne!(restored_head.epoch, old_epoch);
    assert!(matches!(
        thoughts::get_by_id(&restored.lock(), &later),
        Err(crate::error::AppError::NotFound(_))
    ));
    let recovered = endpoint(desktop_dir.path(), server_addr).await;
    assert_eq!(recovered.id(), server_id);
    let router = serve(&restored, &recovered);

    // The peer keeps its old address, identity, shared secret and both cursors.
    sync_from(&phone, &phone_endpoint).await;
    assert_eq!(
        sync_log::cursors(&phone.lock(), &desktop_id)
            .unwrap()
            .0
            .unwrap(),
        restored_head
    );
    for (id, body) in [(&original, "Before backup"), (&later, "After backup")] {
        assert_eq!(
            thoughts::get_by_id(&restored.lock(), id).unwrap().body,
            body
        );
    }
    for db in [&restored, &phone] {
        let saved = reminders::get_by_id(&db.lock(), &task.id).unwrap();
        assert_eq!(
            saved.title, reviewed_title,
            "paired task lost the reviewed edit"
        );
        assert!(saved.updated_at > phone_clock);
        assert_eq!(saved.updated_at, edited_task.updated_at);
        assert_eq!(saved.task_lane_id, task.task_lane_id);
        assert_eq!(
            task_steps::get(&db.lock(), &step.id).unwrap().task_id,
            task.id
        );
        assert!(
            reminders::next_pending(&db.lock()).unwrap().is_none(),
            "the paired scheduler must not select the deleted reminder"
        );
        assert!(matches!(
            reminders::get_by_id(&db.lock(), &reviewed),
            Err(crate::error::AppError::NotFound(_))
        ));
        assert!(matches!(
            thoughts::get_by_id(&db.lock(), &deleted),
            Err(crate::error::AppError::NotFound(_))
        ));
        assert_eq!(
            thoughts::get_by_id(&db.lock(), &after_restore)
                .unwrap()
                .body,
            "From the restored desktop"
        );
    }
    let stable = sync_log::current(&restored.lock()).unwrap();
    sync_from(&phone, &phone_endpoint).await;
    assert_eq!(sync_log::current(&restored.lock()).unwrap(), stable);

    let follow_up = reminders::update(
        &phone.lock(),
        &task.id,
        serde_json::from_value(serde_json::json!({ "title": "Scheduled estimate" })).unwrap(),
    )
    .unwrap();
    assert!(follow_up.updated_at > edited_task.updated_at);
    sync_from(&phone, &phone_endpoint).await;
    let received = reminders::get_by_id(&restored.lock(), &task.id).unwrap();
    assert_eq!(received.title, "Scheduled estimate");
    assert_eq!(received.updated_at, follow_up.updated_at);

    assert_eq!(
        task_lanes::delete(&mut restored.lock(), &estimate_lane.id).unwrap(),
        1
    );
    sync_from(&phone, &phone_endpoint).await;
    for db in [&restored, &phone] {
        let conn = db.lock();
        assert!(
            task_lanes::get_by_id(&conn, &estimate_lane.id)
                .unwrap()
                .is_none(),
            "the paired board still contains the deleted lane"
        );
        let saved = reminders::get_by_id(&conn, &task.id).unwrap();
        assert_eq!(
            saved.task_lane_id.as_deref(),
            Some(task_lanes::DEFAULT_LANE_ID)
        );
        assert_eq!(saved.title, "Scheduled estimate");
        assert_eq!(task_steps::get(&conn, &step.id).unwrap().task_id, task.id);
    }

    router.shutdown().await.unwrap();
    drop(router);
    drop(recovered);
    phone_endpoint.close().await;
    drop(phone_endpoint);
    drop(restored);
    drop(phone);
    desktop_dir.close().unwrap();
    phone_dir.close().unwrap();
}
