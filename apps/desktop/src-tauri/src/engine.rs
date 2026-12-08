// SPDX-License-Identifier: MIT OR Apache-2.0
//! The native data-table engine behind the UI: CSV import (io-csv), the on-disk column store (model) and the
//! commands the UI's data-table store calls (legacy/js/big/native.js). Tables live in the app data folder,
//! one directory per table (`n-<id>`). Importing a file that is already imported and unchanged (same path,
//! size and modification time) reuses the stored table instead of parsing it again.

// Tauri command signatures take State/AppHandle/String by value; row0/row1 and col0/col1 pair naturally.
#![allow(clippy::needless_pass_by_value, clippy::similar_names)]

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Instant;

use model::colstore::{Table, TableMeta, T_NUM};
use model::colview::{Control, SortKey};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State};

/// Shared engine state.
#[derive(Default)]
pub struct Engine {
    root: Mutex<Option<PathBuf>>,
    tables: Mutex<HashMap<String, Arc<RwLock<Table>>>>,
    jobs: Mutex<HashMap<u64, Arc<Job>>>,
    next_job: AtomicU64,
}

#[derive(Default)]
struct Job {
    bytes: AtomicU64,
    total: AtomicU64,
    rows: AtomicU64,
    cancel: AtomicBool,
    /// `Some(Ok(info))` or `Some(Err(message))` when finished.
    result: Mutex<Option<Result<Value, String>>>,
    reused: AtomicBool,
    started: Mutex<Option<Instant>>,
    secs: Mutex<f64>,
}

type Res<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

impl Engine {
    fn root(&self, app: &AppHandle) -> Res<PathBuf> {
        let mut r = self.root.lock().map_err(err)?;
        if r.is_none() {
            let dir = match crate::test_profile() {
                Some(p) => p.join("tables"),
                None => app.path().app_data_dir().map_err(err)?.join("tables"),
            };
            fs::create_dir_all(&dir).map_err(err)?;
            *r = Some(dir);
        }
        r.clone().ok_or_else(|| "no data folder".into())
    }

    pub(crate) fn table(&self, app: &AppHandle, id: &str) -> Res<Arc<RwLock<Table>>> {
        if !valid_id(id) {
            return Err(format!("unknown data table {id}"));
        }
        if let Some(t) = self.tables.lock().map_err(err)?.get(id) {
            return Ok(Arc::clone(t));
        }
        let t = Arc::new(RwLock::new(Table::open(&self.root(app)?.join(id)).map_err(err)?));
        self.tables.lock().map_err(err)?.insert(id.to_string(), Arc::clone(&t));
        Ok(t)
    }
}

/// Table ids are `n-` plus lowercase hex; anything else is rejected so ids can't name other paths.
fn valid_id(id: &str) -> bool {
    id.len() > 2 && id.starts_with("n-") && id[2..].bytes().all(|b| b.is_ascii_hexdigit())
}

fn new_id() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    format!("n-{:x}{:04x}", nanos, SEQ.fetch_add(1, Ordering::Relaxed) & 0xFFFF)
}

/// The UI's table info shape (legacy/js/big/worker.js `info`).
fn info_json(id: &str, m: &TableMeta, dir: &Path) -> Value {
    let bytes: u64 = fs::read_dir(dir)
        .map_or(0, |it| it.filter_map(Result::ok).filter_map(|e| e.metadata().ok()).map(|md| md.len()).sum());
    let cols: Vec<Value> = m
        .cols
        .iter()
        .enumerate()
        .map(|(i, c)| {
            json!({ "name": c.name, "kind": c.kind(), "nf": c.nf, "width": c.width, "formula": m.formula_text(i), "style": c.style })
        })
        .collect();
    // filters are keyed by column index, as the UI's info.filters is
    let filters = m
        .filters
        .as_ref()
        .map(|f| f.iter().map(|(k, v)| (k.to_string(), v.clone())).collect::<serde_json::Map<_, _>>());
    json!({
        // rows shown (after filters), and rows in the table (after deletions)
        "id": id, "name": m.name, "rows": m.view_rows.or(m.live).unwrap_or(m.rows), "totalRows": m.live.unwrap_or(m.rows), "cols": cols,
        "sort": m.sort, "filters": filters, "backend": "native", "bytes": bytes,
        "source": m.source.as_ref().map(|s| s.path.clone()),
    })
}

