// ---- values as text ----
/// A number: the shortest digits that give it back, never with an exponent. Zero has no sign.
fn __num_into(out: &mut String, f: f64) {
    use std::fmt::Write as _;
    if f.is_infinite() { out.push_str(if f < 0.0 { "-inf" } else { "inf" }); } else { let _ = write!(out, "{}", if f == 0.0 { 0.0 } else { f }); }
}
fn __num(f: f64) -> String { let mut out = String::new(); __num_into(&mut out, f); out }
/// A number with p decimals; what lies in the middle goes to the even digit.
fn __fixed(f: f64, p: usize) -> String { if f.is_finite() { format!("{:.*}", p, if f == 0.0 { 0.0 } else { f }) } else { __num(f) } }
/// Text in quotes, as JSON has it.
fn __quote_into(out: &mut String, s: &str) {
    use std::fmt::Write as _;
    out.push('"');
    let mut from = 0;
    for (i, b) in s.bytes().enumerate() {
        if b >= 0x20 && b != b'"' && b != b'\\' { continue; }
        out.push_str(&s[from..i]);
        from = i + 1;
        match b {
            b'"' => out.push_str("\\\""),
            b'\\' => out.push_str("\\\\"),
            b'\n' => out.push_str("\\n"),
            b'\r' => out.push_str("\\r"),
            b'\t' => out.push_str("\\t"),
            8 => out.push_str("\\b"),
            12 => out.push_str("\\f"),
            _ => { let _ = write!(out, "\\u{:04x}", b); }
        }
    }
    out.push_str(&s[from..]);
    out.push('"');
}
fn __quote(s: &str) -> String { let mut out = String::with_capacity(s.len() + 2); __quote_into(&mut out, s); out }
fn __list_into(out: &mut String, open: &str, items: &mut dyn Iterator<Item = &V>, close: &str) {
    out.push_str(open);
    for (i, x) in items.enumerate() { if i > 0 { out.push_str(", "); } __disp_into(out, x, true); }
    out.push_str(close);
}
fn __disp_into(out: &mut String, v: &V, debug: bool) {
    use std::fmt::Write as _;
    match v {
        V::Str(s) => if debug { __quote_into(out, s) } else { out.push_str(s) },
        V::Int(i) => { let _ = write!(out, "{}", i); }
        V::Float(f) => __num_into(out, *f),
        V::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        V::Null => out.push_str("()"),
        V::Arr(a) => __list_into(out, "[", &mut a.borrow().iter(), "]"),
        V::Set(m) => __list_into(out, "{", &mut m.borrow().iter().map(|e| &e.0), "}"),
        V::Map(m) => {
            out.push('{');
            for (i, (k, x)) in m.borrow().iter().enumerate() {
                if i > 0 { out.push_str(", "); }
                __disp_into(out, k, true);
                out.push_str(": ");
                __disp_into(out, x, true);
            }
            out.push('}');
        }
        V::Obj(o) => {
            let o = o.borrow();
            if __opaque(&o) { return out.push_str(&o.name); }
            out.push_str(__struct_name(&o.name));
            if !o.fields.is_empty() {
                out.push_str(" { ");
                for (i, (k, x)) in o.fields.iter().enumerate() {
                    if i > 0 { out.push_str(", "); }
                    out.push_str(k);
                    out.push_str(": ");
                    __disp_into(out, x, true);
                }
                out.push_str(" }");
            } else if !o.items.is_empty() { __list_into(out, "(", &mut o.items.iter(), ")"); } else if !o.variant { out.push_str(" {}"); }
        }
        V::Closure(_) => out.push_str("<closure>"),
        V::Node(n) => out.push_str(if n.kind == Kind::Effect { "<Effect>" } else { "<Signal>" }),
        V::Cell(c) => __disp_into(out, &c.borrow(), debug),
    }
}
fn __disp(v: &V) -> String { match v { V::Str(s) => s.clone(), _ => { let mut out = String::new(); __disp_into(&mut out, v, false); out } } }
fn __disp_debug(v: &V) -> String { let mut out = String::new(); __disp_into(&mut out, v, true); out }
fn __fmt(fmt: &str, args: &[&V]) -> String {
    let mut out = String::with_capacity(fmt.len() + 16 * args.len());
    let mut ai = 0usize;
    let mut rest = fmt;
    while let Some(open) = rest.find(['{', '}']) {
        let brace = rest.as_bytes()[open] as char;
        out.push_str(&rest[..open]);
        rest = &rest[open + 1..];
        if let Some(r) = rest.strip_prefix(brace) { out.push(brace); rest = r; continue; }
        if brace == '}' { out.push('}'); continue; }
        let close = match rest.find('}') { Some(c) => c, None => { out.push('{'); continue; } };
        let spec = &rest[..close];
        rest = &rest[close + 1..];
        let val = args.get(ai).copied().unwrap_or(&V::Null);
        ai += 1;
        if spec.is_empty() { __disp_into(&mut out, val, false); } else { out.push_str(&__fmt_spec(spec, val)); }
    }
    out.push_str(rest);
    out
}
fn __fmt_spec(spec: &str, val: &V) -> String {
    let mut text = if spec.contains('?') { __disp_debug(val) } else { __disp(val) };
    let mut inner: &str = match spec.find(':') { Some(p) => &spec[p + 1..], None => "" };
    if let Some(rest) = inner.strip_prefix('.') {
        let end = rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len());
        if let Ok(p) = rest[..end].parse::<usize>() {
            inner = &rest[end..];
            match val {
                V::Float(f) => text = __fixed(*f, p),
                V::Int(n) => text = __fixed(*n as f64, p),
                V::Str(s) => text = s.chars().take(p).collect(),
                _ => {}
            }
        }
    }
    let align = inner.chars().next().filter(|c| matches!(c, '<' | '>' | '^'));
    if align.is_some() { inner = &inner[1..]; }
    let width = if inner.bytes().all(|b| b.is_ascii_digit()) { inner.parse::<usize>().unwrap_or(0) } else { 0 };
    let pad = width.saturating_sub(text.chars().count());
    if pad == 0 { return text; }
    let left = match align { Some('<') => 0, Some('^') => pad / 2, _ => pad };
    format!("{}{}{}", " ".repeat(left), text, " ".repeat(pad - left))
}
fn __out_write(s: &str) {
    let mut so = std::io::stdout().lock();
    let _ = so.write_all(s.as_bytes());
    let _ = so.flush();
}
fn __err_write(s: &str) {
    let mut se = std::io::stderr().lock();
    let _ = se.write_all(s.as_bytes());
    let _ = se.flush();
}
fn __print(fmt: &str, args: &[&V]) { let mut s = __fmt(fmt, args); s.push('\n'); __out_write(&s); }
fn __print_raw(fmt: &str, args: &[&V]) { __out_write(&__fmt(fmt, args)); }
fn __eprint(fmt: &str, args: &[&V]) { let mut s = __fmt(fmt, args); s.push('\n'); __err_write(&s); }
fn __eprint_raw(fmt: &str, args: &[&V]) { __err_write(&__fmt(fmt, args)); }

