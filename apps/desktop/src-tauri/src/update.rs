//! Updates in the background. When the app opens it asks GitHub for the latest release (`latest.json`, listed in
//! tauri.conf.json); a newer one is downloaded quietly and its signature checked against the public key in
//! tauri.conf.json, so only a release signed with the project's private key is ever installed. Then the UI offers
//! Restart now / Later:
//! - Restart now: every window's UI saves its session (as on quit), and the app installs the update and opens
//!   again with those sessions restored, a window each (the restart marker below tells the next start so).
//! - Later, or no answer: the update is installed as the app quits, so the new version opens next time.
//!
//! A Mac app bundle or an AppImage can be replaced while it runs, so there the update is installed as soon as it
//! is downloaded and a restart only reopens the app. A running Windows program can't replace itself, and a .deb
//! needs the administrator password, so there the installer runs on restart or quit.
//!
//! A release without signed installers can't be installed this way. Then the UI only says that a newer version is
//! there, and Download opens the releases page in the browser (release.rs).
//!
//! Only an installed copy (made by the bundler, which records how it was packaged) checks for updates: a build
//! run from the repository, a test-profile run (`KANAKKU_TEST_PROFILE`) or `KANAKKU_NO_UPDATE=1` never does.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::utils::config::BundleType;
use tauri::utils::platform::bundle_type;
use tauri::{AppHandle, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

/// The marker a restart for an update leaves for the next start; older than this, it is ignored.
const MARKER: &str = "update-restart.json";
const MARKER_MAX_AGE: Duration = Duration::from_secs(600);

/// A downloaded update. `bytes` is the installer still to run (Windows, .deb); `None` once installed.
pub struct Ready {
    update: Update,
    bytes: Option<Vec<u8>>,
}

#[derive(Default)]
pub struct Pending(Mutex<Option<Ready>>);

/// A newer version the user has to download (release.rs), when there is no update to install.
static NOTICE: Mutex<Option<String>> = Mutex::new(None);

/// Set by Later and Download: the windows stop offering the update.
static LATER: AtomicBool = AtomicBool::new(false);

fn enabled() -> bool {
    bundle_type().is_some()
        && std::env::var_os("KANAKKU_TEST_PROFILE").is_none()
        && std::env::var_os("KANAKKU_NO_UPDATE").is_none()
}

/// Whether the update replaces the app in place, while it runs.
fn installs_in_place() -> bool {
    matches!(bundle_type(), Some(BundleType::App | BundleType::Dmg | BundleType::AppImage))
}

/// Checks for an update and downloads it, in the background; errors (offline, GitHub down, no update for this
/// platform) are only logged: the app works the same without.
pub fn start(app: &AppHandle) {
    if !enabled() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        match fetch(&app).await {
            Ok(true) => return,
            Ok(false) => {}
            Err(e) => eprintln!("update check: {e}"),
        }
        // nothing to install: say so if there is a newer version to download
        match crate::release::check(&app.package_info().version.to_string()).await {
            Ok(Some(version)) => {
                println!("release check: {version} is available");
                if let Ok(mut n) = NOTICE.lock() {
                    *n = Some(version);
                }
                tell_ui(&app);
            }
            Ok(None) => {}
            Err(e) => eprintln!("release check: {e}"),
        }
    });
}

/// Downloads a signed update if there is one: whether it is ready.
async fn fetch(app: &AppHandle) -> Result<bool, String> {
    let updater = app.updater().map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Ok(false);
    };
    println!("update: {} -> {}, downloading", update.current_version, update.version);
    // the signature is checked here, and again by install
    let bytes = update.download(|_, _| {}, || {}).await.map_err(|e| e.to_string())?;
    let bytes = if installs_in_place() {
        update.install(&bytes).map_err(|e| e.to_string())?;
        None
    } else {
        Some(bytes)
    };
    if let Ok(mut p) = app.state::<Pending>().0.lock() {
        *p = Some(Ready { update, bytes });
    }
    tell_ui(app);
    Ok(true)
}

/// What the UI offers: `{version, current, download}`, `download` when the user has to download it, or null.
fn offer(app: &AppHandle) -> serde_json::Value {
    let current = app.package_info().version.to_string();
    let ready = app.state::<Pending>().0.lock().ok().and_then(|p| p.as_ref().map(|r| r.update.version.clone()));
    if let Some(version) = ready {
        return serde_json::json!({ "version": version, "current": current, "download": false });
    }
    let notice = NOTICE.lock().ok().and_then(|n| n.clone());
    notice.map_or(serde_json::Value::Null, |version| {
        serde_json::json!({ "version": version, "current": current, "download": true })
    })
}

