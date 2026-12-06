// SPDX-License-Identifier: MIT OR Apache-2.0
//! Headless command-line tool. Available now:
//!
//! - `cli import <file.csv> <table-dir>`: import a CSV into a data table, with timings;
//! - `cli rows <table-dir> <row0> <count>`: print displayed rows of a data table as JSON;
//! - `cli sort <table-dir> <col>:<asc|desc>[,...]`: sort a data table;
//! - `cli filter <table-dir> <json|null>`: filter a data table (`{"<col>": {values?, cond?}}`);
//! - `cli distinct <table-dir> <col> [limit]`: the filter-menu values of a column, as JSON;
//! - `cli find <table-dir> <text> [json-options]`: the next matching cell (`{fromRow, fromCol, matchCase,
//!   wholeCell, backwards}`), as JSON `[row, col]` or `null`;
//! - `cli export <table-dir> <out.csv> [delimiter]`: write the displayed rows as CSV;
//! - `cli shape <table-dir> <json>`: `{"insertRows":[row,n]}`, `{"deleteRows":[row,n]}`,
//!   `{"addColumn":[name,at]}`, `{"deleteColumns":[c0,c1]}` or `{"setCells":[[row,col,value],...]}`;
//! - `cli info <table-dir>`: rows and columns (name, kind, number format, formula) as JSON;
//! - `cli formula <table-dir> <col> <formula|null>`: make a column a calculated column (`=C2*D2`), or a plain
//!   column again with `null`.
//!
//! Recalc, convert, diff and check arrive from M2.

use std::path::Path;
use std::process::ExitCode;
use std::sync::atomic::AtomicBool;
use std::time::Instant;

fn usage() -> ExitCode {
    eprintln!(
        "usage:\n  cli import <file.csv> <table-dir> [--year Y] [--piece-mb N]\n  cli rows <table-dir> <row0> <count>\n  cli sort <table-dir> <col>:<asc|desc>[,...]\n  cli filter <table-dir> <json|null>\n  cli distinct <table-dir> <col> [limit]\n  cli find <table-dir> <text> [json-options]\n  cli export <table-dir> <out.csv> [delimiter]\n  cli shape <table-dir> <json>\n  cli formula <table-dir> <col> <formula|null>\n  cli replace <table-dir> <text> <replacement> [json-options] (year 2026, as import)\n  cli info <table-dir>"
    );
    ExitCode::from(2)
}

fn import(args: &[String]) -> Result<(), String> {
    let (src, dir) = (Path::new(&args[0]), Path::new(&args[1]));
    let mut year = 2026;
    let mut piece_mb = 16;
    let mut it = args[2..].iter();
    while let Some(a) = it.next() {
        let v = it.next().ok_or("missing value")?;
        match a.as_str() {
            "--year" => year = v.parse().map_err(|_| "bad --year")?,
            "--piece-mb" => piece_mb = v.parse().map_err(|_| "bad --piece-mb")?,
            _ => return Err(format!("unknown option {a}")),
        }
    }
    if dir.exists() && std::fs::read_dir(dir).map_err(|e| e.to_string())?.next().is_some() {
        return Err(format!("{} is not empty", dir.display()));
    }
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let name = src.file_stem().map_or_else(|| "Data".into(), |s| s.to_string_lossy().into_owned());
    let mut opts = io_csv::ImportOptions::new(name, year);
    opts.piece_bytes = piece_mb << 20;
    let t0 = Instant::now();
    let last = std::sync::Mutex::new(Instant::now());
    let meta = io_csv::import_csv(
        src,
        dir,
        &opts,
        &|p| {
            let mut l = last.lock().expect("progress lock");
            if l.elapsed().as_millis() >= 1000 {
                *l = Instant::now();
                eprintln!(
                    "  {:>6.1}s  {:>6} / {} MB  {} rows",
                    t0.elapsed().as_secs_f64(),
                    p.bytes >> 20,
                    p.total >> 20,
                    p.rows
                );
            }
        },
        &AtomicBool::new(false),
    )
    .map_err(|e| e.to_string())?;
    let secs = t0.elapsed().as_secs_f64();
    let size = meta.source.as_ref().map_or(0, |s| s.size);
    #[allow(clippy::cast_precision_loss)]
    let mbps = size as f64 / 1e6 / secs;
    println!("imported {} rows x {} columns in {secs:.2} s ({mbps:.0} MB/s)", meta.rows, meta.cols.len());
    for (i, c) in meta.cols.iter().enumerate() {
        println!("  {i:>2} {:<24} {:<7} {}", c.name, c.kind(), c.nf.as_deref().unwrap_or(""));
    }
    println!("{} blocks", meta.blocks.len());
    Ok(())
}

