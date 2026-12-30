// ---- sin, cos, tan, exp, ln, log2, log10 and powers of floats ----
// As in src/math.ts, where the method is explained: the answer is always the float nearest to the exact
// value. The quick way takes the same steps; big integers decide where it leaves two floats possible.
// prelude.ts makes the tables (__M_SIN, __M_EXP, __M_LN) and the long constants from src/math.ts.

/// 2^s for s in -1074..=1023.
#[inline] fn __m_two(s: i64) -> f64 { f64::from_bits(if s < -1022 { 1 << (s + 1074) } else { ((s + 1023) as u64) << 52 }) }
/// |x| as m·2^e, where m has 53 bits.
fn __m_bits(x: f64) -> (u64, i64) {
    let small = x.abs() < f64::MIN_POSITIVE;
    let b = if small { x * 18014398509481984.0 } else { x }.to_bits();
    (b & 0xfffffffffffff | 1 << 52, (b >> 52 & 2047) as i64 - if small { 1129 } else { 1075 })
}

// Big numbers: N limbs, the lowest first; the point stands before the last one.
type __Big<const N: usize> = [u64; N];
fn __m_add<const N: usize>(a: &__Big<N>, b: &__Big<N>) -> __Big<N> { let mut c = 0u128; std::array::from_fn(|i| { c = (c >> 64) + a[i] as u128 + b[i] as u128; c as u64 }) }
fn __m_sub<const N: usize>(a: &__Big<N>, b: &__Big<N>) -> __Big<N> { let mut c = 0i128; std::array::from_fn(|i| { c = (c >> 64) + a[i] as i128 - b[i] as i128; c as u64 }) }
fn __m_less<const N: usize>(a: &__Big<N>, b: &__Big<N>) -> bool { a.iter().rev().lt(b.iter().rev()) }
fn __m_times<const N: usize>(a: &__Big<N>, m: u64) -> __Big<N> { let mut c = 0u128; std::array::from_fn(|i| { c = (c >> 64) + a[i] as u128 * m as u128; c as u64 }) }
fn __m_div<const N: usize>(a: &__Big<N>, d: u64) -> __Big<N> {
    let (mut q, mut rest) = ([0; N], 0u128);
    for i in (0..N).rev() {
        if d >> 32 == 0 { // two steps that the processor divides at once
            let high = (rest as u64) << 32 | a[i] >> 32;
            let low = (high % d) << 32 | a[i] & 0xffffffff;
            q[i] = (high / d) << 32 | low / d;
            rest = (low % d) as u128;
        } else { rest = rest << 64 | a[i] as u128; q[i] = (rest / d as u128) as u64; rest %= d as u128; }
    }
    q
}
fn __m_mul<const N: usize>(a: &__Big<N>, b: &__Big<N>) -> __Big<N> {
    let (mut r, mut sum) = ([0; N], 0u128);
    for c in 0..2 * N - 1 {
        let mut over = 0u128;
        for i in c.saturating_sub(N - 1)..=c.min(N - 1) { let (s, o) = sum.overflowing_add(a[i] as u128 * b[c - i] as u128); sum = s; over += o as u128; }
        if c + 1 >= N { r[c + 1 - N] = sum as u64; }
        sum = sum >> 64 | over << 64;
    }
    r
}
/// a·2^s
fn __m_shift<const N: usize>(a: &__Big<N>, s: i64) -> __Big<N> {
    let limb = |i: i64| if i < 0 { 0 } else { a.get(i as usize).copied().unwrap_or(0) };
    std::array::from_fn(|i| { let p = 64 * i as i64 - s; let (i, s) = (p.div_euclid(64), p.rem_euclid(64)); ((limb(i) as u128 | (limb(i + 1) as u128) << 64) >> s) as u64 })
}
/// a / b, 43 bits more in every step. What is left never gets below 0.
fn __m_quotient<const N: usize>(a: &__Big<N>, b: &__Big<N>) -> __Big<N> {
    let (mut q, mut rest, d) = ([0; N], *a, __m_near(b, 0));
    for _ in 0..2 * N {
        let (m, e) = __m_bits(__m_near(&rest, 0) / d * (1.0 - 1e-13));
        let mut part = [0; N];
        part[0] = m;
        part = __m_shift(&part, e + 64 * (N as i64 - 1));
        q = __m_add(&q, &part);
        rest = __m_sub(&rest, &__m_mul(&part, b));
    }
    q
}
fn __m_top<const N: usize>(a: &[u64]) -> __Big<N> { std::array::from_fn(|i| a[a.len() - N + i]) }

