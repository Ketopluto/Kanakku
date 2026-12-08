// SPDX-License-Identifier: MIT OR Apache-2.0
//! The engines as the page calls them: one entry point taking a command name and JSON arguments, and a
//! store of PivotTable sources (sent once, then named by the page's id for them).
//!
//! Errors: `Err(text)` for a request that can't be answered (the page then uses its JavaScript engine);
//! [`UNKNOWN_SOURCE`] when a source is no longer held (the page sends it again). What the v0 engine would
//! throw comes back as `{"throw": message}`, for the page to throw.

use std::sync::Arc;

use calc::Value;
use rustc_hash::FxHashMap;
use serde_json::{json, Value as J};

use crate::flashfill::{self, Example, Inputs};
use crate::js::{self, from_json};
use crate::pivot::{self, Field, Source};
use crate::tools;

/// The error for a source the store no longer holds.
pub const UNKNOWN_SOURCE: &str = "datatools: unknown source";

/// How many sources a store keeps, and how many values in all.
const MAX_SOURCES: usize = 16;
const MAX_VALUES: usize = 8_000_000;

/// PivotTable sources by the page's id, least recently used first.
#[derive(Default)]
pub struct Store {
    sources: Vec<(u64, Source)>,
}

impl Store {
    fn put(&mut self, id: u64, src: Source) {
        self.sources.retain(|(i, _)| *i != id);
        self.sources.push((id, src));
        while self.sources.len() > MAX_SOURCES
            || (self.sources.len() > 1 && self.sources.iter().map(|(_, s)| s.size()).sum::<usize>() > MAX_VALUES)
        {
            self.sources.remove(0);
        }
    }
    fn get(&mut self, id: u64) -> Result<&Source, String> {
        let i = self.sources.iter().position(|(x, _)| *x == id).ok_or_else(|| UNKNOWN_SOURCE.to_string())?;
        let e = self.sources.remove(i);
        self.sources.push(e);
        Ok(&self.sources[self.sources.len() - 1].1)
    }
    /// The number of sources held.
    pub fn len(&self) -> usize {
        self.sources.len()
    }
    /// Whether no source is held.
    pub fn is_empty(&self) -> bool {
        self.sources.is_empty()
    }
}

fn arr(j: &J) -> &[J] {
    j.as_array().map_or(&[], Vec::as_slice)
}

/// Source rows; equal texts share one allocation (a column of a large source repeats a few texts).
fn rows_of(j: &J) -> Vec<Vec<Value>> {
    let mut texts: FxHashMap<&str, Arc<str>> = FxHashMap::default();
    arr(j)
        .iter()
        .map(|r| {
            arr(r)
                .iter()
                .map(|v| match v {
                    J::String(s) => Value::Text(texts.entry(s.as_str()).or_insert_with(|| Arc::from(s.as_str())).clone()),
                    _ => from_json(v),
                })
                .collect()
        })
        .collect()
}

fn opt_str(j: &J) -> Option<String> {
    j.as_str().filter(|s| !s.is_empty()).map(str::to_string)
}

fn id_of(args: &J) -> Result<u64, String> {
    args["id"].as_u64().ok_or_else(|| "datatools: no source id".to_string())
}

fn year_of(args: &J) -> i32 {
    args["year"].as_i64().and_then(|y| i32::try_from(y).ok()).unwrap_or(2026)
}

fn usize_of(j: &J) -> Option<usize> {
    j.as_u64().and_then(|x| usize::try_from(x).ok())
}

fn fields_json(src: &Source) -> J {
    J::Array(
        src.fields
            .iter()
            .enumerate()
            .map(|(j, f)| {
                json!({ "name": f.name, "col": j, "nf": f.nf, "date": f.date, "numeric": f.numeric,
                        "text": f.text, "nums": f.nums, "distinct": f.distinct })
            })
            .collect(),
    )
}

/// Answers one request as JSON text: what [`call`] answers, with a PivotTable's cells written straight out
/// (the page's transport; a large PivotTable has hundreds of thousands of cells).
///
/// # Errors
/// As [`call`].
pub fn call_text(store: &mut Store, cmd: &str, args: &J) -> Result<String, String> {
    if cmd == "pivot.compute" {
        let src = store.get(id_of(args)?)?;
        return Ok(match pivot::compute(src, &args["cfg"]) {
            Ok(res) => res.text(),
            Err(t) => json!({ "throw": t.0 }).to_string(),
        });
    }
    call(store, cmd, args).map(|j| j.to_string())
}