fn current_year() -> i32 {
    // The UI passes its local year; this fallback (UTC) is only used if it doesn't.
    let days = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() / 86_400);
    i32::try_from(1970 + days * 400 / 146_097).unwrap_or(2026)
}

/// Finds a stored table imported from `path` that is still current (same size and modification time).
fn find_reusable(root: &Path, path: &Path) -> Option<(String, TableMeta)> {
    let canon = fs::canonicalize(path).ok()?.display().to_string();
    let md = fs::metadata(path).ok()?;
    let mtime = md.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos();
    for e in fs::read_dir(root).ok()?.filter_map(Result::ok) {
        let id = e.file_name().to_string_lossy().into_owned();
        if !valid_id(&id) {
            continue;
        }
        // an edited table is the user's working copy, not the file: opening the file again imports it afresh
        if model::coledit::dir_has_edits(&e.path()) {
            continue;
        }
        if let Ok(m) = TableMeta::load(&e.path()) {
            if let Some(s) = &m.source {
                if s.path == canon && s.size == md.len() && u128::from(s.mtime_ns) == mtime {
                    return Some((id, m));
                }
            }
        }
    }
    None
}

/// Starts importing `path`; returns a job id to poll. `year` is the local year (dates without one).
#[tauri::command]
pub fn native_import_start(
    app: AppHandle,
    engine: State<'_, Engine>,
    files: State<'_, crate::files::FileAccess>,
    path: String,
    year: Option<i32>,
) -> Res<u64> {
    let root = engine.root(&app)?;
    let src = files.check(&path)?;
    if !src.is_file() {
        return Err(format!("{path} is not a file"));
    }
    let job = Arc::new(Job::default());
    *job.started.lock().map_err(err)? = Some(Instant::now());
    let jid = engine.next_job.fetch_add(1, Ordering::Relaxed) + 1;
    engine.jobs.lock().map_err(err)?.insert(jid, Arc::clone(&job));
    if let Some((id, meta)) = find_reusable(&root, &src) {
        println!("[engine] reusing stored table {id} for {path} (unchanged since import)");
        job.reused.store(true, Ordering::Relaxed);
        let size = meta.source.as_ref().map_or(0, |s| s.size);
        job.total.store(size, Ordering::Relaxed);
        job.bytes.store(size, Ordering::Relaxed);
        job.rows.store(meta.rows, Ordering::Relaxed);
        *job.result.lock().map_err(err)? = Some(Ok(info_json(&id, &meta, &root.join(&id))));
        return Ok(jid);
    }
    let year = year.unwrap_or_else(current_year);
    std::thread::spawn(move || {
        let id = new_id();
        let dir = root.join(&id);
        let name = src.file_stem().map_or_else(|| "Data".into(), |s| s.to_string_lossy().into_owned());
        let opts = io_csv::ImportOptions::new(name, year);
        let t0 = Instant::now();
        let r = fs::create_dir_all(&dir).map_err(err).and_then(|()| {
            io_csv::import_csv(
                &src,
                &dir,
                &opts,
                &|p| {
                    job.bytes.store(p.bytes, Ordering::Relaxed);
                    job.total.store(p.total, Ordering::Relaxed);
                    job.rows.store(p.rows, Ordering::Relaxed);
                },
                &job.cancel,
            )
            .map_err(err)
        });
        let secs = t0.elapsed().as_secs_f64();
        if let Ok(mut s) = job.secs.lock() {
            *s = secs;
        }
        let out = match r {
            Ok(meta) => {
                println!("[engine] imported {} rows x {} cols in {secs:.2} s into {id}", meta.rows, meta.cols.len());
                Ok(info_json(&id, &meta, &dir))
            }
            Err(e) => {
                let _ = fs::remove_dir_all(&dir); // never leave a partial table behind
                Err(if job.cancel.load(Ordering::Relaxed) { "cancelled".into() } else { e })
            }
        };
        if let Ok(mut res) = job.result.lock() {
            *res = Some(out);
        }
    });
    Ok(jid)
}