/// |x| in turns, 2·pi each, without the whole ones. The last limb is 0.
fn __m_turns<const N: usize>(x: f64) -> __Big<N> {
    let (m, e) = __m_bits(x);
    let word = |i: i64| if i < 0 { 0 } else { __M_INV_2PI[i as usize] as u128 };
    // the bits of 1/(2·pi) that are worth less than 1 after times 2^e; one limb more than needed
    let bits = |p: i64| { let (i, s) = (p.div_euclid(64), p.rem_euclid(64)); ((word(i) << 64 | word(i + 1)) >> (64 - s)) as u64 };
    let mut c = (bits(e + 64 * (N as i64 - 1)) as u128 * m as u128) >> 64;
    std::array::from_fn(|i| if i + 1 < N { c += bits(e + 64 * (N - 2 - i) as i64) as u128 * m as u128; let r = c as u64; c >>= 64; r } else { 0 })
}
/// sin (first = 1) or cos (first = 0) of t.
fn __m_series<const N: usize>(t: &__Big<N>, first: u64) -> __Big<N> {
    let z = __m_mul(t, t);
    let mut a = if first == 1 { *t } else { let mut one = [0; N]; one[N - 1] = 1; one };
    let (mut sum, mut i) = (a, first + 1);
    while a != [0; N] { a = __m_div(&__m_mul(&a, &z), i * (i + 1)); sum = if (i - first) & 2 == 0 { __m_sub(&sum, &a) } else { __m_add(&sum, &a) }; i += 2; }
    sum
}
/// |ln x|, and whether ln x is negative.
fn __m_ln_big<const N: usize>(x: f64) -> (__Big<N>, bool) {
    let (m, mut e) = __m_bits(x);
    let mut one = 1u64 << 52;
    if m > 6369051672525772 { one *= 2; e += 1; } // m/one is in 0.7..1.42
    let mut t = [0; N];
    t[N - 1] = m.abs_diff(one);
    t = __m_div(&t, m + one);
    let (z, mut sum, mut i) = (__m_mul(&t, &t), t, 3);
    while t != [0; N] { t = __m_mul(&t, &z); sum = __m_add(&sum, &__m_div(&t, i)); i += 2; }
    let (k, sum) = (__m_times(&__m_top(&__M_LN2), (e + 52).unsigned_abs()), __m_add(&sum, &sum));
    if e + 52 == 0 { (sum, m < one) } else { (if (e + 52 < 0) == (m < one) { __m_add(&k, &sum) } else { __m_sub(&k, &sum) }, e + 52 < 0) }
}
/// e^x or e^-x, as a number and the power of two that belongs to it.
fn __m_exp_big<const N: usize>(x: &__Big<N>, negative: bool) -> (__Big<N>, i64) {
    let ln2: __Big<N> = __m_top(&__M_LN2);
    let mut k = ((x[N - 1] as f64 + x[N - 2] as f64 / 18446744073709551616.0) * 1.4426950408889634) as u64;
    if negative { while __m_less(&__m_times(&ln2, k), x) { k += 1; } } else { while __m_less(x, &__m_times(&ln2, k)) { k -= 1; } }
    let whole = __m_times(&ln2, k);
    let t = __m_shift(&if negative { __m_sub(&whole, x) } else { __m_sub(x, &whole) }, -8);
    let mut a = [0; N];
    a[N - 1] = 1;
    let (mut sum, mut i) = (a, 1);
    while a != [0; N] { a = __m_div(&__m_mul(&a, &t), i); sum = __m_add(&sum, &a); i += 1; }
    for _ in 0..8 { sum = __m_mul(&sum, &sum); }
    (sum, if negative { -(k as i64) } else { k as i64 })
}
/// The float nearest to a·2^k; one below 2^-1022 has fewer bits.
fn __m_near<const N: usize>(a: &__Big<N>, k: i64) -> f64 {
    let point = 64 * (N as i64 - 1);
    let Some(top) = (0..N).rev().find(|&i| a[i] != 0) else { return 0.0 };
    let drop = (64 * top as i64 + 11 - a[top].leading_zeros() as i64).max(point - k - 1074);
    let (v, s) = ((__m_shift(a, 1 - drop)[0] + 1) >> 1, drop + k - point);
    if s > 971 { f64::INFINITY } else { v as f64 * __m_two(s) }
}
/// f(x), or x^y, from big numbers; None: N limbs are not enough to tell.
fn __m_try<const N: usize>(f: u8, x: f64, y: f64) -> Option<f64> {
    let (mut wrong, mut k, mut negative) = ([0; N], 0, false);
    wrong[0] = 1 << 24;
    let value: __Big<N> = match f {
        b'e' | b'p' => {
            let (m, e) = __m_bits(if f == b'e' { x } else { y });
            let (v, minus) = if f == b'e' { let mut v = [0; N]; v[N - 1] = m; (v, x < 0.0) } else { let (v, minus) = __m_ln_big::<N>(x); (__m_times(&v, m), minus != (y < 0.0)) };
            let (v, p) = __m_exp_big(&__m_shift(&v, e), minus);
            k = p;
            v
        }
        b'l' | b'2' | b'1' => {
            let (v, minus) = __m_ln_big::<N>(x);
            negative = minus;
            if f == b'l' { v } else { __m_mul(&v, &__m_top(if f == b'2' { &__M_LOG2_E } else { &__M_LOG10_E })) }
        }
        _ => {
            // a quarter of a turn has the angle t or, counted from the other side, 1 - t
            let mut t = __m_shift(&__m_turns::<N>(x), 2);
            let quarter = t[N - 1] + (t[N - 2] >> 63);
            let back = t[N - 2] >> 63 == 1;
            t[N - 1] = 0;
            if back { let mut one = [0; N]; one[N - 1] = 1; t = __m_sub(&one, &t); }
            let t = __m_mul(&t, &__m_top(&__M_PI_2));
            let part = |q: u64| (__m_series(&t, 1 - (q & 1)), (q & 2 != 0) != (back && q & 1 == 0));
            let (s, minus) = part(if f == b'c' { quarter + 1 } else { quarter });
            negative = minus != (x < 0.0 && f != b'c');
            if f == b't' {
                let (c, other) = part(quarter + 1);
                negative ^= other;
                let q = __m_quotient(&s, &c);
                let small = c.iter().rev().map(|l| l.leading_zeros() as i64).scan(true, |go, z| { let r = *go; *go &= z == 64; r.then_some(z) }).sum::<i64>() - 63;
                let mut size = q;
                size[N - 1] += 2;
                wrong = __m_shift(&size, 25 + small - 64 * (N as i64 - 1));
                q
            } else { s }
        }
    };
    let (low, high) = (if __m_less(&value, &wrong) { -1.0 } else { __m_near(&__m_sub(&value, &wrong), k) }, __m_near(&__m_add(&value, &wrong), k));
    (low == high).then_some(if negative { -low } else { low })
}
#[cold]
#[inline(never)]
fn __m_exact(f: u8, x: f64, y: f64) -> f64 {
    // with 704 bits an answer is only left open if the exact value lies within 2^-600 of the middle between two floats
    (if f == b'p' { __m_tie(x, y) } else { None }).or_else(|| __m_try::<4>(f, x, y)).or_else(|| __m_try::<12>(f, x, y)).unwrap_or(f64::NAN)
}
/// x^y when it can lie right in the middle between two floats, which no approximation would ever tell.
fn __m_tie(x: f64, mut y: f64) -> Option<f64> {
    let (mut m, mut e) = __m_bits(x);
    e += m.trailing_zeros() as i64;
    m >>= m.trailing_zeros();
    while y.fract() != 0.0 { // x^y is the root of x to the power of 2y
        let r = (m as f64).sqrt() as u64;
        if e % 2 != 0 || r * r != m { return None; }
        m = r; e /= 2; y *= 2.0;
    }
    if m > 1 && !(y > 0.0 && y < 35.0) { return None; } // 3^34 has 54 bits
    let (p, s) = (if m == 1 { 1 } else { m.checked_pow(y as u32)? }, e as f64 * y);
    if p >= 1 << if s < -1000.0 { 53 } else { 54 } { return None; }
    Some(if s > 1023.0 { f64::INFINITY } else if s < -1900.0 { 0.0 } else if s < -1000.0 { p as f64 * __m_two(s as i64 + 900) * __m_two(-900) } else { p as f64 * __m_two(s as i64) })
}

