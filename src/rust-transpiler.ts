// Hattele -> Rust transpiler (AOT native backend).
// Emits a single-file Rust program: a small erased-value runtime prelude
// plus one Rust function per Hattele function (uniform Vec<V> calling
// convention). Build with: hattele build --target rust  (emits .rs)
//                          hattele build --aot        (invokes rustc)
// Closures dispatch through a generated __call_fn table; method calls use
// a generated __dispatch_method table. AOT supports serve/serve_ws/ws_*,
// raw TCP/UDP, pg_*/my_* wire drivers, and multipart parsing (std only).
// Still JS-backend-only in AOT: SQLite db_*/gzip/regex (clear runtime
// errors) - use --native there. --target wasm compiles the same prelude
// for wasm32-wasip1 (socket/process calls limited by the WASI host).

// Marks the end of the prelude in emitted Rust so the CLI can compile the
// prelude once into a cached rlib and link each program against it.
export const RUST_PRELUDE_MARKER = "// __HT_PRELUDE_END__";

const RUST_PRELUDE = String.raw`
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream, UdpSocket};
use std::rc::Rc;

#[derive(Clone)]
enum V {
    Null,
    Int(i64),
    Float(f64),
    Bool(bool),
    Str(String),
    Arr(Rc<RefCell<Vec<V>>>),
    Obj(Rc<RefCell<Obj>>),
    Map(Rc<RefCell<HtMap>>),
    Closure(Rc<Closure>),
    Cell(Rc<RefCell<V>>),
}
struct Obj { name: String, variant: bool, fields: Vec<(String, V)>, items: Vec<V> }
struct Closure { id: usize, caps: Vec<V> }

// Dispatch + closure tables live in the generated program crate. The prelude
// calls them through this hook so it can be compiled into a reusable rlib.
type __HtDispatchFn = fn(&V, &str, Vec<V>) -> Option<V>;
type __HtCallFn = fn(usize, Vec<V>, Vec<V>) -> V;
struct __HtHooks { dispatch: __HtDispatchFn, call: __HtCallFn }
static __HT_HOOKS: std::sync::OnceLock<__HtHooks> = std::sync::OnceLock::new();
fn __ht_install(dispatch: __HtDispatchFn, call: __HtCallFn) {
    let _ = __HT_HOOKS.set(__HtHooks { dispatch, call });
}
fn __ht_dispatch(recv: &V, name: &str, args: Vec<V>) -> Option<V> {
    match __HT_HOOKS.get() { Some(h) => (h.dispatch)(recv, name, args), None => None }
}
fn __ht_call(id: usize, args: Vec<V>, caps: Vec<V>) -> V {
    match __HT_HOOKS.get() { Some(h) => (h.call)(id, args, caps), None => __trap("runtime hook not installed", 0) }
}

#[cold]
#[inline(never)]
fn __fit_fail(v: i64, ty: &str, line: i64) -> ! { __trap(&format!("overflow: {} does not fit in {}", v, ty), line) }
#[inline(always)]
fn __fit_raw(v: i64, lo: i64, hi: i64, ty: &str, line: i64) -> i64 { if v < lo || v > hi { __fit_fail(v, ty, line) } v }
fn __fit(v: V, lo: i64, hi: i64, ty: &str, line: i64) -> V { __fit_all(&v, lo, hi, ty, line); v }
fn __fit_all(v: &V, lo: i64, hi: i64, ty: &str, line: i64) {
    match v {
        V::Int(i) => { __fit_raw(*i, lo, hi, ty, line); }
        V::Arr(a) => for x in a.borrow().iter() { __fit_all(x, lo, hi, ty, line); },
        V::Obj(o) if o.borrow().variant && o.borrow().name == "Some" => for x in o.borrow().items.iter() { __fit_all(x, lo, hi, ty, line); },
        _ => {}
    }
}
fn __trap(msg: &str, line: i64) -> ! {
    let _ = writeln!(std::io::stderr(), "error: {} (line {})", msg, line);
    // Inside a request only that request fails (needs an unwinding build).
    if cfg!(panic = "unwind") && __IN_REQUEST.with(|f| f.get()) { std::panic::resume_unwind(Box::new(msg.to_string())); }
    std::process::exit(1);
}
thread_local! { static __IN_REQUEST: Cell<bool> = Cell::new(false); }
fn __null() -> V { V::Null }
fn __intv(x: i64) -> V { V::Int(x) }
fn __floatv(x: f64) -> V { V::Float(x) }
fn __boolv(x: bool) -> V { V::Bool(x) }
fn __strv(s: &str) -> V { V::Str(s.to_string()) }
fn __arrv(items: Vec<V>) -> V { V::Arr(Rc::new(RefCell::new(items))) }
fn __objv(name: &str, fields: Vec<(String, V)>) -> V {
    V::Obj(Rc::new(RefCell::new(Obj { name: name.to_string(), variant: false, fields, items: vec![] })))
}
fn __variant(name: &str, args: Vec<V>) -> V {
    V::Obj(Rc::new(RefCell::new(Obj { name: name.to_string(), variant: true, fields: vec![], items: args })))
}
fn __variant_fields(name: &str, fields: Vec<(String, V)>) -> V {
    V::Obj(Rc::new(RefCell::new(Obj { name: name.to_string(), variant: true, fields, items: vec![] })))
}
fn __closure(id: usize, caps: Vec<V>) -> V { V::Closure(Rc::new(Closure { id, caps })) }
fn __future(v: V) -> V { __objv("Future", vec![("value".to_string(), v)]) }
// Insertion-ordered map: entries in a Vec plus a lazily built hash index.
// Any direct mutation of the Vec (DerefMut) just drops the index.
#[derive(Clone)]
struct HtMap { pub items: Vec<(V, V)>, pub index: RefCell<HtIndex> }
#[derive(Clone)]
struct HtIndex { pub slots: HashMap<u64, usize>, pub valid: bool, pub plain: bool, pub scans: u32 }
impl std::ops::Deref for HtMap { type Target = Vec<(V, V)>; fn deref(&self) -> &Vec<(V, V)> { &self.items } }
impl std::ops::DerefMut for HtMap { fn deref_mut(&mut self) -> &mut Vec<(V, V)> { self.index.get_mut().valid = false; &mut self.items } }
fn __map_from(items: Vec<(V, V)>) -> HtMap {
    HtMap { items, index: RefCell::new(HtIndex { slots: HashMap::new(), valid: false, plain: false, scans: 0 }) }
}
// Equal keys (as __eq sees them) hash alike; None for keys that are only comparable.
fn __key_hash(v: &V) -> Option<u64> {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    match v {
        V::Int(i) => { if i.unsigned_abs() > (1u64 << 53) { return None; } 0u8.hash(&mut h); i.hash(&mut h); }
        V::Float(f) if f.fract() == 0.0 && f.abs() <= 9007199254740992.0 => { 0u8.hash(&mut h); (*f as i64).hash(&mut h); }
        V::Float(f) if f.is_finite() => { 1u8.hash(&mut h); f.to_bits().hash(&mut h); }
        V::Str(s) => { 2u8.hash(&mut h); s.hash(&mut h); }
        V::Bool(b) => { 3u8.hash(&mut h); b.hash(&mut h); }
        _ => return None,
    }
    Some(h.finish())
}
impl HtMap {
    fn scan(&self, key: &V) -> Option<usize> { self.items.iter().position(|(k, _)| __eq(k, key)) }
    pub fn find(&self, key: &V) -> Option<usize> {
        if self.items.len() <= 8 { return self.scan(key); }
        let h = match __key_hash(key) { Some(h) => h, None => return self.scan(key) };
        let mut ix = self.index.borrow_mut();
        if !ix.valid {
            // A few scans are cheaper than rebuilding after every removal.
            ix.scans += 1;
            if ix.scans < 8 { return self.scan(key); }
            ix.scans = 0;
            ix.slots.clear();
            ix.valid = true;
            ix.plain = true;
            for (i, (k, _)) in self.items.iter().enumerate() {
                match __key_hash(k) { Some(kh) => if ix.slots.insert(kh, i).is_some() { ix.plain = false; }, None => ix.plain = false }
            }
        }
        if !ix.plain { return self.scan(key); }
        match ix.slots.get(&h) { Some(&i) if __eq(&self.items[i].0, key) => Some(i), Some(_) => self.scan(key), None => None }
    }
    pub fn put(&mut self, key: V, val: V) -> Option<V> {
        if let Some(i) = self.find(&key) { return Some(std::mem::replace(&mut self.items[i].1, val)); }
        let at = self.items.len();
        let ix = self.index.get_mut();
        if ix.valid {
            match __key_hash(&key) { Some(h) => if ix.slots.insert(h, at).is_some() { ix.plain = false; }, None => ix.plain = false }
        }
        self.items.push((key, val));
        None
    }
}
fn __map_new() -> V { V::Map(Rc::new(RefCell::new(__map_from(vec![])))) }
fn __est_bytes(v: &V) -> i64 {
    match v {
        V::Str(s) => 16 + 2 * (s.chars().count() as i64),
        V::Arr(a) => 32 + 16 * (a.borrow().len() as i64),
        V::Map(m) => 64 + 16 * (m.borrow().len() as i64),
        V::Obj(o) => { let o = o.borrow(); 64 + 16 * ((o.fields.len() + o.items.len() + 1) as i64) }
        _ => 16,
    }
}
fn __vec_with_capacity(n: i64, line: i64) -> V {
    if n < 0 { __trap("vec_with_capacity() expects a non-negative capacity", line); }
    if n > 100_000_000 { __trap("vec_with_capacity() capacity is too large", line); }
    __arrv(Vec::with_capacity(n as usize))
}
fn __map_with_capacity(n: i64, line: i64) -> V {
    if n < 0 { __trap("map_with_capacity() expects a non-negative capacity", line); }
    if n > 100_000_000 { __trap("map_with_capacity() capacity is too large", line); }
    V::Map(Rc::new(RefCell::new(__map_from(Vec::with_capacity(n as usize)))))
}
fn __arena_new() -> V { __objv("Arena", vec![("bytes".to_string(), V::Int(0))]) }
fn __pool_new() -> V { __objv("Pool", vec![]) }
fn __smart_check(v: &V, want: &str, who: &str, line: i64) {
    match v { V::Obj(o) if o.borrow().name == want => {}, _ => __trap(&format!("{}() expects a {} from {}_new()", who, want, want.to_lowercase()), line) }
}
fn __arena_add_bytes(a: &V, est: i64) {
    if let V::Obj(o) = a { let mut o = o.borrow_mut(); for f in o.fields.iter_mut() { if f.0 == "bytes" { if let V::Int(b) = f.1 { f.1 = V::Int(b + est); } } } }
}
fn __arena_bytes(a: &V) -> i64 {
    if let V::Obj(o) = a { let o = o.borrow(); for f in &o.fields { if f.0 == "bytes" { if let V::Int(b) = f.1 { return b; } } } }
    0
}
fn __arena_alloc(a: &V, v: V, line: i64) -> V {
    __smart_check(a, "Arena", "arena_alloc", line);
    let est = __est_bytes(&v);
    if let V::Obj(o) = a { o.borrow_mut().items.push(v.clone()); }
    __arena_add_bytes(a, est);
    v
}
fn __arena_vec(a: &V, line: i64) -> V { __arena_alloc(a, __arrv(vec![]), line) }
fn __arena_string(a: &V, s: &str, line: i64) -> V { __arena_alloc(a, V::Str(s.to_string()), line) }
fn __arena_used(a: &V, line: i64) -> V { __smart_check(a, "Arena", "arena_used", line); if let V::Obj(o) = a { V::Int(o.borrow().items.iter().map(|v| __est_bytes(v)).sum()) } else { V::Int(0) } }
fn __arena_count(a: &V, line: i64) -> V { __smart_check(a, "Arena", "arena_count", line); if let V::Obj(o) = a { V::Int(o.borrow().items.len() as i64) } else { V::Int(0) } }
fn __arena_reset(a: &V, line: i64) -> V {
    __smart_check(a, "Arena", "arena_reset", line);
    if let V::Obj(o) = a { let mut o = o.borrow_mut(); o.items.clear(); for f in o.fields.iter_mut() { if f.0 == "bytes" { f.1 = V::Int(0); } } }
    V::Null
}
fn __pool_get(p: &V, line: i64) -> V {
    __smart_check(p, "Pool", "pool_get", line);
    let pooled = if let V::Obj(o) = p { o.borrow_mut().items.pop() } else { None };
    match pooled {
        Some(v @ V::Arr(_)) => { if let V::Arr(a) = &v { a.borrow_mut().clear(); } v }
        _ => __arrv(vec![]),
    }
}
fn __pool_put(p: &V, v: V, line: i64) -> V {
    __smart_check(p, "Pool", "pool_put", line);
    match &v {
        V::Arr(a) => {
            a.borrow_mut().clear();
            if let V::Obj(o) = p { let mut o = o.borrow_mut(); if o.items.len() < 64 { o.items.push(v.clone()); } }
            V::Null
        }
        _ => __trap("pool_put() expects a Vec buffer to recycle", line),
    }
}
fn __pool_size(p: &V, line: i64) -> V { __smart_check(p, "Pool", "pool_size", line); if let V::Obj(o) = p { V::Int(o.borrow().items.len() as i64) } else { V::Int(0) } }
// ---- hash helpers (MD5 for PG auth, SHA1 for MySQL/WS) ----
fn __md5(data: &[u8]) -> [u8; 16] {
    const S: [u32; 64] = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
    let mut a0: u32 = 0x67452301;
    let mut b0: u32 = 0xefcdab89;
    let mut c0: u32 = 0x98badcfe;
    let mut d0: u32 = 0x10325476;
    let bitlen = (data.len() as u64).wrapping_mul(8);
    let mut msg: Vec<u8> = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 { msg.push(0); }
    msg.extend_from_slice(&bitlen.to_le_bytes());
    for chunk in msg.chunks(64) {
        let mut m = [0u32; 16];
        for i in 0..16 { m[i] = u32::from_le_bytes([chunk[i*4], chunk[i*4+1], chunk[i*4+2], chunk[i*4+3]]); }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let k = (((i as f64 + 1.0).sin().abs()) * 4294967296.0) as u32;
            let (f, g) = match i / 16 {
                0 => ((b & c) | (!b & d), i),
                1 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                2 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let tmp = f.wrapping_add(a).wrapping_add(k).wrapping_add(m[g]);
            a = d;
            d = c;
            c = b;
            b = b.wrapping_add(tmp.rotate_left(S[i]));
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }
    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&a0.to_le_bytes());
    out[4..8].copy_from_slice(&b0.to_le_bytes());
    out[8..12].copy_from_slice(&c0.to_le_bytes());
    out[12..16].copy_from_slice(&d0.to_le_bytes());
    out
}
fn __md5_hex(data: &[u8]) -> String { __hex(&__md5(data)) }
fn __sha1(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    let bitlen = (data.len() as u64).wrapping_mul(8);
    let mut msg: Vec<u8> = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 { msg.push(0); }
    msg.extend_from_slice(&bitlen.to_be_bytes());
    for chunk in msg.chunks(64) {
        let mut w = [0u32; 80];
        for i in 0..16 { w[i] = u32::from_be_bytes([chunk[i*4], chunk[i*4+1], chunk[i*4+2], chunk[i*4+3]]); }
        for i in 16..80 { w[i] = (w[i-3] ^ w[i-8] ^ w[i-14] ^ w[i-16]).rotate_left(1); }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for i in 0..80 {
            let (f, k) = match i {
                0..=19 => ((b & c) | (!b & d), 0x5A827999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC),
                _ => (b ^ c ^ d, 0xCA62C1D6),
            };
            let tmp = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(w[i]);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = tmp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    let mut out = [0u8; 20];
    for i in 0..5 { out[i*4..i*4+4].copy_from_slice(&h[i].to_be_bytes()); }
    out
}
fn __pbkdf2_sha256(password: &[u8], salt: &[u8], iter: i64) -> [u8; 32] {
    let mut first: Vec<u8> = salt.to_vec();
    first.extend_from_slice(&1u32.to_be_bytes());
    let mut u = __hmac_sha256(password, &first);
    let mut out = u;
    let mut i = 1i64;
    while i < iter {
        u = __hmac_sha256(password, &u);
        for j in 0..32 { out[j] ^= u[j]; }
        i += 1;
    }
    out
}
// ---- raw TCP/UDP + database wire protocols (std-only, AOT) ----
fn __tcp_streams() -> &'static std::sync::Mutex<HashMap<usize, TcpStream>> {
    static ONCE: std::sync::OnceLock<std::sync::Mutex<HashMap<usize, TcpStream>>> = std::sync::OnceLock::new();
    ONCE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}
fn __tcp_listeners() -> &'static std::sync::Mutex<HashMap<usize, TcpListener>> {
    static ONCE: std::sync::OnceLock<std::sync::Mutex<HashMap<usize, TcpListener>>> = std::sync::OnceLock::new();
    ONCE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}
fn __udp_socks() -> &'static std::sync::Mutex<HashMap<usize, UdpSocket>> {
    static ONCE: std::sync::OnceLock<std::sync::Mutex<HashMap<usize, UdpSocket>>> = std::sync::OnceLock::new();
    ONCE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}
fn __pg_conns() -> &'static std::sync::Mutex<HashMap<usize, PgConn>> {
    static ONCE: std::sync::OnceLock<std::sync::Mutex<HashMap<usize, PgConn>>> = std::sync::OnceLock::new();
    ONCE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}
fn __my_conns() -> &'static std::sync::Mutex<HashMap<usize, TcpStream>> {
    static ONCE: std::sync::OnceLock<std::sync::Mutex<HashMap<usize, TcpStream>>> = std::sync::OnceLock::new();
    ONCE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}
fn __ws_conns() -> &'static std::sync::Mutex<HashMap<usize, WsConn>> {
    static ONCE: std::sync::OnceLock<std::sync::Mutex<HashMap<usize, WsConn>>> = std::sync::OnceLock::new();
    ONCE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}
struct PgConn { stream: TcpStream }
struct WsConn { stream: TcpStream, buf: Vec<u8> }
fn __next_id() -> usize {
    static NEXT_ID: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(1);
    NEXT_ID.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
}
fn __handle_id(v: &V) -> usize { match __get_field(v, "id", 0) { V::Int(i) => i as usize, _ => 0 } }
fn __handle_obj(kind: &str, id: usize) -> V { __objv(kind, vec![("id".to_string(), V::Int(id as i64))]) }
fn __tcp_connect_v(host: &str, port: i64) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    match TcpStream::connect((host, port as u16)) {
        Ok(s) => { let id = __next_id(); __tcp_streams().lock().unwrap_or_else(|e| e.into_inner()).insert(id, s); __result_ok(__handle_obj("Tcp", id)) }
        Err(e) => __result_err(&format!("connect failed: {}:{} ({})", host, port, e)),
    }
}
fn __tcp_listen_v(port: i64) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    match TcpListener::bind(("0.0.0.0", port as u16)) {
        Ok(l) => { let id = __next_id(); __tcp_listeners().lock().unwrap_or_else(|e| e.into_inner()).insert(id, l); __result_ok(__handle_obj("TcpListener", id)) }
        Err(e) => __result_err(&format!("bind failed on port {} ({})", port, e)),
    }
}
fn __tcp_take(v: &V) -> Option<(usize, TcpStream)> {
    let id = __handle_id(v);
    __tcp_streams().lock().unwrap_or_else(|e| e.into_inner()).remove(&id).map(|s| (id, s))
}
fn __tcp_put(id: usize, s: TcpStream) { __tcp_streams().lock().unwrap_or_else(|e| e.into_inner()).insert(id, s); }
fn __tcp_accept_v(lv: &V) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    let lid = __handle_id(lv);
    let listener = __tcp_listeners().lock().unwrap_or_else(|e| e.into_inner()).remove(&lid);
    let listener = match listener { Some(l) => l, None => return __result_err("accept on a closed TcpListener") };
    let res = listener.accept();
    __tcp_listeners().lock().unwrap_or_else(|e| e.into_inner()).insert(lid, listener);
    match res {
        Ok((s, _)) => { let id = __next_id(); __tcp_streams().lock().unwrap_or_else(|e| e.into_inner()).insert(id, s); __result_ok(__handle_obj("Tcp", id)) }
        Err(e) => __result_err(&e.to_string()),
    }
}
fn __tcp_send_v(v: &V, data: &str) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    let (id, mut s) = match __tcp_take(v) { Some(pair) => pair, None => return __result_err("tcp_send on a closed Tcp connection") };
    let res = s.write_all(data.as_bytes()).and_then(|_| s.flush());
    __tcp_put(id, s);
    match res { Ok(()) => __result_ok(V::Int(data.len() as i64)), Err(e) => __result_err(&e.to_string()) }
}
fn __tcp_recv_v(v: &V, max: i64) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    let (id, mut s) = match __tcp_take(v) { Some(pair) => pair, None => return __result_err("tcp_recv on a closed Tcp connection") };
    let cap = if max < 1 { 4096usize } else { max as usize };
    let mut buf = vec![0u8; cap];
    let res = s.read(&mut buf);
    __tcp_put(id, s);
    match res {
        Ok(n) => __result_ok(V::Str(String::from_utf8_lossy(&buf[..n]).to_string())),
        Err(e) => __result_err(&e.to_string()),
    }
}
fn __net_close_v(v: &V) -> V {
    let id = __handle_id(v);
    let kind = __type_name(v);
    match kind.as_str() {
        "Tcp" => { __tcp_streams().lock().unwrap_or_else(|e| e.into_inner()).remove(&id); }
        "TcpListener" => { __tcp_listeners().lock().unwrap_or_else(|e| e.into_inner()).remove(&id); }
        "Udp" => { __udp_socks().lock().unwrap_or_else(|e| e.into_inner()).remove(&id); }
        "Pg" => {
            let conn = __pg_conns().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
            if let Some(mut c) = conn {
                let _ = c.stream.write_all(&[b'X', 0, 0, 0, 4]);
                let _ = c.stream.flush();
            }
        }
        "My" => {
            let stream = __my_conns().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
            if let Some(mut s) = stream {
                let _ = s.write_all(&[1, 0, 0, 0, 1]);
                let _ = s.flush();
            }
        }
        "Ws" => { __ws_close_id(id); }
        "Chan" => {
            let arc = __chans().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
            if let Some(arc) = arc {
                let (lock, cvar) = &*arc;
                let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                st.closed = true;
                cvar.notify_all();
            }
        }
        "Thread" => { __threads().lock().unwrap_or_else(|e| e.into_inner()).remove(&id); }
        _ => {}
    }
    V::Null
}
fn __udp_bind_v(port: i64) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    match UdpSocket::bind(("0.0.0.0", port as u16)) {
        Ok(s) => { let id = __next_id(); __udp_socks().lock().unwrap_or_else(|e| e.into_inner()).insert(id, s); __result_ok(__handle_obj("Udp", id)) }
        Err(e) => __result_err(&format!("udp bind failed on port {} ({})", port, e)),
    }
}
fn __udp_send_v(v: &V, host: &str, port: i64, data: &str) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    let id = __handle_id(v);
    let res = {
        let map = __udp_socks().lock().unwrap_or_else(|e| e.into_inner());
        match map.get(&id) { Some(s) => s.send_to(data.as_bytes(), (host, port as u16)).map(|n| n as i64), None => Err(std::io::Error::new(std::io::ErrorKind::NotFound, "udp_send on a closed Udp socket")) }
    };
    match res { Ok(n) => __result_ok(V::Int(n)), Err(e) => __result_err(&e.to_string()) }
}
fn __udp_recv_from_v(v: &V, max: i64) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    let id = __handle_id(v);
    let cap = if max < 1 { 4096usize } else { max as usize };
    let mut buf = vec![0u8; cap];
    let res = {
        let map = __udp_socks().lock().unwrap_or_else(|e| e.into_inner());
        match map.get(&id) { Some(s) => s.recv_from(&mut buf), None => Err(std::io::Error::new(std::io::ErrorKind::NotFound, "udp_recv on a closed Udp socket")) }
    };
    match res {
        Ok((n, addr)) => {
            let m = __map_new();
            __map_insert(&m, V::Str("data".to_string()), __variant("Str", vec![V::Str(String::from_utf8_lossy(&buf[..n]).to_string())]));
            __map_insert(&m, V::Str("host".to_string()), __variant("Str", vec![V::Str(addr.ip().to_string())]));
            __map_insert(&m, V::Str("port".to_string()), __variant("Num", vec![V::Int(addr.port() as i64)]));
            __result_ok(m)
        }
        Err(e) => __result_err(&e.to_string()),
    }
}
fn __udp_recv_v(v: &V, max: i64) -> V {
    match __udp_recv_from_v(v, max) {
        ok @ V::Obj(_) => {
            // unwrap Ok(Map) -> Ok(data string); Err passes through
            let inner = match &ok { V::Obj(o) if o.borrow().variant && o.borrow().name == "Ok" => o.borrow().items.get(0).cloned(), _ => None };
            match inner {
                Some(mapv) => match __map_get(&mapv, &V::Str("data".to_string())) {
                    Some(jv) => {
                        let s = match &jv { V::Obj(o) if o.borrow().variant => o.borrow().items.get(0).cloned().unwrap_or(V::Null), _ => V::Null };
                        __result_ok(s)
                    }
                    None => __result_ok(V::Str(String::new())),
                },
                None => ok,
            }
        }
        other => other,
    }
}
struct DbParams { host: String, port: i64, user: String, password: String, database: String, has_port: bool, has_db: bool }
fn __db_params(s: &str) -> DbParams {
    let mut p = DbParams { host: "127.0.0.1".to_string(), port: 5432, user: "postgres".to_string(), password: String::new(), database: String::new(), has_port: false, has_db: false };
    for tok in s.split_whitespace() {
        if let Some(eq) = tok.find('=') {
            if eq == 0 { continue; }
            let (k, v) = (&tok[..eq], &tok[eq + 1..]);
            match k {
                "host" => p.host = v.to_string(),
                "user" => p.user = v.to_string(),
                "password" => p.password = v.to_string(),
                "port" => { p.port = v.parse().unwrap_or(5432); p.has_port = true; }
                "dbname" | "database" => { p.database = v.to_string(); p.has_db = true; }
                _ => {}
            }
        }
    }
    if p.database.is_empty() { p.database = p.user.clone(); }
    p
}
fn __pg_read_msg(stream: &mut TcpStream) -> Result<(u8, Vec<u8>), String> {
    let mut head = [0u8; 5];
    stream.read_exact(&mut head).map_err(|e| e.to_string())?;
    let len = u32::from_be_bytes([head[1], head[2], head[3], head[4]]) as usize;
    if len < 4 || len > 64 * 1024 * 1024 { return Err("invalid PostgreSQL message length".to_string()); }
    let mut payload = vec![0u8; len - 4];
    stream.read_exact(&mut payload).map_err(|e| e.to_string())?;
    Ok((head[0], payload))
}
fn __pg_send_msg(stream: &mut TcpStream, ty: u8, payload: &[u8]) -> Result<(), String> {
    let mut out: Vec<u8> = Vec::with_capacity(payload.len() + 5);
    out.push(ty);
    out.extend_from_slice(&((payload.len() + 4) as u32).to_be_bytes());
    out.extend_from_slice(payload);
    stream.write_all(&out).and_then(|_| stream.flush()).map_err(|e| e.to_string())
}
fn __pg_cstr(s: &str) -> Vec<u8> { let mut v = s.as_bytes().to_vec(); v.push(0); v }
fn __pg_err_text(payload: &[u8]) -> String {
    let mut msg = String::new();
    let mut i = 0usize;
    while i < payload.len() && payload[i] != 0 {
        let code = payload[i];
        let end = payload[i + 1..].iter().position(|b| *b == 0).map(|p| i + 1 + p).unwrap_or(payload.len());
        if code == b'M' && msg.is_empty() { msg = String::from_utf8_lossy(&payload[i + 1..end]).to_string(); }
        i = end + 1;
    }
    if msg.is_empty() { "PostgreSQL error".to_string() } else { msg }
}
fn __pg_connect_inner(p: &DbParams) -> Result<usize, String> {
    let mut stream = TcpStream::connect((p.host.as_str(), p.port as u16)).map_err(|e| format!("connect failed: {}:{} ({})", p.host, p.port, e))?;
    let mut params: Vec<u8> = Vec::new();
    params.extend(__pg_cstr("user"));
    params.extend(__pg_cstr(&p.user));
    params.extend(__pg_cstr("database"));
    params.extend(__pg_cstr(&p.database));
    params.push(0);
    let mut body: Vec<u8> = Vec::new();
    body.extend_from_slice(&((params.len() + 8) as u32).to_be_bytes());
    body.extend_from_slice(&196608u32.to_be_bytes());
    body.extend_from_slice(&params);
    stream.write_all(&body).map_err(|e| e.to_string())?;
    let mut client_nonce = String::new();
    let mut client_first_bare = String::new();
    let mut auth_message = String::new();
    let mut salted: Option<[u8; 32]> = None;
    loop {
        let (ty, payload) = __pg_read_msg(&mut stream)?;
        if ty == b'R' {
            let code = i32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]);
            match code {
                0 => {}
                3 => { __pg_send_msg(&mut stream, b'p', &__pg_cstr(&p.password))?; }
                5 => {
                    let salt = &payload[4..8];
                    let inner = __md5_hex(format!("{}{}", p.password, p.user).as_bytes());
                    let mut outer_in = inner.as_bytes().to_vec();
                    outer_in.extend_from_slice(salt);
                    __pg_send_msg(&mut stream, b'p', &__pg_cstr(&format!("md5{}", __md5_hex(&outer_in))))?;
                }
                10 => {
                    client_nonce = __b64_encode(&__random_bytes(18));
                    let esc_user = p.user.replace('=', "=3D").replace(',', "=2C");
                    client_first_bare = format!("n={},r={}", esc_user, client_nonce);
                    let gs2 = format!("n,,{}", client_first_bare);
                    let mut pl = __pg_cstr("SCRAM-SHA-256");
                    pl.extend_from_slice(&(gs2.len() as i32).to_be_bytes());
                    pl.extend_from_slice(gs2.as_bytes());
                    __pg_send_msg(&mut stream, b'p', &pl)?;
                }
                11 => {
                    let server_first = String::from_utf8_lossy(&payload[4..]).to_string();
                    let mut combined = String::new();
                    let mut salt_b64 = String::new();
                    let mut iter: i64 = 4096;
                    for kv in server_first.split(',') {
                        if let Some(eq) = kv.find('=') {
                            match &kv[..eq] {
                                "r" => combined = kv[eq + 1..].to_string(),
                                "s" => salt_b64 = kv[eq + 1..].to_string(),
                                "i" => iter = kv[eq + 1..].parse().unwrap_or(4096),
                                _ => {}
                            }
                        }
                    }
                    if !combined.starts_with(&client_nonce) { return Err("SCRAM server nonce mismatch".to_string()); }
                    let salt = __b64_decode(&salt_b64).unwrap_or_default();
                    let salted_pw = __pbkdf2_sha256(p.password.as_bytes(), &salt, iter);
                    salted = Some(salted_pw);
                    let client_key = __hmac_sha256(&salted_pw, b"Client Key");
                    let stored_key = __sha256(&client_key);
                    let client_final_no_proof = format!("c=biws,r={}", combined);
                    auth_message = format!("{},{},{}", client_first_bare, server_first, client_final_no_proof);
                    let client_sig = __hmac_sha256(&stored_key, auth_message.as_bytes());
                    let mut proof = [0u8; 32];
                    for i in 0..32 { proof[i] = client_key[i] ^ client_sig[i]; }
                    __pg_send_msg(&mut stream, b'p', format!("{},p={}", client_final_no_proof, __b64_encode(&proof)).as_bytes())?;
                }
                12 => {
                    let salted_pw = match salted { Some(s) => s, None => return Err("SCRAM state error".to_string()) };
                    let server_final = String::from_utf8_lossy(&payload[4..]).to_string();
                    let mut vsig = String::new();
                    let mut ebind = String::new();
                    for kv in server_final.split(',') {
                        if let Some(eq) = kv.find('=') {
                            if &kv[..eq] == "v" { vsig = kv[eq + 1..].to_string(); }
                            if &kv[..eq] == "e" { ebind = kv[eq + 1..].to_string(); }
                        }
                    }
                    if !ebind.is_empty() { return Err(format!("SCRAM authentication failed: {}", ebind)); }
                    let server_key = __hmac_sha256(&salted_pw, b"Server Key");
                    let expected = __b64_encode(&__hmac_sha256(&server_key, auth_message.as_bytes()));
                    if vsig != expected { return Err("SCRAM server signature mismatch".to_string()); }
                }
                _ => return Err(format!("unsupported PostgreSQL authentication method {}", code)),
            }
        } else if ty == b'E' {
            let text = __pg_err_text(&payload);
            loop { let (t2, _) = __pg_read_msg(&mut stream)?; if t2 == b'Z' { break; } }
            return Err(text);
        } else if ty == b'Z' {
            let id = __next_id();
            __pg_conns().lock().unwrap_or_else(|e| e.into_inner()).insert(id, PgConn { stream });
            return Ok(id);
        }
    }
}
fn __pg_connect_v(s: &str) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    let p = __db_params(s);
    match __pg_connect_inner(&p) { Ok(id) => __result_ok(__handle_obj("Pg", id)), Err(e) => __result_err(&e) }
}
fn __pg_collect_results(stream: &mut TcpStream) -> Result<(Vec<V>, i64), String> {
    let mut fields: Vec<String> = Vec::new();
    let mut rows: Vec<V> = Vec::new();
    let mut affected: i64 = 0;
    let mut err_text = String::new();
    loop {
        let (ty, payload) = __pg_read_msg(stream)?;
        match ty {
            b'T' => {
                let n = i16::from_be_bytes([payload[0], payload[1]]) as usize;
                let mut off = 2usize;
                fields = Vec::new();
                for _ in 0..n {
                    let end = payload[off..].iter().position(|b| *b == 0).map(|p| off + p).unwrap_or(payload.len());
                    fields.push(String::from_utf8_lossy(&payload[off..end]).to_string());
                    off = end + 1 + 18;
                }
            }
            b'D' => {
                let n = i16::from_be_bytes([payload[0], payload[1]]) as usize;
                let mut off = 2usize;
                let row = __map_new();
                for i in 0..n {
                    let len = i32::from_be_bytes([payload[off], payload[off + 1], payload[off + 2], payload[off + 3]]);
                    off += 4;
                    let fname = fields.get(i).cloned().unwrap_or_else(|| format!("col{}", i));
                    if len < 0 {
                        __map_insert(&row, V::Str(fname), __variant("Null", vec![]));
                    } else {
                        __map_insert(&row, V::Str(fname), __variant("Str", vec![V::Str(String::from_utf8_lossy(&payload[off..off + len as usize]).to_string())]));
                        off += len as usize;
                    }
                }
                rows.push(row);
            }
            b'C' => {
                let tag = String::from_utf8_lossy(&payload).to_string();
                let tag = tag.trim_matches('\0');
                if let Some(last) = tag.split_whitespace().last() { affected = last.parse().unwrap_or(0); }
            }
            b'E' => { err_text = __pg_err_text(&payload); }
            b'Z' => break,
            _ => {}
        }
    }
    if !err_text.is_empty() { return Err(err_text); }
    Ok((rows, affected))
}
fn __pg_query_inner(stream: &mut TcpStream, sql: &str) -> Result<(Vec<V>, i64), String> {
    __pg_send_msg(stream, b'Q', &__pg_cstr(sql))?;
    __pg_collect_results(stream)
}
fn __pg_param_text(v: &V) -> Option<String> {
    match v {
        V::Null => None,
        V::Str(s) => Some(s.clone()),
        V::Int(i) => Some(i.to_string()),
        V::Float(f) => Some(format!("{}", f)),
        V::Bool(b) => Some(if *b { "true".to_string() } else { "false".to_string() }),
        V::Obj(o) if o.borrow().variant => {
            let name = o.borrow().name.clone();
            let arg = o.borrow().items.get(0).cloned().unwrap_or(V::Null);
            match name.as_str() {
                "Null" => None,
                "Str" => Some(__as_str(&arg)),
                "Num" => match arg { V::Int(i) => Some(i.to_string()), V::Float(f) => Some(format!("{}", f)), _ => Some(__as_str(&arg)) },
                "Bool" => Some(match arg { V::Bool(b) => if b { "true".to_string() } else { "false".to_string() }, _ => __as_str(&arg) }),
                _ => Some(__json_stringify(v)),
            }
        }
        _ => Some(__json_stringify(v)),
    }
}
fn __pg_extended_query(stream: &mut TcpStream, sql: &str, params: &V) -> Result<(Vec<V>, i64), String> {
    let plist: Vec<V> = match params { V::Arr(a) => a.borrow().clone(), _ => vec![] };
    let mut parse: Vec<u8> = Vec::new();
    parse.extend_from_slice(&__pg_cstr(""));
    parse.extend_from_slice(&__pg_cstr(sql));
    parse.extend_from_slice(&0i16.to_be_bytes());
    __pg_send_msg(stream, b'P', &parse)?;
    let mut bind: Vec<u8> = Vec::new();
    bind.extend_from_slice(&__pg_cstr(""));
    bind.extend_from_slice(&__pg_cstr(""));
    bind.extend_from_slice(&0i16.to_be_bytes());
    bind.extend_from_slice(&(plist.len() as i16).to_be_bytes());
    for pv in &plist {
        match __pg_param_text(pv) {
            None => bind.extend_from_slice(&(-1i32).to_be_bytes()),
            Some(t) => { let bytes = t.as_bytes(); bind.extend_from_slice(&(bytes.len() as i32).to_be_bytes()); bind.extend_from_slice(bytes); }
        }
    }
    bind.extend_from_slice(&0i16.to_be_bytes());
    __pg_send_msg(stream, b'B', &bind)?;
    let mut desc: Vec<u8> = vec![b'P'];
    desc.extend_from_slice(&__pg_cstr(""));
    __pg_send_msg(stream, b'D', &desc)?;
    let mut exec: Vec<u8> = Vec::new();
    exec.extend_from_slice(&__pg_cstr(""));
    exec.extend_from_slice(&0i32.to_be_bytes());
    __pg_send_msg(stream, b'E', &exec)?;
    __pg_send_msg(stream, b'S', &[])?;
    __pg_collect_results(stream)
}
fn __pg_query_v(v: &V, sql: &str) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    let id = __handle_id(v);
    let mut conn = __pg_conns().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    let res = match conn.as_mut() { Some(c) => __pg_query_inner(&mut c.stream, sql), None => return __result_err("pg_query on a closed Pg connection") };
    if let Some(c) = conn.take() { __pg_conns().lock().unwrap_or_else(|e| e.into_inner()).insert(id, c); }
    match res { Ok((rows, _)) => __result_ok(__arrv(rows)), Err(e) => __result_err(&e) }
}
fn __pg_exec_v(v: &V, sql: &str) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    let id = __handle_id(v);
    let mut conn = __pg_conns().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    let res = match conn.as_mut() { Some(c) => __pg_query_inner(&mut c.stream, sql), None => return __result_err("pg_exec on a closed Pg connection") };
    if let Some(c) = conn.take() { __pg_conns().lock().unwrap_or_else(|e| e.into_inner()).insert(id, c); }
    match res { Ok((_, n)) => __result_ok(V::Int(n)), Err(e) => __result_err(&e) }
}
fn __pg_query_p_v(v: &V, sql: &str, params: &V) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    let id = __handle_id(v);
    let mut conn = __pg_conns().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    let res = match conn.as_mut() { Some(c) => __pg_extended_query(&mut c.stream, sql, params), None => return __result_err("pg_query_p on a closed Pg connection") };
    if let Some(c) = conn.take() { __pg_conns().lock().unwrap_or_else(|e| e.into_inner()).insert(id, c); }
    match res { Ok((rows, _)) => __result_ok(__arrv(rows)), Err(e) => __result_err(&e) }
}
fn __pg_exec_p_v(v: &V, sql: &str, params: &V) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    let id = __handle_id(v);
    let mut conn = __pg_conns().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    let res = match conn.as_mut() { Some(c) => __pg_extended_query(&mut c.stream, sql, params), None => return __result_err("pg_exec_p on a closed Pg connection") };
    if let Some(c) = conn.take() { __pg_conns().lock().unwrap_or_else(|e| e.into_inner()).insert(id, c); }
    match res { Ok((_, n)) => __result_ok(V::Int(n)), Err(e) => __result_err(&e) }
}
fn __my_read_packet(stream: &mut TcpStream) -> Result<Vec<u8>, String> {
    let mut out: Vec<u8> = Vec::new();
    loop {
        let mut head = [0u8; 4];
        stream.read_exact(&mut head).map_err(|e| e.to_string())?;
        let len = (head[0] as usize) | ((head[1] as usize) << 8) | ((head[2] as usize) << 16);
        let mut payload = vec![0u8; len];
        stream.read_exact(&mut payload).map_err(|e| e.to_string())?;
        out.extend_from_slice(&payload);
        if len < 0xffffff { break; }
    }
    Ok(out)
}
fn __my_send_packet(stream: &mut TcpStream, seq: u8, payload: &[u8]) -> Result<(), String> {
    let mut out: Vec<u8> = Vec::with_capacity(payload.len() + 4);
    out.push((payload.len() & 0xff) as u8);
    out.push(((payload.len() >> 8) & 0xff) as u8);
    out.push(((payload.len() >> 16) & 0xff) as u8);
    out.push(seq);
    out.extend_from_slice(payload);
    stream.write_all(&out).and_then(|_| stream.flush()).map_err(|e| e.to_string())
}
fn __my_err_text(payload: &[u8]) -> String {
    if payload.len() >= 3 {
        let code = (payload[1] as u16) | ((payload[2] as u16) << 8);
        let msg = if payload.len() > 9 { String::from_utf8_lossy(&payload[9..]).to_string() } else { String::new() };
        return format!("MySQL error {}: {}", code, msg);
    }
    "MySQL error".to_string()
}
fn __my_token(plugin: &str, password: &str, scramble: &[u8]) -> Vec<u8> {
    if password.is_empty() { return Vec::new(); }
    let xorv = |a: &[u8], b: &[u8]| -> Vec<u8> { a.iter().enumerate().map(|(i, x)| x ^ b[i % b.len()]).collect() };
    if plugin == "caching_sha2_password" {
        let s1 = __sha256(password.as_bytes());
        let s2 = __sha256(&s1);
        let mut s3in: Vec<u8> = s2.to_vec();
        s3in.extend_from_slice(scramble);
        let s3 = __sha256(&s3in);
        return xorv(&s1, &s3);
    }
    let s1 = __sha1(password.as_bytes());
    let s2 = __sha1(&s1);
    let mut s3in: Vec<u8> = scramble.to_vec();
    s3in.extend_from_slice(&s2);
    let s3 = __sha1(&s3in);
    xorv(&s1, &s3)
}
fn __lenenc_u64(b: &[u8], off: &mut usize) -> Option<u64> {
    if *off >= b.len() { return None; }
    let first = b[*off];
    if first < 0xfb { *off += 1; return Some(first as u64); }
    if first == 0xfb { *off += 1; return None; }
    if first == 0xfc { let v = (b[*off + 1] as u64) | ((b[*off + 2] as u64) << 8); *off += 3; return Some(v); }
    if first == 0xfd { let v = (b[*off + 1] as u64) | ((b[*off + 2] as u64) << 8) | ((b[*off + 3] as u64) << 16); *off += 4; return Some(v); }
    let mut v: u64 = 0;
    for i in 0..8 { v |= (b[*off + 1 + i] as u64) << (8 * i); }
    *off += 9;
    Some(v)
}
fn __lenenc_str(b: &[u8], off: &mut usize) -> Option<String> {
    if *off >= b.len() { return None; }
    if b[*off] == 0xfb { *off += 1; return None; }
    let len = __lenenc_u64(b, off)? as usize;
    if *off + len > b.len() { return None; }
    let s = String::from_utf8_lossy(&b[*off..*off + len]).to_string();
    *off += len;
    Some(s)
}
fn __lenenc_count(b: &[u8]) -> usize {
    let mut off = 0usize;
    __lenenc_u64(b, &mut off).unwrap_or(0) as usize
}
fn __lenenc_bytes(v: usize) -> Vec<u8> {
    if v < 251 { return vec![v as u8]; }
    if v < 65536 { return vec![0xfc, (v & 0xff) as u8, ((v >> 8) & 0xff) as u8]; }
    if v < 16777216 { return vec![0xfd, (v & 0xff) as u8, ((v >> 8) & 0xff) as u8, ((v >> 16) & 0xff) as u8]; }
    let mut out = vec![0xfe];
    out.extend_from_slice(&(v as u64).to_le_bytes());
    out
}
fn __my_connect_inner(p: &DbParams) -> Result<usize, String> {
    let mut stream = TcpStream::connect((p.host.as_str(), p.port as u16)).map_err(|e| format!("connect failed: {}:{} ({})", p.host, p.port, e))?;
    let greeting = __my_read_packet(&mut stream)?;
    if !greeting.is_empty() && greeting[0] == 0xff { return Err(__my_err_text(&greeting)); }
    let mut off = 1usize;
    let nul = greeting[off..].iter().position(|b| *b == 0).map(|x| off + x).unwrap_or(greeting.len());
    off = nul + 1 + 4;
    if off + 8 > greeting.len() { return Err("malformed MySQL greeting".to_string()); }
    let part1: Vec<u8> = greeting[off..off + 8].to_vec();
    off += 8 + 1 + 2 + 1 + 2 + 2;
    let auth_len = greeting[off] as usize;
    off += 1 + 10;
    let part2len = std::cmp::max(13, auth_len.saturating_sub(8));
    let part2raw: Vec<u8> = greeting[off..off + part2len.min(greeting.len().saturating_sub(off))].to_vec();
    off += part2len;
    let mut plugin = "mysql_native_password".to_string();
    if off < greeting.len() {
        let end = greeting[off..].iter().position(|b| *b == 0).map(|x| off + x).unwrap_or(greeting.len());
        let pn = String::from_utf8_lossy(&greeting[off..end]).to_string();
        if !pn.is_empty() { plugin = pn; }
    }
    let part2trim: Vec<u8> = match part2raw.iter().position(|b| *b == 0) { Some(z) => part2raw[..z].to_vec(), None => part2raw };
    let mut scramble: Vec<u8> = part1;
    scramble.extend_from_slice(&part2trim);
    let do_login = |stream: &mut TcpStream, plugin_name: &str, scr: &[u8], seq: u8| -> Result<Vec<u8>, String> {
        let token = __my_token(plugin_name, &p.password, scr);
        let flags: u32 = 0x0200 | 0x8000 | 0x00080000 | if p.has_db { 0x0008 } else { 0 };
        let mut payload: Vec<u8> = Vec::new();
        payload.extend_from_slice(&flags.to_le_bytes());
        payload.extend_from_slice(&(1024 * 1024u32).to_le_bytes());
        payload.push(33);
        payload.extend_from_slice(&[0u8; 23]);
        payload.extend_from_slice(&__pg_cstr(&p.user));
        payload.extend_from_slice(&__lenenc_bytes(token.len()));
        payload.extend_from_slice(&token);
        if p.has_db { payload.extend_from_slice(&__pg_cstr(&p.database)); }
        payload.extend_from_slice(&__pg_cstr(plugin_name));
        __my_send_packet(stream, seq, &payload)?;
        __my_read_packet(stream)
    };
    let mut resp = do_login(&mut stream, &plugin.clone(), &scramble, 1)?;
    let mut seq: u8 = 2;
    loop {
        if resp.is_empty() { return Err("empty MySQL handshake response".to_string()); }
        match resp[0] {
            0x00 => { let id = __next_id(); __my_conns().lock().unwrap_or_else(|e| e.into_inner()).insert(id, stream); return Ok(id); }
            0xff => return Err(__my_err_text(&resp)),
            0xfe => {
                let end = resp[1..].iter().position(|b| *b == 0).map(|x| x + 1).unwrap_or(resp.len());
                let new_plugin = String::from_utf8_lossy(&resp[1..end]).to_string();
                let pname = if new_plugin.is_empty() { "mysql_native_password".to_string() } else { new_plugin };
                let mut data: Vec<u8> = resp[end + 1..].to_vec();
                if let Some(z) = data.iter().position(|b| *b == 0) { data.truncate(z); }
                scramble = data.clone();
                let token = __my_token(&pname, &p.password, &data);
                let mut payload = __lenenc_bytes(token.len());
                payload.extend_from_slice(&token);
                __my_send_packet(&mut stream, seq, &payload)?;
                seq = seq.wrapping_add(1);
                resp = __my_read_packet(&mut stream)?;
            }
            0x01 if resp.len() > 1 && resp[1] == 3 => {
                resp = __my_read_packet(&mut stream)?;
                seq = seq.wrapping_add(1);
            }
            0x01 if resp.len() > 1 && resp[1] == 4 => {
                __my_send_packet(&mut stream, seq, &[0x02u8])?;
                seq = seq.wrapping_add(1);
                let key_pkt = __my_read_packet(&mut stream)?;
                if key_pkt.is_empty() || key_pkt[0] == 0xff { return Err(__my_err_text(&key_pkt)); }
                let pem = String::from_utf8_lossy(&key_pkt[1..]).to_string();
                let encrypted = __my_rsa_token(&p.password, &scramble, &pem)?;
                __my_send_packet(&mut stream, seq, &encrypted)?;
                seq = seq.wrapping_add(1);
                resp = __my_read_packet(&mut stream)?;
            }
            _ => return Err("unexpected MySQL handshake response".to_string()),
        }
    }
}
fn __my_connect_v(s: &str) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    let mut p = __db_params(s);
    if !p.has_port { p.port = 3306; }
    match __my_connect_inner(&p) { Ok(id) => __result_ok(__handle_obj("My", id)), Err(e) => __result_err(&e) }
}
fn __my_query_inner(stream: &mut TcpStream, sql: &str) -> Result<(Vec<V>, i64), String> {
    let mut payload = vec![0x03u8];
    payload.extend_from_slice(sql.as_bytes());
    __my_send_packet(stream, 0, &payload)?;
    let pkt = __my_read_packet(stream)?;
    if pkt.is_empty() { return Err("empty MySQL response".to_string()); }
    if pkt[0] == 0xff { return Err(__my_err_text(&pkt)); }
    if pkt[0] == 0x00 {
        let mut off = 1usize;
        let affected = __lenenc_u64(&pkt, &mut off).unwrap_or(0) as i64;
        return Ok((Vec::new(), affected));
    }
    let col_count = __lenenc_count(&pkt);
    let mut fields: Vec<String> = Vec::new();
    for _ in 0..col_count {
        let def = __my_read_packet(stream)?;
        let mut off = 0usize;
        let mut name = String::new();
        for f in 0..6 {
            match __lenenc_str(&def, &mut off) {
                Some(v) => { if f == 4 { name = v; } }
                None => { off = def.len(); }
            }
        }
        fields.push(name);
    }
    let term = __my_read_packet(stream)?;
    if !term.is_empty() && term[0] == 0xff { return Err(__my_err_text(&term)); }
    let mut rows: Vec<V> = Vec::new();
    loop {
        let pkt = __my_read_packet(stream)?;
        if pkt.is_empty() { break; }
        if pkt[0] == 0xff { return Err(__my_err_text(&pkt)); }
        if pkt[0] == 0xfe && pkt.len() < 9 { break; }
        let mut off = 0usize;
        let row = __map_new();
        for c in 0..col_count {
            let fname = fields.get(c).cloned().unwrap_or_else(|| format!("col{}", c));
            match __lenenc_str(&pkt, &mut off) {
                Some(v) => { __map_insert(&row, V::Str(fname), __variant("Str", vec![V::Str(v)])); }
                None => { __map_insert(&row, V::Str(fname), __variant("Null", vec![])); }
            }
        }
        rows.push(row);
    }
    let n = rows.len() as i64;
    Ok((rows, n))
}
fn __my_escape_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    for ch in s.chars() {
        match ch {
            '\0' => out.push_str("\\0"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("\\'"),
            '"' => out.push_str("\\\""),
            '\u{1a}' => out.push_str("\\Z"),
            _ => out.push(ch),
        }
    }
    out
}
fn __my_param_literal(v: &V) -> String {
    match v {
        V::Null => "NULL".to_string(),
        V::Bool(b) => if *b { "1".to_string() } else { "0".to_string() },
        V::Int(i) => i.to_string(),
        V::Float(f) => format!("{}", f),
        V::Str(s) => format!("'{}'", __my_escape_string(s)),
        V::Obj(o) if o.borrow().variant => {
            let name = o.borrow().name.clone();
            let arg = o.borrow().items.get(0).cloned().unwrap_or(V::Null);
            match name.as_str() {
                "Null" => "NULL".to_string(),
                "Bool" => match arg { V::Bool(b) => if b { "1".to_string() } else { "0".to_string() }, _ => if __as_str(&arg) == "true" { "1".to_string() } else { "0".to_string() } },
                "Num" => match arg { V::Int(i) => i.to_string(), V::Float(f) => format!("{}", f), _ => __as_str(&arg) },
                "Str" => format!("'{}'", __my_escape_string(&__as_str(&arg))),
                _ => format!("'{}'", __my_escape_string(&__json_stringify(v))),
            }
        }
        _ => format!("'{}'", __my_escape_string(&__json_stringify(v))),
    }
}
fn __my_interpolate(sql: &str, params: &V) -> Result<String, String> {
    let plist: Vec<V> = match params { V::Arr(a) => a.borrow().clone(), _ => vec![] };
    let chars: Vec<char> = sql.chars().collect();
    let mut out = String::new();
    let mut pi = 0usize;
    let mut quote: Option<char> = None;
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if let Some(q) = quote {
            out.push(ch);
            if ch == '\\' && q != '\u{60}' && i + 1 < chars.len() {
                i += 1;
                out.push(chars[i]);
                i += 1;
                continue;
            }
            if ch == q {
                if q != '\u{60}' && i + 1 < chars.len() && chars[i + 1] == q {
                    i += 1;
                    out.push(chars[i]);
                    i += 1;
                    continue;
                }
                quote = None;
            }
            i += 1;
            continue;
        }
        if ch == '\'' || ch == '"' || ch == '\u{60}' { quote = Some(ch); out.push(ch); i += 1; continue; }
        if ch == '?' {
            if pi >= plist.len() { return Err("my_query_p: not enough parameters for placeholders".to_string()); }
            out.push_str(&__my_param_literal(&plist[pi]));
            pi += 1;
            i += 1;
            continue;
        }
        out.push(ch);
        i += 1;
    }
    if pi != plist.len() { return Err(format!("my_query_p: {} parameter(s) supplied but {} placeholder(s) used", plist.len(), pi)); }
    Ok(out)
}
// ---- big unsigned integer arithmetic (base 256, big-endian) for RSA ----
fn __bn_trim(v: &[u8]) -> Vec<u8> {
    let mut i = 0usize;
    while i + 1 < v.len() && v[i] == 0 { i += 1; }
    v[i..].to_vec()
}
fn __bn_cmp(a: &[u8], b: &[u8]) -> i32 {
    let a = __bn_trim(a); let b = __bn_trim(b);
    if a.len() != b.len() { return if a.len() < b.len() { -1 } else { 1 }; }
    for i in 0..a.len() { if a[i] != b[i] { return if a[i] < b[i] { -1 } else { 1 }; } }
    0
}
fn __bn_add(a: &[u8], b: &[u8]) -> Vec<u8> {
    let n = std::cmp::max(a.len(), b.len());
    let mut out = vec![0u8; n + 1];
    let mut carry: u16 = 0;
    for i in 0..n {
        let av = if i < a.len() { a[a.len() - 1 - i] as u16 } else { 0 };
        let bv = if i < b.len() { b[b.len() - 1 - i] as u16 } else { 0 };
        let s = av + bv + carry;
        out[n - i] = (s & 0xff) as u8;
        carry = s >> 8;
    }
    out[0] = carry as u8;
    __bn_trim(&out)
}
fn __bn_sub(a: &[u8], b: &[u8]) -> Vec<u8> {
    let n = a.len();
    let mut out = vec![0u8; n];
    let mut borrow: i16 = 0;
    for i in 0..n {
        let av = a[n - 1 - i] as i16;
        let bv = if i < b.len() { b[b.len() - 1 - i] as i16 } else { 0 };
        let mut d = av - bv - borrow;
        if d < 0 { d += 256; borrow = 1; } else { borrow = 0; }
        out[n - 1 - i] = d as u8;
    }
    __bn_trim(&out)
}
fn __bn_add_mod(a: &[u8], b: &[u8], m: &[u8]) -> Vec<u8> {
    let mut r = __bn_add(a, b);
    if __bn_cmp(&r, m) >= 0 { r = __bn_sub(&r, m); }
    r
}
fn __bn_mod(a: &[u8], m: &[u8]) -> Vec<u8> {
    let mut r: Vec<u8> = vec![0];
    for &byte in a {
        for bit in (0..8).rev() {
            r = __bn_add(&r, &r);
            if (byte >> bit) & 1 == 1 { r = __bn_add(&r, &[1]); }
            if __bn_cmp(&r, m) >= 0 { r = __bn_sub(&r, m); }
        }
    }
    __bn_trim(&r)
}
fn __bn_mul_mod(a: &[u8], b: &[u8], m: &[u8]) -> Vec<u8> {
    let mut result: Vec<u8> = vec![0];
    let mut cur = __bn_mod(a, m);
    for &byte in b.iter().rev() {
        for bit in 0..8 {
            if (byte >> bit) & 1 == 1 { result = __bn_add_mod(&result, &cur, m); }
            cur = __bn_add_mod(&cur, &cur, m);
        }
    }
    result
}
fn __bn_pow_mod(base: &[u8], exp: &[u8], m: &[u8]) -> Vec<u8> {
    let mut result: Vec<u8> = vec![1];
    let mut cur = __bn_mod(base, m);
    for &byte in exp.iter().rev() {
        for bit in 0..8 {
            if (byte >> bit) & 1 == 1 { result = __bn_mul_mod(&result, &cur, m); }
            cur = __bn_mul_mod(&cur, &cur, m);
        }
    }
    if __bn_cmp(&result, m) >= 0 { result = __bn_mod(&result, m); }
    result
}
fn __der_tlv(buf: &[u8], off: usize) -> Result<(u8, usize, usize, usize), String> {
    if off + 2 > buf.len() { return Err("truncated DER".to_string()); }
    let tag = buf[off];
    let mut pos = off + 1;
    let mut len = buf[pos] as usize;
    pos += 1;
    if len & 0x80 != 0 {
        let nb = len & 0x7f;
        len = 0;
        for _ in 0..nb { if pos >= buf.len() { return Err("truncated DER length".to_string()); } len = (len << 8) | buf[pos] as usize; pos += 1; }
    }
    if pos + len > buf.len() { return Err("truncated DER value".to_string()); }
    Ok((tag, pos, pos + len, pos + len))
}
fn __parse_rsa_pem(pem: &str) -> Result<(Vec<u8>, Vec<u8>, usize), String> {
    let mut b64 = String::new();
    for line in pem.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with("-----") { continue; }
        b64.push_str(t);
    }
    let der = match __b64_decode(&b64) { Some(d) => d, None => return Err("invalid RSA public key PEM".to_string()) };
    let (_t, start, _end, _n) = __der_tlv(&der, 0)?;
    let (_tag_alg, _as, _ae, alg_next) = __der_tlv(&der, start)?;
    let (_tag_bits, bs, be, _bn) = __der_tlv(&der, alg_next)?;
    if bs >= be { return Err("invalid RSA public key".to_string()); }
    let rsa = &der[bs + 1..be];
    let (_ts, seq_start, _se, _sn) = __der_tlv(rsa, 0)?;
    let (_tn, ns, ne, n_next) = __der_tlv(rsa, seq_start)?;
    let (_te, es, ee, _en) = __der_tlv(rsa, n_next)?;
    let n = __bn_trim(&rsa[ns..ne]);
    let e = __bn_trim(&rsa[es..ee]);
    let k = n.len();
    Ok((n, e, k))
}
fn __my_rsa_token(password: &str, scramble: &[u8], pem: &str) -> Result<Vec<u8>, String> {
    let (n, e, k) = __parse_rsa_pem(pem)?;
    let mut pw: Vec<u8> = password.as_bytes().to_vec();
    pw.push(0);
    let msg: Vec<u8> = pw.iter().enumerate().map(|(i, &b)| {
        let s = if scramble.is_empty() { 0 } else { scramble[i % scramble.len()] };
        b ^ s
    }).collect();
    if k < msg.len() + 11 { return Err("password too long for RSA public key".to_string()); }
    let ps_len = k - msg.len() - 3;
    let mut padded = vec![0u8; k];
    padded[1] = 0x02;
    let mut filled = 0usize;
    while filled < ps_len {
        let rnd = __random_bytes(ps_len - filled + 8);
        for &b in &rnd {
            if b != 0 && filled < ps_len { padded[2 + filled] = b; filled += 1; }
        }
    }
    padded[2 + ps_len] = 0;
    padded[3 + ps_len..].copy_from_slice(&msg);
    let encrypted = __bn_pow_mod(&padded, &e, &n);
    let mut out = vec![0u8; k];
    let src = if encrypted.len() < k { &encrypted[..] } else { &encrypted[encrypted.len() - k..] };
    let start = k - src.len();
    out[start..].copy_from_slice(src);
    Ok(out)
}
fn __my_query_p_v(v: &V, sql: &str, params: &V) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    let query = match __my_interpolate(sql, params) { Ok(q) => q, Err(e) => return __result_err(&e) };
    let id = __handle_id(v);
    let mut stream = __my_conns().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    let res = match stream.as_mut() { Some(s) => __my_query_inner(s, &query), None => return __result_err("my_query_p on a closed My connection") };
    if let Some(s) = stream.take() { __my_conns().lock().unwrap_or_else(|e| e.into_inner()).insert(id, s); }
    match res { Ok((rows, _)) => __result_ok(__arrv(rows)), Err(e) => __result_err(&e) }
}
fn __my_exec_p_v(v: &V, sql: &str, params: &V) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    let query = match __my_interpolate(sql, params) { Ok(q) => q, Err(e) => return __result_err(&e) };
    let id = __handle_id(v);
    let mut stream = __my_conns().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    let res = match stream.as_mut() { Some(s) => __my_query_inner(s, &query), None => return __result_err("my_exec_p on a closed My connection") };
    if let Some(s) = stream.take() { __my_conns().lock().unwrap_or_else(|e| e.into_inner()).insert(id, s); }
    match res { Ok((_, n)) => __result_ok(V::Int(n)), Err(e) => __result_err(&e) }
}
// Values crossing thread/channel boundaries are always deep-cloned first
// (fresh Rc graph, shared only via registry ids for handles), so the moved
// graph is exclusively owned by the receiving thread.
unsafe impl Send for V {}
fn __v_deep_clone(v: &V) -> V {
    match v {
        V::Arr(a) => __arrv(a.borrow().iter().map(__v_deep_clone).collect()),
        V::Map(m) => {
            let nm = __map_new();
            for (k, val) in m.borrow().iter() { __map_insert(&nm, __v_deep_clone(k), __v_deep_clone(val)); }
            nm
        }
        V::Obj(o) => {
            let (name, variant, fields, items) = {
                let b = o.borrow();
                (b.name.clone(), b.variant,
                 b.fields.iter().map(|(k, val)| (k.clone(), __v_deep_clone(val))).collect::<Vec<(String, V)>>(),
                 b.items.iter().map(__v_deep_clone).collect::<Vec<V>>())
            };
            V::Obj(Rc::new(RefCell::new(Obj { name, variant, fields, items })))
        }
        V::Closure(c) => {
            let caps: Vec<V> = c.caps.iter().map(__v_deep_clone).collect();
            V::Closure(Rc::new(Closure { id: c.id, caps }))
        }
        V::Cell(c) => V::Cell(Rc::new(RefCell::new(__v_deep_clone(&c.borrow())))),
        other => other.clone(),
    }
}
struct ChanState { queue: std::collections::VecDeque<V>, closed: bool }
fn __chans() -> &'static std::sync::Mutex<HashMap<usize, std::sync::Arc<(std::sync::Mutex<ChanState>, std::sync::Condvar)>>> {
    static ONCE: std::sync::OnceLock<std::sync::Mutex<HashMap<usize, std::sync::Arc<(std::sync::Mutex<ChanState>, std::sync::Condvar)>>>> = std::sync::OnceLock::new();
    ONCE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}
fn __threads() -> &'static std::sync::Mutex<HashMap<usize, Option<std::thread::JoinHandle<V>>>> {
    static ONCE: std::sync::OnceLock<std::sync::Mutex<HashMap<usize, Option<std::thread::JoinHandle<V>>>>> = std::sync::OnceLock::new();
    ONCE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}
fn __chan_arc(v: &V) -> Option<std::sync::Arc<(std::sync::Mutex<ChanState>, std::sync::Condvar)>> {
    let id = __handle_id(v);
    __chans().lock().unwrap_or_else(|e| e.into_inner()).get(&id).cloned()
}
fn __channel_new_v() -> V {
    let id = __next_id();
    let arc = std::sync::Arc::new((std::sync::Mutex::new(ChanState { queue: std::collections::VecDeque::new(), closed: false }), std::sync::Condvar::new()));
    __chans().lock().unwrap_or_else(|e| e.into_inner()).insert(id, arc);
    __handle_obj("Chan", id)
}
fn __chan_send_v(v: &V, val: V) -> V {
    let arc = match __chan_arc(v) { Some(a) => a, None => __trap("chan_send() expects a Chan from channel_new()", 0) };
    let cloned = __v_deep_clone(&val);
    let (lock, cvar) = &*arc;
    let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
    if st.closed { __trap("chan_send on closed channel", 0); }
    st.queue.push_back(cloned);
    cvar.notify_one();
    V::Null
}
fn __chan_pop_locked(st: &mut ChanState) -> Option<V> { st.queue.pop_front() }
fn __chan_recv_v(v: &V) -> V {
    let arc = match __chan_arc(v) { Some(a) => a, None => __trap("chan_recv() expects a Chan from channel_new()", 0) };
    let (lock, cvar) = &*arc;
    let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
    loop {
        if let Some(x) = __chan_pop_locked(&mut st) { return x; }
        if st.closed { __trap("chan_recv on closed channel", 0); }
        st = cvar.wait(st).unwrap();
    }
}
fn __chan_try_recv_v(v: &V) -> V {
    let arc = match __chan_arc(v) { Some(a) => a, None => __trap("chan_try_recv() expects a Chan from channel_new()", 0) };
    let (lock, _cvar) = &*arc;
    let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
    match __chan_pop_locked(&mut st) { Some(x) => __opt_some(x), None => __opt_none() }
}
fn __chan_recv_timeout_v(v: &V, ms: i64) -> V {
    let arc = match __chan_arc(v) { Some(a) => a, None => __trap("chan_recv_timeout() expects a Chan from channel_new()", 0) };
    let (lock, cvar) = &*arc;
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(if ms < 0 { 0 } else { ms as u64 });
    let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
    loop {
        if let Some(x) = __chan_pop_locked(&mut st) { return __opt_some(x); }
        if st.closed { return __opt_none(); }
        let now = std::time::Instant::now();
        if now >= deadline { return __opt_none(); }
        let (next_st, _) = cvar.wait_timeout(st, deadline - now).unwrap();
        st = next_st;
    }
}
fn __chan_close_v(v: &V) -> V {
    if let Some(arc) = __chan_arc(v) {
        let (lock, cvar) = &*arc;
        let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
        st.closed = true;
        cvar.notify_all();
    }
    V::Null
}
fn __spawn_v(closure: V) -> V {
    let cloned = __v_deep_clone(&closure);
    let handle = std::thread::spawn(move || __call_value(&cloned, vec![]));
    let id = __next_id();
    __threads().lock().unwrap_or_else(|e| e.into_inner()).insert(id, Some(handle));
    __result_ok(__handle_obj("Thread", id))
}
fn __thread_join_v(v: &V) -> V {
    let id = __handle_id(v);
    let handle = __threads().lock().unwrap_or_else(|e| e.into_inner()).remove(&id).flatten();
    let handle = match handle { Some(h) => h, None => return __result_err("thread_join on an unknown or already-joined Thread") };
    match handle.join() {
        Ok(val) => __result_ok(val),
        Err(_) => __result_err("thread panicked"),
    }
}
// ---- property testing + model checking + task scopes (AOT mirror of checklib) ----
struct PropSpecR { kind: u8, lo: i64, hi: i64, alphabet: String, max_len: usize }
thread_local! {
    static __PROP_SPECS: RefCell<Option<Vec<PropSpecR>>> = RefCell::new(None);
    static __PROP_VALUES: RefCell<Option<Vec<V>>> = RefCell::new(None);
    static __PROP_CURSOR: RefCell<usize> = RefCell::new(0);
}
fn __prop_placeholder(kind: u8, lo: i64) -> V {
    match kind { 0 => V::Int(lo), 2 => V::Str(String::new()), 3 => __arrv(vec![]), _ => V::Bool(false) }
}
fn __prop_value(spec: PropSpecR) -> V {
    let probing = __PROP_SPECS.with(|s| s.borrow().is_some());
    let delivering = __PROP_VALUES.with(|s| s.borrow().is_some());
    if probing {
        let kind = spec.kind;
        let lo = spec.lo;
        let slot = __PROP_CURSOR.with(|c| { let mut c = c.borrow_mut(); let v = *c; *c += 1; v });
        if !delivering {
            __PROP_SPECS.with(|s| {
                let mut b = s.borrow_mut();
                if let Some(list) = b.as_mut() {
                    // recording phase: register the slot's spec on first sight
                    if slot >= list.len() { list.push(spec); }
                }
            });
            return __prop_placeholder(kind, lo);
        }
        return __PROP_VALUES.with(|vals| {
            let b = vals.borrow();
            match b.as_ref() {
                Some(list) if !list.is_empty() => list[slot % list.len()].clone(),
                _ => __prop_placeholder(kind, lo),
            }
        });
    }
    __prop_placeholder(spec.kind, spec.lo)
}
fn __prop_spec_int(lo: i64, hi: i64) -> V { __prop_value(PropSpecR { kind: 0, lo, hi, alphabet: String::new(), max_len: 0 }) }
fn __prop_spec_str(alphabet: &str, max_len: i64) -> V { __prop_value(PropSpecR { kind: 2, lo: 0, hi: 0, alphabet: alphabet.to_string(), max_len: if max_len < 0 { 0 } else { max_len as usize } }) }
fn __prop_spec_bool() -> V { __prop_value(PropSpecR { kind: 1, lo: 0, hi: 0, alphabet: String::new(), max_len: 0 }) }
fn __prop_spec_vec(lo: i64, hi: i64, max_len: i64) -> V { __prop_value(PropSpecR { kind: 3, lo, hi, alphabet: String::new(), max_len: if max_len < 0 { 0 } else { max_len as usize } }) }
fn __mulberry32(seed: u64) -> impl FnMut() -> f64 {
    let mut a = seed;
    move || {
        a = a.wrapping_add(0x6D2B79F5);
        let mut t = ((a ^ (a >> 15)) as u32).wrapping_mul((a | 1) as u32) as u64;
        let u = ((t ^ (t >> 7)) as u32).wrapping_mul((t | 61) as u32) as u64;
        t = ((t ^ u) as u32 as u64) ^ t;
        (((t ^ (t >> 14)) as u32) as f64) / 4294967296.0
    }
}
fn __gen_prop_value(spec: &PropSpecR, rand: &mut impl FnMut() -> f64) -> V {
    match spec.kind {
        0 => V::Int(spec.lo + (rand() * ((spec.hi - spec.lo + 1) as f64)) as i64),
        1 => V::Bool(rand() < 0.5),
        3 => {
            let n = (rand() * ((spec.max_len + 1) as f64)) as usize;
            __arrv((0..n).map(|_| V::Int(spec.lo + (rand() * ((spec.hi - spec.lo + 1) as f64)) as i64)).collect())
        }
        _ => {
            let chars: Vec<char> = spec.alphabet.chars().collect();
            let alpha: Vec<char> = if chars.is_empty() { vec!['a', 'b', 'c'] } else { chars };
            let n = (rand() * ((spec.max_len + 1) as f64)) as usize;
            let mut s = String::new();
            for _ in 0..n { s.push(alpha[(rand() * alpha.len() as f64) as usize % alpha.len()]); }
            V::Str(s)
        }
    }
}
fn __shrink_candidates(target: &V) -> Vec<V> {
    match target {
        V::Int(n) => {
            let mut out: Vec<V> = vec![V::Int(0)];
            let mut v = n / 2;
            while v != 0 { out.push(V::Int(v)); v /= 2; }
            if *n > 0 { out.push(V::Int(n - 1)); } else if *n < 0 { out.push(V::Int(n + 1)); }
            out.retain(|x| !matches!(x, V::Int(m) if m == n));
            out
        }
        V::Bool(b) => if *b { vec![V::Bool(false)] } else { vec![] },
        V::Str(s) => {
            let chars: Vec<char> = s.chars().collect();
            let mut lens: Vec<usize> = vec![0];
            let mut n = chars.len() / 2;
            while n >= 1 { lens.push(n); if n == 1 { break; } n /= 2; }
            if chars.len() > 1 { lens.push(chars.len() - 1); }
            lens.dedup();
            lens.retain(|l| *l != chars.len());
            lens.iter().map(|l| V::Str(chars[..*l].iter().collect())).collect()
        }
        V::Arr(a) => {
            let items = a.borrow().clone();
            let mut out: Vec<V> = vec![__arrv(vec![])];
            let mut n = items.len() / 2;
            while n >= 1 { out.push(__arrv(items[..n].to_vec())); if n == 1 { break; } n /= 2; }
            if !items.is_empty() { out.push(__arrv(items[..items.len() - 1].to_vec())); }
            for i in 0..items.len() {
                if let V::Int(x) = items[i] {
                    let mut c = items.clone();
                    c[i] = V::Int(x / 2);
                    out.push(__arrv(c));
                }
            }
            out.retain(|x| !__eq(x, target));
            out
        }
        _ => vec![],
    }
}
fn __invoke_template(template: &V, vals: Vec<V>) -> Result<(), String> {
    __PROP_CURSOR.with(|c| { *c.borrow_mut() = 0; });
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| __call_value(template, vals))) {
        Ok(V::Bool(true)) => Ok(()),
        Ok(V::Int(1)) => Ok(()),
        Ok(V::Bool(false)) => Err("property returned false".to_string()),
        Ok(V::Int(0)) => Err("property returned false".to_string()),
        Ok(other) => Err(__disp(&other)),
        Err(payload) => {
            let msg = if let Some(s) = payload.downcast_ref::<String>() { s.clone() }
                else if let Some(s) = payload.downcast_ref::<&str>() { s.to_string() }
                else { "panic in property template".to_string() };
            Err(msg)
        }
    }
}
fn __v_json(v: &V) -> String { __json_stringify(v) }
fn __check_property_v(template: V, runs_arg: i64, seed_arg: i64) -> V {
    let runs = if runs_arg < 1 { 100usize } else { runs_arg as usize };
    let seed = seed_arg as u64;
    __PROP_SPECS.with(|s| { *s.borrow_mut() = Some(Vec::new()); });
    __PROP_VALUES.with(|s| { *s.borrow_mut() = None; });
    __PROP_CURSOR.with(|c| { *c.borrow_mut() = 0; });
    let _ = __invoke_template(&template, vec![]);
    let specs: Vec<PropSpecR> = __PROP_SPECS.with(|s| s.borrow_mut().take().unwrap_or_default());
    if specs.is_empty() {
        return __result_err("check_property: template made no prop_* calls (add prop_int/prop_str/prop_bool/prop_vec_i64 calls)");
    }
    let mut rand = __mulberry32(seed);
    let template_c = template.clone();
    let fails = |vals: &Vec<V>| -> bool {
        __PROP_VALUES.with(|s| { *s.borrow_mut() = Some(vals.clone()); });
        __PROP_CURSOR.with(|c| { *c.borrow_mut() = 0; });
        let r = __invoke_template(&template_c, vals.clone());
        __PROP_VALUES.with(|s| { *s.borrow_mut() = None; });
        r.is_err()
    };
    for r in 0..runs {
        let values: Vec<V> = specs.iter().map(|sp| __gen_prop_value(sp, &mut rand)).collect();
        if fails(&values) {
            let mut best = values.clone();
            let mut improved = true;
            let mut guard = 0;
            while improved && guard < 64 {
                guard += 1;
                improved = false;
                for i in 0..best.len() {
                    if let V::Int(cur) = best[i] {
                        if cur > 0 {
                            let mut at0 = best.clone();
                            at0[i] = V::Int(0);
                            if fails(&at0) {
                                let (mut lo, mut hi) = (0i64, cur);
                                while hi - lo > 1 {
                                    let mid = lo + (hi - lo) / 2;
                                    let mut t = best.clone();
                                    t[i] = V::Int(mid);
                                    if fails(&t) { hi = mid; } else { lo = mid; }
                                }
                                if hi != cur { best[i] = V::Int(hi); improved = true; continue; }
                            }
                        }
                    }
                    for cand in __shrink_candidates(&best[i].clone()) {
                        let mut trial = best.clone();
                        trial[i] = cand;
                        if fails(&trial) {
                            if !__eq(&trial[i], &best[i]) { best = trial; improved = true; }
                            break;
                        }
                    }
                }
            }
            let shown = if best.len() == 1 { __v_json(&best[0]) } else { __v_json(&__arrv(best.clone())) };
            return __result_err(&format!("property failed: input={} (seed={}, runs={})", shown, seed, r + 1));
        }
    }
    __result_ok(V::Int(runs as i64))
}
fn __v_state_vec(v: &V) -> Vec<V> {
    match v { V::Arr(a) => a.borrow().clone(), other => vec![other.clone()] }
}
fn __check_model_v(width_arg: i64, depth_arg: i64, initial: V, step_fn: V, inv_fn: V) -> V {
    let mut width = width_arg;
    let init_state = __v_state_vec(&initial);
    if width < init_state.len() as i64 { width = init_state.len() as i64; }
    if width <= 0 { return __result_err("check_model: width must be positive (or pass a Vec state)"); }
    let max_depth = if depth_arg < 0 { 0usize } else { depth_arg as usize };
    let inv_err = |state: &Vec<V>| -> Option<String> {
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| __call_value(&inv_fn, vec![__arrv(state.clone())]))) {
            Ok(V::Bool(true)) => None,
            Ok(V::Int(1)) => None,
            Ok(V::Bool(false)) => Some("invariant returned false".to_string()),
            Ok(V::Int(0)) => Some("invariant returned false".to_string()),
            Ok(other) => Some(__disp(&other)),
            Err(payload) => {
                if let Some(s) = payload.downcast_ref::<String>() { Some(s.clone()) }
                else if let Some(s) = payload.downcast_ref::<&str>() { Some(s.to_string()) }
                else { Some("panic in invariant".to_string()) }
            }
        }
    };
    if let Some(e) = inv_err(&init_state) {
        return __result_err(&format!("invariant violated: trace=[] state={} error={} (states=1)", __v_json(&__arrv(init_state)), e));
    }
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    seen.insert(__v_json(&__arrv(init_state.clone())));
    let mut frontier: Vec<(Vec<V>, Vec<i64>)> = vec![(init_state, vec![])];
    let mut states: i64 = 1;
    for depth in 0..max_depth {
        let mut next: Vec<(Vec<V>, Vec<i64>)> = Vec::new();
        for (state, trace) in &frontier {
            for a in 0..width {
                let ns_raw = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| __call_value(&step_fn, vec![__arrv(state.clone()), V::Int(a)]))) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                let ns = __v_state_vec(&ns_raw);
                let key = __v_json(&__arrv(ns.clone()));
                if seen.contains(&key) { continue; }
                seen.insert(key);
                states += 1;
                let mut ntrace = trace.clone();
                ntrace.push(a);
                if let Some(e) = inv_err(&ns) {
                    let tr: Vec<String> = ntrace.iter().map(|x| x.to_string()).collect();
                    return __result_err(&format!("invariant violated: trace=[{}] state={} error={} (states={})", tr.join(","), __v_json(&__arrv(ns)), e, states));
                }
                next.push((ns, ntrace));
                let _ = depth;
            }
        }
        frontier = next;
        if frontier.is_empty() { break; }
    }
    __result_ok(V::Int(states))
}
fn __task_scope_v(fns: &V) -> V {
    let list = match fns { V::Arr(a) => a.borrow().clone(), _ => vec![] };
    let mut results: Vec<V> = Vec::new();
    for f in &list {
        let cloned = __v_deep_clone(f);
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| __call_value(&cloned, vec![]))) {
            Ok(v) => results.push(v),
            Err(payload) => {
                let msg = if let Some(s) = payload.downcast_ref::<String>() { s.clone() }
                    else if let Some(s) = payload.downcast_ref::<&str>() { s.to_string() }
                    else { "panic in task".to_string() };
                return __result_err(&msg);
            }
        }
    }
    __result_ok(__arrv(results))
}
fn __my_query_v(v: &V, sql: &str) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    let id = __handle_id(v);
    let mut stream = __my_conns().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    let res = match stream.as_mut() { Some(s) => __my_query_inner(s, sql), None => return __result_err("my_query on a closed My connection") };
    if let Some(s) = stream.take() { __my_conns().lock().unwrap_or_else(|e| e.into_inner()).insert(id, s); }
    match res { Ok((rows, _)) => __result_ok(__arrv(rows)), Err(e) => __result_err(&e) }
}
fn __my_exec_v(v: &V, sql: &str) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    let id = __handle_id(v);
    let mut stream = __my_conns().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    let res = match stream.as_mut() { Some(s) => __my_query_inner(s, sql), None => return __result_err("my_exec on a closed My connection") };
    if let Some(s) = stream.take() { __my_conns().lock().unwrap_or_else(|e| e.into_inner()).insert(id, s); }
    match res { Ok((_, n)) => __result_ok(V::Int(n)), Err(e) => __result_err(&e) }
}
// ---- math stdlib ----
fn __math_gcd(a: i64, b: i64) -> i64 { let mut x = a.abs(); let mut y = b.abs(); while y != 0 { let t = x % y; x = y; y = t; } x }
fn __math_lcm(a: i64, b: i64) -> i64 { let g = __math_gcd(a, b); if g == 0 { 0 } else { (((a / g) as i128) * (b.abs() as i128)) as i64 } }
fn __math_is_prime(n: i64) -> bool { if n < 2 { return false; } if n < 4 { return true; } if n % 2 == 0 || n % 3 == 0 { return false; } let mut p = 5i64; while (p as i128) * (p as i128) <= n as i128 { if n % p == 0 || n % (p + 2) == 0 { return false; } p += 6; } true }
fn __math_prime_factors(n: i64) -> V { let mut x = n.abs(); let mut out: Vec<V> = vec![]; if x >= 2 { while x % 2 == 0 { out.push(V::Int(2)); x /= 2; } let mut p = 3i64; while (p as i128) * (p as i128) <= x as i128 { while x % p == 0 { out.push(V::Int(p)); x /= p; } p += 2; } if x > 1 { out.push(V::Int(x)); } } __arrv(out) }
fn __math_binom(n: i64, k: i64) -> V { if n < 0 || k < 0 || k > n { return V::Int(0); } let kk = if k > n - k { n - k } else { k }; let mut r: i128 = 1; for i in 1..=kk { r = r * ((n - kk + i) as i128) / (i as i128); if r > 9_007_199_254_740_991i128 { __trap("binom overflow", 0); } } V::Int(r as i64) }
fn __math_mod_pow(b: i64, e: i64, m: i64) -> V { if m <= 0 { __trap("mod_pow: modulus must be positive", 0); } if e < 0 { __trap("mod_pow: negative exponent is not supported", 0); } let mm = m as i128; let mut base = (((b as i128) % mm) + mm) % mm; let mut exp = e as u64; let mut r: i128 = 1 % mm; while exp > 0 { if exp & 1 == 1 { r = (r * base) % mm; } base = (base * base) % mm; exp >>= 1; } V::Int(r as i64) }
// ---- UI rendering (HTML) + browser-only DOM builtins ----
fn __ui_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}
fn __ui_valid_tag(t: &str) -> bool {
    if t.is_empty() { return false; }
    let mut chars = t.chars();
    let first = chars.next().unwrap();
    if !first.is_ascii_alphabetic() { return false; }
    t.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}
fn __ui_el(tag: &str, attrs: &V, children: &V) -> V {
    if !__ui_valid_tag(tag) { __trap(&format!("ui_el: invalid tag name {}", tag), 0); }
    let mut out = format!("<{}", tag);
    if let V::Map(entries) = attrs {
        for (k, v) in entries.borrow().iter() {
            let key = __as_str(k);
            match v { V::Null => continue, V::Bool(false) => continue, _ => {} }
            out.push(' ');
            out.push_str(&key);
            out.push_str("=\"");
            out.push_str(&__ui_escape(&__as_str(v)));
            out.push('"');
        }
    }
    out.push('>');
    let lower = tag.to_ascii_lowercase();
    let voids = ["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"];
    if voids.contains(&lower.as_str()) { return V::Str(out); }
    if let V::Arr(kids) = children {
        for c in kids.borrow().iter() { out.push_str(&__as_str(c)); }
    }
    out.push_str("</");
    out.push_str(tag);
    out.push('>');
    V::Str(out)
}
fn __ui_doc(title: &str, body: &str, css: &str) -> V {
    let style = if css.is_empty() { String::new() } else {
        format!("\n  <style>{}</style>", css.replace("</style", "<\\/style"))
    };
    V::Str(format!("<!doctype html>\n<html lang=\"en\">\n<head>\n  <meta charset=\"utf-8\">\n  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n  <title>{}</title>{}\n</head>\n<body>\n{}\n</body>\n</html>", __ui_escape(title), style, body))
}
fn __ui_fragment(children: &V) -> V {
    let mut out = String::new();
    if let V::Arr(kids) = children { for c in kids.borrow().iter() { out.push_str(&__as_str(c)); } }
    V::Str(out)
}
fn __ui_classes(names: &V) -> V {
    let mut parts: Vec<String> = vec![];
    if let V::Arr(items) = names {
        for n in items.borrow().iter() {
            let s = __as_str(n).trim().to_string();
            if !s.is_empty() { parts.push(s); }
        }
    }
    V::Str(parts.join(" "))
}
fn __web_only(name: &str) -> ! { __trap(&format!("{}() requires a web/browser target (build with --target web or run hattele dev; use render_to_string for server-side HTML)", name), 0) }
// ---- Hattele reactive UI framework runtime (server/headless rendering in AOT) ----
thread_local! {
    static __HT_PATH: RefCell<Option<String>> = RefCell::new(None);
    static __HT_MODE: RefCell<String> = RefCell::new("auto".to_string());
    static __HT_RENDER_DEPTH: Cell<i64> = Cell::new(0);
    static __HT_SSR_ROOT: RefCell<Option<V>> = RefCell::new(None);
}
fn __ht_field_get(v: &V, field: &str) -> Option<V> {
    if let V::Obj(o) = v {
        let o = o.borrow();
        for (k, val) in o.fields.iter() { if k == field { return Some(val.clone()); } }
    }
    None
}
fn __ht_view(html: String) -> V { __objv("__View", vec![("h".to_string(), V::Str(html))]) }
fn __ht_view_html(v: &V) -> Option<String> {
    if let V::Obj(o) = v {
        let o = o.borrow();
        if o.name == "__View" {
            for (k, val) in o.fields.iter() { if k == "h" { return Some(__as_str(val)); } }
        }
    }
    None
}
fn __ht_html(v: &V) -> String {
    if let Some(h) = __ht_view_html(v) { return h; }
    match v {
        V::Null => String::new(),
        V::Bool(_) => String::new(),
        V::Str(s) => __ui_escape(s),
        V::Arr(a) => {
            let mut out = String::new();
            for x in a.borrow().iter() { out.push_str(&__ht_html(x)); }
            out
        }
        _ => __ui_escape(&__disp(v)),
    }
}
fn __ht_sig(init: V) -> V {
    __objv("__Signal", vec![("v".to_string(), V::Cell(Rc::new(RefCell::new(init))))])
}
fn __ht_sig_cell(v: &V) -> Option<Rc<RefCell<V>>> {
    if let V::Obj(o) = v {
        let o = o.borrow();
        if o.name == "__Signal" {
            for (k, val) in o.fields.iter() { if k == "v" { if let V::Cell(c) = val { return Some(c.clone()); } } }
        }
    }
    None
}
fn __ht_sig_get(v: &V) -> V {
    match __ht_sig_cell(v) { Some(c) => c.borrow().clone(), None => V::Null }
}
fn __ht_sig_set(v: &V, nv: V) {
    if let Some(c) = __ht_sig_cell(v) { *c.borrow_mut() = nv; }
}
fn __ht_computed(fnval: &V) -> V {
    if !matches!(fnval, V::Closure(_)) { __trap("computed() expects a closure", 0); }
    __objv("__Computed", vec![("fn".to_string(), fnval.clone())])
}
fn __ht_computed_fn(v: &V) -> Option<V> {
    if let V::Obj(o) = v {
        let o = o.borrow();
        if o.name == "__Computed" {
            for (k, val) in o.fields.iter() { if k == "fn" { return Some(val.clone()); } }
        }
    }
    None
}
fn __ht_effect(_fnval: &V) -> V { __objv("__Effect", vec![]) }
fn __ht_use_effect(_fnval: &V) -> V { V::Null }
fn __ht_batch(fnval: &V) -> V { __call_value(fnval, vec![]) }
fn __ht_untracked(fnval: &V) -> V { __call_value(fnval, vec![]) }
fn __ht_attr_map(attrs: &V) -> V {
    let out = __map_new();
    if let V::Map(entries) = attrs {
        for (k, v) in entries.borrow().iter() {
            let key = __as_str(k);
            let mut ok = !key.is_empty();
            if ok {
                let first = key.chars().next().unwrap();
                ok = first.is_ascii_alphabetic() || first == '_' || first == ':';
                if ok {
                    for c in key.chars() {
                        if !(c.is_ascii_alphanumeric() || c == '_' || c == ':' || c == '.' || c == '-') { ok = false; break; }
                    }
                }
            }
            if !ok { __trap(&format!("el: invalid attribute name {:?}", key), 0); }
            match v { V::Null => continue, V::Bool(false) => continue, _ => {} }
            let val = if matches!(v, V::Bool(true)) { String::new() } else { __as_str(v) };
            __map_insert(&out, V::Str(key), V::Str(val));
        }
    }
    out
}
fn __ht_attr_string(m: &V) -> String {
    let mut out = String::new();
    if let V::Map(entries) = m {
        for (k, v) in entries.borrow().iter() {
            out.push(' ');
            out.push_str(&__as_str(k));
            out.push_str("=\"");
            out.push_str(&__ui_escape(&__as_str(v)));
            out.push('"');
        }
    }
    out
}
fn __ht_el(tag: &str, attrs: &V, children: &V) -> V {
    if !__ui_valid_tag(tag) { __trap(&format!("el: invalid tag name {:?}", tag), 0); }
    let m = __ht_attr_map(attrs);
    let mut out = format!("<{}{}>", tag, __ht_attr_string(&m));
    let lower = tag.to_ascii_lowercase();
    let voids = ["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"];
    if voids.contains(&lower.as_str()) { return __ht_view(out); }
    out.push_str(&__ht_html(children));
    out.push_str("</");
    out.push_str(tag);
    out.push('>');
    __ht_view(out)
}
fn __ht_text(s: &V) -> V { __ht_view(__ui_escape(&__as_str(s))) }
fn __ht_fragment(children: &V) -> V { __ht_view(__ht_html(children)) }
fn __ht_when(cond: &V, yes: &V) -> V {
    if __truthy(cond) { __ht_view(__ht_html(&__call_value(yes, vec![]))) } else { __ht_view(String::new()) }
}
fn __ht_on(view: &V, _ev: &V, _handler: &V) -> V { view.clone() }
fn __ht_each(items: &V, f: &V) -> V {
    let mut out = String::new();
    if let V::Arr(a) = items {
        let list = a.borrow().clone();
        for (i, x) in list.iter().enumerate() {
            let child = __call_value(f, vec![x.clone(), V::Int(i as i64)]);
            out.push_str(&__ht_html(&child));
        }
    }
    __ht_view(out)
}
fn __ht_each_keyed(items: &V, keyf: &V, f: &V) -> V {
    let mut out = String::new();
    if let V::Arr(a) = items {
        let list = a.borrow().clone();
        for (i, x) in list.iter().enumerate() {
            let _k = __call_value(keyf, vec![x.clone(), V::Int(i as i64)]);
            let child = __call_value(f, vec![x.clone(), V::Int(i as i64)]);
            out.push_str(&__ht_html(&child));
        }
    }
    __ht_view(out)
}
fn __ht_field(sig: &V, attrs: &V) -> V {
    let m = __ht_attr_map(attrs);
    if __map_get(&m, &V::Str("type".to_string())).is_none() {
        __map_insert(&m, V::Str("type".to_string()), V::Str("text".to_string()));
    }
    let val = __as_str(&__ht_sig_get(sig));
    __ht_view(format!("<input{} value=\"{}\">", __ht_attr_string(&m), __ui_escape(&val)))
}
fn __ht_number_field(sig: &V, attrs: &V) -> V {
    let m = __ht_attr_map(attrs);
    if __map_get(&m, &V::Str("type".to_string())).is_none() {
        __map_insert(&m, V::Str("type".to_string()), V::Str("number".to_string()));
    }
    let val = __disp(&__ht_sig_get(sig));
    __ht_view(format!("<input{} value=\"{}\">", __ht_attr_string(&m), __ui_escape(&val)))
}
fn __ht_checkbox(sig: &V, attrs: &V) -> V {
    let m = __ht_attr_map(attrs);
    __map_insert(&m, V::Str("type".to_string()), V::Str("checkbox".to_string()));
    let on = __truthy(&__ht_sig_get(sig));
    let mut s = __ht_attr_string(&m);
    if on { s.push_str(" checked=\"\""); }
    __ht_view(format!("<input{}>", s))
}
fn __ht_select_field(sig: &V, options: &V, attrs: &V) -> V {
    let cur = __as_str(&__ht_sig_get(sig));
    let mut opts = String::new();
    if let V::Arr(a) = options {
        for opt in a.borrow().iter() {
            let os = __as_str(opt);
            let mut om = __map_new();
            __map_insert(&om, V::Str("value".to_string()), V::Str(os.clone()));
            if os == cur { __map_insert(&om, V::Str("selected".to_string()), V::Str(String::new())); }
            opts.push_str(&format!("<option{}>{}</option>", __ht_attr_string(&om), __ui_escape(&os)));
        }
    }
    let m = __ht_attr_map(attrs);
    __ht_view(format!("<select{}>{}</select>", __ht_attr_string(&m), opts))
}
fn __ht_ev_value(_e: &V) -> V { V::Str(String::new()) }
fn __ht_ev_checked(_e: &V) -> V { V::Bool(false) }
fn __ht_ev_key(_e: &V) -> V { V::Str(String::new()) }
fn __ht_ev_target(_e: &V) -> V { V::Str(String::new()) }
fn __ht_ev_prevent(_e: &V) -> V { V::Null }
fn __ht_hash(s: &str) -> String {
    let mut h: u32 = 5381;
    for b in s.bytes() { h = h.wrapping_mul(33) ^ (b as u32); }
    if h == 0 { return "0".to_string(); }
    let digits = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut buf: Vec<u8> = vec![];
    let mut n = h;
    while n > 0 { buf.push(digits[(n % 36) as usize]); n /= 36; }
    buf.reverse();
    String::from_utf8(buf).unwrap()
}
fn __ht_scope_class(scope: &str) -> String {
    let mut out = String::from("ht-");
    for c in scope.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' { out.push(c); } else { out.push('-'); }
    }
    out
}
fn __ht_scope_sel(cls: &str, sel: &str) -> String {
    let mut out: Vec<String> = vec![];
    for p0 in sel.split(',') {
        let p = p0.trim();
        if p.is_empty() { continue; }
        if p == ":self" || p == ":host" { out.push(cls.to_string()); continue; }
        if p.contains(":self") { out.push(p.replace(":self", cls)); continue; }
        if p == "body" || p == "html" || p == "root" { out.push(p.to_string()); continue; }
        out.push(format!("{} {}", cls, p));
    }
    out.join(", ")
}
fn __ht_scope_parse(cls: &str, chars: &[char], start: usize, end: usize) -> String {
    let mut out = String::new();
    let mut i = start;
    while i < end {
        while i < end && chars[i].is_whitespace() { out.push(chars[i]); i += 1; }
        if i >= end { break; }
        if chars[i] == '/' && i + 1 < end && chars[i + 1] == '*' {
            let mut j = i + 2;
            while j + 1 < end && !(chars[j] == '*' && chars[j + 1] == '/') { j += 1; }
            if j + 1 >= end { break; }
            i = j + 2;
            continue;
        }
        if chars[i] == '@' {
            let mut j = i;
            while j < end && chars[j] != '{' && chars[j] != ';' { j += 1; }
            if j >= end { out.extend(&chars[i..end]); break; }
            if chars[j] == ';' { out.extend(&chars[i..=j]); i = j + 1; continue; }
            let head: String = chars[i..=j].iter().collect();
            let mut depth = 1i64;
            let mut k = j + 1;
            while k < end && depth > 0 {
                if chars[k] == '{' { depth += 1; } else if chars[k] == '}' { depth -= 1; }
                if depth > 0 { k += 1; }
            }
            let body_end = k.min(end);
            let lower = head.to_ascii_lowercase();
            let nested = lower.starts_with("@media") || lower.starts_with("@supports") || lower.starts_with("@layer") || lower.starts_with("@container") || lower.starts_with("@document");
            out.push_str(&head);
            if nested {
                out.push_str(&__ht_scope_parse(cls, chars, j + 1, body_end));
            } else {
                out.extend(&chars[(j + 1).min(end)..body_end]);
            }
            if k < end { out.push('}'); }
            i = if k >= end { end } else { k + 1 };
            continue;
        }
        let mut b = i;
        while b < end && chars[b] != '{' { b += 1; }
        if b >= end { out.extend(&chars[i..end]); break; }
        let sel: String = chars[i..b].iter().collect();
        let mut depth = 1i32;
        let mut q = b + 1;
        while q < end && depth > 0 {
            if chars[q] == '{' { depth += 1; } else if chars[q] == '}' { depth -= 1; }
            if depth > 0 { q += 1; }
        }
        let body_end = q.min(end);
        out.push_str(&__ht_scope_sel(cls, &sel));
        out.push('{');
        out.extend(&chars[(b + 1).min(end)..body_end]);
        out.push('}');
        i = if q >= end { end } else { q + 1 };
    }
    out
}
fn __ht_scope_css(scope: &str, css: &str) -> String {
    let cls = format!(".{}", __ht_scope_class(scope));
    let chars: Vec<char> = css.chars().collect();
    __ht_scope_parse(&cls, &chars, 0, chars.len())
}
fn __ht_style(css: &str) -> V {
    let mut safe = String::with_capacity(css.len());
    let lower = css.to_ascii_lowercase();
    let mut i = 0;
    while i < css.len() {
        if lower[i..].starts_with("</style") {
            safe.push_str("<\\/style");
            i += 8;
        } else {
            let ch = css[i..].chars().next().unwrap();
            safe.push(ch);
            i += ch.len_utf8();
        }
    }
    __ht_view(format!("<style data-ht-style=\"{}\">{}</style>", __ht_hash(css), safe))
}
fn __ht_scoped(scope: &str, css: &str, children: &V) -> V {
    let cls = __ht_scope_class(scope);
    let style = __ht_style(&__ht_scope_css(scope, css));
    let am = __map_new();
    __map_insert(&am, V::Str("class".to_string()), V::Str(cls));
    __map_insert(&am, V::Str("data-ht-scope".to_string()), V::Str(scope.to_string()));
    let wrapper = __ht_el("div", &am, children);
    __ht_view(format!("{}{}", __ht_html(&style), __ht_html(&wrapper)))
}
fn __ht_path() -> String {
    let stored = __HT_PATH.with(|p| p.borrow().clone());
    if let Some(s) = stored { return s; }
    match std::env::var("HATTELE_PATH") { Ok(v) if !v.is_empty() => v, _ => "/".to_string() }
}
fn __ht_norm_path(to: &str) -> String { if to.starts_with('/') { to.to_string() } else { format!("/{}", to) } }
fn __ht_navigate(to: &str) -> V { __HT_PATH.with(|p| *p.borrow_mut() = Some(__ht_norm_path(to))); V::Null }
fn __ht_router_mode(mode: &str) -> V {
    let m = if mode == "history" || mode == "hash" { mode } else { "auto" };
    __HT_MODE.with(|p| *p.borrow_mut() = m.to_string());
    V::Null
}
fn __ht_effective_mode() -> String {
    let m = __HT_MODE.with(|p| p.borrow().clone());
    if m == "history" || m == "hash" { m } else { "history".to_string() }
}
fn __ht_route(pattern: &str, render: &V) -> V {
    if !matches!(render, V::Closure(_)) { __trap("route() expects a render closure", 0); }
    __objv("__Route", vec![("pattern".to_string(), V::Str(pattern.to_string())), ("render".to_string(), render.clone())])
}
fn __ht_split_path(p: &str) -> Vec<String> {
    if p.is_empty() || p == "/" { return vec![]; }
    p.split('/').filter(|x| !x.is_empty()).map(|x| x.to_string()).collect()
}
fn __ht_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = vec![];
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(a), Some(b)) = (hi, lo) { out.push((a * 16 + b) as u8); i += 3; continue; }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}
fn __ht_match_route(pattern: &str, full: &str) -> Option<V> {
    let (pathname0, qs) = match full.find('?') { Some(i) => (&full[..i], &full[i + 1..]), None => (full, "") };
    let mut pathname = if pathname0.starts_with('/') { pathname0.to_string() } else { format!("/{}", pathname0) };
    while pathname.len() > 1 && pathname.ends_with('/') { pathname.pop(); }
    let params = __map_new();
    if !qs.is_empty() {
        for pair in qs.split('&') {
            if pair.is_empty() { continue; }
            let (k0, v0) = match pair.find('=') { Some(i) => (&pair[..i], &pair[i + 1..]), None => (pair, "") };
            let k = __ht_decode(&k0.replace('+', " "));
            let v = __ht_decode(&v0.replace('+', " "));
            __map_insert(&params, V::Str(k), V::Str(v));
        }
    }
    if pattern == "*" {
        __map_insert(&params, V::Str("*".to_string()), V::Str(__ht_split_path(&pathname).join("/")));
        return Some(params);
    }
    let mut wildcard = false;
    let mut pat = pattern.to_string();
    if pat.ends_with("/*") {
        wildcard = true;
        pat = pat[..pat.len() - 2].to_string();
        if pat.is_empty() { pat = "/".to_string(); }
    }
    let pat_segs = __ht_split_path(&pat);
    let path_segs = __ht_split_path(&pathname);
    if wildcard { if path_segs.len() < pat_segs.len() { return None; } }
    else if pat_segs.len() != path_segs.len() { return None; }
    for i in 0..pat_segs.len() {
        let seg = &pat_segs[i];
        if let Some(name) = seg.strip_prefix(':') {
            __map_insert(&params, V::Str(name.to_string()), V::Str(__ht_decode(&path_segs[i])));
        } else if seg != "*" && seg != &path_segs[i] { return None; }
    }
    if wildcard {
        let rest: Vec<String> = path_segs[pat_segs.len()..].iter().map(|s| __ht_decode(s)).collect();
        __map_insert(&params, V::Str("*".to_string()), V::Str(rest.join("/")));
    }
    Some(params)
}
fn __ht_router(routes: &V) -> V {
    let path = __ht_path();
    let list: Vec<V> = match routes { V::Arr(a) => a.borrow().clone(), _ => vec![] };
    for pass in 0..2 {
        for r in list.iter() {
            let pat = match __ht_field_get(r, "pattern") { Some(p) => __as_str(&p), None => continue };
            let is_wild = pat == "*" || pat.ends_with("/*");
            if pass == 0 && is_wild { continue; }
            if pass == 1 && !is_wild { continue; }
            if let Some(params) = __ht_match_route(&pat, &path) {
                if let Some(render) = __ht_field_get(r, "render") {
                    return __call_value(&render, vec![params]);
                }
            }
        }
    }
    let am = __map_new();
    __map_insert(&am, V::Str("class".to_string()), V::Str("ht-not-found".to_string()));
    __ht_el("div", &am, &__arrv(vec![__ht_text(&V::Str(format!("404: {}", path)))]))
}
fn __ht_link(to: &str, attrs: &V, children: &V) -> V {
    let t = __ht_norm_path(to);
    let m = __ht_attr_map(attrs);
    let href = if __ht_effective_mode() == "history" { t } else { format!("#{}", t) };
    __map_insert(&m, V::Str("href".to_string()), V::Str(href));
    __ht_el("a", &m, children)
}
fn __ht_query_cell(q: &V, name: &str) -> Option<Rc<RefCell<V>>> {
    if let Some(V::Cell(c)) = __ht_field_get(q, name) { Some(c) } else { None }
}
fn __ht_query_set(q: &V, name: &str, v: V) {
    if let Some(c) = __ht_query_cell(q, name) { *c.borrow_mut() = v; }
}
fn __ht_curl(url: &str, method: &str, body: &str) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    let up = method.to_uppercase();
    let out_res = if up == "GET" || up == "HEAD" {
        std::process::Command::new("curl").args(["-sS", "-f", "-m", "15", url]).output()
    } else {
        std::process::Command::new("curl").args(["-sS", "-f", "-m", "15", "-X", &up, "-H", "content-type: text/plain; charset=utf-8", "--data-binary", body, url]).output()
    };
    match out_res {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout).to_string();
            if out.status.success() { __result_ok(V::Str(stdout)) }
            else if !stdout.is_empty() { __result_err(&stdout) }
            else { __result_err(&String::from_utf8_lossy(&out.stderr)) }
        }
        Err(e) => __result_err(&e.to_string()),
    }
}
fn __ht_query_do_fetch(q: &V, method: &str, url: &str, is_json: bool, body: &str) {
    let mut target = url.to_string();
    if !(target.starts_with("http://") || target.starts_with("https://")) {
        match std::env::var("HATTELE_BASE_URL") {
            Ok(base) if !base.is_empty() => {
                let b = base.trim_end_matches('/').to_string();
                target = if target.starts_with('/') { format!("{}{}", b, target) } else { format!("{}/{}", b, target) };
            }
            _ => {
                __ht_query_set(q, "error", V::Str("query: relative URL needs an absolute URL or HATTELE_BASE_URL outside the browser".to_string()));
                __ht_query_set(q, "state", V::Str("error".to_string()));
                return;
            }
        }
    }
    let res = __ht_curl(&target, method, body);
    let vn = __variant_name(&res);
    if vn == "Ok" {
        let text = __as_str(&__variant_arg0(&res));
        if is_json {
            let parsed = __json_parse(&text);
            if __variant_name(&parsed) == "Ok" {
                __ht_query_set(q, "data", __variant_arg0(&parsed));
                __ht_query_set(q, "error", V::Str(String::new()));
                __ht_query_set(q, "state", V::Str("ok".to_string()));
            } else {
                let msg = __variant_arg0(&parsed);
                __ht_query_set(q, "error", V::Str(format!("invalid JSON: {}", __as_str(&msg))));
                __ht_query_set(q, "state", V::Str("error".to_string()));
            }
            return;
        }
        __ht_query_set(q, "data", V::Str(text));
        __ht_query_set(q, "error", V::Str(String::new()));
        __ht_query_set(q, "state", V::Str("ok".to_string()));
    } else {
        let msg = __variant_arg0(&res);
        __ht_query_set(q, "error", msg);
        __ht_query_set(q, "state", V::Str("error".to_string()));
    }
}
fn __ht_query_obj(method: &str, url: &str, is_json: bool, body: &str) -> V {
    let st = V::Cell(Rc::new(RefCell::new(V::Str("loading".to_string()))));
    let data = V::Cell(Rc::new(RefCell::new(if is_json { __variant("Null", vec![]) } else { V::Str(String::new()) })));
    let err = V::Cell(Rc::new(RefCell::new(V::Str(String::new()))));
    let q = __objv("__Query", vec![
        ("state".to_string(), st),
        ("data".to_string(), data),
        ("error".to_string(), err),
        ("method".to_string(), V::Str(method.to_string())),
        ("url".to_string(), V::Str(url.to_string())),
        ("body".to_string(), V::Str(body.to_string())),
        ("is_json".to_string(), V::Bool(is_json)),
    ]);
    let depth = __HT_RENDER_DEPTH.with(|d| d.get());
    if depth == 0 { __ht_query_do_fetch(&q, method, url, is_json, body); }
    q
}
fn __ht_query_fetch(method: &str, url: &str, body: &str) -> V { __ht_query_obj(method, url, false, body) }
fn __ht_query_json(url: &str) -> V { __ht_query_obj("GET", url, true, "") }
fn __ht_render_to_string(fnval: &V) -> V {
    if !matches!(fnval, V::Closure(_)) { __trap("render_to_string expects a closure/fn", 0); }
    __HT_RENDER_DEPTH.with(|d| d.set(d.get() + 1));
    let view = __call_value(fnval, vec![]);
    __HT_RENDER_DEPTH.with(|d| d.set(d.get() - 1));
    V::Str(__ht_html(&view))
}
fn __ht_mount_or_hydrate(fnval: &V) -> V {
    let out = __ht_render_to_string(fnval);
    __HT_SSR_ROOT.with(|r| { let mut b = r.borrow_mut(); if b.is_none() { *b = Some(fnval.clone()); } });
    out
}
// ---- AOT SSR HTTP server (no Bun needed at runtime) ----
fn __ht_ssr_render(path: &str) -> String {
    __HT_PATH.with(|p| *p.borrow_mut() = Some(__ht_norm_path(path)));
    let root = __HT_SSR_ROOT.with(|r| r.borrow().clone());
    match root {
        Some(f) => __as_str(&__ht_render_to_string(&f)),
        None => String::new(),
    }
}
fn __ht_ssr_ctype(path: &str) -> &'static str {
    let lower = path.to_lowercase();
    if lower.ends_with(".html") || lower.ends_with(".htm") { "text/html; charset=utf-8" }
    else if lower.ends_with(".css") { "text/css; charset=utf-8" }
    else if lower.ends_with(".js") || lower.ends_with(".mjs") { "text/javascript; charset=utf-8" }
    else if lower.ends_with(".json") { "application/json" }
    else if lower.ends_with(".svg") { "image/svg+xml" }
    else if lower.ends_with(".png") { "image/png" }
    else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") { "image/jpeg" }
    else if lower.ends_with(".gif") { "image/gif" }
    else if lower.ends_with(".webp") { "image/webp" }
    else if lower.ends_with(".ico") { "image/x-icon" }
    else if lower.ends_with(".txt") { "text/plain; charset=utf-8" }
    else if lower.ends_with(".woff2") { "font/woff2" }
    else { "application/octet-stream" }
}
fn __ht_ssr_html_esc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}
fn __ht_ssr_respond(target: &str, dir: &Option<std::path::PathBuf>, title: &str) -> ((u16, &'static str), &'static str, Vec<u8>, bool) {
    let path_only = match target.find('?') { Some(i) => &target[..i], None => target };
    let decoded = __ht_decode(path_only);
    if decoded == "/favicon.ico" { return ((204, "No Content"), "text/plain; charset=utf-8", Vec::new(), false); }
    if decoded == "/app.mjs" {
        if let Some(d) = dir {
            if let Ok(bytes) = std::fs::read(d.join("app.mjs")) {
                return ((200, "OK"), "text/javascript; charset=utf-8", bytes, true);
            }
        }
        return ((404, "Not Found"), "text/plain; charset=utf-8", b"app.mjs not found".to_vec(), false);
    }
    if decoded != "/" && decoded != "/index.html" {
        let rel_parts: Vec<String> = decoded.split('/').filter(|s| !s.is_empty()).map(|s| s.to_string()).collect();
        let bad = rel_parts.iter().any(|p| p == ".." || p == ".") || decoded.ends_with("server.mjs") || decoded.ends_with("index.html") || decoded.ends_with(".ht");
        if !bad {
            if let Some(d) = dir {
                let mut cand = d.clone();
                for p in &rel_parts { cand.push(p); }
                if cand.is_file() {
                    if let Ok(bytes) = std::fs::read(&cand) {
                        return ((200, "OK"), __ht_ssr_ctype(&decoded), bytes, false);
                    }
                }
            }
        }
    }
    let ssr = __ht_ssr_render(target);
    let head = format!("<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>{}</title>\n</head>\n<body>\n<div id=\"app\">", __ht_ssr_html_esc(title));
    let tail = "</div>\n<script type=\"module\" src=\"/app.mjs\"></script>\n</body>\n</html>\n";
    let html = format!("{}{}{}", head, ssr, tail);
    ((200, "OK"), "text/html; charset=utf-8", html.into_bytes(), true)
}
fn __ht_ssr_arg(args: &[String], name: &str) -> Option<String> {
    let mut i = 0;
    while i + 1 < args.len() {
        if args[i] == name { return Some(args[i + 1].clone()); }
        i += 1;
    }
    None
}
fn __ht_serve_ssr(default_port: i64, title: &str) {
    use std::io::{Read, Write};
    let args: Vec<String> = std::env::args().collect();
    let port: u16 = __ht_ssr_arg(&args, "--port").and_then(|s| s.parse::<u16>().ok())
        .or_else(|| std::env::var("PORT").ok().and_then(|s| s.parse::<u16>().ok()))
        .unwrap_or(default_port as u16);
    let host = __ht_ssr_arg(&args, "--host").unwrap_or_else(|| "127.0.0.1".to_string());
    let dir = std::env::current_exe().ok().and_then(|p| p.parent().map(|x| x.to_path_buf()));
    let listener = match std::net::TcpListener::bind((host.as_str(), port)) {
        Ok(l) => l,
        Err(e) => { eprintln!("hattele ssr server: cannot bind {}:{}: {}", host, port, e); std::process::exit(1); }
    };
    let actual = listener.local_addr().map(|a| a.port()).unwrap_or(port);
    println!("hattele ssr server listening on http://{}:{}", host, actual);
    let _ = std::io::stdout().flush();
    for incoming in listener.incoming() {
        let mut stream = match incoming { Ok(s) => s, Err(_) => continue };
        let mut buf: Vec<u8> = Vec::new();
        let mut tmp = [0u8; 4096];
        loop {
            match stream.read(&mut tmp) {
                Ok(0) => break,
                Ok(n) => {
                    buf.extend_from_slice(&tmp[..n]);
                    if buf.windows(4).any(|w| w == &b"\r\n\r\n"[..]) { break; }
                    if buf.len() > 131072 { break; }
                }
                Err(_) => break,
            }
        }
        if buf.is_empty() { continue; }
        let req = String::from_utf8_lossy(&buf);
        let first = req.lines().next().unwrap_or("");
        let mut it = first.split_whitespace();
        let method = it.next().unwrap_or("GET").to_string();
        let target = it.next().unwrap_or("/").to_string();
        let (status, ctype, body, no_store) = __ht_ssr_respond(&target, &dir, title);
        let mut head = format!("HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n", status.0, status.1, ctype, body.len());
        if no_store { head.push_str("Cache-Control: no-store\r\n"); }
        head.push_str("\r\n");
        let _ = stream.write_all(head.as_bytes());
        if method != "HEAD" { let _ = stream.write_all(&body); }
        let _ = stream.flush();
    }
}
fn __multipart_parse(body: &str, boundary: &str) -> V {
    let delim = format!("--{}", boundary);
    let text = body.to_string();
    let mut out: Vec<V> = Vec::new();
    let segments: Vec<&str> = text.split(&delim).collect();
    for seg0 in segments.iter().skip(1) {
        let mut seg: &str = seg0;
        if seg.starts_with("--") { break; }
        if let Some(r) = seg.strip_prefix("\r\n") { seg = r; } else if let Some(r) = seg.strip_prefix('\n') { seg = r; }
        let (header_block, data0) = match seg.find("\r\n\r\n") {
            Some(i) => (&seg[..i], &seg[i + 4..]),
            None => match seg.find("\n\n") { Some(i) => (&seg[..i], &seg[i + 2..]), None => ("", seg) },
        };
        let mut data = data0;
        if let Some(r) = data.strip_suffix("\r\n") { data = r; } else if let Some(r) = data.strip_suffix('\n') { data = r; }
        let (mut name, mut filename, mut content_type) = (String::new(), String::new(), String::new());
        for line in header_block.split('\n') {
            let line = line.trim_end_matches('\r');
            if let Some(colon) = line.find(':') {
                let hname = line[..colon].trim().to_lowercase();
                let hval = line[colon + 1..].trim();
                if hname == "content-disposition" {
                    if let Some(r) = __extract_quoted(hval, "name=\"") { name = r; }
                    if let Some(r) = __extract_quoted(hval, "filename=\"") { filename = r; }
                } else if hname == "content-type" { content_type = hval.to_string(); }
            }
        }
        let m = __map_new();
        __map_insert(&m, V::Str("name".to_string()), V::Str(name));
        __map_insert(&m, V::Str("filename".to_string()), V::Str(filename));
        __map_insert(&m, V::Str("content_type".to_string()), V::Str(content_type));
        __map_insert(&m, V::Str("data".to_string()), V::Str(data.to_string()));
        out.push(m);
    }
    __arrv(out)
}
fn __extract_quoted(hval: &str, marker: &str) -> Option<String> {
    let start = hval.find(marker)? + marker.len();
    let rest = &hval[start..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}
fn __ws_read_exact(conn: &mut WsConn, n: usize) -> Result<Vec<u8>, String> {
    while conn.buf.len() < n {
        let mut tmp = [0u8; 8192];
        let got = conn.stream.read(&mut tmp).map_err(|e| e.to_string())?;
        if got == 0 { return Err("connection closed".to_string()); }
        conn.buf.extend_from_slice(&tmp[..got]);
    }
    let out: Vec<u8> = conn.buf.drain(..n).collect();
    Ok(out)
}
fn __ws_read_frame(conn: &mut WsConn) -> Result<Option<(u8, Vec<u8>)>, String> {
    let head = match __ws_read_exact(conn, 2) { Ok(h) => h, Err(_) => return Ok(None) };
    let opcode = head[0] & 0x0f;
    let masked = head[1] & 0x80 != 0;
    let mut len = (head[1] & 0x7f) as usize;
    if len == 126 {
        let b = __ws_read_exact(conn, 2)?;
        len = ((b[0] as usize) << 8) | b[1] as usize;
    } else if len == 127 {
        let b = __ws_read_exact(conn, 8)?;
        let mut v: u64 = 0;
        for x in &b { v = (v << 8) | *x as u64; }
        len = v as usize;
    }
    let mask_key: Option<[u8; 4]> = if masked { let b = __ws_read_exact(conn, 4)?; Some([b[0], b[1], b[2], b[3]]) } else { None };
    let mut payload = __ws_read_exact(conn, len)?;
    if let Some(k) = mask_key {
        for i in 0..payload.len() { payload[i] ^= k[i % 4]; }
    }
    Ok(Some((opcode, payload)))
}
fn __ws_write_frame(conn: &mut WsConn, opcode: u8, payload: &[u8], mask: bool) -> Result<(), String> {
    let mut out: Vec<u8> = Vec::new();
    out.push(0x80 | opcode);
    let mask_bit: u8 = if mask { 0x80 } else { 0 };
    if payload.len() < 126 {
        out.push(mask_bit | payload.len() as u8);
    } else if payload.len() < 65536 {
        out.push(mask_bit | 126);
        out.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    } else {
        out.push(mask_bit | 127);
        out.extend_from_slice(&(payload.len() as u64).to_be_bytes());
    }
    if mask {
        let k = __random_bytes(4);
        out.extend_from_slice(&k);
        let masked: Vec<u8> = payload.iter().enumerate().map(|(i, b)| b ^ k[i % 4]).collect();
        out.extend_from_slice(&masked);
    } else {
        out.extend_from_slice(payload);
    }
    conn.stream.write_all(&out).and_then(|_| conn.stream.flush()).map_err(|e| e.to_string())
}
fn __ws_header_value(headers: &str, name: &str) -> String {
    for line in headers.split("\r\n") {
        if let Some(c) = line.find(':') {
            if line[..c].trim().eq_ignore_ascii_case(name) { return line[c + 1..].trim().to_string(); }
        }
    }
    String::new()
}
fn __serve_ws(port: i64, handler: V) -> V {
    if __denied("NET") { __trap("capability denied: network access blocked", 0); }
    let listener = match TcpListener::bind(("0.0.0.0", port as u16)) {
        Ok(l) => l,
        Err(e) => __trap(&format!("cannot bind port {}: {}", port, e), 0),
    };
    __out_write(&format!("hattele websocket listening on port {}\n", port));
    for conn in listener.incoming() {
        let mut stream = match conn { Ok(s) => s, Err(_) => continue };
        let mut conn = WsConn { stream: stream.try_clone().unwrap_or_else(|_| return_std_tcp()), buf: Vec::new() };
        let _ = &mut stream;
        // read upgrade headers
        let mut headers = String::new();
        loop {
            match __ws_read_exact(&mut conn, 1) {
                Ok(b) => {
                    headers.push(b[0] as char);
                    if headers.ends_with("\r\n\r\n") || headers.ends_with("\n\n") { break; }
                    if headers.len() > 65536 { break; }
                }
                Err(_) => break,
            }
        }
        if headers.is_empty() { continue; }
        let key = __ws_header_value(&headers, "sec-websocket-key");
        if key.is_empty() {
            let _ = conn.stream.write_all(b"HTTP/1.1 400 Bad Request\r\ncontent-length: 22\r\nconnection: close\r\n\r\nwebsocket upgrade required");
            continue;
        }
        let accept_src = format!("{}258EAFA5-E914-47DA-95CA-C5AB0DC85B11", key);
        let accept = __b64_encode(&__sha1(accept_src.as_bytes()));
        let resp = format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n", accept);
        if conn.stream.write_all(resp.as_bytes()).is_err() { continue; }
        let _ = conn.stream.flush();
        loop {
            let frame = match __ws_read_frame(&mut conn) { Ok(f) => f, Err(_) => None };
            let (opcode, payload) = match frame { Some(fr) => fr, None => break };
            match opcode {
                8 => { let _ = __ws_write_frame(&mut conn, 8, &payload, false); break; }
                9 => { if __ws_write_frame(&mut conn, 10, &payload, false).is_err() { break; } }
                1 | 2 => {
                    let msg = String::from_utf8_lossy(&payload).to_string();
                    let r = __call_value(&handler, vec![V::Str(msg)]);
                    let send_text: Option<String> = match &r {
                        V::Null => None,
                        V::Str(s) => Some(s.clone()),
                        V::Obj(o) => {
                            let (nm, is_variant) = { let o = o.borrow(); (o.name.clone(), o.variant) };
                            if nm == "Response" && !is_variant {
                                match __get_field(&r, "body", 0) { V::Str(s) => Some(s), other => Some(__disp(&other)) }
                            } else if is_variant { Some(__json_stringify(&r)) } else { Some(__disp(&r)) }
                        }
                        _ => Some(__disp(&r)),
                    };
                    if let Some(text) = send_text {
                        if __ws_write_frame(&mut conn, 1, text.as_bytes(), false).is_err() { break; }
                    }
                }
                _ => {}
            }
        }
    }
    V::Null
}
fn return_std_tcp() -> TcpStream {
    // fallback only when try_clone fails (not expected); connect to self is avoided by trap
    __trap("serve_ws: cannot clone connection", 0)
}
fn __ws_connect_v(url: &str) -> V {
    if __denied("NET") { return __future(__result_err("capability denied: network access blocked")); }
    let rest = match url.strip_prefix("ws://") { Some(r) => r, None => return __future(__result_err("ws_connect requires a ws:// URL (wss:// needs TLS, not supported in AOT)")) };
    let (hostport, path) = match rest.find('/') { Some(i) => (&rest[..i], &rest[i..]), None => (rest, "/") };
    let (host, port): (&str, u16) = match hostport.rfind(':') {
        Some(i) => (&hostport[..i], hostport[i + 1..].parse().unwrap_or(80)),
        None => (hostport, 80),
    };
    let mut stream = match TcpStream::connect((host, port)) { Ok(s) => s, Err(e) => return __future(__result_err(&e.to_string())) };
    let key = __b64_encode(&__random_bytes(16));
    let req = format!("GET {} HTTP/1.1\r\nHost: {}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {}\r\nSec-WebSocket-Version: 13\r\n\r\n", path, hostport, key);
    if stream.write_all(req.as_bytes()).is_err() { return __future(__result_err("websocket handshake write failed")); }
    let _ = stream.flush();
    let mut conn = WsConn { stream, buf: Vec::new() };
    let mut headers = String::new();
    loop {
        match __ws_read_exact(&mut conn, 1) {
            Ok(b) => {
                headers.push(b[0] as char);
                if headers.ends_with("\r\n\r\n") { break; }
                if headers.len() > 65536 { break; }
            }
            Err(e) => return __future(__result_err(&e)),
        }
    }
    if !headers.starts_with("HTTP/1.1 101") { return __future(__result_err("websocket upgrade rejected")); }
    let id = __next_id();
    __ws_conns().lock().unwrap_or_else(|e| e.into_inner()).insert(id, conn);
    __future(__result_ok(__handle_obj("Ws", id)))
}
fn __ws_close_id(id: usize) {
    let mut conn = __ws_conns().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    if let Some(c) = conn.as_mut() {
        let _ = __ws_write_frame(c, 8, &[], true);
    }
}
fn __ws_send_v(v: &V, msg: &str) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    let id = __handle_id(v);
    let mut conn = __ws_conns().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    let res = match conn.as_mut() { Some(c) => __ws_write_frame(c, 1, msg.as_bytes(), true), None => return __result_err("ws_send on a closed Ws") };
    if let Some(c) = conn.take() { __ws_conns().lock().unwrap_or_else(|e| e.into_inner()).insert(id, c); }
    match res { Ok(()) => __result_ok(V::Null), Err(e) => __result_err(&e) }
}
fn __ws_recv_async_v(v: &V) -> V {
    if __denied("NET") { return __future(__result_err("capability denied: network access blocked")); }
    let id = __handle_id(v);
    let mut conn = __ws_conns().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    let result: V = match conn.as_mut() {
        None => __future(__result_err("ws_recv_async on a closed Ws")),
        Some(c) => {
            let mut out: Option<V> = None;
            while out.is_none() {
                out = match __ws_read_frame(c) {
                    Ok(Some((1, payload))) => Some(__future(__result_ok(V::Str(String::from_utf8_lossy(&payload).to_string())))),
                    Ok(Some((2, payload))) => Some(__future(__result_ok(V::Str(String::from_utf8_lossy(&payload).to_string())))),
                    Ok(Some((9, payload))) => { let _ = __ws_write_frame(c, 10, &payload, true); None }
                    Ok(Some((8, _))) => Some(__future(__result_err("connection closed"))),
                    Ok(None) => Some(__future(__result_err("connection closed"))),
                    Err(e) => Some(__future(__result_err(&e))),
                    Ok(Some(_)) => None,
                };
            }
            out.unwrap()
        }
    };
    if let Some(c) = conn.take() { __ws_conns().lock().unwrap_or_else(|e| e.into_inner()).insert(id, c); }
    result
}
// ---- completeness-round helpers (mirrored in VM + JS backends) ----
fn __days_from_civil(y0: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y0 - 1 } else { y0 };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2).div_euclid(5) + d - 1;
    let doe = yoe * 365 + yoe.div_euclid(4) - yoe.div_euclid(100) + doy;
    era * 146097 + doe - 719468
}
fn __civil_from_days(z0: i64) -> (i64, i64, i64) {
    let z = z0 + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe.div_euclid(1460) + doe.div_euclid(36524) - doe.div_euclid(146096)).div_euclid(365);
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe.div_euclid(4) - yoe.div_euclid(100));
    let mp = (5 * doy + 2).div_euclid(153);
    let d = doy - (153 * mp + 2).div_euclid(5) + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}
fn __parse_date_ms(s: &str) -> Result<i64, String> {
    let t = s.trim();
    let err = |w: &str| Err(format!("{}: {}", w, s));
    let (datepart, timepart): (&str, Option<&str>) = match t.find(|c: char| c == 'T' || c == ' ') {
        Some(i) => (&t[..i], Some(t[i + 1..].trim())),
        None => (t, None),
    };
    let dp: Vec<&str> = datepart.split('-').collect();
    if dp.len() != 3 { return err("invalid ISO date"); }
    let y: i64 = dp[0].parse().map_err(|_| format!("invalid ISO date: {}", s))?;
    let mo: i64 = dp[1].parse().map_err(|_| format!("invalid ISO date: {}", s))?;
    let d: i64 = dp[2].parse().map_err(|_| format!("invalid ISO date: {}", s))?;
    if !(1..=12).contains(&mo) { return err("invalid calendar date"); }
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let dim = [31, if leap { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][(mo - 1) as usize];
    if d < 1 || d > dim { return err("invalid calendar date"); }
    let (mut hh, mut mi, mut ss, mut frac) = (0i64, 0i64, 0i64, 0i64);
    let mut offset_min: i64 = 0;
    if let Some(tp0) = timepart {
        let mut tp = tp0;
        if let Some(stripped) = tp.strip_suffix('Z') { tp = stripped; }
        else if let Some(pos) = tp.rfind(|c: char| c == '+' || c == '-') {
            if pos > 0 {
                let sign: i64 = if tp.as_bytes()[pos] == b'-' { -1 } else { 1 };
                let digits: String = tp[pos + 1..].chars().filter(|c| *c != ':').collect();
                if digits.len() == 4 {
                    let oh: i64 = digits[..2].parse().map_err(|_| format!("invalid ISO date: {}", s))?;
                    let om: i64 = digits[2..].parse().map_err(|_| format!("invalid ISO date: {}", s))?;
                    offset_min = sign * (oh * 60 + om);
                    tp = &tp[..pos];
                }
            }
        }
        let core = tp.trim();
        let (hms, fracpart) = match core.find('.') { Some(i) => (&core[..i], Some(&core[i + 1..])), None => (core, None) };
        if let Some(fp) = fracpart {
            let mut digits = String::new();
            for c in fp.chars() { if c.is_ascii_digit() && digits.len() < 3 { digits.push(c); } }
            while digits.len() < 3 { digits.push('0'); }
            frac = digits.parse().unwrap_or(0);
        }
        let hp: Vec<&str> = hms.split(':').collect();
        if hp.len() != 2 && hp.len() != 3 { return err("invalid ISO date"); }
        hh = hp[0].parse().map_err(|_| format!("invalid ISO date: {}", s))?;
        mi = hp[1].parse().map_err(|_| format!("invalid ISO date: {}", s))?;
        if hp.len() == 3 { ss = hp[2].parse().map_err(|_| format!("invalid ISO date: {}", s))?; }
        if hh > 23 || mi > 59 || ss > 59 { return err("invalid time of day"); }
    }
    Ok(__days_from_civil(y, mo, d) * 86400000 + ((hh * 60 + mi) * 60 + ss) * 1000 + frac - offset_min * 60000)
}
fn __date_parse_ms_v(s: &str) -> V { match __parse_date_ms(s) { Ok(n) => __result_ok(V::Int(n)), Err(e) => __result_err(&e) } }
fn __format_date_ms(ms: i64) -> String {
    let days = ms.div_euclid(86400000);
    let mut rem = ms.rem_euclid(86400000);
    let (y, mo, d) = __civil_from_days(days);
    let hh = rem.div_euclid(3600000); rem -= hh * 3600000;
    let mi = rem.div_euclid(60000); rem -= mi * 60000;
    let ss = rem.div_euclid(1000); rem -= ss * 1000;
    let base = format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}", y, mo, d, hh, mi, ss);
    if rem != 0 { format!("{}.{:03}Z", base, rem) } else { format!("{}Z", base) }
}
fn __money_parse_cents(s: &str) -> Result<i64, String> {
    let t: String = s.trim().chars().filter(|c| *c != ',').collect();
    let (neg, rest) = if let Some(r) = t.strip_prefix('-') { (true, r) } else { (false, t.as_str()) };
    let (intpart, fracpart) = match rest.find('.') {
        Some(i) => (&rest[..i], Some(&rest[i + 1..])),
        None => (rest, None),
    };
    if intpart.is_empty() || !intpart.bytes().all(|b| b.is_ascii_digit()) { return Err(format!("invalid money amount: {}", s)); }
    let dollars: i64 = intpart.parse().map_err(|_| format!("invalid money amount: {}", s))?;
    let mut cents: i64 = dollars * 100;
    if let Some(fp) = fracpart {
        if fp.is_empty() || fp.len() > 2 || !fp.bytes().all(|b| b.is_ascii_digit()) { return Err(format!("invalid money amount: {}", s)); }
        let mut f = fp.to_string();
        while f.len() < 2 { f.push('0'); }
        cents += f.parse::<i64>().unwrap_or(0);
    }
    Ok(if neg { -cents } else { cents })
}
fn __money_parse_v(s: &str) -> V { match __money_parse_cents(s) { Ok(n) => __result_ok(V::Int(n)), Err(e) => __result_err(&e) } }
fn __money_format_cents(cents: i64) -> String {
    let neg = cents < 0;
    let a = cents.unsigned_abs();
    let dollars = (a / 100).to_string();
    let bytes = dollars.as_bytes();
    let mut grouped = String::new();
    for (i, b) in bytes.iter().enumerate() {
        if i > 0 && (bytes.len() - i) % 3 == 0 { grouped.push(','); }
        grouped.push(*b as char);
    }
    format!("{}{}.{:02}", if neg { "-" } else { "" }, grouped, a % 100)
}
fn __url_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.as_bytes() {
        let unreserved = b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_' || *b == b'.' || *b == b'~';
        if unreserved { out.push(*b as char); } else { out.push_str(&format!("%{:02X}", b)); }
    }
    out
}
fn __url_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
            if let Ok(v) = u8::from_str_radix(hex, 16) { out.push(v); i += 3; continue; }
            out.push(b); i += 1;
        } else if b == b'+' { out.push(b' '); i += 1; }
        else { out.push(b); i += 1; }
    }
    String::from_utf8_lossy(&out).to_string()
}
fn __map_set_str(m: &V, k: &str, val: &str) {
    if let V::Map(entries) = m {
        let mut entries = entries.borrow_mut();
        for e in entries.iter_mut() { if __as_str(&e.0) == k { e.1 = V::Str(val.to_string()); return; } }
        entries.push((V::Str(k.to_string()), V::Str(val.to_string())));
    }
}
fn __query_parse(q: &str) -> V {
    let m = __map_new();
    for pair in q.split('&') {
        if pair.is_empty() { continue; }
        match pair.find('=') {
            Some(eq) => { let k = __url_decode(&pair[..eq]); let v = __url_decode(&pair[eq + 1..]); __map_set_str(&m, &k, &v); }
            None => { let k = __url_decode(pair); __map_set_str(&m, &k, ""); }
        }
    }
    m
}
fn __query_build(m: &V) -> String {
    let mut entries: Vec<(String, String)> = Vec::new();
    if let V::Map(e) = m { for (k, v) in e.borrow().iter() { entries.push((__as_str(k), __as_str(v))); } }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    entries.iter().map(|(k, v)| format!("{}={}", __url_encode(k), __url_encode(v))).collect::<Vec<String>>().join("&")
}
fn __query_get(q: &str, k: &str) -> V {
    let m = __query_parse(q);
    V::Str(__map_get(&m, &V::Str(k.to_string())).map(|v| __as_str(&v)).unwrap_or_default())
}
fn __csv_parse(text: &str) -> Result<Vec<Vec<String>>, String> {
    let chars: Vec<char> = text.chars().collect();
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut in_q = false;
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if in_q {
            if ch == '"' {
                if i + 1 < chars.len() && chars[i + 1] == '"' { field.push('"'); i += 1; } else { in_q = false; }
            } else { field.push(ch); }
        } else if ch == '"' && field.is_empty() { in_q = true; }
        else if ch == ',' { row.push(std::mem::take(&mut field)); }
        else if ch == '\n' { row.push(std::mem::take(&mut field)); rows.push(std::mem::take(&mut row)); }
        else if ch == '\r' {
            if i + 1 >= chars.len() || chars[i + 1] != '\n' { row.push(std::mem::take(&mut field)); rows.push(std::mem::take(&mut row)); }
        } else { field.push(ch); }
        i += 1;
    }
    if in_q { return Err("unterminated quoted CSV field".to_string()); }
    if !field.is_empty() || !row.is_empty() { row.push(field); rows.push(row); }
    Ok(rows)
}
fn __csv_parse_v(text: &str) -> V {
    match __csv_parse(text) {
        Ok(rows) => __result_ok(__arrv(rows.into_iter().map(|r| __arrv(r.into_iter().map(|f| V::Str(f)).collect())).collect())),
        Err(e) => __result_err(&e),
    }
}
fn __csv_build(rows: &V) -> String {
    let esc = |f: &str| -> String {
        if f.contains(',') || f.contains('"') || f.contains('\n') || f.contains('\r') { format!("\"{}\"", f.replace('"', "\"\"")) } else { f.to_string() }
    };
    match rows {
        V::Arr(items) => {
            let items = items.borrow();
            items.iter().map(|r| match r {
                V::Arr(cols) => cols.borrow().iter().map(|c| esc(&__as_str(c))).collect::<Vec<String>>().join(","),
                _ => esc(&__as_str(r)),
            }).collect::<Vec<String>>().join("\n")
        }
        _ => String::new(),
    }
}
fn __valid_b64url(s: &str) -> bool {
    let t = s.trim_end_matches('=');
    (s.len() - t.len()) <= 2 && t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
fn __b64url_decode_bytes(s: &str) -> Option<Vec<u8>> {
    if !__valid_b64url(s) { return None; }
    let t = s.trim_end_matches('=');
    if t.len() % 4 == 1 { return None; }
    let mut std_s: String = t.chars().map(|c| match c { '-' => '+', '_' => '/', _ => c }).collect();
    while std_s.len() % 4 != 0 { std_s.push('='); }
    __b64_decode(&std_s)
}
fn __b64url_encode(s: &str) -> String {
    __b64_encode(s.as_bytes()).replace('+', "-").replace('/', "_").trim_end_matches('=').to_string()
}
fn __b64url_decode_v(s: &str) -> V {
    match __b64url_decode_bytes(s) {
        Some(b) => __result_ok(V::Str(String::from_utf8_lossy(&b).to_string())),
        None => __result_err("invalid base64url"),
    }
}
fn __jwt_sign(secret: &str, payload: &str) -> V {
    let header = __b64url_encode("{\"alg\":\"HS256\",\"typ\":\"JWT\"}");
    let body = __b64url_encode(payload);
    let data = format!("{}.{}", header, body);
    let sig = __b64_encode(&__hmac_sha256(secret.as_bytes(), data.as_bytes())).replace('+', "-").replace('/', "_").trim_end_matches('=').to_string();
    V::Str(format!("{}.{}", data, sig))
}
fn __jwt_verify(secret: &str, token: &str) -> V {
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() != 3 { return V::Bool(false); }
    let header_bytes = match __b64url_decode_bytes(parts[0]) { Some(b) => b, None => return V::Bool(false) };
    let header = String::from_utf8_lossy(&header_bytes).to_string();
    if !(header.contains("\"alg\"") && header.contains("HS256")) { return V::Bool(false); }
    let data = format!("{}.{}", parts[0], parts[1]);
    let expected = __hmac_sha256(secret.as_bytes(), data.as_bytes());
    let actual = match __b64url_decode_bytes(parts[2]) { Some(b) => b, None => return V::Bool(false) };
    if actual.len() != expected.len() { return V::Bool(false); }
    let mut diff: u8 = 0;
    for i in 0..expected.len() { diff |= expected[i] ^ actual[i]; }
    V::Bool(diff == 0)
}
fn __jwt_claims(token: &str) -> V {
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() != 3 { return __result_err("malformed JWT"); }
    match __b64url_decode_bytes(parts[1]) {
        Some(b) => __result_ok(V::Str(String::from_utf8_lossy(&b).to_string())),
        None => __result_err("invalid base64url in JWT payload"),
    }
}
fn __parse_cookies(h: &str) -> V {
    let m = __map_new();
    for part in h.split(';') {
        let seg = part.trim();
        match seg.find('=') {
            Some(eq) if eq > 0 => { let k = seg[..eq].trim(); let v = seg[eq + 1..].trim(); __map_set_str(&m, k, v); }
            _ => {}
        }
    }
    m
}
fn __read_bytes(path: &str) -> V {
    match std::fs::read(path) {
        Ok(bytes) => __result_ok(__arrv(bytes.into_iter().map(|b| V::Int(b as i64)).collect())),
        Err(e) => __result_err(&e.to_string()),
    }
}
fn __write_bytes(path: &str, bytes_v: &V) -> V {
    let mut bytes: Vec<u8> = Vec::new();
    if let V::Arr(a) = bytes_v { for x in a.borrow().iter() { bytes.push((__as_i64(x, 0) & 0xff) as u8); } }
    match std::fs::write(path, &bytes) { Ok(()) => __result_ok(V::Null), Err(e) => __result_err(&e.to_string()) }
}
fn __append_file(path: &str, content: &str) -> V {
    use std::io::Write as _;
    let res = std::fs::OpenOptions::new().append(true).create(true).open(path).and_then(|mut f| f.write_all(content.as_bytes()));
    match res { Ok(()) => __result_ok(V::Null), Err(e) => __result_err(&e.to_string()) }
}
fn __log_order(level: &str) -> i64 { match level { "debug" => 0, "warn" => 2, "error" => 3, _ => 1 } }
fn __log_write(level: &str, msg: &str) -> V {
    let threshold = match std::env::var("HATTELE_LOG_LEVEL") { Ok(v) => __log_order(&v.to_lowercase()), Err(_) => 1 };
    if __log_order(level) >= threshold {
        let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
        eprint!("{{\"ts\":\"{}\",\"level\":\"{}\",\"msg\":{}}}\n", __format_date_ms(ms), level, __json_stringify(&V::Str(msg.to_string())));
    }
    V::Null
}
fn __str_list(v: &V) -> Vec<String> {
    match v { V::Arr(a) => a.borrow().iter().map(|x| __as_str(x)).collect(), _ => Vec::new() }
}
fn __flag_has(list: &V, name: &str) -> V {
    V::Bool(__str_list(list).iter().any(|t| t == name || t.starts_with(&format!("{}=", name))))
}
fn __flag_value(list: &V, name: &str, fallback: &str) -> V {
    let items = __str_list(list);
    if let Some(pos) = items.iter().position(|t| t == name) {
        return V::Str(items.get(pos + 1).cloned().unwrap_or_else(|| fallback.to_string()));
    }
    for t in &items {
        if let Some(rest) = t.strip_prefix(&format!("{}=", name)) { return V::Str(rest.to_string()); }
    }
    V::Str(fallback.to_string())
}
fn __positionals(list: &V) -> V {
    let items = __str_list(list);
    let mut out: Vec<V> = Vec::new();
    let mut after_dd = false;
    let mut i = 0usize;
    while i < items.len() {
        let t = &items[i];
        if after_dd { out.push(V::Str(t.clone())); }
        else if t == "--" { after_dd = true; }
        else if t.starts_with('-') && t != "-" {
            if !t.contains('=') && i + 1 < items.len() && !items[i + 1].starts_with('-') { i += 1; }
        } else { out.push(V::Str(t.clone())); }
        i += 1;
    }
    __arrv(out)
}
fn __uuid_v4() -> V {
    let mut b = __random_bytes(16);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = __hex(&b);
    V::Str(format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32]))
}
fn __set_new() -> V { __objv("HashSet", vec![]) }
fn __set_method(recv: &V, name: &str, args: Vec<V>, line: i64) -> V {
    let arg = |i: usize| args.get(i).cloned().unwrap_or(V::Null);
    let other_items = |v: &V| -> Vec<V> {
        match v { V::Obj(o) if o.borrow().name == "HashSet" => o.borrow().items.clone(), _ => Vec::new() }
    };
    match name {
        "insert" => {
            let x = arg(0);
            match recv { V::Obj(o) => { let mut b = o.borrow_mut(); if b.items.iter().any(|e| __eq(e, &x)) { V::Bool(false) } else { b.items.push(x); V::Bool(true) } }, _ => __trap("insert on a non-HashSet value", line) }
        }
        "contains" => match recv { V::Obj(o) => V::Bool(o.borrow().items.iter().any(|e| __eq(e, &arg(0)))), _ => V::Bool(false) },
        "remove" => {
            let x = arg(0);
            match recv { V::Obj(o) => { let mut b = o.borrow_mut(); match b.items.iter().position(|e| __eq(e, &x)) { Some(p) => { b.items.remove(p); V::Bool(true) }, None => V::Bool(false) } }, _ => V::Bool(false) }
        }
        "len" | "count" => match recv { V::Obj(o) => V::Int(o.borrow().items.len() as i64), _ => V::Int(0) },
        "is_empty" => match recv { V::Obj(o) => V::Bool(o.borrow().items.is_empty()), _ => V::Bool(true) },
        "clear" => { if let V::Obj(o) = recv { o.borrow_mut().items.clear(); } V::Null }
        "clone" => {
            let items = other_items(recv);
            let v = __set_new();
            if let V::Obj(o) = &v { o.borrow_mut().items = items; }
            v
        }
        "iter" | "to_vec" => match recv { V::Obj(o) => __arrv(o.borrow().items.clone()), _ => __arrv(vec![]) },
        "union" => {
            let v = __set_method(recv, "clone", vec![], line);
            for x in other_items(&arg(0)) { __set_method(&v, "insert", vec![x], line); }
            v
        }
        "intersection" => {
            let others = other_items(&arg(0));
            let v = __set_new();
            if let V::Obj(o) = recv {
                for x in o.borrow().items.clone() {
                    if others.iter().any(|e| __eq(e, &x)) { __set_method(&v, "insert", vec![x], line); }
                }
            }
            v
        }
        "difference" => {
            let others = other_items(&arg(0));
            let v = __set_new();
            if let V::Obj(o) = recv {
                for x in o.borrow().items.clone() {
                    if !others.iter().any(|e| __eq(e, &x)) { __set_method(&v, "insert", vec![x], line); }
                }
            }
            v
        }
        _ => __trap(&format!("no method named {} found for HashSet", name), line),
    }
}
fn __type_name(v: &V) -> String {
    match v {
        V::Obj(o) => o.borrow().name.clone(),
        V::Arr(_) => "Vec".to_string(),
        V::Map(_) => "Map".to_string(),
        V::Str(_) => "str".to_string(),
        V::Int(_) => "i64".to_string(),
        V::Float(_) => "f64".to_string(),
        V::Bool(_) => "bool".to_string(),
        V::Closure(_) => "closure".to_string(),
        _ => "unknown".to_string(),
    }
}
fn __is_var(v: &V, name: &str) -> bool {
    matches!(v, V::Obj(o) if o.borrow().variant && o.borrow().name == name)
}
fn __disp(v: &V) -> String {
    match v {
        V::Null => "()".to_string(),
        V::Int(i) => i.to_string(),
        V::Float(f) => format!("{}", f),
        V::Bool(b) => if *b { "true".to_string() } else { "false".to_string() },
        V::Str(s) => s.clone(),
        V::Arr(a) => {
            let items = a.borrow();
            let parts: Vec<String> = items.iter().map(__disp_debug).collect();
            format!("[{}]", parts.join(", "))
        }
        V::Map(m) => {
            let entries = m.borrow();
            let parts: Vec<String> = entries.iter().map(|(k, val)| format!("{}: {}", __disp_debug(k), __disp_debug(val))).collect();
            format!("{{{}}}", parts.join(", "))
        }
        V::Obj(o) => {
            let o = o.borrow();
            if !o.fields.is_empty() {
                let parts: Vec<String> = o.fields.iter().map(|(k, val)| format!("{}: {}", k, __disp_debug(val))).collect();
                format!("{} {{ {} }}", o.name, parts.join(", "))
            } else if !o.items.is_empty() {
                let parts: Vec<String> = o.items.iter().map(__disp_debug).collect();
                format!("{}({})", o.name, parts.join(", "))
            } else if o.variant {
                o.name.clone()
            } else {
                format!("{} {{}}", o.name)
            }
        }
        V::Closure(_) => "<closure>".to_string(),
        V::Cell(c) => __disp_debug(&c.borrow()),
    }
}
fn __disp_debug(v: &V) -> String {
    match v {
        V::Str(s) => format!("{:?}", s),
        _ => __disp(v),
    }
}
fn __disp_into(out: &mut String, v: &V) {
    use std::fmt::Write as _;
    match v {
        V::Str(s) => out.push_str(s),
        V::Int(i) => { let _ = write!(out, "{}", i); }
        V::Float(f) => { let _ = write!(out, "{}", f); }
        V::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        _ => out.push_str(&__disp(v)),
    }
}
fn __fmt(fmt: &str, args: &[V]) -> String {
    let mut out = String::with_capacity(fmt.len() + 16 * args.len());
    let mut ai = 0usize;
    let mut rest = fmt;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        rest = &rest[open + 1..];
        if let Some(r) = rest.strip_prefix('{') { out.push('{'); rest = r; continue; }
        let close = match rest.find('}') { Some(c) => c, None => { out.push('{'); continue; } };
        let spec = &rest[..close];
        rest = &rest[close + 1..];
        let val = args.get(ai).unwrap_or(&V::Null);
        ai += 1;
        if spec.is_empty() { __disp_into(&mut out, val); } else { out.push_str(&__fmt_spec(spec, val)); }
    }
    out.push_str(rest);
    out
}
fn __fmt_spec(spec: &str, val: &V) -> String {
    let mut text = if spec.contains('?') { __disp_debug(val) } else { __disp(val) };
    let mut inner: &str = match spec.find(':') { Some(p) => &spec[p + 1..], None => "" };
    let mut prec: Option<usize> = None;
    let mut align = ' ';
    let mut width: usize = 0;
    if let Some(rest) = inner.strip_prefix('.') {
        let num_end = rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len());
        if num_end > 0 { prec = rest[..num_end].parse::<usize>().ok(); inner = &rest[num_end..]; }
    }
    if let Some(c0) = inner.chars().next() {
        if c0 == '<' || c0 == '>' || c0 == '^' { align = c0; inner = &inner[1..]; }
    }
    if !inner.is_empty() && inner.chars().all(|c| c.is_ascii_digit()) { width = inner.parse::<usize>().unwrap_or(0); }
    if let Some(p) = prec {
        if let V::Float(f) = val { text = format!("{:.*}", p, f); }
        else if let V::Int(n) = val { text = format!("{:.*}", p, *n as f64); }
        else if matches!(val, V::Str(_)) { text = text.chars().take(p).collect(); }
    }
    let tlen = text.chars().count();
    if width > tlen {
        let pad = width - tlen;
        if align == '<' { text.push_str(&" ".repeat(pad)); }
        else if align == '^' {
            let l = pad / 2;
            text = format!("{}{}{}", " ".repeat(l), text, " ".repeat(pad - l));
        } else { text = format!("{}{}", " ".repeat(pad), text); }
    }
    text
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
fn __print(fmt: &str, args: &[V]) -> V { __out_write(&format!("{}\n", __fmt(fmt, args))); V::Null }
fn __print_raw(fmt: &str, args: &[V]) -> V { __out_write(&__fmt(fmt, args)); V::Null }
fn __eprint(fmt: &str, args: &[V]) -> V { __err_write(&format!("{}\n", __fmt(fmt, args))); V::Null }
fn __eprint_raw(fmt: &str, args: &[V]) -> V { __err_write(&__fmt(fmt, args)); V::Null }
fn __format_str(fmt: &str, args: &[V]) -> V { V::Str(__fmt(fmt, args)) }
#[inline]
#[inline]
fn __truthy(v: &V) -> bool {
    match v {
        V::Bool(b) => *b,
        V::Null => false,
        V::Int(i) => *i != 0,
        V::Float(f) => *f != 0.0,
        V::Str(s) => !s.is_empty(),
        _ => true,
    }
}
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
        (V::Map(x), V::Map(y)) => {
            let x = x.borrow(); let y = y.borrow();
            if x.len() != y.len() { return false; }
            x.iter().all(|(k, v)| match y.iter().find(|(k2, _)| __eq(k, k2)) { Some((_, v2)) => __eq(v, v2), None => false })
        }
        (V::Obj(x), V::Obj(y)) => {
            let x = x.borrow(); let y = y.borrow();
            if x.name == "HashSet" && y.name == "HashSet" {
                return x.items.len() == y.items.len()
                    && x.items.iter().all(|p| y.items.iter().any(|q| __eq(p, q)));
            }
            x.name == y.name && x.variant == y.variant && x.items.len() == y.items.len()
                && x.items.iter().zip(y.items.iter()).all(|(p, q)| __eq(p, q))
                && x.fields.len() == y.fields.len()
                && x.fields.iter().all(|(k, v)| match y.fields.iter().find(|(k2, _)| k2 == k) { Some((_, v2)) => __eq(v, v2), None => false })
        }
        (V::Cell(x), other) => __eq(&x.borrow(), other),
        (other, V::Cell(y)) => __eq(other, &y.borrow()),
        _ => false,
    }
}
#[inline]
fn __is_num(v: &V) -> bool { matches!(v, V::Int(_) | V::Float(_)) }
#[inline]
#[inline]
fn __as_f64(v: &V) -> f64 { match v { V::Int(i) => *i as f64, V::Float(f) => *f, _ => 0.0 } }
#[inline]
fn __as_i64(v: &V, line: i64) -> i64 {
    match v {
        V::Int(i) => *i,
        V::Float(f) => *f as i64,
        V::Bool(b) => if *b { 1 } else { 0 },
        V::Str(s) => {
            let t = s.trim();
            if t.chars().count() == 1 { return t.chars().next().unwrap() as i64; }
            match t.parse::<i64>() { Ok(n) => n, Err(_) => match t.parse::<f64>() { Ok(f) => f as i64, Err(_) => __trap("cannot cast string to integer", line) } }
        }
        _ => __trap("cannot cast value to integer", line),
    }
}
#[inline]
fn __arith(op: &str, a: &V, b: &V, line: i64) -> V {
    if op == "+" {
        if matches!(a, V::Str(_)) || matches!(b, V::Str(_)) {
            return V::Str(format!("{}{}", __disp(a), __disp(b)));
        }
    }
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
    V::Int(match op {
        "&" => x & y,
        "|" => x | y,
        "^" => x ^ y,
        "<<" => { if y < 0 || y >= 64 { __trap("shift amount out of range [0, 64)", line); } x.wrapping_shl(y as u32) }
        ">>" => { if y < 0 || y >= 64 { __trap("shift amount out of range [0, 64)", line); } x.wrapping_shr(y as u32) }
        _ => 0,
    })
}
#[inline]
#[inline]
fn __len(v: &V, line: i64) -> i64 {
    match v {
        V::Arr(a) => a.borrow().len() as i64,
        V::Map(m) => m.borrow().len() as i64,
        V::Obj(o) if o.borrow().name == "HashSet" => o.borrow().items.len() as i64,
        V::Str(s) => s.chars().count() as i64,
        _ => __trap("len() of a value with no length", line),
    }
}
fn __idx(v: &V, idx: &V, line: i64) -> V {
    match v {
        V::Map(m) => {
            let entries = m.borrow();
            match entries.find(idx) {
                Some(i) => entries.items[i].1.clone(),
                None => __trap(&format!("no entry found for key {}", __disp(idx)), line),
            }
        }
        V::Arr(a) => {
            let i = __as_i64(idx, line);
            let items = a.borrow();
            if i < 0 || i as usize >= items.len() { __trap(&format!("index out of bounds: the len is {} but the index is {}", items.len(), i), line); }
            items[i as usize].clone()
        }
        V::Str(s) => {
            let i = __as_i64(idx, line);
            let chars: Vec<char> = s.chars().collect();
            if i < 0 || i as usize >= chars.len() { __trap("index out of bounds", line); }
            V::Str(chars[i as usize].to_string())
        }
        V::Obj(o) => {
            let i = __as_i64(idx, line);
            let o = o.borrow();
            if i < 0 || i as usize >= o.items.len() { __trap("variant index out of bounds", line); }
            o.items[i as usize].clone()
        }
        _ => __trap("cannot index this value", line),
    }
}
fn __set_idx(v: &V, idx: &V, val: V, line: i64) -> V {
    match v {
        V::Map(m) => {
            m.borrow_mut().put(idx.clone(), val);
            V::Null
        }
        V::Arr(a) => {
            let i = __as_i64(idx, line);
            let mut items = a.borrow_mut();
            if i < 0 || i as usize >= items.len() { __trap("index out of bounds", line); }
            items[i as usize] = val;
            V::Null
        }
        V::Obj(o) => {
            let i = __as_i64(idx, line);
            let mut o = o.borrow_mut();
            if i < 0 || i as usize >= o.items.len() { __trap("variant index out of bounds", line); }
            o.items[i as usize] = val;
            V::Null
        }
        _ => __trap("indexed assignment on a non-collection value", line),
    }
}
fn __elem(v: &V, i: i64, line: i64) -> V {
    match v {
        V::Arr(a) => {
            let items = a.borrow();
            if i < 0 || i as usize >= items.len() { __trap("tuple index out of bounds", line); }
            items[i as usize].clone()
        }
        V::Obj(o) => {
            let o = o.borrow();
            if !o.items.is_empty() {
                if i < 0 || i as usize >= o.items.len() { __trap("tuple index out of bounds", line); }
                return o.items[i as usize].clone();
            }
            let key = i.to_string();
            match o.fields.iter().find(|(k, _)| *k == key) {
                Some((_, val)) => val.clone(),
                None => __trap("tuple index out of bounds", line),
            }
        }
        _ => __trap("tuple index on a non-tuple value", line),
    }
}
fn __set_elem(v: &V, i: i64, val: V, line: i64) -> V {
    match v {
        V::Arr(a) => {
            let mut items = a.borrow_mut();
            if i < 0 || i as usize >= items.len() { __trap("tuple index out of bounds", line); }
            items[i as usize] = val;
            V::Null
        }
        V::Obj(o) => {
            let mut o = o.borrow_mut();
            if !o.items.is_empty() {
                if i < 0 || i as usize >= o.items.len() { __trap("tuple index out of bounds", line); }
                o.items[i as usize] = val;
                return V::Null;
            }
            let key = i.to_string();
            match o.fields.iter_mut().find(|(k, _)| *k == key) {
                Some(slot) => slot.1 = val,
                None => o.fields.push((key, val)),
            }
            V::Null
        }
        _ => __trap("tuple assignment on a non-tuple value", line),
    }
}
fn __get_field(v: &V, name: &str, line: i64) -> V {
    if name == "old" || name == "new" || name == "now" { return v.clone(); }
    match v {
        V::Obj(o) => {
            let o = o.borrow();
            match o.fields.iter().find(|(k, _)| k == name) {
                Some((_, val)) => val.clone(),
                None => __trap(&format!("no field {} on {}", name, o.name), line),
            }
        }
        _ => __trap(&format!("cannot access field {} on {}", name, __disp(v)), line),
    }
}
fn __set_field(v: &V, name: &str, val: V, line: i64) -> V {
    match v {
        V::Obj(o) => {
            let mut o = o.borrow_mut();
            match o.fields.iter_mut().find(|(k, _)| k == name) {
                Some(slot) => slot.1 = val,
                None => o.fields.push((name.to_string(), val)),
            }
            V::Null
        }
        _ => __trap("field assignment on a non-object value", line),
    }
}

fn __range(lo: i64, hi: i64, incl: bool, line: i64) -> V {
    if hi == -1 { __trap("open-ended range cannot be materialized as a collection", line); }
    let end = if incl { hi } else { hi - 1 };
    if end - lo > 10000000 { __trap("range is too large to materialize", line); }
    let mut out: Vec<V> = vec![];
    let mut i = lo;
    while i <= end { out.push(V::Int(i)); i += 1; }
    __arrv(out)
}
fn __shallow_clone(v: &V) -> V {
    match v {
        V::Arr(a) => V::Arr(Rc::new(RefCell::new(a.borrow().clone()))),
        V::Obj(o) => {
            let o = o.borrow();
            V::Obj(Rc::new(RefCell::new(Obj { name: o.name.clone(), variant: o.variant, fields: o.fields.clone(), items: o.items.clone() })))
        }
        V::Map(m) => V::Map(Rc::new(RefCell::new(m.borrow().clone()))),
        _ => v.clone(),
    }
}
fn __repeat(v: &V, n: i64, line: i64) -> V {
    if n < 0 { __trap("repeat count must be non-negative", line); }
    let mut out: Vec<V> = vec![];
    for _ in 0..n { out.push(__shallow_clone(v)); }
    __arrv(out)
}
// int("5") parses; only a cast turns a char into its code.
fn __to_int(v: &V, line: i64) -> V {
    let s = match v { V::Str(s) => s.trim_start(), _ => return __cast(v, "i64", line) };
    let (neg, digits) = match s.as_bytes().first() { Some(b'-') => (true, &s[1..]), Some(b'+') => (false, &s[1..]), _ => (false, s) };
    let end = digits.bytes().position(|b| !b.is_ascii_digit()).unwrap_or(digits.len());
    match digits[..end].parse::<i64>() { Ok(n) => V::Int(if neg { -n } else { n }), Err(_) => __trap("cannot parse int from a string value", line) }
}
fn __cast(v: &V, target: &str, line: i64) -> V {
    let t = target.trim().trim_start_matches("&mut ").trim_start_matches('&');
    let base = match t.find('<') { Some(p) => &t[..p], None => t };
    match base {
        "f32" | "f64" | "float" => {
            let f = match v {
                V::Int(i) => *i as f64,
                V::Float(f) => *f,
                V::Bool(b) => if *b { 1.0 } else { 0.0 },
                V::Str(s) => match s.trim().parse::<f64>() { Ok(f) => f, Err(_) => __trap("cannot cast string to float", line) },
                _ => __trap("cannot cast value to float", line),
            };
            V::Float(f)
        }
        "i8" | "i16" | "i32" | "i64" | "u8" | "u16" | "u32" | "u64" | "usize" | "isize" | "int" => {
            let bits: u32 = match base { "i8" | "u8" => 8, "i16" | "u16" => 16, "i32" | "u32" => 32, _ => 54 };
            let signed = base.starts_with('i');
            let n = __as_i64(v, line) as i128;
            let modulus: i128 = 1i128 << bits;
            let mut r = n.rem_euclid(modulus);
            if signed && r >= (1i128 << (bits - 1)) { r -= modulus; }
            V::Int(r as i64)
        }
        "str" | "String" | "string" => V::Str(__disp(v)),
        "char" => match v {
            V::Int(i) => if *i >= 0 && *i <= 0x10FFFF { match char::from_u32(*i as u32) { Some(c) => V::Str(c.to_string()), None => __trap("cannot cast to char", line) } } else { __trap("cannot cast to char", line) },
            V::Str(s) => match s.chars().next() { Some(c) => V::Str(c.to_string()), None => __trap("cannot cast to char", line) },
            _ => __trap("cannot cast to char", line),
        },
        "bool" => V::Bool(__truthy(v)),
        _ => v.clone(),
    }
}
fn __try_op(v: V, line: i64) -> Result<V, V> {
    match &v {
        V::Obj(o) if o.borrow().variant => {
            let (nm, first) = { let o = o.borrow(); (o.name.clone(), o.items.get(0).cloned().unwrap_or(V::Null)) };
            if nm == "Err" || nm == "None" { return Err(v); }
            if nm == "Some" || nm == "Ok" { return Ok(first); }
            __trap("? operator used on a value that is not Option/Result", line)
        }
        _ => __trap("? operator used on a value that is not Option/Result", line),
    }
}
fn __await(v: &V, line: i64) -> V {
    match v {
        V::Obj(o) if o.borrow().name == "Future" => __get_field(v, "value", line),
        _ => __trap("await on a non-future value", line),
    }
}
fn __cap_cell_get(caps: &Vec<V>, i: usize) -> V {
    match &caps[i] {
        V::Cell(c) => c.borrow().clone(),
        other => other.clone(),
    }
}
fn __cap_cell_set(caps: &mut Vec<V>, i: usize, val: V) {
    match &caps[i] {
        V::Cell(c) => { *c.borrow_mut() = val; }
        _ => { caps[i] = val; }
    }
}
fn __map_get(m: &V, key: &V) -> Option<V> {
    match m {
        V::Map(entries) => { let e = entries.borrow(); e.find(key).map(|i| e.items[i].1.clone()) }
        _ => None,
    }
}
fn __map_insert(m: &V, key: V, val: V) -> Option<V> {
    match m {
        V::Map(entries) => {
            entries.borrow_mut().put(key, val)
        }
        _ => None,
    }
}
fn __result_ok(v: V) -> V { __variant("Ok", vec![v]) }
fn __result_err(msg: &str) -> V { __variant("Err", vec![V::Str(msg.to_string())]) }
fn __opt_some(v: V) -> V { __variant("Some", vec![v]) }
fn __opt_none() -> V { __variant("None", vec![]) }

// ---------- JSON ----------
struct JParser { chars: Vec<char>, pos: usize }
impl JParser {
    fn ws(&mut self) { while self.pos < self.chars.len() && self.chars[self.pos].is_whitespace() { self.pos += 1; } }
    fn peek(&self) -> Option<char> { self.chars.get(self.pos).copied() }
    fn expect(&mut self, c: char) -> Result<(), String> {
        self.ws();
        if self.peek() == Some(c) { self.pos += 1; Ok(()) } else { Err(format!("expected {}", c)) }
    }
    fn parse_value(&mut self) -> Result<V, String> {
        self.ws();
        match self.peek() {
            Some('{') => {
                self.pos += 1;
                let m = __map_new();
                self.ws();
                if self.peek() == Some('}') { self.pos += 1; return Ok(__variant("Obj", vec![m])); }
                loop {
                    let k = match self.parse_value()? { V::Obj(o) if o.borrow().name == "Str" => { let o = o.borrow(); o.items[0].clone() }, _ => return Err("object key must be a string".to_string()) };
                    self.expect(':')?;
                    let val = self.parse_value()?;
                    __map_insert(&m, k, val);
                    self.ws();
                    match self.peek() {
                        Some(',') => { self.pos += 1; }
                        Some('}') => { self.pos += 1; break; }
                        _ => return Err("expected , or } in object".to_string()),
                    }
                }
                Ok(__variant("Obj", vec![m]))
            }
            Some('[') => {
                self.pos += 1;
                let mut arr: Vec<V> = vec![];
                self.ws();
                if self.peek() == Some(']') { self.pos += 1; return Ok(__variant("Arr", vec![__arrv(arr)])); }
                loop {
                    arr.push(self.parse_value()?);
                    self.ws();
                    match self.peek() {
                        Some(',') => { self.pos += 1; }
                        Some(']') => { self.pos += 1; break; }
                        _ => return Err("expected , or ] in array".to_string()),
                    }
                }
                Ok(__variant("Arr", vec![__arrv(arr)]))
            }
            Some('"') => Ok(__variant("Str", vec![V::Str(self.parse_string()?)])),
            Some('t') => { self.lit("true")?; Ok(__variant("Bool", vec![V::Bool(true)])) }
            Some('f') => { self.lit("false")?; Ok(__variant("Bool", vec![V::Bool(false)])) }
            Some('n') => { self.lit("null")?; Ok(__variant("Null", vec![])) }
            Some(c) if c == '-' || c.is_ascii_digit() => {
                let start = self.pos;
                while self.pos < self.chars.len() && matches!(self.chars[self.pos], '-' | '+' | '.' | 'e' | 'E' | '0'..='9') { self.pos += 1; }
                let text: String = self.chars[start..self.pos].iter().collect();
                match text.parse::<f64>() { Ok(f) => Ok(__variant("Num", vec![V::Float(f)])), Err(_) => Err("invalid number".to_string()) }
            }
            _ => Err("unexpected character in JSON".to_string()),
        }
    }
    fn lit(&mut self, word: &str) -> Result<(), String> {
        for c in word.chars() {
            if self.peek() != Some(c) { return Err("invalid literal".to_string()); }
            self.pos += 1;
        }
        Ok(())
    }
    fn parse_string(&mut self) -> Result<String, String> {
        if self.peek() != Some('"') { return Err("expected string".to_string()); }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.chars.len() {
            let c = self.chars[self.pos];
            self.pos += 1;
            match c {
                '"' => return Ok(out),
                '\\' => {
                    let e = self.chars.get(self.pos).copied().ok_or("unterminated escape".to_string())?;
                    self.pos += 1;
                    match e {
                        '"' => out.push('"'),
                        '\\' => out.push('\\'),
                        '/' => out.push('/'),
                        'n' => out.push('\n'),
                        't' => out.push('\t'),
                        'r' => out.push('\r'),
                        'b' => out.push('\u{8}'),
                        'f' => out.push('\u{c}'),
                        'u' => {
                            let mut code: u32 = 0;
                            for _ in 0..4 {
                                let h = self.chars.get(self.pos).copied().ok_or("bad \\u escape".to_string())?;
                                self.pos += 1;
                                code = code * 16 + h.to_digit(16).ok_or("bad \\u escape".to_string())?;
                            }
                            // surrogate pair join
                            if (0xD800..0xDC00).contains(&code) {
                                if self.chars.get(self.pos) == Some(&'\\') && self.chars.get(self.pos + 1) == Some(&'u') {
                                    self.pos += 2;
                                    let mut lo: u32 = 0;
                                    for _ in 0..4 {
                                        let h = self.chars.get(self.pos).copied().ok_or("bad \\u escape".to_string())?;
                                        self.pos += 1;
                                        lo = lo * 16 + h.to_digit(16).ok_or("bad \\u escape".to_string())?;
                                    }
                                    code = 0x10000 + ((code - 0xD800) << 10) + (lo.wrapping_sub(0xDC00));
                                }
                            }
                            out.push(char::from_u32(code).unwrap_or('\u{fffd}'));
                        }
                        _ => return Err("invalid escape".to_string()),
                    }
                }
                _ => out.push(c),
            }
        }
        Err("unterminated string".to_string())
    }
}
fn __json_parse(s: &str) -> V {
    let mut p = JParser { chars: s.chars().collect(), pos: 0 };
    match p.parse_value() {
        Ok(v) => { p.ws(); if p.pos != p.chars.len() { __result_err("trailing characters after JSON value") } else { __result_ok(v) } }
        Err(e) => __result_err(&e),
    }
}
fn __json_escape(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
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
// other enum value is "Name", {"Name": x} or {"Name": [x, y]}.
fn __json_stringify(v: &V) -> String { let mut out = String::new(); __json_write(&mut out, v); out }
fn __json_list(out: &mut String, xs: &[V]) {
    out.push('[');
    for (i, x) in xs.iter().enumerate() { if i > 0 { out.push(','); } __json_write(out, x); }
    out.push(']');
}
fn __json_write(out: &mut String, v: &V) {
    match v {
        V::Int(i) => { use std::fmt::Write as _; let _ = write!(out, "{}", i); }
        V::Float(f) => out.push_str(&__json_num(*f)),
        V::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        V::Str(s) => out.push_str(&__json_escape(s)),
        V::Arr(a) => __json_list(out, &a.borrow()),
        V::Map(m) => {
            out.push('{');
            for (i, (k, x)) in m.borrow().iter().enumerate() {
                if i > 0 { out.push(','); }
                out.push_str(&__json_escape(&__disp(k))); out.push(':'); __json_write(out, x);
            }
            out.push('}');
        }
        V::Cell(c) => __json_write(out, &c.borrow()),
        V::Null | V::Closure(_) => out.push_str("null"),
        V::Obj(o) => {
            let o = o.borrow();
            if o.name == "HashSet" { return __json_list(out, &o.items); }
            if !o.variant {
                out.push('{');
                for (i, (k, x)) in o.fields.iter().enumerate() {
                    if i > 0 { out.push(','); }
                    out.push_str(&__json_escape(k)); out.push(':'); __json_write(out, x);
                }
                out.push('}');
                return;
            }
            match o.name.as_str() {
                "Null" | "None" => out.push_str("null"),
                "Bool" | "Num" | "Str" | "Arr" | "Obj" | "Some" => __json_write(out, o.items.get(0).unwrap_or(&V::Null)),
                _ => {
                    let tag = __json_escape(&o.name);
                    if o.items.is_empty() { out.push_str(&tag); return; }
                    out.push('{'); out.push_str(&tag); out.push(':');
                    if o.items.len() == 1 { __json_write(out, &o.items[0]); } else { __json_list(out, &o.items); }
                    out.push('}');
                }
            }
        }
    }
}

// ---------- files / env / time ----------
fn __read_file(p: &str) -> V {
    match std::fs::read_to_string(p) { Ok(c) => __result_ok(V::Str(c)), Err(e) => __result_err(&e.to_string()) }
}
fn __write_file(p: &str, c: &str) -> V {
    match std::fs::write(p, c) { Ok(_) => __result_ok(V::Null), Err(e) => __result_err(&e.to_string()) }
}
fn __path_exists(p: &str) -> V { V::Bool(std::path::Path::new(p).exists()) }
fn __is_dir(p: &str) -> V { V::Bool(std::path::Path::new(p).is_dir()) }
fn __list_dir(p: &str) -> V {
    match std::fs::read_dir(p) {
        Ok(rd) => {
            let mut names: Vec<V> = vec![];
            for e in rd { if let Ok(e) = e { names.push(V::Str(e.file_name().to_string_lossy().to_string())); } }
            __result_ok(__arrv(names))
        }
        Err(e) => __result_err(&e.to_string()),
    }
}
fn __mkdir(p: &str) -> V {
    match std::fs::create_dir_all(p) { Ok(_) => __result_ok(V::Null), Err(e) => __result_err(&e.to_string()) }
}
fn __remove_file(p: &str) -> V {
    match std::fs::remove_file(p) { Ok(_) => __result_ok(V::Null), Err(e) => __result_err(&e.to_string()) }
}
fn __path_join(a: &str, b: &str) -> V {
    if a.is_empty() { return V::Str(b.to_string()); }
    if b.is_empty() { return V::Str(a.to_string()); }
    V::Str(format!("{}/{}", a.trim_end_matches(['/', '\\']), b.trim_start_matches(['/', '\\'])))
}
fn __path_name(p: &str) -> V {
    let t = p.trim_end_matches(['/', '\\']);
    let idx = t.rfind(|c| c == '/' || c == '\\');
    V::Str(match idx { Some(i) => t[i + 1..].to_string(), None => t.to_string() })
}
fn __path_ext(p: &str) -> V {
    let base = p.rsplit(['/', '\\']).next().unwrap_or(p);
    match base.rfind('.') { Some(i) if i > 0 => V::Str(base[i + 1..].to_string()), _ => V::Str(String::new()) }
}
fn __env(n: &str) -> V { V::Str(std::env::var(n).unwrap_or_default()) }
fn __env_or(n: &str, d: &str) -> V { V::Str(std::env::var(n).unwrap_or_else(|_| d.to_string())) }
fn __set_env(n: &str, v: &str) -> V { std::env::set_var(n, v); V::Null }
fn __time_ms() -> V {
    let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    V::Int(ms)
}
fn __now_iso() -> V {
    let ms = match std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) { Ok(d) => d.as_millis() as i64, Err(_) => 0 };
    let days = ms.div_euclid(86400000);
    let rem = ms.rem_euclid(86400000);
    let (hour, rem) = ((rem / 3600000) as i64, rem % 3600000);
    let (min, rem) = ((rem / 60000) as i64, rem % 60000);
    let sec = (rem / 1000) as i64;
    // Howard Hinnant civil_from_days
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    V::Str(format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z", year, m, d, hour, min, sec, rem % 1000))
}
fn __sleep_ms(ms: i64) {
    if ms > 0 { std::thread::sleep(std::time::Duration::from_millis(ms as u64)); }
}
fn __sleep_async(ms: i64) -> V { __sleep_ms(ms); __future(V::Int(0)) }

// ---------- base64 + SHA-256 + HMAC/PBKDF2 ----------
fn __b64_encode(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        out.push(T[(b[0] >> 2) as usize] as char);
        out.push(T[(((b[0] & 3) << 4) | (b[1] >> 4)) as usize] as char);
        out.push(if chunk.len() > 1 { T[(((b[1] & 15) << 2) | (b[2] >> 6)) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[(b[2] & 63) as usize] as char } else { '=' });
    }
    out
}
fn __b64_decode(s: &str) -> Option<Vec<u8>> {
    let mut vals: Vec<u8> = vec![];
    for c in s.chars() {
        if c == '=' { break; }
        let v = match c {
            'A'..='Z' => c as u8 - b'A',
            'a'..='z' => c as u8 - b'a' + 26,
            '0'..='9' => c as u8 - b'0' + 52,
            '+' => 62,
            '/' => 63,
            '\n' | '\r' | ' ' => continue,
            _ => return None,
        };
        vals.push(v);
    }
    let mut out: Vec<u8> = vec![];
    for chunk in vals.chunks(4) {
        if chunk.len() >= 2 { out.push((chunk[0] << 2) | (chunk[1] >> 4)); }
        if chunk.len() >= 3 { out.push(((chunk[1] & 15) << 4) | (chunk[2] >> 2)); }
        if chunk.len() >= 4 { out.push(((chunk[2] & 3) << 6) | chunk[3]); }
    }
    Some(out)
}
const SHA256_K: [u32; 64] = [
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2,
];
fn __sha256(data: &[u8]) -> [u8; 32] {
    let mut h: [u32; 8] = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
    let bitlen = (data.len() as u64).wrapping_mul(8);
    let mut msg: Vec<u8> = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 { msg.push(0); }
    msg.extend_from_slice(&bitlen.to_be_bytes());
    for block in msg.chunks_exact(64) {
        let mut w: [u32; 64] = [0; 64];
        for i in 0..16 { w[i] = u32::from_be_bytes([block[i*4], block[i*4+1], block[i*4+2], block[i*4+3]]); }
        for i in 16..64 {
            let s0 = w[i-15].rotate_right(7) ^ w[i-15].rotate_right(18) ^ (w[i-15] >> 3);
            let s1 = w[i-2].rotate_right(17) ^ w[i-2].rotate_right(19) ^ (w[i-2] >> 10);
            w[i] = w[i-16].wrapping_add(s0).wrapping_add(w[i-7]).wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh) = (h[0],h[1],h[2],h[3],h[4],h[5],h[6],h[7]);
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(SHA256_K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g; g = f; f = e; e = d.wrapping_add(t1); d = c; c = b; b = a; a = t1.wrapping_add(t2);
        }
        h[0]=h[0].wrapping_add(a); h[1]=h[1].wrapping_add(b); h[2]=h[2].wrapping_add(c); h[3]=h[3].wrapping_add(d);
        h[4]=h[4].wrapping_add(e); h[5]=h[5].wrapping_add(f); h[6]=h[6].wrapping_add(g); h[7]=h[7].wrapping_add(hh);
    }
    let mut out = [0u8; 32];
    for i in 0..8 { out[i*4..i*4+4].copy_from_slice(&h[i].to_be_bytes()); }
    out
}
fn __hex(bytes: &[u8]) -> String {
    let mut s = String::new();
    for b in bytes { s.push_str(&format!("{:02x}", b)); }
    s
}
fn __sha256_hex(s: &str) -> V { V::Str(__hex(&__sha256(s.as_bytes()))) }
fn __hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    let mut key_block = [0u8; 64];
    if key.len() > 64 { key_block[..32].copy_from_slice(&__sha256(key)); }
    else { key_block[..key.len()].copy_from_slice(key); }
    let mut ipad = [0u8; 64];
    let mut opad = [0u8; 64];
    for i in 0..64 { ipad[i] = key_block[i] ^ 0x36; opad[i] = key_block[i] ^ 0x5c; }
    let mut inner: Vec<u8> = ipad.to_vec();
    inner.extend_from_slice(msg);
    let ih = __sha256(&inner);
    let mut outer: Vec<u8> = opad.to_vec();
    outer.extend_from_slice(&ih);
    __sha256(&outer)
}
fn __hmac_sha256_hex(key: &str, msg: &str) -> V { V::Str(__hex(&__hmac_sha256(key.as_bytes(), msg.as_bytes()))) }
fn __pbkdf2(pw: &[u8], salt: &[u8], iter: u32) -> [u8; 32] {
    let mut msg: Vec<u8> = salt.to_vec();
    msg.extend_from_slice(&1u32.to_be_bytes());
    let mut u = __hmac_sha256(pw, &msg);
    let mut out = u;
    for _ in 1..iter {
        u = __hmac_sha256(pw, &u);
        for i in 0..32 { out[i] ^= u[i]; }
    }
    out
}
fn __pbkdf2_hex(pw: &str, salt: &str, iter: i64) -> V {
    let it = if iter < 1 { 1 } else { iter as u32 };
    V::Str(__hex(&__pbkdf2(pw.as_bytes(), salt.as_bytes(), it)))
}
fn __secure_compare(a: &str, b: &str) -> V {
    let x = a.as_bytes(); let y = b.as_bytes();
    if x.len() != y.len() { return V::Bool(false); }
    let mut diff: u8 = 0;
    for i in 0..x.len() { diff |= x[i] ^ y[i]; }
    V::Bool(diff == 0)
}
#[cfg(windows)]
fn __random_bytes(n: usize) -> Vec<u8> {
    #[link(name = "bcrypt")]
    extern "C" { fn BCryptGenRandom(alg: *mut u8, buf: *mut u8, len: u32, flags: u32) -> i32; }
    let mut buf = vec![0u8; n];
    let rc = unsafe { BCryptGenRandom(std::ptr::null_mut(), buf.as_mut_ptr(), n as u32, 2) };
    if rc != 0 { __trap("secure random generation failed", 0); }
    buf
}
#[cfg(unix)]
fn __random_bytes(n: usize) -> Vec<u8> {
    let mut buf = vec![0u8; n];
    match std::fs::File::open("/dev/urandom") {
        Ok(mut f) => { use std::io::Read as _; let _ = f.read_exact(&mut buf); }
        Err(_) => __trap("secure random generation failed", 0),
    }
    buf
}
#[cfg(not(any(windows, unix)))]
fn __random_bytes(n: usize) -> Vec<u8> { vec![0u8; n] }
fn __crypto_random_hex(n: i64) -> V { V::Str(__hex(&__random_bytes(if n < 0 { 0 } else { n as usize }))) }
fn __keygen_hex() -> V { V::Str(__hex(&__random_bytes(32))) }
fn __password_hash(pw: &str) -> V {
    let salt = __random_bytes(16);
    let iter: u32 = 210000;
    let h = __pbkdf2(pw.as_bytes(), &salt, iter);
    let mut stored = "pbkdf2$".to_string() + &iter.to_string();
    stored.push('$');
    stored.push_str(&__b64_encode(&salt));
    stored.push('$');
    stored.push_str(&__b64_encode(&h));
    V::Str(stored)
}
fn __password_verify(pw: &str, stored: &str) -> V {
    let parts: Vec<&str> = stored.split('$').collect();
    if parts.len() != 4 || parts[0] != "pbkdf2" { return V::Bool(false); }
    let iter: u32 = match parts[1].parse() { Ok(n) => n, Err(_) => return V::Bool(false) };
    if iter == 0 { return V::Bool(false); }
    let salt = match __b64_decode(parts[2]) { Some(b) => b, None => return V::Bool(false) };
    let expected = match __b64_decode(parts[3]) { Some(b) => b, None => return V::Bool(false) };
    if expected.is_empty() { return V::Bool(false); }
    let actual_full = __pbkdf2(pw.as_bytes(), &salt, iter);
    let actual = &actual_full[..expected.len().min(32)];
    if actual.len() != expected.len() { return V::Bool(false); }
    let mut diff: u8 = 0;
    for i in 0..actual.len() { diff |= actual[i] ^ expected[i]; }
    V::Bool(diff == 0)
}
fn __denied(kind: &str) -> bool {
    std::env::var(format!("HATTELE_DENY_{}", kind)).map(|v| v == "1").unwrap_or(false)
}
fn __unhex(s: &str) -> Option<Vec<u8>> {
    let bytes = s.as_bytes();
    if bytes.len() % 2 != 0 { return None; }
    let mut out: Vec<u8> = vec![];
    let mut i = 0;
    while i < bytes.len() {
        let hi = (bytes[i] as char).to_digit(16)?;
        let lo = (bytes[i + 1] as char).to_digit(16)?;
        out.push(((hi << 4) | lo) as u8);
        i += 2;
    }
    Some(out)
}
fn __lamport_priv(seed: &[u8]) -> Vec<u8> {
    let mut out: Vec<u8> = vec![];
    for i in 0..512u32 {
        let mut data: Vec<u8> = seed.to_vec();
        data.extend_from_slice(&i.to_be_bytes());
        out.extend_from_slice(&__sha256(&data));
    }
    out
}
fn __pq_keygen(seed_hex: &str) -> V {
    match __unhex(seed_hex) {
        Some(seed) if seed.len() == 32 => __result_ok(V::Str(__b64_encode(&__lamport_priv(&seed)))),
        _ => __result_err("pq_keygen seed must be 32 bytes (64 hex chars) - use keygen_hex()"),
    }
}
fn __pq_public(priv_b64: &str) -> V {
    let privb = match __b64_decode(priv_b64) { Some(b) => b, None => return __result_err("invalid Lamport private key") };
    if privb.len() != 512 * 32 { return __result_err("invalid Lamport private key length"); }
    let mut pubs: Vec<u8> = vec![];
    for i in 0..512 { pubs.extend_from_slice(&__sha256(&privb[i * 32..(i + 1) * 32])); }
    __result_ok(V::Str(__b64_encode(&pubs)))
}
fn __pq_sign(priv_b64: &str, msg: &str) -> V {
    let privb = match __b64_decode(priv_b64) { Some(b) => b, None => return __result_err("invalid Lamport private key") };
    if privb.len() != 512 * 32 { return __result_err("invalid Lamport private key length"); }
    let digest = __sha256(msg.as_bytes());
    let mut parts: Vec<u8> = vec![];
    for i in 0..256 {
        let bit = (digest[i >> 3] >> (7 - (i & 7))) & 1;
        let idx = (i * 2 + bit as usize) * 32;
        parts.extend_from_slice(&privb[idx..idx + 32]);
    }
    __result_ok(V::Str(__b64_encode(&parts)))
}
fn __pq_verify(pub_b64: &str, msg: &str, sig_b64: &str) -> V {
    let (pubb, sig) = match (__b64_decode(pub_b64), __b64_decode(sig_b64)) {
        (Some(p), Some(s)) => (p, s),
        _ => return V::Bool(false),
    };
    if pubb.len() != 512 * 32 || sig.len() != 256 * 32 { return V::Bool(false); }
    let digest = __sha256(msg.as_bytes());
    for i in 0..256 {
        let bit = (digest[i >> 3] >> (7 - (i & 7))) & 1;
        let hashed = __sha256(&sig[i * 32..(i + 1) * 32]);
        let idx = (i * 2 + bit as usize) * 32;
        let mut diff: u8 = 0;
        for j in 0..32 { diff |= hashed[j] ^ pubb[idx + j]; }
        if diff != 0 { return V::Bool(false); }
    }
    V::Bool(true)
}
fn __aes_unavailable() -> V { __result_err("aes_gcm unavailable in AOT backend - use --native (JS) backend") }
fn __unavailable(name: &str) -> ! { __trap(&format!("{} unavailable in AOT backend - use the --native (JS) backend", name), 0) }
fn __http_get(url: &str) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    match std::process::Command::new("curl").args(["-sS", "-m", "15", url]).output() {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout).to_string();
            if out.status.success() { __result_ok(V::Str(stdout)) }
            else if !stdout.is_empty() { __result_err(&stdout) }
            else { __result_err(&String::from_utf8_lossy(&out.stderr)) }
        }
        Err(e) => __result_err(&e.to_string()),
    }
}
fn __http_post(url: &str, body: &str, content_type: &str) -> V {
    if __denied("NET") { return __result_err("capability denied: network access blocked"); }
    let ct = format!("content-type: {}", content_type);
    match std::process::Command::new("curl").args(["-sS", "-m", "15", "-X", "POST", "-H", &ct, "--data-binary", body, url]).output() {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout).to_string();
            if out.status.success() { __result_ok(V::Str(stdout)) }
            else if !stdout.is_empty() { __result_err(&stdout) }
            else { __result_err(&String::from_utf8_lossy(&out.stderr)) }
        }
        Err(e) => __result_err(&e.to_string()),
    }
}
fn __foreign(name: &str, cmds: &[&str], argv: &[&str], env: &str, req: &[(&str, V)]) -> V {
    if __denied("EXEC") { return __result_err("capability denied: process execution blocked"); }
    let own = std::env::var(env).ok();
    let mut list: Vec<&str> = match &own { Some(c) => vec![c.as_str()], None => cmds.to_vec() };
    if cfg!(windows) && name != "npm_call" { list.reverse(); }
    let parts: Vec<String> = req.iter().map(|(k, v)| format!("{}:{}", __json_escape(k), __json_stringify(v))).collect();
    let body = format!("{{{}}}", parts.join(","));
    for cmd in &list {
        let child = std::process::Command::new(cmd).args(argv).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).spawn();
        let mut child = match child { Ok(c) => c, Err(_) => continue };
        // The bootstrap reads all of stdin before it writes, so this cannot deadlock.
        if let Some(mut si) = child.stdin.take() { let _ = si.write_all(body.as_bytes()); }
        let out = match child.wait_with_output() { Ok(o) => String::from_utf8_lossy(&o.stdout).into_owned(), Err(_) => continue };
        if let Some(json) = out.strip_prefix('O') { return __json_parse(json); }
        if let Some(msg) = out.strip_prefix('E') { return __result_err(msg); }
    }
    __result_err(&format!("{}: could not run {}", name, list.join(" or ")))
}
fn __run_command(cmd: &str) -> V {
    if __denied("EXEC") { return __result_err("capability denied: process execution blocked"); }
    let out = if cfg!(windows) {
        std::process::Command::new("cmd").args(["/C", cmd]).output()
    } else {
        std::process::Command::new("sh").args(["-c", cmd]).output()
    };
    match out {
        Ok(o) => {
            let stdout = String::from_utf8_lossy(&o.stdout).to_string();
            if o.status.success() { __result_ok(V::Str(stdout)) }
            else if !stdout.is_empty() { __result_err(&stdout) }
            else { __result_err(&String::from_utf8_lossy(&o.stderr)) }
        }
        Err(e) => __result_err(&e.to_string()),
    }
}
// HTTP/1.1 server. Values are not Send, so handlers run one at a time on the
// calling thread; each connection has a small I/O thread, so a slow or idle
// client never holds up the others.
struct HttpReq { pub method: String, pub path: String, pub query: String, pub headers: Vec<(String, String)>, pub body: Vec<u8>, pub reply: std::sync::mpsc::Sender<Vec<u8>>, pub keep: bool }
const __HTTP_MAX_CONNS: usize = 1024;
const __HTTP_MAX_HEAD: usize = 64 * 1024;
fn __http_max_body() -> usize { std::env::var("HATTELE_MAX_BODY").ok().and_then(|v| v.parse().ok()).unwrap_or(128 * 1024 * 1024) }
fn __http_line(r: &mut BufReader<TcpStream>, left: &mut usize) -> Option<String> {
    let mut line: Vec<u8> = Vec::new();
    let got = r.by_ref().take(*left as u64).read_until(b'\n', &mut line).ok()?;
    if line.last() != Some(&b'\n') { if got == *left { *left = 0; } return None; }
    *left -= got;
    while matches!(line.last(), Some(b'\n') | Some(b'\r')) { line.pop(); }
    Some(String::from_utf8_lossy(&line).into_owned())
}
fn __http_body(r: &mut BufReader<TcpStream>, len: usize, body: &mut Vec<u8>) -> bool {
    // Grows with the data received, never with what the client merely claims.
    matches!(r.by_ref().take(len as u64).read_to_end(body), Ok(n) if n == len)
}
fn __http_conn(stream: TcpStream, jobs: std::sync::mpsc::Sender<HttpReq>, busy: bool) -> Option<()> {
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(15)));
    let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(30)));
    let mut out = stream.try_clone().ok()?;
    let mut r = BufReader::new(stream);
    let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
    let max_body = __http_max_body();
    loop {
        let mut left = __HTTP_MAX_HEAD;
        let mut first = __http_line(&mut r, &mut left)?;
        if first.is_empty() { first = __http_line(&mut r, &mut left)?; }
        let started = std::time::Instant::now();
        let mut refuse = |code: &str| -> Option<()> {
            let _ = out.write_all(format!("HTTP/1.1 {}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n", code).as_bytes());
            None
        };
        let mut headers: Vec<(String, String)> = Vec::new();
        loop {
            let line = match __http_line(&mut r, &mut left) { Some(l) => l, None => return if left == 0 { refuse("431 Request Header Fields Too Large") } else { None } };
            if line.is_empty() { break; }
            if started.elapsed().as_secs() > 30 { return refuse("408 Request Timeout"); }
            let colon = match line.find(':') { Some(c) => c, None => return refuse("400 Bad Request") };
            if line[..colon].is_empty() || line[..colon].contains(|c: char| c.is_whitespace()) { return refuse("400 Bad Request"); }
            let (k, v) = (line[..colon].to_ascii_lowercase(), line[colon + 1..].trim().to_string());
            match headers.iter_mut().find(|(n, _)| *n == k) {
                Some((n, old)) => { if n == "content-length" || n == "host" { return refuse("400 Bad Request"); } old.push_str(", "); old.push_str(&v); }
                None => headers.push((k, v)),
            }
        }
        let mut parts = first.split_whitespace();
        let (method, target, version) = match (parts.next(), parts.next(), parts.next()) { (Some(m), Some(t), Some(v)) if v.starts_with("HTTP/1.") => (m.to_string(), t.to_string(), v), _ => return refuse("400 Bad Request") };
        let get = |n: &str| headers.iter().find(|(k, _)| k == n).map(|(_, v)| v.as_str());
        let conn = get("connection").unwrap_or("").to_ascii_lowercase();
        let keep = !busy && if version == "HTTP/1.0" { conn.contains("keep-alive") } else { !conn.contains("close") };
        let length = match get("content-length") {
            Some(v) if !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()) => match v.parse::<usize>() { Ok(n) => n, Err(_) => return refuse("413 Payload Too Large") },
            Some(_) => return refuse("400 Bad Request"),
            None => 0,
        };
        let chunked = match get("transfer-encoding") {
            None => false,
            // Both framings at once is how requests get smuggled past a proxy.
            Some(v) if v.eq_ignore_ascii_case("chunked") && get("content-length").is_none() => true,
            Some(_) => return refuse("400 Bad Request"),
        };
        if length > max_body { return refuse("413 Payload Too Large"); }
        if get("expect").map_or(false, |v| v.eq_ignore_ascii_case("100-continue")) { r.get_mut().write_all(b"HTTP/1.1 100 Continue\r\n\r\n").ok()?; }
        let mut body: Vec<u8> = Vec::new();
        if chunked {
            loop {
                let mut room = 1024usize;
                let size = __http_line(&mut r, &mut room)?;
                let hex = size.split(';').next().unwrap_or("").trim();
                if hex.is_empty() || !hex.bytes().all(|b| b.is_ascii_hexdigit()) { return refuse("400 Bad Request"); }
                let n = match usize::from_str_radix(hex, 16) { Ok(n) if n <= max_body - body.len() => n, _ => return refuse("413 Payload Too Large") };
                if n == 0 {
                    let mut trail = __HTTP_MAX_HEAD;
                    while !__http_line(&mut r, &mut trail)?.is_empty() {}
                    break;
                }
                if !__http_body(&mut r, n, &mut body) { return None; }
                let mut end = 2usize;
                if !__http_line(&mut r, &mut end)?.is_empty() { return refuse("400 Bad Request"); }
            }
        } else if length > 0 && !__http_body(&mut r, length, &mut body) { return None; }
        let (path, query) = match target.find('?') { Some(q) => (target[..q].to_string(), target[q + 1..].to_string()), None => (target, String::new()) };
        jobs.send(HttpReq { method, path, query, headers, body, reply: tx.clone(), keep }).ok()?;
        let resp = rx.recv().ok()?;
        out.write_all(&resp).ok()?;
        if !keep { return None; }
    }
}
// Closing with unread input resets the connection and can lose the reply, so
// finish our side first and briefly discard what is still arriving.
fn __http_close(mut s: TcpStream) {
    let _ = s.shutdown(std::net::Shutdown::Write);
    let _ = s.set_read_timeout(Some(std::time::Duration::from_millis(200)));
    let mut buf = [0u8; 8192];
    for _ in 0..64 { if !matches!(s.read(&mut buf), Ok(n) if n > 0) { break; } }
}
fn __http_reason(status: i64) -> &'static str {
    match status {
        200 => "OK", 201 => "Created", 202 => "Accepted", 204 => "No Content", 206 => "Partial Content", 301 => "Moved Permanently", 302 => "Found", 303 => "See Other",
        304 => "Not Modified", 307 => "Temporary Redirect", 308 => "Permanent Redirect", 400 => "Bad Request", 401 => "Unauthorized", 403 => "Forbidden", 404 => "Not Found",
        405 => "Method Not Allowed", 409 => "Conflict", 413 => "Payload Too Large", 415 => "Unsupported Media Type", 422 => "Unprocessable Entity", 429 => "Too Many Requests",
        500 => "Internal Server Error", 502 => "Bad Gateway", 503 => "Service Unavailable", _ => "Status",
    }
}
fn __http_run(handler: &V, q: HttpReq) -> Vec<u8> {
    let headers = V::Map(Rc::new(RefCell::new(__map_from(q.headers.into_iter().map(|(k, v)| (V::Str(k), V::Str(v))).collect()))));
    let head_only = q.method == "HEAD";
    let req = __objv("Request", vec![
        ("method".to_string(), V::Str(q.method)),
        ("path".to_string(), V::Str(q.path)),
        ("query".to_string(), V::Str(q.query)),
        ("body".to_string(), V::Str(String::from_utf8_lossy(&q.body).into_owned())),
        ("headers".to_string(), headers),
    ]);
    __IN_REQUEST.with(|f| f.set(true));
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| __response_parts(&__call_value(handler, vec![req]))));
    __IN_REQUEST.with(|f| f.set(false));
    let (status, body, ctype, extra) = match result {
        Ok(r) => r,
        Err(e) => {
            let msg = e.downcast_ref::<String>().cloned().unwrap_or_else(|| "unexpected failure".to_string());
            (500, format!("internal error: {}", msg), "text/plain".to_string(), vec![])
        }
    };
    let status = if (200..=599).contains(&status) { status } else { 500 };
    let mut head = format!("HTTP/1.1 {} {}\r\n", status, __http_reason(status));
    // A line break in a value would let data add headers of its own.
    let mut put = |k: &str, v: &str| {
        for (i, part) in [k, ": ", v, "\r\n"].iter().enumerate() {
            if i == 1 || i == 3 { head.push_str(part); } else { head.extend(part.chars().filter(|c| !matches!(c, '\r' | '\n' | '\0'))); }
        }
    };
    if !extra.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-type")) { put("content-type", &ctype); }
    for (k, v) in &extra {
        if !["content-length", "connection", "transfer-encoding"].iter().any(|n| k.eq_ignore_ascii_case(n)) { put(k, v); }
    }
    let bodyless = status == 204 || status == 304;
    if !bodyless { put("content-length", &body.len().to_string()); }
    put("connection", if q.keep { "keep-alive" } else { "close" });
    let mut out = head.into_bytes();
    out.extend_from_slice(b"\r\n");
    if !bodyless && !head_only { out.extend_from_slice(body.as_bytes()); }
    out
}
fn __serve(port: i64, handler: V) -> V {
    use std::sync::atomic::{AtomicUsize, Ordering};
    if __denied("NET") { __trap("capability denied: network access blocked", 0); }
    let listener = match TcpListener::bind(("0.0.0.0", port as u16)) {
        Ok(l) => l,
        Err(e) => __trap(&format!("cannot bind port {}: {}", port, e), 0),
    };
    __out_write(&format!("hattele listening on port {}\n", listener.local_addr().map(|a| a.port() as i64).unwrap_or(port)));
    let (tx, rx) = std::sync::mpsc::channel::<HttpReq>();
    std::thread::spawn(move || {
        static OPEN: AtomicUsize = AtomicUsize::new(0);
        struct Slot;
        impl Drop for Slot { fn drop(&mut self) { OPEN.fetch_sub(1, Ordering::SeqCst); } }
        for conn in listener.incoming() {
            let stream = match conn { Ok(s) => s, Err(_) => { std::thread::sleep(std::time::Duration::from_millis(5)); continue } };
            while OPEN.load(Ordering::SeqCst) >= __HTTP_MAX_CONNS { std::thread::sleep(std::time::Duration::from_millis(1)); }
            let busy = OPEN.fetch_add(1, Ordering::SeqCst) > __HTTP_MAX_CONNS * 3 / 4;
            let slot = Slot;
            let jobs = tx.clone();
            let _ = std::thread::Builder::new().stack_size(256 * 1024).spawn(move || {
                let _slot = slot;
                let end = stream.try_clone();
                __http_conn(stream, jobs, busy);
                if let Ok(s) = end { __http_close(s); }
            });
        }
    });
    for q in rx { let reply = q.reply.clone(); let _ = reply.send(__http_run(&handler, q)); }
    V::Null
}
fn __response_parts(resp: &V) -> (i64, String, String, Vec<(String, String)>) {
    if let V::Obj(o) = resp {
        let (nm, is_variant) = { let o = o.borrow(); (o.name.clone(), o.variant) };
        if nm == "Response" && !is_variant {
            let status = match __get_field(resp, "status", 0) { V::Int(i) => i, _ => 200 };
            let body = match __get_field(resp, "body", 0) { V::Str(s) => s, other => __disp(&other) };
            let ctype = match __get_field(resp, "contentType", 0) { V::Str(s) => s, _ => "text/plain; charset=utf-8".to_string() };
            let mut hdrs: Vec<(String, String)> = vec![];
            if let Some((_, V::Map(m))) = o.borrow().fields.iter().find(|(k, _)| k == "headers") {
                for (k, v) in m.borrow().iter() { hdrs.push((__disp(k), __disp(v))); }
            }
            return (status, body, ctype, hdrs);
        }
        if is_variant {
            return (200, __json_stringify(resp), "application/json".to_string(), vec![]);
        }
    }
    match resp {
        V::Str(s) => (200, s.clone(), "text/plain; charset=utf-8".to_string(), vec![]),
        _ => (200, __disp(resp), "text/plain; charset=utf-8".to_string(), vec![]),
    }
}
fn __cmp_val(a: &V, b: &V) -> i64 {
    if __is_num(a) && __is_num(b) {
        if matches!(a, V::Float(_)) || matches!(b, V::Float(_)) {
            let x = __as_f64(a); let y = __as_f64(b);
            return if x < y { -1 } else if x > y { 1 } else { 0 };
        }
        let x = __as_i64(a, 0); let y = __as_i64(b, 0);
        return if x < y { -1 } else if x > y { 1 } else { 0 };
    }
    if let (V::Str(x), V::Str(y)) = (a, b) {
        return if x < y { -1 } else if x > y { 1 } else { 0 };
    }
    let xs = __disp(a); let ys = __disp(b);
    if xs < ys { -1 } else if xs > ys { 1 } else { 0 }
}
fn __cmp_from_call(v: &V) -> i64 {
    match v {
        V::Int(i) => *i,
        V::Float(f) => if *f < 0.0 { -1 } else if *f > 0.0 { 1 } else { 0 },
        V::Bool(b) => if *b { -1 } else { 1 },
        _ => __cmp_val(v, &__intv(0)),
    }
}
fn __arr_snapshot(v: &V, line: i64) -> Vec<V> {
    match v {
        V::Arr(a) => a.borrow().clone(),
        V::Str(s) => s.chars().map(|c| V::Str(c.to_string())).collect(),
        _ => __trap("expected a collection", line),
    }
}
fn __map_method(recv: &V, name: &str, args: Vec<V>, line: i64) -> V {
    match name {
        "len" => V::Int(__len(recv, line)),
        "is_empty" => V::Bool(__len(recv, line) == 0),
        "insert" => match __map_insert(recv, args.get(0).cloned().unwrap_or(V::Null), args.get(1).cloned().unwrap_or(V::Null)) {
            Some(prev) => __opt_some(prev),
            None => __opt_none(),
        },
        "get" => match __map_get(recv, &args.get(0).cloned().unwrap_or(V::Null)) {
            Some(v) => __opt_some(v),
            None => __opt_none(),
        },
        "remove" => {
            let key = args.get(0).cloned().unwrap_or(V::Null);
            match recv {
                V::Map(m) => {
                    let mut entries = m.borrow_mut();
                    match entries.find(&key) {
                        Some(pos) => { let (_, v) = entries.remove(pos); __opt_some(v) }
                        None => __opt_none(),
                    }
                }
                _ => __trap("remove on a non-Map value", line),
            }
        }
        "contains_key" => V::Bool(__map_get(recv, &args.get(0).cloned().unwrap_or(V::Null)).is_some()),
        "keys" => match recv { V::Map(m) => __arrv(m.borrow().iter().map(|(k, _)| k.clone()).collect()), _ => __trap("keys on a non-Map value", line) },
        "values" => match recv { V::Map(m) => __arrv(m.borrow().iter().map(|(_, v)| v.clone()).collect()), _ => __trap("values on a non-Map value", line) },
        "clear" => { if let V::Map(m) = recv { m.borrow_mut().clear(); } V::Null }
        "capacity" => match recv { V::Map(m) => V::Int(m.borrow().capacity() as i64), _ => __trap("capacity() on a non-Map value", line) },
        "reserve" => { let n = __as_i64(&args.get(0).cloned().unwrap_or(V::Null), line); if n < 0 { __trap("reserve() expects a non-negative capacity", line); } if let V::Map(m) = recv { let mut e = m.borrow_mut(); let cur = e.len() as i64; if cur < n { e.reserve((n - cur) as usize); } } V::Null }
        "shrink_to_fit" => { if let V::Map(m) = recv { m.borrow_mut().shrink_to_fit(); } V::Null }
        "clone" => match recv { V::Map(m) => V::Map(Rc::new(RefCell::new(m.borrow().clone()))), _ => recv.clone() },
        _ => __trap(&format!("no method named {} found for Map", name), line),
    }
}
fn __variant_name(v: &V) -> String {
    match v { V::Obj(o) if o.borrow().variant => o.borrow().name.clone(), _ => String::new() }
}
fn __variant_arg0(v: &V) -> V {
    match v { V::Obj(o) => o.borrow().items.get(0).cloned().unwrap_or(V::Null), _ => V::Null }
}
fn __as_str(v: &V) -> String {
    match v { V::Str(s) => s.clone(), _ => __disp(v) }
}
fn __to_str_v(v: &V) -> V { V::Str(__disp(v)) }
fn __abs_val(v: &V, line: i64) -> V {
    match v {
        V::Int(i) => V::Int(i.wrapping_abs()),
        V::Float(f) => V::Float(f.abs()),
        _ => __trap("abs() expects a number", line),
    }
}
fn __minmax(args: Vec<V>, is_min: bool, line: i64) -> V {
    if args.is_empty() { __trap("min/max requires at least one argument", line); }
    let mut best = args[0].clone();
    for x in args.into_iter().skip(1) {
        let c = __cmp_val(&x, &best);
        if (is_min && c < 0) || (!is_min && c > 0) { best = x; }
    }
    best
}
fn __sqrt_val(v: &V, line: i64) -> V {
    match v { V::Int(i) => V::Float((*i as f64).sqrt()), V::Float(f) => V::Float(f.sqrt()), _ => __trap("sqrt() expects a number", line) }
}
fn __pow_val(a: &V, b: &V, line: i64) -> V {
    match (a, b) {
        (V::Int(x), V::Int(y)) if *y >= 0 && *y <= u32::MAX as i64 => V::Int(x.wrapping_pow(*y as u32)),
        _ => V::Float(__as_f64(a).powf(__as_f64(b))),
    }
}
fn __input() -> V {
    use std::sync::Mutex;
    use std::sync::OnceLock;
    static STATE: OnceLock<Mutex<(Vec<String>, usize)>> = OnceLock::new();
    let state = STATE.get_or_init(|| {
        let mut buf = String::new();
        let _ = std::io::stdin().lock().read_to_string(&mut buf);
        let mut lines: Vec<String> = buf.lines().map(|s| s.to_string()).collect();
        if buf.ends_with('\n') { /* lines() already drops trailing empty */ }
        let _ = &mut lines;
        Mutex::new((lines, 0))
    });
    let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
    if guard.1 < guard.0.len() { let v = guard.0[guard.1].clone(); guard.1 += 1; V::Str(v) } else { V::Str(String::new()) }
}
fn __args_v() -> V {
    V::Arr(Rc::new(RefCell::new(std::env::args().skip(1).map(V::Str).collect())))
}
fn __exit_at(v: &V, line: i64) -> V {
    let _ = line;
    std::process::exit(__as_i64(v, line) as i32);
}
fn __assert(cond: bool, msg: &str, line: i64) -> V {
    if cond { V::Null } else { __trap(&format!("assertion failed: {}", msg), line) }
}
fn __assert_eq(a: &V, b: &V, msg: &str, line: i64) -> V {
    if __eq(a, b) { V::Null } else { __trap(&format!("assertion failed: {} ({} != {})", msg, __disp(a), __disp(b)), line) }
}
fn __assert_ne(a: &V, b: &V, msg: &str, line: i64) -> V {
    if !__eq(a, b) { V::Null } else { __trap(&format!("assertion failed: {}", msg), line) }
}
fn __dbg_value(v: V) -> V {
    __err_write(&format!("{}\n", __disp(&v)));
    v
}
fn __push(v: &V, x: V, line: i64) -> V {
    match v {
        V::Arr(a) => { a.borrow_mut().push(x); V::Null }
        _ => __trap("push on a non-Vec value", line),
    }
}
fn __pop_v(v: &V, line: i64) -> V {
    match v {
        V::Arr(a) => match a.borrow_mut().pop() { Some(x) => __opt_some(x), None => __opt_none() },
        _ => __trap("pop on a non-Vec value", line),
    }
}
fn __respond(status: i64, body: &str) -> V {
    __objv("Response", vec![
        ("status".to_string(), V::Int(status)),
        ("body".to_string(), V::Str(body.to_string())),
        ("contentType".to_string(), V::Str("text/plain; charset=utf-8".to_string())),
        ("headers".to_string(), __map_new()),
    ])
}
fn __html_response(body: &str) -> V {
    __objv("Response", vec![
        ("status".to_string(), V::Int(200)),
        ("body".to_string(), V::Str(body.to_string())),
        ("contentType".to_string(), V::Str("text/html; charset=utf-8".to_string())),
        ("headers".to_string(), __map_new()),
    ])
}
fn __json_response(v: &V) -> V {
    __objv("Response", vec![
        ("status".to_string(), V::Int(200)),
        ("body".to_string(), V::Str(__json_stringify(v))),
        ("contentType".to_string(), V::Str("application/json".to_string())),
        ("headers".to_string(), __map_new()),
    ])
}
fn __content_type_for(p: &str) -> &'static str {
    let ext = match p.rfind('.') { Some(i) => &p[i + 1..], None => "" };
    match ext.to_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "txt" => "text/plain; charset=utf-8",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}
fn __file_response(p: &str) -> V {
    if __denied("FS") {
        return __objv("Response", vec![
            ("status".to_string(), V::Int(403)),
            ("body".to_string(), V::Str("capability denied: filesystem access blocked".to_string())),
            ("contentType".to_string(), V::Str("text/plain; charset=utf-8".to_string())),
            ("headers".to_string(), __map_new()),
        ]);
    }
    match std::fs::read_to_string(p) {
        Ok(body) => __objv("Response", vec![
            ("status".to_string(), V::Int(200)),
            ("body".to_string(), V::Str(body)),
            ("contentType".to_string(), V::Str(__content_type_for(p).to_string())),
            ("headers".to_string(), __map_new()),
        ]),
        Err(_) => __objv("Response", vec![
            ("status".to_string(), V::Int(404)),
            ("body".to_string(), V::Str(format!("not found: {}", p))),
            ("contentType".to_string(), V::Str("text/plain; charset=utf-8".to_string())),
            ("headers".to_string(), __map_new()),
        ]),
    }
}
fn __with_header(resp: &V, key: &str, val: &str) -> V {
    let base = match resp {
        V::Obj(o) if o.borrow().name == "Response" => resp.clone(),
        _ => __respond(200, &__disp(resp)),
    };
    if let V::Obj(o) = &base {
        let mut fields = o.borrow().fields.clone();
        let mut found = false;
        for slot in fields.iter_mut() {
            if slot.0 == "headers" {
                __map_insert(&slot.1, V::Str(key.to_string()), V::Str(val.to_string()));
                found = true;
            }
        }
        if !found { fields.push(("headers".to_string(), __map_new())); }
        return __objv("Response", fields);
    }
    base
}
fn __with_cors(resp: &V) -> V {
    let r1 = __with_header(resp, "access-control-allow-origin", "*");
    let r2 = __with_header(&r1, "access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    __with_header(&r2, "access-control-allow-headers", "Content-Type, Authorization")
}
fn __static_response(dir: &str, path: &str) -> V {
    if __denied("FS") {
        return __objv("Response", vec![
            ("status".to_string(), V::Int(403)),
            ("body".to_string(), V::Str("capability denied: filesystem access blocked".to_string())),
            ("contentType".to_string(), V::Str("text/plain; charset=utf-8".to_string())),
            ("headers".to_string(), __map_new()),
        ]);
    }
    let clean: Vec<&str> = path.split(['/', '\\']).filter(|seg| !seg.is_empty() && *seg != "." && *seg != "..").collect();
    let joined = clean.join("/");
    let candidate = if joined.is_empty() { format!("{}/index.html", dir) } else { format!("{}/{}", dir.trim_end_matches(['/', '\\']), joined) };
    if std::path::Path::new(&candidate).is_file() {
        if let Ok(body) = std::fs::read_to_string(&candidate) {
            return __objv("Response", vec![
                ("status".to_string(), V::Int(200)),
                ("body".to_string(), V::Str(body)),
                ("contentType".to_string(), V::Str(__content_type_for(&candidate).to_string())),
                ("headers".to_string(), __map_new()),
            ]);
        }
    }
    let index_path = format!("{}/index.html", dir.trim_end_matches(['/', '\\']));
    match std::fs::read_to_string(&index_path) {
        Ok(body) => __objv("Response", vec![
            ("status".to_string(), V::Int(200)),
            ("body".to_string(), V::Str(body)),
            ("contentType".to_string(), V::Str("text/html; charset=utf-8".to_string())),
            ("headers".to_string(), __map_new()),
        ]),
        Err(_) => __objv("Response", vec![
            ("status".to_string(), V::Int(404)),
            ("body".to_string(), V::Str(format!("not found: {}", path))),
            ("contentType".to_string(), V::Str("text/plain; charset=utf-8".to_string())),
            ("headers".to_string(), __map_new()),
        ]),
    }
}
fn __b64_encode_str(v: &V) -> V { V::Str(__b64_encode(__as_str(v).as_bytes())) }
fn __http_get_async(url: &str) -> V { __future(__http_get(url)) }
fn __http_post_async(url: &str, body: &str, ct: &str) -> V { __future(__http_post(url, body, ct)) }
fn __rand_i64(n: i64, line: i64) -> V {
    if n <= 0 { __trap("random_i64() expects a positive integer bound", line); }
    let b = __random_bytes(8);
    let mut buf = [0u8; 8];
    buf.copy_from_slice(&b);
    let v = u64::from_le_bytes(buf);
    V::Int((v % (n as u64)) as i64)
}
#[inline]
fn __div_int(a: &V, b: &V, line: i64) -> V {
    let y = __as_i64(b, line);
    if y == 0 { __trap("division by zero", line); }
    V::Int(__as_i64(a, line).wrapping_div(y))
}
#[inline]
fn __mod_int(a: &V, b: &V, line: i64) -> V {
    let y = __as_i64(b, line);
    if y == 0 { __trap("remainder by zero", line); }
    V::Int(__as_i64(a, line).wrapping_rem(y))
}
// Unboxed fast paths: used when the checker knows the scalar types.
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
    __set_idx(v, &V::Int(i), V::Null, line);
}
#[cold]
fn __oob(len: usize, i: i64, line: i64) -> ! { __trap(&format!("index out of bounds: the len is {} but the index is {}", len, i), line) }
#[inline]
fn __nat_len(n: i64, line: i64) -> usize { if n < 0 { __trap("repeat count must be non-negative", line); } n as usize }
#[inline]
fn __nat_get<T: Copy>(v: &[T], i: i64, line: i64) -> T { match v.get(i as usize) { Some(x) => *x, None => __oob(v.len(), i, line) } }
#[inline]
fn __nat_slot<T>(v: &mut [T], i: i64, line: i64) -> &mut T { let n = v.len(); match v.get_mut(i as usize) { Some(x) => x, None => __oob(n, i, line) } }
fn __callm(recv: &V, name: &str, args: Vec<V>, line: i64) -> V {
    if let Some(v) = __ht_dispatch(recv, name, args.clone()) { return v; }
    if matches!(recv, V::Map(_)) { return __map_method(recv, name, args, line); }
    if __type_name(recv) == "HashSet" { return __set_method(recv, name, args, line); }
    let arg = |i: usize| args.get(i).cloned().unwrap_or(V::Null);
    let tn = __type_name(recv);
    if tn == "__Signal" {
        match name {
            "get" | "peek" => return __ht_sig_get(recv),
            "set" => { __ht_sig_set(recv, arg(0)); return V::Null; }
            "update" => {
                let cur = __ht_sig_get(recv);
                let f = arg(0);
                let nv = __call_value(&f, vec![cur]);
                __ht_sig_set(recv, nv);
                return V::Null;
            }
            _ => {}
        }
    }
    if tn == "__Computed" {
        match name {
            "get" | "peek" => {
                if let Some(f) = __ht_computed_fn(recv) { return __call_value(&f, vec![]); }
                return V::Null;
            }
            "set" | "update" => __trap("computed signal is read-only; use .get()", line),
            _ => {}
        }
    }
    if tn == "__Query" {
        match name {
            "state" | "data" | "error" => {
                return match __ht_query_cell(recv, name) { Some(c) => c.borrow().clone(), None => V::Null };
            }
            "reload" => {
                let method = __ht_field_get(recv, "method").map(|v| __as_str(&v)).unwrap_or_else(|| "GET".to_string());
                let url = __ht_field_get(recv, "url").map(|v| __as_str(&v)).unwrap_or_default();
                let body = __ht_field_get(recv, "body").map(|v| __as_str(&v)).unwrap_or_default();
                let is_json = __ht_field_get(recv, "is_json").map(|v| __truthy(&v)).unwrap_or(false);
                __ht_query_set(recv, "state", V::Str("loading".to_string()));
                __ht_query_do_fetch(recv, &method, &url, is_json, &body);
                return V::Null;
            }
            _ => {}
        }
    }
    if tn == "__Effect" && name == "stop" { return V::Null; }
    if name == "map" {
        let vn = __variant_name(recv);
        if vn == "Some" || vn == "Ok" { return __variant(&vn, vec![__call_value(&arg(0), vec![__variant_arg0(recv)])]); }
        if vn == "None" || vn == "Err" { return recv.clone(); }
    }
    match name {
        "len" | "count" => V::Int(__len(recv, line)),
        "is_empty" => V::Bool(__len(recv, line) == 0),
        "push" => {
            match recv {
                V::Arr(a) => { a.borrow_mut().push(arg(0)); V::Null }
                _ => __trap("push on a non-Vec value", line),
            }
        }
        "pop" => match recv {
            V::Arr(a) => match a.borrow_mut().pop() { Some(v) => __opt_some(v), None => __opt_none() },
            _ => __trap("pop on a non-Vec value", line),
        },
        "reserve" => {
            let n = __as_i64(&arg(0), line);
            if n < 0 { __trap("reserve() expects a non-negative capacity", line); }
            if n > 100_000_000 { __trap("reserve() capacity is too large", line); }
            match recv {
                V::Arr(a) => { let mut items = a.borrow_mut(); let cur = items.len() as i64; if cur < n { items.reserve((n - cur) as usize); } V::Null }
                V::Map(m) => { let mut items = m.borrow_mut(); let cur = items.len() as i64; if cur < n { items.reserve((n - cur) as usize); } V::Null }
                _ => __trap("reserve() on a non-collection value", line),
            }
        }
        "capacity" => match recv {
            V::Arr(a) => V::Int(a.borrow().capacity() as i64),
            V::Map(m) => V::Int(m.borrow().capacity() as i64),
            V::Str(s) => V::Int(s.capacity() as i64),
            _ => __trap("capacity() on a value with no capacity", line),
        },
        "shrink_to_fit" => match recv {
            V::Arr(a) => { a.borrow_mut().shrink_to_fit(); V::Null }
            V::Map(m) => { m.borrow_mut().shrink_to_fit(); V::Null }
            _ => __trap("shrink_to_fit() on a non-collection value", line),
        },
        "clear" => match recv {
            V::Arr(a) => { a.borrow_mut().clear(); V::Null }
            V::Map(m) => { m.borrow_mut().clear(); V::Null }
            _ => __trap("clear() on a non-collection value", line),
        },
        "insert" => match recv {
            V::Arr(a) => {
                let i = __as_i64(&arg(0), line);
                let mut items = a.borrow_mut();
                if i < 0 || i as usize > items.len() { __trap("insert index out of bounds", line); }
                items.insert(i as usize, arg(1));
                V::Null
            }
            _ => __trap("insert on a non-Vec value", line),
        },
        "get" => {
            let i = __as_i64(&arg(0), line);
            match recv {
                V::Arr(a) => { let items = a.borrow(); if i >= 0 && (i as usize) < items.len() { __opt_some(items[i as usize].clone()) } else { __opt_none() } }
                V::Str(s) => { let chars: Vec<char> = s.chars().collect(); if i >= 0 && (i as usize) < chars.len() { __opt_some(V::Str(chars[i as usize].to_string())) } else { __opt_none() } }
                _ => __opt_none(),
            }
        }
        "first" => match recv { V::Arr(a) => match a.borrow().get(0).cloned() { Some(v) => __opt_some(v), None => __opt_none() }, _ => __opt_none() },
        "last" => match recv { V::Arr(a) => match a.borrow().last().cloned() { Some(v) => __opt_some(v), None => __opt_none() }, _ => __opt_none() },
        "iter" | "into_iter" | "cloned" | "copied" | "collect" | "to_vec" | "as_slice" => match recv {
            V::Arr(a) => __arrv(a.borrow().clone()),
            _ => recv.clone(),
        },
        "chars" => match recv { V::Str(s) => __arrv(s.chars().map(|c| V::Str(c.to_string())).collect()), _ => __trap("chars() on a non-string", line) },
        "split" => match recv {
            V::Str(s) => {
                let sep = __disp(&arg(0));
                if sep.is_empty() { __arrv(s.chars().map(|c| V::Str(c.to_string())).collect()) }
                else { __arrv(s.split(&sep).map(|p| V::Str(p.to_string())).collect()) }
            }
            _ => __trap("split on a non-string", line),
        },
        "split_whitespace" => match recv { V::Str(s) => __arrv(s.split_whitespace().map(|p| V::Str(p.to_string())).collect()), _ => __trap("split_whitespace on a non-string", line) },
        "lines" => match recv { V::Str(s) => __arrv(s.lines().map(|p| V::Str(p.to_string())).collect()), _ => __trap("lines on a non-string", line) },
        "trim" => match recv { V::Str(s) => V::Str(s.trim().to_string()), _ => V::Str(__disp(recv).trim().to_string()) },
        "trim_start" => match recv { V::Str(s) => V::Str(s.trim_start().to_string()), _ => V::Str(__disp(recv).trim_start().to_string()) },
        "trim_end" => match recv { V::Str(s) => V::Str(s.trim_end().to_string()), _ => V::Str(__disp(recv).trim_end().to_string()) },
        "to_lowercase" => match recv { V::Str(s) => V::Str(s.to_lowercase()), _ => V::Str(__disp(recv).to_lowercase()) },
        "to_uppercase" => match recv { V::Str(s) => V::Str(s.to_uppercase()), _ => V::Str(__disp(recv).to_uppercase()) },
        "contains" => match recv {
            V::Arr(a) => V::Bool(a.borrow().iter().any(|x| __eq(x, &arg(0)))),
            V::Str(s) => V::Bool(s.contains(&__disp(&arg(0)))),
            _ => V::Bool(false),
        },
        "starts_with" => match recv { V::Str(s) => V::Bool(s.starts_with(&__disp(&arg(0)))), _ => V::Bool(false) },
        "ends_with" => match recv { V::Str(s) => V::Bool(s.ends_with(&__disp(&arg(0)))), _ => V::Bool(false) },
        "replace" => match recv { V::Str(s) => V::Str(s.replace(&__disp(&arg(0)), &__disp(&arg(1)))), _ => __trap("replace on a non-string", line) },
        "repeat" => {
            let n = __as_i64(&arg(0), line);
            if n < 0 { __trap("repeat count must be non-negative", line); }
            match recv {
                V::Str(s) => V::Str(s.repeat(n as usize)),
                V::Arr(a) => {
                    let items = a.borrow().clone();
                    let mut out: Vec<V> = vec![];
                    for _ in 0..n { for it in &items { out.push(__shallow_clone(it)); } }
                    __arrv(out)
                }
                _ => __trap("repeat() on an unsupported value", line),
            }
        }
        "is_alphabetic" => match recv { V::Str(s) => V::Bool(!s.is_empty() && s.chars().all(|c| c.is_alphabetic())), _ => V::Bool(false) },
        "is_numeric" => match recv { V::Str(s) => V::Bool(!s.is_empty() && s.chars().all(|c| c.is_ascii_digit())), _ => V::Bool(false) },
        "is_whitespace" => match recv { V::Str(s) => V::Bool(!s.is_empty() && s.chars().all(|c| c.is_whitespace())), _ => V::Bool(false) },
        "is_ascii_alphabetic" => match recv { V::Str(s) => V::Bool(!s.is_empty() && s.bytes().all(|b| b.is_ascii_alphabetic())), _ => V::Bool(false) },
        "is_ascii_digit" => match recv { V::Str(s) => V::Bool(!s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())), _ => V::Bool(false) },
        "parse" => match recv {
            V::Str(s) => {
                let t = s.trim();
                if let Ok(n) = t.parse::<i64>() { __result_ok(V::Int(n)) }
                else if let Ok(f) = t.parse::<f64>() { if t.is_empty() { __result_err("cannot parse") } else { __result_ok(V::Float(f)) } }
                else { __result_err("cannot parse") }
            }
            _ => __result_err("parse on non-string"),
        },
        "join" => match recv {
            V::Arr(a) => { let sep = __disp(&arg(0)); V::Str(a.borrow().iter().map(__disp).collect::<Vec<String>>().join(&sep)) }
            _ => __trap("join on a non-Vec value", line),
        },
        "map" => {
            let items = __arr_snapshot(recv, line);
            let f = arg(0);
            __arrv(items.iter().map(|x| __call_value(&f, vec![x.clone()])).collect())
        }
        "filter" => {
            let items = __arr_snapshot(recv, line);
            let f = arg(0);
            __arrv(items.into_iter().filter(|x| __truthy(&__call_value(&f, vec![x.clone()]))).collect())
        }
        "fold" => {
            let items = __arr_snapshot(recv, line);
            let mut acc = arg(0);
            let f = arg(1);
            for x in items { acc = __call_value(&f, vec![acc, x]); }
            acc
        }
        "reduce" => {
            let items = __arr_snapshot(recv, line);
            if items.is_empty() { __trap("reduce of an empty collection", line); }
            let f = arg(0);
            let mut acc = items[0].clone();
            for x in items.into_iter().skip(1) { acc = __call_value(&f, vec![acc, x]); }
            acc
        }
        "sum" => {
            let items = __arr_snapshot(recv, line);
            if items.iter().any(|x| matches!(x, V::Float(_))) {
                V::Float(items.iter().map(__as_f64).sum())
            } else {
                let mut total: i64 = 0;
                for x in &items { if let V::Int(i) = x { total = total.wrapping_add(*i); } }
                V::Int(total)
            }
        }
        "find" => {
            let items = __arr_snapshot(recv, line);
            let f = arg(0);
            match items.into_iter().find(|x| __truthy(&__call_value(&f, vec![x.clone()]))) {
                Some(v) => __opt_some(v),
                None => __opt_none(),
            }
        }
        "any" => {
            let items = __arr_snapshot(recv, line);
            let f = arg(0);
            V::Bool(items.iter().any(|x| __truthy(&__call_value(&f, vec![x.clone()]))))
        }
        "all" => {
            let items = __arr_snapshot(recv, line);
            let f = arg(0);
            V::Bool(items.iter().all(|x| __truthy(&__call_value(&f, vec![x.clone()]))))
        }
        "min" | "max" => {
            if let V::Arr(_) = recv {
                let items = __arr_snapshot(recv, line);
                if items.is_empty() { __opt_none() } else {
                    let mut best = items[0].clone();
                    for x in items.into_iter().skip(1) {
                        let c = __cmp_val(&x, &best);
                        if (name == "min" && c < 0) || (name == "max" && c > 0) { best = x; }
                    }
                    best
                }
            } else if matches!(recv, V::Int(_)) {
                let y = __as_i64(&arg(0), line);
                let x = __as_i64(recv, line);
                V::Int(if name == "min" { x.min(y) } else { x.max(y) })
            } else {
                let x = __as_f64(recv); let y = __as_f64(&arg(0));
                V::Float(if name == "min" { x.min(y) } else { x.max(y) })
            }
        }
        "min_by" | "max_by" => {
            let items = __arr_snapshot(recv, line);
            if items.is_empty() { __opt_none() } else {
                let f = arg(0);
                let mut best = items[0].clone();
                for x in items.into_iter().skip(1) {
                    let c = __cmp_from_call(&__call_value(&f, vec![x.clone(), best.clone()]));
                    if (name == "min_by" && c < 0) || (name == "max_by" && c > 0) { best = x; }
                }
                best
            }
        }
        "dedup" => match recv {
            V::Arr(a) => {
                let mut items = a.borrow_mut();
                let mut w = 0usize;
                let mut i = 0usize;
                while i < items.len() {
                    if i == 0 || !__eq(&items[i].clone(), &items[w - 1].clone()) { items[w] = items[i].clone(); w += 1; }
                    i += 1;
                }
                items.truncate(w);
                V::Null
            }
            _ => __trap("dedup on a non-Vec value", line),
        },
        "bytes" => match recv {
            V::Str(s) => __arrv(s.as_bytes().iter().map(|b| V::Int(*b as i64)).collect()),
            V::Arr(_) => recv.clone(),
            _ => __trap("bytes() on an unsupported value", line),
        },
        "sort" => match recv {
            V::Arr(a) => { let mut items = a.borrow().clone(); items.sort_by(|x, y| __cmp_val(x, y).cmp(&0)); *a.borrow_mut() = items; V::Null }
            _ => __trap("sort on a non-Vec value", line),
        },
        "sort_by" => match recv {
            V::Arr(a) => {
                let f = arg(0);
                let mut items = a.borrow().clone();
                items.sort_by(|x, y| __cmp_from_call(&__call_value(&f, vec![x.clone(), y.clone()])).cmp(&0));
                *a.borrow_mut() = items;
                V::Null
            }
            _ => __trap("sort_by on a non-Vec value", line),
        },
        "sort_by_key" => match recv {
            V::Arr(a) => {
                let f = arg(0);
                let mut keyed: Vec<(V, V)> = a.borrow().iter().map(|x| (__call_value(&f, vec![x.clone()]), x.clone())).collect();
                keyed.sort_by(|p, q| __cmp_val(&p.0, &q.0).cmp(&0));
                *a.borrow_mut() = keyed.into_iter().map(|(_, v)| v).collect();
                V::Null
            }
            _ => __trap("sort_by_key on a non-Vec value", line),
        },
        "reverse" => match recv { V::Arr(a) => { a.borrow_mut().reverse(); V::Null } _ => __trap("reverse on a non-Vec value", line) },
        "retain" => match recv {
            V::Arr(a) => {
                let f = arg(0);
                let items = a.borrow().clone();
                let kept: Vec<V> = items.into_iter().filter(|x| __truthy(&__call_value(&f, vec![x.clone()]))).collect();
                *a.borrow_mut() = kept;
                V::Null
            }
            _ => __trap("retain on a non-Vec value", line),
        },
        "enumerate" => match recv {
            V::Arr(a) => __arrv(a.borrow().iter().enumerate().map(|(i, x)| __arrv(vec![V::Int(i as i64), x.clone()])).collect()),
            _ => __trap("enumerate on a non-Vec value", line),
        },
        "zip" => match recv {
            V::Arr(a) => match &arg(0) {
                V::Arr(b) => {
                    let xs = a.borrow().clone();
                    let ys = b.borrow().clone();
                    let n = xs.len().min(ys.len());
                    __arrv((0..n).map(|i| __arrv(vec![xs[i].clone(), ys[i].clone()])).collect())
                }
                _ => __trap("zip expects two collections", line),
            },
            _ => __trap("zip expects two collections", line),
        },
        "abs" => match recv { V::Int(i) => V::Int(i.wrapping_abs()), V::Float(f) => V::Float(f.abs()), _ => __trap("abs on a non-number", line) },
        "sqrt" => V::Float(__as_f64(recv).sqrt()),
        "floor" => V::Float(__as_f64(recv).floor()),
        "ceil" => V::Float(__as_f64(recv).ceil()),
        "round" => V::Float(__as_f64(recv).round()),
        "trunc" => V::Float(__as_f64(recv).trunc()),
        "fract" => { let x = __as_f64(recv); V::Float(x - x.trunc()) }
        "sin" => V::Float(__as_f64(recv).sin()),
        "cos" => V::Float(__as_f64(recv).cos()),
        "tan" => V::Float(__as_f64(recv).tan()),
        "ln" => V::Float(__as_f64(recv).ln()),
        "log2" => V::Float(__as_f64(recv).log2()),
        "log10" => V::Float(__as_f64(recv).log10()),
        "exp" => V::Float(__as_f64(recv).exp()),
        "powi" => match recv {
            V::Int(i) => { let e = __as_i64(&arg(0), line); if e < 0 || e > u32::MAX as i64 { __trap("powi exponent out of range", line); } V::Int(i.wrapping_pow(e as u32)) }
            _ => V::Float(__as_f64(recv).powi(__as_i64(&arg(0), line) as i32)),
        },
        "powf" | "pow" => V::Float(__as_f64(recv).powf(__as_f64(&arg(0)))),
        "signum" => match recv { V::Int(i) => V::Int(i.signum()), _ => V::Float(__as_f64(recv).signum()) },
        "clamp" => {
            let lo = __as_f64(&arg(0)); let hi = __as_f64(&arg(1)); let x = __as_f64(recv);
            if matches!(recv, V::Int(_)) && matches!(arg(0), V::Int(_)) && matches!(arg(1), V::Int(_)) {
                let (xi, lo_i, hi_i) = (__as_i64(recv, line), __as_i64(&arg(0), line), __as_i64(&arg(1), line));
                V::Int(hi_i.min(lo_i.max(xi)))
            } else { V::Float(hi.min(lo.max(x))) }
        }
        "is_nan" => V::Bool(matches!(recv, V::Float(f) if f.is_nan())),
        "is_infinite" => V::Bool(matches!(recv, V::Float(f) if f.is_infinite())),
        "is_finite" => V::Bool(matches!(recv, V::Float(f) if f.is_finite())),
        "gcd" => {
            let mut a = __as_i64(recv, line).unsigned_abs();
            let mut b = __as_i64(&arg(0), line).unsigned_abs();
            while b != 0 { let t = a % b; a = b; b = t; }
            V::Int(a as i64)
        }
        "lcm" => {
            let a = __as_i64(recv, line).unsigned_abs();
            let b = __as_i64(&arg(0), line).unsigned_abs();
            if a == 0 || b == 0 { V::Int(0) } else {
                let (mut x, mut y) = (a, b);
                while y != 0 { let t = x % y; x = y; y = t; }
                V::Int(((a / x) * b) as i64)
            }
        }
        "rem_euclid" => { let y = __as_i64(&arg(0), line); if y == 0 { __trap("remainder by zero", line); } V::Int(__as_i64(recv, line).rem_euclid(y)) }
        "div_euclid" => { let y = __as_i64(&arg(0), line); if y == 0 { __trap("division by zero", line); } V::Int(__as_i64(recv, line).div_euclid(y)) }
        "wrapping_add" => match (recv, &arg(0)) { (V::Int(x), V::Int(y)) => V::Int(x.wrapping_add(*y)), _ => V::Float(__as_f64(recv) + __as_f64(&arg(0))) },
        "wrapping_sub" => match (recv, &arg(0)) { (V::Int(x), V::Int(y)) => V::Int(x.wrapping_sub(*y)), _ => V::Float(__as_f64(recv) - __as_f64(&arg(0))) },
        "wrapping_mul" => match (recv, &arg(0)) { (V::Int(x), V::Int(y)) => V::Int(x.wrapping_mul(*y)), _ => V::Float(__as_f64(recv) * __as_f64(&arg(0))) },
        "wrapping_div" => { let y = __as_i64(&arg(0), line); if y == 0 { __trap("division by zero", line); } match recv { V::Int(x) => V::Int(x.wrapping_div(y)), _ => V::Float(__as_f64(recv) / __as_f64(&arg(0))) } }
        "wrapping_rem" => { let y = __as_i64(&arg(0), line); if y == 0 { __trap("remainder by zero", line); } match recv { V::Int(x) => V::Int(x.wrapping_rem(y)), _ => V::Float(__as_f64(recv) % __as_f64(&arg(0))) } }
        "wrapping_neg" => match recv { V::Int(i) => V::Int(i.wrapping_neg()), V::Float(f) => V::Float(-f), _ => recv.clone() },
        "saturating_add" => match (recv, &arg(0)) { (V::Int(x), V::Int(y)) => V::Int(x.saturating_add(*y)), _ => V::Float(__as_f64(recv) + __as_f64(&arg(0))) },
        "saturating_sub" => match (recv, &arg(0)) { (V::Int(x), V::Int(y)) => V::Int(x.saturating_sub(*y)), _ => V::Float(__as_f64(recv) - __as_f64(&arg(0))) },
        "saturating_mul" => match (recv, &arg(0)) { (V::Int(x), V::Int(y)) => V::Int(x.saturating_mul(*y)), _ => V::Float(__as_f64(recv) * __as_f64(&arg(0))) },
        "saturating_div" => { let y = __as_i64(&arg(0), line); if y == 0 { __trap("division by zero", line); } match recv { V::Int(x) => V::Int(x.saturating_div(y)), _ => V::Float(__as_f64(recv) / __as_f64(&arg(0))) } }
        "saturating_neg" => match recv { V::Int(i) => V::Int(i.saturating_neg()), V::Float(f) => V::Float(-f), _ => recv.clone() },
        "cmp" | "partial_cmp" => V::Int(__cmp_val(recv, &arg(0))),
        "to_string" => V::Str(__disp(recv)),
        "as_str" => match recv { V::Str(s) => V::Str(s.clone()), _ => V::Str(__disp(recv)) },
        "clone" | "to_owned" => __shallow_clone(recv),
        "is_some" => V::Bool(__variant_name(recv) == "Some"),
        "is_none" => V::Bool(__variant_name(recv) == "None"),
        "is_ok" => V::Bool(__variant_name(recv) == "Ok"),
        "is_err" => V::Bool(__variant_name(recv) == "Err"),
        "unwrap" => {
            let vn = __variant_name(recv);
            if vn == "Some" || vn == "Ok" { __variant_arg0(recv) }
            else if vn == "None" { __trap("called Option::unwrap() on a None value", line) }
            else if vn == "Err" { __trap(&format!("called Result::unwrap() on an Err value: {}", __disp(&__variant_arg0(recv))), line) }
            else { recv.clone() }
        }
        "expect" => {
            let vn = __variant_name(recv);
            if vn == "Some" || vn == "Ok" { __variant_arg0(recv) } else { __trap(&__disp(&arg(0)), line) }
        }
        "unwrap_or" => {
            let vn = __variant_name(recv);
            if vn == "Some" || vn == "Ok" { __variant_arg0(recv) }
            else if vn == "None" || vn == "Err" { arg(0) }
            else { recv.clone() }
        }
        "unwrap_or_else" => {
            let vn = __variant_name(recv);
            if vn == "Some" || vn == "Ok" { __variant_arg0(recv) }
            else { __call_value(&arg(0), vec![__variant_arg0(recv)]) }
        }
        "ok" => {
            let vn = __variant_name(recv);
            if vn == "Ok" { __opt_some(__variant_arg0(recv)) }
            else if vn == "Err" { __opt_none() }
            else { recv.clone() }
        }
        "and_then_variant" => recv.clone(),
        "and_then" => {
            let vn = __variant_name(recv);
            if vn == "Some" || vn == "Ok" { __call_value(&arg(0), vec![__variant_arg0(recv)]) }
            else { recv.clone() }
        }
        "flatten" => {
            let vn = __variant_name(recv);
            let inner = __variant_arg0(recv);
            if (vn == "Some" || vn == "Ok") && matches!(&inner, V::Obj(o) if o.borrow().variant) { inner } else { recv.clone() }
        }
        "get_or_insert" => recv.clone(),
        _ => __trap(&format!("no method named {} found for value {}", name, __disp(recv)), line),
    }
}
fn __call_value(cal: &V, args: Vec<V>) -> V {
    match cal {
        V::Closure(c) => {
            let (id, caps) = (c.id, c.caps.clone());
            __ht_call(id, args, caps)
        }
        _ => __trap("attempt to call a non-function value", 0),
    }
}
`;

import { FOREIGN, foreignCommands } from "./foreign.ts";
import { fitTarget, lowerMutRefs, narrowInt } from "./lower.ts";
import { INT_RANGES, typeStr, baseType, family, typeArgsOf } from "./checker.ts";

const sanitize = (s: string) => s.replace(/[^A-Za-z0-9_]/g, "_");
const ind = (lines: string[], n: number) => lines.map((l) => (l.length ? "  ".repeat(n) + l : l));
const rustStr = (s: string): string => {
  let out = '"';
  for (const c of s) {
    if (c === '"') out += '\\"';
    else if (c === "\\") out += "\\\\";
    else if (c === "\n") out += "\\n";
    else if (c === "\r") out += "\\r";
    else if (c === "\t") out += "\\t";
    else if (c.codePointAt(0)! < 0x20) out += `\\u{${c.codePointAt(0)!.toString(16)}}`;
    else out += c;
  }
  return out + '"';
};

function collectPatternNamesR(pat: any, bound: Set<string>, cb: (n: string, mut: boolean) => void) {
  if (!pat) return;
  switch (pat.k) {
    case "pname": bound.add(pat.name); cb(pat.name, !!pat.mut); break;
    case "pname_or_variant": bound.add(pat.name); cb(pat.name, false); break;
    case "ptuple": pat.elems.forEach((e: any) => collectPatternNamesR(e, bound, cb)); break;
    case "pref": collectPatternNamesR(pat.inner, bound, cb); break;
    case "pvariant": (pat.args ?? []).forEach((e: any) => collectPatternNamesR(e, bound, cb)); break;
    case "pstruct": pat.fields.forEach((f: any) => collectPatternNamesR(f.pat, bound, cb)); break;
    default: break;
  }
}

function computeCellVarsR(node: any): Set<string> {
  let hasClosure = false;
  {
    const stack: any[] = [node.body];
    while (stack.length && !hasClosure) {
      const x = stack.pop();
      if (Array.isArray(x)) { for (const y of x) stack.push(y); continue; }
      if (!x || typeof x !== "object") continue;
      if (x.k === "closure") { hasClosure = true; break; }
      for (const k in x) {
        if (k === "_sig" || k === "sp") continue;
        const v = x[k];
        if (v && typeof v === "object") stack.push(v);
      }
    }
    if (!hasClosure) return new Set();
  }
  const mutNames = new Set<string>();
  const assigned = new Set<string>();
  const closureRefs = new Set<string>();
  const walk = (x: any, inClosure: boolean, bound: Set<string>) => {
    if (!x || typeof x !== "object") return;
    if (Array.isArray(x)) { x.forEach((y) => walk(y, inClosure, bound)); return; }
    if (x.k === "let" && x.pat) collectPatternNamesR(x.pat, bound, (n, mut) => { if (mut) mutNames.add(n); });
    if (x.k === "assign" && x.target?.k === "name") assigned.add(x.target.name);
    if (x.k === "closure") {
      for (const p of x.params ?? []) if (p.name) bound.add(p.name);
      if (x.body) walk(x.body, true, new Set(bound));
      return;
    }
    if (x.k === "name" && inClosure) closureRefs.add(x.name);
    if (x.k === "assign" && x.target?.k === "name" && inClosure) closureRefs.add(x.target.name);
    for (const k in x) {
      if (k === "sp" || k === "_ty" || k === "_sig") continue;
      const v = x[k];
      if (Array.isArray(v)) v.forEach((y) => walk(y, inClosure, bound));
      else if (v && typeof v === "object") walk(v, inClosure, bound);
    }
  };
  const bound = new Set<string>();
  for (const p of node.params ?? []) { if (p.mut && p.name) mutNames.add(p.name); if (p.name) bound.add(p.name); }
  walk(node.body, false, bound);
  const cells = new Set<string>();
  for (const n of closureRefs) if (mutNames.has(n) || assigned.has(n)) cells.add(n);
  return cells;
}

/** How a scalar is held in native code: i64, f64 or bool. Everything else is a boxed `V`. */
type Rep = "i" | "f" | "b";
const REP_TYPE: Record<Rep, string> = { i: "i64", f: "f64", b: "bool" };
const boxed = (code: string, rep: Rep | null | undefined) =>
  rep === "i" ? `V::Int(${code})` : rep === "f" ? `V::Float(${code})` : rep === "b" ? `V::Bool(${code})` : code;
const unboxed = (ref: string, rep: Rep, line: number) =>
  rep === "i" ? `__as_i64(${ref}, ${line})` : rep === "f" ? `__as_f64(${ref})` : `__truthy(${ref})`;
const scalarRep = (ty: unknown): Rep | null => {
  if (typeof ty !== "string" || ty.startsWith("&mut")) return null; // `&mut` scalars are lowered to cells
  const f = family(ty.replace(/^&/, ""));
  return f === "int" ? "i" : f === "float" ? "f" : f === "bool" ? "b" : null;
};
const isVecTy = (ty: unknown) => typeof ty === "string" && /^(&mut\s+|&)?(Vec<|\[)/.test(ty);

/** `vec` marks a local array held as a native `Vec` of that scalar. */
interface RVar { rust: string; cell: boolean; ty: string; rep?: Rep | null; vec?: Rep | null }
interface RCap { kind: string; idx: number; rust: string; cell: boolean; rep?: Rep | null }
interface RFnCtx {
  node: any; rustName: string; topName: string | null;
  selfTail: boolean; fnLabel: string | null;
  frames: Map<string, RVar>[];
  captures: RCap[]; capMap: Map<string, number>;
  cellVars: Set<string>; paramVars: RVar[];
  ret?: Rep | null;
  vecs?: Set<any>;
}
interface RLoop { label: string; resValue: boolean; incVar?: string }
type Resolved = { kind: "local"; rust: string; cell: boolean; ty: string; rep?: Rep | null; vec?: Rep | null } | { kind: "cap"; idx: number; cell: boolean };

export interface RustTranspileOptions { ssrServe?: { title: string; port: number } }

// Split an emitted Rust program into prelude + program body (null if no marker).
export function splitRustPrelude(rs: string): { prelude: string; program: string } | null {
  const cut = "\n" + RUST_PRELUDE_MARKER + "\n";
  const i = rs.indexOf(cut);
  if (i < 0) return null;
  return { prelude: rs.slice(0, i), program: rs.slice(i + cut.length) };
}

// Turn the prelude into a library crate source: every top-level item is public
// so a program crate can `use ht_prelude::*;`.
export function rustPreludeLibrarySource(prelude: string): string {
  const lines = prelude.split("\n").map((ln) =>
    /^(fn|struct|enum|const|static|type|use|trait|mod) /.test(ln) ? "pub " + ln : ln,
  );
  return ["#![allow(warnings)]", ...lines].join("\n") + "\n";
}

// Program crate source that links against the precompiled prelude rlib.
export function rustProgramSource(program: string): string {
  return "#![allow(warnings)]\nextern crate ht_prelude;\nuse ht_prelude::*;\n\n" + program;
}
export function transpileRust(program: any, checker: any, opts?: RustTranspileOptions): string {
  return new RustTranspiler(program, checker, opts ?? {}).emit();
}

class RustTranspiler {
  fnCtxs: RFnCtx[] = [];
  loops: RLoop[] = [];
  uid = 0; tmp = 0; lbl = 0;
  fnByNode = new Map<any, string>();
  fnByQualified = new Map<string, string>();
  fnByBare = new Map<string, string>();
  bareCounts = new Map<string, number>();
  fnList: { node: any; rustName: string; qualified: string; owner: string; kind: string }[] = [];
  closureIds = new Map<any, number>();
  closureFns = new Map<number, string>();
  mainRust: string | null = null;
  mainParams = 0;

  constructor(public program: any, public checker: any, public opts: RustTranspileOptions = {}) {
    this.collectFns(program.items ?? []);
  }

  collectFns(items: any[]) {
    const visit = (list: any[]) => {
      for (const item of list) {
        if (item.k === "fn" && item.body) {
          const ns = (item as any)._ns as string | undefined;
          if (ns) this.regFn(item, ns, `${ns}::${item.name}`, "fn");
          else this.regFn(item, "", item.name, "fn");
        } else if (item.k === "impl") {
          const owner = baseType(typeStr(item.forType));
          for (const sub of item.items) if (sub.k === "fn" && sub.body) this.regFn(sub, owner, `${owner}::${sub.name}`, "method");
        } else if (item.k === "trait") {
          for (const sub of item.items) if (sub.k === "fn" && sub.body) this.regFn(sub, item.name, `${item.name}::${sub.name}`, "trait");
        } else if (item.k === "mod" && item.inline) visit(item.inline);
      }
    };
    visit(items);
  }

  regFn(node: any, owner: string, qualified: string, kind: string) {
    const rustName = owner ? `h_${sanitize(owner)}_${sanitize(node.name)}` : `h_${sanitize(node.name)}`;
    this.fnByNode.set(node, rustName);
    this.fnByQualified.set(qualified, rustName);
    this.fnByBare.set(node.name, rustName);
    this.bareCounts.set(node.name, (this.bareCounts.get(node.name) ?? 0) + 1);
    this.fnList.push({ node, rustName, qualified, owner, kind });
    if (!owner && node.name === "main") { this.mainRust = rustName; this.mainParams = (node.params ?? []).length; }
    if (kind === "fn" && owner && qualified.includes("::") && node.name === "main") {
      // namespaced main is not the entry main
    }
  }

  emit(): string {
    lowerMutRefs(this.program, this.checker);
    const parts: string[] = [RUST_PRELUDE.trimEnd(), RUST_PRELUDE_MARKER];
    for (const f of this.fnList) parts.push(this.genFn(f.node, f.rustName, f.owner));
    const closureIds = [...this.closureFns.keys()].sort((a, b) => a - b);
    for (const id of closureIds) parts.push(this.closureFns.get(id)!);
    parts.push(this.genDispatch());
    parts.push(this.genCallFn());
    if (this.mainRust) {
      const callArgs = this.mainParams > 0 ? "vec![__args_v()]" : "vec![]";
      const install = "__ht_install(__dispatch_method, __call_fn); ";
      if (this.opts.ssrServe) {
        parts.push(`fn main() { ${install}${this.mainRust}(${callArgs}, vec![]); __ht_serve_ssr(${this.opts.ssrServe.port}, ${JSON.stringify(this.opts.ssrServe.title)}); }`);
      } else {
        parts.push(`fn main() { ${install}${this.mainRust}(${callArgs}, vec![]); }`);
      }
    }
    return parts.join("\n\n") + "\n";
  }

  temp(): string { return `__t${this.tmp++}`; }
  label(): string { return `__loop${this.lbl++}`; }
  get ctx(): RFnCtx { return this.fnCtxs[this.fnCtxs.length - 1]; }

  declareVar(name: string, cell: boolean, ty = "unknown", rep: Rep | null = null): RVar {
    const rust = `v_${sanitize(name)}_${this.uid++}`;
    const desc: RVar = { rust, cell, ty, rep };
    this.ctx.frames[this.ctx.frames.length - 1].set(name, desc);
    return desc;
  }

  resolveInCtx(ci: number, name: string): Resolved | null {
    const ctx = this.fnCtxs[ci];
    for (let i = ctx.frames.length - 1; i >= 0; i--) {
      const v = ctx.frames[i].get(name);
      if (v) return { kind: "local", rust: v.rust, cell: v.cell, ty: v.ty, rep: v.rep, vec: v.vec };
    }
    if (ci === 0) return null;
    const sub = this.resolveInCtx(ci - 1, name);
    if (!sub) return null;
    let cap: RCap;
    let key: string;
    if (sub.kind === "local") {
      cap = { kind: sub.cell ? "cell-local" : "local", idx: -1, rust: sub.rust, cell: sub.cell, rep: sub.rep };
      key = `${cap.kind}:${sub.rust}`;
    } else {
      cap = { kind: sub.cell ? "cell-up" : "up", idx: sub.idx, rust: "", cell: sub.cell };
      key = `${cap.kind}:${sub.idx}`;
    }
    let idx = ctx.capMap.get(key);
    if (idx === undefined) {
      idx = ctx.captures.length;
      ctx.capMap.set(key, idx);
      ctx.captures.push(cap);
    }
    return { kind: "cap", idx, cell: sub.cell };
  }

  resolve(name: string): Resolved | null {
    return this.resolveInCtx(this.fnCtxs.length - 1, name);
  }

  loadName(name: string): string | null {
    const r = this.resolve(name);
    if (!r) return null;
    if (r.kind === "local") return r.cell ? `(*${r.rust}.borrow()).clone()` : r.vec ? `__arrv(${r.rust}.iter().map(|x| ${boxed("*x", r.vec)}).collect())` : r.rep ? boxed(r.rust, r.rep) : `${r.rust}.clone()`;
    return r.cell ? `__cap_cell_get(&caps, ${r.idx})` : `caps[${r.idx}].clone()`;
  }

  isSelfCallNode(e: any): boolean {
    const ctx = this.ctx;
    if (!ctx || !e) return false;
    if (e.k === "call") {
      if (e._sig?.node === ctx.node) return true;
      if (ctx.topName && e.f?.k === "name" && e.f.name === ctx.topName) return true;
      return false;
    }
    if (e.k === "method") return e._sig?.node === ctx.node;
    return false;
  }

  scanSelfTail(x: any, tail: boolean, fnNode: any, topName: string | null): boolean {
    if (!x || typeof x !== "object") return false;
    if (Array.isArray(x)) return x.some((y) => this.scanSelfTail(y, false, fnNode, topName));
    if (x.k === "closure") return false;
    const selfCall = (e: any) => {
      if (!e) return false;
      if (e.k === "call") {
        if (e._sig?.node === fnNode) return true;
        if (topName && e.f?.k === "name" && e.f.name === topName) return true;
      }
      if (e.k === "method" && e._sig?.node === fnNode) return true;
      return false;
    };
    if (tail && selfCall(x)) return true;
    if (x.k === "return") return x.value ? selfCall(x.value) : false;
    if (x.k === "block") {
      for (const st of x.stmts ?? []) if (this.scanSelfTail(st, false, fnNode, topName)) return true;
      return x.tail ? this.scanSelfTail(x.tail, true, fnNode, topName) : false;
    }
    if (x.k === "if") return this.scanSelfTail(x.then, true, fnNode, topName) || (x.els ? this.scanSelfTail(x.els, true, fnNode, topName) : false);
    if (x.k === "match") return (x.arms ?? []).some((a: any) => this.scanSelfTail(a.body, true, fnNode, topName));
    for (const k in x) {
      if (k === "_sig" || k === "sp") continue;
      const v = x[k];
      if (v && typeof v === "object" && this.scanSelfTail(v, false, fnNode, topName)) return true;
    }
    return false;
  }

  bodyNeedsAsync(body: any): boolean {
    const stack: any[] = [body];
    while (stack.length) {
      const x = stack.pop();
      if (!x || typeof x !== "object") continue;
      if (Array.isArray(x)) { for (const y of x) stack.push(y); continue; }
      if (x.k === "await") return true;
      if (x.k === "closure" || x.k === "asyncblock") continue;
      for (const k in x) {
        if (k === "sp" || k.startsWith("_")) continue;
        const v = x[k];
        if (v && typeof v === "object") stack.push(v);
      }
    }
    return false;
  }

  genFn(node: any, rustName: string, owner: string): string {
    const savedCtxs = this.fnCtxs;
    const savedLoops = this.loops;
    this.fnCtxs = [];
    this.loops = [];
    const topName = owner ? null : node.name;
    const selfTail = this.scanSelfTail(node.body, false, node, topName);
    const fnLabel = selfTail ? `__fnloop${this.lbl++}` : null;
    const ctx: RFnCtx = {
      node, rustName, topName, selfTail, fnLabel,
      frames: [{ vars: new Map() } as any], captures: [], capMap: new Map(),
      cellVars: computeCellVarsR(node), paramVars: [],
    } as any;
    ctx.frames = [new Map<string, RVar>()];
    this.fnCtxs.push(ctx);
    const sig = this.nativeSig(node);
    ctx.ret = sig.ret;
    ctx.vecs = this.nativeVecs(node);
    const paramLines: string[] = [], decls: string[] = [];
    (node.params ?? []).forEach((p: any, i: number) => {
      const nm = p.selfKind ? "self" : p.name === "_" ? `_${i}` : p.name;
      const cell = ctx.cellVars.has(nm);
      const rust = `v_${sanitize(nm)}_${this.uid++}`;
      const rep = sig.params[i];
      const desc: RVar = { rust, cell, ty: p.ty ? typeStr(p.ty) : "unknown", rep: cell ? null : rep };
      ctx.frames[0].set(nm, desc);
      ctx.paramVars.push(desc);
      decls.push(`mut ${rust}: ${rep ? REP_TYPE[rep] : "V"}`);
      if (cell) paramLines.push(`let ${rust} = Rc::new(RefCell::new(${boxed(rust, rep)}));`);
    });
    const bodyLines = this.genBlock(node.body, selfTail ? "return" : "value", sig.ret);
    const lines: string[] = [];
    lines.push(`fn n${rustName}(${decls.join(", ")}) -> ${sig.ret ? REP_TYPE[sig.ret] : "V"} {`);
    lines.push(...ind(paramLines, 1));
    if (selfTail) {
      lines.push(`    '${fnLabel}: loop {`);
      lines.push(...ind(bodyLines, 2));
      lines.push(`        break;`);
      lines.push(`    }`);
      lines.push(`    ${this.noValue()}`);
    } else {
      lines.push(...ind(bodyLines, 1));
    }
    lines.push(`}`);
    // Uniform entry point for closures and dynamic dispatch.
    const args = sig.params.map((rep) => rep ? unboxed("&__a.next().unwrap_or(V::Null)", rep, node.sp?.line ?? 0) : "__a.next().unwrap_or(V::Null)");
    lines.push(`fn ${rustName}(args: Vec<V>, _caps: Vec<V>) -> V { let mut __a = args.into_iter(); ${boxed(`n${rustName}(${args.join(", ")})`, sig.ret)} }`);
    this.fnCtxs = savedCtxs;
    this.loops = savedLoops;
    return lines.join("\n");
  }

  // ---- unboxed scalars ----
  // The checker's types decide where an i64/f64/bool can live in a machine
  // register; whatever it cannot tell stays a boxed `V` as before.

  nativeSigs = new Map<any, { params: (Rep | null)[]; ret: Rep | null }>();
  nativeSig(node: any): { params: (Rep | null)[]; ret: Rep | null } {
    let sig = this.nativeSigs.get(node);
    if (!sig) {
      const rep = (ty: any) => (ty ? scalarRep(this.checker.resolveAlias(typeStr(ty))) : null);
      const generic = new Set<string>((node.generics ?? []).map((g: any) => (typeof g === "string" ? g : g.name)));
      const of = (ty: any) => (ty && generic.has(typeStr(ty)) ? null : rep(ty));
      const usesTry = (x: any): boolean => !!x && typeof x === "object" && (x.k === "try" || Object.keys(x).some((k) => k !== "sp" && k[0] !== "_" && usesTry(x[k])));
      sig = {
        params: (node.params ?? []).map((p: any) => (p.selfKind ? null : of(p.ty))),
        ret: usesTry(node.body) ? null : of(node.ret), // `?` returns the boxed error early
      };
      this.nativeSigs.set(node, sig);
    }
    return sig;
  }
  /** The scalar an array type holds, or null. */
  elemRep(ty: unknown): Rep | null {
    const m = typeof ty === "string" ? /^(?:Vec<(.*)>|\[([^;]*)(?:;.*)?\])$/.exec(ty) : null;
    return m ? scalarRep((m[1] ?? m[2]).trim()) : null;
  }
  isEmptyVecCall(e: any): boolean {
    return e?.k === "call" && e.f?.k === "path" && e.f.parts.length === 2 && e.f.parts[0] === "Vec" && e.f.parts[1] === "new";
  }
  /**
   * `let` statements whose array can be a native `Vec<i64|f64|bool>`: every use
   * of the variable indexes it, measures it, pushes to it, loops over it, prints
   * it or returns it. Anything that could alias it keeps the shared boxed form.
   */
  nativeVecs(node: any): Set<any> {
    const lets = new Map<string, any>(), declared = new Map<string, number>(), bad = new Set<string>();
    const target = (e: any): string | null => {
      while (e?.k === "ref" || (e?.k === "unary" && e.op === "*")) e = e.expr;
      return e?.k === "name" ? e.name : null;
    };
    const isInt = (e: any) => (e?.k === "lit" ? e.litKind === "int" : scalarRep(e?._ty) === "i");
    const walk = (x: any, closed: boolean): void => {
      if (!x || typeof x !== "object") return;
      if (Array.isArray(x)) { for (const y of x) walk(y, closed); return; }
      const go = (y: any) => walk(y, closed);
      switch (x.k) {
        case "name": bad.add(x.name); return;
        case "pname": case "pname_or_variant": declared.set(x.name, (declared.get(x.name) ?? 0) + 1); return;
        case "closure": case "asyncblock":
          for (const p of x.params ?? []) if (p.name) declared.set(p.name, (declared.get(p.name) ?? 0) + 1);
          walk(x.body, true); return;
        case "let": {
          go(x.pat); go(x.init);
          const i = x.init, name = x.pat?.k === "pname" || x.pat?.k === "pname_or_variant" ? x.pat.name : null;
          const fresh = i && (i.k === "arrayrepeat" || i.k === "array" || (i.k === "macro" && i.name === "vec") || this.isEmptyVecCall(i));
          if (name && fresh && !closed && this.elemRep(x._ty)) lets.set(name, x);
          return;
        }
      }
      if (!closed) {
        if (x.k === "index" && target(x.obj) !== null && scalarRep(x._ty) && isInt(x.idx)) { go(x.idx); return; }
        if (x.k === "assign" && x.op !== "=" && x.target?.k === "index" && scalarRep(x.target._ty) === "b") { const n = target(x.target.obj); if (n) bad.add(n); }
        if (x.k === "call" && x.f?.k === "name" && x.f.name === "len" && x.args?.length === 1 && target(x.args[0]) !== null) return;
        if (x.k === "method" && !x._sig?.node && target(x.obj) !== null) {
          if ((x.name === "len" || x.name === "is_empty") && !x.args?.length) return;
          if (x.name === "push" && x.args?.length === 1) { go(x.args[0]); return; }
        }
        if (x.k === "for" && target(x.iter) !== null) { go(x.pat); go(x.body); return; }
        if (x.k === "macro" && ["println", "print", "eprintln", "eprint", "format"].includes(x.name)) { for (const a of x.args ?? []) if (target(a) === null) go(a); return; }
        if (x.k === "return" && target(x.value) !== null) return;
      }
      for (const k in x) if (k !== "sp" && k[0] !== "_") go(x[k]);
    };
    for (const p of node.params ?? []) if (p.name) declared.set(p.name, 1);
    const body = node.body;
    if (body.k === "block") { walk(body.stmts, false); if (target(body.tail) === null) walk(body.tail, false); } else walk(body, false);
    return new Set([...lets].filter(([n]) => !bad.has(n) && declared.get(n) === 1).map(([, st]) => st));
  }
  nativeVec(e: any): RVar | null {
    while (e?.k === "ref" || (e?.k === "unary" && e.op === "*")) e = e.expr;
    const v = e?.k === "name" ? this.localVar(e.name) : null;
    return v?.vec ? v : null;
  }
  /** `let` of a native array. */
  genNativeVec(st: any): string[] {
    const rep = this.elemRep(st._ty)!, i = st.init, line = st.sp?.line ?? 0;
    let init: string;
    if (i.k === "arrayrepeat") init = `{ let __e = ${this.genAs(i.elem, rep)}; let __n = ${this.genAs(i.count, "i")}; vec![__e; __nat_len(__n, ${line})] }`;
    else init = `vec![${(i.k === "array" ? i.elems : i.k === "macro" ? i.args : []).map((x: any) => this.genAs(x, rep)).join(", ")}]`;
    const v = this.declareVar(st.pat.name, false, st._ty);
    v.vec = rep;
    return [`let mut ${v.rust}: Vec<${REP_TYPE[rep]}> = ${init};`];
  }
  /** Stands where a function or block has no value to give. */
  noValue(ret = this.ctx?.ret): string { return ret ? `__trap("missing return value", 0)` : `V::Null`; }

  builtinNames = new Map<string, boolean>();
  isBuiltin(name: string): boolean {
    let hit = this.builtinNames.get(name);
    if (hit === undefined) this.builtinNames.set(name, (hit = this.genBuiltin(name, { args: [] }, 0) !== null));
    return hit;
  }
  /** The user function a call goes to, when it can be called directly with unboxed arguments. */
  directCallee(e: any): any {
    const node = e._sig?.node;
    if (!node || !this.fnByNode.has(node)) return null;
    const args = e.k === "method" ? [e.obj, ...(e.args ?? [])] : e.args ?? [];
    if (args.length !== (node.params ?? []).length) return null;
    if (e.k === "method") return node;
    if (e.f?.k !== "name" && e.f?.k !== "path") return null;
    const last = e.f.k === "name" ? e.f.name : e.f.parts[e.f.parts.length - 1];
    if (["Some", "Ok", "Err", "None"].includes(last) || this.checker.structs.get(last)?.tupleFields) return null;
    if (e.f.k === "name" && (this.localVar(last) || this.fnCtxs.some((c) => c.frames.some((f) => f.has(last))) || this.isBuiltin(last))) return null;
    return node;
  }
  directCall(e: any, node: any): string {
    const sig = this.nativeSig(node);
    const args = e.k === "method" ? [e.obj, ...(e.args ?? [])] : e.args ?? [];
    return `n${this.fnByNode.get(node)}(${args.map((a: any, i: number) => this.genAs(a, sig.params[i])).join(", ")})`;
  }
  localVar(name: string): RVar | null {
    const frames = this.ctx?.frames ?? [];
    for (let i = frames.length - 1; i >= 0; i--) { const v = frames[i].get(name); if (v) return v; }
    return null;
  }

  /** The unboxed form `genRaw` can produce for `e`, or null when it is only available boxed. */
  repOf(e: any): Rep | null {
    if (!e) return null;
    switch (e.k) {
      case "lit": return e.litKind === "int" ? "i" : e.litKind === "float" ? "f" : e.litKind === "bool" ? "b" : null;
      case "name": return this.localVar(e.name)?.rep ?? null;
      case "ref": return this.repOf(e.expr);
      case "unary": {
        if (e.op === "*") return this.repOf(e.expr);
        if (e.op === "!") return "b";
        const r = this.valueRep(e.expr);
        return e.op === "~" ? (r === "i" ? "i" : null) : r === "i" || r === "f" ? r : null;
      }
      case "cast": return this.valueRep(e.expr) ? scalarRep(typeStr(e.ty)) : null;
      case "binary": {
        if (["&&", "||", "==", "!=", "<", "<=", ">", ">="].includes(e.op)) return "b";
        const l = this.valueRep(e.l), r = this.valueRep(e.r);
        if (!l || !r || l === "b" || r === "b") return null;
        if (l === "i" && r === "i") return "i";
        return ["+", "-", "*", "/", "%"].includes(e.op) ? "f" : null;
      }
      case "index": return this.nativeVec(e.obj)?.vec ?? (isVecTy(e.obj?._ty) && this.valueRep(e.idx) === "i" ? scalarRep(e._ty) : null);
      case "field": return ["old", "new", "now"].includes(e.name) ? null : scalarRep(e._ty);
      case "call": case "method": {
        const node = this.directCallee(e);
        if (node) return node.async ? null : this.nativeSig(node).ret;
        if (e.k === "method" && this.nativeVec(e.obj)) return e.name === "len" ? "i" : e.name === "is_empty" ? "b" : null;
        if (e.k === "call") return e.f?.k === "name" && e.f.name === "len" && (e.args ?? []).length === 1 && !this.localVar("len") ? "i" : null;
        if (e._sig?.node) return null;
        if (e.name === "len" && isVecTy(e.obj?._ty)) return "i";
        if (/^wrapping_(add|sub|mul)$/.test(e.name) && e.args.length === 1 && this.valueRep(e.obj) === "i" && this.valueRep(e.args[0]) === "i") return "i";
        return null;
      }
      case "if": return e.els ? scalarRep(e._ty) : null;
      case "block": return e.tail ? scalarRep(e._ty) : null;
      default: return null;
    }
  }
  /** How `e` may be read as a scalar, unboxing it if needed. */
  valueRep(e: any): Rep | null { return this.repOf(e) ?? scalarRep(e?._ty); }

  /** `e` as `rep`, or boxed when `rep` is null. */
  genAs(e: any, rep: Rep | null | undefined): string {
    if (!rep) return this.genExpr(e);
    const has = this.repOf(e);
    if (has === rep) return this.genRaw(e, rep);
    if (has === "i" && rep === "f") return `((${this.genRaw(e, has)}) as f64)`;
    if (has) return unboxed(`&${boxed(this.genRaw(e, has), has)}`, rep, e.sp?.line ?? 0);
    return unboxed(this.genRef(e), rep, e?.sp?.line ?? 0);
  }
  /** `&V` of an expression, without cloning when it is a plain variable. */
  genRef(e: any): string {
    let x = e;
    while (x?.k === "ref" || (x?.k === "unary" && x.op === "*")) x = x.expr;
    const v = x?.k === "name" ? this.localVar(x.name) : null;
    return v && !v.cell && !v.rep && !v.vec ? `&${v.rust}` : `&(${this.genExpr(e)})`;
  }
  fitRaw(ty: unknown, code: string): string {
    const narrow = narrowInt(ty);
    return narrow ? `((${code}) as ${narrow} as i64)` : code;
  }
  rawArith(op: string, l: string, r: string, rep: Rep, ty: unknown, line: number): string {
    if (rep === "f") return `(${l} ${op} ${r})`;
    switch (op) {
      case "+": return this.fitRaw(ty, `(${l}).wrapping_add(${r})`);
      case "-": return this.fitRaw(ty, `(${l}).wrapping_sub(${r})`);
      case "*": return this.fitRaw(ty, `(${l}).wrapping_mul(${r})`);
      case "/": return `__divi(${l}, ${r}, ${line})`;
      case "%": return `__modi(${l}, ${r}, ${line})`;
      case "<<": return this.fitRaw(ty, `__shli(${l}, ${r}, ${line})`);
      case ">>": return `__shri(${l}, ${r}, ${line})`;
      default: return `(${l} ${op} ${r})`;
    }
  }
  genRaw(e: any, rep: Rep): string {
    const line = e.sp?.line ?? 0;
    switch (e.k) {
      case "lit": {
        if (rep === "b") return e.v ? "true" : "false";
        const code = this.genLit(e.v, e.litKind).replace(/^V::(Int|Float)\((.*)\)$/, "$2");
        return rep === "i" ? `${code}i64` : `(${code} as f64)`;
      }
      case "name": return this.localVar(e.name)!.rust;
      case "ref": return this.genRaw(e.expr, rep);
      case "unary":
        if (e.op === "*") return this.genRaw(e.expr, rep);
        if (e.op === "!") return `!(${this.genAs(e.expr, "b")})`;
        if (e.op === "~") return `!(${this.genAs(e.expr, "i")})`;
        return rep === "f" ? `(-(${this.genAs(e.expr, "f")}))` : this.fitRaw(e._ty, `(${this.genAs(e.expr, "i")}).wrapping_neg()`);
      case "cast": {
        const from = this.valueRep(e.expr)!;
        if (e._checked && from === "i") {
          const r = INT_RANGES[typeStr(e.ty)], v = `__fit_raw(${this.genAs(e.expr, "i")}, ${r.lo}, ${r.hi}, ${rustStr(typeStr(e.ty))}, ${line})`;
          return rep === "f" ? `(${v} as f64)` : v;
        }
        if (rep !== "i") return from === "b" && rep === "f" ? `((${this.genAs(e.expr, "b")}) as i64 as f64)` : this.genAs(e.expr, rep);
        const ty = typeStr(e.ty), v = `((${this.genAs(e.expr, from)}) as i64)`;
        if (narrowInt(ty)) return this.fitRaw(ty, v);
        return ty.startsWith("u") ? `(${v} & 0x3f_ffff_ffff_ffff)` : `((${v} << 10) >> 10)`; // the 54-bit i64 envelope
      }
      case "binary": {
        const l = this.valueRep(e.l), r = this.valueRep(e.r);
        if (e.op === "&&" || e.op === "||") return `(${this.genAs(e.l, "b")} ${e.op} ${this.genAs(e.r, "b")})`;
        if (rep !== "b") return this.rawArith(e.op, this.genAs(e.l, rep), this.genAs(e.r, rep), rep, e._ty, line);
        const num = l && r && l !== "b" && r !== "b" ? (l === "i" && r === "i" ? "i" : "f") : null;
        if (num) return `((${this.genAs(e.l, num)}) ${e.op} (${this.genAs(e.r, num)}))`;
        const lv = this.genRef(e.l), rv = this.genRef(e.r);
        if (e.op === "==") return `__eq(${lv}, ${rv})`;
        if (e.op === "!=") return `!__eq(${lv}, ${rv})`;
        return `__cmp(${rustStr(e.op)}, ${lv}, ${rv})`;
      }
      case "index": {
        const t = this.temp();
        const idx = this.genAs(e.idx, "i");
        const nat = this.nativeVec(e.obj);
        if (nat) return `{ let ${t} = ${idx}; ${nat.vec === rep ? "" : "("}__nat_get(&${nat.rust}, ${t}, ${line})${nat.vec === rep ? "" : ") as f64"} }`;
        return `{ let ${t} = ${idx}; __ix${rep}(${this.genRef(e.obj)}, ${t}, ${line}) }`;
      }
      case "field": return unboxed(/^\d+$/.test(e.name)
        ? `&__elem(${this.genRef(e.obj)}, ${parseInt(e.name, 10)}, ${line})`
        : `&__get_field(${this.genRef(e.obj)}, ${rustStr(e.name)}, ${line})`, rep, line);
      case "call": case "method": {
        const node = this.directCallee(e);
        if (node) return this.directCall(e, node);
        const nat = this.nativeVec(e.k === "call" ? e.args[0] : e.obj);
        if (nat) return e.name === "is_empty" ? `${nat.rust}.is_empty()` : `(${nat.rust}.len() as i64)`;
        if (e.k === "call") return `__len(${this.genRef(e.args[0])}, ${line})`;
        if (e.name === "len") return `__len(${this.genRef(e.obj)}, ${line})`;
        return `(${this.genAs(e.obj, "i")}).${e.name}(${this.genAs(e.args[0], "i")})`;
      }
      case "if": return this.genIfExpr(e, rep);
      case "block": return `{\n${ind(this.genBlock(e, "value", rep), 1).join("\n")}\n}`;
      default: return unboxed(`&(${this.genExpr(e)})`, rep, line);
    }
  }

  genBlock(block: any, mode: "value" | "stmt" | "return", rep: Rep | null = null): string[] {
    const ctx = this.ctx;
    ctx.frames.push(new Map());
    const lines: string[] = [];
    for (const st of block.stmts ?? []) {
      if (st?.sp?.line) lines.push(`//hattele:${st.sp.line}`);
      lines.push(...this.genStmt(st));
    }
    if (block.tail) {
      if (mode === "return") lines.push(...this.genReturnRust(block.tail));
      else if (mode === "value") lines.push(this.genAs(block.tail, rep));
      else lines.push(...this.genStmt(block.tail));
    } else if (mode === "value") {
      lines.push(this.noValue(rep));
    }
    ctx.frames.pop();
    return lines;
  }

  genReturnRust(e: any): string[] {
    if (e.k === "if") return this.genIfLines(e, "return");
    if (e.k === "match") return this.genMatchLines(e, "return");
    if (e.k === "block") return this.genBlock(e, "return");
    const ctx = this.ctx;
    if (ctx?.selfTail && ctx.fnLabel && this.isSelfCallNode(e)) {
      const argExprs = this.callArgExprs(e, ctx.paramVars);
      const lines: string[] = [];
      const temps: string[] = [];
      argExprs.forEach((a) => {
        const t = this.temp();
        temps.push(t);
        lines.push(`let ${t} = ${a};`);
      });
      argExprs.forEach((_, i) => {
        const desc = ctx.paramVars[i];
        if (!desc) return;
        if (desc.cell) lines.push(`*${desc.rust}.borrow_mut() = ${temps[i]};`);
        else lines.push(`${desc.rust} = ${temps[i]};`);
      });
      lines.push(`continue '${ctx.fnLabel};`);
      return lines;
    }
    return [`return ${this.genAs(e, ctx?.ret)};`];
  }

  callArgExprs(e: any, params: RVar[]): string[] {
    const args = e.k === "method" ? [e.obj, ...(e.args ?? [])] : e.args ?? [];
    return args.map((a: any, i: number) => this.genAs(a, params[i]?.rep));
  }

  genStmt(st: any): string[] {
    if (!st) return [];
    switch (st.k) {
      case "let": {
        const pat = st.pat;
        if (this.ctx.vecs?.has(st)) return this.genNativeVec(st);
        if (st.init && this.isPlainVar(pat)) {
          const has = this.repOf(st.init), want = scalarRep((st as any)._ty);
          const rep = has && (!want || want === has) ? has : has === "i" && want === "f" ? "f" : null;
          if (rep) {
            const init = this.genAs(st.init, rep);
            const v = this.declareVar(pat.name, false, (st as any)._ty ?? "unknown", rep);
            return [`let mut ${v.rust}: ${REP_TYPE[rep]} = ${init};`];
          }
          const init = this.genExpr(st.init);
          return [`let mut ${this.declareVar(pat.name, false, (st as any)._ty ?? "unknown").rust}: V = ${init};`];
        }
        const t = this.temp();
        const lines = [`let ${t} = ${st.init ? this.genExpr(st.init) : "V::Null"};`];
        lines.push(...this.bindPattern(st.pat, t, st.sp, (st as any)._ty ?? "unknown"));
        return lines;
      }
      case "exprstmt": {
        const e = st.expr;
        if (e.k === "while" || e.k === "loop" || e.k === "for") return this.genLoop(e, "stmt");
        if (e.k === "if") return this.genIfLines(e, "discard");
        return [`${this.genExpr(e)};`];
      }
      case "return": return st.value ? this.genReturnRust(st.value) : [`return ${this.noValue()};`];
      case "break": {
        const ctx = this.loops[this.loops.length - 1];
        if (!ctx) return [`__trap("break outside loop", ${st.sp?.line ?? 0});`];
        const lines: string[] = [];
        if (ctx.resValue) {
          lines.push(st.value ? `break '${ctx.label} ${this.genExpr(st.value)};` : `break '${ctx.label} V::Null;`);
        } else {
          if (st.value) lines.push(`let _ = ${this.genExpr(st.value)};`);
          lines.push(`break '${ctx.label};`);
        }
        return lines;
      }
      case "continue": {
        const ctx = this.loops[this.loops.length - 1];
        if (!ctx) return [`__trap("continue outside loop", ${st.sp?.line ?? 0});`];
        const lines: string[] = [];
        if (ctx.incVar) lines.push(`${ctx.incVar} += 1;`);
        lines.push(`continue '${ctx.label};`);
        return lines;
      }
      case "while": case "loop": case "for": return this.genLoop(st, "stmt");
      case "if": return this.genIfLines(st, "discard");
      default: return [`${this.genExpr(st)};`];
    }
  }

  genLoop(e: any, mode: "value" | "stmt"): string[] {
    const label = this.label();
    const line = e.sp?.line ?? 0;
    if (e.k === "while") {
      this.loops.push({ label, resValue: false });
      const body = this.genBlock(e.body, "stmt");
      this.loops.pop();
      return [`'${label}: while ${this.genAs(e.cond, "b")} {`, ...ind(body, 1), `}`];
    }
    if (e.k === "loop") {
      this.loops.push({ label, resValue: mode === "value" });
      const body = this.genBlock(e.body, "stmt");
      this.loops.pop();
      return [`'${label}: loop {`, ...ind(body, 1), `}`];
    }
    // for
    const ctx = this.ctx;
    ctx.frames.push(new Map());
    const lines: string[] = [];
    this.loops.push({ label, resValue: false, incVar: undefined });
    if (e.iter.k === "range") {
      const loT = this.temp(), hiT = this.temp(), iT = this.temp(), tT = this.temp();
      lines.push(`let ${loT}: i64 = ${e.iter.lo ? this.genAs(e.iter.lo, "i") : "0"};`);
      lines.push(`let ${hiT}: i64 = ${e.iter.hi ? this.genAs(e.iter.hi, "i") : "-1"};`);
      const rangeExpr = e.iter.incl ? `${loT}..=${hiT}` : `${loT}..${hiT}`;
      lines.push(`'${label}: for ${iT} in ${rangeExpr} {`);
      if (this.isPlainVar(e.pat)) {
        lines.push(`  let mut ${this.declareVar(e.pat.name, false, "i64", "i").rust}: i64 = ${iT};`);
      } else lines.push(`  let ${tT} = V::Int(${iT});`, ...ind(this.bindPattern(e.pat, tT, e.sp, (e as any)._elemTy ?? "unknown"), 1));
      lines.push(...ind(this.genBlock(e.body, "stmt"), 1));
      lines.push(`}`);
    } else {
      const arrT = this.temp(), iT = this.temp(), tT = this.temp();
      const nat = this.nativeVec(e.iter);
      if (nat) {
        const raw = `${nat.rust}[${iT}]`;
        lines.push(`let mut ${iT}: usize = 0;`, `'${label}: while ${iT} < ${nat.rust}.len() {`);
        if (this.isPlainVar(e.pat)) lines.push(`  let mut ${this.declareVar(e.pat.name, false, (e as any)._elemTy ?? "unknown", nat.vec).rust}: ${REP_TYPE[nat.vec!]} = ${raw};`);
        else lines.push(`  let ${tT} = ${boxed(raw, nat.vec)};`, ...ind(this.bindPattern(e.pat, tT, e.sp, (e as any)._elemTy ?? "unknown"), 1));
        lines.push(`  ${iT} += 1;`, ...ind(this.genBlock(e.body, "stmt"), 1), `}`);
        this.loops.pop();
        ctx.frames.pop();
        return lines;
      }
      lines.push(`let ${arrT} = ${this.genExpr(e.iter)};`);
      lines.push(`let mut ${iT}: i64 = 0;`);
      this.loops[this.loops.length - 1].incVar = iT;
      lines.push(`'${label}: loop {`);
      lines.push(`  if !(${iT} < __len(&${arrT}, ${line})) { break '${label}; }`);
      const rep = isVecTy(e.iter._ty) ? scalarRep((e as any)._elemTy) : null;
      if (rep && this.isPlainVar(e.pat)) {
        lines.push(`  let mut ${this.declareVar(e.pat.name, false, (e as any)._elemTy, rep).rust}: ${REP_TYPE[rep]} = __ix${rep}(&${arrT}, ${iT}, ${line});`);
      } else lines.push(`  let ${tT} = __idx(&${arrT}, &V::Int(${iT}), ${line});`, ...ind(this.bindPattern(e.pat, tT, e.sp, (e as any)._elemTy ?? "unknown"), 1));
      lines.push(...ind(this.genBlock(e.body, "stmt"), 1));
      lines.push(`  ${iT} += 1;`);
      lines.push(`}`);
    }
    this.loops.pop();
    ctx.frames.pop();
    return lines;
  }
  genLit(v: any, kind: string): string {
    if (kind === "str" || kind === "char") return `__strv(${rustStr(String(v))})`;
    if (kind === "bool") return `V::Bool(${v ? "true" : "false"})`;
    if (kind === "unit") return `V::Null`;
    if (kind === "float") {
      if (Number.isNaN(v)) return `V::Float(f64::NAN)`;
      if (v === Infinity) return `V::Float(f64::INFINITY)`;
      if (v === -Infinity) return `V::Float(f64::NEG_INFINITY)`;
      let txt = String(v);
      if (!/[.eE]/.test(txt)) txt += ".0";
      return `V::Float(${txt})`;
    }
    return `V::Int(${String(v)})`;
  }

  constValueRust(node: any): string {
    if (node?.k === "lit") return this.genLit(node.v, node.litKind);
    const cv = this.checker.constEval ? this.checker.constEval(node) : null;
    if (cv !== null) return `V::Int(${cv})`;
    return this.genExpr(node);
  }

  fnClosureExpr(rustName: string): string {
    const idx = this.fnList.findIndex((f) => f.rustName === rustName);
    return `__closure(${idx}, vec![])`;
  }

  genName(e: any): string {
    const loaded = this.loadName(e.name);
    if (loaded !== null) return loaded;
    if (this.checker.consts.has(e.name)) return this.constValueRust(this.checker.consts.get(e.name).value);
    const found = this.checker.findVariant ? this.checker.findVariant(e.name) : null;
    if (found && (found.def.fields?.length ?? 0) === 0 && /^[A-Z]/.test(e.name)) return `__variant(${rustStr(e.name)}, vec![])`;
    for (const [, vars] of this.checker.enums) {
      const def = vars.get(e.name);
      if (def && def.fields === null && !def.structFields) return `__variant(${rustStr(e.name)}, vec![])`;
    }
    const sdef = this.checker.structs.get(e.name);
    if (sdef && !sdef.tupleFields && sdef.fields.size === 0) return `__objv(${rustStr(e.name)}, vec![])`;
    const byBare = this.fnByBare.get(e.name);
    if (byBare && (this.bareCounts.get(e.name) ?? 0) === 1) return this.fnClosureExpr(byBare);
    return `V::Null`;
  }

  genPath(e: any): string {
    const joined = e.parts.join("::");
    if (this.checker.consts.has(joined)) return this.constValueRust(this.checker.consts.get(joined).value);
    const last = e.parts[e.parts.length - 1];
    const found = this.checker.findVariant ? this.checker.findVariant(last) : null;
    if (found && (found.def.fields?.length ?? 0) === 0) return `__variant(${rustStr(last)}, vec![])`;
    for (const [, vars] of this.checker.enums) {
      const def = vars.get(last);
      if (def && def.fields === null && !def.structFields) return `__variant(${rustStr(last)}, vec![])`;
    }
    const q = this.fnByQualified.get(joined);
    if (q) return this.fnClosureExpr(q);
    const bare = this.fnByBare.get(last);
    if (bare && (this.bareCounts.get(last) ?? 0) === 1) return this.fnClosureExpr(bare);
    return `V::Null`;
  }

  /** Wrap to the declared width for i8..u32 (native code has release semantics). */
  fitInt(ty: unknown, v: string, line: number): string {
    const narrow = narrowInt(ty);
    return narrow ? `__cast(&(${v}), "${narrow}", ${line})` : v;
  }

  arithCall(op: string, l: string, r: string, line: number): string {
    return `__arith(${rustStr(op)}, &(${l}), &(${r}), ${line})`;
  }

  genExpr(e: any): string {
    if (!e) return "V::Null";
    const line = e.sp?.line ?? 0;
    const rep = this.repOf(e);
    if (rep) return boxed(this.genRaw(e, rep), rep);
    switch (e.k) {
      case "lit": return this.genLit(e.v, e.litKind);
      case "name": return this.genName(e);
      case "path": return this.genPath(e);
      case "unary": {
        if (e.op === "*") return this.genExpr(e.expr);
        if (e.op === "~") return `__bitop("^", &(${this.genExpr(e.expr)}), &V::Int(-1), ${line})`;
        if (e.op === "!") return `__boolv(!__truthy(&(${this.genExpr(e.expr)})))`;
        return this.fitInt(e._ty, `__arith("-", &V::Int(0), &(${this.genExpr(e.expr)}), ${line})`, line);
      }
      case "ref": return this.genExpr(e.expr);
      case "cast":
        if (e._checked) { const t = fitTarget(typeStr(e.ty)), r = INT_RANGES[t]; return `__fit(${this.genExpr(e.expr)}, ${r.lo}, ${r.hi}, ${rustStr(t)}, ${line})`; }
        return `__cast(&(${this.genExpr(e.expr)}), ${rustStr(typeStr(e.ty))}, ${line})`;
      case "binary": {
        const l = this.genExpr(e.l), r = this.genExpr(e.r); // scalars and comparisons went through genRaw
        switch (e.op) {
          case "&": case "|": case "^": case "<<": case ">>": return `__bitop(${rustStr(e.op)}, &(${l}), &(${r}), ${line})`;
          default: return this.arithCall(e.op, l, r, line);
        }
      }
      case "assign": return this.genAssign(e);
      case "call": return this.genCall(e);
      case "method": return this.genMethod(e);
      case "field": {
        const o = this.genExpr(e.obj);
        if (/^\d+$/.test(e.name)) return `__elem(&(${o}), ${parseInt(e.name, 10)}, ${line})`;
        return `__get_field(&(${o}), ${rustStr(e.name)}, ${line})`;
      }
      case "index": return `__idx(&(${this.genExpr(e.obj)}), &(${this.genExpr(e.idx)}), ${line})`;
      case "tuple": return `__arrv(vec![${e.elems.map((x: any) => this.genExpr(x)).join(", ")}])`;
      case "array": return `__arrv(vec![${e.elems.map((x: any) => this.genExpr(x)).join(", ")}])`;
      case "arrayrepeat": return `__repeat(&(${this.genExpr(e.elem)}), __as_i64(&(${this.genExpr(e.count)}), ${line}), ${line})`;
      case "range": {
        const lo = e.lo ? `__as_i64(&(${this.genExpr(e.lo)}), ${line})` : "0";
        const hi = e.hi ? `__as_i64(&(${this.genExpr(e.hi)}), ${line})` : "-1";
        return `__range(${lo}, ${hi}, ${e.incl ? "true" : "false"}, ${line})`;
      }
      case "structlit": return this.genStructLit(e);
      case "block": {
        const lines = this.genBlock(e, "value");
        return `{\n${ind(lines, 1).join("\n")}\n}`;
      }
      case "if": return this.genIfExpr(e);
      case "match": {
        const lines = this.genMatchValueLines(e);
        return `{\n${lines.join("\n")}\n}`;
      }
      case "while": case "for": {
        const lines = this.genLoop(e, "stmt");
        return `{\n${ind(lines, 1).join("\n")}\n    V::Null\n}`;
      }
      case "loop": {
        const lines = this.genLoop(e, "value");
        return `{\n${ind(lines, 1).join("\n")}\n}`;
      }
      case "closure": return this.genClosure(e);
      case "macro": return this.genMacro(e);
      case "prove": return `V::Null`;
      case "try": return `{ match __try_op(${this.genExpr(e.expr)}, ${line}) { Ok(v) => v, Err(r) => return r } }`;
      case "await": return `__await(&(${this.genExpr(e.expr)}), ${line})`;
      case "asyncblock": {
        const lines = this.genBlock(e.body, "value");
        return `__future({\n${ind(lines, 1).join("\n")}\n})`;
      }
      case "return": return `{ return ${e.value ? this.genAs(e.value, this.ctx?.ret) : this.noValue()}; }`;
      case "break": case "continue": return `V::Null`;
      default: return `V::Null`;
    }
  }

  genIfExpr(e: any, rep: Rep | null = null): string {
    const lines: string[] = [`if ${this.genAs(e.cond, "b")} {`];
    lines.push(...ind(this.genBlock(e.then, "value", rep), 1));
    if (!e.els) {
      lines.push(`} else {`, `  V::Null`, `}`);
    } else if (e.els.k === "if") {
      lines.push(`} else ${this.genIfExpr(e.els, rep)}`);
      return lines.join("\n");
    } else {
      lines.push(`} else {`);
      lines.push(...ind(this.genBlock(e.els, "value", rep), 1));
      lines.push(`}`);
    }
    return lines.join("\n");
  }

  genIfLines(e: any, mode: "return" | "discard"): string[] {
    const lines: string[] = [`if ${this.genAs(e.cond, "b")} {`];
    lines.push(...ind(this.genBlock(e.then, mode === "discard" ? "stmt" : mode), 1));
    if (!e.els) {
      if (mode === "return") lines.push(`  return ${this.noValue()};`);
    } else if (e.els.k === "if") {
      lines.push(`} else {`);
      lines.push(...ind(this.genIfLines(e.els, mode), 1));
    } else {
      lines.push(`} else {`);
      lines.push(...ind(this.genBlock(e.els, mode === "discard" ? "stmt" : mode), 1));
    }
    lines.push(`}`);
    return lines;
  }

  /** A pattern that just names a variable no closure writes to. */
  isPlainVar(pat: any): boolean {
    return (pat?.k === "pname" || (pat?.k === "pname_or_variant" && !this.isUnitVariantPat(pat))) && !this.ctx.cellVars.has(pat.name);
  }

  isUnitVariantPat(pat: any): boolean {
    const found = this.checker.findVariant ? this.checker.findVariant(pat.name) : null;
    if (found && (found.def.fields?.length ?? 0) === 0 && /^[A-Z]/.test(pat.name)) return true;
    for (const [, vars] of this.checker.enums) {
      const def = vars.get(pat.name);
      if (def && def.fields === null && !def.structFields) return true;
    }
    return false;
  }

  bindPattern(pat: any, subj: string, sp: any, ty = "unknown"): string[] {
    if (!pat) return [];
    const line = sp?.line ?? pat.sp?.line ?? 0;
    const ctx = this.ctx;
    switch (pat.k) {
      case "pname": {
        const desc = this.declareVar(pat.name, ctx.cellVars.has(pat.name), ty);
        return desc.cell
          ? [`let ${desc.rust} = Rc::new(RefCell::new(${subj}.clone()));`]
          : [`let mut ${desc.rust} = ${subj}.clone();`];
      }
      case "pname_or_variant": {
        if (this.isUnitVariantPat(pat)) return [];
        const desc = this.declareVar(pat.name, ctx.cellVars.has(pat.name), ty);
        return desc.cell
          ? [`let ${desc.rust} = Rc::new(RefCell::new(${subj}.clone()));`]
          : [`let mut ${desc.rust} = ${subj}.clone();`];
      }
      case "ptuple": {
        const lines: string[] = [];
        pat.elems.forEach((el: any, i: number) => {
          const t = this.temp();
          lines.push(`let ${t} = __elem(&(${subj}), ${i}, ${line});`);
          lines.push(...this.bindPattern(el, t, sp));
        });
        return lines;
      }
      case "pstruct": {
        const lines: string[] = [];
        for (const f of pat.fields) {
          const t = this.temp();
          lines.push(`let ${t} = __get_field(&(${subj}), ${rustStr(f.name)}, ${line});`);
          lines.push(...this.bindPattern(f.pat, t, sp));
        }
        return lines;
      }
      case "pvariant": {
        const lines: string[] = [];
        (pat.args ?? []).forEach((a: any, i: number) => {
          const t = this.temp();
          lines.push(`let ${t} = __elem(&(${subj}), ${i}, ${line});`);
          lines.push(...this.bindPattern(a, t, sp));
        });
        return lines;
      }
      case "pref": return this.bindPattern(pat.inner, subj, sp);
      default: return [];
    }
  }

  genPatTest(pat: any, subj: string, line: number): string {
    switch (pat.k) {
      case "plit": return `__eq(&(${subj}), &(${this.genLit(pat.v, pat.litKind)}))`;
      case "prange": return `(__cmp(">=", &(${subj}), &(${this.genLit(pat.lo, pat.litKind)})) && __cmp(${rustStr(pat.incl ? "<=" : "<")}, &(${subj}), &(${this.genLit(pat.hi, pat.litKind)})))`;
      case "pvariant": {
        const vname = pat.path[pat.path.length - 1];
        const parts = [`__is_var(&(${subj}), ${rustStr(vname)})`];
        (pat.args ?? []).forEach((a: any, i: number) => {
          const t = this.genPatTest(a, `__elem(&(${subj}), ${i}, ${line})`, line);
          if (t !== "true") parts.push(t);
        });
        return parts.join(" && ");
      }
      case "pstruct": {
        const vname = pat.path[pat.path.length - 1];
        const isVar = [...this.checker.enums.values()].some((vars: any) => vars.has(vname));
        const parts: string[] = [];
        if (isVar) parts.push(`__is_var(&(${subj}), ${rustStr(vname)})`);
        for (const f of pat.fields) {
          const t = this.genPatTest(f.pat, `__get_field(&(${subj}), ${rustStr(f.name)}, ${line})`, line);
          if (t !== "true") parts.push(t);
        }
        return parts.length ? parts.join(" && ") : "true";
      }
      case "pname_or_variant": {
        if (this.isUnitVariantPat(pat)) return `__is_var(&(${subj}), ${rustStr(pat.name)})`;
        return "true";
      }
      case "ptuple": {
        const parts: string[] = [];
        pat.elems.forEach((el: any, i: number) => {
          const t = this.genPatTest(el, `__elem(&(${subj}), ${i}, ${line})`, line);
          if (t !== "true") parts.push(t);
        });
        return parts.length ? parts.join(" && ") : "true";
      }
      case "pref": return this.genPatTest(pat.inner, subj, line);
      default: return "true";
    }
  }

  genMatchLines(e: any, mode: "return" | "discard"): string[] {
    const scrut = this.temp();
    const line = e.sp?.line ?? 0;
    const matched = mode === "discard" ? this.temp() : null;
    const lines: string[] = [`let ${scrut} = ${this.genExpr(e.scrut)};`];
    if (matched) lines.push(`let mut ${matched} = false;`);
    for (const arm of e.arms) {
      for (const pat of arm.pats) {
        this.ctx.frames.push(new Map());
        const cond = this.genPatTest(pat, scrut, pat.sp?.line ?? line);
        const bindLines = this.bindPattern(pat, scrut, pat.sp, e.scrut?._ty ?? "unknown");
        const guardStr = arm.guard ? this.genAs(arm.guard, "b") : null;
        const bodyLines: string[] = [];
        if (mode === "return") {
          if (arm.body.k === "block") bodyLines.push(...this.genBlock(arm.body, "return"));
          else bodyLines.push(...this.genReturnRust(arm.body));
        } else {
          if (arm.body.k === "block") bodyLines.push(...this.genBlock(arm.body, "stmt"));
          else bodyLines.push(`${this.genExpr(arm.body)};`);
        }
        this.ctx.frames.pop();
        lines.push(matched ? `if !${matched} && ${cond} {` : `if ${cond} {`);
        lines.push(...ind(bindLines, 1));
        if (guardStr) {
          lines.push(`  if ${guardStr} {`);
          lines.push(...ind(bodyLines, 2));
          if (matched) lines.push(`    ${matched} = true;`);
          lines.push(`  }`);
        } else {
          lines.push(...ind(bodyLines, 1));
          if (matched) lines.push(`  ${matched} = true;`);
        }
        lines.push(`}`);
      }
    }
    lines.push(matched ? `if !${matched} { __trap("non-exhaustive match", ${line}); }` : `__trap("non-exhaustive match", ${line});`);
    return lines;
  }

  genMatchValueLines(e: any): string[] {
    const scrut = this.temp(), label = this.label();
    const line = e.sp?.line ?? 0;
    // Arms are tried in order; a failed guard falls through to the next one.
    const lines: string[] = [`'${label}: {`, `let ${scrut} = ${this.genExpr(e.scrut)};`];
    for (const arm of e.arms) {
      for (const pat of arm.pats) {
        this.ctx.frames.push(new Map());
        const cond = this.genPatTest(pat, scrut, pat.sp?.line ?? line);
        const bindLines = this.bindPattern(pat, scrut, pat.sp, e.scrut?._ty ?? "unknown");
        const guardStr = arm.guard ? this.genAs(arm.guard, "b") : "true";
        const bodyLines: string[] = arm.body.k === "block" ? this.genBlock(arm.body, "value") : [this.genExpr(arm.body)];
        this.ctx.frames.pop();
        lines.push(`if ${cond} {`, ...ind(bindLines, 1), `  if ${guardStr} { break '${label} {`, ...ind(bodyLines, 2), `  }; }`, `}`);
      }
    }
    lines.push(`__trap("non-exhaustive match", ${line})`, `}`);
    return lines;
  }

  genAssign(e: any): string {
    const t = e.target;
    const line = e.sp?.line ?? 0;
    const plain = e.op === "=";
    let place = t;
    while (place.k === "unary" && place.op === "*") place = place.expr;
    const local = place.k === "name" ? this.localVar(place.name) : null;
    const binop = plain ? "" : e.op.slice(0, -1);
    if (local?.rep) {
      const tv = this.temp();
      const val = this.genAs(e.value, local.rep);
      const next = plain ? tv : local.rep === "b" ? unboxed(`&__arith(${rustStr(binop)}, &${boxed(local.rust, "b")}, &${boxed(tv, "b")}, ${line})`, "b", line)
        : this.rawArith(binop, local.rust, tv, local.rep, t._ty ?? local.ty, line);
      return `{ let ${tv} = ${val}; ${local.rust} = ${next}; V::Null }`;
    }
    const nat = t.k === "index" ? this.nativeVec(t.obj) : null;
    if (nat) {
      const iT = this.temp(), vT = this.temp(), r = nat.vec!;
      const idx = this.genAs(t.idx, "i"), val = this.genAs(e.value, r);
      const next = plain ? vT : this.rawArith(binop, "*__p", vT, r, t._ty, line);
      return `{ let ${iT} = ${idx}; let ${vT} = ${val}; let __p = __nat_slot(&mut ${nat.rust}, ${iT}, ${line}); *__p = ${next}; V::Null }`;
    }
    const elem = t.k === "index" && isVecTy(t.obj?._ty) && this.valueRep(t.idx) === "i" ? scalarRep(t._ty) : null;
    if (elem && (plain || elem !== "b") && this.valueRep(e.value)) {
      const iT = this.temp(), vT = this.temp();
      const idx = this.genAs(t.idx, "i"), val = this.genAs(e.value, elem), obj = this.genRef(t.obj);
      const next = plain ? vT : this.rawArith(binop, `__ix${elem}(__o, ${iT}, ${line})`, vT, elem, t._ty, line);
      return `{ let ${iT} = ${idx}; let ${vT} = ${val}; let __o = ${obj}; let __n = ${next}; __setix(__o, ${iT}, ${boxed("__n", elem)}, ${line}); V::Null }`;
    }
    const valTmp = this.temp();
    const lines: string[] = [`let ${valTmp} = ${this.genExpr(e.value)};`];
    const arithFrom = (cur: string): string => {
      switch (e.op) {
        case "=": return valTmp;
        case "+=": case "-=": case "*=": {
          const v = `__arith("${e.op[0]}", &(${cur}), &(${valTmp}), ${line})`;
          return family(e.value?._ty ?? "unknown") === "int" ? this.fitInt(t._ty, v, line) : v;
        }
        case "/=": return `__arith("/", &(${cur}), &(${valTmp}), ${line})`;
        case "%=": return `__arith("%", &(${cur}), &(${valTmp}), ${line})`;
        case "<<=": return `__bitop("<<", &(${cur}), &(${valTmp}), ${line})`;
        case ">>=": return `__bitop(">>", &(${cur}), &(${valTmp}), ${line})`;
        default: return valTmp;
      }
    };
    void plain;
    if (t.k === "name" || (t.k === "unary" && t.op === "*")) {
      const name = t.k === "name" ? t.name : t.expr?.name;
      const r = name ? this.resolve(name) : null;
      if (!r) { lines.push(`V::Null`); return `{\n${ind(lines, 1).join("\n")}\n}`; }
      const cur = r.kind === "local" ? (r.cell ? `(*${r.rust}.borrow()).clone()` : `${r.rust}.clone()`) : (r.cell ? `__cap_cell_get(&caps, ${r.idx})` : `caps[${r.idx}].clone()`);
      const descTy = r.kind === "local" ? r.ty : "unknown";
      const intFast = family(descTy) === "int" && family(e.value?._ty ?? "unknown") === "int" && ["+=", "-=", "*=", "/=", "%="].includes(e.op);
      let newTmp = valTmp;
      if (intFast) {
        const li = `__as_i64(&(${cur}), ${line})`;
        const ri = `__as_i64(&(${valTmp}), ${line})`;
        if (e.op === "+=") lines.push(`let ${(newTmp = this.temp())} = ${this.fitInt(t._ty, `V::Int(${li}.wrapping_add(${ri}))`, line)};`);
        else if (e.op === "-=") lines.push(`let ${(newTmp = this.temp())} = ${this.fitInt(t._ty, `V::Int(${li}.wrapping_sub(${ri}))`, line)};`);
        else if (e.op === "*=") lines.push(`let ${(newTmp = this.temp())} = ${this.fitInt(t._ty, `V::Int(${li}.wrapping_mul(${ri}))`, line)};`);
        else if (e.op === "/=") lines.push(`let ${(newTmp = this.temp())} = __div_int(&(${cur}), &(${valTmp}), ${line});`);
        else lines.push(`let ${(newTmp = this.temp())} = __mod_int(&(${cur}), &(${valTmp}), ${line});`);
      } else {
        lines.push(`let ${this.temp()} = ${arithFrom(cur)};`);
        newTmp = lines[lines.length - 1].match(/let (__t\d+)/)?.[1] ?? valTmp;
      }
      if (r.kind === "local") lines.push(r.cell ? `*${r.rust}.borrow_mut() = ${newTmp};` : `${r.rust} = ${newTmp};`);
      else if (r.cell) lines.push(`__cap_cell_set(&mut caps, ${r.idx}, ${newTmp});`);
      else lines.push(`caps[${r.idx}] = ${newTmp};`);
      lines.push(`V::Null`);
      return `{\n${ind(lines, 1).join("\n")}\n}`;
    }
    if (t.k === "field") {
      const oT = this.temp();
      lines.unshift(`let ${oT} = ${this.genExpr(t.obj)};`);
      if (/^\d+$/.test(t.name)) {
        const idx = parseInt(t.name, 10);
        const cur = `__elem(&${oT}, ${idx}, ${line})`;
        lines.push(`let ${this.temp()} = ${arithFrom(cur)};`);
        const newTmp = (lines[lines.length - 1].match(/let (__t\d+)/)?.[1] ?? valTmp);
        lines.push(`__set_elem(&${oT}, ${idx}, ${newTmp}, ${line});`);
      } else {
        const cur = `__get_field(&${oT}, ${rustStr(t.name)}, ${line})`;
        lines.push(`let ${this.temp()} = ${arithFrom(cur)};`);
        const newTmp = (lines[lines.length - 1].match(/let (__t\d+)/)?.[1] ?? valTmp);
        lines.push(`__set_field(&${oT}, ${rustStr(t.name)}, ${newTmp}, ${line});`);
      }
      lines.push(`V::Null`);
      return `{\n${ind(lines, 1).join("\n")}\n}`;
    }
    if (t.k === "index") {
      const oT = this.temp(), iT = this.temp();
      lines.unshift(`let ${iT} = ${this.genExpr(t.idx)};`, `let ${oT} = ${this.genExpr(t.obj)};`);
      const cur = `__idx(&${oT}, &${iT}, ${line})`;
      lines.push(`let ${this.temp()} = ${arithFrom(cur)};`);
      const newTmp = (lines[lines.length - 1].match(/let (__t\d+)/)?.[1] ?? valTmp);
      lines.push(`__set_idx(&${oT}, &${iT}, ${newTmp}, ${line});`);
      lines.push(`V::Null`);
      return `{\n${ind(lines, 1).join("\n")}\n}`;
    }
    lines.push(`V::Null`);
    return `{\n${ind(lines, 1).join("\n")}\n}`;
  }

  genStructLit(e: any): string {
    const name = e.path[e.path.length - 1];
    const prefix = e.path.length > 1 ? e.path[e.path.length - 2] : null;
    const byName = new Map(e.fields.map((f: any) => [f.name, f.value]));
    if (prefix && this.checker.enums.has(prefix) && this.checker.enums.get(prefix).has(name)) {
      const def = this.checker.enums.get(prefix).get(name);
      const fieldNames: string[] = def.structFields ? [...def.structFields.keys()] : [];
      const parts = fieldNames.map((fn_) => `(${rustStr(fn_)}.to_string(), ${byName.has(fn_) ? this.genExpr(byName.get(fn_)) : "V::Null"})`);
      return `__variant_fields(${rustStr(name)}, vec![${parts.join(", ")}])`;
    }
    const sdef = this.checker.structs.get(name);
    if (!sdef) return `__arrv(vec![${e.fields.map((f: any) => this.genExpr(f.value)).join(", ")}])`;
    const fieldOrder: string[] = sdef.tupleFields ? sdef.tupleFields.map((_: any, i: number) => String(i)) : [...sdef.fields.keys()];
    const parts = fieldOrder.map((fn_) => `(${rustStr(fn_)}.to_string(), ${byName.has(fn_) ? this.genExpr(byName.get(fn_)) : "V::Null"})`);
    return `__objv(${rustStr(name)}, vec![${parts.join(", ")}])`;
  }

  genClosure(e: any): string {
    const id = 10000 + this.closureIds.size;
    this.closureIds.set(e, id);
    const savedLoops = this.loops;
    this.loops = [];
    const fakeNode = { params: e.params ?? [], body: e.body };
    const ctx: RFnCtx = {
      node: e, rustName: `__closure_${id}`, topName: null,
      selfTail: false, fnLabel: null,
      frames: [new Map()], captures: [], capMap: new Map(),
      cellVars: computeCellVarsR(fakeNode), paramVars: [],
    };
    this.fnCtxs.push(ctx);
    const fnName = `__closure_${id}`;
    const paramLines: string[] = [];
    (e.params ?? []).forEach((p: any, i: number) => {
      const nm = p.name === "_" ? `_${i}` : p.name;
      const cell = ctx.cellVars.has(nm);
      const rust = `v_${sanitize(nm)}_${this.uid++}`;
      const desc: RVar = { rust, cell, ty: p.ty ? typeStr(p.ty) : "unknown" };
      ctx.frames[0].set(nm, desc);
      ctx.paramVars.push(desc);
      paramLines.push(cell
        ? `let ${rust} = Rc::new(RefCell::new(args.get(${i}).cloned().unwrap_or(V::Null)));`
        : `let mut ${rust} = args.get(${i}).cloned().unwrap_or(V::Null);`);
    });
    let bodyLines: string[];
    if (e.body.k === "block") {
      bodyLines = this.genBlock(e.body, "value");
    } else {
      bodyLines = [this.genExpr(e.body)];
    }
    this.fnCtxs.pop();
    this.loops = savedLoops;
    const lines: string[] = [];
    lines.push(`fn ${fnName}(args: Vec<V>, mut caps: Vec<V>) -> V {`);
    lines.push(...ind(paramLines, 1));
    lines.push(...ind(bodyLines, 1));
    lines.push(`}`);
    this.closureFns.set(id, lines.join("\n"));
    const capExprs = ctx.captures.map((c) => {
      if (c.kind === "local" || c.kind === "cell-local") {
        return c.cell ? `V::Cell(${c.rust}.clone())` : c.rep ? boxed(c.rust, c.rep) : `${c.rust}.clone()`;
      }
      return `caps[${c.idx}].clone()`;
    });
    return `__closure(${id}, vec![${capExprs.join(", ")}])`;
  }

  genDispatch(): string {
    const lines: string[] = [];
    lines.push("fn __dispatch_method(recv: &V, name: &str, args: Vec<V>) -> Option<V> {");
    lines.push("    let __t = __type_name(recv);");
    lines.push("    match (__t.as_str(), name) {");
    for (const f of this.fnList) {
      if (f.kind !== "method") continue;
      const call = f.node.async ? `__future(${f.rustName}(__a1, vec![]))` : `${f.rustName}(__a1, vec![])`;
      lines.push(`        (${rustStr(f.owner)}, ${rustStr(f.node.name)}) => { let mut __a1 = vec![recv.clone()]; __a1.extend(args.into_iter()); Some(${call}) }`);
    }
    lines.push("        _ => match name {");
    for (const f of this.fnList) {
      if (f.kind !== "trait") continue;
      const call = f.node.async ? `__future(${f.rustName}(__a1, vec![]))` : `${f.rustName}(__a1, vec![])`;
      lines.push(`            ${rustStr(f.node.name)} => { let mut __a1 = vec![recv.clone()]; __a1.extend(args.into_iter()); Some(${call}) }`);
    }
    lines.push("            _ => None,");
    lines.push("        },");
    lines.push("    }");
    lines.push("}");
    return lines.join("\n");
  }

  genCallFn(): string {
    const lines: string[] = [];
    lines.push("fn __call_fn(id: usize, args: Vec<V>, caps: Vec<V>) -> V {");
    lines.push("    match id {");
    this.fnList.forEach((f, i) => {
      lines.push(`        ${i} => ${f.rustName}(args, caps),`);
    });
    for (const [node, id] of [...this.closureIds.entries()].sort((a, b) => a[1] - b[1])) {
      void node;
      lines.push(`        ${id} => __closure_${id}(args, caps),`);
    }
    lines.push(`        _ => __trap("bad closure id", 0),`);
    lines.push("    }");
    lines.push("}");
    return lines.join("\n");
  }

  genCall(e: any): string {
    const direct = this.directCallee(e);
    if (direct) {
      const call = boxed(this.directCall(e, direct), this.nativeSig(direct).ret);
      return direct.async ? `__future(${call})` : call;
    }
    const f = e.f;
    const line = e.sp?.line ?? 0;
    const argStrs = () => (e.args ?? []).map((a: any) => this.genExpr(a));
    if (f.k === "name" || f.k === "path") {
      const parts = f.k === "path" ? f.parts : [f.name];
      const last = parts[parts.length - 1];
      const prefix = parts.length > 1 ? parts[parts.length - 2] : null;
      if (f.k === "name") {
        const loaded = this.loadName(f.name);
        if (loaded !== null) return `__call_value(&(${loaded}), vec![${argStrs().join(", ")}])`;
      }
      if (last === "new" && prefix === "HashSet") return `__set_new()`;
      if (last === "new" && prefix === "Map") return `__map_new()`;
      if (last === "new" && prefix === "Vec") return `__arrv(vec![])`;
      if (last === "new" && prefix === "String") return `__strv("")`;
      if (last === "with_capacity" && prefix === "Vec") return `__vec_with_capacity(__as_i64(&(${argStrs()[0] ?? "V::Int(0)"}), ${line}), ${line})`;
      if (last === "with_capacity" && prefix === "Map") return `__map_with_capacity(__as_i64(&(${argStrs()[0] ?? "V::Int(0)"}), ${line}), ${line})`;
      if (last === "with_capacity" && prefix === "String") return `__strv("")`;
      if (["Some", "Ok", "Err", "None"].includes(last)) {
        return `__variant(${rustStr(last)}, vec![${argStrs().join(", ")}])`;
      }
      if (prefix && this.checker.enums.has(prefix) && this.checker.enums.get(prefix).has(last)) {
        return `__variant(${rustStr(last)}, vec![${argStrs().join(", ")}])`;
      }
      const sdef = this.checker.structs.get(last);
      if (sdef?.tupleFields) {
        const parts2 = argStrs().map((a: string, i: number) => `(${rustStr(String(i))}.to_string(), ${a})`);
        return `__objv(${rustStr(last)}, vec![${parts2.join(", ")}])`;
      }
      if (f.k === "name") {
        const b = this.genBuiltin(f.name, e, line);
        if (b !== null) return b;
      }
      if (e._sig?.node && this.fnByNode.has(e._sig.node)) {
        const rn = this.fnByNode.get(e._sig.node)!;
        const call = `${rn}(vec![${argStrs().join(", ")}], vec![])`;
        return e._sig.node.async ? `__future(${call})` : call;
      }
      const q = this.fnByQualified.get(parts.join("::"));
      if (q) {
        const call = `${q}(vec![${argStrs().join(", ")}], vec![])`;
        const node = this.fnList.find((x) => x.rustName === q)?.node;
        return node?.async ? `__future(${call})` : call;
      }
      return `__call_value(&(${this.genExpr(f)}), vec![${argStrs().join(", ")}])`;
    }
    return `__call_value(&(${this.genExpr(f)}), vec![${argStrs().join(", ")}])`;
  }

  genBuiltin(name: string, e: any, line: number): string | null {
    const a = (e.args ?? []).map((x: any) => this.genExpr(x));
    const s = (i: number, def = `V::Null`) => `__as_str(&(${a[i] ?? def}))`;
    switch (name) {
      case "len": return `V::Int(__len(&(${a[0] ?? "V::Null"}), ${line}))`;
      case "count": return `V::Int(__len(&(${a[0] ?? "V::Null"}), ${line}))`;
      case "str": return `__to_str_v(&(${a[0] ?? "V::Null"}))`;
      case "int": return `__to_int(&(${a[0] ?? "V::Null"}), ${line})`;
      case "float": return `__cast(&(${a[0] ?? "V::Null"}), "f64", ${line})`;
      case "abs": return `__abs_val(&(${a[0] ?? "V::Null"}), ${line})`;
      case "sqrt": return `__sqrt_val(&(${a[0] ?? "V::Null"}), ${line})`;
      case "min": return `__minmax(vec![${a.join(", ")}], true, ${line})`;
      case "max": return `__minmax(vec![${a.join(", ")}], false, ${line})`;
      case "pow": return `__pow_val(&(${a[0] ?? "V::Null"}), &(${a[1] ?? "V::Null"}), ${line})`;
      case "input": case "read_line": return `__input()`;
      case "args": return `__args_v()`;
      case "exit": return `__exit_at(&(${a[0] ?? "V::Int(0)"}), ${line})`;
      case "panic": return `__trap(&__disp(&(${a[0] ?? `__strv("explicit panic")`})), ${line})`;
      case "env": return `__env(&${s(0)})`;
      case "env_or": return `__env_or(&${s(0)}, &${s(1)})`;
      case "set_env": return `__set_env(&${s(0)}, &${s(1)})`;
      case "time_ms": return `__time_ms()`;
      case "sleep_ms": return `{ __sleep_ms(__as_i64(&(${a[0] ?? "V::Int(0)"}), ${line})); V::Null }`;
      case "sleep_async": return `__sleep_async(__as_i64(&(${a[0] ?? "V::Int(0)"}), ${line}))`;
      case "random_i64": return `__rand_i64(__as_i64(&(${a[0] ?? "V::Int(0)"}), ${line}), ${line})`;
      case "read_file": return `__read_file(&${s(0)})`;
      case "write_file": return `__write_file(&${s(0)}, &${s(1)})`;
      case "list_dir": return `__list_dir(&${s(0)})`;
      case "mkdir": return `__mkdir(&${s(0)})`;
      case "remove_file": return `__remove_file(&${s(0)})`;
      case "path_exists": return `__path_exists(&${s(0)})`;
      case "is_dir": return `__is_dir(&${s(0)})`;
      case "path_join": return `__path_join(&${s(0)}, &${s(1)})`;
      case "path_name": return `__path_name(&${s(0)})`;
      case "path_ext": return `__path_ext(&${s(0)})`;
      case "now_iso": return `__now_iso()`;
      case "sha256_hex": return `__sha256_hex(&${s(0)})`;
      case "hmac_sha256_hex": return `__hmac_sha256_hex(&${s(0)}, &${s(1)})`;
      case "pbkdf2_hex": return `__pbkdf2_hex(&${s(0)}, &${s(1)}, __as_i64(&(${a[2] ?? "V::Int(1)"}), ${line}))`;
      case "password_hash": return `__password_hash(&${s(0)})`;
      case "password_verify": return `__password_verify(&${s(0)}, &${s(1)})`;
      case "secure_compare": return `__secure_compare(&${s(0)}, &${s(1)})`;
      case "crypto_random_hex": return `__crypto_random_hex(__as_i64(&(${a[0] ?? "V::Int(0)"}), ${line}))`;
      case "keygen_hex": return `__keygen_hex()`;
      case "aes_gcm_encrypt": case "aes_gcm_decrypt": return `__aes_unavailable()`;
      case "pq_keygen": return `__pq_keygen(&${s(0)})`;
      case "pq_public": return `__pq_public(&${s(0)})`;
      case "pq_sign": return `__pq_sign(&${s(0)}, &${s(1)})`;
      case "pq_verify": return `__pq_verify(&${s(0)}, &${s(1)}, &${s(2)})`;
      case "base64_encode": return `__b64_encode_str(&(${a[0] ?? "V::Null"}))`;
      case "base64_decode": return `{ match __b64_decode(&${s(0)}) { Some(b) => __result_ok(V::Str(String::from_utf8_lossy(&b).to_string())), None => __result_err("invalid base64") } }`;
      case "gzip_b64": case "gunzip_b64": case "regex_test": case "regex_find": case "regex_replace":
        return `__unavailable(${rustStr(name)})`;
      case "py_call": case "py_run": case "npm_call": {
        const { lang, fields } = FOREIGN[name];
        const c = foreignCommands(lang);
        const strs = (xs: string[]) => `&[${xs.map(rustStr).join(", ")}]`;
        return `__foreign(${rustStr(name)}, ${strs(c.cmds)}, ${strs(c.args)}, ${rustStr(c.env)}, &[${fields.map((f, i) => `(${rustStr(f)}, ${a[i] ?? "V::Null"})`).join(", ")}])`;
      }
      case "run_command": return `__run_command(&${s(0)})`;
      case "http_get": return `__http_get(&${s(0)})`;
      case "http_post": return `__http_post(&${s(0)}, &${s(1)}, &${s(2)})`;
      case "http_get_async": return `__http_get_async(&${s(0)})`;
      case "http_post_async": return `__http_post_async(&${s(0)}, &${s(1)}, &${s(2)})`;
      case "json_parse": return `__json_parse(&${s(0)})`;
      case "json_stringify": return `V::Str(__json_stringify(&(${a[0] ?? "V::Null"})))`;
      case "serve": return `__serve(__as_i64(&(${a[0] ?? "V::Int(3000)"}), ${line}), ${a[1] ?? "V::Null"})`;
      case "serve_ws": return `__serve_ws(__as_i64(&(${a[0] ?? "V::Int(3000)"}), ${line}), ${a[1] ?? "V::Null"})`;
      case "ws_connect": return `__ws_connect_v(&${s(0)})`;
      case "ws_send": return `__ws_send_v(&(${a[0] ?? "V::Null"}), &${s(1)})`;
      case "ws_recv_async": return `__ws_recv_async_v(&(${a[0] ?? "V::Null"}))`;
      case "ws_close": return `__net_close_v(&(${a[0] ?? "V::Null"}))`;
      case "tcp_connect": return `__tcp_connect_v(&${s(0)}, __as_i64(&(${a[1] ?? "V::Int(0)"}), ${line}))`;
      case "tcp_listen": return `__tcp_listen_v(__as_i64(&(${a[0] ?? "V::Int(0)"}), ${line}))`;
      case "tcp_accept": return `__tcp_accept_v(&(${a[0] ?? "V::Null"}))`;
      case "tcp_send": return `__tcp_send_v(&(${a[0] ?? "V::Null"}), &${s(1)})`;
      case "tcp_recv": return `__tcp_recv_v(&(${a[0] ?? "V::Null"}), __as_i64(&(${a[1] ?? "V::Int(4096)"}), ${line}))`;
      case "tcp_close": return `__net_close_v(&(${a[0] ?? "V::Null"}))`;
      case "udp_bind": return `__udp_bind_v(__as_i64(&(${a[0] ?? "V::Int(0)"}), ${line}))`;
      case "udp_send": return `__udp_send_v(&(${a[0] ?? "V::Null"}), &${s(1)}, __as_i64(&(${a[2] ?? "V::Int(0)"}), ${line}), &${s(3)})`;
      case "udp_recv": return `__udp_recv_v(&(${a[0] ?? "V::Null"}), __as_i64(&(${a[1] ?? "V::Int(4096)"}), ${line}))`;
      case "udp_recv_from": return `__udp_recv_from_v(&(${a[0] ?? "V::Null"}), __as_i64(&(${a[1] ?? "V::Int(4096)"}), ${line}))`;
      case "pg_connect": return `__pg_connect_v(&${s(0)})`;
      case "pg_query": return `__pg_query_v(&(${a[0] ?? "V::Null"}), &${s(1)})`;
      case "pg_exec": return `__pg_exec_v(&(${a[0] ?? "V::Null"}), &${s(1)})`;
      case "pg_close": return `__net_close_v(&(${a[0] ?? "V::Null"}))`;
      case "my_connect": return `__my_connect_v(&${s(0)})`;
      case "my_query": return `__my_query_v(&(${a[0] ?? "V::Null"}), &${s(1)})`;
      case "my_exec": return `__my_exec_v(&(${a[0] ?? "V::Null"}), &${s(1)})`;
      case "pg_query_p": return `__pg_query_p_v(&(${a[0] ?? "V::Null"}), &${s(1)}, &(${a[2] ?? "V::Null"}))`;
      case "pg_exec_p": return `__pg_exec_p_v(&(${a[0] ?? "V::Null"}), &${s(1)}, &(${a[2] ?? "V::Null"}))`;
      case "my_query_p": return `__my_query_p_v(&(${a[0] ?? "V::Null"}), &${s(1)}, &(${a[2] ?? "V::Null"}))`;
      case "my_exec_p": return `__my_exec_p_v(&(${a[0] ?? "V::Null"}), &${s(1)}, &(${a[2] ?? "V::Null"}))`;
      case "channel_new": return `__channel_new_v()`;
      case "chan_send": return `__chan_send_v(&(${a[0] ?? "V::Null"}), ${a[1] ?? "V::Null"})`;
      case "chan_recv": return `__chan_recv_v(&(${a[0] ?? "V::Null"}))`;
      case "chan_try_recv": return `__chan_try_recv_v(&(${a[0] ?? "V::Null"}))`;
      case "chan_recv_timeout": return `__chan_recv_timeout_v(&(${a[0] ?? "V::Null"}), __as_i64(&(${a[1] ?? "V::Int(0)"}), ${line}))`;
      case "chan_close": return `__chan_close_v(&(${a[0] ?? "V::Null"}))`;
      case "spawn": return `__spawn_v(${a[0] ?? "V::Null"})`;
      case "thread_join": return `__thread_join_v(&(${a[0] ?? "V::Null"}))`;
      case "prop_int": return `__prop_spec_int(__as_i64(&(${a[0] ?? "V::Int(0)"}), ${line}), __as_i64(&(${a[1] ?? "V::Int(0)"}), ${line}))`;
      case "prop_str": return `__prop_spec_str(&${s(0)}, __as_i64(&(${a[1] ?? "V::Int(8)"}), ${line}))`;
      case "prop_bool": return `__prop_spec_bool()`;
      case "prop_vec_i64": return `__prop_spec_vec(__as_i64(&(${a[0] ?? "V::Int(0)"}), ${line}), __as_i64(&(${a[1] ?? "V::Int(0)"}), ${line}), __as_i64(&(${a[2] ?? "V::Int(6)"}), ${line}))`;
      case "check_property": return `__check_property_v(${a[0] ?? "V::Null"}, __as_i64(&(${a[1] ?? "V::Int(100)"}), ${line}), __as_i64(&(${a[2] ?? "V::Int(42)"}), ${line}))`;
      case "check_model": return `__check_model_v(__as_i64(&(${a[0] ?? "V::Int(0)"}), ${line}), __as_i64(&(${a[1] ?? "V::Int(0)"}), ${line}), ${a[2] ?? "V::Null"}, ${a[3] ?? "V::Null"}, ${a[4] ?? "V::Null"})`;
      case "task_scope": return `__task_scope_v(&(${a[0] ?? "V::Null"}))`;
      case "gcd": return `V::Int(__math_gcd(__as_i64(&(${a[0] ?? "V::Int(0)"}), ${line}), __as_i64(&(${a[1] ?? "V::Int(0)"}), ${line})))`;
      case "lcm": return `V::Int(__math_lcm(__as_i64(&(${a[0] ?? "V::Int(0)"}), ${line}), __as_i64(&(${a[1] ?? "V::Int(0)"}), ${line})))`;
      case "is_prime": return `V::Bool(__math_is_prime(__as_i64(&(${a[0] ?? "V::Int(0)"}), ${line})))`;
      case "prime_factors": return `__math_prime_factors(__as_i64(&(${a[0] ?? "V::Int(0)"}), ${line}))`;
      case "binom": return `__math_binom(__as_i64(&(${a[0] ?? "V::Int(0)"}), ${line}), __as_i64(&(${a[1] ?? "V::Int(0)"}), ${line}))`;
      case "mod_pow": return `__math_mod_pow(__as_i64(&(${a[0] ?? "V::Int(0)"}), ${line}), __as_i64(&(${a[1] ?? "V::Int(0)"}), ${line}), __as_i64(&(${a[2] ?? "V::Int(1)"}), ${line}))`;
      case "ui_text": return `V::Str(__ui_escape(&${s(0)}))`;
      case "ui_attr": return `V::Str(__ui_escape(&${s(0)}))`;
      case "ui_el": return `__ui_el(&${s(0)}, &(${a[1] ?? "V::Null"}), &(${a[2] ?? "V::Null"}))`;
      case "ui_doc": return `__ui_doc(&${s(0)}, &${s(1)}, &${s(2)})`;
      case "ui_fragment": return `__ui_fragment(&(${a[0] ?? "V::Null"}))`;
      case "ui_classes": return `__ui_classes(&(${a[0] ?? "V::Null"}))`;
      case "dom_mount": return `__web_only("dom_mount")`;
      case "dom_set": return `__web_only("dom_set")`;
      case "dom_text": return `__web_only("dom_text")`;
      case "dom_value": return `__web_only("dom_value")`;
      case "dom_attr": return `__web_only("dom_attr")`;
      case "dom_on": return `__web_only("dom_on")`;
      case "dom_remove": return `__web_only("dom_remove")`;
      case "dom_append": return `__web_only("dom_append")`;
      case "web_fetch":         return `__web_only("web_fetch")`;
      case "signal": case "state": return `__ht_sig(${a[0] ?? "V::Null"})`;
      case "computed": return `__ht_computed(&${a[0] ?? "V::Null"})`;
      case "effect": return `__ht_effect(&${a[0] ?? "V::Null"})`;
      case "use_effect": return `__ht_use_effect(&${a[0] ?? "V::Null"})`;
      case "batch": return `__ht_batch(&${a[0] ?? "V::Null"})`;
      case "untracked": return `__ht_untracked(&${a[0] ?? "V::Null"})`;
      case "el": return `__ht_el(&__as_str(&${a[0] ?? "V::Str(String::new())"}), &${a[1] ?? "V::Null"}, &${a[2] ?? "V::Null"})`;
      case "text": return `__ht_text(&${a[0] ?? "V::Null"})`;
      case "fragment": return `__ht_fragment(&${a[0] ?? "V::Null"})`;
      case "when": return `__ht_when(&${a[0] ?? "V::Null"}, &${a[1] ?? "V::Null"})`;
      case "on": return `__ht_on(&${a[0] ?? "V::Null"}, &${a[1] ?? "V::Null"}, &${a[2] ?? "V::Null"})`;
      case "each": return `__ht_each(&${a[0] ?? "V::Null"}, &${a[1] ?? "V::Null"})`;
      case "each_keyed": return `__ht_each_keyed(&${a[0] ?? "V::Null"}, &${a[1] ?? "V::Null"}, &${a[2] ?? "V::Null"})`;
      case "field": return `__ht_field(&${a[0] ?? "V::Null"}, &${a[1] ?? "V::Null"})`;
      case "number_field": return `__ht_number_field(&${a[0] ?? "V::Null"}, &${a[1] ?? "V::Null"})`;
      case "checkbox": return `__ht_checkbox(&${a[0] ?? "V::Null"}, &${a[1] ?? "V::Null"})`;
      case "select_field": return `__ht_select_field(&${a[0] ?? "V::Null"}, &${a[1] ?? "V::Null"}, &${a[2] ?? "V::Null"})`;
      case "ev_value": return `__ht_ev_value(&${a[0] ?? "V::Null"})`;
      case "ev_checked": return `__ht_ev_checked(&${a[0] ?? "V::Null"})`;
      case "ev_key": return `__ht_ev_key(&${a[0] ?? "V::Null"})`;
      case "ev_target": return `__ht_ev_target(&${a[0] ?? "V::Null"})`;
      case "ev_prevent": return `__ht_ev_prevent(&${a[0] ?? "V::Null"})`;
      case "style": return `__ht_style(&__as_str(&${a[0] ?? "V::Str(String::new())"}))`;
      case "scoped": return `__ht_scoped(&__as_str(&${a[0] ?? "V::Str(String::new())"}), &__as_str(&${a[1] ?? "V::Str(String::new())"}), &${a[2] ?? "V::Null"})`;
      case "route": return `__ht_route(&__as_str(&${a[0] ?? "V::Str(String::new())"}), &${a[1] ?? "V::Null"})`;
      case "router": return `__ht_router(&${a[0] ?? "V::Null"})`;
      case "link": return `__ht_link(&__as_str(&${a[0] ?? "V::Str(String::new())"}), &${a[1] ?? "V::Null"}, &${a[2] ?? "V::Null"})`;
      case "navigate": return `__ht_navigate(&__as_str(&${a[0] ?? "V::Str(String::new())"}))`;
      case "route_path": return `V::Str(__ht_path())`;
      case "router_mode": return `__ht_router_mode(&__as_str(&${a[0] ?? "V::Str(String::new())"}))`;
      case "query_fetch": return `__ht_query_fetch(&__as_str(&${a[0] ?? "V::Str(String::new())"}), &__as_str(&${a[1] ?? "V::Str(String::new())"}), &__as_str(&${a[2] ?? "V::Str(String::new())"}))`;
      case "query_json": return `__ht_query_json(&__as_str(&${a[0] ?? "V::Str(String::new())"}))`;
      case "mount": case "hydrate": return `__ht_mount_or_hydrate(&${a[1] ?? "V::Null"})`;
      case "render_to_string": return `__ht_render_to_string(&${a[0] ?? "V::Null"})`;
      case "my_close": return `__net_close_v(&(${a[0] ?? "V::Null"}))`;
      case "multipart_parse": return `__multipart_parse(&${s(0)}, &${s(1)})`;
      case "db_open": case "db_exec": case "db_run": case "db_query": case "db_query_p": case "db_close":
        return `__trap(${rustStr(name + " unavailable in AOT backend - use --native (JS) backend (synchronous SQLite)")}, ${line})`;
      case "respond": return `__respond(__as_i64(&(${a[0] ?? "V::Int(200)"}), ${line}), &${s(1)})`;
      case "html_response": return `__html_response(&${s(0)})`;
      case "json_response": return `__json_response(&(${a[0] ?? "V::Null"}))`;
      case "file_response": return `__file_response(&${s(0)})`;
      case "with_header": return `__with_header(&(${a[0] ?? "V::Null"}), &${s(1)}, &${s(2)})`;
      case "with_cors": return `__with_cors(&(${a[0] ?? "V::Null"}))`;
      case "static_response": return `__static_response(&${s(0)}, &${s(1)})`;
      case "vec_with_capacity": return `__vec_with_capacity(__as_i64(&(${a[0] ?? "V::Int(0)"}), ${line}), ${line})`;
      case "map_with_capacity": return `__map_with_capacity(__as_i64(&(${a[0] ?? "V::Int(0)"}), ${line}), ${line})`;
      case "arena_new": return `__arena_new()`;
      case "arena_alloc": return `__arena_alloc(&(${a[0] ?? "V::Null"}), ${a[1] ?? "V::Null"}, ${line})`;
      case "arena_vec": return `__arena_vec(&(${a[0] ?? "V::Null"}), ${line})`;
      case "arena_string": return `__arena_string(&(${a[0] ?? "V::Null"}), &${s(1)}, ${line})`;
      case "arena_used": return `__arena_used(&(${a[0] ?? "V::Null"}), ${line})`;
      case "arena_count": return `__arena_count(&(${a[0] ?? "V::Null"}), ${line})`;
      case "arena_reset": case "arena_free": return `__arena_reset(&(${a[0] ?? "V::Null"}), ${line})`;
      case "pool_new": return `__pool_new()`;
      case "pool_get": return `__pool_get(&(${a[0] ?? "V::Null"}), ${line})`;
      case "pool_put": return `__pool_put(&(${a[0] ?? "V::Null"}), ${a[1] ?? "V::Null"}, ${line})`;
      case "pool_size": return `__pool_size(&(${a[0] ?? "V::Null"}), ${line})`;
      case "set_new": return `__set_new()`;
      case "url_encode": return `V::Str(__url_encode(&${s(0)}))`;
      case "url_decode": return `V::Str(__url_decode(&${s(0)}))`;
      case "url_query_parse": return `__query_parse(&${s(0)})`;
      case "url_query_build": return `V::Str(__query_build(&(${a[0] ?? "V::Null"})))`;
      case "query_get": return `__query_get(&${s(0)}, &${s(1)})`;
      case "csv_parse": return `__csv_parse_v(&${s(0)})`;
      case "csv_build": return `V::Str(__csv_build(&(${a[0] ?? "V::Null"})))`;
      case "read_bytes": return `__read_bytes(&${s(0)})`;
      case "write_bytes": return `__write_bytes(&${s(0)}, &(${a[1] ?? "V::Null"}))`;
      case "append_file": return `__append_file(&${s(0)}, &${s(1)})`;
      case "base64url_encode": return `V::Str(__b64url_encode(&${s(0)}))`;
      case "base64url_decode": return `__b64url_decode_v(&${s(0)})`;
      case "jwt_sign": return `__jwt_sign(&${s(0)}, &${s(1)})`;
      case "jwt_verify": return `__jwt_verify(&${s(0)}, &${s(1)})`;
      case "jwt_claims": return `__jwt_claims(&${s(0)})`;
      case "parse_cookies": return `__parse_cookies(&${s(0)})`;
      case "make_cookie": return `V::Str(format!("{}={}; Path=/; HttpOnly; Max-Age={}", __as_str(&(${a[0] ?? "V::Null"})), __as_str(&(${a[1] ?? "V::Null"})), __as_i64(&(${a[2] ?? "V::Int(0)"}), ${line})))`;
      case "log_debug": return `__log_write("debug", &${s(0)})`;
      case "log_info": return `__log_write("info", &${s(0)})`;
      case "log_warn": return `__log_write("warn", &${s(0)})`;
      case "log_error": return `__log_write("error", &${s(0)})`;
      case "has_flag": return `__flag_has(&(${a[0] ?? "V::Null"}), &${s(1)})`;
      case "flag_value": return `__flag_value(&(${a[0] ?? "V::Null"}), &${s(1)}, &${s(2)})`;
      case "positionals": return `__positionals(&(${a[0] ?? "V::Null"}))`;
      case "money_parse": return `__money_parse_v(&${s(0)})`;
      case "money_format": return `V::Str(__money_format_cents(__as_i64(&(${a[0] ?? "V::Int(0)"}), ${line})))`;
      case "date_parse_ms": return `__date_parse_ms_v(&${s(0)})`;
      case "date_format_ms": return `V::Str(__format_date_ms(__as_i64(&(${a[0] ?? "V::Int(0)"}), ${line})))`;
      case "map_get_or": return `__map_get(&(${a[0] ?? "V::Null"}), &(${a[1] ?? "V::Null"})).unwrap_or(${a[2] ?? "V::Null"})`;
      case "uuid_v4": return `__uuid_v4()`;
      case "redirect": return `__with_header(&__respond(302, ""), "Location", &${s(0)})`;
      default: return null;
    }
  }

  genMethod(e: any): string {
    const nat = this.nativeVec(e.obj);
    if (nat && e.name === "push") { const t = this.temp(); return `{ let ${t} = ${this.genAs(e.args[0], nat.vec)}; ${nat.rust}.push(${t}); V::Null }`; }
    const direct = this.directCallee(e);
    if (direct) {
      const call = boxed(this.directCall(e, direct), this.nativeSig(direct).ret);
      return direct.async ? `__future(${call})` : call;
    }
    const line = e.sp?.line ?? 0;
    const obj = this.genExpr(e.obj);
    const args = (e.args ?? []).map((a: any) => this.genExpr(a));
    if (e._sig?.node && this.fnByNode.has(e._sig.node)) {
      const rn = this.fnByNode.get(e._sig.node)!;
      const call = `${rn}(vec![${obj}, ${args.join(", ")}], vec![])`;
      return e._sig.node.async ? `__future(${call})` : call;
    }
    const ot: string = e.obj?._ty ?? "unknown";
    const b = baseType(ot);
    if ((e.name === "len" || e.name === "count") && !this.checker.structs.has(b)) return `V::Int(__len(&(${obj}), ${line}))`;
    if (e.name === "is_empty" && !this.checker.structs.has(b)) return `__boolv(__len(&(${obj}), ${line}) == 0)`;
    if (e.name === "push" && !this.checker.structs.has(b)) return `__push(&(${obj}), ${args[0] ?? "V::Null"}, ${line})`;
    if (e.name === "pop" && !this.checker.structs.has(b)) return `__pop_v(&(${obj}), ${line})`;
    return `__callm(&(${obj}), ${rustStr(e.name)}, vec![${args.join(", ")}], ${line})`;
  }

  genMacro(e: any): string {
    const line = e.sp?.line ?? 0;
    const a = (e.args ?? []).map((x: any) => this.genExpr(x));
    const f0 = e.args?.[0];
    const fmtArg = f0?.k === "lit" && f0.litKind === "str" ? rustStr(String(f0.v)) : `&__as_str(&(${a[0]}))`;
    switch (e.name) {
      case "println": return a.length ? `__print(${fmtArg}, &[${a.slice(1).join(", ")}])` : `__print("", &[])`;
      case "print": return a.length ? `__print_raw(${fmtArg}, &[${a.slice(1).join(", ")}])` : `__print_raw("", &[])`;
      case "eprintln": return a.length ? `__eprint(${fmtArg}, &[${a.slice(1).join(", ")}])` : `__eprint("", &[])`;
      case "eprint": return a.length ? `__eprint_raw(${fmtArg}, &[${a.slice(1).join(", ")}])` : `__eprint_raw("", &[])`;
      case "format": return a.length ? `__format_str(${fmtArg}, &[${a.slice(1).join(", ")}])` : `__format_str("", &[])`;
      case "assert": return `{ __assert(__truthy(&(${a[0] ?? "V::Bool(true)"})), &${a[1] ? `__as_str(&(${a[1]}))` : `__strv("assertion failed")`}, ${line}); V::Null }`;
      case "assert_eq": return `{ __assert_eq(&(${a[0] ?? "V::Null"}), &(${a[1] ?? "V::Null"}), &${a[2] ? `__as_str(&(${a[2]}))` : `__strv("assertion failed: left != right")`}, ${line}); V::Null }`;
      case "assert_ne": return `{ __assert_ne(&(${a[0] ?? "V::Null"}), &(${a[1] ?? "V::Null"}), &${a[2] ? `__as_str(&(${a[2]}))` : `__strv("assertion failed: left == right")`}, ${line}); V::Null }`;
      case "panic": case "todo": case "unreachable": return `__trap(&__disp(&(${a[0] ?? `__strv(${rustStr(e.name)})`})), ${line})`;
      case "vec": return `__arrv(vec![${a.join(", ")}])`;
      case "dbg": return `__dbg_value(${a[0] ?? "V::Null"})`;
      default: return `V::Null`;
    }
  }
}