/// Progress of an import job: `{bytes, total, rows, done, info?, error?, reused, secs}`.
#[tauri::command]
pub fn native_import_poll(engine: State<'_, Engine>, job: u64) -> Res<Value> {
    let j = engine.jobs.lock().map_err(err)?.get(&job).cloned().ok_or("unknown import job")?;
    let res = j.result.lock().map_err(err)?.clone();
    let elapsed = j.started.lock().map_err(err)?.map_or(0.0, |t| t.elapsed().as_secs_f64());
    let mut v = json!({
        "bytes": j.bytes.load(Ordering::Relaxed), "total": j.total.load(Ordering::Relaxed),
        "rows": j.rows.load(Ordering::Relaxed), "done": res.is_some(),
        "reused": j.reused.load(Ordering::Relaxed), "secs": elapsed,
    });
    match res {
        Some(Ok(info)) => {
            v["info"] = info;
            engine.jobs.lock().map_err(err)?.remove(&job);
        }
        Some(Err(e)) => {
            v["error"] = Value::String(e);
            engine.jobs.lock().map_err(err)?.remove(&job);
        }
        None => {}
    }
    Ok(v)
}

/// Runs `work` on a background thread as a job (progress via `done`/`total`, result info when finished).
fn spawn_job(engine: &Engine, work: impl FnOnce(&Job) -> Result<Value, String> + Send + 'static) -> Res<u64> {
    let job = Arc::new(Job::default());
    *job.started.lock().map_err(err)? = Some(Instant::now());
    let jid = engine.next_job.fetch_add(1, Ordering::Relaxed) + 1;
    engine.jobs.lock().map_err(err)?.insert(jid, Arc::clone(&job));
    std::thread::spawn(move || {
        let r = work(&job);
        let r = match r {
            Err(_) if job.cancel.load(Ordering::Relaxed) => Err("cancelled".into()),
            other => other,
        };
        if let Ok(mut res) = job.result.lock() {
            *res = Some(r);
        }
    });
    Ok(jid)
}

/// Starts sorting a table: `keys` is `[{col, asc}]`. Poll with `native_import_poll`.
#[tauri::command]
pub fn native_sort_start(app: AppHandle, engine: State<'_, Engine>, id: String, keys: Vec<SortKey>) -> Res<u64> {
    let t = engine.table(&app, &id)?;
    let dir = engine.root(&app)?.join(&id);
    spawn_job(&engine, move |job| {
        let t0 = Instant::now();
        let mut t = t.write().map_err(err)?;
        let progress = |d: u64, n: u64| {
            job.bytes.store(d, Ordering::Relaxed);
            job.total.store(n, Ordering::Relaxed);
        };
        t.sort(&keys, &Control { progress: &progress, cancel: &job.cancel }).map_err(err)?;
        println!("[engine] sorted {} rows by {keys:?} in {:.2} s", t.meta.rows, t0.elapsed().as_secs_f64());
        Ok(info_json(&id, &t.meta, &dir))
    })
}

/// Starts making column `col` a calculated column with `formula` (row-2 form, `=C2*D2`; `None` makes it a
/// plain column again). Poll with `native_import_poll`; progress counts the rows computed.
#[tauri::command]
pub fn native_formula_start(
    app: AppHandle,
    engine: State<'_, Engine>,
    id: String,
    col: usize,
    formula: Option<String>,
) -> Res<u64> {
    let t = engine.table(&app, &id)?;
    let dir = engine.root(&app)?.join(&id);
    spawn_job(&engine, move |job| {
        let t0 = Instant::now();
        let mut t = t.write().map_err(err)?;
        let progress = |d: u64, n: u64| {
            job.bytes.store(d, Ordering::Relaxed);
            job.total.store(n, Ordering::Relaxed);
        };
        t.set_column_formula(col, formula.as_deref(), &Control { progress: &progress, cancel: &job.cancel })
            .map_err(err)?;
        println!("[engine] calculated column {col} of {} rows in {:.2} s", t.meta.rows, t0.elapsed().as_secs_f64());
        Ok(info_json(&id, &t.meta, &dir))
    })
}

