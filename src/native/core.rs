// The runtime of native programs: src/native/prelude.ts puts these files together, rustc compiles
// them once into a library. A built-in function is `__<name>`, a method `__<type>_<name>`, as in
// src/common.ts; the generator reads from their signatures how to call them, so each stands on one line.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream, UdpSocket};
use std::rc::Rc;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};

// ---- values ----
type Arr = Rc<RefCell<Vec<V>>>;
type Dict = Rc<RefCell<HtMap>>;
#[derive(Clone)]
enum V {
    Null,
    Int(i64),
    Float(f64),
    Bool(bool),
    Str(String),
    Arr(Arr),
    /// A struct or enum value, or a handle.
    Obj(Rc<RefCell<Obj>>),
    Map(Dict),
    /// The keys are the elements, the values are nothing.
    Set(Dict),
    Closure(Rc<Closure>),
    /// A variable that a closure shares with others.
    Cell(Rc<RefCell<V>>),
    /// A signal, a computed value or an effect.
    Node(Rc<Node>),
}
struct Obj { name: String, variant: bool, fields: Vec<(String, V)>, items: Vec<V> }
struct Closure { id: usize, caps: Vec<V> }

fn __null() -> V { V::Null }
fn __strv(s: &str) -> V { V::Str(s.to_string()) }
fn __arrv(items: Vec<V>) -> V { V::Arr(Rc::new(RefCell::new(items))) }
fn __obj(name: &str, variant: bool, fields: Vec<(String, V)>, items: Vec<V>) -> V { V::Obj(Rc::new(RefCell::new(Obj { name: name.to_string(), variant, fields, items }))) }
fn __objv(name: &str, fields: Vec<(String, V)>) -> V { __obj(name, false, fields, vec![]) }
fn __variant(name: &str, args: Vec<V>) -> V { __obj(name, true, vec![], args) }
fn __variant_fields(name: &str, fields: Vec<(String, V)>) -> V { __obj(name, true, fields, vec![]) }
fn __closure(id: usize, caps: Vec<V>) -> V { V::Closure(Rc::new(Closure { id, caps })) }
fn __cell(v: V) -> V { V::Cell(Rc::new(RefCell::new(v))) }
fn __dict(m: HtMap) -> Dict { Rc::new(RefCell::new(m)) }
/// A name in angle brackets says that this is no data but a handle, a view or a future: it equals only itself, and a copy is the same one.
fn __opaque(o: &Obj) -> bool { o.name.starts_with('<') }
fn __future(v: V) -> V { __objv("<Future>", vec![("value".to_string(), v)]) }
fn __result_ok(v: V) -> V { __variant("Ok", vec![v]) }
fn __result_err(msg: &str) -> V { __variant("Err", vec![__strv(msg)]) }
fn __result(r: Result<V, String>) -> V { match r { Ok(v) => __result_ok(v), Err(e) => __result_err(&e) } }
fn __opt_some(v: V) -> V { __variant("Some", vec![v]) }
fn __opt_none() -> V { __variant("None", vec![]) }
fn __option(v: Option<V>) -> V { match v { Some(v) => __opt_some(v), None => __opt_none() } }

