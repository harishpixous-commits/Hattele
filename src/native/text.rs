// ---- dates and money ----
fn __days_from_civil(y0: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y0 - 1 } else { y0 };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2).div_euclid(5) + d - 1;
    era * 146097 + yoe * 365 + yoe.div_euclid(4) - yoe.div_euclid(100) + doy - 719468
}
fn __civil_from_days(z0: i64) -> (i64, i64, i64) {
    let z = z0 + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe.div_euclid(1460) + doe.div_euclid(36524) - doe.div_euclid(146096)).div_euclid(365);
    let doy = doe - (365 * yoe + yoe.div_euclid(4) - yoe.div_euclid(100));
    let mp = (5 * doy + 2).div_euclid(153);
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + (m <= 2) as i64, m, doy - (153 * mp + 2).div_euclid(5) + 1)
}
/// Takes text apart from the left.
struct Scan<'a> { s: &'a str }
impl<'a> Scan<'a> {
    fn eat(&mut self, any: &[char]) -> Option<char> { let c = self.s.chars().next().filter(|c| any.contains(c))?; self.s = &self.s[c.len_utf8()..]; Some(c) }
    /// Between least and most decimal digits.
    fn digits(&mut self, least: usize, most: usize) -> Option<&'a str> {
        let n = self.s.bytes().take(most).take_while(|b| b.is_ascii_digit()).count();
        if n < least { return None; }
        let (d, rest) = self.s.split_at(n);
        self.s = rest;
        Some(d)
    }
    fn number(&mut self, n: usize) -> Option<i64> { self.digits(n, n)?.parse().ok() }
}
/// The parts of 2024-01-31T10:20:30.123+05:30: year to milliseconds, and the minutes of the zone.
fn __date_parts(s: &str) -> Option<([i64; 7], i64)> {
    let mut t = Scan { s: __trim(s) };
    let y = t.number(4)?;
    t.eat(&['-'])?;
    let mo = t.number(2)?;
    t.eat(&['-'])?;
    let d = t.number(2)?;
    let (mut p, mut zone) = ([y, mo, d, 0, 0, 0, 0], 0);
    if t.eat(&['T', ' ']).is_some() {
        p[3] = t.number(2)?;
        t.eat(&[':'])?;
        p[4] = t.number(2)?;
        if t.eat(&[':']).is_some() {
            p[5] = t.number(2)?;
            if t.eat(&['.']).is_some() { let f = t.digits(1, 3)?; p[6] = f.parse::<i64>().ok()? * [100, 10, 1][f.len() - 1]; }
        }
        t.s = t.s.trim_start_matches(__space);
        match t.eat(&['Z', '+', '-']) {
            Some(c) if c != 'Z' => { let h = t.number(2)?; t.eat(&[':']); zone = (h * 60 + t.number(2)?) * if c == '-' { -1 } else { 1 }; }
            _ => {}
        }
    }
    if t.s.is_empty() { Some((p, zone)) } else { None }
}
fn __date_parse_ms(s: &str) -> V {
    let ([y, mo, d, h, mi, sec, ms], zone) = match __date_parts(s) { Some(p) => p, None => return __result_err(&format!("invalid ISO date: {}", s)) };
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    if mo < 1 || mo > 12 || d < 1 || d > [31, if leap { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo as usize - 1] { return __result_err(&format!("invalid calendar date: {}", s)); }
    if h > 23 || mi > 59 || sec > 59 { return __result_err(&format!("invalid time of day: {}", s)); }
    __result_ok(V::Int(__days_from_civil(y, mo, d) * 86400000 + ((h * 60 + mi) * 60 + sec) * 1000 + ms - zone * 60000))
}
fn __date_format_ms(ms: i64) -> String {
    let (y, mo, d) = __civil_from_days(ms.div_euclid(86400000));
    let t = ms.rem_euclid(86400000);
    let rest = if t % 1000 != 0 { format!(".{:03}", t % 1000) } else { String::new() };
    let year = if (0..=9999).contains(&y) { format!("{:04}", y) } else { format!("{:+07}", y) };
    format!("{}-{:02}-{:02}T{:02}:{:02}:{:02}{}Z", year, mo, d, t / 3600000, t / 60000 % 60, t / 1000 % 60, rest)
}
fn __money_parse(s: &str) -> V {
    let plain = __trim(s).replace(',', "");
    let (neg, rest) = match plain.strip_prefix('-') { Some(r) => (true, r), None => (false, plain.as_str()) };
    let (whole, cents) = rest.split_once('.').unwrap_or((rest, "00"));
    let digits = |t: &str| !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit());
    let total = if digits(whole) && digits(cents) && cents.len() <= 2 { format!("{}{:0<2}", whole, cents).parse::<i64>().ok().filter(|n| *n <= __I64_MAX) } else { None };
    match total { Some(n) => __result_ok(V::Int(if neg { -n } else { n })), None => __result_err(&format!("invalid money amount: {}", s)) }
}
fn __money_format(cents: i64) -> String {
    let a = cents.unsigned_abs();
    let whole = (a / 100).to_string();
    let mut out = String::from(if cents < 0 { "-" } else { "" });
    for (i, c) in whole.chars().enumerate() { if i > 0 && (whole.len() - i) % 3 == 0 { out.push(','); } out.push(c); }
    format!("{}.{:02}", out, a % 100)
}