/// Starts Replace All in the data cells of the shown rows (`year`: the local year, for dates typed without
/// one). Poll with `native_import_poll`; the result is `{count}`. Cancelling works while matches are being
/// found (nothing is changed then).
#[tauri::command]
pub fn native_replace_start(
    app: AppHandle,
    engine: State<'_, Engine>,
    id: String,
    text: String,
    repl: String,
    opts: model::colreplace::ReplaceOptions,
    year: Option<i32>,
) -> Res<u64> {
    let t = engine.table(&app, &id)?;
    let year = year.unwrap_or_else(current_year);
    spawn_job(&engine, move |job| {
        let t0 = Instant::now();
        let mut t = t.write().map_err(err)?;
        let progress = |d: u64, n: u64| {
            job.bytes.store(d, Ordering::Relaxed);
            job.total.store(n, Ordering::Relaxed);
        };
        let count = t
            .replace_all(&text, &repl, &opts, year, &Control { progress: &progress, cancel: &job.cancel })
            .map_err(err)?;
        println!("[engine] replaced {count} cells in {:.2} s", t0.elapsed().as_secs_f64());
        Ok(json!({ "count": count }))
    })
}

/// What a filter needs from the UI: for columns with a non-General number format, the distinct numbers whose
/// displayed text the filter compares (`{col: [numbers]}`; empty when nothing is needed).
#[tauri::command]
pub async fn native_filter_needs(
    app: AppHandle,
    engine: State<'_, Engine>,
    id: String,
    filters: Option<BTreeMap<usize, Value>>,
) -> Res<BTreeMap<usize, Vec<f64>>> {
    let Some(filters) = filters else { return Ok(BTreeMap::new()) };
    let t = engine.table(&app, &id)?;
    let t = t.read().map_err(err)?;
    t.filter_display_needs(&filters, 2_000_000).map_err(err)
}

/// Starts filtering a table (`filters`: column index -> filter, or null to clear). `displays` gives, per
/// column, `[[number, text], ...]` as asked for by `native_filter_needs`. Poll with `native_import_poll`.
#[tauri::command]
pub fn native_filter_start(
    app: AppHandle,
    engine: State<'_, Engine>,
    id: String,
    filters: Option<BTreeMap<usize, Value>>,
    displays: Option<HashMap<usize, Vec<(f64, String)>>>,
) -> Res<u64> {
    let t = engine.table(&app, &id)?;
    let dir = engine.root(&app)?.join(&id);
    let displays: HashMap<usize, HashMap<u64, String>> = displays
        .unwrap_or_default()
        .into_iter()
        .map(|(c, pairs)| (c, pairs.into_iter().map(|(v, s)| (v.to_bits(), s)).collect()))
        .collect();
    spawn_job(&engine, move |job| {
        let t0 = Instant::now();
        let mut t = t.write().map_err(err)?;
        let progress = |d: u64, n: u64| {
            job.bytes.store(d, Ordering::Relaxed);
            job.total.store(n, Ordering::Relaxed);
        };
        t.filter(filters, &displays, &Control { progress: &progress, cancel: &job.cancel }).map_err(err)?;
        println!(
            "[engine] filtered to {} of {} rows in {:.2} s",
            t.display_rows(),
            t.meta.rows,
            t0.elapsed().as_secs_f64()
        );
        Ok(info_json(&id, &t.meta, &dir))
    })
}

/// The values of one column for the filter menu (rows passing the other columns' filters).
#[tauri::command]
pub async fn native_distinct(
    app: AppHandle,
    engine: State<'_, Engine>,
    id: String,
    col: usize,
    limit: Option<usize>,
) -> Res<model::colview::Distinct> {
    let t = engine.table(&app, &id)?;
    let t = t.read().map_err(err)?;
    t.distinct(col, limit.unwrap_or(10_000)).map_err(err)
}

fn displays_map(displays: Option<HashMap<usize, Vec<(f64, String)>>>) -> HashMap<usize, HashMap<u64, String>> {
    displays
        .unwrap_or_default()
        .into_iter()
        .map(|(c, pairs)| (c, pairs.into_iter().map(|(v, s)| (v.to_bits(), s)).collect()))
        .collect()
}

/// For find and export: the distinct numbers of columns with a non-General number format (`{col: [numbers]}`),
/// which the UI formats as the grid shows them.
#[tauri::command]
pub async fn native_display_needs(
    app: AppHandle,
    engine: State<'_, Engine>,
    id: String,
) -> Res<BTreeMap<usize, Vec<f64>>> {
    let t = engine.table(&app, &id)?;
    let t = t.read().map_err(err)?;
    let all: Vec<usize> = (0..t.meta.cols.len()).collect();
    t.display_needs(&all, 2_000_000).map_err(err)
}

