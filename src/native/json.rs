// ---------- JSON ----------
const __JSON_DEPTH: usize = 500;
/// Reads JSON text and says what is wrong with it, in the same words as the other backends.
struct JsonText<'a> { s: &'a str, i: usize }
impl<'a> JsonText<'a> {
    fn bad<T>(&self, what: &str) -> Result<T, String> { Err(format!("invalid JSON: {}", what)) }
    fn place(&self) -> String { format!("character {}", self.s[..self.i].chars().count() + 1) }
    fn unexpected<T>(&self) -> Result<T, String> {
        match self.s[self.i..].chars().next() { Some(c) => self.bad(&format!("unexpected {} at {}", __quote(&c.to_string()), self.place())), None => self.bad("it ends too early") }
    }
    fn peek(&self) -> Option<u8> { self.s.as_bytes().get(self.i).copied() }
    fn next(&mut self) -> Option<u8> { while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) { self.i += 1; } self.peek() }
    fn value(&mut self, depth: usize) -> Result<V, String> {
        let c = match self.next() { Some(c) => c, None => return self.unexpected() };
        if c == b'{' || c == b'[' {
            if depth >= __JSON_DEPTH { return self.bad(&format!("more than {} levels", __JSON_DEPTH)); }
            let (list, end) = (c == b'[', if c == b'[' { b']' } else { b'}' });
            let (mut items, mut map) = (vec![], __map_from(vec![]));
            self.i += 1;
            if self.next() != Some(end) {
                loop {
                    if list { items.push(self.value(depth + 1)?); } else {
                        if self.next() != Some(b'"') { return self.unexpected(); }
                        let k = self.text()?;
                        if self.next() != Some(b':') { return self.unexpected(); }
                        self.i += 1;
                        let v = self.value(depth + 1)?;
                        map.put(V::Str(k), v);
                    }
                    if self.next() == Some(end) { break; }
                    if self.peek() != Some(b',') { return self.unexpected(); }
                    self.i += 1;
                }
            }
            self.i += 1;
            return Ok(if list { __variant("Arr", vec![__arrv(items)]) } else { __variant("Obj", vec![V::Map(Rc::new(RefCell::new(map)))]) });
        }
        if c == b'"' { return Ok(__variant("Str", vec![V::Str(self.text()?)])); }
        for (word, name, args) in [("true", "Bool", vec![V::Bool(true)]), ("false", "Bool", vec![V::Bool(false)]), ("null", "Null", vec![])] {
            if self.s[self.i..].starts_with(word) { self.i += word.len(); return Ok(__variant(name, args)); }
        }
        match self.number() { Some(n) => Ok(__variant("Num", vec![V::Float(n)])), None => self.unexpected() }
    }
    /// -?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?
    fn number(&mut self) -> Option<f64> {
        let (b, from) = (self.s.as_bytes(), self.i);
        let digits = |mut i: usize| { while i < b.len() && b[i].is_ascii_digit() { i += 1; } i };
        let whole = from + (b[from] == b'-') as usize;
        let mut end = if b.get(whole) == Some(&b'0') { whole + 1 } else { digits(whole) };
        if end == whole { return None; }
        if b.get(end) == Some(&b'.') { let e = digits(end + 1); if e > end + 1 { end = e; } }
        if matches!(b.get(end), Some(b'e' | b'E')) {
            let at = end + 1 + matches!(b.get(end + 1), Some(b'+' | b'-')) as usize;
            let e = digits(at);
            if e > at { end = e; }
        }
        self.i = end;
        self.s[from..end].parse().ok()
    }
    /// The four hex digits at i.
    fn hex(&self, i: usize) -> Option<u32> {
        let h = self.s.as_bytes().get(i..i + 4)?;
        if h.iter().all(|c| c.is_ascii_hexdigit()) { u32::from_str_radix(std::str::from_utf8(h).ok()?, 16).ok() } else { None }
    }
    fn text(&mut self) -> Result<String, String> {
        let from = self.i;
        let mut out = String::new();
        self.i += 1;
        loop {
            let start = self.i;
            while matches!(self.peek(), Some(c) if c >= 0x20 && c != b'"' && c != b'\\') { self.i += 1; }
            out.push_str(&self.s[start..self.i]);
            let c = if self.peek() == Some(b'"') { self.i += 1; return Ok(out); } else if self.peek() == Some(b'\\') { self.s.as_bytes().get(self.i + 1).copied() } else { None };
            self.i += 2;
            match c {
                Some(b'n') => out.push('\n'),
                Some(b't') => out.push('\t'),
                Some(b'r') => out.push('\r'),
                Some(b'b') => out.push('\u{8}'),
                Some(b'f') => out.push('\u{c}'),
                Some(c @ (b'"' | b'\\' | b'/')) => out.push(c as char),
                Some(b'u') if self.hex(self.i).is_some() => {
                    let mut code = self.hex(self.i).unwrap_or(0);
                    self.i += 4;
                    if (0xD800..0xDC00).contains(&code) && self.s[self.i..].starts_with("\\u") {
                        if let Some(low) = self.hex(self.i + 2).filter(|c| (0xDC00..0xE000).contains(c)) { code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00); self.i += 6; }
                    }
                    out.push(char::from_u32(code).unwrap_or('\u{fffd}'));
                }
                _ => { self.i = from; let place = self.place(); return self.bad(&format!("the string at {} is not valid", place)); }
            }
        }
    }
}
fn __json_parse(s: &str) -> V {
    let mut t = JsonText { s, i: 0 };
    match t.value(0).and_then(|v| if t.next().is_none() { Ok(v) } else { t.unexpected() }) { Ok(v) => __result_ok(v), Err(e) => __result_err(&e) }
}
fn __json_num(f: f64) -> String {
    if !f.is_finite() { return "null".to_string(); }
    if f == f.trunc() && f.abs() < 9007199254740992.0 { return format!("{}", f as i64); }
    if f.abs() >= 1e21 { return format!("{:e}", f).replace("e", "e+"); }
    if f.abs() < 1e-6 { return format!("{:e}", f); }
    format!("{}", f)
}
// JSON text of any value. Json variants stand for themselves; Some(x) is x and
// None is null; a struct or Map is an object, a HashSet or tuple an array; any
// other enum value is "Name", {"Name": x}, {"Name": [x, y]} or {"Name": {"field": x}}.
fn __json_stringify(v: &V) -> String { let mut out = String::new(); __json_write(&mut out, v); out }
fn __json_list(out: &mut String, xs: &mut dyn Iterator<Item = &V>) {
    out.push('[');
    for (i, x) in xs.enumerate() { if i > 0 { out.push(','); } __json_write(out, x); }
    out.push(']');
}
fn __json_fields(out: &mut String, fields: &[(String, V)]) {
    out.push('{');
    for (i, (k, x)) in fields.iter().enumerate() { if i > 0 { out.push(','); } __quote_into(out, k); out.push(':'); __json_write(out, x); }
    out.push('}');
}
fn __json_write(out: &mut String, v: &V) {
    match v {
        V::Int(i) => { use std::fmt::Write as _; let _ = write!(out, "{}", i); }
        V::Float(f) => out.push_str(&__json_num(*f)),
        V::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        V::Str(s) => __quote_into(out, s),
        V::Arr(a) => __json_list(out, &mut a.borrow().iter()),
        V::Set(m) => __json_list(out, &mut m.borrow().iter().map(|e| &e.0)),
        V::Map(m) => {
            out.push('{');
            for (i, (k, x)) in m.borrow().iter().enumerate() { if i > 0 { out.push(','); } __quote_into(out, &__disp(k)); out.push(':'); __json_write(out, x); }
            out.push('}');
        }
        V::Cell(c) => __json_write(out, &c.borrow()),
        V::Null | V::Closure(_) | V::Node(_) => out.push_str("null"),
        V::Obj(o) => {
            let o = o.borrow();
            if __opaque(&o) { return out.push_str("null"); }
            if !o.variant { return __json_fields(out, &o.fields); }
            match o.name.as_str() {
                "Null" | "None" => return out.push_str("null"),
                "Bool" | "Num" | "Str" | "Arr" | "Obj" | "Some" if o.items.len() == 1 => return __json_write(out, &o.items[0]),
                _ => {}
            }
            if o.fields.is_empty() && o.items.is_empty() { return __quote_into(out, &o.name); }
            out.push('{');
            __quote_into(out, &o.name);
            out.push(':');
            if !o.fields.is_empty() { __json_fields(out, &o.fields); } else if o.items.len() == 1 { __json_write(out, &o.items[0]); } else { __json_list(out, &mut o.items.iter()); }
            out.push('}');
        }
    }
}
