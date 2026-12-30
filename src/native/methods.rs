// ---- math stdlib ----
fn __int_gcd(a: i64, b: i64) -> i64 { let (mut x, mut y) = (a.abs(), b.abs()); while y != 0 { let t = x % y; x = y; y = t; } x }
fn __int_lcm(a: i64, b: i64, line: i64) -> i64 {
    if a == 0 || b == 0 { return 0; }
    let r = (a.abs() / __int_gcd(a, b)) as i128 * b.abs() as i128;
    if r > __I64_MAX as i128 { __too_large(&r, line) }
    r as i64
}
#[cold]
fn __too_large(what: &dyn std::fmt::Display, line: i64) -> ! { __trap(&format!("overflow: {} does not fit in i64", what), line) }
fn __is_prime(n: i64) -> bool {
    if n < 4 { return n > 1; }
    if n % 2 == 0 || n % 3 == 0 { return false; }
    let mut p = 5i64;
    while (p as i128) * (p as i128) <= n as i128 { if n % p == 0 || n % (p + 2) == 0 { return false; } p += 6; }
    true
}
fn __prime_factors(n: i64) -> Vec<V> {
    let (mut n, mut out) = (n.abs(), vec![]);
    if n < 2 { return out; }
    while n % 2 == 0 { out.push(V::Int(2)); n /= 2; }
    let mut p = 3i64;
    while (p as i128) * (p as i128) <= n as i128 { while n % p == 0 { out.push(V::Int(p)); n /= p; } p += 2; }
    if n > 1 { out.push(V::Int(n)); }
    out
}
fn __binom(n: i64, k: i64, line: i64) -> i64 {
    if n < 0 || k < 0 || k > n { return 0; }
    let k = k.min(n - k);
    let mut r: i128 = 1;
    for i in 1..=k { r = r * ((n - k + i) as i128) / (i as i128); if r > __I64_MAX as i128 { __trap("binom overflow", line); } }
    r as i64
}
fn __mod_pow(b: i64, e: i64, m: i64, line: i64) -> i64 {
    if m <= 0 { __trap("mod_pow: modulus must be positive", line); }
    if e < 0 { __trap("mod_pow: negative exponent is not supported", line); }
    let m = m as i128;
    let (mut r, mut p, mut x) = (1 % m, (b as i128).rem_euclid(m), e);
    while x > 0 { if x & 1 == 1 { r = (r * p) % m; } p = (p * p) % m; x >>= 1; }
    r as i64
}

