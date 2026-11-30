//! The `.klaxonbak` container: header (magic, version, Argon2 salt +
//! params, GCM nonce) followed by AES-256-GCM ciphertext of a postcard
//! `BackupPayload`. The payload includes the iroh secret key, which can
//! impersonate this device on the sync mesh — hence encryption is not
//! optional. See spec §4.

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::{Algorithm, Argon2, Params, Version};
use serde::{Deserialize, Serialize};
use std::io::Read;

use crate::error::{AppError, AppResult};

const MAGIC: &[u8; 6] = b"KLXBAK";
const CONTAINER_VERSION: u16 = 1;
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 12;
const HEADER_LEN: usize = 6 + 2 + SALT_LEN + 12 + NONCE_LEN;
const MIN_ARCHIVE_LEN: usize = HEADER_LEN + 16; // AES-GCM authentication tag

// Argon2id parameters, recorded in the header so future builds can
// verify old files even if defaults change. 64 MiB, 3 passes, 4 lanes —
// interactive-use tier, ~200ms on desktop, acceptable on phone.
const ARGON_M_KIB: u32 = 64 * 1024;
const ARGON_T: u32 = 3;
const ARGON_P: u32 = 4;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupManifest {
    pub schema_version: i64,
    pub app_version: String,
    pub device_name: String,
    pub created_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupPayload {
    pub manifest: BackupManifest,
    pub db: Vec<u8>,
    pub iroh_secret: Vec<u8>,
}

fn derive_key(passphrase: &str, salt: &[u8], m: u32, t: u32, p: u32) -> AppResult<[u8; 32]> {
    let params = Params::new(m, t, p, Some(32))
        .map_err(|e| AppError::Invalid(format!("argon2 params: {e}")))?;
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut key = [0u8; 32];
    argon
        .hash_password_into(passphrase.as_bytes(), salt, &mut key)
        .map_err(|e| AppError::Invalid(format!("argon2: {e}")))?;
    Ok(key)
}

pub fn seal(payload: &BackupPayload, passphrase: &str) -> AppResult<Vec<u8>> {
    use rand::RngCore;

    if payload.iroh_secret.len() != 32 {
        return Err(AppError::Invalid(
            "backup requires a 32-byte device identity".into(),
        ));
    }
    let mut salt = [0u8; SALT_LEN];
    let mut nonce = [0u8; NONCE_LEN];
    rand::thread_rng().fill_bytes(&mut salt);
    rand::thread_rng().fill_bytes(&mut nonce);

    let key = derive_key(passphrase, &salt, ARGON_M_KIB, ARGON_T, ARGON_P)?;
    let plain = postcard::to_allocvec(payload)
        .map_err(|e| AppError::Invalid(format!("encode payload: {e}")))?;
    let cipher = Aes256Gcm::new((&key).into())
        .encrypt(Nonce::from_slice(&nonce), plain.as_slice())
        .map_err(|_| AppError::Invalid("encryption failed".into()))?;

    let mut out = Vec::with_capacity(HEADER_LEN + cipher.len());
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&CONTAINER_VERSION.to_be_bytes());
    out.extend_from_slice(&salt);
    out.extend_from_slice(&ARGON_M_KIB.to_be_bytes());
    out.extend_from_slice(&ARGON_T.to_be_bytes());
    out.extend_from_slice(&ARGON_P.to_be_bytes());
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&cipher);
    Ok(out)
}

struct SealedBackup<'a> {
    salt: &'a [u8],
    nonce: &'a [u8],
    ciphertext: &'a [u8],
}

fn parse_v1_header(bytes: &[u8]) -> AppResult<SealedBackup<'_>> {
    if bytes.len() < MIN_ARCHIVE_LEN {
        return Err(AppError::Invalid("not a Klaxon backup (too short)".into()));
    }
    if &bytes[..6] != MAGIC {
        return Err(AppError::Invalid("not a Klaxon backup".into()));
    }
    let version = u16::from_be_bytes([bytes[6], bytes[7]]);
    if version > CONTAINER_VERSION {
        return Err(AppError::Invalid(format!(
            "this backup came from a newer Klaxon (container v{version})"
        )));
    }
    if version != 1 {
        return Err(AppError::Invalid(format!(
            "unsupported backup container v{version}"
        )));
    }
    let mut off = 8;
    let salt = &bytes[off..off + SALT_LEN];
    off += SALT_LEN;
    let m = u32::from_be_bytes(bytes[off..off + 4].try_into().unwrap());
    let t = u32::from_be_bytes(bytes[off + 4..off + 8].try_into().unwrap());
    let p = u32::from_be_bytes(bytes[off + 8..off + 12].try_into().unwrap());
    // Every released v1 writer used this profile. Reject other costs before Argon2.
    if (m, t, p) != (ARGON_M_KIB, ARGON_T, ARGON_P) {
        return Err(AppError::Invalid(
            "unsupported backup Argon2 parameters".into(),
        ));
    }
    off += 12;
    let nonce = &bytes[off..off + NONCE_LEN];
    off += NONCE_LEN;

    Ok(SealedBackup {
        salt,
        nonce,
        ciphertext: &bytes[off..],
    })
}

pub fn read_archive(mut reader: impl Read, source: &str) -> AppResult<Vec<u8>> {
    let read_error = |e| AppError::Invalid(format!("read {source}: {e}"));
    let mut bytes = Vec::with_capacity(MIN_ARCHIVE_LEN);
    reader
        .by_ref()
        .take(MIN_ARCHIVE_LEN as u64)
        .read_to_end(&mut bytes)
        .map_err(read_error)?;
    parse_v1_header(&bytes)?;
    reader.read_to_end(&mut bytes).map_err(read_error)?;
    Ok(bytes)
}

