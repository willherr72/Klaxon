//! Pass reminder text directly to the desktop service, keeping it out of
//! process arguments. Mako or another notification daemon controls presentation.
use crate::alert_plan::Level;
use dbus::{
    arg::{PropMap, Variant},
    blocking::Connection,
};
use std::time::Duration;

fn body(description: Option<&str>) -> String {
    // Notification servers may interpret body markup.
    description
        .unwrap_or_default()
        .replace('\0', "�")
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

pub(super) fn send(
    level: Level,
    title: &str,
    description: Option<&str>,
) -> Result<(), &'static str> {
    let urgency: u8 = match level {
        Level::Quiet => 0,
        Level::Normal => 1,
        Level::Urgent => 2,
    };
    let bus = Connection::new_session().map_err(|_| super::UNAVAILABLE)?;
    let proxy = bus.with_proxy(
        "org.freedesktop.Notifications",
        "/org/freedesktop/Notifications",
        Duration::from_secs(3),
    );
    let mut hints = PropMap::new();
    hints.insert(
        "desktop-entry".into(),
        Variant(Box::new("com.klaxon.planner".to_owned())),
    );
    hints.insert("urgency".into(), Variant(Box::new(urgency)));
    let _: (u32,) = proxy
        .method_call(
            "org.freedesktop.Notifications",
            "Notify",
            (
                "Klaxon Planner",
                0u32,
                "com.klaxon.planner",
                title.replace('\0', "�"),
                body(description),
                Vec::<String>::new(),
                hints,
                -1i32,
            ),
        )
        .map_err(|_| super::UNAVAILABLE)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn body_is_plain_text() {
        assert_eq!(body(Some("<a>\0&")), "&lt;a&gt;�&amp;");
        assert_eq!(body(None), "");
    }

    // Own the name on a fresh bus only. No desktop notification leaves this process.
    #[test]
    #[ignore = "requires dbus-run-session"]
    fn private_notification_service() {
        use dbus::{
            channel::{MatchingReceiver, Sender},
            message::MatchRule,
        };
        use std::{env, process::Command, thread};
        if env::var_os("KLAXON_PRIVATE_NOTIFICATION_TEST").is_none() {
            let result = Command::new("dbus-run-session")
                .env_clear()
                .env("PATH", "/usr/bin:/bin")
                .env("KLAXON_PRIVATE_NOTIFICATION_TEST", "1")
                .arg("--")
                .arg(env::current_exe().unwrap())
                .args([
                    "--ignored",
                    "--exact",
                    "linux_alerts::notify::tests::private_notification_service",
                ])
                .status()
                .unwrap();
            assert!(result.success());
            return;
        }
        let bus = Connection::new_session().unwrap();
        let name = "org.freedesktop.Notifications";
        let reply = bus.request_name(name, false, false, true).unwrap();
        assert_eq!(
            reply,
            dbus::blocking::stdintf::org_freedesktop_dbus::RequestNameReply::PrimaryOwner
        );
        bus.start_receive(
            MatchRule::new_method_call().with_member("Notify"),
            Box::new(|msg, bus| {
                let (app, _, _, title, body, _, hints, _): (
                    String,
                    u32,
                    String,
                    String,
                    String,
                    Vec<String>,
                    PropMap,
                    i32,
                ) = msg.read_all().unwrap();
                assert_eq!(
                    (app.as_str(), title.as_str(), body.as_str()),
                    ("Klaxon Planner", "Example", "&lt;test&gt;")
                );
                assert_eq!(hints["urgency"].0.as_u64(), Some(2));
                bus.send(msg.method_return().append1(1u32)).unwrap();
                false
            }),
        );
        let client = thread::spawn(|| send(Level::Urgent, "Example", Some("<test>")));
        while !client.is_finished() {
            bus.process(Duration::from_millis(50)).unwrap();
        }
        client.join().unwrap().unwrap();
    }
}
