//! One private directory and one process-independent lock per deployment.
//! Authenticate each record's purpose and deployment as well as its contents.
use super::{keyring, ORIGIN, SIGNED_OUT, UNAVAILABLE};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, CHACHA20_POLY1305, NONCE_LEN};
use std::{
    fs::{self, DirBuilder, File, Metadata, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};

pub(super) type SessionId = [u8; 16];

pub(super) struct Record {
    pub(super) id: Option<SessionId>,
    pub(super) marker: Vec<u8>,
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum SignOutState {
    Pending,
    Acknowledged,
}

const SESSION: &str = "session.bin";
const REFERENCE: &str = "profile.ref";
pub(super) const CAPTURE: &str = "pending-capture.bin";
pub(super) const ALERTS: &str = "alerts.bin";
const STAGING: &str = "write.staged";

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

fn owned(metadata: &Metadata) -> bool {
    // geteuid takes no arguments and cannot fail.
    metadata.uid() == unsafe { libc::geteuid() }
}

pub(super) fn session_path(data: &Path, create: bool) -> Result<PathBuf, &'static str> {
    let slug = ORIGIN
        .strip_prefix("https://")
        .and_then(|origin| origin.strip_suffix(".convex.cloud"))
        .ok_or(UNAVAILABLE)?;
    let directory = data.join(format!("owner-session-for-{slug}"));
    for path in [data, &directory] {
        if create {
            DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(path)
                .map_err(|_| UNAVAILABLE)?;
        }
        let dir = match open_directory(path) {
            Ok(dir) => dir,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Err(SIGNED_OUT),
            Err(_) => return Err(UNAVAILABLE),
        };
        let m = dir.metadata().map_err(|_| UNAVAILABLE)?;
        if !owned(&m) {
            return Err(UNAVAILABLE);
        }
        if path == data && m.mode() & 0o022 != 0 {
            // Tauri creates the app directory first, with the desktop's umask
            // (often 0002). Tighten this app-owned directory before first use.
            if !create {
                return match directory.symlink_metadata() {
                    Err(e) if e.kind() == io::ErrorKind::NotFound => Err(SIGNED_OUT),
                    _ => Err(UNAVAILABLE),
                };
            }
            dir.set_permissions(fs::Permissions::from_mode(0o700))
                .map_err(|_| UNAVAILABLE)?;
        }
    }
    let path = directory.join(SESSION);
    if !create {
        match path.symlink_metadata() {
            Ok(_) => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Err(SIGNED_OUT),
            Err(_) => return Err(UNAVAILABLE),
        }
    }
    Ok(path)
}

fn open_directory(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
        .open(path)
}

fn remove_if_present(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn read_file(path: &Path, limit: u64) -> io::Result<Option<Vec<u8>>> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_NOCTTY)
        .open(path)
    {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        result => result?,
    };
    let m = file.metadata()?;
    if !m.is_file() || !owned(&m) || m.mode() & 0o077 != 0 || m.nlink() != 1 || m.len() > limit {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(invalid());
    }
    Ok(Some(bytes))
}

struct Directory<'a> {
    path: &'a Path,
    lock: File,
}

impl Drop for Directory<'_> {
    fn drop(&mut self) {
        // A concurrent fork can keep the descriptor alive until exec. Release
        // the lock when our guard ends instead of waiting for the last close.
        let _ = self.lock.unlock();
    }
}

impl<'a> Directory<'a> {
    fn lock(path: &'a Path) -> io::Result<Self> {
        let lock = open_directory(path)?;
        let m = lock.metadata()?;
        if !owned(&m) || m.mode() & 0o077 != 0 {
            return Err(invalid());
        }
        lock.try_lock()?;
        let directory = Self { path, lock };
        // Only an interrupted writer can have left this file behind.
        remove_if_present(&path.join(STAGING))?;
        Ok(directory)
    }

