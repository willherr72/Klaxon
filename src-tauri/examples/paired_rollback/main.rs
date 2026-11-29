//! Verify encrypted v1 rollback against an already paired peer over loopback.
//! Run with: cargo run --locked --offline --example paired_rollback

#[cfg(not(test))]
pub(crate) use klaxon_lib::{backup, db, error, models, sync};

// Use the same snapshot builder and profile opener as Settings and startup.
#[cfg(not(test))]
#[path = "../../src/backup/export_snapshot.rs"]
mod export_snapshot;
#[cfg(not(test))]
#[path = "../../src/profile.rs"]
mod profile;
#[cfg(not(test))]
mod rehearsal;

#[cfg(not(test))]
#[tokio::main]
async fn main() {
    tokio::time::timeout(std::time::Duration::from_secs(90), rehearsal::rehearse())
        .await
        .expect("paired rollback timed out");
    println!("Paired rollback passed over loopback.");
}