/// The nearest whole number, also as an integer when it has less than 32 bits.
#[inline] fn __m_whole(x: f64) -> (f64, i64) { let t = x + 6755399441055744.0; (t - 6755399441055744.0, t.to_bits() as i32 as i64) }
/// x less k·pi/512 in two parts, and the whole number k. Wrong by less than 2^-86, and by less than (|k| + 64)·3e-42 where the first part is below 1e-5.
#[inline] fn __m_reduce(x: f64) -> (f64, f64, i64) {
    let (k, n) = __m_whole(x * 162.97466172610083);
    if k.abs() <= 8192.0 {
        let a = x - k * 0.006135923151546763;
        if a.abs() >= 1e-5 || k == 0.0 { return (a, k * 4.197791623035915e-15, n); }
    } else if !(k.abs() <= 67108864.0) { return __m_reduce_big(x); }
    // four parts of pi/512, of which three have 27 bits: only the last product is rounded
    let (t, u) = (x - k * 0.006135923147667199, k * 3.875365740119152e-12);
    let a = t - u;
    let v = a - t;
    let b = (t - (a - v)) - (u + v);
    if a.abs() >= 1e-5 { return (a, b + k * 1.9449204103573435e-19, n); }
    let u = k * -1.9449204029218398e-19;
    let c = a - u;
    let v = c - a;
    let w = (b + ((a - (c - v)) - (u + v))) + k * 7.435503757887995e-28;
    let h = c + w;
    (h, w - (h - c), n)
}
#[cold]
fn __m_reduce_big(x: f64) -> (f64, f64, i64) {
    // the turns in steps of pi/512: a whole number and what is left, as a signed fraction
    let t = __m_turns::<4>(x);
    let rest = (((t[2] as u128) << 64 | t[1] as u128) << 10 | (t[0] >> 54) as u128) as i128;
    let k = (t[2] >> 54) as i64 + (rest < 0) as i64;
    let r = __m_mul(&[rest.unsigned_abs() as u64, (rest.unsigned_abs() >> 64) as u64, 0], &__m_top::<3>(&__M_PI_2));
    let r = (r[1] as u128) << 64 | r[0] as u128; // times pi/2, for 2^-8 of it
    let (a, unit) = (r as f64, if (rest < 0) != (x < 0.0) { -__m_two(-136) } else { __m_two(-136) });
    (a * unit, r.wrapping_sub(a as u128) as i128 as f64 * unit, if x < 0.0 { -k } else { k })
}
/// cos r - 1 and sin r - r
#[inline] fn __m_curve(r: f64) -> (f64, f64) {
    let z = r * r;
    (z * (-0.5 + z * (0.041666666666666664 - z * 0.001388888888888889)), r * z * (-0.16666666666666666 + z * (0.008333333333333333 - z * 0.0001984126984126984)))
}
/// sin(n·pi/512 + a + w) in two parts, and how much they are wrong, apart from 7e-21 of the first one.
#[inline] fn __m_part(n: i64, a: f64, w: f64, u: f64, v: f64) -> (f64, f64, f64) {
    let j = (n & 255) as usize;
    let i = 2 * if n & 256 == 0 { j } else { 256 - j };
    let f = if n & 512 == 0 { 1.0 } else { -1.0 };
    let g = if n & 256 == 0 { f } else { -f };
    if i == 0 { return (a * g, (w + v) * g, (n.abs() + 320) as f64 * 3e-42); }
    // sin and cos of n·pi/512
    let (s1, s2, c1, c2) = (__M_SIN[i] * f, __M_SIN[i + 1] * f, __M_SIN[512 - i] * g, __M_SIN[513 - i] * g);
    let r = a + w;
    let b = (r + 393216.0) - 393216.0;
    let m = c1 * b;
    let h = s1 + m;
    (h, ((s1 - h) + m) + (s2 + (c1 * ((a - b) + w) + c2 * r + ((s1 + s2) * u + (c1 + c2) * v))), 2.2e-23)
}
fn __m_sin(x: f64, turn: i64) -> f64 {
    let (a, w, n) = __m_reduce(x);
    let (u, v) = __m_curve(a + w);
    let (h, l, wrong) = __m_part(n + turn, a, w, u, v);
    let e = h.abs() * 7e-21 + wrong;
    let y = h + (l + e);
    if y == h + (l - e) { y } else { __m_exact(if turn == 0 { b's' } else { b'c' }, x, 0.0) }
}
fn __num_sin(x: f64) -> f64 {
    if x.abs() < 0.003 {
        let (l, e) = (-__m_curve(x).1, x * 3e-21);
        let y = x - (l - e);
        return if y == x - (l + e) { y } else { __m_exact(b's', x, 0.0) };
    }
    if x.is_finite() { __m_sin(x, 0) } else { f64::NAN }
}
fn __num_cos(x: f64) -> f64 { if x.is_finite() { __m_sin(x, 256) } else { f64::NAN } }
fn __num_tan(x: f64) -> f64 {
    if x.abs() < 0.003 {
        let z = x * x;
        let (l, e) = (x * z * (0.3333333333333333 + z * (0.13333333333333333 + z * 0.05396825396825397)), x * 3e-21);
        let y = x + (l + e);
        return if y == x + (l - e) { y } else { __m_exact(b't', x, 0.0) };
    }
    if !x.is_finite() { return f64::NAN; }
    let (a, w, n) = __m_reduce(x);
    let (u, v) = __m_curve(a + w);
    let ((h, l, wrong), (g, o, wrong2)) = (__m_part(n, a, w, u, v), __m_part(n + 256, a, w, u, v));
    let (sin, cos) = (h + l, g + o);
    let (sin2, cos2, one) = (l - (sin - h), o - (cos - g), 1.0 / cos);
    let q = sin * one;
    // q is wrong by (sin + sin2 - q·(cos + cos2)) / cos
    let (p, less) = __m_product(q, cos);
    let rest = ((sin - p) - less + (sin2 - q * cos2)) * one;
    let e = q.abs() * 1.42e-20 + (wrong + q.abs() * wrong2) * one.abs();
    let y = q + (rest + e);
    if y == q + (rest - e) { y } else { __m_exact(b't', x, 0.0) }
}
/// a·b in two parts.
#[inline] fn __m_product(a: f64, b: f64) -> (f64, f64) {
    let (p, u, v) = (a * b, a * 134217729.0, b * 134217729.0);
    let (a1, b1) = (u - (u - a), v - (v - b));
    let (a2, b2) = (a - a1, b - b1);
    (p, ((a1 * b1 - p) + a1 * b2 + a2 * b1) + a2 * b2)
}
/// ln x of a positive float in two parts, and the most that they are wrong.
#[inline] fn __m_ln(mut x: f64) -> (f64, f64, f64) {
    let mut bias = 1023;
    if x < f64::MIN_POSITIVE { x *= 18014398509481984.0; bias = 1077; }
    let n = x.to_bits();
    let i = (n >> 45 & 127) as usize;
    let k = (n >> 52) as i64 - bias + (i >= 53) as i64;
    if k == 0 && (i == 0 || i == 127) { // the series of ln(1 + r); a has the first bits of r, s the others
        let r = x - 1.0;
        let a = (r + 50331648.0) - 50331648.0;
        let (s, q) = (r - a, 0.5 * a * a);
        let (h, z, o) = (r - q, r * r, s * (a + 0.5 * s));
        let v = z * r;
        let l = ((r - h) - q) + (v * ((0.3333333333333333 - r * 0.25) + z * ((0.2 - r * 0.16666666666666666) + z * ((0.14285714285714285 - r * 0.125) + z * (0.1111111111111111 - r * 0.1)))) - o);
        return (h, l, v.abs() * 4.5e-16 + o.abs() * 6e-16 + h.abs() * 5e-32);
    }
    // x = 2^k·m and m·c = 1 + r
    let m = f64::from_bits(n & 0xfffffffffffff | 1023 << 52);
    let (c, first, second) = (__M_LN[3 * i], __M_LN[3 * i + 1], __M_LN[3 * i + 2]);
    let u = (m + 1048576.0) - 1048576.0;
    let (p, o) = (u * c - 1.0, (m - u) * c);
    let (r, a) = (p + o, (p + 50331648.0) - 50331648.0);
    let (s, q, t) = ((p - a) + o, 0.5 * a * a, k as f64 * 0.6931471805598903 + first + p);
    let (h, z) = (t - q, r * r);
    let v = z * r;
    let l = ((t - h) - q) + (o + (k as f64 * 5.497923018708371e-14 + second) + (v * ((0.3333333333333333 - r * 0.25) + z * ((0.2 - r * 0.16666666666666666) + z * ((0.14285714285714285 - r * 0.125) + z * 0.1111111111111111))) - s * (a + 0.5 * s)));
    (h, l, v.abs() * 7e-16 + 1.2e-25)
}
fn __num_ln(x: f64) -> f64 {
    if !(x > 0.0 && x < f64::INFINITY) { return if x > 0.0 { x } else if x == 0.0 { f64::NEG_INFINITY } else { f64::NAN }; }
    let (h, l, e) = __m_ln(x);
    let y = h + (l + e);
    if y == h + (l - e) { y } else { __m_exact(b'l', x, 0.0) }
}
/// ln x times a + b; a has 26 bits.
#[inline] fn __m_log(f: u8, x: f64, a: f64, b: f64) -> f64 {
    if !(x > 0.0 && x < f64::INFINITY) { return if x > 0.0 { x } else if x == 0.0 { f64::NEG_INFINITY } else { f64::NAN }; }
    let (g, k, wrong) = __m_ln(x);
    let h = g + k;
    let (l, u) = (k - (h - g), h * 134217729.0);
    let first = u - (u - h);
    let p = first * a;
    let (o, e) = ((h - first) * a + (h * b + l * a), wrong * a + p.abs() * 2.2e-23);
    let y = p + (o + e);
    if y == p + (o - e) { y } else { __m_exact(f, x, 0.0) }
}
fn __num_log2(x: f64) -> f64 { __m_log(b'2', x, 1.4426950514316559, -1.0542692476429138e-8) }
fn __num_log10(x: f64) -> f64 { __m_log(b'1', x, 0.4342944920063019, -1.0103050052231683e-8) }
/// e^(x + y) as (h + l)·2^k for |x| < 746 and a tiny y.
#[inline] fn __m_exp(x: f64, y: f64) -> (f64, f64, i64) {
    let (k, n) = __m_whole(x * 184.6649652337873);
    let j = 2 * (n & 127) as usize;
    let (t1, t2) = (__M_EXP[j], __M_EXP[j + 1]);
    let (p, o) = (x - k * 0.0054152123482253955, y + k * 1.0082281460997769e-13);
    let (r, a) = (p + o, (p + 196608.0) - 196608.0);
    let (z, m) = (r * r, t1 * a);
    let h = t1 + m;
    let l = ((t1 - h) + m) + (t1 * ((p - a) + o) + (t2 + (t2 * r + (t1 + t2) * (z * ((0.5 + r * 0.16666666666666666) + z * ((0.041666666666666664 + r * 0.008333333333333333) + z * 0.001388888888888889))))));
    (h, l, n >> 7)
}
fn __num_exp(x: f64) -> f64 {
    if !(x < 709.7827128933841) { return if x > 0.0 { f64::INFINITY } else { x }; }
    if x < -745.1332191019412 { return 0.0; }
    let (h, l, k) = __m_exp(x, 0.0);
    let e = h * 5e-21;
    let y = h + (l + e);
    if y == h + (l - e) && k > -1021 { y * __m_two(k - 1) * 2.0 } else { __m_exact(b'e', x, 0.0) }
}
/// 1 to any power is 1, and so is anything to the power of 0, also NaN.
fn __num_powf(x: f64, y: f64) -> f64 {
    if x > 0.0 && x < f64::INFINITY && y.abs() < f64::INFINITY { return if x == 1.0 || y == 0.0 { 1.0 } else if y == 1.0 { x } else if y == 2.0 { x * x } else if y == 0.5 { x.sqrt() } else if y == -1.0 { 1.0 / x } else { __m_pow(x, y) }; }
    if x == 1.0 || y == 0.0 { return 1.0; }
    if x.is_nan() || y.is_nan() { return f64::NAN; }
    let (a, odd) = (x.abs(), (y % 2.0).abs() == 1.0);
    if y.is_infinite() { return if a == 1.0 { 1.0 } else if (a > 1.0) == (y > 0.0) { f64::INFINITY } else { 0.0 }; }
    let plain = a != 0.0 && a < f64::INFINITY;
    if plain && y.fract() != 0.0 { return f64::NAN; }
    let r = if plain { __num_powf(a, y) } else if (a == 0.0) == (y > 0.0) { 0.0 } else { f64::INFINITY };
    if odd && x.is_sign_negative() { -r } else { r }
}
fn __m_pow(x: f64, y: f64) -> f64 {
    if (y == 3.0 || y == 4.0) && x < 1e75 && x > 1e-70 { // x*x is p + o without any error
        let (p, o) = __m_product(x, x);
        let (h, f) = __m_product(p, if y == 3.0 { x } else { p });
        let (l, e) = (f + o * if y == 3.0 { x } else { 2.0 * p }, h * 2e-31);
        let r = h + (l + e);
        return if r == h + (l - e) { r } else { __m_exact(b'p', x, y) };
    }
    let (g, f, wrong) = __m_ln(x);
    let h = g + f;
    let l = f - (h - g);
    let p = y * h;
    if p > 709.79 { return f64::INFINITY; }
    if p < -745.14 { return 0.0; }
    let (a, b, k) = __m_exp(p, __m_product(y, h).1 + y * l);
    let e = a * (5.1e-21 + y.abs() * wrong);
    let r = a + (b + e);
    if r == a + (b - e) && k > -1021 { r * __m_two(k - 1) * 2.0 } else { __m_exact(b'p', x, y) }
}
