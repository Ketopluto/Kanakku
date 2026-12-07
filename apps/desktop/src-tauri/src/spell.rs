// SPDX-License-Identifier: MIT OR Apache-2.0
//! Spelling (Review › Spelling, F7) with the Mac's own spelling checker (the one TextEdit and Mail use, with the
//! languages set in System Settings), reached through the system's scripting bridge (`osascript -l JavaScript`,
//! no shell): the words go to it as an argument and the misspelled ones come back with suggestions. Words the
//! user adds go to Kanakku's own dictionary (`dictionary.txt` in the app's data folder), not the system's.
//! Everything happens on this computer; no text is sent anywhere.

// Tauri command signatures take their arguments by value.
#![allow(clippy::needless_pass_by_value)]

use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use serde_json::Value;
use tauri::{AppHandle, Manager};

type Res<T> = Result<T, String>;

static USER: Mutex<Option<HashSet<String>>> = Mutex::new(None);

fn user_file(app: &AppHandle) -> Option<PathBuf> {
    let dir = match crate::test_profile() {
        Some(p) => p,
        None => app.path().app_data_dir().ok()?,
    };
    fs::create_dir_all(&dir).ok()?;
    Some(dir.join("dictionary.txt"))
}

fn with_user<T>(app: &AppHandle, f: impl FnOnce(&mut HashSet<String>) -> T) -> Res<T> {
    let mut g = USER.lock().map_err(|_| "dictionary lock")?;
    let set = g.get_or_insert_with(|| {
        user_file(app)
            .and_then(|p| fs::read_to_string(p).ok())
            .map(|t| t.lines().map(str::to_lowercase).filter(|w| !w.is_empty()).collect())
            .unwrap_or_default()
    });
    Ok(f(set))
}

/// Words worth checking: letters (and apostrophes) only, not all capitals (acronyms), longer than one letter.
fn checkable(w: &str) -> bool {
    w.chars().count() > 1
        && w.chars().all(|c| c.is_alphabetic() || c == '\'')
        && !w.chars().filter(|c| c.is_alphabetic()).all(char::is_uppercase)
}

/// The Mac's checker, given the words as a JSON list; returns `[{word, suggestions}]` for the misspelled ones.
const CHECKER: &str = r"ObjC.import('AppKit');
function run(argv) {
  const sc = $.NSSpellChecker.sharedSpellChecker;
  const out = [];
  JSON.parse(argv[0]).forEach(function (w) {
    if (sc.checkSpellingOfStringStartingAt(w, 0).length > 0) {
      const g = sc.guessesForWordRangeInStringLanguageInSpellDocumentWithTag($.NSMakeRange(0, w.length), w, $(), 0);
      out.push({ word: w, suggestions: (ObjC.deepUnwrap(g) || []).slice(0, 6) });
    }
  });
  return JSON.stringify(out);
}";

fn system_check(words: &[String]) -> Res<Vec<Value>> {
    if words.is_empty() {
        return Ok(Vec::new());
    }
    let arg = serde_json::to_string(words).map_err(|e| e.to_string())?;
    let child = std::process::Command::new("/usr/bin/osascript")
        .args(["-l", "JavaScript", "-e", CHECKER, &arg])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("the spelling checker didn't start: {e}"))?;
    // never wait forever on the system checker (the output is read as it comes, so a long answer can't block it)
    let pid = child.id();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });
    let Ok(out) = rx.recv_timeout(std::time::Duration::from_secs(30)) else {
        let _ = std::process::Command::new("/bin/kill").arg(pid.to_string()).status();
        return Err("the spelling checker took too long".into());
    };
    let out = out.map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!("the spelling checker failed: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    serde_json::from_slice(&out.stdout).map_err(|e| format!("the spelling checker's answer: {e}"))
}

/// The misspelled words among `words`: `[{word, suggestions}]`, each word once.
#[tauri::command]
pub async fn spell_check(app: AppHandle, words: Vec<String>) -> Res<Vec<Value>> {
    let todo: Vec<String> = with_user(&app, |user| {
        let mut seen = HashSet::new();
        words.into_iter().filter(|w| checkable(w) && !user.contains(&w.to_lowercase()) && seen.insert(w.clone())).take(5000).collect()
    })?;
    tauri::async_runtime::spawn_blocking(move || system_check(&todo)).await.map_err(|e| e.to_string())?
}

/// Adds a word to the user's dictionary (kept on this computer).
#[tauri::command]
pub fn spell_add(app: AppHandle, word: String) -> Res<()> {
    let w = word.trim().to_lowercase();
    if w.is_empty() || w.len() > 100 || w.contains(['\n', '\r']) {
        return Err("not a word".into());
    }
    let list = with_user(&app, |user| {
        user.insert(w);
        let mut v: Vec<&String> = user.iter().collect();
        v.sort();
        v.into_iter().cloned().collect::<Vec<_>>().join("\n")
    })?;
    let p = user_file(&app).ok_or("no place to keep the dictionary")?;
    fs::write(p, list + "\n").map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn finds_misspelled_words() {
        let words: Vec<String> = ["box", "boxes", "running", "recieve", "spreadsheet"].iter().map(|s| (*s).to_string()).collect();
        let bad = system_check(&words).expect("the Mac's spelling checker");
        let names: Vec<&str> = bad.iter().filter_map(|x| x["word"].as_str()).collect();
        assert_eq!(names, ["recieve"]);
        assert!(bad[0]["suggestions"].as_array().is_some_and(|s| s.iter().any(|x| x == "receive")));
        assert!(!checkable("NASA") && !checkable("A1") && checkable("Hello"));
    }
}
