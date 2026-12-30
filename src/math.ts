// sin, cos, tan, exp, ln, log2, log10 and powers of floats, for the VM and compiled JavaScript;
// src/native/math.rs does the same in native code. Part of the text in common.ts.
//
// The answer is always the float nearest to the exact value. That makes it the same on every backend
// and every machine. The functions of the hosts are not: engines, C libraries and processors each
// miss the nearest float in some of a hundred calls, and not in the same ones.
//
// The quick way finds the value as h + l, with about 13 bits more than a float has, and e, the most
// that this is off; test/math.test.ts adds up every rounding on the way. Where h + l - e and
// h + l + e round to different floats, once in some thousand calls, `__mexact` decides with big
// integers. It takes more and more bits until the answer is clear. That ends, because the exact value
// is never in the middle between two floats: it is transcendental or irrational. Only some powers,
// such as 3^34, are rational; `__mtie` knows those.

// Steps that several functions need. They are put into each one as text, since a call would cost
// about as much as the work.
//
// The nearest multiple of pi/512 below or above x: k, and what is left as a + w. Two parts of pi/512
// are enough for a k of 13 bits, as the first one has 39.
const TURN = `let k = (x * 162.97466172610083 + 6755399441055744) - 6755399441055744, a = x - k * 0.006135923151546763, w = k * 4.197791623035915e-15;
  if (!(k <= 8192 && k >= -8192 && (a >= 1e-5 || a <= -1e-5))) { a = __mreduce(x); w = __mf[1]; k = __mf[2]; }`;
// ln x as g + f, off by less than `wrong`. x is 2^k*m, m*c is 1 + r, and a has the first bits of r, s the others.
const LN = `if (__mL[0] === 0) __mtable("ln");
  __mf[0] = x < 2.2250738585072014e-308 ? x * 18014398509481984 : x;
  const n = __mu[1], i = n >>> 13 & 127, k = (n >>> 20) - (x < 2.2250738585072014e-308 ? 1077 : 1023) + (i >= 53 ? 1 : 0);
  let g, f, wrong;
  if (k === 0 && (i === 0 || i === 127)) { g = __mln1(x - 1); f = __mf[1]; wrong = __mf[2]; }
  else {
    const m = __mf[0] * __mP[2097 - (n >>> 20)], c = __mL[3 * i], u = (m + 1048576) - 1048576, p = u * c - 1, o = (m - u) * c;
    const r = p + o, a = (p + 50331648) - 50331648, s = (p - a) + o, q = 0.5 * a * a, t = k * 0.6931471805598903 + __mL[3 * i + 1] + p, z = r * r, v = z * r;
    g = t - q;
    f = ((t - g) - q) + (o + (k * 5.497923018708371e-14 + __mL[3 * i + 2]) + (v * ((0.3333333333333333 - r * 0.25) + z * ((0.2 - r * 0.16666666666666666) + z * ((0.14285714285714285 - r * 0.125) + z * 0.1111111111111111))) - s * (a + 0.5 * s)));
    wrong = (v < 0 ? -v : v) * 7e-16 + 1.2e-25;
  }`;
// e^(x + y) as (H + L)*2^K for |x| < 746 and a tiny y.
const EXP = (x: string, y: string) => `if (__mE[0] === 0) __mtable("exp");
  const K = (${x} * 184.6649652337873 + 6755399441055744) - 6755399441055744, N = K | 0, J = (N & 127) << 1, T = __mE[J], S = __mE[J + 1];
  const P = ${x} - K * 0.0054152123482253955, O = ${y} + K * 1.0082281460997769e-13, R = P + O, Z = R * R, A = (P + 196608) - 196608, M = T * A, H = T + M;
  const L = ((T - H) + M) + (T * ((P - A) + O) + (S + (S * R + (T + S) * (Z * ((0.5 + R * 0.16666666666666666) + Z * ((0.041666666666666664 + R * 0.008333333333333333) + Z * 0.001388888888888889))))));`;

