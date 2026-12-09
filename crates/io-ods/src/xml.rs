// SPDX-License-Identifier: MIT OR Apache-2.0
//! v0 `parseXml` (legacy/js/io/ods.js): order-preserving, forgiving XML into elements `{q, a, c}`, with a
//! handler that sees each element open and close and may drop it from its parent when it closes (streaming:
//! table rows are read and dropped one by one).

use std::borrow::Cow;

use numfmt::input::js_trim;

/// A child: text (entities decoded) or an element.
#[derive(Debug, Clone)]
pub enum Child<'a> {
    /// Text.
    Text(Cow<'a, str>),
    /// An element.
    El(El<'a>),
}

/// An element: qualified name, attributes in order, children in order.
#[derive(Debug, Clone, Default)]
pub struct El<'a> {
    /// Qualified name (`table:table-cell`).
    pub q: &'a str,
    /// Attributes as written (a repeated name: the last value wins, as in a JavaScript object).
    pub a: Vec<(&'a str, Cow<'a, str>)>,
    /// Children.
    pub c: Vec<Child<'a>>,
}

impl<'a> El<'a> {
    /// An attribute's value.
    pub fn att(&self, q: &str) -> Option<&str> {
        self.a.iter().rev().find(|(k, _)| *k == q).map(|(_, v)| &**v)
    }
    /// The child elements.
    pub fn els(&self) -> impl Iterator<Item = &El<'a>> {
        self.c.iter().filter_map(|x| match x {
            Child::El(e) => Some(e),
            Child::Text(_) => None,
        })
    }
    /// The child elements named `q` (`kidsQ`).
    pub fn kids<'s>(&'s self, q: &'s str) -> impl Iterator<Item = &'s El<'a>> {
        self.els().filter(move |e| e.q == q)
    }
    /// The first child element named `q` (`kidQ`).
    pub fn kid(&self, q: &str) -> Option<&El<'a>> {
        self.els().find(|e| e.q == q)
    }
    /// The first element named `q` below this one, depth first (`findDeep`).
    pub fn find_deep(&self, q: &str) -> Option<&El<'a>> {
        for x in self.els() {
            if x.q == q {
                return Some(x);
            }
            if let Some(f) = x.find_deep(q) {
                return Some(f);
            }
        }
        None
    }
}

/// What the reader does as elements open and close.
pub trait Handler<'a> {
    /// An element opened (`stack`: its ancestors, the document first).
    fn open(&mut self, _el: &El<'a>, _stack: &[El<'a>]) {}
    /// An element closed; true drops it from its parent.
    fn close(&mut self, _el: &El<'a>, _stack: &[El<'a>]) -> bool {
        false
    }
}

/// No handler.
pub struct NoHandler;
impl Handler<'_> for NoHandler {}

fn is_ws(c: u8) -> bool {
    matches!(c, b' ' | b'\t' | b'\n' | b'\r')
}

fn is_text_el(q: &str) -> bool {
    q.starts_with("text:")
        || q == "office:annotation"
        || q == "number:text"
        || q == "number:currency-symbol"
        || q == "dc:creator"
        || q == "dc:date"
}

/// JavaScript `/^\s*$/`.
fn all_js_ws(s: &str) -> bool {
    js_trim(s).is_empty()
}

/// `decEnt`: the five XML entities and character references (others are left as written).
pub fn dec_ent(s: &str) -> Cow<'_, str> {
    if !s.contains('&') {
        return Cow::Borrowed(s);
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        let tail = &rest[i + 1..];
        let end = tail.find(';');
        let rep = end.and_then(|e| {
            let body = &tail[..e];
            let b = body.as_bytes();
            let ok = if let Some(h) = body.strip_prefix("#x").or_else(|| body.strip_prefix("#X")) {
                !h.is_empty() && h.bytes().all(|c| c.is_ascii_hexdigit())
            } else if let Some(d) = body.strip_prefix('#') {
                !d.is_empty() && d.bytes().all(|c| c.is_ascii_digit())
            } else {
                !b.is_empty() && b.iter().all(u8::is_ascii_alphabetic)
            };
            if !ok {
                return None;
            }
            let r = if let Some(num) = body.strip_prefix('#') {
                let cp = if num.starts_with(['x', 'X']) { u64::from_str_radix(&num[1..], 16) } else { num.parse::<u64>() };
                match cp {
                    Ok(cp) if cp <= 0x10_FFFF => Some(char::from_u32(u32::try_from(cp).unwrap_or(0xFFFD)).unwrap_or('\u{FFFD}').to_string()),
                    _ => None,
                }
            } else {
                match body {
                    "amp" => Some("&".into()),
                    "lt" => Some("<".into()),
                    "gt" => Some(">".into()),
                    "quot" => Some("\"".into()),
                    "apos" => Some("'".into()),
                    _ => None,
                }
            };
            Some((r, e))
        });
        match rep {
            Some((Some(r), e)) => {
                out.push_str(&r);
                rest = &tail[e + 1..];
            }
            Some((None, e)) => {
                out.push('&');
                out.push_str(&tail[..=e]);
                rest = &tail[e + 1..];
            }
            None => {
                out.push('&');
                rest = tail;
            }
        }
    }
    out.push_str(rest);
    Cow::Owned(out)
}

fn find_from(src: &str, i: usize, pat: &str) -> Option<usize> {
    src.get(i..).and_then(|s| s.find(pat)).map(|k| k + i)
}