// ---- methods of numbers ----
#[inline] fn __int_abs(v: i64) -> i64 { v.wrapping_abs() }
#[inline] fn __float_abs(v: f64) -> f64 { v.abs() }
#[inline] fn __num_sqrt(v: f64) -> f64 { v.sqrt() }
#[inline] fn __num_floor(v: f64) -> f64 { v.floor() }
#[inline] fn __num_ceil(v: f64) -> f64 { v.ceil() }
/// Half goes away from zero. f64::round is wrong for 0.49999999999999994 where it calls the C library of MinGW.
#[inline] fn __num_round(v: f64) -> f64 { let t = v.trunc(); if (v - t).abs() >= 0.5 { t + 1f64.copysign(v) } else { t } }
#[inline] fn __num_trunc(v: f64) -> f64 { v.trunc() }
#[inline] fn __num_fract(v: f64) -> f64 { v - v.trunc() }
#[inline] fn __num_sin(v: f64) -> f64 { v.sin() }
#[inline] fn __num_cos(v: f64) -> f64 { v.cos() }
#[inline] fn __num_tan(v: f64) -> f64 { v.tan() }
#[inline] fn __num_ln(v: f64) -> f64 { v.ln() }
#[inline] fn __num_log2(v: f64) -> f64 { v.log2() }
#[inline] fn __num_log10(v: f64) -> f64 { v.log10() }
#[inline] fn __num_exp(v: f64) -> f64 { v.exp() }
#[inline] fn __num_powf(v: f64, n: f64) -> f64 { v.powf(n) }
#[inline] fn __int_min(a: i64, b: i64) -> i64 { a.min(b) }
#[inline] fn __int_max(a: i64, b: i64) -> i64 { a.max(b) }
/// A number wins over NaN.
#[inline] fn __float_min(a: f64, b: f64) -> f64 { if a <= b || b.is_nan() { a } else { b } }
#[inline] fn __float_max(a: f64, b: f64) -> f64 { if a >= b || b.is_nan() { a } else { b } }
#[inline] fn __int_clamp(v: i64, lo: i64, hi: i64, line: i64) -> i64 { if lo > hi { __clamp_fail(lo as f64, hi as f64, line) } v.clamp(lo, hi) }
#[inline] fn __float_clamp(v: f64, lo: f64, hi: f64, line: i64) -> f64 { if !(lo <= hi) { __clamp_fail(lo, hi, line) } if v < lo { lo } else if v > hi { hi } else { v } }
#[cold] fn __clamp_fail(lo: f64, hi: f64, line: i64) -> ! { __trap(&format!("clamp: {} is not at most {}", __num(lo), __num(hi)), line) }
#[inline] fn __int_cmp(a: i64, b: i64) -> i64 { a.cmp(&b) as i64 }
fn __int_partial_cmp(a: i64, b: i64) -> V { __opt_some(V::Int(a.cmp(&b) as i64)) }
fn __float_partial_cmp(a: f64, b: f64) -> V { match a.partial_cmp(&b) { Some(c) => __opt_some(V::Int(c as i64)), None => __opt_none() } }
#[inline] fn __float_signum(v: f64) -> f64 { v.signum() }
#[inline] fn __float_is_nan(v: f64) -> bool { v.is_nan() }
#[inline] fn __float_is_infinite(v: f64) -> bool { v.is_infinite() }
#[inline] fn __float_is_finite(v: f64) -> bool { v.is_finite() }
fn __float_rem_euclid(a: f64, b: f64) -> f64 { a.rem_euclid(b) }
fn __float_div_euclid(a: f64, b: f64) -> f64 { a.div_euclid(b) }
#[inline] fn __int_signum(v: i64) -> i64 { v.signum() }
fn __int_pow(v: i64, n: i64, line: i64) -> i64 {
    if n < 0 { __trap(&format!("pow: the exponent {} is negative", n), line); }
    // None: more than an i64 holds
    let (mut r, mut p, mut k) = (Some(1i64), Some(v), n);
    while k > 0 { if k % 2 == 1 { r = r.zip(p).and_then(|(r, p)| r.checked_mul(p)); } p = p.and_then(|p| p.checked_mul(p)); k /= 2; }
    match r { Some(r) if (-__I64_MAX..=__I64_MAX).contains(&r) => r, _ => __too_large(&format!("{} to the power of {}", v, n), line) }
}
#[inline] fn __int_rem_euclid(a: i64, b: i64, line: i64) -> i64 { let r = __modi(a, b, line); if r < 0 { r + b.abs() } else { r } }
#[inline] fn __int_div_euclid(a: i64, b: i64, line: i64) -> i64 { let q = __divi(a, b, line); if a % b < 0 { if b > 0 { q - 1 } else { q + 1 } } else { q } }
#[inline] fn __int_wrapping_add(a: i64, b: i64) -> i64 { __wrap(a.wrapping_add(b)) }
#[inline] fn __int_wrapping_sub(a: i64, b: i64) -> i64 { __wrap(a.wrapping_sub(b)) }
#[inline] fn __int_wrapping_mul(a: i64, b: i64) -> i64 { __wrap(a.wrapping_mul(b)) }
#[inline] fn __int_wrapping_div(a: i64, b: i64, line: i64) -> i64 { __divi(a, b, line) }
#[inline] fn __int_wrapping_rem(a: i64, b: i64, line: i64) -> i64 { __modi(a, b, line) }
#[inline] fn __int_wrapping_neg(v: i64) -> i64 { __wrap(v.wrapping_neg()) }
#[inline] fn __int_saturating_add(a: i64, b: i64) -> i64 { __saturate(a.saturating_add(b)) }
#[inline] fn __int_saturating_sub(a: i64, b: i64) -> i64 { __saturate(a.saturating_sub(b)) }
#[inline] fn __int_saturating_mul(a: i64, b: i64) -> i64 { __saturate(a.saturating_mul(b)) }
#[inline] fn __int_saturating_div(a: i64, b: i64, line: i64) -> i64 { __saturate(__divi(a, b, line)) }
#[inline] fn __int_saturating_neg(v: i64) -> i64 { __saturate(v.saturating_neg()) }

