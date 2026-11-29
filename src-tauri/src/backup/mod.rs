//! Backups: automatic local snapshots plus the encrypted export/restore
//! container. See docs/superpowers/specs/2026-07-30-backups-design.md.

pub mod commands;
pub mod container;
#[cfg(desktop)]
mod desktop_export;
mod export_snapshot;
mod inbox;
#[cfg(any(mobile, test))]
mod mobile_export;
pub mod restore;
pub mod snapshot;
