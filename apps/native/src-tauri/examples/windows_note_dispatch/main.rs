// This disposable host uses the packaged planner's builder and assets. Its
// WebView2 observer always cancels external launches before the shell runs.
#[cfg(all(windows, debug_assertions, feature = "p0-local-provider", not(test)))]
include!("../../src/lib.rs");

#[cfg(all(windows, debug_assertions, feature = "p0-local-provider", not(test)))]
fn main() {
    use tauri::{Manager, RunEvent};
    use webview2_com::{
        take_pwstr, LaunchingExternalUriSchemeEventHandler,
        Microsoft::Web::WebView2::Win32::ICoreWebView2_18, NavigationStartingEventHandler,
    };
    use windows_core::Interface;

    let (builder, context) =
        windows_activation::install(tauri::Builder::default(), tauri::generate_context!());
    let builder = builder.manage(windows_note::NoteOpener(|uri| {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static HANDOFFS: AtomicUsize = AtomicUsize::new(0);
        let attempt = HANDOFFS.fetch_add(1, Ordering::SeqCst) + 1;
        println!("HANDOFF {attempt} {uri}");
        if attempt == 1 {
            Err("unavailable")
        } else {
            Ok(())
        }
    }));
    let app = development::install(builder.plugin(tray::plugin()))
        .build(context)
        .expect("build the disposable planner");
    app.run(|app, event| {
        if !matches!(event, RunEvent::Ready) {
            return;
        }
        let window = app.get_webview_window("main").expect("Development window");
        window
            .with_webview(|view| unsafe {
                let core = view.controller().CoreWebView2().expect("WebView2 core");
                let mut token = 0;
                core.cast::<ICoreWebView2_18>()
                    .expect("external-launch interception")
                    .add_LaunchingExternalUriScheme(
                        &LaunchingExternalUriSchemeEventHandler::create(Box::new(|_, args| {
                            let args = args.expect("external launch arguments");
                            args.SetCancel(true)?;
                            let mut uri = Default::default();
                            args.Uri(&mut uri)?;
                            let mut user = Default::default();
                            args.IsUserInitiated(&mut user)?;
                            println!("INTERCEPTED {} {}", user.as_bool(), take_pwstr(uri));
                            Ok(())
                        })),
                        &mut token,
                    )
                    .expect("cancel external launches");
                core.add_NavigationStarting(
                    &NavigationStartingEventHandler::create(Box::new(|_, args| {
                        let args = args.expect("navigation arguments");
                        let mut uri = Default::default();
                        args.Uri(&mut uri)?;
                        let uri = take_pwstr(uri);
                        if uri.starts_with("obsidian:") {
                            let mut cancel = Default::default();
                            args.Cancel(&mut cancel)?;
                            println!("NAVIGATION cancelled={} {}", cancel.as_bool(), uri);
                        }
                        Ok(())
                    })),
                    &mut token,
                )
                .expect("observe the navigation guard");
                println!("EXTERNAL LAUNCH INTERCEPTION READY");
            })
            .expect("register native observers");
    });
}

#[cfg(not(all(windows, debug_assertions, feature = "p0-local-provider", not(test))))]
fn main() {}