// ---- methods of str and char ----
#[inline] fn __str_len(s: &str) -> i64 { s.chars().count() as i64 }
#[inline] fn __str_is_empty(s: &str) -> bool { s.is_empty() }
fn __str_get(s: &str, i: i64) -> V { match if i < 0 { None } else { s.chars().nth(i as usize) } { Some(c) => __opt_some(V::Str(c.to_string())), None => __opt_none() } }
fn __str_chars(s: &str) -> Vec<V> { s.chars().map(|c| V::Str(c.to_string())).collect() }
fn __str_split(s: &str, by: &str) -> Vec<V> { if by.is_empty() { __str_chars(s) } else { s.split(by).map(__strv).collect() } }
fn __str_split_whitespace(s: &str) -> Vec<V> { s.split(__space).filter(|x| !x.is_empty()).map(__strv).collect() }
/// What follows the last line break is a line only when there is something.
fn __str_lines(s: &str) -> Vec<V> { s.lines().map(__strv).collect() }
fn __str_bytes(s: &str) -> Vec<V> { s.bytes().map(|b| V::Int(b as i64)).collect() }
fn __str_trim(s: &str) -> String { __trim(s).to_string() }
fn __str_trim_start(s: &str) -> String { s.trim_start_matches(__space).to_string() }
fn __str_trim_end(s: &str) -> String { s.trim_end_matches(__space).to_string() }
fn __str_to_lowercase(s: &str) -> String { s.to_lowercase() }
fn __str_to_uppercase(s: &str) -> String { s.to_uppercase() }
#[inline] fn __str_contains(s: &str, x: &str) -> bool { s.contains(x) }
#[inline] fn __str_starts_with(s: &str, x: &str) -> bool { s.starts_with(x) }
#[inline] fn __str_ends_with(s: &str, x: &str) -> bool { s.ends_with(x) }
fn __str_replace(s: &str, x: &str, by: &str) -> String { s.replace(x, by) }
fn __str_repeat(s: &str, n: i64, line: i64) -> String { s.repeat(__count(n, line)) }
fn __str_min(a: &str, b: &str) -> String { a.min(b).to_string() }
fn __str_max(a: &str, b: &str) -> String { a.max(b).to_string() }
#[inline] fn __str_cmp(a: &str, b: &str) -> i64 { a.cmp(b) as i64 }
fn __str_is_alphabetic(s: &str) -> bool { !s.is_empty() && s.chars().all(char::is_alphabetic) }
fn __str_is_numeric(s: &str) -> bool { __str_is_ascii_digit(s) }
fn __str_is_whitespace(s: &str) -> bool { !s.is_empty() && s.chars().all(__space) }
fn __str_is_ascii_alphabetic(s: &str) -> bool { !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphabetic()) }
fn __str_is_ascii_digit(s: &str) -> bool { !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) }

