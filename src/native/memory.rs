// ---- memory ----
fn __room(what: &str, n: i64, line: i64) -> usize {
    if n < 0 { __trap(&format!("{} expects a non-negative capacity", what), line); }
    if n > 100_000_000 { __trap(&format!("{} capacity is too large", what), line); }
    n as usize
}
fn __make_room<T>(list: &mut Vec<T>, what: &str, n: i64, line: i64) {
    let n = __room(what, n, line).saturating_sub(list.len());
    if list.try_reserve(n).is_err() { __trap(&format!("{} capacity is too large", what), line); }
}
fn __vec_with_capacity(n: i64, line: i64) -> Vec<V> { let mut v = vec![]; __make_room(&mut v, "vec_with_capacity()", n, line); v }
fn __map_with_capacity(n: i64, line: i64) -> V { let mut m = __map_from(vec![]); __make_room(&mut m.items, "map_with_capacity()", n, line); V::Map(__dict(m)) }
fn __map_new() -> V { V::Map(__dict(__map_from(vec![]))) }
fn __set_new() -> V { V::Set(__dict(__map_from(vec![]))) }
fn __map_get_or(m: &Dict, k: &V, x: V) -> V { __Map_get(m, k).unwrap_or(x) }
fn __size_of(v: &V) -> i64 {
    match v {
        V::Str(s) => 16 + 2 * __str_len(s),
        V::Arr(a) => 32 + 16 * a.borrow().len() as i64,
        V::Map(m) | V::Set(m) => 64 + 16 * m.borrow().len() as i64,
        V::Obj(o) if !__opaque(&o.borrow()) => { let o = o.borrow(); 64 + 16 * (o.fields.len() + o.items.len()) as i64 }
        _ => 16,
    }
}
/// A value of the runtime that shares its parts with every copy of it.
fn __record(name: &str, items: Vec<V>) -> V { V::Obj(Rc::new(RefCell::new(Obj { name: name.to_string(), variant: false, fields: vec![], items }))) }
fn __record_part(v: &V, i: usize) -> V { match v { V::Obj(o) => o.borrow().items.get(i).cloned().unwrap_or(V::Null), _ => __not_a("record", v) } }
fn __held(v: &V) -> std::cell::RefMut<'_, Obj> { match v { V::Obj(o) => o.borrow_mut(), _ => __not_a("record", v) } }
fn __arena_new() -> V { __record("<Arena>", vec![]) }
fn __arena_alloc(a: &V, v: V) -> V { __held(a).items.push(v.clone()); v }
fn __arena_vec(a: &V) -> V { __arena_alloc(a, __arrv(vec![])) }
fn __arena_string(a: &V, s: &str) -> V { __arena_alloc(a, __strv(s)) }
fn __arena_used(a: &V) -> i64 { __held(a).items.iter().map(__size_of).sum() }
fn __arena_count(a: &V) -> i64 { __held(a).items.len() as i64 }
fn __arena_reset(a: &V) { __held(a).items.clear(); }
fn __pool_new() -> V { __record("<Pool>", vec![]) }
fn __pool_get(p: &V) -> V { __held(p).items.pop().unwrap_or_else(|| __arrv(vec![])) }
fn __pool_put(p: &V, v: V) { __as_vec(&v).borrow_mut().clear(); let mut p = __held(p); if p.items.len() < 64 { p.items.push(v); } }
fn __pool_size(p: &V) -> i64 { __held(p).items.len() as i64 }
