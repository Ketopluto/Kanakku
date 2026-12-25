// SPDX-License-Identifier: WTFPL
//! Tells the user about a new version when it can't be installed for them: a release without signed installers
//! has no `latest.json`, so update.rs finds nothing. Then the app asks GitHub which release is the newest, and
//! the UI offers to open the releases page, where the user downloads it.
//!
//! Nothing is downloaded or run here, and nothing in GitHub's answer is trusted beyond a version number:
//! - only the fixed address [`LATEST`] is asked, over HTTPS, without following redirects;
//! - the answer's size is limited, and only three plain numbers are taken from it (from the installer names,
//!   because the tags have four parts), so no text from it ever reaches the page;
//! - Download opens the fixed address [`PAGE`], never one from the answer.
//!
//! The request says nothing about the user or this copy, not even its version.

use std::time::Duration;

const LATEST: &str = "https://api.github.com/repos/Ketopluto/Kanakku/releases/latest";
const PAGE: &str = "https://github.com/Ketopluto/Kanakku/releases/latest";
/// GitHub's answer is a few KB; anything much larger is not it.
const MAX_ANSWER: usize = 1 << 20;

/// The installers of this system.
const INSTALLERS: &[&str] = if cfg!(windows) {
    &[".exe", ".msi"]
} else if cfg!(target_os = "macos") {
    &[".dmg"]
} else {
    &[".AppImage", ".deb"]
};

type Version = (u32, u32, u32);

/// Exactly `1.2.3`: three plain numbers of at most five digits.
fn version(s: &str) -> Option<Version> {
    let mut parts = s.split('.').map(|p| {
        let plain = (1..=5).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit());
        plain.then(|| p.parse().ok()).flatten()
    });
    let v = (parts.next()??, parts.next()??, parts.next()??);
    parts.next().is_none().then_some(v)
}

/// The version of an installer for this system, from its name: `Kanakku_0.1.3_x64-setup.exe`.
fn installer_version(name: &str) -> Option<Version> {
    if !INSTALLERS.iter().any(|e| name.ends_with(e)) {
        return None;
    }
    version(name.strip_prefix("Kanakku_")?.split('_').next()?)
}

/// The version GitHub's answer offers for this system, if it is newer than `current`.
fn newer(answer: &[u8], current: &str) -> Option<String> {
    let release: serde_json::Value = serde_json::from_slice(answer).ok()?;
    let names = release["assets"].as_array()?.iter().filter_map(|a| a["name"].as_str());
    let found = names.filter_map(installer_version).max()?;
    (found > version(current)?).then(|| format!("{}.{}.{}", found.0, found.1, found.2))
}

/// Asks GitHub for the newest published release: its version, if newer than `current`.
pub async fn check(current: &str) -> Result<Option<String>, String> {
    // the TLS library's cryptography, the same the updater sets; an error only says that it is set already
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        // GitHub refuses requests without a name
        .user_agent("Kanakku")
        .build()
        .map_err(|e| e.to_string())?;
    let mut answer = client
        .get(LATEST)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if answer.status() != reqwest::StatusCode::OK {
        return Err(format!("GitHub answered {}", answer.status()));
    }
    let mut body = Vec::new();
    while let Some(part) = answer.chunk().await.map_err(|e| e.to_string())? {
        if body.len() + part.len() > MAX_ANSWER {
            return Err("GitHub's answer is too large".into());
        }
        body.extend_from_slice(&part);
    }
    Ok(newer(&body, current))
}

/// Opens the releases page in the user's browser.
#[cfg(windows)]
#[allow(unsafe_code)]
pub fn open_page() -> Result<(), String> {
    use windows::core::{w, HSTRING, PCWSTR};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    let page = HSTRING::from(PAGE);
    // SAFETY: every string is a valid, null-terminated one that outlives the call
    let r = unsafe { ShellExecuteW(None, w!("open"), &page, PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL) };
    // above 32: started
    if r.0 as usize > 32 { Ok(()) } else { Err(format!("Could not open the browser. The page is {PAGE}")) }
}

/// Opens the releases page in the user's browser.
#[cfg(not(windows))]
pub fn open_page() -> Result<(), String> {
    let opener = if cfg!(target_os = "macos") { "/usr/bin/open" } else { "xdg-open" };
    let mut child = std::process::Command::new(opener)
        .arg(PAGE)
        .spawn()
        .map_err(|_| format!("Could not open the browser. The page is {PAGE}"))?;
    std::thread::spawn(move || child.wait());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{newer, version, INSTALLERS, PAGE};

    fn answer(names: &[String]) -> Vec<u8> {
        let assets: Vec<_> = names.iter().map(|n| serde_json::json!({ "name": n })).collect();
        serde_json::json!({ "tag_name": "v0.1.0.9", "html_url": "https://evil.example/", "assets": assets }).to_string().into_bytes()
    }

    #[test]
    fn only_plain_versions_count() {
        assert_eq!(version("0.1.3"), Some((0, 1, 3)));
        for bad in ["", "0.1", "0.1.0.3", "0.1.x", "0.1.-3", "0.1.+3", "0.1. 3", "0.1.123456", "0..3", "<b>.1.3"] {
            assert_eq!(version(bad), None, "{bad}");
        }
    }

    #[test]
    fn offers_only_a_newer_version_for_this_system() {
        let ext = INSTALLERS[0];
        let of = |v: &str| answer(&[format!("Kanakku_{v}_x64{ext}")]);
        assert_eq!(newer(&of("0.1.4"), "0.1.3").as_deref(), Some("0.1.4"));
        // compared as numbers, not text
        assert_eq!(newer(&of("0.1.10"), "0.1.9").as_deref(), Some("0.1.10"));
        assert_eq!(newer(&of("0.1.3"), "0.1.3"), None);
        assert_eq!(newer(&of("0.1.2"), "0.1.3"), None);
        // no installer for this system, or none at all
        assert_eq!(newer(&answer(&["Kanakku_0.1.4_other.zip".into()]), "0.1.3"), None);
        assert_eq!(newer(&answer(&[]), "0.1.3"), None);
    }

    #[test]
    fn anything_else_offers_nothing() {
        let ext = INSTALLERS[0];
        for name in [format!("Kanakku_<img src=x>_x64{ext}"), format!("Other_9.9.9_x64{ext}"), format!("Kanakku_9.9.9.9_x64{ext}")] {
            assert_eq!(newer(&answer(&[name]), "0.1.3"), None);
        }
        for bad in [&b""[..], b"<html>", b"[]", b"{}", b"{\"assets\":7}", b"{\"assets\":[{\"name\":7}]}"] {
            assert_eq!(newer(bad, "0.1.3"), None);
        }
        assert!(PAGE.starts_with("https://github.com/Ketopluto/Kanakku/"));
    }
}
