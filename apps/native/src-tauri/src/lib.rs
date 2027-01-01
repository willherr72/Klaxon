#[cfg(feature = "linux-owner-session")]
mod linux;
#[cfg(feature = "linux-owner-session")]
mod linux_session;
#[cfg(feature = "linux-owner-session")]
mod linux_alerts;
#[cfg(any(windows, feature = "linux-owner-session"))]
mod tray;

#[cfg(any(
    feature = "linux-owner-session",
    all(windows, any(feature = "windows-owner-session", feature = "p0-local-provider"))
))]
mod desktop_quick_capture;

#[cfg(any(
    feature = "linux-owner-session",
    all(windows, feature = "windows-owner-session")
))]
mod desktop_owner_activation;
#[cfg(all(windows, feature = "windows-owner-session"))]
mod windows_owner_session;
#[cfg(any(feature = "linux-owner-session", all(windows, feature = "windows-owner-session")))]
mod desktop_window;
#[cfg(any(feature = "linux-owner-session", all(windows, feature = "windows-owner-session")))]
mod t3_work;
// Reminder alerts: what rings and when, the tones, and the Windows windows, sound and startup entry.
#[cfg(any(
    feature = "linux-owner-session",
    all(windows, feature = "windows-owner-session")
))]
mod alert_plan;
#[cfg(any(feature = "linux-owner-session", all(windows, feature = "windows-owner-session")))]
mod desktop_alert;
#[cfg(any(feature = "linux-owner-session", all(windows, feature = "windows-owner-session")))]
mod alert_tone;
#[cfg(all(windows, feature = "windows-owner-session"))]
mod windows_alerts;

#[cfg(all(target_os = "android", feature = "android-owner-session"))]
mod android_owner_session;
#[cfg(all(
    target_os = "android",
    any(feature = "android-owner-session", feature = "android-development")
))]
mod android_document;
#[cfg(any(test, all(target_os = "android", feature = "android-owner-session")))]
mod android_owner_contract;
// Outside https:// links from the planner open in the system browser.
#[cfg(any(
    feature = "linux-owner-session",
    test,
    all(windows, feature = "windows-owner-session"),
    all(target_os = "android", feature = "android-owner-session")
))]
mod external_link;

#[cfg(any(
    feature = "linux-owner-session",
    all(windows, any(feature = "windows-owner-session", feature = "p0-local-provider")),
    all(target_os = "android", any(feature = "android-development", feature = "android-owner-session"))
))]
mod packaged_window;

#[cfg(any(
    feature = "linux-owner-session",
    all(windows, feature = "windows-owner-session"),
    all(target_os = "android", feature = "android-owner-session")
))]
mod legacy_backup;

#[cfg(any(
    feature = "linux-owner-session",
    all(windows, feature = "windows-owner-session"),
    all(target_os = "android", feature = "android-owner-session")
))]
mod planner_update;

#[cfg(any(
    feature = "linux-owner-session",
    all(windows, feature = "windows-owner-session"),
    all(target_os = "android", feature = "android-owner-session"),
    all(windows, debug_assertions, feature = "p0-local-provider"),
    all(target_os = "android", debug_assertions, feature = "android-development")
))]
mod obsidian_note;

#[cfg(all(windows, debug_assertions, feature = "p0-local-provider"))]
mod windows_activation;

#[cfg(all(windows, any(feature = "windows-owner-session", all(debug_assertions, feature = "p0-local-provider"))))]
mod windows_capture_shortcut;

#[cfg(all(windows, any(feature = "windows-owner-session", all(debug_assertions, feature = "p0-local-provider"))))]
mod windows_pending_capture;

#[cfg(all(windows, any(feature = "windows-owner-session", all(not(test), debug_assertions, feature = "p0-local-provider"))))]
mod windows_note;

#[cfg(any(
    all(windows, debug_assertions, feature = "p0-local-provider"),
    all(
        target_os = "android",
        debug_assertions,
        feature = "android-development"
    )
))]
mod development;

#[cfg(all(
    not(test),
    any(
        all(windows, debug_assertions, feature = "p0-local-provider"),
        all(
            target_os = "android",
            debug_assertions,
            feature = "android-development"
        )
    )
))]
use development::is_fixture_window;
#[cfg(all(test, windows, feature = "p0-hosted-provider"))]
use development::is_fixture_window;

#[cfg(all(
    not(test),
    not(any(feature = "p0-hosted-provider", feature = "android-pinned-provider")),
    any(
        all(windows, debug_assertions, feature = "p0-local-provider"),
        all(target_os = "android", debug_assertions, feature = "android-development")
    )
))]
use development::provider_endpoint;
#[cfg(any(all(windows, feature = "p0-hosted-provider"), all(target_os = "android", feature = "android-pinned-provider")))]
#[path = "../../../../spikes/p0/native/src-tauri/src/provider_endpoint.rs"]
mod provider_endpoint;