// ---- traps ----
thread_local! {
    /// The part of the program that a trap ends: 0 all of it, 1 the answer to a request, 2 a thread.
    static __PART: Cell<u8> = Cell::new(0);
}
/// The files of the program after the first one. The upper half of a line number says which one it is in, 0 is the first.
static __FILES: std::sync::OnceLock<&'static [&'static str]> = std::sync::OnceLock::new();
fn __files(names: &'static [&'static str]) { let _ = __FILES.set(names); }
fn __place(line: i64) -> String {
    match __FILES.get().and_then(|names| names.get(((line >> 32) as usize).wrapping_sub(1))) {
        Some(file) => format!("line {} of {}", line & 0xffff_ffff, file),
        None => format!("line {}", line),
    }
}
fn __trap(msg: &str, line: i64) -> ! {
    let part = if cfg!(panic = "unwind") { __PART.with(|p| p.get()) } else { 0 };
    if part < 2 { let _ = writeln!(std::io::stderr(), "error: {} ({})", msg, __place(line)); }
    if part > 0 { std::panic::resume_unwind(Box::new(msg.to_string())); }
    std::process::exit(1);
}
/// Runs f so that a trap in it ends only this part of the program (in a build that can unwind).
fn __guarded<T>(part: u8, f: impl FnOnce() -> T) -> Result<T, String> {
    let before = __PART.with(|p| p.replace(part));
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f));
    __PART.with(|p| p.set(before));
    r.map_err(|e| e.downcast_ref::<String>().cloned().unwrap_or_else(|| "unexpected failure".to_string()))
}
/// Runs f and then, also when f stops with a trap, what has to come after it.
fn __finally<T>(f: impl FnOnce() -> T, after: impl FnOnce()) -> T {
    struct After<F: FnOnce()>(Option<F>);
    impl<F: FnOnce()> Drop for After<F> { fn drop(&mut self) { if let Some(f) = self.0.take() { f() } } }
    let _after = After(Some(after));
    f()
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

// ---- values of a known type ----
// The type engine has seen to it that a value has the type a built-in asks for.
#[cold]
#[inline(never)]
fn __not_a(what: &str, v: &V) -> ! { __trap(&format!("internal: {} is not a {}", __kind(v), what), 0) }
#[inline]
fn __as_text(v: &V) -> &str { match v { V::Str(s) => s, _ => __not_a("text", v) } }
#[inline]
fn __as_vec(v: &V) -> &Arr { match v { V::Arr(a) => a, _ => __not_a("Vec", v) } }
#[inline]
fn __as_dict(v: &V) -> &Dict { match v { V::Map(m) | V::Set(m) => m, _ => __not_a("Map", v) } }
#[inline]
fn __truthy(v: &V) -> bool { match v { V::Bool(b) => *b, _ => __not_a("bool", v) } }
/// The type whose methods a value has, where only the value tells.
fn __kind(v: &V) -> &'static str {
    match v {
        V::Int(_) => "int",
        V::Float(_) => "float",
        V::Bool(_) => "bool",
        V::Str(_) => "str",
        V::Arr(_) => "Vec",
        V::Map(_) => "Map",
        V::Set(_) => "HashSet",
        V::Node(n) => if n.kind == Kind::Effect { "Effect" } else { "Signal" },
        V::Obj(o) => match o.borrow().name.as_str() { "Some" | "None" => "Option", "Ok" | "Err" => "Result", "<Query>" => "Query", _ => "any" },
        _ => "any",
    }
}
fn __type_name(v: &V) -> String { match v { V::Obj(o) => __struct_name(&o.borrow().name).to_string(), _ => __kind(v).to_string() } }
/// A value of a generic struct can carry its whole type.
fn __struct_name(name: &str) -> &str { match name.find('<') { Some(i) if i > 0 => &name[..i], _ => name } }
/// The number of the struct that `v` is, when a method of a `dyn Trait` is called on it.
fn __which(v: &V, names: &[&str]) -> usize { match v { V::Obj(o) => { let o = o.borrow(); names.iter().position(|n| *n == o.name).unwrap_or(names.len()) } _ => names.len() } }
fn __is_var(v: &V, name: &str) -> bool { matches!(v, V::Obj(o) if o.borrow().variant && o.borrow().name == name) }
fn __variant_name(v: &V) -> String { match v { V::Obj(o) if o.borrow().variant => o.borrow().name.clone(), _ => String::new() } }
fn __variant_arg0(v: &V) -> V { match v { V::Obj(o) => o.borrow().items.first().cloned().unwrap_or(V::Null), _ => V::Null } }

// ---- closures ----
// They live in the generated program. The runtime calls them through this hook, so that it can be
// compiled once for all programs. A closure takes its arguments out of the slice.
type __HtCallFn = fn(usize, &mut [V], &[V]) -> V;
static __HT_CALL: OnceLock<__HtCallFn> = OnceLock::new();
fn __ht_install(call: __HtCallFn) { let _ = __HT_CALL.set(call); }
fn __call_value(f: &V, args: &mut [V]) -> V {
    match (f, __HT_CALL.get()) {
        (V::Closure(c), Some(call)) => call(c.id, args, &c.caps),
        _ => __not_a("closure", f),
    }
}
#[inline]
fn __take(args: &mut [V], i: usize) -> V { match args.get_mut(i) { Some(v) => std::mem::replace(v, V::Null), None => V::Null } }
fn __cell_get(c: &Rc<RefCell<V>>) -> V { c.borrow().clone() }
/// The variable that a closure shares with others.
#[inline]
fn __cap_cell(caps: &[V], i: usize) -> &Rc<RefCell<V>> { match &caps[i] { V::Cell(c) => c, v => __not_a("variable", v) } }
fn __cap_cell_get(caps: &[V], i: usize) -> V { __cap_cell(caps, i).borrow().clone() }
fn __cap_cell_set(caps: &[V], i: usize, v: V) { *__cap_cell(caps, i).borrow_mut() = v; }