/// Starts a search; the job's result is `{hit: [row, col] | null}`. Poll with `native_import_poll`.
#[tauri::command]
pub fn native_find_start(
    app: AppHandle,
    engine: State<'_, Engine>,
    id: String,
    text: String,
    opts: model::colview::FindOptions,
    displays: Option<HashMap<usize, Vec<(f64, String)>>>,
) -> Res<u64> {
    let t = engine.table(&app, &id)?;
    let displays = displays_map(displays);
    spawn_job(&engine, move |job| {
        let t = t.read().map_err(err)?;
        let progress = |d: u64, n: u64| {
            job.bytes.store(d, Ordering::Relaxed);
            job.total.store(n, Ordering::Relaxed);
        };
        let hit =
            t.find(&text, &opts, &displays, &Control { progress: &progress, cancel: &job.cancel }).map_err(err)?;
        Ok(json!({ "hit": hit }))
    })
}

/// Starts writing the displayed rows of a table to `path` (a granted file) as CSV, through a temporary file
/// that replaces the target when complete. Poll with `native_import_poll`; the result is `{rows}`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn native_export_start(
    app: AppHandle,
    engine: State<'_, Engine>,
    files: State<'_, crate::files::FileAccess>,
    id: String,
    path: String,
    delimiter: Option<String>,
    bom: Option<bool>,
    displays: Option<HashMap<usize, Vec<(f64, String)>>>,
) -> Res<u64> {
    let t = engine.table(&app, &id)?;
    let target = files.check(&path)?;
    let delim = delimiter.and_then(|d| d.chars().next()).unwrap_or(',');
    let displays = displays_map(displays);
    spawn_job(&engine, move |job| {
        let t0 = Instant::now();
        let t = t.read().map_err(err)?;
        let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let tmp = target.with_file_name(format!(".{name}.kanakku-saving-{}", std::process::id()));
        let progress = |d: u64, n: u64| {
            job.bytes.store(d, Ordering::Relaxed);
            job.total.store(n, Ordering::Relaxed);
        };
        let result = (|| -> std::io::Result<u64> {
            let f = fs::File::create(&tmp)?;
            let mut w = std::io::BufWriter::with_capacity(4 << 20, f);
            let n = t.export_csv(
                &mut w,
                delim,
                bom.unwrap_or(false),
                &displays,
                &Control { progress: &progress, cancel: &job.cancel },
            )?;
            let f = w.into_inner().map_err(std::io::IntoInnerError::into_error)?;
            f.sync_all()?;
            fs::rename(&tmp, &target)?;
            Ok(n)
        })();
        match result {
            Ok(n) => {
                println!("[engine] exported {n} rows to {} in {:.2} s", target.display(), t0.elapsed().as_secs_f64());
                Ok(json!({ "rows": n }))
            }
            Err(e) => {
                let _ = fs::remove_file(&tmp);
                Err(e.to_string())
            }
        }
    })
}

/// Sets cells by display row: `cells` is `[{row, col, value}]` with value a number, string, boolean,
/// `{e: "#N/A"}` or null. All or nothing; on disk when this returns.
#[tauri::command]
pub async fn native_set_cells(app: AppHandle, engine: State<'_, Engine>, id: String, cells: Vec<Value>) -> Res<Value> {
    let t = engine.table(&app, &id)?;
    let dir = engine.root(&app)?.join(&id);
    let parsed: Vec<(u64, usize, model::coledit::CellValue)> = cells
        .iter()
        .map(|c| -> Res<_> {
            let row = c.get("row").and_then(Value::as_u64).ok_or("cell without a row")?;
            let col = c
                .get("col")
                .and_then(Value::as_u64)
                .and_then(|x| usize::try_from(x).ok())
                .ok_or("cell without a column")?;
            Ok((row, col, model::coledit::CellValue::from_json(c.get("value").unwrap_or(&Value::Null))?))
        })
        .collect::<Res<_>>()?;
    let mut t = t.write().map_err(err)?;
    t.set_cells(&parsed).map_err(err)?;
    Ok(info_json(&id, &t.meta, &dir))
}

fn shape_op(
    app: &AppHandle,
    engine: &Engine,
    id: &str,
    f: impl FnOnce(&mut Table) -> std::io::Result<()>,
) -> Res<Value> {
    let t = engine.table(app, id)?;
    let dir = engine.root(app)?.join(id);
    let mut t = t.write().map_err(err)?;
    f(&mut t).map_err(err)?;
    Ok(info_json(id, &t.meta, &dir))
}