/// Answers one request.
///
/// # Errors
/// A request that can't be answered, or [`UNKNOWN_SOURCE`].
#[allow(clippy::too_many_lines)] // one arm per command
pub fn call(store: &mut Store, cmd: &str, args: &J) -> Result<J, String> {
    match cmd {
        "pivot.source" => {
            let id = id_of(args)?;
            let headers: Vec<(Value, Option<String>)> =
                arr(&args["headers"]).iter().zip(arr(&args["hnfs"]).iter().chain(std::iter::repeat(&J::Null))).map(|(v, nf)| (from_json(v), opt_str(nf))).collect();
            let cols: Vec<u32> = arr(&args["cols"]).iter().filter_map(|c| c.as_u64().and_then(|c| u32::try_from(c).ok())).collect();
            let nfs: Vec<Option<String>> = arr(&args["nfs"]).iter().map(opt_str).collect();
            match pivot::read_source(&headers, &cols, rows_of(&args["rows"]), &nfs) {
                Ok(src) => {
                    let fields = fields_json(&src);
                    store.put(id, src);
                    Ok(json!({ "fields": fields }))
                }
                Err(e) => Ok(json!({ "error": e })),
            }
        }
        "pivot.load" => {
            let id = id_of(args)?;
            let fields = arr(&args["fields"])
                .iter()
                .map(|f| Field {
                    name: js::jstr(f.get("name")),
                    nf: opt_str(&f["nf"]),
                    date: js::truthy(f.get("date")),
                    numeric: js::truthy(f.get("numeric")),
                    text: usize_of(&f["text"]).unwrap_or(0),
                    nums: usize_of(&f["nums"]).unwrap_or(0),
                    distinct: usize_of(&f["distinct"]).unwrap_or(0),
                })
                .collect();
            store.put(id, Source { fields, rows: rows_of(&args["rows"]) });
            Ok(J::Bool(true))
        }
        "pivot.drop" => {
            let id = id_of(args)?;
            store.sources.retain(|(i, _)| *i != id);
            Ok(J::Bool(true))
        }
        "pivot.compute" => {
            let src = store.get(id_of(args)?)?;
            Ok(match pivot::compute(src, &args["cfg"]) {
                Ok(res) => res.to_json(),
                Err(t) => json!({ "throw": t.0 }),
            })
        }
        "pivot.drill" => {
            let src = store.get(id_of(args)?)?;
            let (r, c) = (usize_of(&args["r"]), usize_of(&args["c"]));
            Ok(match pivot::compute(src, &args["cfg"]) {
                Ok(res) => match (r, c) {
                    (Some(r), Some(c)) => pivot::drill_rows(src, &res, r, c).map_or(J::Null, |v| json!(v)),
                    _ => J::Null,
                },
                Err(t) => json!({ "throw": t.0 }),
            })
        }
        "pivot.items" => {
            let src = store.get(id_of(args)?)?;
            Ok(pivot::field_items(src, &args["cfg"], &js::jstr(args.get("name"))))
        }
        "pivot.suggest" => {
            let src = store.get(id_of(args)?)?;
            Ok(pivot::suggest(src))
        }
        "ff.learn" => {
            let ex: Vec<Example> = arr(&args["examples"])
                .iter()
                .map(|e| Example { inputs: flashfill::inputs_of(&e["inputs"]), output: e["output"].as_str().map(flashfill::s16) })
                .collect();
            let others: Option<Vec<Inputs>> = args["others"].as_array().map(|a| a.iter().map(flashfill::inputs_of).collect());
            Ok(flashfill::learn(&ex, others.as_deref()).map_or(J::Null, |p| json!({ "program": flashfill::program_json(&p) })))
        }
        "ff.plan" => {
            let ex: Vec<(Inputs, flashfill::S16, bool)> = arr(&args["examples"])
                .iter()
                .map(|e| {
                    (flashfill::inputs_of(&e["inputs"]), flashfill::s16(e["output"].as_str().unwrap_or("")), js::truthy(e.get("num")))
                })
                .collect();
            let blanks: Vec<Inputs> = arr(&args["blanks"]).iter().map(flashfill::inputs_of).collect();
            let names: Vec<String> = arr(&args["names"]).iter().map(|n| n.as_str().unwrap_or("").to_string()).collect();
            Ok(flashfill::plan(&ex, &blanks, &names, year_of(args)))
        }
        "dt.match" => {
            let heads: Vec<Value> = arr(&args["heads"]).iter().map(from_json).collect();
            let crit_heads: Vec<Value> = arr(&args["critHeads"]).iter().map(from_json).collect();
            let crit = rows_of(&args["crit"]);
            let rows = rows_of(&args["rows"]);
            let nfs: Vec<Option<String>> = arr(&args["nfs"]).iter().map(opt_str).collect();
            let nfi = &args["nfi"];
            let texts = |i: usize, c: usize| {
                let k = usize_of(&nfi[i][c]).unwrap_or(0);
                let nf = if k == 0 { None } else { nfs.get(k - 1).cloned().flatten() };
                pivot::display_text(rows[i].get(c).unwrap_or(&Value::Blank), nf.as_deref())
            };
            Ok(match tools::match_rows(&heads, &crit_heads, &crit, &rows, texts, js::truthy(args.get("unique")), year_of(args)) {
                Ok(v) => json!(v),
                Err(e) => json!({ "throw": e }),
            })
        }
        "dt.transform" => {
            let kind = args["kind"].as_str().unwrap_or("");
            let out: Option<Vec<J>> =
                arr(&args["texts"]).iter().map(|t| tools::transform(kind, t.as_str().unwrap_or("")).map(J::String)).collect();
            out.map(J::Array).ok_or_else(|| format!("datatools: no transform {kind}"))
        }
        "dt.numbers" => {
            let y = year_of(args);
            Ok(J::Array(
                arr(&args["texts"])
                    .iter()
                    .map(|t| tools::text_number(t.as_str().unwrap_or(""), y).map_or(J::Null, |(v, f)| json!([js::num_json(v), f])))
                    .collect(),
            ))
        }
        "dt.split" => Ok(tools::split_many(arr(&args["texts"]), &args["opts"])),
        _ => Err(format!("datatools: no command {cmd}")),
    }
}