// ---- text as values ----
/// White space as JavaScript has it: a byte order mark is, a next line character is not.
fn __space(c: char) -> bool { c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace()) }
fn __trim(s: &str) -> &str { s.trim_matches(__space) }
const __I64_MAX: i64 = (1 << 53) - 1;
fn __int_range(ty: &str) -> (i64, i64) {
    match ty {
        "i8" => (-128, 127), "i16" => (-32768, 32767), "i32" => (-2147483648, 2147483647),
        "u8" => (0, 255), "u16" => (0, 65535), "u32" => (0, 4294967295),
        "u64" | "usize" => (0, __I64_MAX),
        _ => (-__I64_MAX, __I64_MAX),
    }
}
/// The value of the type that the whole text says, or None.
fn __read(s: &str, ty: &str) -> Option<V> {
    if ty == "str" { return Some(__strv(s)); }
    if ty == "char" { let mut all = s.chars(); return if all.next().is_some() && all.next().is_none() { Some(__strv(s)) } else { None }; }
    let t = __trim(s);
    match ty {
        "bool" => match t { "true" => Some(V::Bool(true)), "false" => Some(V::Bool(false)), _ => None },
        "f64" | "f32" => t.parse::<f64>().ok().map(V::Float),
        _ => { let (lo, hi) = __int_range(ty); t.parse::<i64>().ok().filter(|n| *n >= lo && *n <= hi).map(V::Int) }
    }
}
/// The text itself is not part of the message: it may be a secret.
fn __unreadable(ty: &str) -> String { format!("cannot parse this text as {}", ty) }
fn __str_parse(s: &str, ty: &str) -> V { match __read(s, ty) { Some(v) => __result_ok(v), None => __result_err(&__unreadable(ty)) } }
fn __int(v: &V, line: i64) -> i64 {
    match v {
        V::Str(s) => match __read(s, "i64") { Some(V::Int(n)) => n, _ => __trap(&__unreadable("i64"), line) },
        V::Float(f) => __nearest(*f, -__I64_MAX, __I64_MAX),
        _ => __as_i64(v, line),
    }
}
fn __float(v: &V, line: i64) -> f64 { match v { V::Str(s) => match __read(s, "f64") { Some(V::Float(f)) => f, _ => __trap(&__unreadable("f64"), line) }, _ => __as_f64(v) } }