// ---- fields, ?, .await ----
/// Element i of a tuple or of a struct without field names.
fn __elem(v: &V, i: i64, line: i64) -> V {
    match v {
        V::Arr(a) => a.borrow().get(i as usize).cloned(),
        V::Obj(o) => { let o = o.borrow(); if o.items.is_empty() { o.fields.get(i as usize).map(|f| f.1.clone()) } else { o.items.get(i as usize).cloned() } }
        _ => None,
    }.unwrap_or_else(|| __trap("tuple index out of bounds", line))
}
fn __set_elem(v: &V, i: i64, val: V, line: i64) {
    match v {
        V::Arr(a) => if let Some(x) = a.borrow_mut().get_mut(i as usize) { *x = val; return; },
        V::Obj(o) => {
            let mut o = o.borrow_mut();
            if let Some(x) = o.items.get_mut(i as usize) { *x = val; return; }
            if let Some(f) = o.fields.get_mut(i as usize) { f.1 = val; return; }
        }
        _ => {}
    }
    __trap("tuple index out of bounds", line)
}
fn __get_field(v: &V, name: &str, line: i64) -> V {
    match v {
        V::Obj(o) => {
            let o = o.borrow();
            match o.fields.iter().find(|(k, _)| k == name) { Some((_, x)) => x.clone(), None => __trap(&format!("no field {} on {}", name, o.name), line) }
        }
        _ => __trap(&format!("cannot access field {} on {}", name, __disp(v)), line),
    }
}
fn __set_field(v: &V, name: &str, val: V, line: i64) {
    match v {
        V::Obj(o) => {
            let mut o = o.borrow_mut();
            match o.fields.iter_mut().find(|(k, _)| k == name) { Some(f) => f.1 = val, None => { let o = &o.name; __trap(&format!("no field {} on {}", name, o), line) } }
        }
        _ => __trap(&format!("cannot access field {} on {}", name, __disp(v)), line),
    }
}
/// What stands before a `?`: the value to go on with, or what the function returns.
fn __try_op(v: V, line: i64) -> Result<V, V> {
    let name = __variant_name(&v);
    match name.as_str() { "Some" | "Ok" => Ok(__variant_arg0(&v)), "None" | "Err" => Err(v), _ => __trap("? operator used on a value that is not Option/Result", line) }
}
/// The value of a future, or the value itself.
fn __ready(v: V) -> V { if matches!(&v, V::Obj(o) if o.borrow().name == "<Future>") { __get_field(&v, "value", 0) } else { v } }
fn __await(v: &V, line: i64) -> V {
    if !matches!(v, V::Obj(o) if o.borrow().name == "<Future>") { __trap("await on a non-future value", line); }
    __get_field(v, "value", line)
}

// ---- maps ----
/// Entries in the order in which they came, with an index of their hashes that is made when it pays.
#[derive(Clone)]
struct HtMap { items: Vec<(V, V)>, index: RefCell<HtIndex> }
/// valid: slots has every entry; plain: no two of them have the same hash.
#[derive(Clone, Default)]
struct HtIndex { slots: HashMap<u64, usize>, valid: bool, plain: bool, scans: u32 }
impl std::ops::Deref for HtMap { type Target = Vec<(V, V)>; fn deref(&self) -> &Vec<(V, V)> { &self.items } }
// Who changes the entries themselves makes the index invalid.
impl std::ops::DerefMut for HtMap { fn deref_mut(&mut self) -> &mut Vec<(V, V)> { self.index.get_mut().valid = false; &mut self.items } }
/// The entries have different keys.
fn __map_from(items: Vec<(V, V)>) -> HtMap { HtMap { items, index: RefCell::new(HtIndex::default()) } }
/// Equal keys, as __eq sees them, have the same hash; None for keys that can only be compared.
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
            // A few scans are cheaper than making the index again after every removal.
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
fn __map_get(m: &V, key: &V) -> Option<V> { __Map_get(__as_dict(m), key) }
fn __map_insert(m: &V, key: V, val: V) -> Option<V> { __Map_insert(__as_dict(m), key, val) }