fn rows(args: &[String]) -> Result<(), String> {
    let t = model::colstore::Table::open(Path::new(&args[0])).map_err(|e| e.to_string())?;
    let row0: u64 = args[1].parse().map_err(|_| "bad row0")?;
    let count: usize = args[2].parse().map_err(|_| "bad count")?;
    let t0 = Instant::now();
    let p = t.get_rows(row0, count, 0, usize::MAX).map_err(|e| e.to_string())?;
    let ms = t0.elapsed().as_secs_f64() * 1000.0;
    println!("{}", serde_json::to_string(&p).map_err(|e| e.to_string())?);
    eprintln!("read {} rows in {ms:.2} ms", p.count);
    Ok(())
}

fn info(args: &[String]) -> Result<(), String> {
    let t = open_mut(&args[0])?;
    let cols: Vec<serde_json::Value> = t
        .meta
        .cols
        .iter()
        .enumerate()
        .map(|(i, c)| serde_json::json!({ "name": c.name, "kind": c.kind(), "nf": c.nf, "formula": t.formula_text(i) }))
        .collect();
    println!("{}", serde_json::json!({ "rows": t.display_rows(), "cols": cols }));
    Ok(())
}

fn open_mut(dir: &str) -> Result<model::colstore::Table, String> {
    model::colstore::Table::open(Path::new(dir)).map_err(|e| e.to_string())
}

fn sort(args: &[String]) -> Result<(), String> {
    let mut t = open_mut(&args[0])?;
    let keys: Vec<model::colview::SortKey> = args[1]
        .split(',')
        .map(|k| {
            let (c, d) = k.split_once(':').unwrap_or((k, "asc"));
            Ok(model::colview::SortKey { col: c.parse().map_err(|_| format!("bad column {c}"))?, asc: d != "desc" })
        })
        .collect::<Result<_, String>>()?;
    let cancel = AtomicBool::new(false);
    let t0 = Instant::now();
    t.sort(&keys, &model::colview::Control { progress: &|_, _| {}, cancel: &cancel }).map_err(|e| e.to_string())?;
    eprintln!("sorted {} rows in {:.2} s", t.meta.rows, t0.elapsed().as_secs_f64());
    Ok(())
}

fn filter(args: &[String]) -> Result<(), String> {
    let mut t = open_mut(&args[0])?;
    let filters: Option<std::collections::BTreeMap<usize, serde_json::Value>> =
        serde_json::from_str(&args[1]).map_err(|e| e.to_string())?;
    if let Some(f) = &filters {
        let needs = t.filter_display_needs(f, 2_000_000).map_err(|e| e.to_string())?;
        if !needs.is_empty() {
            return Err("this filter needs formatted numbers (a non-General column); use the app".into());
        }
    }
    let cancel = AtomicBool::new(false);
    let t0 = Instant::now();
    t.filter(
        filters,
        &std::collections::HashMap::new(),
        &model::colview::Control { progress: &|_, _| {}, cancel: &cancel },
    )
    .map_err(|e| e.to_string())?;
    eprintln!("{} of {} rows shown, in {:.2} s", t.display_rows(), t.meta.rows, t0.elapsed().as_secs_f64());
    Ok(())
}

fn distinct(args: &[String]) -> Result<(), String> {
    let t = open_mut(&args[0])?;
    let col: usize = args[1].parse().map_err(|_| "bad column")?;
    let limit: usize = args.get(2).map_or(Ok(10_000), |l| l.parse()).map_err(|_| "bad limit")?;
    let d = t.distinct(col, limit).map_err(|e| e.to_string())?;
    println!("{}", serde_json::to_string(&d).map_err(|e| e.to_string())?);
    Ok(())
}

fn find(args: &[String]) -> Result<(), String> {
    let t = open_mut(&args[0])?;
    let o: model::colview::FindOptions = args
        .get(2)
        .map_or_else(|| Ok(model::colview::FindOptions::default()), |j| serde_json::from_str(j))
        .map_err(|e| e.to_string())?;
    let all: Vec<usize> = (0..t.meta.cols.len()).collect();
    if !t.display_needs(&all, 2_000_000).map_err(|e| e.to_string())?.is_empty() {
        return Err("this table has formatted number columns; use the app".into());
    }
    let cancel = AtomicBool::new(false);
    let t0 = Instant::now();
    let hit = t
        .find(
            &args[1],
            &o,
            &std::collections::HashMap::new(),
            &model::colview::Control { progress: &|_, _| {}, cancel: &cancel },
        )
        .map_err(|e| e.to_string())?;
    eprintln!("searched in {:.2} s", t0.elapsed().as_secs_f64());
    println!("{}", serde_json::to_string(&hit).map_err(|e| e.to_string())?);
    Ok(())
}

fn export(args: &[String]) -> Result<(), String> {
    let t = open_mut(&args[0])?;
    let delim = args.get(2).and_then(|d| if d == "\\t" { Some('\t') } else { d.chars().next() }).unwrap_or(',');
    let all: Vec<usize> = (0..t.meta.cols.len()).collect();
    if !t.display_needs(&all, 2_000_000).map_err(|e| e.to_string())?.is_empty() {
        return Err("this table has formatted number columns; use the app".into());
    }
    let cancel = AtomicBool::new(false);
    let t0 = Instant::now();
    let mut out =
        std::io::BufWriter::with_capacity(1 << 20, std::fs::File::create(&args[1]).map_err(|e| e.to_string())?);
    let n = t
        .export_csv(
            &mut out,
            delim,
            false,
            &std::collections::HashMap::new(),
            &model::colview::Control { progress: &|_, _| {}, cancel: &cancel },
        )
        .map_err(|e| e.to_string())?;
    eprintln!("exported {n} rows in {:.2} s", t0.elapsed().as_secs_f64());
    Ok(())
}