// ---- order ----
fn __eq(a: &V, b: &V) -> bool {
    match (a, b) {
        (V::Int(x), V::Int(y)) => x == y,
        (V::Float(x), V::Float(y)) => x == y,
        (V::Int(x), V::Float(y)) => (*x as f64) == *y,
        (V::Float(x), V::Int(y)) => *x == (*y as f64),
        (V::Bool(x), V::Bool(y)) => x == y,
        (V::Str(x), V::Str(y)) => x == y,
        (V::Null, V::Null) => true,
        (V::Arr(x), V::Arr(y)) => {
            let x = x.borrow(); let y = y.borrow();
            x.len() == y.len() && x.iter().zip(y.iter()).all(|(p, q)| __eq(p, q))
        }
        (V::Map(x), V::Map(y)) | (V::Set(x), V::Set(y)) => {
            let x = x.borrow(); let y = y.borrow();
            x.len() == y.len() && x.iter().all(|(k, v)| y.find(k).map_or(false, |i| __eq(v, &y.items[i].1)))
        }
        // The same handle has another address in another thread.
        (V::Obj(x), V::Obj(y)) if __opaque(&x.borrow()) => Rc::ptr_eq(x, y) || matches!((x.borrow().fields.first(), y.borrow().fields.first()), (Some((k, a)), Some((_, b))) if k == "id" && __eq(a, b)),
        (V::Obj(x), V::Obj(y)) => {
            let x = x.borrow(); let y = y.borrow();
            (x.name == y.name || __struct_name(&x.name) == __struct_name(&y.name)) && x.variant == y.variant && x.items.len() == y.items.len()
                && x.items.iter().zip(y.items.iter()).all(|(p, q)| __eq(p, q))
                && x.fields.len() == y.fields.len()
                && x.fields.iter().all(|(k, v)| match y.fields.iter().find(|(k2, _)| k2 == k) { Some((_, v2)) => __eq(v, v2), None => false })
        }
        (V::Closure(x), V::Closure(y)) => Rc::ptr_eq(x, y),
        (V::Node(x), V::Node(y)) => Rc::ptr_eq(x, y),
        (V::Cell(x), other) => __eq(&x.borrow(), other),
        (other, V::Cell(y)) => __eq(other, &y.borrow()),
        _ => false,
    }
}

