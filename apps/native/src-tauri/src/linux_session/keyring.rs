//! The only persistently stored copy of the encryption key lives in Secret Service.
//! The on-disk reference is random and public. A lost or locked keyring must never
//! cause a replacement key to be written over an existing one.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::rand::{SecureRandom, SystemRandom};
use std::{
    ffi::{c_char, c_int, c_void, CStr, CString},
    io, ptr,
};
use zeroize::Zeroizing;

pub(super) type Reference = [u8; 16];
type Key = Zeroizing<[u8; 32]>;

pub(super) fn random<const N: usize>() -> io::Result<[u8; N]> {
    let mut bytes = [0; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| unavailable())?;
    Ok(bytes)
}

fn unavailable() -> io::Error {
    io::Error::other("protected storage unavailable")
}

// Link to the stable runtime SONAME, including on systems without the -dev symlink.
// No helper process, shell, argv, or environment variable receives the key.
#[link(name = "libsecret-1.so.0", kind = "dylib", modifiers = "+verbatim")]
unsafe extern "C" {
    fn secret_schema_new(name: *const c_char, flags: c_int, ...) -> *mut c_void;
    fn secret_schema_unref(schema: *mut c_void);
    fn secret_password_store_sync(
        schema: *const c_void,
        collection: *const c_char,
        label: *const c_char,
        password: *const c_char,
        cancellable: *mut c_void,
        error: *mut *mut c_void,
        ...
    ) -> c_int;
    fn secret_password_lookup_sync(
        schema: *const c_void,
        cancellable: *mut c_void,
        error: *mut *mut c_void,
        ...
    ) -> *mut c_char;
    fn secret_password_free(password: *mut c_char);
}

struct Item {
    schema: *mut c_void,
    reference: CString,
}

const ATTRIBUTE: &CStr = c"profile";
const END: *const c_char = ptr::null();

impl Item {
    fn new(id: &Reference) -> io::Result<Self> {
        let reference = CString::new(URL_SAFE_NO_PAD.encode(id)).map_err(|_| unavailable())?;
        // SECRET_SCHEMA_NONE and one SECRET_SCHEMA_ATTRIBUTE_STRING, NULL terminated.
        let schema = unsafe {
            secret_schema_new(
                c"com.klaxon.planner.ProfileKey".as_ptr(),
                0,
                ATTRIBUTE.as_ptr(),
                0_i32,
                END,
            )
        };
        if schema.is_null() {
            return Err(unavailable());
        }
        Ok(Self { schema, reference })
    }

    fn load(&self) -> io::Result<Key> {
        // The schema and both NUL-terminated attribute strings outlive the call.
        // NULL means missing, failed, or cancelled. All three fail closed.
        let password = unsafe {
            secret_password_lookup_sync(
                self.schema,
                ptr::null_mut(),
                ptr::null_mut(),
                ATTRIBUTE.as_ptr(),
                self.reference.as_ptr(),
                END,
            )
        };
        if password.is_null() {
            return Err(unavailable());
        }
        let mut key = Zeroizing::new([0; 32]);
        // libsecret owns the allocation. Decode before securely freeing it, including
        // on invalid base64 or a secret of the wrong length.
        let result = unsafe {
            let decoded =
                URL_SAFE_NO_PAD.decode_slice(CStr::from_ptr(password).to_bytes(), &mut *key);
            secret_password_free(password);
            decoded
        };
        if result != Ok(key.len()) {
            return Err(unavailable());
        }
        Ok(key)
    }
}

impl Drop for Item {
    fn drop(&mut self) {
        // Item owns one reference from secret_schema_new.
        unsafe { secret_schema_unref(self.schema) }
    }
}

pub(super) fn load(id: &Reference) -> io::Result<Key> {
    Item::new(id)?.load()
}

pub(super) fn create() -> io::Result<(Reference, Key)> {
    let id = random()?;
    let item = Item::new(&id)?;
    let key: Key = Zeroizing::new(random()?);
    let mut password = Zeroizing::new([0_u8; 44]);
    URL_SAFE_NO_PAD
        .encode_slice(&*key, &mut password[..43])
        .map_err(|_| unavailable())?;
    // 32 bytes encode as 43 base64url characters followed by NUL. Use the default
    // persistent collection, and verify retrieval before publishing the reference.
    let stored = unsafe {
        secret_password_store_sync(
            item.schema,
            c"default".as_ptr(),
            c"Klaxon Planner local data".as_ptr(),
            password.as_ptr().cast(),
            ptr::null_mut(),
            ptr::null_mut(),
            ATTRIBUTE.as_ptr(),
            item.reference.as_ptr(),
            END,
        )
    };
    if stored == 0 || item.load()? != key {
        return Err(unavailable());
    }
    Ok((id, key))
}