export const MATH = String.raw`
// ---- sin, cos, tan, exp, ln, log2, log10 and powers of floats: always the float nearest to the exact value ----
const __mf = /* @__PURE__ */ new Float64Array(3), __mu = /* @__PURE__ */ new Uint32Array(__mf.buffer), __mc = {};
// 2^(i - 1074); then sin(j*pi/512), 2^(j/128) and -ln(c) for a c near 1 / (1 + j/128), all in two parts: products with the first one are exact
const __mP = /* @__PURE__ */ new Float64Array(2098), __mS = /* @__PURE__ */ new Float64Array(514), __mE = /* @__PURE__ */ new Float64Array(256), __mL = /* @__PURE__ */ new Float64Array(384);
/** atanh(a/b), or atan(a/b) with s = -1, in units of 2^-g. */
function __marc(a, b, g, s = 1n) {
  let t = (a << g) / b, sum = t;
  for (let i = 3n, z = s * t * t >> g; t; i += 2n) { t = t * z >> g; sum += t / i; }
  return sum;
}
/** pi, 1/pi and ln 2 in units of 2^-q. */
function __mconst(name, q) {
  const g = BigInt(q + 32);
  return __mc[name + q] ??= name === "1/pi" ? (1n << BigInt(2 * q)) / __mconst("pi", q)
    : (name === "pi" ? 16n * __marc(1n, 5n, g, -1n) - 4n * __marc(1n, 239n, g, -1n) : 18n * __marc(1n, 26n, g) - 2n * __marc(1n, 4801n, g) + 8n * __marc(1n, 8749n, g)) >> 32n;
}
/** |x| as m*2^e, where m has 53 bits. */
function __mbits(x) {
  const small = Math.abs(x) < 2.2250738585072014e-308;
  __mf[0] = small ? x * 18014398509481984 : x;
  return [BigInt(__mu[1] & 1048575 | 1048576) << 32n | BigInt(__mu[0]), (__mu[1] >>> 20 & 2047) - (small ? 1129 : 1075)];
}
function __mshift(n, s) { return s < 0 ? n >> BigInt(-s) : n << BigInt(s); }
/** sin (first = 1) or cos (first = 0) of t*2^-g. */
function __mseries(t, g, first) {
  const z = t * t >> g;
  let a = first ? t : 1n << g, sum = a;
  for (let i = first ? 2n : 1n; a; i += 2n) { a = -(a * z >> g) / (i * (i + 1n)); sum += a; }
  return sum;
}
/** x in units of pi/n: a whole number, less any multiple of 1024n, and what is left in units of 2^-q. */
function __mturn(x, n, q) {
  const [m, e] = __mbits(x), b = q + (e > 0 ? 1035 : 64);
  const v = __mshift(m * BigInt(n) * __mshift(__mconst("1/pi", b), Math.max(e, 0) + q + 64 - b), Math.min(e, 0) - 64) & (BigInt(1024 * n) << BigInt(q)) - 1n;
  const k = (v >> BigInt(q - 1)) + 1n >> 1n, rest = v - (k << BigInt(q));
  return x < 0 ? [-Number(k), -rest] : [Number(k), rest];
}
/** ln x in units of 2^-q. */
function __mlnbig(x, q) {
  let [m, e] = __mbits(x), one = 1n << 52n;
  if (m > 6369051672525772n) { one *= 2n; e++; } // m/one is in 0.7..1.42
  return BigInt(e + 52) * __mconst("ln2", q) + 2n * (m < one ? -__marc(one - m, m + one, BigInt(q)) : __marc(m - one, m + one, BigInt(q)));
}
/** e^(x*2^-q) as [n, k]: n*2^(k - q). */
function __mexpbig(x, q) {
  const g = BigInt(q), k = x / __mconst("ln2", q), t = x - k * __mconst("ln2", q) >> 8n;
  let a = 1n << g, sum = a;
  for (let i = 1n; a; i++) { a = (a * t >> g) / i; sum += a; }
  for (let i = 0; i < 8; i++) sum = sum * sum >> g;
  return [sum, Number(k)];
}
/** f(x), or x^y, as [n, k, wrong]: it is n*2^(k - q), and n is off by less than the third number. */
function __mvalue(f, x, y, q) {
  const g = BigInt(q), wrong = 1n << 24n;
  if (f === "exp" || f === "pow") {
    const [m, e] = __mbits(f === "exp" ? x : y), v = __mshift(f === "exp" ? m << g : m * __mlnbig(x, q + 64), f === "exp" ? e : e - 64);
    return [...__mexpbig((f === "exp" ? x : y) < 0 ? -v : v, q), wrong];
  }
  if (f === "ln") return [__mlnbig(x, q), 0, wrong];
  if (f === "log2" || f === "log10") return [(__mlnbig(x, q) << g) / (f === "log2" ? __mconst("ln2", q) : __mlnbig(10, q)), 0, wrong];
  const [turn, rest] = __mturn(x, 2, q), t = rest * __mconst("pi", q) >> g + 1n;
  const value = (i) => (i & 2 ? -1n : 1n) * __mseries(t, g, i & 1 ? 0 : 1), s = value(f === "cos" ? turn + 1 : turn);
  if (f !== "tan") return [s, 0, wrong];
  const c = value(turn + 1);
  return [(s << g) / c, 0, (wrong * ((s < 0n ? -s : s) + (c < 0n ? -c : c)) << g) / (c * c) + 1n];
}
/** f(x), or x^y, from big integers with q bits after the point; with twice as many while the answer is not clear. */
function __mexact(f, x, y, q = 192) {
  __mtable();
  const tie = f === "pow" ? __mtie(x, y) : undefined;
  if (tie !== undefined) return tie;
  const [n, k, wrong] = __mvalue(f, x, y, q);
  // the float nearest to v*2^(k - q); one below 2^-1022 has fewer bits
  const near = (v) => {
    const a = v < 0n ? -v : v, drop = Math.max(a.toString(2).length - 53, q - k - 1074), r = drop > 0 ? (a >> BigInt(drop - 1)) + 1n >> 1n : a, s = Math.max(drop, 0) + k - q;
    return (v < 0n ? -1 : 1) * (s > 971 ? Infinity : Number(r) * __mP[s + 1074]);
  };
  const low = near(n - wrong), high = near(n + wrong);
  return low === high ? low : __mexact(f, x, y, 2 * q);
}
/** x^y when it can lie right in the middle between two floats, which no approximation would ever tell. */
function __mtie(x, y) {
  let [m, e] = __mbits(x);
  while (!(m & 1n)) { m >>= 1n; e++; }
  for (; y % 1; y *= 2, e /= 2) { // x^y is the root of x to the power of 2y
    const r = BigInt(Math.trunc(Math.sqrt(Number(m))));
    if (e % 2 || r * r !== m) return;
    m = r;
  }
  if (m > 1n && !(y > 0 && y < 35)) return; // 3^34 has 54 bits
  const p = m === 1n ? 1n : m ** BigInt(y), s = e * y;
  if (p < 1n << (s < -1000 ? 53n : 54n)) return s > 1023 ? Infinity : s < -1900 ? 0 : s < -1000 ? Number(p) * __mP[s + 1974] * __mP[174] : Number(p) * __mP[s + 1074];
}
/** Fills the table that a function needs. A row holds v*2^-128 as a multiple of 2^-b and what is left. */
function __mtable(name) {
  if (__mP[0] === 0) for (let i = 0, v = 5e-324; i < 2098; i++, v *= 2) __mP[i] = v;
  const g = 128n, one = 1n << g, put = (table, i, v, b) => { const d = g - BigInt(b), h = (v >> d - 1n) + 1n >> 1n; table[i] = Number(h) * __mP[1074 - b]; table[i + 1] = Number(v - (h << d)) * __mP[946]; };
  if (name === "sin") {
    const step = __mconst("pi", 128) >> 9n, ds = __mseries(step, g, 1), dc = __mseries(step, g, 0);
    for (let j = 0, s = 0n, c = one; j <= 256; j++) { put(__mS, 2 * j, s, 27); [s, c] = [s * dc + c * ds >> g, c * dc - s * ds >> g]; }
  }
  if (name === "exp") for (let j = 0, v = one, step = __mexpbig(__mconst("ln2", 128) >> 7n, 128)[0]; j < 128; j++) { put(__mE, 2 * j, v, 25); v = v * step >> g; }
  if (name === "ln") for (let j = 0, v = 0n, last = 512; j < 128; j++) { // from j = 53 on for half the number
    const n = j === 0 ? 512 : j === 127 ? 256 : Math.round(65536 / (128.5 + j));
    v += 2n * __marc(BigInt(last - n), BigInt(last + n), g);
    last = n;
    __mL[3 * j] = n / 512;
    put(__mL, 3 * j + 1, j < 53 ? v : v - __mconst("ln2", 128), 42);
  }
}
/** x less the nearest multiple of pi/512, for any x: a is returned, w in __mf[1], k in __mf[2]. Wrong by less than 2^-86; where a is below 1e-5 by less than (|k| + 64)*3e-42 + |a|*2^-100. */
function __mreduce(x) {
  const k = (x * 162.97466172610083 + 6755399441055744) - 6755399441055744;
  __mf[2] = k;
  if (!(k <= 67108864 && k >= -67108864)) {
    const [n, rest] = __mturn(x, 512, 140), r = rest * __mconst("pi", 140) >> 149n, a = Number(r);
    __mf[2] = n; __mf[1] = Number(r - BigInt(a)) * __mP[934];
    return a * __mP[934];
  }
  // four parts of pi/512, of which three have 27 bits: only the last product is rounded
  const t = x - k * 0.006135923147667199, u = k * 3.875365740119152e-12, a = t - u, v = a - t, b = (t - (a - v)) - (u + v);
  if (a >= 1e-5 || a <= -1e-5) { __mf[1] = b + k * 1.9449204103573435e-19; return a; }
  const o = k * -1.9449204029218398e-19, c = a - o, s = c - a, w = (b + ((a - (c - s)) - (o + s))) + k * 7.435503757887995e-28, h = c + w;
  __mf[1] = w - (h - c);
  return h;
}
/** sin(x + turn*pi/512) from sin and cos of the nearest multiple of pi/512, which are S + s and C + c. */
function __msin(x, turn) {
  if (__mS[512] === 0) __mtable("sin");
  ${TURN}
  const n = k + turn | 0, r = a + w, z = r * r, v = r * z * (-0.16666666666666666 + z * (0.008333333333333333 - z * 0.0001984126984126984));
  const t = n >> 8 & 1, i = (n & 255 ^ -t) + 257 * t << 1, f = n & 512 ? -1 : 1, g = t ? -f : f;
  let h, l, e;
  if (i === 0) { h = a * g; l = (w + v) * g; e = (h < 0 ? -h : h) * 3e-21 + ((n < 0 ? -n : n) + 320) * 3e-42; }
  else {
    const S = __mS[i] * f, s = __mS[i + 1] * f, C = __mS[512 - i] * g, c = __mS[513 - i] * g, b = (r + 393216) - 393216, m = C * b;
    h = S + m;
    l = ((S - h) + m) + (s + (C * ((a - b) + w) + c * r + ((S + s) * (z * (-0.5 + z * (0.041666666666666664 - z * 0.001388888888888889))) + (C + c) * v)));
    e = (h < 0 ? -h : h) * 7e-21 + 2.2e-23;
  }
  const y = h + (l + e);
  return y === h + (l - e) ? y : __mexact(turn ? "cos" : "sin", x);
}
function __num_sin(x) {
  if (x < 0.003 && x > -0.003) {
    const z = x * x, l = x * z * (0.16666666666666666 - z * (0.008333333333333333 - z * 0.0001984126984126984)), e = x * 3e-21, y = x - (l - e);
    return y === x - (l + e) ? y : __mexact("sin", x);
  }
  return x < Infinity && x > -Infinity ? __msin(x, 0) : NaN;
}
function __num_cos(x) { return x < Infinity && x > -Infinity ? __msin(x, 256) : NaN; }
function __num_tan(x) {
  if (x < 0.003 && x > -0.003) {
    const z = x * x, l = x * z * (0.3333333333333333 + z * (0.13333333333333333 + z * 0.05396825396825397)), e = x * 3e-21, y = x + (l + e);
    return y === x + (l - e) ? y : __mexact("tan", x);
  }
  if (!(x < Infinity && x > -Infinity)) return NaN;
  if (__mS[512] === 0) __mtable("sin");
  ${TURN}
  // sin as h + l and cos as g + o, like __msin; then H + L and G + K
  const n = k | 0, r = a + w, z = r * r, u = z * (-0.5 + z * (0.041666666666666664 - z * 0.001388888888888889)), v = r * z * (-0.16666666666666666 + z * (0.008333333333333333 - z * 0.0001984126984126984));
  const t = n >> 8 & 1, i = (n & 255 ^ -t) + 257 * t << 1, sign = t ? -1 : 1, near0 = ((n < 0 ? -n : n) + 64) * 3e-42;
  const S = __mS[i], s = __mS[i + 1], C = __mS[512 - i] * sign, c = __mS[513 - i] * sign, b = (r + 393216) - 393216, d = (a - b) + w, m = C * b, p = S * b;
  let h = S + m, l = ((S - h) + m) + (s + (C * d + c * r + ((S + s) * u + (C + c) * v))), e1 = 2.2e-23;
  let g = C - p, o = ((C - g) - p) + (c - (S * d + s * r + ((S + s) * v - (C + c) * u))), e2 = 2.2e-23;
  if (i === 0) { h = C * a; l = C * (w + v); e1 = near0; }
  if (i === 512) { g = -a; o = -(w + v); e2 = near0; }
  const H = h + l, L = l - (H - h), G = g + o, K = o - (G - g), one = 1 / G, q = H * one, j = q * G;
  // q is wrong by (H + L - q*(G + K)) / G; q*G is j and what the products of the halves add to it
  let y = q * 134217729; const q1 = y - (y - q), q2 = q - q1; y = G * 134217729;
  const g1 = y - (y - G), g2 = G - g1, rest = ((H - j) - (((q1 * g1 - j) + q1 * g2 + q2 * g1) + q2 * g2) + (L - q * K)) * one;
  const Q = q < 0 ? -q : q, e = Q * 1.42e-20 + (e1 + Q * e2) * (one < 0 ? -one : one);
  y = q + (rest + e);
  return y === q + (rest - e) ? y : __mexact("tan", x);
}
/** ln(1 + r) for a small r: g is returned, f in __mf[1], what they are wrong at most in __mf[2]. */
function __mln1(r) {
  const a = (r + 50331648) - 50331648, s = r - a, q = 0.5 * a * a, g = r - q, z = r * r, v = z * r, o = s * (a + 0.5 * s);
  __mf[1] = ((r - g) - q) + (v * ((0.3333333333333333 - r * 0.25) + z * ((0.2 - r * 0.16666666666666666) + z * ((0.14285714285714285 - r * 0.125) + z * (0.1111111111111111 - r * 0.1)))) - o);
  __mf[2] = (v < 0 ? -v : v) * 4.5e-16 + (o < 0 ? -o : o) * 6e-16 + (g < 0 ? -g : g) * 5e-32;
  return g;
}
function __num_ln(x) {
  if (!(x > 0 && x < Infinity)) return x > 0 ? x : x === 0 ? -Infinity : NaN;
  ${LN}
  const y = g + (f + wrong);
  return y === g + (f - wrong) ? y : __mexact("ln", x);
}
/** ln x times T + S; T has 26 bits. */
function __mlog(name, x, T, S) {
  if (!(x > 0 && x < Infinity)) return x > 0 ? x : x === 0 ? -Infinity : NaN;
  ${LN}
  const h = g + f, l = f - (h - g), u = h * 134217729, a = u - (u - h), p = a * T;
  const o = (h - a) * T + (h * S + l * T), e = wrong * T + (p < 0 ? -p : p) * 2.2e-23, y = p + (o + e);
  return y === p + (o - e) ? y : __mexact(name, x);
}
function __num_log2(x) { return __mlog("log2", x, 1.4426950514316559, -1.0542692476429138e-8); }
function __num_log10(x) { return __mlog("log10", x, 0.4342944920063019, -1.0103050052231683e-8); }
function __num_exp(x) {
  if (!(x < 709.7827128933841)) return x > 0 ? Infinity : x;
  if (x < -745.1332191019412) return 0;
  ${EXP("x", "0")}
  const e = H * 5e-21, y = H + (L + e), k = N >> 7;
  return y === H + (L - e) && k > -1021 ? y * __mP[k + 1073] * 2 : __mexact("exp", x);
}
/** 1 to any power is 1, and so is anything to the power of 0, also NaN. */
function __num_powf(x, y) {
  if (x > 0 && x < Infinity && y < Infinity && y > -Infinity) return x === 1 || y === 0 ? 1 : y === 1 ? x : y === 2 ? x * x : y === 0.5 ? Math.sqrt(x) : y === -1 ? 1 / x : __mpow(x, y);
  if (x === 1 || y === 0) return 1;
  if (x !== x || y !== y) return NaN;
  const a = x < 0 ? -x : x, odd = y % 2 === 1 || y % 2 === -1;
  if (y === Infinity || y === -Infinity) return a === 1 ? 1 : a > 1 === y > 0 ? Infinity : 0;
  if (a !== 0 && a !== Infinity && y % 1) return NaN;
  const r = a !== 0 && a !== Infinity ? __num_powf(a, y) : a === 0 === y > 0 ? 0 : Infinity;
  return odd && (x < 0 || Object.is(x, -0)) ? -r : r;
}
/** x^y for a positive float x. */
function __mpow(x, y) {
  if ((y === 3 || y === 4) && x < 1e75 && x > 1e-70) { // x*x is p + o and p is b + c, without any error
    const u = x * 134217729, s = u - (u - x), t = x - s, p = x * x, o = ((s * s - p) + 2 * s * t) + t * t, v = p * 134217729, b = v - (v - p), c = p - b;
    const h = y === 3 ? p * x : p * p, l = y === 3 ? (((b * s - h) + b * t + c * s) + c * t) + o * x : (((b * b - h) + 2 * b * c) + c * c) + 2 * o * p, e = h * 2e-31, r = h + (l + e);
    return r === h + (l - e) ? r : __mexact("pow", x, y);
  }
  ${LN}
  // y*ln x as p + low, from the halves of y and h
  const h = g + f, p = y * h;
  if (p > 709.79) return Infinity;
  if (p < -745.14) return 0;
  const u = y * 134217729, y1 = u - (u - y), y2 = y - y1, v = h * 134217729, h1 = v - (v - h), h2 = h - h1, low = ((y1 * h1 - p) + y1 * h2 + y2 * h1) + y2 * h2 + y * (f - (h - g));
  ${EXP("p", "low")}
  const e = H * (5.1e-21 + (y < 0 ? -y : y) * wrong), r = H + (L + e), b = N >> 7;
  return r === H + (L - e) && b > -1021 ? r * __mP[b + 1073] * 2 : __mexact("pow", x, y);
}
`;