/// The order of Rust: false before true, sequences element by element, None before Some(_); NaN comes last.
fn __cmp_val(a: &V, b: &V) -> i64 {
    if __is_num(a) && __is_num(b) {
        if matches!(a, V::Float(_)) || matches!(b, V::Float(_)) {
            let x = __as_f64(a); let y = __as_f64(b);
            return if x < y { -1 } else if x > y { 1 } else { x.is_nan() as i64 - y.is_nan() as i64 };
        }
        let x = __as_i64(a, 0); let y = __as_i64(b, 0);
        return if x < y { -1 } else if x > y { 1 } else { 0 };
    }
    if let (V::Str(x), V::Str(y)) = (a, b) {
        return if x < y { -1 } else if x > y { 1 } else { 0 };
    }
    if let (V::Bool(x), V::Bool(y)) = (a, b) { return *x as i64 - *y as i64; }
    if let (V::Arr(x), V::Arr(y)) = (a, b) { return __cmp_seq(&x.borrow(), &y.borrow()); }
    if let (V::Obj(x), V::Obj(y)) = (a, b) {
        let (x, y) = (x.borrow(), y.borrow());
        let rank = |n: &str| (n == "Some" || n == "Err") as i64;
        return if x.name == y.name { __cmp_seq(&x.items, &y.items) } else { rank(&x.name) - rank(&y.name) };
    }
    0
}
fn __cmp_seq(a: &[V], b: &[V]) -> i64 {
    for (x, y) in a.iter().zip(b) { let c = __cmp_val(x, y); if c != 0 { return c; } }
    a.len().cmp(&b.len()) as i64
}
/// What a comparison closure says: a number, or "a comes before b" as a bool.
fn __order(f: &V, a: &V, b: &V) -> i64 {
    let ask = |x: &V, y: &V| __call_value(f, &mut [x.clone(), y.clone()]);
    match ask(a, b) {
        V::Bool(before) => __truthy(&ask(b, a)) as i64 - before as i64,
        c => __as_i64(&c, 0),
    }
}
/// The first smallest or, like Rust, the last largest element.
fn __best(items: impl Iterator<Item = V>, min: bool, cmp: impl Fn(&V, &V) -> i64) -> Option<V> {
    items.reduce(|m, x| { let c = cmp(&x, &m); if if min { c < 0 } else { c >= 0 } { x } else { m } })
}

// ---- numbers and operators whose types only the values tell ----
#[inline]
fn __is_num(v: &V) -> bool { matches!(v, V::Int(_) | V::Float(_)) }
#[inline]
fn __as_f64(v: &V) -> f64 { match v { V::Float(f) => *f, V::Int(i) => *i as f64, _ => __not_a("number", v) } }
#[inline]
fn __as_i64(v: &V, line: i64) -> i64 {
    match v { V::Int(i) => *i, V::Float(f) => *f as i64, V::Bool(b) => *b as i64, _ => __trap("cannot cast value to integer", line) }
}
#[inline]
fn __arith(op: &str, a: &V, b: &V, line: i64) -> V {
    if let (V::Str(x), V::Str(y)) = (a, b) { return V::Str([x.as_str(), y.as_str()].concat()); }
    if !__is_num(a) || !__is_num(b) { __trap("arithmetic on non-numbers", line); }
    if matches!(a, V::Float(_)) || matches!(b, V::Float(_)) {
        let x = __as_f64(a); let y = __as_f64(b);
        return V::Float(match op { "+" => x + y, "-" => x - y, "*" => x * y, "/" => x / y, "%" => x % y, _ => 0.0 });
    }
    let x = __as_i64(a, line) as i128;
    let y = __as_i64(b, line) as i128;
    let r: i128 = match op {
        "+" => x + y,
        "-" => x - y,
        "*" => x * y,
        "/" => { if y == 0 { __trap("division by zero", line); } x / y }
        "%" => { if y == 0 { __trap("remainder by zero", line); } x % y }
        _ => 0,
    };
    V::Int(r as i64)
}
#[inline]
fn __cmp(op: &str, a: &V, b: &V) -> bool {
    if __is_num(a) && __is_num(b) {
        if matches!(a, V::Float(_)) || matches!(b, V::Float(_)) {
            let x = __as_f64(a); let y = __as_f64(b);
            return match op { "<" => x < y, "<=" => x <= y, ">" => x > y, _ => x >= y };
        }
        let x = __as_i64(a, 0); let y = __as_i64(b, 0);
        return match op { "<" => x < y, "<=" => x <= y, ">" => x > y, _ => x >= y };
    }
    if let (V::Str(x), V::Str(y)) = (a, b) {
        return match op { "<" => x < y, "<=" => x <= y, ">" => x > y, _ => x >= y };
    }
    false
}
fn __bitop(op: &str, a: &V, b: &V, line: i64) -> V {
    let x = __as_i64(a, line);
    let y = __as_i64(b, line);
    V::Int(match op { "&" => x & y, "|" => x | y, "^" => x ^ y, "<<" => __shli(x, y, line), _ => __shri(x, y, line) })
}
/// Text and more text behind it.
#[inline]
fn __append(v: &mut V, more: &str) { match v { V::Str(s) => s.push_str(more), _ => __not_a("text", v) } }
#[inline]
fn __concat(mut v: V, more: &str) -> V { __append(&mut v, more); v }
fn __append_field(v: &V, name: &str, more: &str, line: i64) {
    match v { V::Obj(o) => if let Some(f) = o.borrow_mut().fields.iter_mut().find(|(k, _)| k == name) { return __append(&mut f.1, more); }, _ => {} }
    __get_field(v, name, line);
}
fn __negated(v: &V, line: i64) -> V { match v { V::Float(f) => V::Float(-f), _ => V::Int(__as_i64(v, line).wrapping_neg()) } }
fn __len(v: &V, line: i64) -> i64 {
    match v {
        V::Arr(a) => a.borrow().len() as i64,
        V::Map(m) | V::Set(m) => m.borrow().len() as i64,
        V::Str(s) => __str_len(s),
        _ => __trap("len() of a value with no length", line),
    }
}
fn __idx(v: &V, idx: &V, line: i64) -> V {
    match v {
        V::Map(m) => {
            let m = m.borrow();
            match m.find(idx) { Some(i) => m.items[i].1.clone(), None => __trap(&format!("no entry found for key {}", __disp(idx)), line) }
        }
        V::Arr(a) => {
            let i = __as_i64(idx, line);
            let items = a.borrow();
            if i < 0 || i as usize >= items.len() { __oob(items.len(), i, line); }
            items[i as usize].clone()
        }
        V::Str(s) => {
            let i = __as_i64(idx, line);
            match if i < 0 { None } else { s.chars().nth(i as usize) } { Some(c) => V::Str(c.to_string()), None => __oob(s.chars().count(), i, line) }
        }
        _ => __trap("cannot index this value", line),
    }
}
fn __set_idx(v: &V, idx: &V, val: V, line: i64) {
    match v {
        V::Map(m) => { m.borrow_mut().put(idx.clone(), val); }
        V::Arr(a) => {
            let i = __as_i64(idx, line);
            let mut items = a.borrow_mut();
            if i < 0 || i as usize >= items.len() { __oob(items.len(), i, line); }
            items[i as usize] = val;
        }
        _ => __trap("indexed assignment on a non-collection value", line),
    }
}