    fn publish(&self, name: &str, bytes: &[u8], replace: bool) -> io::Result<()> {
        let staging = self.path.join(STAGING);
        let destination = self.path.join(name);
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&staging)?;
        let publish = || -> io::Result<()> {
            file.write_all(bytes)?;
            file.sync_all()?;
            drop(file);
            if replace {
                fs::rename(&staging, destination)?;
            } else {
                // Atomic create without replacement. Recover a crash between link and
                // unlink by removing the extra staging link under the next lock.
                fs::hard_link(&staging, destination)?;
                fs::remove_file(&staging)?;
            }
            self.lock.sync_all()
        };
        let result = publish();
        if result.is_err() {
            remove_if_present(&staging)?;
        }
        result
    }

    fn key(&self) -> io::Result<LessSafeKey> {
        let key = if let Some(id) = read_file(&self.path.join(REFERENCE), 16)? {
            keyring::load(&id.try_into().map_err(|_| invalid())?)?
        } else {
            for name in [SESSION, CAPTURE, ALERTS] {
                match self.path.join(name).symlink_metadata() {
                    Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                    _ => return Err(invalid()),
                }
            }
            let (id, key) = keyring::create()?;
            self.publish(REFERENCE, &id, false)?;
            key
        };
        let key = UnboundKey::new(&CHACHA20_POLY1305, &*key).map_err(|_| invalid())?;
        Ok(LessSafeKey::new(key))
    }
}

pub(super) struct Slot<'a> {
    directory: Directory<'a>,
    key: LessSafeKey,
}

fn aad(name: &str, binding: &[u8]) -> Aad<Vec<u8>> {
    let mut bytes = format!("com.klaxon.planner/linux-v1/{ORIGIN}/{name}/").into_bytes();
    bytes.extend_from_slice(binding);
    Aad::from(bytes)
}

fn limit(name: &str) -> u64 {
    match name {
        ALERTS => 4 * 1024 * 1024,
        CAPTURE => 256 * 1024,
        _ => 64 * 1024,
    }
}

impl<'a> Slot<'a> {
    pub(super) fn open(path: &'a Path) -> io::Result<Self> {
        let directory = Directory::lock(path.parent().ok_or_else(invalid)?)?;
        let key = directory.key()?;
        Ok(Self { directory, key })
    }

    pub(super) fn load(&self, name: &str, binding: &[u8]) -> io::Result<Option<Vec<u8>>> {
        let overhead = NONCE_LEN + CHACHA20_POLY1305.tag_len();
        let Some(mut bytes) = read_file(
            &self.directory.path.join(name),
            limit(name) + overhead as u64,
        )?
        else {
            return Ok(None);
        };
        let (nonce, sealed) = bytes
            .split_first_chunk_mut::<NONCE_LEN>()
            .ok_or_else(invalid)?;
        let plaintext = self
            .key
            .open_in_place(
                Nonce::assume_unique_for_key(*nonce),
                aad(name, binding),
                sealed,
            )
            .map_err(|_| invalid())?;
        Ok(Some(plaintext.to_vec()))
    }