// ---- methods of Vec ----
/// The elements one after the other. The Vec itself stays free: what a closure does may need it.
struct Each<'a> { v: &'a Arr, i: usize }
impl<'a> Iterator for Each<'a> {
    type Item = V;
    fn next(&mut self) -> Option<V> { let x = self.v.borrow().get(self.i).cloned(); self.i += 1; x }
}
fn __each_of(v: &Arr) -> Each<'_> { Each { v, i: 0 } }
#[inline] fn __yes(f: &V, x: &V) -> bool { __truthy(&__call_value(f, &mut [x.clone()])) }
#[inline] fn __Vec_len(v: &Arr) -> i64 { v.borrow().len() as i64 }
#[inline] fn __Vec_is_empty(v: &Arr) -> bool { v.borrow().is_empty() }
fn __Vec_capacity(v: &Arr) -> i64 { v.borrow().capacity() as i64 }
fn __Vec_reserve(v: &Arr, n: i64, line: i64) { __make_room(&mut v.borrow_mut(), "reserve()", n, line) }
fn __Vec_shrink_to_fit(v: &Arr) { v.borrow_mut().shrink_to_fit(); }
fn __Vec_clear(v: &Arr) { v.borrow_mut().clear(); }
#[inline] fn __Vec_push(v: &Arr, x: V) { v.borrow_mut().push(x); }
fn __Vec_pop(v: &Arr) -> Option<V> { v.borrow_mut().pop() }
fn __Vec_insert(v: &Arr, i: i64, x: V, line: i64) {
    let mut v = v.borrow_mut();
    if i < 0 || i as usize > v.len() { __trap("insert index out of bounds", line); }
    v.insert(i as usize, x);
}
fn __Vec_get(v: &Arr, i: i64) -> Option<V> { if i < 0 { None } else { v.borrow().get(i as usize).cloned() } }
fn __Vec_first(v: &Arr) -> Option<V> { v.borrow().first().cloned() }
fn __Vec_last(v: &Arr) -> Option<V> { v.borrow().last().cloned() }
fn __Vec_contains(v: &Arr, x: &V) -> bool { v.borrow().iter().any(|y| __eq(y, x)) }
fn __Vec_join(v: &Arr, by: &str) -> String {
    let mut out = String::new();
    for (i, x) in v.borrow().iter().enumerate() { if i > 0 { out.push_str(by); } __disp_into(&mut out, x, false); }
    out
}
/// The elements in a Vec of their own; they are the same ones.
fn __Vec_iter(v: &Arr) -> Vec<V> { v.borrow().clone() }
fn __Vec_bytes(v: &Arr) -> Vec<V> { v.borrow().clone() }
fn __Vec_map(v: &Arr, f: &V) -> Vec<V> { let mut out = Vec::with_capacity(v.borrow().len()); for x in __each_of(v) { out.push(__call_value(f, &mut [x])); } out }
fn __Vec_filter(v: &Arr, f: &V) -> Vec<V> { __each_of(v).filter(|x| __yes(f, x)).collect() }
fn __Vec_retain(v: &Arr, f: &V) { let kept = __Vec_filter(v, f); *v.borrow_mut() = kept; }
fn __Vec_fold(v: &Arr, a: V, f: &V) -> V { __each_of(v).fold(a, |a, x| __call_value(f, &mut [a, x])) }
fn __Vec_reduce(v: &Arr, f: &V) -> Option<V> { __each_of(v).reduce(|a, x| __call_value(f, &mut [a, x])) }
fn __Vec_sum(v: &Arr, line: i64) -> i64 {
    v.borrow().iter().fold(0i64, |n, x| { let r = n + __as_i64(x, line); if r.abs() > __I64_MAX { __too_large(&r, line) } r })
}
/// The same where only the elements tell their type.
fn __Vec_sum_any(v: &Arr) -> V { __each_of(v).fold(V::Int(0), |a, x| __arith("+", &a, &x, 0)) }
fn __Vec_sum_float(v: &Arr) -> f64 { v.borrow().iter().fold(0.0, |n, x| n + __as_f64(x)) }
fn __Vec_find(v: &Arr, f: &V) -> Option<V> { __each_of(v).find(|x| __yes(f, x)) }
fn __Vec_any(v: &Arr, f: &V) -> bool { __each_of(v).any(|x| __yes(f, &x)) }
fn __Vec_all(v: &Arr, f: &V) -> bool { __each_of(v).all(|x| __yes(f, &x)) }
fn __Vec_enumerate(v: &Arr) -> Vec<V> { v.borrow().iter().enumerate().map(|(i, x)| __arrv(vec![V::Int(i as i64), x.clone()])).collect() }
fn __Vec_zip(v: &Arr, w: &Arr) -> Vec<V> { v.borrow().iter().zip(w.borrow().iter()).map(|(x, y)| __arrv(vec![x.clone(), y.clone()])).collect() }
fn __Vec_repeat(v: &Arr, n: i64, line: i64) -> Vec<V> { let v = v.borrow(); (0..__count(n, line)).flat_map(|_| v.iter().map(__clone)).collect() }
fn __Vec_min(v: &Arr) -> Option<V> { __best(__each_of(v), true, __cmp_val) }
fn __Vec_max(v: &Arr) -> Option<V> { __best(__each_of(v), false, __cmp_val) }
fn __Vec_min_by(v: &Arr, f: &V) -> Option<V> { __best(__each_of(v), true, |a, b| __order(f, a, b)) }
fn __Vec_max_by(v: &Arr, f: &V) -> Option<V> { __best(__each_of(v), false, |a, b| __order(f, a, b)) }
fn __Vec_sort(v: &Arr) {
    let mut v = v.borrow_mut();
    if v.iter().all(|x| matches!(x, V::Int(_))) { v.sort_by_key(|x| __as_i64(x, 0)); } else { v.sort_by(|a, b| __cmp_val(a, b).cmp(&0)); }
}
/// A stable merge sort. It ends with some order also when cmp contradicts itself; the one of Rust may panic.
fn __sorted<T>(items: Vec<T>, cmp: impl Fn(&T, &T) -> i64) -> Vec<T> {
    let n = items.len();
    let (mut from, mut to): (Vec<usize>, Vec<usize>) = ((0..n).collect(), vec![0; n]);
    let mut width = 1;
    while width < n {
        for lo in (0..n).step_by(2 * width) {
            let (mid, hi) = ((lo + width).min(n), (lo + 2 * width).min(n));
            let (mut i, mut j) = (lo, mid);
            if mid == hi || cmp(&items[from[mid]], &items[from[mid - 1]]) >= 0 { to[lo..hi].copy_from_slice(&from[lo..hi]); continue; }
            for k in lo..hi {
                let right = j < hi && (i == mid || cmp(&items[from[j]], &items[from[i]]) < 0);
                to[k] = if right { j += 1; from[j - 1] } else { i += 1; from[i - 1] };
            }
        }
        std::mem::swap(&mut from, &mut to);
        width *= 2;
    }
    let mut items: Vec<Option<T>> = items.into_iter().map(Some).collect();
    from.into_iter().filter_map(|i| items[i].take()).collect()
}
fn __Vec_sort_by(v: &Arr, f: &V) { let items = v.borrow().clone(); let done = __sorted(items, |a, b| __order(f, a, b)); *v.borrow_mut() = done; }
fn __Vec_sort_by_key(v: &Arr, f: &V) {
    let mut keyed: Vec<(V, V)> = __each_of(v).map(|x| (__call_value(f, &mut [x.clone()]), x)).collect();
    keyed.sort_by(|a, b| __cmp_val(&a.0, &b.0).cmp(&0));
    *v.borrow_mut() = keyed.into_iter().map(|e| e.1).collect();
}
fn __Vec_reverse(v: &Arr) { v.borrow_mut().reverse(); }
fn __Vec_dedup(v: &Arr) { v.borrow_mut().dedup_by(|x, last| __eq(x, last)); }

