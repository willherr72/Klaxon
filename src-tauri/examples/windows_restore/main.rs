#[cfg(not(windows))]
fn main() {
    panic!("Windows WebView2 is required");
}

#[cfg(windows)]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    fixture::run()
}

#[cfg(windows)]
mod fixture {
    use klaxon_lib::{
        backup::{commands, container, restore},
        db, AppState,
    };
    use rusqlite::params;
    use std::{env, fs, path::Path, path::PathBuf};
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

    const APP_ID: &str = "dev.klaxon.restore-fixture";
    const ARCHIVE: &str = "fixture archive.klaxonbak";
    const IDENTITY: &str = "klaxon-iroh-secret.bin";

    // Replace only the native shell dialog. The production JS plugin sends
    // its normal command, options and result through the WebView IPC bridge.
    #[tauri::command]
    fn open(
        options: serde_json::Value,
        root: tauri::State<'_, PathBuf>,
    ) -> Result<PathBuf, String> {
        let expected = serde_json::json!({
            "multiple": false, "filters": [{"name": "Klaxon backup", "extensions": ["klaxonbak"]}]
        });
        if options != expected {
            return Err(format!("unexpected Settings picker options: {options}"));
        }
        Ok(root.join(ARCHIVE))
    }

    fn seed(path: &Path, label: &str) -> klaxon_lib::error::AppResult<i64> {
        let conn = db::open(path)?;
        conn.execute(
            "INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,silent,task_lane_id)
             SELECT 'task',?1,0,1,'pending',1,1,1,id FROM task_lanes WHERE is_default=1 LIMIT 1",
            params![format!("{label} task")],
        )?;
        conn.execute(
            "INSERT INTO thoughts(id,body,tags,created_at,updated_at) VALUES ('capture',?1,'[]',1,1)",
            params![format!("{label} capture")],
        )?;
        Ok(conn.query_row("SELECT max(version) FROM schema_version", [], |r| r.get(0))?)
    }

    pub fn run() -> Result<(), Box<dyn std::error::Error>> {
        // Fail before constructing Tauri if the OS ignored child environment
        // overrides. Windows known folders need not follow APPDATA.
        let root = PathBuf::from(env::var_os("KLAXON_RESTORE_FIXTURE").ok_or("missing fixture")?);
        let id = root
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or("invalid fixture")?;
        uuid::Uuid::parse_str(id)?;
        assert_eq!(fs::read_to_string(root.join("fixture-id"))?, id);
        let roaming = root.join("AppData/Roaming");
        let local = root.join("AppData/Local");
        let webview = root.join("webview");
        assert_eq!(dirs::data_dir().as_deref(), Some(roaming.as_path()));
        assert_eq!(dirs::data_local_dir().as_deref(), Some(local.as_path()));
        assert_eq!(
            env::var_os("WEBVIEW2_USER_DATA_FOLDER").as_deref(),
            Some(webview.as_os_str())
        );
        let live = roaming.join(APP_ID);
        let phase = env::args().nth(1).ok_or("missing fixture phase")?;
        let context = tauri::generate_context!("examples/windows_restore/tauri.conf.json");
        assert_eq!(context.config().identifier, APP_ID);
        assert!(context.config().app.windows.is_empty());
        tauri::Builder::default()
            .plugin(tauri_plugin_fs::init())
            .plugin(
                tauri::plugin::Builder::<tauri::Wry>::new("dialog")
                    .invoke_handler(tauri::generate_handler![open])
                    .build(),
            )
            .manage(root.clone())
            .invoke_handler(tauri::generate_handler![commands::stage_restore])
            .setup(move |app| {
                assert_eq!(app.path().app_data_dir()?, live);
                match phase.as_str() {
                    "prepare" => {
                        fs::create_dir(&live)?;
                        seed(&live.join("klaxon.db"), "original")?;
                        fs::write(live.join(IDENTITY), [1; 32])?;
                        let source = root.join("source.db");
                        let schema_version = seed(&source, "restored")?;
                        let payload = container::BackupPayload {
                            manifest: container::BackupManifest {
                                schema_version,
                                app_version: "fixture".into(),
                                device_name: "Windows fixture".into(),
                                created_ms: 0,
                            },
                            db: fs::read(source)?,
                            iroh_secret: vec![2; 32],
                        };
                        fs::write(
                            root.join(ARCHIVE),
                            container::seal(&payload, "restore fixture passphrase")?,
                        )?;
                        assert!(!restore::apply_staged_if_any(&live)?);
                    }
                    "restart" => assert!(restore::apply_staged_if_any(&live)?),
                    _ => return Err("unknown fixture phase".into()),
                }
                app.manage(AppState {
                    db: std::sync::Arc::new(parking_lot::Mutex::new(db::open(
                        &live.join("klaxon.db"),
                    )?)),
                    scheduler_tx: tokio::sync::mpsc::unbounded_channel().0,
                    audio_tx: std::sync::mpsc::channel().0,
                    sync_nudge: tokio::sync::mpsc::unbounded_channel().0,
                    active_alerts: Default::default(),
                    current_hotkey: Default::default(),
                    capture_hotkey: Default::default(),
                    discovery: Default::default(),
                    pending_pairs: Default::default(),
                    iroh_node: Default::default(),
                    iroh_router: Default::default(),
                });
                WebviewWindowBuilder::new(app, "restore", WebviewUrl::App("index.html".into()))
                    .data_directory(webview)
                    .additional_browser_args(concat!(
                        "--disable-background-networking --disable-component-update --disable-sync ",
                        "--disable-features=msEdgeSignin,msEdgeShoppingAssistant ",
                        "--host-resolver-rules=\"MAP * ~NOTFOUND, EXCLUDE tauri.localhost, EXCLUDE ipc.localhost\""
                    ))
                    .visible(false)
                    .build()?;
                Ok(())
            })
            .run(context)?;
        Ok(())
    }
}
