// SPDX-License-Identifier: MIT OR Apache-2.0
//! Recent files: the workbooks the user opened or saved, newest first, for File › Recent.
//!
//! The list is kept on this computer only, in the app's data folder (`recent.json`; the test profile's folder
//! in a test run), and never leaves it. A path joins the list only once the user has chosen it
//! ([`crate::files::FileAccess`] granted it), and opening a recent file grants only a path that is on the
//! list, so the list can't be used to reach any other file.

// Tauri command signatures take their arguments by value.
#![allow(clippy::needless_pass_by_value)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State};

use crate::files::FileAccess;

type Res<T> = Result<T, String>;

/// How many files the list keeps.
const KEEP: usize = 20;

/// The list, loaded on first use.
#[derive(Default)]
pub struct Recent(Mutex<Option<Vec<PathBuf>>>);

fn store(app: &AppHandle) -> Option<PathBuf> {
    let dir = match crate::test_profile() {
        Some(p) => p,
        None => app.path().app_data_dir().ok()?,
    };
    fs::create_dir_all(&dir).ok()?;
    Some(dir.join("recent.json"))
}

fn load(app: &AppHandle) -> Vec<PathBuf> {
    let Some(p) = store(app) else { return Vec::new() };
    let Ok(text) = fs::read_to_string(p) else { return Vec::new() };
    serde_json::from_str::<Vec<String>>(&text).map(|v| v.into_iter().map(PathBuf::from).collect()).unwrap_or_default()
}

fn save(app: &AppHandle, list: &[PathBuf]) -> Res<()> {
    let p = store(app).ok_or("no place to keep the recent files list")?;
    let v: Vec<String> = list.iter().map(|x| x.display().to_string()).collect();
    let text = serde_json::to_string_pretty(&v).map_err(|e| e.to_string())?;
    let tmp = p.with_extension("json.tmp");
    fs::write(&tmp, text).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

/// Runs `f` on the list (loading it first) and saves it when `f` says it changed.
fn with_list<T>(app: &AppHandle, recent: &Recent, f: impl FnOnce(&mut Vec<PathBuf>) -> (T, bool)) -> Res<T> {
    let mut g = recent.0.lock().map_err(|_| "recent files lock")?;
    let list = g.get_or_insert_with(|| load(app));
    let (out, changed) = f(list);
    if changed {
        save(app, list)?;
    }
    Ok(out)
}

fn same(a: &Path, b: &Path) -> bool {
    a == b || fs::canonicalize(a).is_ok_and(|x| fs::canonicalize(b).is_ok_and(|y| x == y))
}

/// The recent files, newest first: `[{path, name, folder, exists}]`.
#[tauri::command]
pub fn recent_list(app: AppHandle, recent: State<'_, Recent>) -> Res<Vec<Value>> {
    with_list(&app, &recent, |list| {
        let out = list
            .iter()
            .map(|p| {
                json!({
                    "path": p.display().to_string(),
                    "name": p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
                    "folder": p.parent().map(|d| d.display().to_string()).unwrap_or_default(),
                    "exists": p.is_file(),
                })
            })
            .collect();
        (out, false)
    })
}

/// Puts a file the user opened or saved at the top of the list. Refused for a path the user didn't choose.
#[tauri::command]
pub fn recent_note(app: AppHandle, files: State<'_, FileAccess>, recent: State<'_, Recent>, path: String) -> Res<()> {
    let p = files.check(&path)?;
    with_list(&app, &recent, |list| {
        list.retain(|x| !same(x, &p));
        list.insert(0, p);
        list.truncate(KEEP);
        ((), true)
    })
}

/// Opens a recent file: grants it (it must be on the list) and returns its path for the UI to read.
#[tauri::command]
pub fn recent_open(
    app: AppHandle,
    files: State<'_, FileAccess>,
    recent: State<'_, Recent>,
    path: String,
) -> Res<String> {
    let p = PathBuf::from(&path);
    let found = with_list(&app, &recent, |list| (list.iter().find(|x| same(x, &p)).cloned(), false))?;
    let Some(p) = found else { return Err("that file isn't in the recent files list".into()) };
    if !p.is_file() {
        return Err(format!("{} was moved or deleted", p.display()));
    }
    files.grant(&p);
    Ok(p.display().to_string())
}

/// Takes a file off the list (the file itself is untouched).
#[tauri::command]
pub fn recent_remove(app: AppHandle, recent: State<'_, Recent>, path: String) -> Res<()> {
    let p = PathBuf::from(path);
    with_list(&app, &recent, |list| {
        let n = list.len();
        list.retain(|x| !same(x, &p));
        ((), list.len() != n)
    })
}

/// Empties the list (the files themselves are untouched).
#[tauri::command]
pub fn recent_clear(app: AppHandle, recent: State<'_, Recent>) -> Res<()> {
    with_list(&app, &recent, |list| {
        let changed = !list.is_empty();
        list.clear();
        ((), changed)
    })
}