fn close_top<'a>(stack: &mut Vec<El<'a>>, h: &mut dyn Handler<'a>) {
    let Some(el) = stack.pop() else { return };
    let drop = h.close(&el, stack);
    if !drop {
        if let Some(p) = stack.last_mut() {
            p.c.push(Child::El(el));
        }
    }
}

/// Parses XML text into a document element `#doc` (what the handler didn't drop).
pub fn parse<'a>(src: &'a str, h: &mut dyn Handler<'a>) -> El<'a> {
    let b = src.as_bytes();
    let n = b.len();
    let mut stack: Vec<El<'a>> = vec![El { q: "#doc", ..El::default() }];
    let mut i = if src.starts_with('\u{FEFF}') { 3 } else { 0 };
    while i < n {
        let lt = find_from(src, i, "<").unwrap_or(n);
        if lt > i && stack.len() > 1 {
            let t = &src[i..lt];
            let cur = stack.last_mut().expect("stack");
            if !all_js_ws(t) || is_text_el(cur.q) {
                cur.c.push(Child::Text(dec_ent(t)));
            }
        }
        if lt >= n {
            break;
        }
        let c1 = b.get(lt + 1).copied();
        if c1 == Some(b'?') {
            i = find_from(src, lt + 2, "?>").map_or(n, |e| e + 2);
            continue;
        }
        if c1 == Some(b'!') {
            if src[lt..].starts_with("<!--") {
                i = find_from(src, lt + 4, "-->").map_or(n, |e| e + 3);
                continue;
            }
            if src[lt..].starts_with("<![CDATA[") {
                let e = find_from(src, lt + 9, "]]>");
                if stack.len() > 1 {
                    let t = &src[lt + 9..e.unwrap_or(n)];
                    stack.last_mut().expect("stack").c.push(Child::Text(Cow::Borrowed(t)));
                }
                i = e.map_or(n, |e| e + 3);
                continue;
            }
            i = find_from(src, lt, ">").map_or(n, |e| e + 1);
            continue;
        }
        if c1 == Some(b'/') {
            let e = find_from(src, lt + 2, ">");
            let q = js_trim(src.get(lt + 2..e.unwrap_or(n)).unwrap_or(""));
            if let Some(k) = (1..stack.len()).rev().find(|&k| stack[k].q == q) {
                while stack.len() > k {
                    close_top(&mut stack, h);
                }
            }
            i = e.map_or(n, |e| e + 1);
            continue;
        }
        let mut j = lt + 1;
        while j < n && !matches!(b[j], b' ' | b'\t' | b'\n' | b'\r' | b'/' | b'>') {
            j += 1;
        }
        let mut el = El { q: &src[lt + 1..j], ..El::default() };
        let mut self_close = false;
        loop {
            while j < n && is_ws(b[j]) {
                j += 1;
            }
            if j >= n {
                break;
            }
            let ch = b[j];
            if ch == b'>' {
                j += 1;
                break;
            }
            if ch == b'/' {
                self_close = true;
                j = find_from(src, j, ">").map_or(n, |e| e + 1);
                break;
            }
            let mut k = j;
            while k < n && !matches!(b[k], b'=' | b'>' | b'/') && !is_ws(b[k]) {
                k += 1;
            }
            let an = &src[j..k];
            while k < n && is_ws(b[k]) {
                k += 1;
            }
            if b.get(k) != Some(&b'=') {
                j = if k == j { k + 1 } else { k };
                continue;
            }
            k += 1;
            while k < n && is_ws(b[k]) {
                k += 1;
            }
            let quote = b.get(k).copied();
            if quote != Some(b'"') && quote != Some(b'\'') {
                j = k;
                continue;
            }
            let qs = if quote == Some(b'"') { "\"" } else { "'" };
            let e = find_from(src, k + 1, qs).unwrap_or(n);
            let v = dec_ent(&src[k + 1..e]);
            el.a.push((an, v));
            j = e + 1;
        }
        h.open(&el, &stack);
        if self_close {
            let drop = h.close(&el, &stack);
            if !drop {
                stack.last_mut().expect("stack").c.push(Child::El(el));
            }
        } else {
            stack.push(el);
        }
        i = j;
    }
    while stack.len() > 1 {
        close_top(&mut stack, h);
    }
    stack.pop().unwrap_or_default()
}

/// `textOf`: the plain text of a paragraph or span (`text:s`, `text:tab`, `text:line-break`; notes skipped).
pub fn text_of(el: &El<'_>) -> String {
    let mut s = String::new();
    for x in &el.c {
        match x {
            Child::Text(t) => s.push_str(t),
            Child::El(x) => {
                let ln = lname(x.q);
                match ln {
                    "s" => {
                        let n = crate::js::number(x.att("text:c").unwrap_or(""));
                        let n = if n.is_nan() || n == 0.0 { 1.0 } else { n };
                        s.push_str(&" ".repeat(crate::js::repeat_count(n.max(1.0))));
                    }
                    "tab" => s.push('\t'),
                    "line-break" => s.push('\n'),
                    "annotation" | "note" => {}
                    _ => s.push_str(&text_of(x)),
                }
            }
        }
    }
    s
}

/// `parasText`: the text of each paragraph or heading.
pub fn paras_text(el: &El<'_>) -> Vec<String> {
    el.els().filter(|x| x.q == "text:p" || x.q == "text:h").map(text_of).collect()
}

/// The local name (`table-cell` of `table:table-cell`).
pub fn lname(q: &str) -> &str {
    q.find(':').map_or(q, |i| &q[i + 1..])
}
