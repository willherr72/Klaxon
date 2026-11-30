use std::{fs, io, io::Write, path::Path};

pub(super) fn publish(path: &Path, sealed: &[u8]) -> io::Result<()> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let mut staged = tempfile::NamedTempFile::new_in(parent)?;
    // A replace-by-rename must still respect the selected file's write access.
    let overwrite = match fs::OpenOptions::new().write(true).open(path) {
        Ok(previous) => {
            copy_permissions(&previous, &staged)?;
            true
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => false,
        Err(e) => return Err(e),
    };
    staged.write_all(sealed)?;
    staged.as_file().sync_all()?;
    let staged = staged.into_temp_path(); // close before publishing
    if overwrite {
        staged.persist(path)?;
    } else {
        staged.persist_noclobber(path)?;
    }
    Ok(())
}

#[cfg(windows)]
fn copy_permissions(previous: &fs::File, staged: &tempfile::NamedTempFile) -> io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows::core::HSTRING;
    use windows::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, HANDLE};
    use windows::Win32::Security::{
        GetKernelObjectSecurity, GetSecurityDescriptorControl, SetFileSecurityW,
        SetSecurityDescriptorControl, DACL_SECURITY_INFORMATION,
        PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, SE_DACL_AUTO_INHERITED,
        SE_DACL_AUTO_INHERIT_REQ, SE_DACL_PROTECTED,
    };

    // A new file normally inherits the directory's ACL. Apply the destination's
    // DACL to the empty staging file before putting any ciphertext in it.
    let handle = HANDLE(previous.as_raw_handle());
    let mut size = 0;
    unsafe {
        match GetKernelObjectSecurity(handle, DACL_SECURITY_INFORMATION.0, None, 0, &mut size) {
            Err(e) if e.code() == ERROR_INSUFFICIENT_BUFFER.to_hresult() => {}
            result => return result.map_err(Into::into),
        }
        let mut buffer = vec![0u32; (size as usize).div_ceil(4)];
        let descriptor = PSECURITY_DESCRIPTOR(buffer.as_mut_ptr().cast());
        GetKernelObjectSecurity(
            handle,
            DACL_SECURITY_INFORMATION.0,
            Some(descriptor),
            size,
            &mut size,
        )?;
        let mut control = 0;
        let mut revision = 0;
        GetSecurityDescriptorControl(descriptor, &mut control, &mut revision)?;
        // Windows retains the auto-inheritance flag when the corresponding
        // inheritance request accompanies an already auto-inherited DACL.
        if control & SE_DACL_AUTO_INHERITED.0 != 0 {
            SetSecurityDescriptorControl(
                descriptor,
                SE_DACL_AUTO_INHERIT_REQ,
                SE_DACL_AUTO_INHERIT_REQ,
            )?;
        }
        let mut flags = DACL_SECURITY_INFORMATION;
        if control & SE_DACL_PROTECTED.0 != 0 {
            flags |= PROTECTED_DACL_SECURITY_INFORMATION;
        }
        SetFileSecurityW(&HSTRING::from(staged.path()), flags, descriptor).ok()?;
    }
    Ok(())
}

#[cfg(not(windows))]
fn copy_permissions(previous: &fs::File, staged: &tempfile::NamedTempFile) -> io::Result<()> {
    staged
        .as_file()
        .set_permissions(previous.metadata()?.permissions())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backup::container::{seal, unseal, BackupManifest, BackupPayload};

    const PASSPHRASE: &str = "synthetic export regression";

    fn archive(label: &str) -> Vec<u8> {
        let payload = BackupPayload {
            manifest: BackupManifest {
                schema_version: 1,
                app_version: "fixture".into(),
                device_name: label.into(),
                created_ms: 1,
            },
            db: label.as_bytes().to_vec(),
            iroh_secret: vec![7; 32],
        };
        seal(&payload, PASSPHRASE).unwrap()
    }

    #[cfg(windows)]
    #[test]
    fn failed_overwrite_preserves_the_decryptable_archive() {
        use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
        use windows::Win32::{
            Foundation::HANDLE,
            Storage::FileSystem::{LockFile, FILE_SHARE_READ, FILE_SHARE_WRITE},
        };

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("export.klaxonbak");
        let old = archive("original");
        let new = archive("replacement");
        fs::write(&path, &old).unwrap();
        assert_eq!(
            unseal(&fs::read(&path).unwrap(), PASSPHRASE).unwrap().db,
            b"original"
        );

        // Allow a second handle to open and truncate, deny writes to the
        // locked range, and deny replacement until the handle is closed.
        let holder = fs::OpenOptions::new()
            .read(true)
            .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE).0)
            .open(&path)
            .unwrap();
        unsafe { LockFile(HANDLE(holder.as_raw_handle()), 0, 0, 1, 0) }.unwrap();
        let result = publish(&path, &new);
        drop(holder);

        result.unwrap_err();
        let retained = fs::read(&path).unwrap();
        assert_eq!(retained.len(), old.len());
        assert_eq!(retained, old);
        assert_eq!(unseal(&retained, PASSPHRASE).unwrap().db, b"original");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn publishes_a_first_archive_and_a_decryptable_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("export.klaxonbak");
        for label in ["first", "replacement"] {
            let sealed = archive(label);
            publish(&path, &sealed).unwrap();
            let saved = fs::read(&path).unwrap();
            assert_eq!(saved, sealed);
            assert_eq!(unseal(&saved, PASSPHRASE).unwrap().db, label.as_bytes());
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        }
    }

    #[cfg(windows)]
    #[test]
    fn overwrite_preserves_windows_dacls_and_respects_readonly() {
        use std::process::Command;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("export.klaxonbak");
        let acl = dir.path().join("acl.txt");
        fs::write(&path, b"first").unwrap();
        let icacls = |args: &[&str]| {
            let output = Command::new("icacls.exe")
                .current_dir(dir.path())
                .arg("export.klaxonbak")
                .args(args)
                .output()
                .unwrap();
            assert!(output.status.success(), "{output:?}");
        };
        let saved_dacl = || {
            icacls(&["/save", "acl.txt"]);
            fs::read(&acl).unwrap()
        };
        let inherited = saved_dacl();
        publish(&path, b"second").unwrap();
        assert!(saved_dacl() == inherited, "inherited DACL changed");

        // Convert the directory's inherited rules into a protected file DACL.
        icacls(&["/inheritance:d"]);
        let protected = saved_dacl();
        publish(&path, b"third").unwrap();
        assert!(saved_dacl() == protected, "protected DACL changed");

        let writable = fs::metadata(&path).unwrap().permissions();
        let mut readonly = writable.clone();
        readonly.set_readonly(true);
        fs::set_permissions(&path, readonly).unwrap();
        let denied = publish(&path, b"fourth");
        fs::set_permissions(&path, writable).unwrap();
        assert_eq!(denied.unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(fs::read(path).unwrap(), b"third");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }
}
