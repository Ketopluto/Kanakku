// SPDX-License-Identifier: MIT OR Apache-2.0
//! Headless command-line tool. Available now:
//!
//! - `cli import <file.csv> <table-dir>`: import a CSV into a data table, with timings;
//! - `cli rows <table-dir> <row0> <count>`: print rows of a data table as JSON.
//!
//! Recalc, convert, diff and check arrive from M2.

use std::path::Path;
use std::process::ExitCode;
use std::sync::atomic::AtomicBool;
use std::time::Instant;

fn usage() -> ExitCode {
    eprintln!(
        "usage:\n  cli import <file.csv> <table-dir> [--year Y] [--piece-mb N]\n  cli rows <table-dir> <row0> <count>"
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

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let r = match (args.first().map(String::as_str), args.len()) {
        (Some("import"), n) if n >= 3 => import(&args[1..]),
        (Some("rows"), 4) => rows(&args[1..]),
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
