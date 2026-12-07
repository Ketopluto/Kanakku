// SPDX-License-Identifier: MIT OR Apache-2.0
//! Cell styles for normal sheets: a set of attributes (number format `nf`, font, fill, borders, alignment,
//! protection, ...) with JSON values, as v0 keeps them (legacy/js/core/engine.js `OX.Style`). The UI owns
//! their meaning; the engine reads only the facts formulas need ([`Style::facts`]).

use std::collections::BTreeMap;
use std::sync::Arc;

use serde_json::Value as Json;

/// A style: attributes in name order. Never empty (no attributes is "no style": `None`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Style(BTreeMap<String, Json>);

impl Style {
    /// The style of these attributes, cleaned as v0's `Style.intern`: null, `false` and empty-text values
    /// are dropped, as is the General number format; nothing left is no style.
    #[must_use]
    pub fn new(attrs: impl IntoIterator<Item = (String, Json)>) -> Option<Arc<Self>> {
        let map: BTreeMap<String, Json> = attrs
            .into_iter()
            .filter(|(k, v)| {
                !(v.is_null()
                    || *v == Json::Bool(false)
                    || v.as_str() == Some("")
                    || (k == "nf" && v.as_str() == Some("General")))
            })
            .collect();
        (!map.is_empty()).then(|| Arc::new(Self(map)))
    }

    /// A style with one attribute.
    #[must_use]
    pub fn one(name: &str, value: Json) -> Option<Arc<Self>> {
        Self::new([(name.to_string(), value)])
    }

    /// `base` with a patch applied (v0 `Style.merge`): a null value removes the attribute.
    #[must_use]
    pub fn merge(base: Option<&Self>, patch: &BTreeMap<String, Json>) -> Option<Arc<Self>> {
        let mut map = base.map(|b| b.0.clone()).unwrap_or_default();
        for (k, v) in patch {
            if v.is_null() {
                map.remove(k);
            } else {
                map.insert(k.clone(), v.clone());
            }
        }
        Self::new(map)
    }

    /// An attribute.
    #[must_use]
    pub fn get(&self, name: &str) -> Option<&Json> {
        self.0.get(name)
    }

    /// The attributes.
    pub fn iter(&self) -> impl Iterator<Item = (&String, &Json)> {
        self.0.iter()
    }

    /// The number format code.
    #[must_use]
    pub fn nf(&self) -> Option<&str> {
        self.0.get("nf").and_then(Json::as_str)
    }

    /// What formulas read (CELL): number format, horizontal alignment, lock.
    #[must_use]
    pub fn facts(&self) -> calc::CellStyle {
        let text = |k: &str| self.0.get(k).and_then(Json::as_str).map(str::to_string);
        calc::CellStyle {
            nf: text("nf"),
            align: text("align").or_else(|| text("halign")),
            locked: self.0.get("locked").and_then(Json::as_bool),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn cleans_and_merges_as_v0() {
        assert_eq!(Style::new([("nf".to_string(), json!("General"))]), None);
        assert_eq!(Style::new([("b".to_string(), json!(false))]), None);
        let base = Style::new([("b".to_string(), json!(true)), ("nf".to_string(), json!("0.00"))]).expect("style");
        let patch: BTreeMap<String, Json> =
            [("nf".to_string(), Json::Null), ("fc".to_string(), json!("#ff0000"))].into();
        let m = Style::merge(Some(&base), &patch).expect("merged");
        assert_eq!(m.nf(), None);
        assert_eq!(m.get("fc"), Some(&json!("#ff0000")));
        assert_eq!(m.facts().nf, None);
    }
}