/// Every window offers the update.
fn tell_ui(app: &AppHandle) {
    let info = offer(app);
    for w in app.webview_windows().values() {
        let _ = w.eval(format!("window.__kanakkuUpdate = {info}; window.dispatchEvent(new Event('kanakku-update'));"));
    }
}

/// The update to offer (see [`offer`]), or null (the UI asks at start, in case the news came before it was
/// listening, and so does every new window). Null after Later or Download.
#[tauri::command]
pub fn update_pending(app: AppHandle) -> serde_json::Value {
    if LATER.load(Ordering::SeqCst) {
        return serde_json::Value::Null;
    }
    offer(&app)
}

/// Restart now: every window saves its session, then [`restart`] runs (main.rs).
#[tauri::command]
pub fn update_restart(app: AppHandle, pending: tauri::State<'_, Pending>) -> Result<(), String> {
    if pending.0.lock().map_err(|_| "update lock")?.is_none() {
        return Err("No update is waiting.".into());
    }
    crate::restart_for_update(&app);
    Ok(())
}

/// Download: the releases page opens in the browser, and no window offers it again until the next start.
#[tauri::command]
pub fn update_download(app: AppHandle) -> Result<(), String> {
    crate::release::open_page()?;
    update_later(app);
    Ok(())
}

/// Later: no window offers the update any more; one downloaded is installed when the app quits.
#[tauri::command]
pub fn update_later(app: AppHandle) {
    LATER.store(true, Ordering::SeqCst);
    for w in app.webview_windows().values() {
        let _ = w.eval("window.__kanakkuUpdateLater && window.__kanakkuUpdateLater()");
    }
}

/// Installs the update (on Windows the installer reopens the app, and this process ends here) and starts again.
/// The windows have saved their sessions. Returns only if installing failed: why, for the UI; the update stays
/// waiting, to be installed when the app quits.
pub fn restart(app: &AppHandle) -> String {
    let taken = app.state::<Pending>().0.lock().ok().and_then(|mut p| p.take());
    let Some(ready) = taken else { return "No update is waiting.".into() };
    write_marker(app, &ready.update);
    if let Some(bytes) = &ready.bytes {
        if let Err(e) = ready.update.clone().restart_after_install(true).install(bytes) {
            let _ = std::fs::remove_file(marker_path(app).unwrap_or_default());
            if let Ok(mut p) = app.state::<Pending>().0.lock() {
                *p = Some(ready);
            }
            return format!("The update could not be installed: {e}.");
        }
    }
    // the new start must not hand itself to this one, which is ending
    crate::release_single_instance(app);
    app.restart();
}

/// Quitting with an update still to install (Later, or never answered): install it now, without reopening, so
/// the new version opens next time. Returns only if there is nothing to install or installing failed (Windows
/// ends the process once the installer is running).
pub fn install_on_quit(app: &AppHandle) {
    let ready = app.try_state::<Pending>().and_then(|p| p.0.lock().ok().and_then(|mut p| p.take()));
    if let Some(Ready { update, bytes: Some(bytes) }) = ready {
        if let Err(e) = update.restart_after_install(false).install(&bytes) {
            eprintln!("update install on quit: {e}");
        }
    }
}

fn marker_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path().app_local_data_dir().ok().map(|d| d.join(MARKER))
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

fn write_marker(app: &AppHandle, update: &Update) {
    if let Some(p) = marker_path(app) {
        let _ = p.parent().map(std::fs::create_dir_all);
        let m = serde_json::json!({ "from": update.current_version, "to": update.version, "t": now_secs() });
        let _ = std::fs::write(p, m.to_string());
    }
}

/// The start after a restart for an update: the marker's `{from, to}`, removed so only this start sees it.
pub fn take_marker(app: &AppHandle) -> Option<serde_json::Value> {
    if !enabled() {
        return None;
    }
    let p = marker_path(app)?;
    let text = std::fs::read_to_string(&p).ok()?;
    let _ = std::fs::remove_file(&p);
    let m: serde_json::Value = serde_json::from_str(&text).ok()?;
    let t = m.get("t").and_then(serde_json::Value::as_u64)?;
    (now_secs().saturating_sub(t) <= MARKER_MAX_AGE.as_secs()).then_some(m)
}
