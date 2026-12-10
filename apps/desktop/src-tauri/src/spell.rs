// SPDX-License-Identifier: WTFPL
//! Spelling (Review › Spelling, F7) with the system's own spelling checker. On a Mac it is the one TextEdit and
//! Mail use (with the languages set in System Settings), reached through the system's scripting bridge
//! (`osascript -l JavaScript`, no shell): the words go to it as an argument and the misspelled ones come back with
//! suggestions. On Windows it is the one Word and Edge use (the Spell Checking API), in the language of the user's
//! Windows region when it has a dictionary, else another installed one of the same language, else any. Words the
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
#[cfg(target_os = "macos")]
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

#[cfg(target_os = "macos")]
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

/// Windows' checker (ISpellChecker): each word is checked on its own; a misspelled one gets up to six suggestions.
/// COM calls are `unsafe` in Rust, so this function is allowed them.
#[cfg(windows)]
#[allow(unsafe_code)]
fn system_check(words: &[String]) -> Res<Vec<Value>> {
    use windows::core::{HSTRING, PWSTR};
    use windows::Win32::Foundation::S_OK;
    use windows::Win32::Globalization::{GetUserDefaultLocaleName, ISpellCheckerFactory, SpellCheckerFactory};
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, IEnumString, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};

    /// Takes the strings out of a COM string list (and frees them), at most `max`.
    unsafe fn strings(list: &IEnumString, max: usize) -> Vec<String> {
        let mut out = Vec::new();
        while out.len() < max {
            let mut one = [PWSTR::null()];
            let mut got = 0u32;
            // SAFETY: one slot to fill; each string it hands back is ours to free
            if unsafe { list.Next(&mut one, Some(&raw mut got)) } != S_OK || got == 0 {
                break;
            }
            if !one[0].is_null() {
                out.push(unsafe { one[0].to_string() }.unwrap_or_default());
                unsafe { CoTaskMemFree(Some(one[0].0 as *const _)) };
            }
        }
        out
    }

    if words.is_empty() {
        return Ok(Vec::new());
    }
    let fail = |e: windows::core::Error| format!("the spelling checker failed: {}", e.message());
    // SAFETY: COM calls on this (worker) thread, which is set up for COM first; every pointer comes from COM itself
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let factory: ISpellCheckerFactory = CoCreateInstance(&SpellCheckerFactory, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| format!("Windows' spelling checker isn't available: {}", e.message()))?;
        let mut buf = [0u16; 85];
        let n = GetUserDefaultLocaleName(&mut buf);
        let mine = String::from_utf16_lossy(&buf[..usize::try_from(n).unwrap_or(1).saturating_sub(1)]);
        let installed = strings(&factory.SupportedLanguages().map_err(fail)?, 200);
        let base = mine.split('-').next().unwrap_or("").to_lowercase();
        let lang = if !mine.is_empty() && factory.IsSupported(&HSTRING::from(&mine)).map_err(fail)?.as_bool() {
            mine
        } else if let Some(l) = installed.iter().find(|l| l.split('-').next().is_some_and(|b| b.eq_ignore_ascii_case(&base))) {
            l.clone()
        } else {
            installed.first().cloned().ok_or("Windows has no spelling dictionary installed")?
        };
        let checker = factory.CreateSpellChecker(&HSTRING::from(&lang)).map_err(fail)?;
        let mut out = Vec::new();
        for w in words {
            let h = HSTRING::from(w.as_str());
            let errors = checker.Check(&h).map_err(fail)?;
            let mut first = None;
            if errors.Next(&raw mut first) == S_OK && first.is_some() {
                let suggestions = strings(&checker.Suggest(&h).map_err(fail)?, 6);
                out.push(serde_json::json!({ "word": w, "suggestions": suggestions }));
            }
        }
        Ok(out)
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
fn system_check(_words: &[String]) -> Res<Vec<Value>> {
    Err("spelling isn't available on this system yet".into())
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
    #[cfg(any(target_os = "macos", windows))]
    fn finds_misspelled_words() {
        let words: Vec<String> = ["box", "boxes", "running", "recieve", "spreadsheet"].iter().map(|s| (*s).to_string()).collect();
        let bad = system_check(&words).expect("the system's spelling checker");
        let names: Vec<&str> = bad.iter().filter_map(|x| x["word"].as_str()).collect();
        assert_eq!(names, ["recieve"]);
        assert!(bad[0]["suggestions"].as_array().is_some_and(|s| s.iter().any(|x| x == "receive")));
        assert!(!checkable("NASA") && !checkable("A1") && checkable("Hello"));
    }
}