#[cfg(all(feature = "p0-local-provider", not(all(windows, debug_assertions))))]
compile_error!("Windows Development requires a Windows debug build.");

#[cfg(all(
    feature = "android-development",
    not(all(target_os = "android", debug_assertions))
))]
compile_error!("Android Development requires an Android debug build.");

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    let context = tauri::generate_context!();
    #[cfg(all(not(test), windows, debug_assertions, feature = "p0-local-provider"))]
    let (builder, context) = windows_activation::install(builder, context);
    #[cfg(all(windows, any(feature = "windows-owner-session", all(not(test), debug_assertions, feature = "p0-local-provider"))))]
    let builder = builder.manage(windows_note::NoteOpener(windows_note::shell_open));
    #[cfg(all(windows, feature = "windows-owner-session"))]
    let builder = desktop_owner_activation::install(builder);
    #[cfg(feature = "linux-owner-session")]
    let builder = linux::install(desktop_owner_activation::install(builder));
    #[cfg(any(windows, feature = "linux-owner-session"))]
    let builder = builder.plugin(tray::plugin());
    #[cfg(all(windows, feature = "windows-owner-session"))]
    let builder = windows_owner_session::install(builder).plugin(windows_alerts::plugin());
    #[cfg(all(target_os = "android", feature = "android-owner-session"))]
    let builder = android_owner_session::install(builder);
    #[cfg(all(
        not(test),
        any(
            all(windows, debug_assertions, feature = "p0-local-provider"),
            all(
                target_os = "android",
                debug_assertions,
                feature = "android-development"
            )
        )
    ))]
    let builder = development::install(builder);
    builder
        .run(context)
        .expect("failed to run Klaxon v2");
}
#[cfg(all(
    target_os = "android",
    debug_assertions,
    feature = "android-development"
))]
#[path = "../../../../spikes/p0/native/src-tauri/src/android_local_provider.rs"]
mod android_local_provider;
#[cfg(all(
    target_os = "android",
    debug_assertions,
    feature = "android-development"
))]
mod android_share;
#[cfg(all(
    not(test),
    any(
        all(windows, debug_assertions, feature = "p0-local-provider"),
        all(
            target_os = "android",
            debug_assertions,
            feature = "android-development"
        )
    )
))]
#[path = "../../../../spikes/p0/native/src-tauri/src/fixture_http.rs"]
mod fixture_http;
#[cfg(all(test, windows, feature = "p0-hosted-provider"))]
mod fixture_http {
    pub(super) fn post_mutation(
        url: &str,
        _request: &serde_json::Value,
        https_only: bool,
    ) -> Result<(u16, Vec<u8>), &'static str> {
        assert_eq!(url, concat!(env!("KLAXON_P0_HOSTED_ORIGIN"), "/api/mutation"));
        assert!(https_only);
        Ok((204, Vec::new()))
    }
}
#[cfg(any(
    feature = "linux-owner-session",
    all(windows, feature = "windows-owner-session"),
    all(target_os = "android", feature = "android-owner-session"),
    all(windows, debug_assertions, feature = "p0-local-provider"),
    all(
        target_os = "android",
        debug_assertions,
        feature = "android-development"
    )
))]
#[path = "../../../../spikes/p0/native/src-tauri/src/refresh_response.rs"]
mod refresh_response;
#[cfg(all(not(test), windows, debug_assertions, feature = "p0-local-provider"))]
#[path = "../../../../spikes/p0/native/src-tauri/src/hosted_origin.rs"]
mod hosted_origin;
#[cfg(all(not(test), windows, debug_assertions, feature = "p0-local-provider"))]
// P0 runs this source's colocated unit suite in its original crate.
#[path = "../../../../spikes/p0/native/src-tauri/src/windows_local_provider.rs"]
mod windows_local_provider;
#[cfg(all(windows, any(feature = "windows-owner-session", all(debug_assertions, feature = "p0-local-provider"))))]
#[cfg_attr(test, allow(dead_code))]
#[path = "../../../../spikes/p0/native/src-tauri/src/windows_session/store.rs"]
mod windows_store;

#[cfg(all(
    target_os = "android",
    debug_assertions,
    feature = "android-development"
))]
#[tauri::command]
async fn android_provider_preflight(
    window: tauri::WebviewWindow,
) -> Result<&'static str, &'static str> {
    if !is_fixture_window(&window) {
        return Err("unavailable");
    }
    Ok("planner-development")
}
