use super::channel::Update;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::Path,
};

fn is_plain(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes()
            & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
            != 0
        {
            return false;
        }
    }
    !metadata.is_symlink()
}

fn prepare(dir: &Path) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    if !is_plain(&dir.symlink_metadata()?) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    // This cache is private to the updater. Keep only the current download.
    for item in fs::read_dir(dir)? {
        let entry = item?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let installer = (name.starts_with("Klaxon_") && name.ends_with("_x64-setup.exe"))
            || (name.starts_with("klaxon-planner-") && name.ends_with("-x86_64.pkg.tar.zst"))
            || (name.starts_with("Klaxon_Planner_") && name.ends_with("_amd64.AppImage"))
            || (name.starts_with("klaxon-") && name.ends_with("-arm64.apk"));
        if (name == "download.part" || installer) && entry.file_type()?.is_file() {
            fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

pub(super) async fn save(
    dir: &Path,
    update: &Update,
    mut response: reqwest::Response,
) -> Result<(), &'static str> {
    prepare(dir).map_err(|_| "storage")?;
    let partial = dir.join("download.part");
    let mut output = File::create_new(&partial).map_err(|_| "storage")?;
    let result = async {
        let mut sha = Sha256::new();
        let mut remaining = update.size;
        while let Some(chunk) = response.chunk().await.map_err(|_| "network")? {
            remaining = remaining.checked_sub(chunk.len() as u64).ok_or("verify")?;
            sha.update(&chunk);
            output.write_all(&chunk).map_err(|_| "storage")?;
        }
        if remaining != 0 || format!("{:x}", sha.finalize()) != update.sha256 {
            return Err("verify");
        }
        output.sync_all().map_err(|_| "storage")
    }
    .await;
    drop(output);
    let result =
        result.and_then(|()| fs::rename(&partial, dir.join(&update.file)).map_err(|_| "storage"));
    if result.is_err() {
        let _ = fs::remove_file(partial);
    }
    result
}

// Keep the verified handle open through CreateProcess so another writer
// cannot replace the Windows installer between checking and launching it.
pub(super) fn verify(path: &Path, update: &Update) -> Result<File, &'static str> {
    let mut file = open(path, update)?;
    verify_contents(&mut file, update)?;
    Ok(file)
}

pub(super) fn open(path: &Path, update: &Update) -> Result<File, &'static str> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ);
    }
    let metadata = path.symlink_metadata().map_err(|_| "changed")?;
    if !metadata.is_file() || !is_plain(&metadata) || metadata.len() != update.size {
        return Err("verify");
    }
    options.open(path).map_err(|_| "storage")
}

pub(super) fn verify_contents(file: &mut File, update: &Update) -> Result<(), &'static str> {
    let mut sha = Sha256::new();
    let length = io::copy(file, &mut sha).map_err(|_| "storage")?;
    if length != update.size || format!("{:x}", sha.finalize()) != update.sha256 {
        return Err("verify");
    }
    Ok(())
}