// ---- methods of Map and HashSet ----
fn __Map_len(m: &Dict) -> i64 { m.borrow().len() as i64 }
fn __Map_is_empty(m: &Dict) -> bool { m.borrow().is_empty() }
fn __Map_capacity(m: &Dict) -> i64 { m.borrow().capacity() as i64 }
fn __Map_reserve(m: &Dict, n: i64, line: i64) { __make_room(&mut m.borrow_mut().items, "reserve()", n, line) }
fn __Map_shrink_to_fit(m: &Dict) { m.borrow_mut().items.shrink_to_fit(); }
fn __Map_clear(m: &Dict) { m.borrow_mut().clear(); }
fn __Map_get(m: &Dict, k: &V) -> Option<V> { let m = m.borrow(); m.find(k).map(|i| m.items[i].1.clone()) }
fn __Map_insert(m: &Dict, k: V, v: V) -> Option<V> { m.borrow_mut().put(k, v) }
fn __Map_remove(m: &Dict, k: &V) -> Option<V> { let mut m = m.borrow_mut(); let i = m.find(k)?; Some(m.remove(i).1) }
fn __Map_contains_key(m: &Dict, k: &V) -> bool { m.borrow().find(k).is_some() }
fn __Map_keys(m: &Dict) -> Vec<V> { m.borrow().iter().map(|e| e.0.clone()).collect() }
fn __Map_values(m: &Dict) -> Vec<V> { m.borrow().iter().map(|e| e.1.clone()).collect() }
fn __HashSet_len(s: &Dict) -> i64 { __Map_len(s) }
fn __HashSet_is_empty(s: &Dict) -> bool { __Map_is_empty(s) }
fn __HashSet_clear(s: &Dict) { __Map_clear(s) }
fn __HashSet_insert(s: &Dict, x: V) -> bool { let mut s = s.borrow_mut(); if s.find(&x).is_some() { false } else { s.put(x, V::Null); true } }
fn __HashSet_remove(s: &Dict, x: &V) -> bool { __Map_remove(s, x).is_some() }
fn __HashSet_contains(s: &Dict, x: &V) -> bool { __Map_contains_key(s, x) }
fn __HashSet_to_vec(s: &Dict) -> Vec<V> { __Map_keys(s) }
/// The elements are different ones.
fn __set_of(items: impl Iterator<Item = V>) -> V { V::Set(__dict(__map_from(items.map(|x| (x, V::Null)).collect()))) }
fn __HashSet_union(s: &Dict, t: &Dict) -> V { __set_of(__Map_keys(s).into_iter().chain(__Map_keys(t).into_iter().filter(|x| !__Map_contains_key(s, x)))) }
fn __HashSet_intersection(s: &Dict, t: &Dict) -> V { __set_of(__Map_keys(s).into_iter().filter(|x| __Map_contains_key(t, x))) }
fn __HashSet_difference(s: &Dict, t: &Dict) -> V { __set_of(__Map_keys(s).into_iter().filter(|x| !__Map_contains_key(t, x))) }

