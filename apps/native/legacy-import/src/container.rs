//! Open a Klaxon 1 `.klaxonbak` container and find the SQLite image inside it.
//!
//! The layout is the one `src-tauri/src/backup/container.rs` writes: a 60-byte header (`KLXBAK`,
//! version 1, Argon2 salt, the three Argon2 costs, AES-GCM nonce), then AES-256-GCM ciphertext with
//! its tag. The plaintext is the postcard encoding of the backup manifest, the database image and
//! the device identity. Only the manifest's schema version and the database are used here.

use aes_gcm::aead::{AeadInPlace, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce, Tag};
use argon2::{Algorithm, Argon2, Params, Version};
use std::ops::Range;
use zeroize::Zeroizing;

use crate::ErrorKind;

const MAGIC: &[u8; 6] = b"KLXBAK";
const CONTAINER_VERSION: u16 = 1;
const SALT: Range<usize> = 8..24;
const COSTS: Range<usize> = 24..36;
const NONCE: Range<usize> = 36..48;
const HEADER_LEN: usize = 48;
const TAG_LEN: usize = 16;
/// The smallest file `seal` can write: a header and the authentication tag of an empty payload.
pub const MIN_ARCHIVE_LEN: usize = HEADER_LEN + TAG_LEN;

// Every released Klaxon 1 used this Argon2id profile: 64 MiB, three passes, four lanes.
const ARGON_M_KIB: u32 = 64 * 1024;
const ARGON_T: u32 = 3;
const ARGON_P: u32 = 4;

const SQLITE_MAGIC: &[u8; 16] = b"SQLite format 3\0";
const IDENTITY_LEN: usize = 32;

/// A decrypted backup. Its memory is wiped when it is dropped, because the plaintext also holds
/// the device identity that Klaxon 1 uses on its sync mesh.
pub(crate) struct OpenedBackup {
    plaintext: Zeroizing<Vec<u8>>,
    database: Range<usize>,
    pub(crate) schema_version: i64,
}

impl OpenedBackup {
    /// The database image, which the reader may adjust in place.
    pub(crate) fn database_mut(&mut self) -> &mut [u8] {
        &mut self.plaintext[self.database.clone()]
    }
}

/// Check the header without deriving a key.
pub fn check_header(archive: &[u8]) -> Result<(), ErrorKind> {
    if archive.len() < MIN_ARCHIVE_LEN || &archive[..6] != MAGIC {
        return Err(ErrorKind::NotABackup);
    }
    if u16::from_be_bytes([archive[6], archive[7]]) != CONTAINER_VERSION {
        return Err(ErrorKind::UnsupportedContainer);
    }
    let cost = |index: usize| {
        let at = COSTS.start + index * 4;
        u32::from_be_bytes(archive[at..at + 4].try_into().expect("four bytes"))
    };
    // Refuse other costs before running Argon2 with them.
    if (cost(0), cost(1), cost(2)) != (ARGON_M_KIB, ARGON_T, ARGON_P) {
        return Err(ErrorKind::UnsupportedKeyDerivation);
    }
    Ok(())
}