pub fn unseal(bytes: &[u8], passphrase: &str) -> AppResult<BackupPayload> {
    let backup = parse_v1_header(bytes)?;
    let key = derive_key(passphrase, backup.salt, ARGON_M_KIB, ARGON_T, ARGON_P)?;
    let plain = Aes256Gcm::new((&key).into())
        .decrypt(Nonce::from_slice(backup.nonce), backup.ciphertext)
        .map_err(|_| {
            AppError::Invalid("wrong passphrase, or the file is damaged".into())
        })?;
    postcard::from_bytes(&plain)
        .map_err(|e| AppError::Invalid(format!("decode payload: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn payload() -> BackupPayload {
        BackupPayload {
            manifest: BackupManifest {
                schema_version: 10,
                app_version: "0.5.1".into(),
                device_name: "TestBox".into(),
                created_ms: 1_234,
            },
            db: vec![1, 2, 3, 4, 5],
            iroh_secret: vec![9; 32],
        }
    }

    #[test]
    fn export_rejects_an_identity_the_restore_cannot_install() {
        let mut data = payload();
        for len in [0, 31, 33] {
            data.iroh_secret = vec![0; len];
            let result = seal(&data, "fixture passphrase");
            assert!(
                matches!(result, Err(AppError::Invalid(ref reason)) if reason.contains("32-byte device identity")),
                "expected an identity error for {len} bytes"
            );
        }
    }

    #[test]
    fn seal_unseal_roundtrips() {
        let sealed = seal(&payload(), "correct horse").unwrap();
        assert_eq!(&sealed[..6], b"KLXBAK");
        let back = unseal(&sealed, "correct horse").unwrap();
        assert_eq!(back.db, vec![1, 2, 3, 4, 5]);
        assert_eq!(back.iroh_secret, vec![9; 32]);
        assert_eq!(back.manifest.device_name, "TestBox");
    }

    #[test]
    fn wrong_passphrase_fails_cleanly() {
        let sealed = seal(&payload(), "correct horse").unwrap();
        let err = unseal(&sealed, "battery staple");
        assert!(matches!(err, Err(AppError::Invalid(reason))
            if reason == "wrong passphrase, or the file is damaged"));
    }

    #[test]
    fn a_flipped_bit_is_detected() {
        let mut sealed = seal(&payload(), "pw").unwrap();
        let last = sealed.len() - 1;
        sealed[last] ^= 0x01;
        assert!(unseal(&sealed, "pw").is_err(), "GCM must reject tampering");
    }

    // Synthetic v0.5.2-format archive made with argon2-cffi and AESGCM.
    // Salt 00..0f, nonce 10..1b, manually encoded postcard payload.
    fn v1_fixture() -> Vec<u8> {
        hex::decode(concat!(
            "4b4c5842414b0001000102030405060708090a0b0c0d0e0f",
            "000100000000000300000004101112131415161718191a1b",
            "1031faba44c97a64d34cc82f5a8b756bce6ed8c2bc9b40c78f95bbbef454070f",
            "2bb32e9a7ae5b0cfc577742b3ccabc4acba693d2ad924a0b3c94c7e034f4a78f",
            "b09bd0cc99555442",
        ))
        .unwrap()
    }

    #[test]
    fn reads_historical_v1_profile() {
        let bytes = read_archive(v1_fixture().as_slice(), "backup").unwrap();
        let restored = unseal(&bytes, "compatibility fixture").unwrap();
        assert_eq!(restored.manifest.schema_version, 10);
        assert_eq!(restored.manifest.app_version, "0.5.2");
        assert_eq!(restored.manifest.device_name, "TestBox");
        assert_eq!(restored.manifest.created_ms, 1_234);
        assert_eq!(restored.db, [1, 2, 3, 4, 5]);
        assert_eq!(restored.iroh_secret, [9; 32]);
    }

    #[test]
    fn archive_reader_stops_at_the_minimum_prefix_for_an_unsupported_profile() {
        let mut archive = v1_fixture();
        archive[28..32].copy_from_slice(&2u32.to_be_bytes());
        let mut reader = std::io::Cursor::new(&archive);
        let result = read_archive(&mut reader, "backup");
        assert!(matches!(result, Err(AppError::Invalid(reason))
            if reason == "unsupported backup Argon2 parameters"));
        assert_eq!(reader.position(), 64);
    }

    #[test]
    fn validates_v1_header_before_derivation() {
        let fixture = v1_fixture();
        assert!(parse_v1_header(&fixture).is_ok());
        let cases: &[(&str, usize, &[u8])] = &[
            ("magic", 0, b"X"),
            ("version zero", 6, &0u16.to_be_bytes()),
            ("future version", 6, &2u16.to_be_bytes()),
            ("lower memory", 24, &32_768u32.to_be_bytes()),
            ("higher memory", 24, &65_537u32.to_be_bytes()),
            ("fewer passes", 28, &2u32.to_be_bytes()),
            ("more passes", 28, &4u32.to_be_bytes()),
            ("fewer lanes", 32, &3u32.to_be_bytes()),
            ("more lanes", 32, &5u32.to_be_bytes()),
        ];
        for &(name, offset, value) in cases {
            let mut changed = fixture.clone();
            changed[offset..offset + value.len()].copy_from_slice(value);
            assert!(parse_v1_header(&changed).is_err(), "{name}");
        }
        for len in [0, 7, 47, 48, 63] {
            assert!(parse_v1_header(&fixture[..len]).is_err(), "{len} bytes");
        }
    }
}