// ---- URLs, forms, cookies, CSV ----
fn __url_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() { if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') { out.push(b as char); } else { out.push_str(&format!("%{:02X}", b)); } }
    out
}
/// Text with the bytes that its %41 stand for.
fn __unescape_url(s: &str) -> String {
    let b = s.as_bytes();
    let hex = |i: usize| b.get(i).and_then(|c| (*c as char).to_digit(16));
    let (mut out, mut i): (Vec<u8>, usize) = (Vec::with_capacity(b.len()), 0);
    while i < b.len() {
        if b[i] == b'%' { if let (Some(x), Some(y)) = (hex(i + 1), hex(i + 2)) { out.push((x * 16 + y) as u8); i += 3; continue; } }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}
fn __url_decode(s: &str) -> String { __unescape_url(&s.replace('+', " ")) }
/// A Map of texts; a later pair takes the place of one with the same key.
fn __text_map(pairs: impl Iterator<Item = (String, String)>) -> V {
    let mut m = __map_from(vec![]);
    for (k, v) in pairs { m.put(V::Str(k), V::Str(v)); }
    V::Map(Rc::new(RefCell::new(m)))
}
fn __url_query_parse(q: &str) -> V {
    __text_map(q.split('&').filter(|p| !p.is_empty()).map(|p| { let (k, v) = p.split_once('=').unwrap_or((p, "")); (__url_decode(k), __url_decode(v)) }))
}
fn __url_query_build(m: &Dict) -> String {
    let mut all: Vec<(String, String)> = m.borrow().iter().map(|(k, v)| (__disp(k), __disp(v))).collect();
    all.sort();
    all.iter().map(|(k, v)| format!("{}={}", __url_encode(k), __url_encode(v))).collect::<Vec<String>>().join("&")
}
fn __query_get(q: &str, name: &str) -> String { __map_get(&__url_query_parse(q), &__strv(name)).map_or(String::new(), |v| __disp(&v)) }
fn __parse_cookies(h: &str) -> V {
    __text_map(h.split(';').filter_map(|p| __trim(p).split_once('=')).filter(|(k, _)| !k.is_empty()).map(|(k, v)| (__trim(k).to_string(), __trim(v).to_string())))
}
/// A name and a value that can stand in a header: nothing in them may start another one.
fn __header(what: &str, name: &str, value: &str, line: i64) {
    if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b"_!#$%&'*+.^`|~-".contains(&b)) { __trap(&format!("{}: {} is not a valid name", what, __quote(name)), line); }
    if value.bytes().any(|b| (b < 0x20 && b != b'\t') || b == 0x7f || (b == b';' && what == "make_cookie")) { __trap(&format!("{}: the value of {} has a character that is not allowed", what, name), line); }
}
fn __make_cookie(name: &str, value: &str, age: i64, line: i64) -> String { __header("make_cookie", name, value, line); format!("{}={}; Path=/; HttpOnly; Max-Age={}", name, value, age) }
/// What stands in quotes behind a name and a "=" that begin a parameter.
fn __quoted_param(s: &str, name: &str) -> Option<String> {
    let mark = format!("{}=\"", name);
    let at = s.match_indices(mark.as_str()).map(|(i, _)| i).find(|i| s[..*i].chars().next_back().map_or(true, |c| c == ';' || __space(c)))? + mark.len();
    Some(s[at..at + s[at..].find('"')?].to_string())
}
fn __multipart_parse(body: &str, boundary: &str) -> Vec<V> {
    let mark = format!("--{}", boundary);
    let mut out = vec![];
    for part in body.split(mark.as_str()).skip(1) {
        if part.starts_with("--") { break; }
        let seg = part.strip_prefix("\r\n").or_else(|| part.strip_prefix('\n')).unwrap_or(part);
        let (head, data) = seg.split_once("\r\n\r\n").or_else(|| seg.split_once("\n\n")).unwrap_or(("", seg));
        let data = data.strip_suffix("\r\n").or_else(|| data.strip_suffix('\n')).unwrap_or(data);
        let (mut name, mut filename, mut kind) = (String::new(), String::new(), String::new());
        for line in head.split('\n') {
            let (key, value) = match line.strip_suffix('\r').unwrap_or(line).split_once(':') { Some((k, v)) => (__trim(k).to_lowercase(), __trim(v)), None => continue };
            if key == "content-type" { kind = value.to_string(); }
            if key != "content-disposition" { continue; }
            if let Some(n) = __quoted_param(value, "name") { name = n; }
            if let Some(f) = __quoted_param(value, "filename") { filename = f; }
        }
        out.push(__text_map([("name", name), ("filename", filename), ("content_type", kind), ("data", data.to_string())].into_iter().map(|(k, v)| (k.to_string(), v))));
    }
    out
}
fn __csv_parse(text: &str) -> V {
    let (mut rows, mut row, mut field, mut quoted): (Vec<V>, Vec<V>, String, bool) = (vec![], vec![], String::new(), false);
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if quoted {
            if ch != '"' { field.push(ch); } else if chars.peek() == Some(&'"') { field.push('"'); chars.next(); } else { quoted = false; }
        } else if ch == '"' && field.is_empty() { quoted = true; }
        else if ch == ',' { row.push(V::Str(std::mem::take(&mut field))); }
        else if ch == '\n' || (ch == '\r' && chars.peek() != Some(&'\n')) { row.push(V::Str(std::mem::take(&mut field))); rows.push(__arrv(std::mem::take(&mut row))); }
        else if ch != '\r' { field.push(ch); }
    }
    if quoted { return __result_err("unterminated quoted CSV field"); }
    if !field.is_empty() || !row.is_empty() { row.push(V::Str(field)); rows.push(__arrv(row)); }
    __result_ok(__arrv(rows))
}
fn __csv_build(rows: &Arr) -> String {
    let field = |f: &V| { let s = __disp(f); if s.contains(['"', ',', '\n', '\r']) { format!("\"{}\"", s.replace('"', "\"\"")) } else { s } };
    rows.borrow().iter().map(|r| __as_vec(r).borrow().iter().map(field).collect::<Vec<String>>().join(",")).collect::<Vec<String>>().join("\n")
}