// ---- lists, copies, conversions ----
fn __range(lo: i64, hi: i64, incl: bool, line: i64) -> V {
    let end = if incl { hi } else { hi - 1 };
    if end - lo > 10000000 { __trap("range is too large to materialize", line); }
    __arrv((lo..=end).map(V::Int).collect())
}
// What a for loop runs over: a string gives its chars, a map its (key, value) pairs.
fn __items(v: V) -> V {
    match &v {
        V::Str(s) => __arrv(__str_chars(s)),
        V::Map(m) => __arrv(m.borrow().iter().map(|(k, x)| __arrv(vec![k.clone(), x.clone()])).collect()),
        V::Set(m) => __arrv(__HashSet_to_vec(m)),
        _ => v,
    }
}
/// A copy that shares nothing that can change. Closures, signals and handles stay the ones they are.
fn __clone(v: &V) -> V {
    let pairs = |m: &Dict| {
        let mut c = m.borrow().clone();
        for e in c.items.iter_mut() { *e = (__clone(&e.0), __clone(&e.1)); }
        Rc::new(RefCell::new(c))
    };
    match v {
        V::Arr(a) => __arrv(a.borrow().iter().map(__clone).collect()),
        V::Map(m) => V::Map(pairs(m)),
        V::Set(m) => V::Set(pairs(m)),
        V::Obj(o) if !__opaque(&o.borrow()) => {
            let o = o.borrow();
            let fields = o.fields.iter().map(|(k, x)| (k.clone(), __clone(x))).collect();
            V::Obj(Rc::new(RefCell::new(Obj { name: o.name.clone(), variant: o.variant, fields, items: o.items.iter().map(__clone).collect() })))
        }
        _ => v.clone(),
    }
}
#[inline]
fn __count(n: i64, line: i64) -> usize { if n < 0 { __trap("repeat count must be non-negative", line); } n as usize }
fn __repeat(v: V, n: i64, line: i64) -> V {
    let n = __count(n, line);
    let mut out: Vec<V> = Vec::with_capacity(n);
    if n > 0 { for _ in 1..n { out.push(__clone(&v)); } out.push(v); }
    __arrv(out)
}
// The integer in lo..=hi that is nearest to a float, on the way to zero; 0 for NaN.
#[inline(always)]
fn __nearest(v: f64, lo: i64, hi: i64) -> i64 { (v as i64).clamp(lo, hi) }
#[inline(always)]
fn __wrap(n: i64) -> i64 { (n << 10) >> 10 } // the integers that wrap have 54 bits, as on every backend
#[inline(always)]
fn __saturate(n: i64) -> i64 { n.clamp(-__I64_MAX, __I64_MAX) }
#[inline(always)]
fn __unsigned(n: i64) -> i64 { if n < 0 { n + (1 << 53) } else { n } }
fn __code(v: &V) -> i64 { match v { V::Str(s) => s.chars().next().map_or(0, |c| c as i64), _ => 0 } }
fn __char(n: i64, line: i64) -> V { match u32::try_from(n).ok().and_then(char::from_u32) { Some(c) => V::Str(c.to_string()), None => __trap(&format!("{} is not a char", n), line) } }
/// An integer in a narrow type: it wraps around.
fn __narrow(v: &V, ty: &str, line: i64) -> V {
    let n = __as_i64(v, line);
    V::Int(match ty { "i8" => n as i8 as i64, "u8" => n as u8 as i64, "i16" => n as i16 as i64, "u16" => n as u16 as i64, "i32" => n as i32 as i64, "u32" => n as u32 as i64, _ => n })
}