fn derive_key(passphrase: &str, salt: &[u8]) -> Result<Zeroizing<[u8; 32]>, ErrorKind> {
    let params = Params::new(ARGON_M_KIB, ARGON_T, ARGON_P, Some(32))
        .map_err(|_| ErrorKind::KeyDerivationFailed)?;
    let mut key = Zeroizing::new([0u8; 32]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(passphrase.as_bytes(), salt, key.as_mut())
        .map_err(|_| ErrorKind::KeyDerivationFailed)?;
    Ok(key)
}

/// Decrypt the archive in its own buffer and locate the database image.
pub(crate) fn open(mut archive: Vec<u8>, passphrase: &str) -> Result<OpenedBackup, ErrorKind> {
    check_header(&archive)?;
    let key = derive_key(passphrase, &archive[SALT])?;
    let cipher = Aes256Gcm::new(key.as_ref().into());
    let nonce = *Nonce::from_slice(&archive[NONCE]);
    let tag_at = archive.len() - TAG_LEN;
    let tag = *Tag::from_slice(&archive[tag_at..]);
    if cipher
        .decrypt_in_place_detached(&nonce, b"", &mut archive[HEADER_LEN..tag_at], &tag)
        .is_err()
    {
        return Err(ErrorKind::WrongPassphraseOrDamaged);
    }
    drop(cipher);
    drop(key);
    archive.truncate(tag_at);
    // From here the buffer holds plaintext, so every exit wipes it.
    let plaintext = Zeroizing::new(archive);
    let payload = Payload::read(&plaintext[HEADER_LEN..]).ok_or(ErrorKind::DamagedPayload)?;
    // The same three checks as Klaxon 1's migration reader, in its order.
    if payload.identity.len() != IDENTITY_LEN {
        return Err(ErrorKind::DamagedPayload);
    }
    if !plaintext[HEADER_LEN..][payload.database.clone()].starts_with(SQLITE_MAGIC) {
        return Err(ErrorKind::NotSqlite);
    }
    if !matches!(payload.schema_version, 16 | 17) {
        return Err(ErrorKind::UnsupportedSchema);
    }
    let database = HEADER_LEN + payload.database.start..HEADER_LEN + payload.database.end;
    Ok(OpenedBackup {
        plaintext,
        database,
        schema_version: payload.schema_version,
    })
}

/// Positions inside the postcard encoding of Klaxon 1's `BackupPayload`.
struct Payload {
    schema_version: i64,
    database: Range<usize>,
    identity: Range<usize>,
}

impl Payload {
    fn read(bytes: &[u8]) -> Option<Payload> {
        let mut at = 0;
        // manifest: schema_version, app_version, device_name, created_ms
        let schema_version = signed(bytes, &mut at)?;
        let _app_version = text(bytes, &mut at)?;
        let _device_name = text(bytes, &mut at)?;
        let _created_ms = signed(bytes, &mut at)?;
        let database = sequence(bytes, &mut at)?;
        let identity = sequence(bytes, &mut at)?;
        // Like postcard's `from_bytes`, bytes after the last field are not an error.
        Some(Payload {
            schema_version,
            database,
            identity,
        })
    }
}

/// A postcard varint: seven bits per byte, least significant group first, at most ten bytes.
fn varint(bytes: &[u8], at: &mut usize) -> Option<u64> {
    let mut value = 0u64;
    for index in 0..10 {
        let byte = *bytes.get(*at)?;
        *at += 1;
        let group = u64::from(byte & 0x7f);
        // The tenth byte can only supply the top bit of a 64-bit value.
        if index == 9 && group > 1 {
            return None;
        }
        value |= group << (7 * index);
        if byte & 0x80 == 0 {
            return Some(value);
        }
    }
    None
}

fn signed(bytes: &[u8], at: &mut usize) -> Option<i64> {
    let zigzag = varint(bytes, at)?;
    Some((zigzag >> 1) as i64 ^ -((zigzag & 1) as i64))
}

fn sequence(bytes: &[u8], at: &mut usize) -> Option<Range<usize>> {
    let len = usize::try_from(varint(bytes, at)?).ok()?;
    let end = at.checked_add(len).filter(|end| *end <= bytes.len())?;
    let range = *at..end;
    *at = end;
    Some(range)
}

fn text(bytes: &[u8], at: &mut usize) -> Option<Range<usize>> {
    let range = sequence(bytes, at)?;
    std::str::from_utf8(&bytes[range.clone()]).ok()?;
    Some(range)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Klaxon 1's own compatibility vector (src-tauri/src/backup/container.rs): a v0.5.2-format archive made
    // with argon2-cffi and AESGCM. Salt 00..0f, nonce 10..1b, schema 10, database bytes 1 to 5, identity 32 nines.
    pub(crate) fn v1_fixture() -> Vec<u8> {
        let text = concat!(
            "4b4c5842414b0001000102030405060708090a0b0c0d0e0f",
            "000100000000000300000004101112131415161718191a1b",
            "1031faba44c97a64d34cc82f5a8b756bce6ed8c2bc9b40c78f95bbbef454070f",
            "2bb32e9a7ae5b0cfc577742b3ccabc4acba693d2ad924a0b3c94c7e034f4a78f",
            "b09bd0cc99555442",
        );
        (0..text.len())
            .step_by(2)
            .map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap())
            .collect()
    }

    /// Decrypt without the payload checks, to inspect the known-answer plaintext.
    fn decrypt(mut archive: Vec<u8>, passphrase: &str) -> Option<Vec<u8>> {
        check_header(&archive).ok()?;
        let key = derive_key(passphrase, &archive[SALT]).ok()?;
        let nonce = *Nonce::from_slice(&archive[NONCE]);
        let tag_at = archive.len() - TAG_LEN;
        let tag = *Tag::from_slice(&archive[tag_at..]);
        Aes256Gcm::new(key.as_ref().into())
            .decrypt_in_place_detached(&nonce, b"", &mut archive[HEADER_LEN..tag_at], &tag)
            .ok()?;
        Some(archive[HEADER_LEN..tag_at].to_vec())
    }

    #[test]
    fn reads_the_historical_known_answer_archive() {
        let plain = decrypt(v1_fixture(), "compatibility fixture").expect("authenticated");
        let payload = Payload::read(&plain).expect("payload");
        assert_eq!(payload.schema_version, 10);
        assert_eq!(&plain[payload.database.clone()], [1, 2, 3, 4, 5]);
        assert_eq!(&plain[payload.identity.clone()], [9; 32]);
        let mut at = 0;
        assert_eq!(signed(&plain, &mut at), Some(10));
        assert_eq!(&plain[text(&plain, &mut at).unwrap()], b"0.5.2");
        assert_eq!(&plain[text(&plain, &mut at).unwrap()], b"TestBox");
        assert_eq!(signed(&plain, &mut at), Some(1_234));
        // The vector's five-byte database is not SQLite, which is the first failed payload check here.
        assert!(matches!(
            open(v1_fixture(), "compatibility fixture"),
            Err(ErrorKind::NotSqlite)
        ));
    }

    #[test]
    fn a_wrong_passphrase_or_a_changed_byte_fails_authentication() {
        assert!(matches!(
            open(v1_fixture(), "compatibility fixtur"),
            Err(ErrorKind::WrongPassphraseOrDamaged)
        ));
        assert!(matches!(
            open(v1_fixture(), ""),
            Err(ErrorKind::WrongPassphraseOrDamaged)
        ));
        let fixture = v1_fixture();
        for at in [8, 23, 36, 47, 48, fixture.len() - 17, fixture.len() - 1] {
            let mut changed = fixture.clone();
            changed[at] ^= 1;
            assert!(
                matches!(
                    open(changed, "compatibility fixture"),
                    Err(ErrorKind::WrongPassphraseOrDamaged)
                ),
                "byte {at}"
            );
        }
        let mut longer = fixture.clone();
        longer.push(0);
        assert!(matches!(
            open(longer, "compatibility fixture"),
            Err(ErrorKind::WrongPassphraseOrDamaged)
        ));
    }

    #[test]
    fn validates_the_header_before_deriving_a_key() {
        let fixture = v1_fixture();
        assert_eq!(check_header(&fixture), Ok(()));
        let cases: &[(&str, usize, &[u8], ErrorKind)] = &[
            ("magic", 0, b"X", ErrorKind::NotABackup),
            (
                "version zero",
                6,
                &0u16.to_be_bytes(),
                ErrorKind::UnsupportedContainer,
            ),
            (
                "future version",
                6,
                &2u16.to_be_bytes(),
                ErrorKind::UnsupportedContainer,
            ),
            (
                "lower memory",
                24,
                &32_768u32.to_be_bytes(),
                ErrorKind::UnsupportedKeyDerivation,
            ),
            (
                "higher memory",
                24,
                &65_537u32.to_be_bytes(),
                ErrorKind::UnsupportedKeyDerivation,
            ),
            (
                "fewer passes",
                28,
                &2u32.to_be_bytes(),
                ErrorKind::UnsupportedKeyDerivation,
            ),
            (
                "more passes",
                28,
                &4u32.to_be_bytes(),
                ErrorKind::UnsupportedKeyDerivation,
            ),
            (
                "fewer lanes",
                32,
                &3u32.to_be_bytes(),
                ErrorKind::UnsupportedKeyDerivation,
            ),
            (
                "more lanes",
                32,
                &5u32.to_be_bytes(),
                ErrorKind::UnsupportedKeyDerivation,
            ),
        ];
        for (name, offset, value, expected) in cases {
            let mut changed = fixture.clone();
            changed[*offset..*offset + value.len()].copy_from_slice(value);
            assert_eq!(check_header(&changed), Err(*expected), "{name}");
            // The passphrase is right, so only the header check can have refused these.
            assert_eq!(
                open(changed, "compatibility fixture").err(),
                Some(*expected),
                "{name}"
            );
        }
        for len in [0, 7, 47, 48, 63] {
            assert_eq!(
                check_header(&fixture[..len]),
                Err(ErrorKind::NotABackup),
                "{len} bytes"
            );
        }
    }

    #[test]
    fn varints_match_postcard() {
        let read = |bytes: &[u8]| varint(bytes, &mut 0);
        assert_eq!(read(&[0]), Some(0));
        assert_eq!(read(&[0x7f]), Some(127));
        assert_eq!(read(&[0x80, 0x01]), Some(128));
        assert_eq!(
            read(&[0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]),
            Some(u64::MAX)
        );
        assert_eq!(
            read(&[0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02]),
            None
        );
        assert_eq!(read(&[0x80; 10]), None);
        assert_eq!(read(&[0x80]), None);
        assert_eq!(read(&[]), None);
        let zigzag = |bytes: &[u8]| signed(bytes, &mut 0);
        assert_eq!(zigzag(&[0]), Some(0));
        assert_eq!(zigzag(&[1]), Some(-1));
        assert_eq!(zigzag(&[2]), Some(1));
        assert_eq!(zigzag(&[0x22]), Some(17));
        assert_eq!(
            zigzag(&[0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]),
            Some(i64::MIN)
        );
        assert_eq!(sequence(&[3, 1, 2], &mut 0), None);
        assert_eq!(text(&[2, 0xff, 0xfe], &mut 0), None);
    }
}