// ---- base64 for text, tokens ----
/// The bytes that base64 text stands for; url: with - and _ in place of + and /.
fn __b64_bytes(s: &str, url: bool) -> Option<Vec<u8>> {
    let all: String = if url { s.to_string() } else { s.chars().filter(|c| !matches!(c, ' ' | '\t' | '\r' | '\n')).collect() };
    let t = all.trim_end_matches('=');
    let pad = all.len() - t.len();
    if pad > 2 || t.len() % 4 == 1 || (pad > 0 && all.len() % 4 != 0) { return None; }
    let (mut out, mut bits, mut n) = (Vec::with_capacity(t.len() * 3 / 4), 0u32, 0);
    for c in t.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' if !url => 62,
            b'/' if !url => 63,
            b'-' if url => 62,
            b'_' if url => 63,
            _ => return None,
        };
        bits = (bits << 6) | v as u32;
        n += 6;
        if n >= 8 { n -= 8; out.push((bits >> n) as u8); }
    }
    Some(out)
}
fn __b64_decode(s: &str) -> Option<Vec<u8>> { __b64_bytes(s, false) }
fn __base64_encode(s: &str) -> String { __b64_encode(s.as_bytes()) }
fn __base64_decode(s: &str) -> V { match __b64_bytes(s, false) { Some(b) => __result_ok(V::Str(String::from_utf8_lossy(&b).into_owned())), None => __result_err("invalid base64") } }
fn __b64url(data: &[u8]) -> String { __b64_encode(data).replace('+', "-").replace('/', "_").trim_end_matches('=').to_string() }
fn __base64url_encode(s: &str) -> String { __b64url(s.as_bytes()) }
fn __base64url_decode(s: &str) -> V { match __b64_bytes(s, true) { Some(b) => __result_ok(V::Str(String::from_utf8_lossy(&b).into_owned())), None => __result_err("invalid base64url") } }
fn __jwt_mac(secret: &str, data: &str) -> String { __b64url(&__hmac_sha256(secret.as_bytes(), data.as_bytes())) }
fn __jwt_sign(secret: &str, payload: &str) -> String {
    let data = format!("{}.{}", __base64url_encode("{\"alg\":\"HS256\",\"typ\":\"JWT\"}"), __base64url_encode(payload));
    let mac = __jwt_mac(secret, &data);
    format!("{}.{}", data, mac)
}
/// Does the token name the one algorithm that counts? A token that asks for another one is never valid.
fn __jwt_is_hs256(token: &str) -> bool {
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() != 3 { return false; }
    let head = match __b64_bytes(parts[0], true) { Some(b) => __json_parse(&String::from_utf8_lossy(&b)), None => return false };
    if !__is_var(&head, "Ok") || !__is_var(&__variant_arg0(&head), "Obj") { return false; }
    match __map_get(&__variant_arg0(&__variant_arg0(&head)), &__strv("alg")) { Some(a) => __is_var(&a, "Str") && __eq(&__variant_arg0(&a), &__strv("HS256")), None => false }
}
fn __jwt_verify(secret: &str, token: &str) -> bool {
    match token.rfind('.') { Some(at) => __jwt_is_hs256(token) && __secure_compare(&__jwt_mac(secret, &token[..at]), &token[at + 1..]), None => false }
}
fn __jwt_claims(token: &str) -> V { let parts: Vec<&str> = token.split('.').collect(); if parts.len() == 3 { __base64url_decode(parts[1]) } else { __result_err("malformed JWT") } }
fn __log(level: usize, msg: &V) {
    let names = ["debug", "info", "warn", "error"];
    let least = std::env::var("HATTELE_LOG_LEVEL").ok().and_then(|v| names.iter().position(|n| *n == v.to_lowercase())).unwrap_or(1);
    if level >= least { __err_write(&format!("{{\"ts\":\"{}\",\"level\":\"{}\",\"msg\":{}}}\n", __date_format_ms(__time_ms()), names[level], __quote(&__disp(msg)))); }
}
fn __log_debug(msg: &V) { __log(0, msg) }
fn __log_info(msg: &V) { __log(1, msg) }
fn __log_warn(msg: &V) { __log(2, msg) }
fn __log_error(msg: &V) { __log(3, msg) }
fn __texts(v: &Arr) -> Vec<String> { v.borrow().iter().map(__disp).collect() }
fn __has_flag(list: &Arr, name: &str) -> bool { let pre = format!("{}=", name); __texts(list).iter().any(|t| t == name || t.starts_with(&pre)) }
fn __flag_value(list: &Arr, name: &str, fallback: &str) -> String {
    let (items, pre) = (__texts(list), format!("{}=", name));
    match items.iter().position(|t| t == name) {
        Some(i) => items.get(i + 1).cloned(),
        None => items.iter().find_map(|t| t.strip_prefix(pre.as_str()).map(str::to_string)),
    }.unwrap_or_else(|| fallback.to_string())
}
fn __positionals(list: &Arr) -> Vec<V> {
    let items = __texts(list);
    let (mut out, mut i) = (vec![], 0);
    while i < items.len() {
        let t = &items[i];
        i += 1;
        if t == "--" { out.extend(items[i..].iter().map(|t| __strv(t))); break; }
        if !t.starts_with('-') || t == "-" { out.push(__strv(t)); } else if !t.contains('=') && i < items.len() && !items[i].starts_with('-') { i += 1; }
    }
    out
}
fn __uuid_v4() -> String {
    let mut b = __random_bytes(16);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = __hex(&b);
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}