    pub(super) fn save(
        &self,
        name: &str,
        binding: &[u8],
        bytes: &[u8],
        replace: bool,
    ) -> io::Result<()> {
        if bytes.len() as u64 > limit(name) {
            return Err(invalid());
        }
        let nonce = keyring::random()?;
        let mut sealed = bytes.to_vec();
        self.key
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                aad(name, binding),
                &mut sealed,
            )
            .map_err(|_| invalid())?;
        self.directory
            .publish(name, &[&nonce[..], &sealed].concat(), replace)
    }

    pub(super) fn delete(&self, name: &str) -> io::Result<()> {
        remove_if_present(&self.directory.path.join(name))?;
        self.directory.lock.sync_all()
    }

    // A single atomic record binds sign-out progress to the exact grant being
    // revoked. An interruption cannot leave a marker targeting a later session.
    fn session(&self) -> io::Result<Option<(Record, Option<SignOutState>)>> {
        let Some(bytes) = self.load(SESSION, &[])? else {
            return Ok(None);
        };
        let (state, payload) = bytes.split_first().ok_or_else(invalid)?;
        let state = match state {
            0 => None,
            1 => Some(SignOutState::Pending),
            2 => Some(SignOutState::Acknowledged),
            _ => return Err(invalid()),
        };
        let (id, marker) = payload.split_first_chunk::<16>().ok_or_else(invalid)?;
        Ok(Some((
            Record {
                id: Some(*id),
                marker: marker.to_vec(),
            },
            state,
        )))
    }

    pub(super) fn read(&self) -> io::Result<Record> {
        self.session()?
            .map(|(record, _)| record)
            .ok_or(io::ErrorKind::NotFound.into())
    }

    pub(super) fn seed(&self, marker: &[u8]) -> io::Result<SessionId> {
        let id: SessionId = keyring::random()?;
        self.save(SESSION, &[], &[&[0][..], &id, marker].concat(), false)?;
        Ok(id)
    }

    pub(super) fn commit(&self, record: &Record, marker: &[u8]) -> io::Result<SessionId> {
        let id = record.id.ok_or_else(invalid)?;
        self.save(SESSION, &[], &[&[0][..], &id, marker].concat(), true)?;
        Ok(id)
    }

    pub(super) fn sign_out_state(&self) -> io::Result<Option<SignOutState>> {
        Ok(self.session()?.and_then(|(_, state)| state))
    }

    pub(super) fn set_sign_out_state(&self, state: SignOutState) -> io::Result<()> {
        let record = self.read()?;
        let code = match state {
            SignOutState::Pending => 1,
            SignOutState::Acknowledged => 2,
        };
        let id = record.id.ok_or_else(invalid)?;
        self.save(
            SESSION,
            &[],
            &[&[code][..], &id, &record.marker].concat(),
            true,
        )
    }

    pub(super) fn finish_sign_out(&self) -> io::Result<()> {
        self.remove()
    }

    pub(super) fn remove(&self) -> io::Result<()> {
        // A pending capture is owner/workspace scoped and survives reauthentication.
        self.delete(ALERTS)?;
        self.delete(SESSION)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::linux_session::tests::Temp;
    use std::os::unix::fs::symlink;

    #[test]
    fn dropping_the_guard_releases_the_lock_even_with_an_inherited_descriptor() {
        let dir = Temp::new();
        let guard = Directory::lock(&dir.0).unwrap();
        // Model a concurrent process launch between fork and exec.
        let inherited = guard.lock.try_clone().unwrap();
        assert!(matches!(Directory::lock(&dir.0), Err(e) if e.kind() == io::ErrorKind::WouldBlock));
        drop(guard);
        let next = Directory::lock(&dir.0).unwrap();
        drop(inherited);
        assert!(matches!(Directory::lock(&dir.0), Err(e) if e.kind() == io::ErrorKind::WouldBlock));
        drop(next);
    }

    #[test]
    fn encryption_binds_purpose_session_and_key_without_overwriting_an_existing_record() {
        let dir = Temp::new();
        let open = |key: u8| Slot {
            directory: Directory::lock(&dir.0).unwrap(),
            key: LessSafeKey::new(UnboundKey::new(&CHACHA20_POLY1305, &[key; 32]).unwrap()),
        };
        let slot = open(1);
        let id = slot.seed(b"grant").unwrap();
        assert!(slot.seed(b"replacement").is_err());
        assert_eq!(slot.read().unwrap().marker, b"grant");
        assert!(Directory::lock(&dir.0).is_err());
        slot.save(ALERTS, &id, b"reminder", true).unwrap();
        assert!(slot.load(ALERTS, b"different session").is_err());
        fs::copy(dir.0.join(ALERTS), dir.0.join(CAPTURE)).unwrap();
        assert!(slot.load(CAPTURE, &id).is_err());
        drop(slot);
        assert!(open(2).read().is_err());
        let slot = open(1);
        slot.set_sign_out_state(SignOutState::Pending).unwrap();
        assert!(slot.sign_out_state().unwrap() == Some(SignOutState::Pending));
        slot.set_sign_out_state(SignOutState::Acknowledged).unwrap();
        drop(slot);
        let slot = open(1);
        assert!(slot.sign_out_state().unwrap() == Some(SignOutState::Acknowledged));
        slot.finish_sign_out().unwrap();
        assert!(!dir.0.join(SESSION).exists());
        assert!(!dir.0.join(ALERTS).exists());
        assert!(dir.0.join(CAPTURE).exists());
    }

    #[test]
    fn file_reads_reject_links_oversize_and_public_permissions() {
        let dir = Temp::new();
        let file = dir.0.join(CAPTURE);
        let link = dir.0.join(SESSION);
        fs::write(&file, [0; 17]).unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(read_file(&file, 16).is_err());
        symlink(&file, &link).unwrap();
        assert!(read_file(&link, 17).is_err());
        fs::remove_file(&link).unwrap();
        fs::hard_link(&file, &link).unwrap();
        assert!(read_file(&file, 17).is_err());
        fs::remove_file(link).unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(read_file(&file, 17).is_err());
    }
}