/// Inserts `n` blank rows before display row `row`.
#[tauri::command]
pub async fn native_insert_rows(app: AppHandle, engine: State<'_, Engine>, id: String, row: u64, n: u64) -> Res<Value> {
    shape_op(&app, &engine, &id, |t| t.insert_rows(row, n))
}

/// Deletes `n` display rows from `row`.
#[tauri::command]
pub async fn native_delete_rows(app: AppHandle, engine: State<'_, Engine>, id: String, row: u64, n: u64) -> Res<Value> {
    shape_op(&app, &engine, &id, |t| t.delete_rows(row, n))
}

/// Inserts a blank column before display column `at` (at the end when null).
#[tauri::command]
pub async fn native_add_column(
    app: AppHandle,
    engine: State<'_, Engine>,
    id: String,
    name: String,
    at: Option<usize>,
) -> Res<Value> {
    shape_op(&app, &engine, &id, |t| t.add_column(&name, at))
}

/// Deletes display columns `c0..=c1`.
#[tauri::command]
pub async fn native_delete_columns(
    app: AppHandle,
    engine: State<'_, Engine>,
    id: String,
    c0: usize,
    c1: usize,
) -> Res<Value> {
    shape_op(&app, &engine, &id, |t| t.delete_columns(c0, c1))
}

/// Asks a running job (import, sort or filter) to stop.
#[tauri::command]
pub fn native_import_cancel(engine: State<'_, Engine>, job: u64) -> Res<()> {
    if let Some(j) = engine.jobs.lock().map_err(err)?.get(&job) {
        j.cancel.store(true, Ordering::Relaxed);
    }
    Ok(())
}

/// All stored native tables, sorted by name.
#[tauri::command]
pub async fn native_list(app: AppHandle, engine: State<'_, Engine>) -> Res<Vec<Value>> {
    let root = engine.root(&app)?;
    let mut out = Vec::new();
    for e in fs::read_dir(&root).map_err(err)?.filter_map(Result::ok) {
        let id = e.file_name().to_string_lossy().into_owned();
        if valid_id(&id) {
            if let Ok(m) = TableMeta::load(&e.path()) {
                out.push(info_json(&id, &m, &e.path()));
            }
        }
    }
    out.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    Ok(out)
}

/// One table's info.
#[tauri::command]
pub async fn native_info(app: AppHandle, engine: State<'_, Engine>, id: String) -> Res<Value> {
    let t = engine.table(&app, &id)?;
    let t = t.read().map_err(err)?;
    Ok(info_json(&id, &t.meta, &engine.root(&app)?.join(&id)))
}

/// Rows `row0..row0+count` (at most 10,000) of columns `col0..=col1`: `{row0, count, col0, cols:[{t, v, s}]}`.
/// Non-finite numbers are sent as the strings "Infinity" / "-Infinity" (JSON has no such numbers).
#[tauri::command]
pub async fn native_rows(
    app: AppHandle,
    engine: State<'_, Engine>,
    id: String,
    row0: u64,
    count: usize,
    col0: usize,
    col1: usize,
) -> Res<Value> {
    let t = engine.table(&app, &id)?;
    let t = t.read().map_err(err)?;
    let p = t.get_rows(row0, count.min(10_000), col0, col1).map_err(err)?;
    let cols: Vec<Value> = p
        .cols
        .into_iter()
        .map(|c| {
            let v: Vec<Value> =
                c.v.iter()
                    .zip(&c.t)
                    .map(|(&x, &tag)| {
                        if tag == T_NUM && !x.is_finite() {
                            Value::String(if x > 0.0 { "Infinity" } else { "-Infinity" }.into())
                        } else {
                            json!(x)
                        }
                    })
                    .collect();
            json!({ "t": c.t, "v": v, "s": c.s })
        })
        .collect();
    Ok(json!({ "row0": p.row0, "count": p.count, "col0": p.col0, "cols": cols }))
}

/// Status-bar statistics for one column over a row range.
#[tauri::command]
pub async fn native_aggregate(
    app: AppHandle,
    engine: State<'_, Engine>,
    id: String,
    col: usize,
    row0: u64,
    row1: u64,
) -> Res<model::colstore::Aggregate> {
    let t = engine.table(&app, &id)?;
    let t = t.read().map_err(err)?;
    t.aggregate(col, row0, row1).map_err(err)
}

