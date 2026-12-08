// SPDX-License-Identifier: MIT OR Apache-2.0
//! File access for the UI: open and save dialogs, reading chosen files and writing saved ones.
//!
//! The UI may only read or write paths the user chose: in an open or save dialog, by dropping a file on the
//! window, from Finder/the Dock, or on the command line. Every such path is granted here; anything else is
//! refused. Writes go to a temporary file next to the target, which replaces the target only when the write
//! completes (an interrupted save never leaves a half-written file).

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

type Res<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// Paths the user granted, and saves in progress.
#[derive(Default)]
pub struct FileAccess {
    granted: Mutex<HashSet<PathBuf>>,
    writes: Mutex<HashMap<u64, PendingWrite>>,
    next: AtomicU64,
}

struct PendingWrite {
    file: File,
    tmp: PathBuf,
    target: PathBuf,
}

fn key(p: &Path) -> PathBuf {
    // canonicalize the directory (the file may not exist yet), keep the file name
    let dir = p.parent().and_then(|d| fs::canonicalize(d).ok());
    match (dir, p.file_name()) {
        (Some(d), Some(n)) => d.join(n),
        _ => p.to_path_buf(),
    }
}

impl FileAccess {
    /// Allows the UI to read and write `p`.
    pub fn grant(&self, p: &Path) {
        if let Ok(mut g) = self.granted.lock() {
            g.insert(key(p));
        }
    }

    /// The path, if the user granted it.
    pub fn check(&self, p: &str) -> Res<PathBuf> {
        let path = PathBuf::from(p);
        let ok = self.granted.lock().map_err(err)?.contains(&key(&path));
        if ok {
            Ok(path)
        } else {
            Err("this file wasn't chosen in Kanakku; open it from File › Open".into())
        }
    }
}

/// Grants `p` through the app's shared [`FileAccess`].
pub fn grant(app: &AppHandle, p: &Path) {
    app.state::<FileAccess>().grant(p);
}

fn picked(app: &AppHandle, p: Option<tauri_plugin_dialog::FilePath>) -> Option<String> {
    let path = p.and_then(|p| p.into_path().ok())?;
    grant(app, &path);
    Some(path.display().to_string())
}

/// Open panel for delimited text (Import Large File).
#[tauri::command]
pub async fn native_pick_file(app: AppHandle) -> Option<String> {
    let p = app.dialog().file().add_filter("Delimited text", &["csv", "tsv", "txt"]).blocking_pick_file();
    picked(&app, p)
}

/// Open panel for anything the app opens.
#[tauri::command]
pub async fn native_pick_any(app: AppHandle) -> Option<String> {
    let p = app
        .dialog()
        .file()
        .add_filter("Spreadsheets and text", &["xlsx", "xlsm", "ods", "csv", "tsv", "txt", "json", "osheet"])
        .blocking_pick_file();
    picked(&app, p)
}

/// Save panel. `filters` is `[[description, [extensions...]], ...]`. Returns the chosen path (granted).
#[tauri::command]
pub async fn native_save_dialog(
    app: AppHandle,
    suggested: String,
    filters: Vec<(String, Vec<String>)>,
) -> Option<String> {
    let mut d = app.dialog().file().set_file_name(&suggested);
    for (name, exts) in &filters {
        let e: Vec<&str> = exts.iter().map(|x| x.trim_start_matches('.')).collect();
        if !e.is_empty() {
            d = d.add_filter(name, &e);
        }
    }
    picked(&app, d.blocking_save_file())
}

/// Size of a granted file.
#[tauri::command]
pub async fn native_file_size(files: State<'_, FileAccess>, path: String) -> Res<u64> {
    let p = files.check(&path)?;
    fs::metadata(p).map(|m| m.len()).map_err(err)
}

/// Bytes of a granted file (regular-sized workbooks; large text goes through the import).
#[tauri::command]
pub async fn native_read_file(files: State<'_, FileAccess>, path: String) -> Res<tauri::ipc::Response> {
    Ok(tauri::ipc::Response::new(read_granted(&files, &path)?))
}