// ---- methods of Option and Result ----
fn __Option_is_some(o: &V) -> bool { __is_var(o, "Some") }
fn __Option_is_none(o: &V) -> bool { __is_var(o, "None") }
fn __Option_unwrap(o: &V, line: i64) -> V { if __is_var(o, "None") { __trap("called `Option::unwrap()` on a `None` value", line) } __variant_arg0(o) }
fn __Option_expect(o: &V, message: &str, line: i64) -> V { if __is_var(o, "None") { __trap(message, line) } __variant_arg0(o) }
fn __Option_unwrap_or(o: &V, x: V) -> V { if __is_var(o, "None") { x } else { __variant_arg0(o) } }
fn __Option_unwrap_or_else(o: &V, f: &V) -> V { if __is_var(o, "None") { __call_value(f, &mut []) } else { __variant_arg0(o) } }
fn __Option_map(o: &V, f: &V) -> V { if __is_var(o, "None") { o.clone() } else { __opt_some(__call_value(f, &mut [__variant_arg0(o)])) } }
fn __Option_and_then(o: &V, f: &V) -> V { if __is_var(o, "None") { o.clone() } else { __call_value(f, &mut [__variant_arg0(o)]) } }
fn __Option_flatten(o: &V) -> V { if __is_var(o, "None") { o.clone() } else { __variant_arg0(o) } }
fn __Result_is_ok(r: &V) -> bool { __is_var(r, "Ok") }
fn __Result_is_err(r: &V) -> bool { __is_var(r, "Err") }
fn __Result_unwrap(r: &V, line: i64) -> V { if __is_var(r, "Err") { __trap(&format!("called `Result::unwrap()` on an `Err` value: {}", __disp_debug(&__variant_arg0(r))), line) } __variant_arg0(r) }
fn __Result_expect(r: &V, message: &str, line: i64) -> V { if __is_var(r, "Err") { __trap(&format!("{}: {}", message, __disp_debug(&__variant_arg0(r))), line) } __variant_arg0(r) }
fn __Result_unwrap_or(r: &V, x: V) -> V { if __is_var(r, "Err") { x } else { __variant_arg0(r) } }
fn __Result_unwrap_or_else(r: &V, f: &V) -> V { if __is_var(r, "Err") { __call_value(f, &mut [__variant_arg0(r)]) } else { __variant_arg0(r) } }
fn __Result_ok(r: &V) -> Option<V> { if __is_var(r, "Err") { None } else { Some(__variant_arg0(r)) } }
fn __Result_map(r: &V, f: &V) -> V { if __is_var(r, "Err") { r.clone() } else { __result_ok(__call_value(f, &mut [__variant_arg0(r)])) } }
fn __Result_and_then(r: &V, f: &V) -> V { if __is_var(r, "Err") { r.clone() } else { __call_value(f, &mut [__variant_arg0(r)]) } }

// ---- methods that every type has ----
fn __to_string(v: &V) -> String { __disp(v) }