/** The same tables and long numbers for src/native/math.rs. The lowest 64 bits of a long number come first, whole ones last; 1/(2*pi) starts with the first bits after the point. */
export function rustTables(): string {
  const { __mtable, __mconst, __mlnbig, __mS, __mE, __mL } = new Function(`${MATH}\nreturn { __mtable, __mconst, __mlnbig, __mS, __mE, __mL };`)();
  for (const name of ["sin", "exp", "ln"]) __mtable(name);
  const floats = (name: string, a: Float64Array) => `static ${name}: [f64; ${a.length}] = [${[...a].map((v) => (Number.isInteger(v) ? `${v}.0` : v)).join(", ")}];`;
  const words = (v: bigint, n: number) => Array.from({ length: n }, (_, i) => `0x${(v >> BigInt(64 * i) & 0xffffffffffffffffn).toString(16)}`);
  const long = (name: string, list: string[]) => `static ${name}: [u64; ${list.length}] = [${list.join(", ")}];`;
  const one = 1n << 1408n, ln2: bigint = __mconst("ln2", 704);
  return [
    floats("__M_SIN", __mS), floats("__M_EXP", __mE), floats("__M_LN", __mL),
    long("__M_PI_2", words(__mconst("pi", 704) >> 1n, 12)), long("__M_LN2", words(ln2, 12)), long("__M_LOG2_E", words(one / ln2, 12)), long("__M_LOG10_E", words(one / __mlnbig(10, 704), 12)),
    long("__M_INV_2PI", words(__mconst("1/pi", 1792) >> 1n, 28).reverse()),
  ].join("\n");
}