fn tmp_for(target: &Path) -> PathBuf {
    let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    target.with_file_name(format!(".{name}.kanakku-saving-{}", std::process::id()))
}

/// Writes `bytes` to a path that already passed [`FileAccess::check`], the way `native_write_*` do: into a
/// temporary file next to it, flushed to disk, which then replaces the target.
///
/// # Errors
/// When the file can't be written; the target is then left as it was.
pub fn write_atomic(target: &Path, bytes: &[u8]) -> Res<()> {
    let tmp = tmp_for(target);
    let mut file = File::create(&tmp).map_err(|e| format!("can't write to {}: {e}", target.display()))?;
    let done = file.write_all(bytes).and_then(|()| file.sync_all()).and_then(|()| fs::rename(&tmp, target));
    if let Err(e) = done {
        let _ = fs::remove_file(&tmp);
        return Err(format!("can't save {}: {e}", target.display()));
    }
    Ok(())
}

/// Bytes of a granted file, up to the size a regular workbook may have.
///
/// # Errors
/// When the path wasn't granted, is too large, or can't be read.
pub fn read_granted(files: &FileAccess, path: &str) -> Res<Vec<u8>> {
    let p = files.check(path)?;
    if fs::metadata(&p).map_err(err)?.len() > READ_LIMIT {
        return Err("this file is too large to open as a regular workbook".into());
    }
    fs::read(&p).map_err(err)
}

const READ_LIMIT: u64 = 1 << 30;

/// Starts writing a granted file; returns a token for chunks and close.
#[tauri::command]
pub fn native_write_open(files: State<'_, FileAccess>, path: String) -> Res<u64> {
    let target = files.check(&path)?;
    let tmp = tmp_for(&target);
    let file = File::create(&tmp).map_err(|e| format!("can't write to {}: {e}", target.display()))?;
    let token = files.next.fetch_add(1, Ordering::Relaxed) + 1;
    files.writes.lock().map_err(err)?.insert(token, PendingWrite { file, tmp, target });
    Ok(token)
}

/// Appends the raw request body to the write `x-token`.
#[tauri::command]
pub fn native_write_chunk(files: State<'_, FileAccess>, request: tauri::ipc::Request<'_>) -> Res<()> {
    let token: u64 = request
        .headers()
        .get("x-token")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok())
        .ok_or("missing write token")?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("expected raw bytes".into()) };
    let mut w = files.writes.lock().map_err(err)?;
    let pw = w.get_mut(&token).ok_or("unknown write")?;
    pw.file.write_all(bytes).map_err(err)
}

/// Finishes a write: flushes to disk, then replaces the target with it.
#[tauri::command]
pub fn native_write_close(files: State<'_, FileAccess>, token: u64) -> Res<()> {
    let pw = files.writes.lock().map_err(err)?.remove(&token).ok_or("unknown write")?;
    let done = pw.file.sync_all().and_then(|()| fs::rename(&pw.tmp, &pw.target));
    if let Err(e) = done {
        let _ = fs::remove_file(&pw.tmp);
        return Err(format!("can't save {}: {e}", pw.target.display()));
    }
    Ok(())
}

/// Abandons a write (the target is left as it was).
#[tauri::command]
pub fn native_write_abort(files: State<'_, FileAccess>, token: u64) -> Res<()> {
    if let Some(pw) = files.writes.lock().map_err(err)?.remove(&token) {
        drop(pw.file);
        let _ = fs::remove_file(&pw.tmp);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_granted_paths_pass() {
        let fa = FileAccess::default();
        let dir = std::env::temp_dir();
        let a = dir.join("kanakku-granted.csv");
        fa.grant(&a);
        assert!(fa.check(&a.display().to_string()).is_ok());
        assert!(fa.check(&dir.join("other.csv").display().to_string()).is_err());
        assert!(fa.check("/etc/passwd").is_err());
        // the same file through a different spelling of its directory still matches
        let dotted = dir.join(".").join("kanakku-granted.csv");
        assert!(fa.check(&dotted.display().to_string()).is_ok());
    }
}