fn shape(args: &[String]) -> Result<(), String> {
    let mut t = open_mut(&args[0])?;
    let op: serde_json::Value = serde_json::from_str(&args[1]).map_err(|e| e.to_string())?;
    let num = |v: &serde_json::Value, i: usize| v.get(i).and_then(serde_json::Value::as_u64).ok_or("bad argument");
    let r = if let Some(a) = op.get("insertRows") {
        t.insert_rows(num(a, 0)?, num(a, 1)?)
    } else if let Some(a) = op.get("deleteRows") {
        t.delete_rows(num(a, 0)?, num(a, 1)?)
    } else if let Some(a) = op.get("addColumn") {
        let at = a.get(1).and_then(serde_json::Value::as_u64).and_then(|x| usize::try_from(x).ok());
        t.add_column(a.get(0).and_then(serde_json::Value::as_str).unwrap_or(""), at)
    } else if let Some(a) = op.get("deleteColumns") {
        t.delete_columns(usize::try_from(num(a, 0)?).unwrap_or(0), usize::try_from(num(a, 1)?).unwrap_or(0))
    } else if let Some(cells) = op.get("setCells").and_then(serde_json::Value::as_array) {
        let parsed = cells
            .iter()
            .map(|c| -> Result<_, String> {
                let row = c.get(0).and_then(serde_json::Value::as_u64).ok_or("bad row")?;
                let col = c
                    .get(1)
                    .and_then(serde_json::Value::as_u64)
                    .and_then(|x| usize::try_from(x).ok())
                    .ok_or("bad col")?;
                Ok((row, col, model::coledit::CellValue::from_json(c.get(2).unwrap_or(&serde_json::Value::Null))?))
            })
            .collect::<Result<Vec<_>, String>>()?;
        t.set_cells(&parsed)
    } else {
        return Err("unknown shape operation".into());
    };
    r.map_err(|e| e.to_string())?;
    eprintln!("{} of {} rows shown", t.display_rows(), t.live_rows());
    Ok(())
}

fn set_formula(args: &[String]) -> Result<(), String> {
    let mut t = open_mut(&args[0])?;
    let col: usize = args[1].parse().map_err(|_| "bad column")?;
    let text = (args[2] != "null").then_some(args[2].as_str());
    let cancel = AtomicBool::new(false);
    let t0 = Instant::now();
    t.set_column_formula(col, text, &model::colview::Control { progress: &|_, _| {}, cancel: &cancel })
        .map_err(|e| e.to_string())?;
    eprintln!("computed in {:.2} s", t0.elapsed().as_secs_f64());
    Ok(())
}

/// Replace All; prints the number of cells changed.
fn replace(args: &[String]) -> Result<(), String> {
    let mut t = open_mut(&args[0])?;
    let opts: model::colreplace::ReplaceOptions = match args.get(3) {
        Some(j) => serde_json::from_str(j).map_err(|e| e.to_string())?,
        None => model::colreplace::ReplaceOptions::default(),
    };
    let cancel = AtomicBool::new(false);
    let t0 = Instant::now();
    let n = t
        .replace_all(
            &args[1],
            &args[2],
            &opts,
            2026,
            &model::colview::Control { progress: &|_, _| {}, cancel: &cancel },
        )
        .map_err(|e| e.to_string())?;
    eprintln!("replaced in {:.2} s", t0.elapsed().as_secs_f64());
    println!("{n}");
    Ok(())
}

/// The general-purpose allocator: much faster than the system one when many threads allocate (formula
/// evaluation creates and frees small values per row).
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let r = match (args.first().map(String::as_str), args.len()) {
        (Some("import"), n) if n >= 3 => import(&args[1..]),
        (Some("rows"), 4) => rows(&args[1..]),
        (Some("sort"), 3) => sort(&args[1..]),
        (Some("filter"), 3) => filter(&args[1..]),
        (Some("distinct"), 3 | 4) => distinct(&args[1..]),
        (Some("find"), 3 | 4) => find(&args[1..]),
        (Some("export"), 3 | 4) => export(&args[1..]),
        (Some("shape"), 3) => shape(&args[1..]),
        (Some("formula"), 4) => set_formula(&args[1..]),
        (Some("replace"), 4 | 5) => replace(&args[1..]),
        (Some("info"), 2) => info(&args[1..]),
        (Some("--version"), _) => {
            println!("{} {}", env!("CARGO_PKG_NAME"), env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        _ => return usage(),
    };
    match r {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("error: {e}");
            ExitCode::FAILURE
        }
    }
}