// ---- unboxed: used where the types are known ----
#[inline]
fn __divi(a: i64, b: i64, line: i64) -> i64 { if b == 0 { __trap("division by zero", line); } a.wrapping_div(b) }
#[inline]
fn __modi(a: i64, b: i64, line: i64) -> i64 { if b == 0 { __trap("remainder by zero", line); } a.wrapping_rem(b) }
#[inline]
fn __shli(a: i64, b: i64, line: i64) -> i64 { if b < 0 || b >= 64 { __trap("shift amount out of range [0, 64)", line); } a.wrapping_shl(b as u32) }
#[inline]
fn __shri(a: i64, b: i64, line: i64) -> i64 { if b < 0 || b >= 64 { __trap("shift amount out of range [0, 64)", line); } a.wrapping_shr(b as u32) }
#[inline]
fn __ixi(v: &V, i: i64, line: i64) -> i64 {
    if let V::Arr(a) = v { if let Some(V::Int(x)) = a.borrow().get(i as usize) { return *x; } }
    __as_i64(&__idx(v, &V::Int(i), line), line)
}
#[inline]
fn __ixf(v: &V, i: i64, line: i64) -> f64 {
    if let V::Arr(a) = v { if let Some(V::Float(x)) = a.borrow().get(i as usize) { return *x; } }
    __as_f64(&__idx(v, &V::Int(i), line))
}
#[inline]
fn __ixb(v: &V, i: i64, line: i64) -> bool {
    if let V::Arr(a) = v { if let Some(V::Bool(x)) = a.borrow().get(i as usize) { return *x; } }
    __truthy(&__idx(v, &V::Int(i), line))
}
#[inline]
fn __setix(v: &V, i: i64, val: V, line: i64) {
    if let V::Arr(a) = v { if let Some(slot) = a.borrow_mut().get_mut(i as usize) { *slot = val; return; } }
    __set_idx(v, &V::Int(i), val, line)
}
#[cold]
fn __oob(len: usize, i: i64, line: i64) -> ! { __trap(&format!("index out of bounds: the len is {} but the index is {}", len, i), line) }
#[inline]
fn __nat_get<T: Copy>(v: &[T], i: i64, line: i64) -> T { match v.get(i as usize) { Some(x) => *x, None => __oob(v.len(), i, line) } }
#[inline]
fn __nat_slot<T>(v: &mut [T], i: i64, line: i64) -> &mut T { let n = v.len(); match v.get_mut(i as usize) { Some(x) => x, None => __oob(n, i, line) } }