/// Sets column properties (`name`, `nf`, `width`, `style`; a key with null clears it) and saves them.
#[tauri::command]
pub async fn native_set_column_props(
    app: AppHandle,
    engine: State<'_, Engine>,
    id: String,
    col: usize,
    props: serde_json::Map<String, Value>,
) -> Res<Value> {
    let t = engine.table(&app, &id)?;
    let mut t = t.write().map_err(err)?;
    let dir = engine.root(&app)?.join(&id);
    let c = t.meta.cols.get_mut(col).ok_or("no such column")?;
    if let Some(v) = props.get("name") {
        c.name = v.as_str().map_or_else(|| v.to_string(), str::to_string);
    }
    if let Some(v) = props.get("nf") {
        c.nf = v.as_str().filter(|s| !s.is_empty()).map(str::to_string);
    }
    if let Some(v) = props.get("width") {
        c.width = v.as_f64();
    }
    if let Some(v) = props.get("style") {
        c.style = if v.is_null() { None } else { Some(v.clone()) };
    }
    t.meta.save(&dir).map_err(err)?;
    Ok(info_json(&id, &t.meta, &dir))
}

/// Deletes a stored table.
#[tauri::command]
pub async fn native_delete(app: AppHandle, engine: State<'_, Engine>, id: String) -> Res<()> {
    if !valid_id(&id) {
        return Err(format!("unknown data table {id}"));
    }
    engine.tables.lock().map_err(err)?.remove(&id);
    fs::remove_dir_all(engine.root(&app)?.join(&id)).map_err(err)
}

/// A data table as the cells of a sheet, for formulas the Rust workbook calculates (`calc.rs`): row 0 the
/// column names, then the rows as the table shows them (sorted, filtered), edits included.
pub(crate) struct TableRows(pub(crate) Arc<RwLock<Table>>);

impl model::book::external::Rows for TableRows {
    fn shape(&self) -> (u64, u32) {
        self.0.read().map_or((0, 0), |t| (t.display_rows(), u32::try_from(t.meta.cols.len()).unwrap_or(0)))
    }
    fn header(&self, col: u32) -> calc::Value {
        self.0
            .read()
            .ok()
            .and_then(|t| t.meta.cols.get(col as usize).map(|c| calc::Value::text(&c.name)))
            .unwrap_or(calc::Value::Blank)
    }
    fn column(&self, col: u32, row0: u64, count: usize) -> Vec<calc::Value> {
        use model::colstore::{T_BOOL, T_ERR, T_TEXT};
        let Ok(table) = self.0.read() else { return Vec::new() };
        let mut out = Vec::with_capacity(count);
        // in pieces: native_rows' limit
        let mut at = row0;
        while out.len() < count {
            let want = (count - out.len()).min(10_000);
            let Ok(p) = table.get_rows(at, want, col as usize, col as usize) else { break };
            let Some(cp) = p.cols.into_iter().next() else { break };
            if p.count == 0 {
                break;
            }
            for i in 0..p.count {
                let num = cp.v.get(i).copied().unwrap_or(0.0);
                out.push(match cp.t.get(i).copied().unwrap_or(0) {
                    T_NUM => calc::Value::Num(num),
                    T_TEXT => calc::Value::text(cp.s.as_ref().and_then(|s| s.get(i)).and_then(Option::as_deref).unwrap_or("")),
                    T_BOOL => calc::Value::Bool(num != 0.0),
                    T_ERR => calc::Value::Err(
                        model::colview::ERRORS
                            .iter()
                            .zip(0u8..)
                            .find(|x| (f64::from(x.1) - num).abs() < 0.5)
                            .map(|x| *x.0)
                            .and_then(calc::ErrCode::from_text)
                            .unwrap_or(calc::ErrCode::Value),
                    ),
                    _ => calc::Value::Blank,
                });
            }
            at += p.count as u64;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_cannot_escape_the_tables_folder() {
        assert!(valid_id(&new_id()));
        for bad in ["", "n-", "../x", "n-../../etc", "n-12/34", "t123", "n-xyz"] {
            assert!(!valid_id(bad), "{bad}");
        }
    }
}

